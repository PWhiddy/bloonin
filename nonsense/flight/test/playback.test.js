import test from 'node:test';
import assert from 'node:assert/strict';
import { replayPoints, sample } from '../public/src/data.js';
import { remainingWindows, splitForecast } from '../public/src/playback.js';

const fix = { t: 0, lat: 0, lon: 179.7, alt: 12000, km: 0, speed: 100 };
const point = (t, lon) => Object.freeze({
  ...fix, t, lon, km: t / 36, projected: true, forecasted: t > 600,
});
const projection = Object.freeze([fix, point(600, 179.9)]);
const outlook = Object.freeze([projection.at(-1), point(1200, -179.9), point(1800, -179.7)]);

test('live time follows UTC across a date-line crossing and a sleeping tab', () => {
  const original = replayPoints([fix], projection, [], outlook);
  for (const now of [600, 601, 602, 900, 1199, 1200, 1201, 1700]) {
    const { drift, future } = splitForecast(projection, outlook, now);
    const present = drift.at(-1);
    assert.equal(present, future[0]);
    assert.equal(present.t, now);
    assert.equal(present.lon, sample(original, now).lon);
    assert.equal(present.km, sample(original, now).km);
    assert.ok(present.projected && !present.forecasted);
    assert.ok(drift.every(p => p.t <= now && !p.forecasted));
    assert.ok(future.slice(1).every(p => p.t > now && p.forecasted));
    const replay = replayPoints([fix], drift, [], future);
    assert.ok(replay.every((p, i) => !i || p.t > replay[i - 1].t));
    assert.equal(replay.filter(p => p.t === now).length, 1);
    assert.ok(!sample(replay, now - 1).forecasted);
    assert.ok(sample(replay, now + 1).forecasted);
  }
});

test('partial or expired wind data cannot move the live cursor past the last available point', () => {
  assert.deepEqual(splitForecast(null, null, 3000), { drift: null, future: null });
  assert.deepEqual(splitForecast(projection, null, 3000), { drift: projection, future: null });
  for (const now of [1800, 3000]) {
    const { drift, future } = splitForecast(projection, outlook, now);
    assert.equal(future, null);
    assert.equal(drift.at(-1).t, 1800);
    assert.ok(drift.every(p => !p.forecasted));
  }
});

test('live ticks move the first forecast stroke while preserving solar transitions', () => {
  const edge = sample(outlook, 800);
  const windows = [
    { online: false, points: [outlook[0], edge] },
    { online: true, points: [edge, ...outlook.slice(1)] },
  ];
  for (const now of [601, 799, 800, 801, 1200, 1499, 1800]) {
    const present = splitForecast(projection, outlook, now).drift.at(-1);
    const remaining = remainingWindows(windows, present);
    if (now === 1800) assert.deepEqual(remaining, []);
    else {
      assert.equal(remaining[0].points[0], present);
      assert.equal(remaining[0].online, now >= 800);
      assert.ok(remaining[0].points.slice(1).every(p => p.t > now));
      if (now < 800) assert.equal(remaining[1], windows[1]);
    }
  }
  assert.equal(windows[0].points[0], outlook[0]);
  assert.deepEqual(windows[1].points, [edge, ...outlook.slice(1)]);
});
