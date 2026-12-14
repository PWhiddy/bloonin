// Web Mercator addresses. Use the actual camera frustum in Earth-centred
// coordinates so that the horizon and an oblique camera get their own LODs.
import { Vector3, Frustum, Matrix4 } from '../lib/three.module.js';
import { R } from './data.js';

const PI = Math.PI;
const MAX_LEAVES = 104;
const MAX_LEVEL = 19;
export const latitude = y => Math.atan(Math.sinh(PI * (1 - 2 * y)));
export const longitude = x => PI * (2 * x - 1);

export function tile(x, y, z) {
  return { x, y, z, id: z + '/' + x + '/' + y };
}

export function parent(t, levels = 1) {
  const shift = Math.min(levels, t.z);
  return tile(t.x >> shift, t.y >> shift, t.z - shift);
}

// Texture coordinates within a parent, including when the parent is itself.
export function region(t, source) {
  const size = 2 ** (source.z - t.z);
  return [t.x * size - source.x, t.y * size - source.y, size];
}

export function visibleTiles(eye, axes, projection, pixels, previousSplits) {
  // axes rotates view directions into Earth coordinates. Keep the frustum
  // centred at the eye so the planes remain accurate near the ground.
  const clip = new Matrix4().multiplyMatrices(projection, axes.clone().transpose());
  const planes = new Frustum().setFromProjectionMatrix(clip).planes;
  const focal = pixels * projection.elements[5] / 2;
  const outward = eye.clone().normalize();
  const horizon = R * R / eye.length();
  const forward = new Vector3().setFromMatrixColumn(axes, 2).negate();
  const relief = Math.min(9000, Math.max(100, (eye.length() - R) * 0.55));
  const leaves = [];
  function visit(x, y, z) {
    const n = 2 ** z, halfLon = PI / n;
    const west = longitude((x + 0.5) / n);
    const top = latitude(y / n), bottom = latitude((y + 1) / n);
    const phi = (top + bottom) / 2, halfLat = (top - bottom) / 2;
    const cos = Math.cos(phi), sin = Math.sin(phi);
    const a = Math.cos(west), b = Math.sin(west);
    const up = new Vector3(cos * a, sin, -cos * b);
    const north = new Vector3(-sin * a, cos, sin * b);
    const east = new Vector3(-b, 0, -a);
    // Bound the curved patch in its own tangent frame. A bounding sphere
    // greatly overestimates both its thickness and visible area near the limb.
    const maxCos = Math.cos(Math.max(0, Math.abs(phi) - halfLat));
    const bend = maxCos * (1 - Math.cos(halfLon));
    const sag = R * (1 - Math.cos(halfLat) + cos * bend);
    const dx = (R + relief) * maxCos * Math.sin(halfLon);
    const dy = (R + relief) * (Math.sin(halfLat) + Math.abs(sin) * bend);
    const dz = (relief + sag) / 2;
    const extent = v => dx * Math.abs(east.dot(v)) + dy * Math.abs(north.dot(v)) + dz * Math.abs(up.dot(v));
    const center = up.clone().multiplyScalar(R + (relief - sag) / 2);
    if (outward.dot(center) + extent(outward) < horizon) return;
    center.sub(eye);
    for (const plane of planes) if (plane.distanceToPoint(center) < -extent(plane.normal)) return;
    const dist = Math.max(1, up.clone().multiplyScalar(R).distanceTo(eye));
    const depth = Math.max(0.6 * dist, forward.dot(center));
    const width = 2 * halfLon * R * cos;
    const size = focal * width / depth;
    const priority = 1 - forward.dot(center) / Math.max(1, center.length());
    const address = tile(x, y, z);
    // A small change of angle should not repeatedly split and merge the
    // same patch, especially when two patches compete for the last slots.
    const splitSize = size * (previousSplits?.has(address.id) ? 1.15 : 1);
    leaves.push({ ...address, size, priority, width, splitSize });
  }
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) visit(x, y, 2);
  // Split the most undersampled tile first, to approximately one source
  // pixel per drawing-buffer pixel. The bound also limits transient GPU use.
  while (leaves.length <= MAX_LEAVES - 3) {
    let best = -1, score = 0;
    for (let i = 0; i < leaves.length; i++) {
      const { splitSize, z, priority } = leaves[i];
      const value = splitSize / (1 + priority);
      if (z < MAX_LEVEL && splitSize > 285 && value > score) {
        best = i;
        score = value;
      }
    }
    if (best < 0) break;
    const { x, y, z } = leaves.splice(best, 1)[0];
    for (let i = 0; i < 4; i++) visit(2 * x + (i & 1), 2 * y + (i >> 1), z + 1);
  }
  return leaves.sort((a, b) => a.priority - b.priority);
}
