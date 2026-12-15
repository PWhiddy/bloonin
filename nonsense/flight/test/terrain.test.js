import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Matrix4, PerspectiveCamera, Scene, Texture } from '../public/lib/three.module.js';
import { R } from '../public/src/data.js';
import { basis, normal } from '../public/src/earth.js';
import { Terrain } from '../public/src/terrain.js';
import { parent, region } from '../public/src/lod.js';

function view(delta = 0, pitch = 0.5) {
  const eye = normal(34.8, -39.5).multiplyScalar(R + 12208);
  const camera = new PerspectiveCamera(43, 1.64, 9.7, 58000000);
  camera.setViewOffset(1360, 832, -0.045 * 1360, 0.065 * 832, 1360, 832);
  const yaw = -0.52 + delta;
  pitch += delta;
  camera.position.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const matrix = basis(34.8, -39.5);
  const axes = matrix.clone().multiply(new Matrix4().extractRotation(camera.matrixWorld));
  return [eye, eye, matrix.transpose(), camera, axes, 1180, true];
}

function image() {
  return new Texture({ closed: false, close() { this.closed = true; } });
}

test('replay moves the same terrain patches without rebuilding the request queue', () => {
  const terrain = new Terrain(new Scene(), {}, '');
  const dem = { max: 0, meters: new Float32Array(256 * 256) };
  terrain.load = r => {
    r.value = r.dem ? dem : image();
    terrain.dirty = true;
  };
  const args = view();
  for (const now of [0, 200, 201, 500]) terrain.update(...args, true, now);
  const patches = [...terrain.patches.values()];
  assert.ok(patches.length > 1);
  const { mesh } = patches[0];
  const peer = patches.slice(1).find(p => p.mesh.geometry.index.count === mesh.geometry.index.count);
  assert.equal(mesh.geometry.index.array, peer.mesh.geometry.index.array);
  assert.equal(mesh.geometry.attributes.uv.array, peer.mesh.geometry.attributes.uv.array);
  assert.notEqual(mesh.geometry.attributes.position.array, peer.mesh.geometry.attributes.position.array);
  const matrix = mesh.matrix.clone();
  const origin = args[1].clone();
  origin.z += 100;
  args[1] = origin;
  terrain.resources.set = () => assert.fail('rebuilt queue for unchanged tiles');
  assert.ok(terrain.update(...args, true, 501));
  assert.ok(!matrix.equals(mesh.matrix));
  const center = patches[0].center.clone().sub(origin).applyMatrix4(args[2]);
  assert.ok(mesh.matrix.equals(args[2].clone().setPosition(center)));
  assert.equal(terrain.update(...args, false, 502), false);
});

test('a camera nudge and return keep every patch covered without new network responses', () => {
  const terrain = new Terrain(new Scene(), {}, '');
  const dem = { max: 0, meters: new Float32Array(256 * 256) };
  terrain.load = r => {
    r.value = r.dem ? dem : image();
    terrain.dirty = true;
  };
  terrain.update(...view(), true, 0);
  terrain.update(...view(), false, 200);
  terrain.update(...view(), false, 201);
  const first = new Map(terrain.resources);
  const oldLeaves = new Set(terrain.patches.keys());
  let replaced = false;
  terrain.load = r => {
    assert.ok(!first.has((r.dem ? 'dem:' : 'sat:') + r.tile.id));
    r.controller = new AbortController(); // Simulate a delayed download.
  };
  for (const [i, angle] of [0.005, 0.02, 0.04, 0.07, 0.04, 0.01, 0].entries()) {
    terrain.update(...view(angle), true, 500 + 200 * i);
    for (const t of terrain.leaves) {
      if (!oldLeaves.has(t.id)) replaced = true;
      const mesh = terrain.patches.get(t.id).mesh;
      assert.ok(mesh?.visible, 'missing imagery at ' + t.id);
      assert.ok(!mesh.material.uniforms.sat.value.image.closed);
    }
  }
  assert.ok(replaced);
  for (const [id, resource] of first) assert.equal(terrain.resources.get(id), resource);
});

test('a loaded parent supplies imagery and heights until the next detail level arrives', () => {
  const terrain = new Terrain(new Scene(), {}, '');
  terrain.update(...view(), true, 0);
  const t = terrain.leaves[0];
  const parentTile = parent(t);
  const borrowed = image();
  const demTile = parent(t, 3);
  const dem = { tile: demTile, dem: true, value: { max: 0, meters: new Float32Array(256 * 256) } };
  terrain.resources.set('sat:' + parentTile.id, { tile: parentTile, value: borrowed });
  terrain.resources.set('dem:' + demTile.id, dem);
  terrain.dirty = true;
  terrain.update(...view(), false, 1);
  const patch = terrain.patches.get(t.id);
  const uniforms = patch.mesh.material.uniforms;
  assert.equal(patch.dem, dem);
  assert.equal(uniforms.sat.value, borrowed);
  assert.deepEqual(uniforms.region.value.toArray(), region(t, parentTile));
  const sharp = image();
  terrain.resources.get('sat:' + t.id).value = sharp;
  terrain.dirty = true;
  assert.equal(terrain.update(...view(), false, 2), true);
  assert.equal(uniforms.sat.value, sharp);
  assert.deepEqual(uniforms.region.value.toArray(), [0, 0, 1]);
  assert.equal(borrowed.image.closed, false);
  // Finishing a previous camera angle's download must not force a redraw.
  terrain.resources.set('offscreen', { value: image() });
  terrain.dirty = true;
  assert.equal(terrain.update(...view(), false, 3), false);
  assert.equal(terrain.update(null, null, null, null, null, 0, false, false, 4), true);
});

test('recent tiles stay in the page, evict oldest first and release on streaming off', () => {
  const terrain = new Terrain(new Scene(), {}, '');
  const cached = [];
  let disposals = 0;
  for (let i = 0; i < 170; i++) {
    const value = image();
    value.addEventListener('dispose', () => disposals++);
    cached.push(value);
    terrain.resources.set('unused' + i, { value });
  }
  terrain.update(...view(0, -1), true, 0);
  assert.equal(terrain.resources.size, 160);
  assert.equal(disposals, 10);
  assert.ok(cached.slice(0, 10).every(t => t.image.closed));
  assert.ok(cached.slice(10).every(t => !t.image.closed));
  assert.equal(new Terrain().resources.size, 0);
  terrain.update(null, null, null, null, null, 0, false, false, 1);
  assert.equal(terrain.resources.size, 0);
  assert.equal(disposals, cached.length);
  assert.ok(cached.every(t => t.image.closed));
});
