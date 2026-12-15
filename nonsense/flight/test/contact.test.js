import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { epoch, flightReports, partialSections, replayPoints, sample } from '../public/src/data.js';
import { contactCutoff, forecastWindows, solarEvents, sunAngle } from '../public/src/earth.js';
import { flightGaps, initialPath } from '../public/src/gaps.js';
import { View } from '../public/src/view.js';

test('valid partial radio frames establish the cutoff, without creating extra position fixes', () => {
  const history = JSON.parse(readFileSync('public/history.json'));
  const { intervals } = JSON.parse(readFileSync('public/winds.json'));
  const frames = history.frames.filter(r => r[0] <= epoch('2026-12-14 14:58:00'));
  const last = epoch('2026-12-13 19:16:00');
  const { flights: [flight] } = flightReports(history, [
    ...frames.reverse(), [last, 'ZL3XYZ', 'FM69', 2],
    [last + 3600, 'ZL3XXZ', 'FM69', 1], [last + 7200, 'ZL3XYZ', 'BAD', 1],
  ]);
  assert.equal(flight.contacts.filter(t => t === last).length, 1);
  assert.ok(!flight.contacts.includes(last + 3600) && !flight.contacts.includes(last + 7200));
  assert.ok(!flight.points.some(p => p.t === last));
  const gaps = flightGaps(flight.points).map(g => initialPath(g, intervals));
  const path = replayPoints(flight.points, null, gaps);
  const { count, angle } = contactCutoff(path, flight.contacts, flight.contacts.at(-1));
  assert.equal(count, 3);
  assert.ok(Math.abs(angle - 18.56) < 0.01);
});

const midnight = epoch('2026-03-20 00:00:00');
const hour = 3600;
const path = Array.from({ length: 49 }, (_, i) => ({
  t: midnight + hour * i, lat: 0, lon: 0, alt: 12000, km: i, projected: true, forecasted: i > 0,
}));

test('partial contacts follow the existing route through wind gaps and short fix intervals', () => {
  const config = JSON.parse(readFileSync('public/history.json'));
  const { intervals } = JSON.parse(readFileSync('public/winds.json'));
  const { flights: [track] } = flightReports(config, config.frames);
  const gaps = flightGaps(track.points).map(g => initialPath(g, intervals));
  const replay = replayPoints(track.points, null, gaps);
  const sections = partialSections(replay, track.partials, replay.at(-1).t);
  const last = epoch('2026-12-13 19:16:00');
  const evening = sections.find(s => s.marker.t === last);
  assert.equal(evening.start, epoch('2026-12-13 18:24:00'));
  assert.equal(evening.end, last + config.slot);
  assert.deepEqual(evening.marker, sample(replay, last));
  assert.ok(evening.marker.reconstructed);
  assert.ok(!track.points.some(p => p.t === last));
  const direct = partialSections(track.points, track.partials, track.points.at(-1).t);
  assert.ok(!direct.some(s => s.marker.t === last));
  assert.ok(direct.some(s => s.start === epoch('2026-12-14 13:08:00')));
});

test('partial ranges respect radio silence, the present and late completion of a fix', () => {
  const config = JSON.parse(readFileSync('public/history.json'));
  const time = epoch('2026-12-13 15:30:00');
  const full = config.frames.filter(r => r[0] >= time && r[0] < time + 480);
  const next = full.map(([t, ...rest]) => [t + 600, ...rest]);
  const get = rows => flightReports(config, [...full, ...rows]).flights[0];
  assert.deepEqual(get([]).partials, []);
  const extra = [time + 3600, 'ZL3XYZ', 'FM69', 2];
  const partial = get([extra, next[0], next[0], next[2], [time + 1200, 'ZL3XXZ', 'FM69', 1]]);
  assert.deepEqual(partial.partials, [
    { start: time + 600, last: time + 840, end: time + 960 },
    { start: time + 3600, last: time + 3600, end: time + 3720 },
  ]);
  const fix = partial.points.at(-1);
  const drift = [fix, { ...fix, t: time + 900, projected: true },
    { ...fix, t: time + 1500, projected: true, forecasted: true }];
  const runs = partialSections(drift, partial.partials, time + 900);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].points.at(-1).t, time + 900);
  assert.deepEqual(get(next).partials, []);
  assert.equal(get(next).points.at(-1).t, time + 600);
});

test('an active transmission window does not contribute a premature shutdown', () => {
  const history = path.map(p => ({ ...p, forecasted: false }));
  const t = midnight + 16 * hour;
  const times = [t - 600, t];
  assert.deepEqual(contactCutoff(history, times, t + 1800), { angle: null, count: 0 });
  assert.deepEqual(contactCutoff(history, times, t + 7200), { angle: sunAngle(history[16]), count: 1 });
  assert.equal(contactCutoff(history, [t], t + 7200).count, 0);
});

test('forecast circles belong to the learned angle and preserve the underlying sunrise times', () => {
  const sunrise = solarEvents(path);
  const runs = forecastWindows(path, 18);
  assert.deepEqual(runs.map(w => w.online), [false, true, false, true, false]);
  assert.equal(runs[0].points[0], path[0]);
  assert.equal(runs.at(-1).points.at(-1), path.at(-1));
  for (let i = 1; i < runs.length; i++) {
    const edge = runs[i].points[0];
    assert.equal(edge, runs[i - 1].points.at(-1));
    assert.ok(Math.abs(sunAngle(edge) - 18) < 0.003);
    assert.ok(edge.forecasted);
    assert.equal(edge.t > sunrise[i - 1].t, runs[i].online);
  }
  assert.deepEqual(solarEvents(path), sunrise);
  assert.deepEqual(forecastWindows(path, null), [{ online: null, points: path }]);
  const polar = path.map(p => ({ ...p, lat: 89 }));
  assert.deepEqual(forecastWindows(polar, 18).map(w => w.online), [false]);
});

test('photo hit testing follows actual zoom and geometry independently of preset selection', () => {
  const view = Object.create(View.prototype);
  Object.assign(view, { w: 800, h: 600, cam: {}, mode: 'route' });
  const at = (range, target) => {
    view.cam.range = range;
    view.rig = { hitsPhotoTarget: name => name === target };
    return view.photoAt(400, 300);
  };
  assert.equal(at(0.4, 'probe'), 'probe');
  assert.equal(at(2.3, 'balloon'), 'balloon');
  assert.equal(at(20, 'contraption'), 'contraption');
  assert.equal(at(20, null), null);
  assert.equal(at(200, 'contraption'), null);
  view.transition = {};
  assert.equal(at(0.34, 'probe'), null);
});
