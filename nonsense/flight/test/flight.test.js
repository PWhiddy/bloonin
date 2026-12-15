import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decode, decodeReports, tracks, epoch, sample, regionAt, distance, query } from '../public/src/data.js';
import { basis, normal, ephemeris } from '../public/src/earth.js';
import { Vector3 } from '../public/lib/three.module.js';

const history = JSON.parse(fs.readFileSync('public/history.json'));
const list = decode(history, history.frames);
const dec = list.filter((p) => p.t >= epoch('2026-12-13 00:00:00') && p.t < epoch('2026-12-13 18:24:00'));
test('every archived fix matches wspr_decode.py', () => {
  assert.deepEqual(
    list.map(({ reports, ...p }) => p),
    history.fixes.map((m) => ({
      t: epoch(m.time_utc),
      variant: m.variant,
      lat: m.latitude,
      lon: m.longitude,
      alt: m.altitude_meters,
      temp: m.temperature_celsius,
    })),
  );
  assert.equal(dec.length, 18);
});
test('call families, incomplete reports, duplicates and ambiguity', () => {
  const rows = history.frames.filter((r) => r[0] >= dec[0].t && r[0] < dec[0].t + 480);
  const extra = rows.at(-1);
  assert.deepEqual(decode(history, rows.slice(0, 3)), []);
  assert.deepEqual(decode(history, [...rows.slice(0, 3), [extra[0], 'ZL3XXT', extra[2], 1]]), []);
  assert.deepEqual(decode(history, [...rows, extra]), [dec[0]]);
  assert.deepEqual(decode(history, [...rows, [rows[0][0], rows[0][1], 'AA00', 1]]), []);
  assert.deepEqual(decode(history, [...rows, [rows[0][0] + 1, rows[0][1], 'AA00', 1]]), [dec[0]]);
});
test('partial late reports do not change last confirmed position', () => {
  const late = history.frames.filter((r) => r[0] < epoch('2026-12-13 23:00:00'));
  assert.equal(decode(history, late).at(-1).t, epoch('2026-12-13 18:16:00'));
});
test('last heard includes a valid partial message without advancing the fix', () => {
  const t = dec[0].t;
  const rows = history.frames.filter(r => r[0] >= t && r[0] < t + 480);
  const message = [t + 600, 'ZL3XYZ', 'FN30', 1];
  const invalid = [
    [t + 720, 'UNKNOWN', 'FN30', 1],
    [t + 840, 'ZL3XYZ', 'BAD', 1],
    [t + 961, 'ZL3XYZ', 'FN30', 1],
  ];
  assert.equal(decodeReports(history, invalid).lastHeard, null);
  assert.deepEqual(decodeReports(history, [message]), { lastHeard: message[0], fixes: [] });
  assert.deepEqual(decodeReports(history, [message, ...rows, ...invalid]), {
    lastHeard: message[0], fixes: [dec[0]],
  });
});
test('local geography dataset distinguishes islands, oceans, lakes and countries', () => {
  const regions = JSON.parse(gunzipSync(fs.readFileSync('public/maps/regions.gz')));
  for (const [lat, lon, expected] of [
    [40.906481, -72.857407, 'United States'],
    [39.87537, -68.985556, 'North Atlantic Ocean'],
    [51.51, -0.1, 'United Kingdom'],
    [44, -87, 'Lake Michigan'],
    [35.7, 139.7, 'Japan'],
  ]) {
    assert.equal(regionAt(regions, lat, lon), expected);
  }
});
test('route length and speed use consecutive fixes with actual time intervals', () => {
  const [flight] = tracks(dec);
  assert.equal(flight.length.toFixed(0), '347702');
  assert.equal(flight.points.at(-1).speed.toFixed(1), '150.3');
  assert.equal(flight.points[0].speed, null);
  const between = sample(flight.points, dec[0].t + 300);
  assert.equal(between.alt, (6498 + 6939) * 0.5);
  assert.ok(between.interpolated);
  assert.equal(sample(flight.points, dec[0].t).interpolated, undefined);
});
test('date line crossing and missing intervals', () => {
  const a = { lat: 0, lon: 179.9, t: 0, alt: 1700 },
    b = { ...a, t: 600, lon: -179.9 };
  assert.ok(distance(a, b) < 23000);
  assert.equal(Math.abs(sample([a, b], 300).lon), 180);
  assert.equal(sample([a, { ...b, t: 36000 }], 18000).gap, true);
});
test('local vertical and solar direction against Astral without refraction', () => {
  const p = dec.at(-1),
    u = normal(p.lat, p.lon);
  assert.ok(new Vector3(0, 1, 0).applyMatrix4(basis(p.lat, p.lon)).distanceTo(u) < 1e-9);
  const el = (t) => (Math.asin(ephemeris(t).sun.dot(u)) * 180) / Math.PI;
  assert.ok(Math.abs(el(p.t) - 22.292382) < 0.01);
  assert.ok(Math.abs(el(p.t + 43200) + 62.198224) < 0.01);
});
test('refresh requests the same band and callsigns, and rejects incomplete responses', async () => {
  const old = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      const sql = new URL(url).searchParams.get('query');
      assert.match(sql, /FROM wspr.rx WHERE band = 14 /);
      for (const [, sign] of Object.values(history.families).flat()) assert.ok(sql.includes(sign));
      return Response.json({ data: [{ t: 120, tx_sign: 'ZL3XYZ', tx_loc: 'FN30', n: '7' }], rows: 1 });
    };
    assert.deepEqual(await query(history, 100, 200), [[120, 'ZL3XYZ', 'FN30', 7]]);
    globalThis.fetch = async () => Response.json({ data: [], rows: 10 });
    await assert.rejects(query(history, 100, 200));
  } finally {
    globalThis.fetch = old;
  }
});
