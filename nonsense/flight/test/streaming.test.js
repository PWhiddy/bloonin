import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, PerspectiveCamera } from '../public/lib/three.module.js';
import { R, distance, replayPoints, sample } from '../public/src/data.js';
import { basis, normal } from '../public/src/earth.js';
import { visibleTiles, tile, parent, region } from '../public/src/lod.js';
import { loadTile, Terrain } from '../public/src/terrain.js';
import { windAt, project, forecastPath, maxAge } from '../public/src/wind.js';

function tiles(alt, pitch, height = 800, lon = -72.85) {
  const camera = new PerspectiveCamera(43, 1.6, 1, 58000000);
  camera.position.set(0, Math.sin(pitch), Math.cos(pitch));
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const axes = basis(40.9, lon).multiply(new Matrix4().extractRotation(camera.matrixWorld));
  return visibleTiles(normal(40.9, lon).multiplyScalar(R + alt), axes, camera.projectionMatrix, height);
}

test('LOD follows view direction, altitude and physical pixel count', () => {
  const down = tiles(6500, 1.56);
  const far = tiles(650000, 1.56);
  assert.ok(down.length && far.length);
  assert.ok(down[0].z >= 15 && down[0].z > far[0].z);
  assert.ok(down[0].z > tiles(6500, 1.56, 400)[0].z);
  assert.equal(tiles(12000, -0.6).length, 0);
  const horizon = tiles(12000, 0.23);
  assert.ok(new Set(horizon.map(t => t.z)).size >= 4);
  assert.ok(horizon.length <= 104);
  assert.ok(tiles(22000000, 1.56).length > 0);
});

test('tiles span the antimeridian without overlapping ancestors', () => {
  const view = tiles(6500, 1.55, 800, 179.999);
  const ids = new Set(view.map(t => t.id));
  assert.ok(view.some(t => t.x === 0) && view.some(t => t.x === 2 ** t.z - 1));
  for (let t of view) {
    while (t.z) {
      t = parent(t);
      assert.ok(!ids.has(t.id));
    }
  }
  assert.deepEqual(region(tile(13, 6, 5), tile(3, 1, 3)), [0.25, 0.5, 0.25]);
});

test('remote satellite and elevation requests bypass storage and cancel when disabled', async () => {
  const fetch = globalThis.fetch;
  const seen = [];
  try {
    globalThis.fetch = async (url, options) => {
      seen.push([url, options.cache, options.credentials]);
      return { ok: false };
    };
    const address = tile(4876, 6148, 14);
    for (const dem of [true, false]) {
      await assert.rejects(loadTile(address, dem, new AbortController().signal));
    }
    assert.match(seen[0][0], /^https:\/\/elevation-tiles-prod\.s3\.amazonaws\.com\/terrarium\/14\/4876\/6148.png$/);
    assert.match(seen[1][0], /^https:\/\/server\.arcgisonline\.com\/.*\/14\/6148\/4876\?blankTile=false$/);
    for (const [, cache, credentials] of seen) assert.deepEqual([cache, credentials], ['no-store', 'omit']);
    const terrain = new Terrain();
    const controller = new AbortController();
    terrain.resources.set('old', { controller });
    terrain.update(null, null, null, null, null, 0, false, true, 300);
    assert.equal(controller.signal.aborted, true);
    assert.equal(terrain.resources.size, 0);
    assert.equal(seen.length, 2);
  } finally {
    globalThis.fetch = fetch;
  }
});

test('pressure interpolation uses actual heights, UTC and wind-from angles across north', () => {
  const profile = {
    time: [0, 3600],
    geopotential_height_250hPa: [10400, 10400], geopotential_height_200hPa: [12000, 12000],
    wind_speed_250hPa: [10, 20], wind_speed_200hPa: [20, 30],
    wind_direction_250hPa: [350, 350], wind_direction_200hPa: [10, 10],
  };
  const w = windAt(profile, [250, 200], 11200, 1800);
  assert.ok(Math.abs(w.north + 20 * Math.cos(Math.PI / 18)) < 1e-9);
  assert.ok(Math.abs(w.east + 5 * Math.sin(Math.PI / 18)) < 1e-9);
  assert.throws(() => windAt(profile, [250, 200], 14000, 1800));
  assert.throws(() => windAt(profile, [250, 200], 11200, 4000));
  profile.wind_speed_200hPa[1] = null;
  assert.throws(() => windAt(profile, [250, 200], 11200, 1800));
});

test('drift integrates along the route to exactly now without editing the last fix', async () => {
  const fix = Object.freeze({ lat: 0, lon: 179.9, alt: 12000, t: 200, km: 12 });
  const signal = new AbortController().signal;
  const samples = [];
  const winds = async p => {
    samples.push(p.lon);
    return { east: 40, north: 0 };
  };
  const projected = await project(fix, fix.t + 7500, signal, winds);
  const end = projected.at(-1);
  assert.equal(projected[0], fix);
  assert.equal(end.t, 7700);
  assert.equal(end.alt, fix.alt);
  assert.equal(end.projected, true);
  assert.equal(end.speed, 144);
  assert.ok(end.lon < -177 && end.lon > -178);
  assert.equal(new Set(samples).size, 4);
  assert.ok(Math.abs(distance(fix, end) - 300000 * R / (R + fix.alt)) < 1e-4);
  await assert.rejects(project(fix, fix.t + 1, signal, async () => { throw Error('offline'); }));
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(project(fix, fix.t + 1, stop.signal, winds));
});

