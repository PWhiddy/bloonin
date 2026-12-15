import * as T from '../lib/three.module.js';
import { R, clamp } from './data.js';
import { visibleTiles, parent, region, latitude, longitude } from './lod.js?v=4';

const IMAGERY = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/';
const ELEVATION = 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/';
const parallel = 8;
// In addition to the current view, retain about one recent view's worth
// of decoded 256px images and height fields. No cache survives the page.
const recentLimit = 160;
const key = (t, dem) => (dem ? 'dem:' : 'sat:') + t.id;

// Only reuse resources in this Terrain instance. Bypass the disk cache.
export async function loadTile({ x, y, z }, elevation, signal) {
  const url = elevation ? ELEVATION + z + '/' + x + '/' + y + '.png'
    : IMAGERY + z + '/' + y + '/' + x + '?blankTile=false';
  const response = await fetch(url, { signal, cache: 'no-store', credentials: 'omit' });
  if (!response.ok) throw Error('Tile unavailable');
  const bitmap = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none' });
  if (signal.aborted || bitmap.width !== 256 || bitmap.height !== 256) {
    bitmap.close();
    throw Error('Invalid or cancelled tile');
  }
  if (!elevation) {
    const texture = new T.Texture(bitmap);
    texture.needsUpdate = true;
    texture.anisotropy = 8;
    return texture;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    const rgba = ctx.getImageData(0, 0, 256, 256).data;
    const meters = new Float32Array(256 * 256);
    let max = 0;
    for (let i = 0; i < meters.length; i++) {
      const j = i * 4;
      meters[i] = clamp(rgba[j] * 256 + rgba[j + 1] + rgba[j + 2] / 256 - 32768, 0, 9000);
      max = Math.max(max, meters[i]);
    }
    return { meters, max };
  } finally {
    bitmap.close();
  }
}

// Every patch of the same resolution has identical UVs, triangles and
// skirt order. Share the immutable arrays, with separate attribute wrappers
// so disposing one mesh doesn't invalidate a neighbour's GPU buffers.
const layouts = new Map();
function gridLayout(s) {
  if (layouts.has(s)) return layouts.get(s);
  const uv = [], faces = [], edge = [];
  for (let i = 0; i <= s; i++) for (let j = 0; j <= s; j++) {
    uv.push(j / s, i / s);
    const k = i * (s + 1) + j;
    if (i < s && j < s) faces.push(k, k + s + 1, k + 1, k + 1, k + s + 1, k + s + 2);
  }
  for (let i = 0; i < s; i++) edge.push(i);
  for (let i = 0; i < s; i++) edge.push(s + i * (s + 1));
  for (let i = 0; i < s; i++) edge.push((s + 1) ** 2 - 1 - i);
  for (let i = s; i > 0; i--) edge.push(i * (s + 1));
  edge.push(edge[0]);
  for (let i = 0; i < edge.length; i++) {
    const k = edge[i], j = uv.length / 2;
    uv.push(uv[2 * k], uv[2 * k + 1]);
    if (i) faces.push(edge[i - 1], k, j - 1, k, j, j - 1);
  }
  const layout = { uv: new Float32Array(uv), faces: new Uint16Array(faces), edge };
  layouts.set(s, layout);
  return layout;
}

// One elevation tile serves a 4x4 block of 64-segment imagery meshes.
function grid(t, dem) {
  const n = 2 ** t.z;
  const s = t.z < 6 || dem?.value?.max ? 64 : 16;
  const [left, top, size] = dem ? region(t, dem.tile) : [0, 0, 1];
  const heights = dem?.value?.meters;
  const { uv, faces, edge } = gridLayout(s);
  // Keep doubles until the skirts have been computed from the edge vertices.
  const altitudes = new Float64Array(uv.length / 2), verts = new Float64Array(3 * altitudes.length);
  const center = new T.Vector3().setFromSphericalCoords(
    R, Math.PI / 2 - latitude((t.y + 0.5) / n), Math.PI / 2 + longitude((t.x + 0.5) / n),
  );
  const columns = Array.from({ length: s + 1 }, (_, j) => {
    const lon = longitude((t.x + j / s) / n);
    return [Math.cos(lon), -Math.sin(lon), Math.min(255, Math.round(256 * (left + size * j / s)))];
  });
  for (let i = 0; i <= s; i++) {
    const lat = latitude((t.y + i / s) / n);
    const row = Math.min(255, Math.round(256 * (top + size * i / s))) * 256;
    const sin = Math.sin(lat), cos = Math.cos(lat);
    for (let j = 0; j <= s; j++) {
      const [a, b, col] = columns[j];
      const h = heights ? heights[row + col] : 0;
      const r = R + h;
      const k = i * (s + 1) + j;
      verts[3 * k] = r * cos * a - center.x;
      verts[3 * k + 1] = r * sin - center.y;
      verts[3 * k + 2] = r * cos * b - center.z;
      altitudes[k] = h / 1000;
    }
  }
  // Short vertical skirts close cracks between neighbours of different LODs.
  const depth = clamp(t.width / s * 1.5, 20, 2000);
  const v = new T.Vector3();
  for (let i = 0; i < edge.length; i++) {
    const k = edge[i], j = (s + 1) ** 2 + i;
    v.fromArray(verts, 3 * k).add(center).setLength(R + altitudes[k] * 1000 - depth).sub(center);
    v.toArray(verts, 3 * j);
    altitudes[j] = altitudes[k];
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(verts, 3));
  g.setAttribute('uv', new T.BufferAttribute(uv, 2));
  g.setAttribute('heightM', new T.Float32BufferAttribute(altitudes, 1));
  g.setIndex(new T.BufferAttribute(faces, 1));
  return { g, center };
}

