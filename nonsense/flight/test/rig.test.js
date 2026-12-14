import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Group, PerspectiveCamera, Vector3 } from '../public/lib/three.module.js';
import { balloonCenter, fitRigCamera } from '../public/src/rig.js';

test('zooming out preserves depth resolution across a solar cell', () => {
  const camera = new PerspectiveCamera(43, 1.6);
  const pivot = new Group();
  for (const distance of [0.34, 1.65, 2.5, 5, 20]) {
    for (const pitch of [0.225, 1.36, -1.21]) {
      camera.position.set(0, distance * Math.sin(pitch), distance * Math.cos(pitch));
      fitRigCamera(camera, pivot);
      const depth = d => new Vector3(0, 0, -d).applyMatrix4(camera.projectionMatrix).z;
      // The front and back are about 0.18 mm apart. Require several
      // distinct values even in a 24-bit depth buffer.
      const steps = (depth(distance + 0.00018) - depth(distance)) * (2 ** 24 - 1) / 2;
      assert.ok(steps > 4, 'insufficient precision at ' + distance + ' m');
    }
  }
});

test('rig clipping follows the tilted assembly at close range', () => {
  const pivot = new Group();
  pivot.rotation.set(0.02, -0.11, 0.03);
  pivot.position.set(0.005, 0.002, -0.003);
  const camera = new PerspectiveCamera(43, 1.6);
  for (const [focus, distance, radius] of [[0, 0.097, 0.079], [balloonCenter, 0.46, 0.405]]) {
    camera.position.copy(pivot.localToWorld(new Vector3(distance, focus, 0)));
    fitRigCamera(camera, pivot);
    assert.ok(camera.near > 0 && camera.near < distance - radius);
    for (const y of [-4.58, 0, 5.36]) {
      const point = pivot.localToWorld(new Vector3(0, y, 0));
      assert.ok(camera.far > point.distanceTo(camera.position));
    }
  }
});
