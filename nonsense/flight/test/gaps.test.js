import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeReports, GAP_SECONDS, replayPoints, sample, tracks, withLaunch } from '../public/src/data.js';
import { solarEvents } from '../public/src/earth.js';
import { flightGaps, historicalWinds, initialPath, reconstruct } from '../public/src/gaps.js';
import { advance } from '../public/src/wind.js';

const start = Date.parse('2024-08-01T22:30:00Z') / 1000;
const [flight] = tracks([
  { t: start, variant: 'Y', lat: 0, lon: 179, alt: 12000, reports: 30 },
  { t: start + 14400, variant: 'Y', lat: 0, lon: -179, alt: 12200, reports: 25 },
]);
const [a, b] = flight.points.map(Object.freeze);
const signal = new AbortController().signal;
const winds = async points => points.map(p => ({ east: 15, north: 12 - (p.t - start) / 600 }));

test('saved Atlantic winds reproduce the live archive path only for the matching pair of fixes', () => {
  const { intervals } = JSON.parse(readFileSync('public/winds.json'));
  const [flight] = tracks([
    { variant: 'Y', t: 1797185760, lat: 39.87537, lon: -68.985556, alt: 12229 },
    { variant: 'Y', t: 1797250080, lat: 33.753889, lon: -44.549259, alt: 12118 },
  ]);
  const [gap] = flightGaps(flight.points);
  const path = initialPath(gap, intervals);
  const replay = replayPoints(flight.points, null, [path]);
  assert.equal(replay.length, 109);
  assert.deepEqual(solarEvents(flight.points), []);
  assert.deepEqual(solarEvents(replay), [
    { type: 'sunset', t: 1797196484 },
    { type: 'sunrise', t: 1797241969 },
  ]);
  const middle = sample(replay, (gap.a.t + gap.b.t) / 2);
  assert.ok(Math.abs(middle.lat - 35.19591) < 0.00001);
  assert.ok(Math.abs(middle.lon + 57.017745) < 0.00001);
  for (let t = gap.a.t + 1; t < gap.b.t; t += 79) {
    const p = sample(replay, t);
    assert.ok(p.reconstructed && !p.provisional && !p.gap);
  }
  const [corrected] = flightGaps([gap.a, { ...gap.b, alt: gap.b.alt + 1 }]);
  assert.ok(initialPath(corrected, intervals)[1].provisional);
});

test('a missing archive leaves an explicitly interpolated route until winds arrive', async () => {
  const [gap] = flightGaps([a, b]);
  const replay = replayPoints([a, b], null, [initialPath(gap, {})]);
  for (const t of [a.t + 1, start + 7200, b.t - 1]) {
    const p = sample(replay, t);
    assert.ok(p.provisional && !p.gap && !p.reports);
  }
  const firstPass = await reconstruct(a, b, signal, async points => {
    if (points[0].t !== a.t) throw Error('Refinement failed');
    return winds(points);
  });
  const middle = sample(replayPoints([a, b], null, [firstPass]), start + 7200);
  assert.ok(middle.lat > 0.3 && !middle.provisional);
});

test('only gaps longer than one hour between airborne fixes of the same variant qualify', () => {
  assert.equal(GAP_SECONDS, 3600);
  const atLimit = { ...b, t: start + GAP_SECONDS + 1 };
  assert.equal(flightGaps([a, atLimit]).length, 1);
  assert.deepEqual(flightGaps([a, { ...atLimit, t: atLimit.t - 1 }]), []);
  assert.deepEqual(flightGaps([a, { ...b, variant: 'X' }]), []);
  assert.deepEqual(flightGaps([a, { ...b, alt: 12 }]), []);
  assert.deepEqual(flightGaps([{ ...a, alt: 12 }, b]), []);
  assert.notEqual(flightGaps([a, b])[0].key, flightGaps([a, { ...b, alt: b.alt + 1 }])[0].key);
});

test('the 08:10 EST launch joins the first WSPR fix with archived ascent winds', () => {
  const history = JSON.parse(readFileSync('public/history.json'));
  const { fixes, lastHeard } = decodeReports(history, history.frames);
  const augmented = withLaunch(fixes);
  assert.equal(augmented.length, fixes.length + 1);
  assert.equal(withLaunch(augmented), augmented);
  assert.ok(fixes.every(fix => !fix.launch));
  const [flight, ...tests] = tracks(augmented);
  assert.deepEqual(tests, tracks(fixes).slice(1));
  const [a, b] = flight.points;
  assert.ok(a.launch && !a.reports && !a.projected);
  assert.deepEqual([a.t, a.lat, a.lon, a.alt, a.km], [1797167400, 40.694462, -73.963566, 30, 0]);
  assert.equal(b.t - a.t, 8400);
  assert.ok(lastHeard >= flight.points.at(-1).t);
  const { intervals } = JSON.parse(readFileSync('public/winds.json'));
  const paths = flightGaps(flight.points).map(gap => initialPath(gap, intervals));
  const replay = replayPoints(flight.points, null, paths);
  assert.equal(sample(replay, a.t), a);
  const middle = sample(replay, a.t + 4200);
  assert.ok(middle.reconstructed && !middle.provisional && !middle.launch && !middle.reports);
  assert.equal(middle.alt, 3264);
  assert.ok(Math.abs(middle.lat - 40.92533) < 0.0001);
  assert.ok(Math.abs(middle.lon + 73.59597) < 0.0001);
  const fix = sample(replay, b.t);
  assert.deepEqual({ ...fix, km: b.km }, b);
  assert.ok(fix.km > b.km);
});

