const http = require('http');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const ONE_MAP_BASE = process.env.ONEMAP_BASE_URL || 'https://www.onemap.gov.sg';
const ONEMAP_EMAIL = process.env.ONEMAP_API_EMAIL || '';
const ONEMAP_PASSWORD = process.env.ONEMAP_API_PASSWORD || '';
const LTA_BUS_ARRIVAL_URL = process.env.LTA_BUS_ARRIVAL_URL || '';
const LTA_ACCOUNT_KEY = process.env.LTA_ACCOUNT_KEY || '';
const LTA_ACCOUNT_KEY_HEADER = process.env.LTA_ACCOUNT_KEY_HEADER || 'AccountKey';

// CORS: when ALLOWED_ORIGINS is set (comma-separated), only those origins are
// reflected back; otherwise fall back to '*' so local dev keeps working.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// Simple per-IP fixed-window rate limit to stop the open proxy from burning
// the OneMap quota. Tune via RATE_LIMIT_MAX / RATE_LIMIT_WINDOW_MS.
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 60);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000);
const rateBuckets = new Map();

function resolveCorsOrigin(req) {
  if (!ALLOWED_ORIGINS.length) return '*';
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) return origin;
  return ALLOWED_ORIGINS[0]; // non-matching origin -> browser blocks the response
}

function rateLimited(ip) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  // Opportunistically prune expired buckets so the map can't grow unbounded.
  if (rateBuckets.size > 5000) {
    for (const [key, b] of rateBuckets) if (now > b.resetAt) rateBuckets.delete(key);
  }
  return bucket.count > RATE_LIMIT_MAX;
}

let tokenState = {
  value: '',
  expiryTimestamp: 0,
};

function corsHeaders(res) {
  return {
    'Access-Control-Allow-Origin': res._corsOrigin || '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function toJson(res, status, payload) {
  // 204 must not carry a body.
  if (status === 204) {
    res.writeHead(204, corsHeaders(res));
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders(res) });
  res.end(body);
}

function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// Decode a Google-style encoded polyline (precision 5) into [[lat, lng], ...].
// OneMap public-transport legs return geometry in this format (legGeometry.points).
function decodePolyline(encoded, precision = 5) {
  if (!encoded || typeof encoded !== 'string') return [];
  const factor = Math.pow(10, precision);
  const coordinates = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0;
    shift = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coordinates.push([lat / factor, lng / factor]);
  }
  return coordinates;
}

