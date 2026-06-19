const http = require('http');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8787);
const ONE_MAP_BASE = process.env.ONEMAP_BASE_URL || 'https://www.onemap.gov.sg';
const ONEMAP_EMAIL = process.env.ONEMAP_API_EMAIL || '';
const ONEMAP_PASSWORD = process.env.ONEMAP_API_PASSWORD || '';
const LTA_BUS_ARRIVAL_URL = process.env.LTA_BUS_ARRIVAL_URL || '';
const LTA_ACCOUNT_KEY = process.env.LTA_ACCOUNT_KEY || '';
const LTA_ACCOUNT_KEY_HEADER = process.env.LTA_ACCOUNT_KEY_HEADER || 'AccountKey';

let tokenState = {
  value: '',
  expiryTimestamp: 0,
};

function toJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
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

async function requestOneMapToken() {
  if (!ONEMAP_EMAIL || !ONEMAP_PASSWORD) {
    throw new Error('Missing OneMap credentials (ONEMAP_API_EMAIL / ONEMAP_API_PASSWORD).');
  }

  const now = Date.now();
  if (tokenState.value && now < tokenState.expiryTimestamp - 60_000) {
    return tokenState.value;
  }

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

function normalizeSearchResult(raw) {
  const results = Array.isArray(raw.results) ? raw.results : [];
  return results.map((item) => ({
    label: item.SEARCHVAL || item.label || 'Unknown',
    address: item.ADDRESS || item.address || '',
    latitude: Number(item.LATITUDE || item.latitude),
    longitude: Number(item.LONGITUDE || item.longtitude || item.LONGTITUDE || item.longitude),
    postal: item.POSTAL || item.postal || '',
    blkNo: item.BLK_NO || item.blkNo || '',
    roadName: item.ROAD_NAME || item.roadName || '',
  }));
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

  return normalizeRoute(data, mode, maxWalkDistance, mode);
}

async function handleSearch(req, res, q) {
  if (!q) {
    return toJson(res, 400, { error: 'query is required', details: 'Pass ?query=... in URL.' });
  }

  try {
    const data = await callOneMap('/api/common/elastic/search', {
      searchVal: q,
      returnGeom: 'Y',
      getAddrDetails: 'Y',
      pageNum: 1,
    });

    const results = normalizeSearchResult(data);
    if (!results.length) {
      return toJson(res, 404, { query: q, error: 'No search result', details: data });
    }

    return toJson(res, 200, { query: q, results: results.slice(0, 5) });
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
  const modeTried = [];

  for (const routeMode of modeCandidates) {
    modeTried.push(routeMode);
    try {
      route = await callOneMapRoute(startLat, startLng, endLat, endLng, routeMode.toUpperCase(), date, time, maxWalkDistance, maxItineraries);
      break;
    } catch (err) {
      const msg = String(err.message || '');
      if (/(No route found|404|not found|No bus route|No route)/i.test(msg)) {
        route = null;
      } else {
        route = null;
      }
    }
  }

  if (!route) {
    return toJson(res, 404, {
      modeTried,
      error: 'No route found',
      details: 'Try a different time window, increase walking allowance, or use transit as primary.',
    });
  }

  return toJson(res, 200, {
    modeTried,
    route,
  });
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
    const endpoint = `${LTA_BUS_ARRIVAL_URL.replace(/\/$/, '')}/${encodeURIComponent(stopCode)}`;
    const response = await fetch(endpoint, {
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

  try {
    routeRequest(req, res);
  } catch (err) {
    toJson(res, 500, { error: 'Internal server error', details: String(err.message || err) });
  }
});

server.listen(PORT, () => {
  console.log(`SGTransit proxy running on http://localhost:${PORT}`);
});
