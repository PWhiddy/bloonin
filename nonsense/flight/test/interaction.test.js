import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerspectiveCamera, Vector3 } from '../public/lib/three.module.js';
import { R, epoch, replayPoints } from '../public/src/data.js';
import { fitEarthCamera, solarEvents } from '../public/src/earth.js';
import { closestPathPoint, presetPose } from '../public/src/view.js';

test('preset travel eases at both ends and keeps the route in frame across zoom scales', () => {
  const probe = { yaw: 0, pitch: 0, focus: 0, range: 0.34, center: 0 };
  const route = { yaw: 1, pitch: 1, focus: 0, range: 5600000, center: 1 };
  const pose = t => presetPose(probe, route, t);
  assert.deepEqual(pose(0), probe);
  assert.deepEqual(pose(1.01), route);
  assert.ok(pose(.05).yaw < .002);
  assert.ok(pose(.95).yaw > .998);
  assert.ok(Math.abs(pose(.5).range - Math.sqrt(probe.range * route.range)) < 1e-6);
  for (let i = 0; i <= 100; i++) {
    const p = pose(i / 100);
    assert.ok(p.center * route.range <= p.range + 1e-6);
    const back = presetPose(route, probe, 1 - i / 100);
    assert.ok(Math.abs(p.range / back.range - 1) < 1e-8);
  }
});

test('orbital terrain stays separate from the sky even looking along the probe horizon', () => {
  const camera = new PerspectiveCamera(43, 1.6);
  const range = 22800000;
  const height = Math.hypot(R + 1, range) - R;
  fitEarthCamera(camera, height);
  const depth = d => new Vector3(0, 0, -d).applyMatrix4(camera.projectionMatrix).z;
  assert.ok(depth(height - 9000) > -1);
  assert.ok(depth(range) < 0.99);
  fitEarthCamera(camera, 12000);
  assert.ok(depth(3000) > -1 && depth(12000) < 1);
  fitEarthCamera(camera, 0);
  assert.ok(camera.near > 0 && camera.near < 1);
});

test('route picking follows the nearest stroke, its perspective and its endpoints', () => {
  const a = { x: 0, y: 10, depth: 10, t: 100 };
  const b = { x: 40, y: 10, depth: 30, t: 200 };
  const c = { ...a, y: 16, t: 300 };
  const d = { ...b, y: 16, t: 400 };
  const segments = [[a, b], [c, d]];
  assert.deepEqual(closestPathPoint(segments, 20, 12), { x: 20, y: 10, t: 125 });
  assert.deepEqual(closestPathPoint(segments, 20, 15), { x: 20, y: 16, t: 325 });
  assert.deepEqual(closestPathPoint(segments, 43, 10), { x: 40, y: 10, t: 200 });
  assert.deepEqual(closestPathPoint(segments, 20, 28), { x: 20, y: 16, t: 325 });
  assert.equal(closestPathPoint(segments, 20, 29), null);
  assert.equal(closestPathPoint([], 20, 10), null);
});

test('sunrise advances and sunset recedes at balloon altitude, including projected flight', () => {
  const start = epoch('2026-03-20 00:00:00');
  const path = Array.from({ length: 25 }, (_, i) => ({
    t: start + 3600 * i, lat: 0, lon: 0, alt: 0, km: 0,
  }));
  const ground = solarEvents(path);
  assert.deepEqual(ground.map(p => p.type), ['sunrise', 'sunset']);
  assert.ok(Math.abs(ground[0].t - start - 6 * 3600 - 450) < 60);
  const high = path.map(p => ({ ...p, alt: 12000, projected: true }));
  const flight = solarEvents(replayPoints([high[0]], high));
  assert.deepEqual(flight.map(p => p.type), ['sunrise', 'sunset']);
  assert.ok(Math.abs(ground[0].t - flight[0].t - 840) < 20);
  assert.ok(Math.abs(flight[1].t - ground[1].t - 840) < 20);
  assert.deepEqual(solarEvents([path[0], path[12]]), []);
  assert.deepEqual(solarEvents([]), []);
});