test('drift accepts a 72-hour-old fix and stops one second later', async () => {
  const fix = { lat: 36.7, lon: -175.5, alt: 11872, t: 200, km: 0 };
  const signal = new AbortController().signal;
  const until = fix.t + 72 * 3600;
  assert.equal(maxAge, until - fix.t);
  const path = await project(fix, until, signal, async () => ({ east: 30, north: 0 }));
  assert.equal(path.at(-1).t, until);
  assert.deepEqual(await project(fix, until + 1, signal, assert.fail), []);
});

test('replay crosses the last report and midnight without mixing estimates into reports', () => {
  const fix = Object.freeze({ t: 86100, lat: 40, lon: 179, alt: 12000, km: 10, reports: 4 });
  const reports = Object.freeze([{ ...fix, t: 85500, lon: 178 }, fix]);
  const drift = [fix,
    { t: 86700, lat: 40, lon: -179, alt: 12000, km: 20, speed: 60, projected: true },
    { t: 87300, lat: 40, lon: -178, alt: 12000, km: 32, speed: 84, projected: true },
  ];
  const sequence = replayPoints(reports, drift);
  assert.deepEqual(sequence.map(p => p.t), [85500, 86100, 86700, 87300]);
  assert.equal(sample(sequence, fix.t), fix);
  assert.ok(!sample(sequence, fix.t - 1).projected);
  assert.ok(sample(sequence, fix.t + 1).projected);
  const midnight = sample(sequence, 86400);
  assert.ok(midnight.projected && midnight.interpolated);
  assert.equal(midnight.reports, undefined);
  assert.equal(Math.abs(midnight.lon), 180);
  assert.equal(midnight.km, 15);
  assert.equal(sample(sequence, 87000).speed, 72);
  assert.equal(sample(sequence, 87300), drift.at(-1));
  assert.equal(replayPoints(reports, null), reports);
  assert.equal(replayPoints(reports, drift.slice(1)), reports);
  assert.equal(reports.length, 2);
});

test('forecast follows changing hourly winds from now through exactly 48 hours', async t => {
  const hour = 3600, now = 500000 * hour + 1573;
  const signal = new AbortController().signal;
  const present = Object.freeze({ lat: 0, lon: 179.9, alt: 12000, t: now, km: 12, projected: true });
  const queries = [];
  t.mock.method(Date, 'now', () => now * 1000);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const q = new URL(url).searchParams;
    assert.equal(options.cache, 'no-store');
    assert.equal(q.get('wind_speed_unit'), 'ms');
    const lons = q.get('longitude').split(',').map(Number);
    const start = q.has('start_hour') ? Date.parse(q.get('start_hour') + 'Z') / 1000 : now - 1573;
    const end = q.has('end_hour') ? Date.parse(q.get('end_hour') + 'Z') / 1000 : start + 2 * hour;
    queries.push({ start, end, lons });
    const time = Array.from({ length: 1 + (end - start) / hour }, (_, i) => start + i * hour);
    const hourly = {
      time,
      wind_speed_200hPa: time.map(s => s < now + 24 * hour ? 20 : 35),
      wind_direction_200hPa: time.map(() => 270),
      geopotential_height_200hPa: time.map(() => 12000),
    };
    return Response.json(lons.length === 1 ? { hourly } : lons.map(() => ({ hourly })));
  });
  const path = await forecastPath(present, signal);
  assert.equal(path[0], present);
  assert.equal(path.at(-1).t, now + 48 * hour);
  assert.ok(path.slice(1).every((p, i) => p.forecasted && p.projected && !p.reports &&
    p.t > path[i].t && p.t - path[i].t <= 600 && p.km > path[i].km && p.alt === present.alt));
  assert.equal(path[1].speed, 72);
  assert.equal(path.at(-1).speed, 126);
  assert.ok(path.at(-1).lon > -140 && path.at(-1).lon < -135);
  assert.ok(queries.at(-1).end >= path.at(-1).t);
  assert.ok(queries.some(q => q.lons.length > 1 && q.lons.at(-1) < 0));
  assert.ok(queries.length < 20);
  const count = queries.length;
  await forecastPath({ ...present, t: now + 60 }, signal);
  assert.equal(queries.length, count);
  await assert.rejects(forecastPath(present, AbortSignal.abort()), { name: 'AbortError' });
});

test('replay keeps the current estimate and forecast distinct without duplicating their join', () => {
  const fix = { t: 0, lat: 40, lon: -10, alt: 12000, km: 10, reports: 4 };
  const now = { t: 120, lat: 40, lon: -9.9, alt: 12000, km: 18, speed: 60, projected: true };
  const future = { ...now, t: 720, lon: -9.8, km: 26, forecasted: true };
  const projection = [fix, now], outlook = [now, future];
  const points = replayPoints([fix], projection, [], outlook);
  assert.deepEqual(points, [fix, now, future]);
  assert.equal(sample(points, 120), now);
  assert.ok(!sample(points, 119).forecasted);
  assert.ok(sample(points, 121).forecasted);
  assert.equal(sample(points, 420).km, 22);
  assert.equal(sample(points, 720), future);
  assert.deepEqual(replayPoints([fix], null, [], outlook), [fix]);
  assert.deepEqual(replayPoints([fix], projection, [], [{ ...now, t: 121 }, future]), projection);
});
