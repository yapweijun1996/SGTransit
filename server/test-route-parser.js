// Unit test for the OneMap public-transport (routeType=pt) parser.
// Run: node server/test-route-parser.js   (no dependencies)
const assert = require('assert');
const { normalizePtRoute, decodePolyline } = require('./server.js');

// --- Encode a polyline (inverse of decodePolyline) so the fixture is realistic ---
function encodePolyline(coords, precision = 5) {
  const factor = Math.pow(10, precision);
  let lastLat = 0;
  let lastLng = 0;
  let out = '';
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : v << 1;
    let s = '';
    while (v >= 0x20) {
      s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    s += String.fromCharCode(v + 63);
    return s;
  };
  for (const [lat, lng] of coords) {
    const latE = Math.round(lat * factor);
    const lngE = Math.round(lng * factor);
    out += enc(latE - lastLat) + enc(lngE - lastLng);
    lastLat = latE;
    lastLng = lngE;
  }
  return out;
}

const walk1 = [[1.30743, 103.85471], [1.30810, 103.85520]];
const busLeg = [[1.30810, 103.85520], [1.29900, 103.84600], [1.28900, 103.84200]];
const walk2 = [[1.28900, 103.84200], [1.28840, 103.84150]];

// Realistic OneMap PT response: WALK -> BUS 147 -> WALK
const fixture = {
  plan: {
    itineraries: [
      {
        duration: 1380,
        walkDistance: 612,
        transfers: 0,
        fare: '1.69',
        legs: [
          {
            mode: 'WALK',
            distance: 95,
            startTime: 1000,
            endTime: 1000 + 120 * 1000,
            from: { name: 'Aperia Mall' },
            to: { name: 'Kallang Stn Exit B', stopCode: '80031' },
            legGeometry: { points: encodePolyline(walk1) },
          },
          {
            mode: 'BUS',
            route: '147',
            distance: 8200,
            startTime: 1000 + 120 * 1000,
            endTime: 1000 + (120 + 1020) * 1000,
            from: { name: 'Kallang Stn Exit B', stopCode: '80031' },
            to: { name: 'Keong Saik Rd', stopCode: '05131' },
            intermediateStops: [{}, {}, {}, {}, {}, {}],
            legGeometry: { points: encodePolyline(busLeg) },
          },
          {
            mode: 'WALK',
            distance: 60,
            startTime: 1000 + (120 + 1020) * 1000,
            endTime: 1000 + 1380 * 1000,
            from: { name: 'Keong Saik Rd' },
            to: { name: '1 Keong Saik Road' },
            legGeometry: { points: encodePolyline(walk2) },
          },
        ],
      },
    ],
  },
};

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
};

console.log('normalizePtRoute:');
const route = normalizePtRoute(fixture, 'BUS', 1000);

check('returns a route object', () => assert.ok(route));
check('3 steps (walk/bus/walk)', () => assert.strictEqual(route.steps.length, 3));
check('total time from itinerary.duration', () => assert.strictEqual(route.totalTimeSeconds, 1380));
check('walk distance from itinerary.walkDistance', () =>
  assert.strictEqual(route.walkingDistanceMeters, 612));
check('transfers parsed', () => assert.strictEqual(route.transfers, 0));
check('fare parsed', () => assert.strictEqual(route.fare, '1.69'));
check('boardAt = first transit from-stop', () =>
  assert.strictEqual(route.boardAt, 'Kallang Stn Exit B'));
check('alightAt = last transit to-stop', () =>
  assert.strictEqual(route.alightAt, 'Keong Saik Rd'));
check('bus step carries the service number', () => {
  const bus = route.steps.find((s) => s.mode === 'BUS');
  assert.strictEqual(bus.line, '147');
  assert.match(bus.instruction, /bus 147/i);
});
check('every step has a drawable path (decoded latlngs)', () => {
  for (const s of route.steps) {
    assert.ok(Array.isArray(s.path) && s.path.length >= 2, `step "${s.instruction}" has no path`);
  }
});
check('decoded coords round-trip within ~1e-5', () => {
  const bus = route.steps.find((s) => s.mode === 'BUS');
  assert.ok(Math.abs(bus.path[0][0] - 1.30810) < 1e-4);
  assert.ok(Math.abs(bus.path[0][1] - 103.85520) < 1e-4);
});
check('overall geometry concatenates all legs', () =>
  assert.strictEqual(route.geometry.length, walk1.length + busLeg.length + walk2.length));

// Edge cases
console.log('edge cases:');
check('empty itineraries -> null (caller tries next mode)', () =>
  assert.strictEqual(normalizePtRoute({ plan: { itineraries: [] } }, 'BUS', 1000), null));
check('missing plan -> null', () => assert.strictEqual(normalizePtRoute({}, 'BUS', 1000), null));
check('decodePolyline("") -> []', () => assert.deepStrictEqual(decodePolyline(''), []));

console.log(`\nAll ${passed} assertions passed.`);
