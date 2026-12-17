// The two supports of each forecast ellipse can move backwards when the
// ellipse tilts. Form the swept area between each pair of consecutive
// samples, then keep only the parts of its boundary outside all other cells.
// Work on Earth-centred unit vectors so the date line needs no special case.
import { Vector3 } from '../lib/three.core.js';
import { DEG, R } from './data.js?v=8';

const cross = (a, b) => new Vector3().crossVectors(a, b);
const turn = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

// A gnomonic projection maps the short great-circle arcs of one cell
// to straight lines. Sort the corners around the outside even at a fold.
function cell(vertices) {
  const center = vertices.reduce((sum, p) => sum.add(p), new Vector3()).normalize();
  const x = cross(center, Math.abs(center.y) < .9 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0)).normalize();
  const y = cross(center, x);
  const points = vertices.map(p => ({ p, x: p.dot(x) / p.dot(center), y: p.dot(y) / p.dot(center) }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  function half(list) {
    const chain = [];
    for (const p of list) {
      while (chain.length >= 2 && turn(chain.at(-2), chain.at(-1), p) <= 0) chain.pop();
      chain.push(p);
    }
    chain.pop();
    return chain;
  }
  const ring = half(points).concat(half(points.reverse())).map(q => q.p);
  if (ring.length < 3) return null;
  // Cross the short chord with the endpoint to retain precision at the
  // first fix, when the two sides may still be only centimetres apart.
  const planes = ring.map((p, i) => cross(p, ring[(i + 1) % ring.length].clone().sub(p)).normalize());
  const radius = Math.max(...ring.map(p => p.distanceTo(center)));
  return { center, radius, ring, planes };
}

// Intersect a segment with a convex cell's inward-facing half-spaces.
// Coincident edges shared by neighbours disappear if their interiors
// face opposite ways. If they coincide in the same direction keep one.
function covered(a, b, inward, other, first) {
  let lo = 0, hi = 1;
  for (const n of other.planes) {
    const da = n.dot(a), db = n.dot(b);
    if (Math.abs(da) < 1e-11 && Math.abs(db) < 1e-11) {
      if (first && n.dot(inward) > 0) return null;
    } else if (da < 0 && db < 0) return null;
    else if (da < 0) lo = Math.max(lo, da / (da - db));
    else if (db < 0) hi = Math.min(hi, da / (da - db));
    if (lo >= hi) return null;
  }
  return [lo, hi];
}

// The side and forward vectors are conjugate radii of the same tilted
// ellipse used by the wind model. Follow great circles from its centre.
function ellipse([lat, lon, x, y, u, v], radius, count) {
  const a = lat * DEG, b = lon * DEG;
  const center = new Vector3(Math.cos(a) * Math.cos(b), Math.sin(a), -Math.cos(a) * Math.sin(b));
  if (!(x || y || u || v)) return [center];
  const east = new Vector3(-Math.sin(b), 0, -Math.cos(b)), north = cross(center, east);
  return Array.from({ length: count }, (_, i) => {
    const angle = 2 * Math.PI * i / count;
    const e = x * Math.cos(angle) + u * Math.sin(angle);
    const n = y * Math.cos(angle) + v * Math.sin(angle);
    const length = Math.hypot(e, n);
    if (!length) return center;
    const k = Math.sin(length / radius) / length;
    return center.clone().multiplyScalar(Math.cos(length / radius)).addScaledVector(east, k * e).addScaledVector(north, k * n);
  });
}

export function corridor(band) {
  const radius = R + band.left[0].alt;
  const cells = [], keep = new Set();
  let last;
  for (const [i, axes] of band.ellipses.entries()) {
    const ring = ellipse(axes, radius, i === band.ellipses.length - 1 ? 96 : 48);
    ring.forEach((p, j) => { if (j % 6 === 0) keep.add(p); });
    if (last) {
      const part = cell(last.concat(ring));
      if (part) cells.push(part);
    }
    last = ring;
  }
  const edges = [];
  cells.forEach((c, i) => { c.id = i; });
  for (const part of cells) {
    const neighbours = cells.filter(c => c !== part &&
      c.center.distanceToSquared(part.center) <= (c.radius + part.radius) ** 2);
    const { ring, planes } = part;
    for (const [i, a] of ring.entries()) {
      const b = ring[(i + 1) % ring.length];
      const spans = [];
      for (const c of neighbours) {
        const span = covered(a, b, planes[i], c, part.id < c.id);
        if (span) {
          spans.push(span);
          if (span[0] === 0 && span[1] === 1) break;
        }
      }
      const at = f => f === 0 ? a : f === 1 ? b : a.clone().lerp(b, f).normalize();
      const previous = edges.length;
      let t = 0;
      for (const [lo, hi] of spans.sort((x, y) => x[0] - y[0])) {
        if (lo > t + 1e-7) edges.push([at(t), at(lo)]);
        t = Math.max(t, hi);
      }
      if (t < 1 - 1e-7) edges.push([at(t), b]);
      if (edges.length !== previous) {
        keep.add(a);
        keep.add(b);
      }
    }
  }
  // Share projected vertices. Keep every exposed edge at full resolution,
  // but use fewer points on arcs buried inside overlapping fill polygons.
  const points = [], indices = new Map();
  function index(p) {
    if (!indices.has(p)) {
      indices.set(p, points.length);
      points.push(p.clone().multiplyScalar(radius));
    }
    return indices.get(p);
  }
  const faces = cells.map(c => c.ring.filter(p => keep.has(p)).map(index));
  return { points, faces, edges: edges.map(pair => pair.map(index)) };
}
