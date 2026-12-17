import { test } from 'node:test';
import assert from 'node:assert/strict';
import { R, distance, replayPoints, wrap } from '../public/src/data.js';
import { corridor } from '../public/src/corridor.js';
import { normal } from '../public/src/earth.js';
import { advance } from '../public/src/wind.js';
import { envelope, propagate, uncertainty } from '../public/src/uncertainty.js';

const hour = 3600;
const start = { lat: 0, lon: 179.9, t: 1797318000, alt: 12176, km: 0 };
function route(hours) {
  const path = [start];
  while (path.at(-1).t < start.t + hours * hour)
    path.push(advance(path.at(-1), { east: 25, north: 0 }, 600));
  return path;
}
const winds = Array.from({ length: 40 }, (_, i) =>
  [8 * Math.cos(i * Math.PI / 20), 3 * Math.sin(i * Math.PI / 20)]);
const field = (hours, values = winds) =>
  ({ t: start.t + hours * hour, values, dx: [0, 0], dy: [0, 0] });
const metres = (a, b) => distance(a, b) * (1 + a.alt / R);

test('coherent winds give a widening band and a rounded end across the date line', () => {
  const path = route(1);
  const { left, right, tip } = envelope(path, propagate(path, [field(0), field(1)]));
  assert.equal(metres(left[0], start), 0);
  assert.equal(metres(right[0], start), 0);
  assert.ok(left.every((p, i) => p.t === path[i].t && Math.abs(p.lon) <= 180));
  for (let i = 1; i < left.length; i++) {
    assert.ok(left[i].lat > left[i - 1].lat && right[i].lat < right[i - 1].lat);
  }
  assert.deepEqual(tip[0], left.at(-1));
  assert.deepEqual(tip.at(-1), right.at(-1));
  const end = path.at(-1), nose = tip[(tip.length - 1) / 2];
  assert.ok(nose.lon > end.lon);
  assert.ok(Math.abs(metres(end, nose) - 8 * hour) < 1);
  assert.ok(Math.abs(metres(end, tip[0]) - 3 * hour) < 1);
  assert.ok(tip.every(p => p.alt === start.alt && p.t === end.t && Number.isFinite(p.lat)));
});

test('spread starts at the last fix and carries through the present without a reset', () => {
  const drift = route(2), now = drift.at(-1);
  const outlook = [now, ...route(50).slice(drift.length).map(p => ({ ...p, forecasted: true }))];
  const path = replayPoints(drift, outlook);
  const fields = [field(0), field(50)];
  const band = envelope(path, propagate(path, fields));
  const present = drift.length - 1;
  const width = i => metres(band.left[i], band.right[i]);
  assert.equal(band.left[0].t, start.t);
  assert.equal(width(0), 0);
  assert.ok(width(1) > 0);
  assert.equal(band.left.filter(p => p.t === now.t).length, 1);
  assert.ok(width(present - 1) < width(present) && width(present) < width(present + 1));
  assert.equal(band.tip[0].t, now.t + 48 * hour);

  // An unavailable forecast still leaves a full estimate from the fix to now.
  const offline = replayPoints(drift, null);
  const past = envelope(offline, propagate(offline, fields));
  assert.deepEqual(past.left, band.left.slice(0, drift.length));
  assert.equal(past.tip[0].t, now.t);
});

test('a short final offline step does not fold the outlines back at the forecast join', () => {
  const path = route(2), last = path.at(-1);
  const now = advance(last, { east: 25, north: 0 }, 1);
  path.push(now, advance(now, { east: 25, north: 2 }, 600));
  const band = envelope(path, propagate(path, [field(0), field(3)]));
  for (const side of [band.left, band.right]) {
    assert.ok(metres(side.at(-3), side.at(-2)) < 100);
  }
});

test('tilted ellipses that fold back across the date line leave a closed outer outline', () => {
  const path = [179, 179.4, 179.8, -179.8, -179.4].map((lon, i) => ({ ...start, lon, t: start.t + 600 * i }));
  const axes = [[0, 0, 0], [0, 10, 15], [50, 25, 30], [-50, 25, 30], [3, 30, 20]];
  const tracks = axes.map(([x, y, u]) => winds.map((_, i) => {
    const a = 2 * Math.PI * i / winds.length;
    return [1000 * (x * Math.cos(a) + u * Math.sin(a)), 1000 * y * Math.cos(a)];
  }));
  const band = envelope(path, tracks);
  assert.ok(wrap(band.left[3].lon - band.left[2].lon) < 0, 'the original side goes backwards');
  const { points, faces, edges } = corridor(band);
  const radius = R + start.alt;
  assert.ok(points.every(p => p.x < 0 && Math.abs(p.length() - radius) < 1e-6));
  const planes = faces.map(face => face.map((i, j) =>
    points[i].clone().cross(points[face[(j + 1) % face.length]]).normalize()));
  const inside = (p, tolerance) => planes.some(face => face.every(n => n.dot(p) > tolerance));
  for (const { lat, lon } of path) assert.ok(inside(normal(lat, lon).multiplyScalar(radius), -.01));
  for (const p of [path[0], band.tip[24]]) {
    const target = normal(p.lat, p.lon).multiplyScalar(radius);
    assert.ok(edges.some(([i]) => points[i].distanceTo(target) < .01), 'start and rounded tip are visible');
  }
  for (const [i, j] of edges) {
    assert.ok(edges.some(([k]) => points[j].distanceTo(points[k]) < .01), 'no open ends');
    assert.ok(!inside(points[i].clone().lerp(points[j], .5), .01), 'no strokes inside the fill');
  }
});