function formatTimeString(date = new Date()) {
  const hh = `${date.getHours()}`.padStart(2, '0');
  const mm = `${date.getMinutes()}`.padStart(2, '0');
  const ss = `${date.getSeconds()}`.padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatDateString(date = new Date()) {
  const mm = `${date.getMonth() + 1}`.padStart(2, '0');
  const dd = `${date.getDate()}`.padStart(2, '0');
  const yyyy = `${date.getFullYear()}`;
  return `${mm}-${dd}-${yyyy}`;
}

let tokenInFlight = null;

async function fetchFreshToken() {
  const response = await fetch(`${ONE_MAP_BASE}/api/auth/post/getToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: ONEMAP_EMAIL, password: ONEMAP_PASSWORD }),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(`OneMap token request failed ${response.status}: ${rawText}`);
  }

  const payload = JSON.parse(rawText);
  if (!payload.access_token) {
    throw new Error('Token response missing access_token');
  }

  const fallbackExpiry = Date.now() + 72 * 60 * 60 * 1000;
  tokenState = {
    value: payload.access_token,
    expiryTimestamp: Number(payload.expiry_timestamp)
      ? Number(payload.expiry_timestamp) * 1000
      : fallbackExpiry,
  };
  return tokenState.value;
}

async function requestOneMapToken() {
  if (!ONEMAP_EMAIL || !ONEMAP_PASSWORD) {
    throw new Error('Missing OneMap credentials (ONEMAP_API_EMAIL / ONEMAP_API_PASSWORD).');
  }

  const now = Date.now();
  if (tokenState.value && now < tokenState.expiryTimestamp - 60_000) {
    return tokenState.value;
  }

  // Collapse concurrent refreshes into one login (avoids duplicate getToken calls
  // when several requests arrive on a cold start or right after expiry).
  if (!tokenInFlight) {
    tokenInFlight = fetchFreshToken().finally(() => {
      tokenInFlight = null;
    });
  }
  return tokenInFlight;
}

async function callOneMap(endpoint, params) {
  const url = new URL(`${ONE_MAP_BASE}${endpoint}`);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  let token = await requestOneMapToken();

  async function send() {
    const response = await fetch(url.toString(), {
      headers: { Authorization: token },
    });
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = { raw: text };
    }

    // OneMap returns token expiry errors in 200 JSON with error field.
    if (
      (data &&
        typeof data.error === 'string' &&
        /expired|Invalid authentication token|Authentication token missing/i.test(data.error)) ||
      (!response.ok && response.status === 401)
    ) {
      throw new Error(`OneMap API auth error: ${data.error || 'Unauthorized'}`);
    }

    if (!response.ok) {
      throw new Error(`OneMap API request failed ${response.status}: ${text}`);
    }

    return data;
  }

  try {
    return await send();
  } catch (err) {
    const message = String(err.message || '');
    if (message.includes('OneMap API auth error')) {
      tokenState.value = '';
      tokenState.expiryTimestamp = 0;
      token = await requestOneMapToken();
      return send();
    }
    throw err;
  }
}

// Classify a search hit so the frontend can show a type badge and bus-stop/MRT info.
function classifySearchResult(label, address) {
  const hay = `${label} ${address}`.toUpperCase();
  if (/\(BUS STOP\)/.test(hay)) {
    const code = (label.match(/\b(\d{5})\b/) || [])[1] || '';
    return { type: 'BUS_STOP', code };
  }
  if (/MRT STATION|LRT STATION/.test(hay)) {
    // Pull line codes like CC15 / NS17 / NE6 from "(CC15)" segments.
    const codes = [...new Set((hay.match(/\(([A-Z]{2}\d{1,2})\)/g) || []).map((s) => s.replace(/[()]/g, '')))];
    return { type: 'MRT', code: codes.join('/') };
  }
  return { type: 'PLACE', code: '' };
}

function normalizeSearchResult(raw) {
  const results = Array.isArray(raw.results) ? raw.results : [];
  return results.map((item) => {
    const label = item.SEARCHVAL || item.label || 'Unknown';
    const address = item.ADDRESS || item.address || '';
    const { type, code } = classifySearchResult(label, address);
    return {
      label,
      address,
      latitude: Number(item.LATITUDE || item.latitude),
      longitude: Number(item.LONGITUDE || item.longtitude || item.LONGTITUDE || item.longitude),
      postal: item.POSTAL || item.postal || '',
      blkNo: item.BLK_NO || item.blkNo || '',
      roadName: item.ROAD_NAME || item.roadName || '',
      type,
      code,
    };
  });
}

function normalizeRoute(raw, fallbackMode, maxWalkDistance, usedMode) {
  const summary = raw && raw.route_summary ? raw.route_summary : {};
  const instructions = Array.isArray(raw.route_instructions)
    ? raw.route_instructions
    : [];

  const steps = instructions.map((step) => {
    const [action, road, durationSecRaw, location, turnIdx, distanceText, head, side, mode, instruction] = step;
    const distanceMeters = Number(distanceText?.toString().replace(/[^0-9.]/g, '')) || 0;
    const durationSeconds = Number.isFinite(Number(durationSecRaw)) ? Number(durationSecRaw) : undefined;
    return {
      instruction: instruction || action || `${mode || ''} segment`.trim(),
      road: road || '',
      mode: (typeof mode === 'string' ? mode.toUpperCase() : 'WALK'),
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : undefined,
      distanceMeters,
      turnIndex: Number(turnIdx) || 0,
      location: location || '',
      head: head || '',
      side: side || '',
    };
  });

  const firstTransportIdx = steps.findIndex((s) => s.mode !== 'WALKING' && s.mode !== 'WALK');
  const boardAt = firstTransportIdx > 0 ? steps[Math.max(firstTransportIdx - 1, 0)].road || steps[firstTransportIdx].road || '' : '';
  const lastTransportIdx = [...steps]
    .map((s) => s.mode !== 'WALKING' && s.mode !== 'WALK')
    .lastIndexOf(true);
  const alightAt =
    lastTransportIdx >= 0
      ? (steps[lastTransportIdx + 1]?.road || steps[lastTransportIdx].road || '')
      : '';

  const walkingDistanceMeters =
    steps
      .filter((step) => step.mode === 'WALK' || step.mode === 'WALKING')
      .reduce((acc, cur) => acc + (Number(cur.distanceMeters) || 0), 0);

  const totalTimeSeconds = Number(summary.total_time) || steps.reduce((acc, cur) => acc + (Number(cur.durationSeconds) || 0), 0);
  const explanation = `Planned with ${usedMode.toUpperCase()} mode. ${
    boardAt ? `Board at ${boardAt}. ` : ''
  }${alightAt ? `Alight at ${alightAt}. ` : ''}Walk distance ${walkingDistanceMeters} m.`;

  return {
    mode: usedMode,
    totalTimeSeconds,
    walkingDistanceMeters,
    routeDistanceMeters: Number(summary.total_distance) || 0,
    maxWalkDistanceMeters: Number(maxWalkDistance) || 0,
    boardAt,
    alightAt,
    summary: raw.status_message || 'Found route',
    explanation,
    steps,
  };
}

// Parse a OneMap public-transport (routeType=pt) response.
// Shape: { plan: { itineraries: [ { duration, walkDistance, transfers, fare, legs: [...] } ] } }
// Each leg: { mode: WALK|BUS|SUBWAY|RAIL|TRAM, route, from{name,stopCode}, to{name},
//             distance, duration, startTime, endTime, legGeometry:{points} }.
// Returns null when there is no usable itinerary so the caller can try the next mode.
function normalizePtRoute(raw, usedMode, maxWalkDistance) {
  const itineraries = raw && raw.plan && Array.isArray(raw.plan.itineraries)
    ? raw.plan.itineraries
    : [];
  if (!itineraries.length) return null;

  // OneMap returns time-ranked itineraries; take the best (first).
  const itinerary = itineraries[0];
  const legs = Array.isArray(itinerary.legs) ? itinerary.legs : [];
  if (!legs.length) return null;

  const isWalk = (m) => {
    const u = String(m || '').toUpperCase();
    return u === 'WALK' || u === 'WALKING' || u === 'FOOT';
  };

  const steps = legs.map((leg) => {
    const mode = String(leg.mode || 'WALK').toUpperCase();
    const transit = !isWalk(mode);
    const line = leg.route || leg.routeShortName || leg.routeId || '';
    const lineName = leg.routeLongName || '';
    const fromName = (leg.from && (leg.from.name || leg.from.stopCode)) || '';
    const toName = (leg.to && (leg.to.name || leg.to.stopCode)) || '';
    const distanceMeters = Number(leg.distance) || 0;
    let durationSeconds = Number(leg.duration);
    if (!Number.isFinite(durationSeconds) && leg.endTime && leg.startTime) {
      durationSeconds = Math.round((Number(leg.endTime) - Number(leg.startTime)) / 1000);
    }
    if (!Number.isFinite(durationSeconds)) durationSeconds = undefined;

    let instruction;
    if (!transit) {
      instruction = toName ? `Walk to ${toName}` : 'Walk';
    } else if (mode === 'BUS') {
      instruction = `Take bus ${line}`.trim() + (toName ? ` to ${toName}` : '');
    } else if (mode === 'SUBWAY' || mode === 'RAIL' || mode === 'TRAM') {
      instruction = `Take ${lineName || line || 'train'}`.trim() + (toName ? ` to ${toName}` : '');
    } else {
      instruction = `${mode} ${line}`.trim();
    }

    const numStops = Array.isArray(leg.intermediateStops)
      ? leg.intermediateStops.length + 1
      : undefined;

    return {
      instruction,
      mode,
      line,
      lineName,
      fromName,
      toName,
      distanceMeters,
      durationSeconds,
      numStops,
      path: decodePolyline(leg.legGeometry && leg.legGeometry.points),
    };
  });

  const transitLegs = legs.filter((l) => !isWalk(l.mode));
  const boardAt = (transitLegs[0] && transitLegs[0].from && transitLegs[0].from.name) || '';
  const lastTransit = transitLegs[transitLegs.length - 1];
  const alightAt = (lastTransit && lastTransit.to && lastTransit.to.name) || '';

  const walkingDistanceMeters = Number.isFinite(Number(itinerary.walkDistance))
    ? Number(itinerary.walkDistance)
    : steps.filter((s) => isWalk(s.mode)).reduce((a, s) => a + (s.distanceMeters || 0), 0);

  const totalTimeSeconds = Number(itinerary.duration)
    || steps.reduce((a, s) => a + (s.durationSeconds || 0), 0);

  const transitSummary = transitLegs
    .map((l) => {
      const m = String(l.mode).toUpperCase();
      return m === 'BUS' ? `Bus ${l.route || ''}`.trim() : `${l.route || m}`.trim();
    })
    .join(' → ');

  const transfers = Number.isFinite(Number(itinerary.transfers)) ? Number(itinerary.transfers) : 0;
  const fare = itinerary.fare ? String(itinerary.fare) : '';

  const explanation = `Public transport (${String(usedMode).toUpperCase()}). ${
    boardAt ? `Board at ${boardAt}. ` : ''
  }${alightAt ? `Alight at ${alightAt}. ` : ''}Walk ${Math.round(walkingDistanceMeters)} m${
    transfers ? `, ${transfers} transfer(s)` : ''
  }${fare ? `, fare ~$${fare}` : ''}.`;

  return {
    mode: String(usedMode).toLowerCase(),
    totalTimeSeconds,
    walkingDistanceMeters,
    routeDistanceMeters: steps.reduce((a, s) => a + (s.distanceMeters || 0), 0),
    maxWalkDistanceMeters: Number(maxWalkDistance) || 0,
    transfers,
    fare,
    boardAt,
    alightAt,
    summary: transitSummary || 'Public transport route',
    explanation,
    steps,
    geometry: steps.flatMap((s) => s.path),
  };
}

async function callOneMapRoute(startLat, startLng, endLat, endLng, mode, date, time, maxWalkDistance, maxItineraries) {
  const data = await callOneMap('/api/public/routingsvc/route', {
    start: `${startLat},${startLng}`,
    end: `${endLat},${endLng}`,
    routeType: 'pt',
    mode,
    date,
    time,
    maxWalkDistance,
    numItineraries: maxItineraries,
  });

  if (data && data.error) {
    throw new Error(data.error);
  }

  // Public-transport (routeType=pt) responses use the OpenTripPlanner shape
  // (plan.itineraries[].legs[]), NOT route_summary/route_instructions.
  if (data && data.plan && Array.isArray(data.plan.itineraries)) {
    const route = normalizePtRoute(data, mode, maxWalkDistance);
    if (!route) {
      throw new Error('No route found');
    }
    return route;
  }

  // Fallback: walk/drive/cycle shape.
  return normalizeRoute(data, mode, maxWalkDistance, mode);
}

// OneMap's geocoder is exact-word picky (e.g. "Aperia Mall" -> 0, "Aperia" -> 4).
// Build progressively simpler variants so common phrasings still resolve.
function searchCandidates(q) {
  const cands = [];
  const add = (s) => {
    s = (s || '').trim();
    if (s.length >= 2 && !cands.includes(s)) cands.push(s);
  };
  add(q);
  const parts = q.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) {
    add(parts[0]);
    add(parts[parts.length - 1]);
  }
  let words = (parts[0] || q).split(/\s+/).filter(Boolean);
  while (words.length > 1) {
    words = words.slice(0, -1);
    add(words.join(' '));
  }
  return cands.slice(0, 5);
}

async function geocodeForgiving(q) {
  let lastData = null;
  for (const cand of searchCandidates(q)) {
    const data = await callOneMap('/api/common/elastic/search', {
      searchVal: cand,
      returnGeom: 'Y',
      getAddrDetails: 'Y',
      pageNum: 1,
    });
    lastData = data;
    const results = normalizeSearchResult(data);
    if (results.length) return { matchedQuery: cand, results, lastData };
  }
  return { matchedQuery: null, results: [], lastData };
}

async function handleSearch(req, res, q) {
  if (!q) {
    return toJson(res, 400, { error: 'query is required', details: 'Pass ?query=... in URL.' });
  }

  try {
    const { matchedQuery, results, lastData } = await geocodeForgiving(q);
    if (!results.length) {
      return toJson(res, 404, {
        query: q,
        error: 'No search result',
        details: 'Try a simpler term (landmark, road, or MRT station name).',
        raw: lastData,
      });
    }

    return toJson(res, 200, { query: q, matchedQuery, results: results.slice(0, 5) });
  } catch (err) {
    const message = String(err.message || '');
    if (message.includes('401') || message.includes('Unauthorized')) {
      return toJson(res, 401, { error: 'OneMap authorization failed', details: message });
    }
    if (message.includes('429')) {
      return toJson(res, 429, { error: 'Rate limit reached', details: message });
    }
    return toJson(res, 500, { error: 'Search failed', details: message });
  }
}

async function handleRoute(req, res, query) {
  const startLat = parseNum(query.get('startLat'));
  const startLng = parseNum(query.get('startLng'));
  const endLat = parseNum(query.get('endLat'));
  const endLng = parseNum(query.get('endLng'));

  if ([startLat, startLng, endLat, endLng].some((n) => Number.isNaN(n))) {
    return toJson(res, 400, {
      error: 'Invalid coordinates',
      details: 'Require startLat, startLng, endLat, endLng',
    });
  }

  const mode = (query.get('mode') || 'bus_first').toLowerCase();
  const date = query.get('date') || formatDateString(new Date());
  const time = query.get('time') || formatTimeString(new Date());
  const maxWalkDistance = parseNum(query.get('maxWalkDistance') || '1000') || 1000;
  const maxItineraries = parseNum(query.get('maxItineraries') || '3') || 3;

  const modeCandidates =
    mode === 'bus_first' ? ['bus', 'transit', 'rail'] : [mode === 'rail' ? 'rail' : mode];

  let route;
  let lastError = null;
  const modeTried = [];
  const isNoRoute = (msg) => /No route|not found|404|No bus route/i.test(msg);

  for (const routeMode of modeCandidates) {
    modeTried.push(routeMode);
    try {
      route = await callOneMapRoute(startLat, startLng, endLat, endLng, routeMode.toUpperCase(), date, time, maxWalkDistance, maxItineraries);
      if (route) break;
    } catch (err) {
      lastError = err;
      route = null;
      // "No route" is expected → try the next mode. A real upstream error
      // (auth, rate limit, network) would recur for every mode, so stop and surface it.
      if (!isNoRoute(String(err.message || ''))) break;
    }
  }

  if (!route) {
    const msg = String((lastError && lastError.message) || '');
    if (/401|403|Unauthorized|auth/i.test(msg)) {
      return toJson(res, 502, { modeTried, error: 'OneMap authorization failed', details: msg });
    }
    if (/429|Rate limit/i.test(msg)) {
      return toJson(res, 429, { modeTried, error: 'OneMap rate limit reached', details: msg });
    }
    if (lastError && !isNoRoute(msg)) {
      return toJson(res, 502, { modeTried, error: 'Upstream routing error', details: msg });
    }
    return toJson(res, 404, {
      modeTried,
      error: 'No route found',
      details: 'Try a different time window, increase walking allowance, or use transit as primary.',
    });
  }

  return toJson(res, 200, { modeTried, route });
}

async function handleArrival(req, res, query) {
  const stopCode = (query.get('stopCode') || '').trim();
  if (!stopCode) {
    return toJson(res, 400, { error: 'stopCode required' });
  }
  if (!LTA_BUS_ARRIVAL_URL || !LTA_ACCOUNT_KEY) {
    return toJson(res, 501, {
      error: 'Arrival endpoint not configured',
      details: 'Set LTA_BUS_ARRIVAL_URL and LTA_ACCOUNT_KEY in env for live arrival support.',
      stopCode,
    });
  }

  try {
    // LTA DataMall BusArrivalv2 expects the stop as a ?BusStopCode= query param.
    const endpoint = new URL(LTA_BUS_ARRIVAL_URL);
    endpoint.searchParams.set('BusStopCode', stopCode);
    const response = await fetch(endpoint.toString(), {
      headers: { [LTA_ACCOUNT_KEY_HEADER]: LTA_ACCOUNT_KEY },
    });
    const text = await response.text();
    const status = response.status;
    if (!response.ok) {
      return toJson(res, status, { error: 'LTA arrival request failed', details: text });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = { raw: text };
    }
    return toJson(res, 200, { stopCode, arrival: data });
  } catch (err) {
    return toJson(res, 500, { error: 'Arrival request failed', details: String(err.message || err) });
  }
}

function routeRequest(req, res) {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsedUrl.pathname === '/api/search') {
    return handleSearch(req, res, parsedUrl.searchParams.get('query') || '');
  }

  if (parsedUrl.pathname === '/api/route') {
    return handleRoute(req, res, parsedUrl.searchParams);
  }

  if (parsedUrl.pathname === '/api/arrival') {
    return handleArrival(req, res, parsedUrl.searchParams);
  }

  if (parsedUrl.pathname === '/health') {
    return toJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      version: 1,
      env: {
        oneMapConfigured: Boolean(ONEMAP_EMAIL && ONEMAP_PASSWORD),
        ltaConfigured: Boolean(LTA_BUS_ARRIVAL_URL && LTA_ACCOUNT_KEY),
      },
    });
  }

  toJson(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  // Resolve the allowed CORS origin once per request for every later toJson().
  res._corsOrigin = resolveCorsOrigin(req);

  if (!req.url) {
    toJson(res, 400, { error: 'Invalid request' });
    return;
  }

  if (req.method === 'OPTIONS') {
    toJson(res, 204, {});
    return;
  }

  if (req.method !== 'GET') {
    toJson(res, 405, { error: 'Method not allowed' });
    return;
  }

  // Rate-limit the proxied API routes (not /health) per client IP.
  if (req.url.startsWith('/api/')) {
    const ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      'unknown';
    if (rateLimited(ip)) {
      toJson(res, 429, {
        error: 'Rate limit reached',
        details: `Max ${RATE_LIMIT_MAX} requests per ${Math.round(RATE_LIMIT_WINDOW_MS / 1000)}s.`,
      });
      return;
    }
  }

  try {
    routeRequest(req, res);
  } catch (err) {
    toJson(res, 500, { error: 'Internal server error', details: String(err.message || err) });
  }
});

// Only start listening when run directly (`node server.js`).
// When required as a module (tests), export the pure helpers instead.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`SGTransit proxy running on http://localhost:${PORT}`);
  });
}

module.exports = {
  decodePolyline,
  normalizeRoute,
  normalizePtRoute,
  normalizeSearchResult,
};