test('the start of the ascent uses near-surface winds below the first pressure level', async t => {
  const point = { t: start, lat: 40.69, lon: -73.96, alt: 30 };
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(new URL(url).searchParams.get('hourly'), /wind_speed_10m,wind_direction_10m/);
    return Response.json({ hourly: {
      time: [start], wind_speed_10m: [2], wind_direction_10m: [180],
      wind_speed_1000hPa: [10], wind_direction_1000hPa: [270], geopotential_height_1000hPa: [230],
    } });
  });
  const [wind] = await historicalWinds([point], signal);
  assert.ok(Math.abs(wind.east) < 1e-9);
  assert.equal(wind.north, 2);
});

test('wind reconstruction curves across the date line, resamples and preserves both fixes', async () => {
  const calls = [];
  const path = await reconstruct(a, b, signal, async points => {
    calls.push(points);
    return winds(points);
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].some(p => p.lat > 0.3));
  assert.equal(path[0], a);
  assert.equal(path.at(-1), b);
  for (const [i, p] of path.entries()) {
    assert.ok(Math.abs(p.lon) > 178);
    if (i) assert.ok(p.t > path[i - 1].t && p.t - path[i - 1].t <= 600);
    if (p === a || p === b) continue;
    assert.ok(p.projected && p.reconstructed);
    assert.equal(p.reports, undefined);
  }
  const middle = path.find(p => p.t === start + 7200);
  assert.ok(middle.lat > 0.3);
  assert.equal(middle.alt, 12100);
});

test('replay joins historical drift to reported fixes and the current projection without jumps', async () => {
  const path = await reconstruct(a, b, signal, winds);
  const projected = advance(b, { east: 20, north: 0 }, 600);
  const replay = replayPoints([a, b], [b, projected], [path]);
  assert.ok(replay.every((p, i) => !i || (p.km > replay[i - 1].km && p.t > replay[i - 1].t)));
  for (const t of [a.t + 1, start + 7200, b.t - 1]) {
    const p = sample(replay, t);
    assert.ok(p.reconstructed && p.projected && Number.isFinite(p.speed));
    assert.equal(p.reports, undefined);
  }
  assert.equal(sample(replay, a.t), a);
  const fix = sample(replay, b.t);
  assert.ok(fix.km > b.km);
  assert.deepEqual({ ...fix, km: b.km }, b);
  assert.ok(!sample(replay, b.t + 1).reconstructed);
  assert.ok(Math.abs(replay.at(-1).km - fix.km - (projected.km - b.km)) < 1e-9);
  const late = { ...a, t: a.t + 7200, km: b.km / 2 };
  assert.deepEqual(replayPoints([a, late, b], null, [path]), [a, late, b]);
  assert.ok(sample(replayPoints([a, b], null), late.t).gap);
});

test('historical requests cover the UTC hour boundaries and allow recent archive delays', async t => {
  const urls = [];
  const hour = start - 1800;
  const profile = { hourly: {
    time: [hour, hour + 3600, hour + 7200],
    wind_speed_200hPa: [10, 20, 30], wind_direction_200hPa: [270, 270, 270],
    geopotential_height_200hPa: [12000, 12000, 12000],
  } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(new URL(url));
    assert.equal(options.cache, 'no-store');
    assert.equal(options.credentials, 'omit');
    if (urls.length === 2) return new Response(null, { status: 503 });
    return Response.json(urls.length === 1 ? [profile, profile] : profile);
  });
  const actual = await historicalWinds([a, { ...a, t: start + 3600 }], signal);
  assert.deepEqual(actual.map(w => w.east), [15, 25]);
  assert.deepEqual(await historicalWinds([a, { ...a, t: start + 3600 }], signal), actual);
  assert.equal(urls.length, 1);
  assert.equal(urls[0].hostname, 'historical-forecast-api.open-meteo.com');
  assert.equal(urls[0].searchParams.get('start_hour'), '2024-08-01T22:00');
  assert.equal(urls[0].searchParams.get('end_hour'), '2024-08-02T00:00');
  t.mock.method(Date, 'now', () => (start + 7200) * 1000);
  assert.equal((await historicalWinds([a], signal))[0].east, 15);
  assert.equal(urls[2].hostname, 'api.open-meteo.com');
  assert.equal(urls[2].search, urls[1].search);
});

test('missing weather and cancelled requests leave the gap intact', async () => {
  await assert.rejects(reconstruct(a, b, signal, async () => { throw Error('missing'); }), /missing/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(reconstruct(a, b, controller.signal), { name: 'AbortError' });
  assert.equal(sample(flight.points, start + 1).gap, true);
});