const vertexShader = `
uniform mat3 world;
uniform vec3 region;
varying vec2 tileUV;
varying vec3 ray;
attribute float heightM;
varying float altitude;
void main(){
  vec4 p=modelMatrix*vec4(position,1.);
  ray=world*(p.xyz-cameraPosition)*.001;
  altitude=heightM;
  tileUV=region.xy + uv*region.z;
  gl_Position=projectionMatrix*viewMatrix*p;
}`;

function release(resource) {
  resource.removed = true;
  resource.controller?.abort();
  if (resource.value?.isTexture) {
    resource.value.image.close();
    resource.value.dispose();
  }
}

export class Terrain {
  constructor(scene, u, frag, invalidate = () => {}) {
    this.invalidate = invalidate;
    this.scene = scene;
    this.u = u;
    this.frag = frag;
    this.patches = new Map();
    this.splits = new Set();
    this.resources = new Map();
    this.active = 0;
    this.services = [{ failures: 0 }, { failures: 0 }];
    this.dirty = false;
    this.status = 'Waiting for terrain';
  }
  get nextUpdate() {
    let next = this.deferred || Infinity;
    for (const service of this.services) if (service.retry) next = Math.min(next, service.retry);
    return next;
  }
  async load(resource) {
    const service = this.services[Number(resource.dem)];
    const controller = resource.controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    this.active++;
    try {
      resource.value = await loadTile(resource.tile, resource.dem, controller.signal);
      if (resource.removed) release(resource);
      else service.failures = 0;
    } catch {
      resource.failed = true;
      // A provider outage shouldn't trigger requests for every visible tile.
      // A missing fine tile can still use a successful parent at a lower LOD.
      if (!resource.removed && ++service.failures >= 8 && !service.retry) {
        service.retry = performance.now() + 60000;
      }
    } finally {
      clearTimeout(timeout);
      resource.controller = null;
      this.active--;
      this.dirty = true;
      this.invalidate();
    }
  }
  update(eye, origin, inv, camera, axes, height, enabled, moved, now) {
    let shifted = false, redraw = false;
    if (moved || enabled !== this.enabled) {
      if (enabled !== this.enabled) this.dirty = true;
      this.enabled = enabled;
      const leaves = enabled ? visibleTiles(eye, axes, camera.projectionMatrix, height, this.splits) : [];
      const current = new Set(leaves.map(t => t.id));
      let changed = this.patches.size !== leaves.length;
      for (const [id, p] of this.patches) {
        if (current.has(id)) continue;
        if (p.mesh) {
          if (p.mesh.visible) redraw = true;
          this.scene.remove(p.mesh);
          p.mesh.geometry.dispose();
          p.mesh.material.dispose();
        }
        this.patches.delete(id);
        changed = true;
      }
      if (changed) {
        this.splits.clear();
        for (let t of leaves) {
          while (t.z > 2) {
            t = parent(t);
            if (this.splits.has(t.id)) break;
            this.splits.add(t.id);
          }
        }
      }
      this.leaves = leaves;
      // Orbiting with the same tiles and local origin only moves the camera.
      // Existing meshes, uniforms and outstanding requests are still valid.
      if (changed) this.dirty = true;
      shifted = enabled && !this.origin?.equals(origin);
      if (shifted) this.origin = origin.clone();
    }
    for (const [index, service] of this.services.entries()) {
      if (!service.retry || now < service.retry) continue;
      service.failures = service.retry = 0;
      for (const r of this.resources.values()) {
        if (Number(r.dem) === index) r.failed = false;
      }
      this.dirty = true;
    }
    const place = patch => {
      const { mesh, center } = patch;
      mesh.matrix.copy(inv).setPosition(center.clone().sub(origin).applyMatrix4(inv));
      mesh.matrixWorldNeedsUpdate = true;
    };
    if (!this.dirty && !(this.deferred && now >= this.deferred)) {
      // During replay the probe's local frame changes every frame. If the
      // same tiles are visible, only their transforms need updating.
      if (shifted) for (const patch of this.patches.values()) if (patch.mesh) place(patch);
      return shifted;
    }
    this.dirty = false;
    this.deferred = 0;
    const requests = new Map();
    const request = (t, dem, rank) => {
      const id = key(t, dem);
      const r = requests.get(id) || this.resources.get(id) || { tile: t, dem, since: now };
      r.rank = Math.min(requests.has(id) ? r.rank : Infinity, rank);
      requests.set(id, r);
      return r;
    };
    // A child can sample a crop of any loaded ancestor, even if that
    // ancestor wasn't selected as the preview for this zoom level.
    const available = (t, dem) => {
      while (true) {
        const id = key(t, dem);
        const r = this.resources.get(id);
        if (r?.value) {
          requests.set(id, r);
          return r;
        }
        if (t.z <= 2) return null;
        t = parent(t);
      }
    };
    let ready = 0, best = 0, terrain = 0;
    for (const t of this.leaves) {
      const patch = this.patches.get(t.id) || {};
      this.patches.set(t.id, patch);
      const priority = t.priority;
      // Keep a shared base underneath the current footprint, including for
      // zooming out when the intermediate parent hasn't been fetched yet.
      request(parent(t, t.z - 2), false, -1 + priority);
      const sat = available(t, false);
      const overview = parent(t, Math.min(2, t.z - 2));
      if (!sat || sat.tile.z < overview.z) {
        const preview = request(overview, false, priority);
        if (preview.failed && overview.z > 4) request(parent(overview, 2), false, priority);
      }
      const elevation = t.z >= 6 ? request(parent(t, Math.max(2, t.z - 15)), true, priority + 0.12) : null;
      const dem = elevation && available(elevation.tile, true);
      // Over open ocean the imagery service often has no high-resolution
      // levels. Keep the available parent instead of drawing a "no data" tile.
      if (t.z > 2 && !(t.z >= 14 && elevation?.value?.max === 0)) {
        const fine = request(t, false, priority + 0.25);
        if (fine.failed && t.z > 3) request(parent(t), false, priority + 0.2);
      }
      if (!sat) {
        if (patch.mesh?.visible) {
          patch.mesh.visible = false;
          redraw = true;
        }
        continue;
      }
      ready++;
      best = Math.max(best, sat.tile.z);
      if (dem) terrain++;
      if (!patch.mesh || patch.dem !== dem) {
        redraw = true;
        const { g, center } = grid(t, dem);
        patch.center = center;
        patch.dem = dem;
        if (patch.mesh) {
          patch.mesh.geometry.dispose();
          patch.mesh.geometry = g;
        } else {
          const mat = new T.ShaderMaterial({
            uniforms: { ...this.u, sat: { value: null }, region: { value: new T.Vector3() } },
            vertexShader, fragmentShader: this.frag,
          });
          patch.mesh = new T.Mesh(g, mat);
          patch.mesh.matrixAutoUpdate = false;
          this.scene.add(patch.mesh);
        }
      }
      const mesh = patch.mesh;
      if (!mesh.visible || mesh.material.uniforms.sat.value !== sat.value) redraw = true;
      mesh.visible = true;
      mesh.material.uniforms.sat.value = sat.value;
      mesh.material.uniforms.region.value.fromArray(region(t, sat.tile));
      place(patch);
    }
    // Pin everything being sampled or requested this frame at the end of
    // the map. Offscreen loads can finish and be reused on a quick return.
    for (const [id, r] of this.resources) {
      if (requests.has(id)) this.resources.delete(id);
      else if (!enabled || !(r.value || r.controller)) {
        release(r);
        this.resources.delete(id);
      }
    }
    while (this.resources.size > recentLimit) {
      const [id, oldest] = this.resources.entries().next().value;
      release(oldest);
      this.resources.delete(id);
    }
    for (const [id, r] of requests) this.resources.set(id, r);
    let queued = 0;
    for (const r of [...requests.values()].sort((a, b) => a.rank - b.rank)) {
      if (r.value || r.failed || r.controller || this.services[Number(r.dem)].retry) continue;
      queued++;
      if (this.active >= parallel) break;
      // Unrelated tiles entering the viewport must not postpone this load.
      const start = r.since + (r.rank >= 0.25 ? 180 : 45);
      if (start > now) this.deferred = this.deferred ? Math.min(start, this.deferred) : start;
      else this.load(r);
    }
    const pending = queued || this.active;
    this.status = !enabled ? 'Terrain streaming off' : !this.leaves.length ? 'No ground in view'
      : !ready ? (pending ? 'Requesting terrain…' : 'Terrain providers unavailable')
      : (pending ? 'Streaming' : 'Loaded') + ' · ' + ready + '/' + this.leaves.length + ' tiles · zoom ' + best
        + (terrain ? ' · elevation' : '');
    // A retry deadline or a completed download for an offscreen tile can
    // change the queue without changing a single pixel of the cached Earth.
    return shifted || redraw;
  }
}