test('zero spread along a straight track produces no spurious uncertainty outline', () => {
  const path = route(1);
  const band = envelope(path, path.map(() => winds.map(() => [0, 0])));
  assert.deepEqual(corridor(band), { points: [], faces: [], edges: [] });
});

test('opposing winds can reconverge and local wind shear can increase dispersion', () => {
  const path = route(1);
  const reversed = winds.map(([x, y]) => [-x, -y]);
  const converging = propagate(path, [field(0), field(1, reversed)]);
  assert.ok(Math.hypot(...converging[3][0]) > 7000);
  assert.ok(Math.hypot(...converging.at(-1)[0]) < 1);
  const shear = [field(0), field(1)].map(f => ({ ...f, dx: [4, 0] }));
  assert.ok(propagate(path, shear).at(-1)[0][0] > 8 * hour);
});

test('the 90% ellipse excludes extreme outliers and adds no artificial spread', () => {
  const path = route(1);
  const offsets = [...winds, [800, 0], [-800, 0], [0, 300], [0, -300]];
  const tracks = path.map(() => offsets.map(() => [0, 0]));
  tracks[tracks.length - 1] = offsets;
  const { left, right } = envelope(path, tracks);
  assert.deepEqual(left.slice(0, -1), right.slice(0, -1));
  assert.ok(Math.abs(metres(left.at(-1), right.at(-1)) - 6) < 0.01);
});

test('48-hour weather requests preserve complete members, reuse nearby winds and honor cancellation', async t => {
  const path = route(48), signal = new AbortController().signal;
  let now = start.t * 1000;
  t.mock.method(Date, 'now', () => now);
  let batches = 0, calls = 0, unavailable = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls++;
    if (unavailable) return { ok: false, status: 503 };
    const { pathname, searchParams: query } = new URL(url);
    const ensemble = pathname === '/v1/ensemble';
    assert.equal(options.cache, 'no-store');
    if (ensemble) {
      batches++;
      assert.equal(query.get('models'), 'ecmwf_ifs025');
    }
    const time = [];
    const timestamp = key => Date.parse(query.get(key) + 'Z') / 1000;
    for (let s = timestamp('start_hour'); s <= timestamp('end_hour'); s += hour) time.push(s);
    const hourly = { time };
    for (let id = 0; id < (ensemble ? 51 : 1); id++) {
      if (id === 15 && batches === 2) continue;
      const member = id ? '_member' + String(id).padStart(2, '0') : '';
      for (const [level, height] of [[200, 11800], [150, 13500]]) {
        const key = level + 'hPa' + member;
        hourly['geopotential_height_' + key] = time.map(() => height);
        hourly['wind_speed_' + key] = time.map(() => 23 + id % 5);
        hourly['wind_direction_' + key] = time.map(() => 267 + id % 7);
      }
    }
    return { ok: true, json: async () => query.get('latitude').split(',').map(() => ({ hourly })) };
  });
  const band = await uncertainty(path, signal);
  assert.equal(band.members, 50);
  assert.equal(batches, 3);
  assert.equal(calls, 6);
  assert.ok(metres(band.left.at(-1), band.right.at(-1)) > 10000);
  const later = dt => path.map(p => ({ ...p, t: p.t + dt }));
  const next = await uncertainty(later(60), signal);
  assert.equal(next.left[0].t, start.t + 60);
  const newFix = await uncertainty(path.slice(1), signal);
  assert.equal(metres(newFix.left[0], path[1]), 0);
  assert.equal(metres(newFix.right[0], path[1]), 0);
  assert.equal(calls, 6);
  await assert.rejects(uncertainty(path, AbortSignal.abort()), { name: 'AbortError' });
  // Refresh the local gradients, keeping compatible ensemble batches.
  now += 1800000;
  assert.deepEqual(await uncertainty(path, signal), band);
  assert.equal(batches, 3);
  assert.equal(calls, 9);
  now += 9000000;
  await uncertainty(path, signal);
  assert.equal(batches, 6);
  assert.equal(calls, 15);
  unavailable = true;
  await assert.rejects(uncertainty(path.map(p => ({ ...p, lat: p.lat + 1 })), signal), /503/);
  assert.equal(calls, 16);
  // Only the end advances when there has been no new fix for half an hour.
  await assert.rejects(uncertainty(route(48.5), signal), /503/);
  assert.equal(calls, 17);
  unavailable = false;
  await uncertainty(route(48.5), signal);
  assert.equal(calls, 19, 'only the missing endpoint and its gradient need a retry');
});
