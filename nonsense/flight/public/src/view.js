import * as T from '../lib/three.module.js';
import { Earth, normal, basis } from './earth.js?v=11';
import { Rig, balloonCenter, fitRigCamera } from './rig.js?v=12';
import { R, DEG, clamp, GAP_SECONDS } from './data.js?v=7';
const vec = (...a) => new T.Vector3(...a);
const tween = (a, b, t) => a + (b - a) * t;
const xyz = (p) => normal(p.lat, p.lon).multiplyScalar(R + p.alt);
const spacing = { probe: 0.34, balloon: 2.02, rig: 19.6, globe: 22800000 };
const forecastColor = online => online === false ? '#888e96' : '#eef0f3';
const partialColor = '#c39aff';
const pose = {
  probe: [-0.52, 0.225],
  balloon: [0.03, -0.38],
  rig: [-0.15, 0.06],
  route: [0.17, 1.12],
  globe: [0, 1.56],
};

// Ease both ends of preset changes. Zoom is logarithmic, but the offset
// to the route centre is in metres and must shrink with the camera range.
export function presetPose(from, to, fraction) {
  if (fraction <= 0) return { ...from };
  if (fraction >= 1) return { ...to };
  const u = T.MathUtils.smootherstep(fraction, 0, 1);
  const range = Math.exp(tween(Math.log(from.range), Math.log(to.range), u));
  const offset = Math.abs(to.range - from.range) > 1e-6
    ? (range - from.range) / (to.range - from.range) : u;
  return {
    yaw: tween(from.yaw, to.yaw, u),
    pitch: tween(from.pitch, to.pitch, u),
    focus: tween(from.focus, to.focus, u),
    center: tween(from.center, to.center, offset),
    range,
  };
}

// Pick the closest point on the visible strokes in CSS pixels. Correct
// the time fraction for perspective when one end is nearer the camera.
export function closestPathPoint(segments, x, y, radius = 12) {
  let best = radius * radius, hit = null;
  for (const [a, b] of segments) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const length2 = dx * dx + dy * dy;
    const u = length2 ? clamp(((x - a.x) * dx + (y - a.y) * dy) / length2, 0, 1) : 0;
    const px = a.x + u * dx, py = a.y + u * dy;
    const distance2 = (px - x) ** 2 + (py - y) ** 2;
    if (distance2 > best) continue;
    best = distance2;
    const f = u * a.depth / ((1 - u) * b.depth + u * a.depth);
    hit = { x: px, y: py, t: tween(a.t, b.t, f) };
  }
  return hit;
}

export class View {
  constructor(canvas, overlay, ready, invalidate) {
    this.invalidate = invalidate;
    this.canvas = canvas;
    this.ctx = overlay.getContext('2d');
    this.routeSegments = [];
    this.contactPixels = [];
    this.pulse = document.getElementById('pulse');
    const renderer = (this.renderer = new T.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
    }));
    renderer.autoClear = false;
    renderer.setClearColor(0x041121);
    this.camera = new T.PerspectiveCamera(43, 1, 0.001, 5e7);
    // Decode the full-size maps off the first visible frame. A texture
    // which arrives after unlock follows the usual render-on-load path.
    const locked = () => canvas.closest('[inert]');
    this.earth = new Earth(texture => {
      if (texture?.isTexture && locked() && texture.image?.decode) {
        texture.image.decode().then(() => {
          if (locked()) renderer.initTexture(texture);
        }).catch(console.warn);
      }
      invalidate();
    });
    this.rig = new Rig(renderer, () => {
      this.earth.previous = null;
      ready();
      invalidate();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.earth.previous = null;
      invalidate();
    });
    this.pending = new Map();
    this.time = 0;
    this.clouds = true;
    this.detail = true;
    this.motion = true;
    this.light = 'fix';
    this.resize();
    this.select('route', true);
    // Start shader compilation while the password prompt is up. No frame
    // is submitted until unlock. Use the same tone mapping as each pass.
    if (locked() && renderer.extensions.has('KHR_parallel_shader_compile')) {
      renderer.compileAsync(this.earth.scene, this.camera).catch(console.warn);
      this.rig.ready.then(() => {
        if (!locked()) return;
        renderer.toneMapping = T.ACESFilmicToneMapping;
        try {
          return renderer.compileAsync(this.rig.scene, this.camera);
        } finally {
          renderer.toneMapping = T.NoToneMapping;
        }
      }).catch(console.warn);
    }
    window.addEventListener('resize', () => this.resize());
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoom(
          Math.exp(clamp(e.deltaY * (e.deltaMode ? 0.05 : e.ctrlKey ? 0.018 : 0.0024), -0.85, 0.85)),
        );
      },
      { passive: false },
    );
    // Keep the time under the pointer at press, even during playback.
    // A drag or second finger cancels the selection and controls the camera.
    let press = null, holdTimer, touch = false;
    const isClick = e => press?.id === e.pointerId &&
      Math.hypot(e.clientX - press.x, e.clientY - press.y) <= (press.touch ? 9 : 4);
    const cancelPress = () => {
      clearTimeout(holdTimer);
      if (press?.held) this.onPathHold?.(null);
      press = null;
    };
    canvas.addEventListener('pointerdown', (e) => {
      cancelPress();
      touch = e.pointerType === 'touch';
      canvas.setPointerCapture(e.pointerId);
      this.pending.set(e.pointerId, [e.clientX, e.clientY]);
      if (e.button !== 0 || this.pending.size !== 1) return;
      const part = touch && this.photoAt(e.offsetX, e.offsetY);
      const hit = !part && this.pathAt(e.offsetX, e.offsetY, touch);
      if (!part && !hit) return;
      press = { id: e.pointerId, x: e.clientX, y: e.clientY, touch, part, hit };
      if (touch && hit) holdTimer = setTimeout(() => {
        press.held = true;
        this.onPathHold?.(hit);
      }, 380);
    });
    canvas.addEventListener('pointermove', (e) => {
      const a = this.pending.get(e.pointerId);
      if (!a || isClick(e)) return;
      if (press) cancelPress();
      const b = [e.clientX, e.clientY],
        other = [...this.pending.entries()].find(([id]) => id !== e.pointerId)?.[1];
      if (other) {
        const dist = (p) => Math.max(8, Math.hypot(p[0] - other[0], p[1] - other[1]));
        this.zoom(dist(a) / dist(b));
      } else this.orbit((a[0] - b[0]) * 0.006, (b[1] - a[1]) * 0.006);
      this.pending.set(e.pointerId, b);
    });
    for (const name of ['pointerup', 'lostpointercapture', 'pointercancel'])
      canvas.addEventListener(name, (e) => {
        this.pending.delete(e.pointerId);
        if (press?.id !== e.pointerId) return;
        if (name !== 'pointerup' || !isClick(e)) return cancelPress();
        clearTimeout(holdTimer);
        if (press.part) this.onPhotoTap?.(press.part);
        else if (!press.held) this.onPathSelect?.(press.hit.t);
        press = null;
      });
    // A long press followed by a tap can synthesize a double-click.
    canvas.addEventListener('dblclick', () => { if (!touch) this.select('probe'); });
    canvas.addEventListener('keydown', (e) => {
      const d = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, 0.12], ArrowDown: [0, -0.12] }[
        e.key
      ];
      if (d) {
        e.preventDefault();
        this.orbit(...d);
      }
      if (e.key === '+' || e.key === '=') this.zoom(0.68);
      if (e.key === '-') this.zoom(1.48);
    });
  }
  pathAt(x, y, touch = false) {
    const start = this.launchPixel;
    const radius = touch ? 10 : 6;
    if (start && Math.hypot(x - start.x, y - start.y) <= radius) return start;
    let nearest, best = radius;
    for (const edge of this.contactPixels) {
      const dist = Math.hypot(x - edge.x, y - edge.y);
      if (dist <= best) {
        nearest = edge;
        best = dist;
      }
    }
    if (nearest) return nearest;
    return closestPathPoint(this.routeSegments, x, y, touch ? 18 : 12);
  }
  photoAt(x, y) {
    // Match the current framing and the part under the pointer. Wheel and
    // pinch zoom leave the previous preset selected, even at a new scale.
    const { range } = this.cam;
    if (this.transition || range >= 50) return null;
    const hit = part => this.rig.hitsPhotoTarget(part, this.camera, 2 * x / this.w - 1, 1 - 2 * y / this.h, this.h);
    if (range >= 10) return hit('contraption') ? 'contraption' : null;
    if (range < 3 && hit('probe')) return 'probe';
    return hit('balloon') ? 'balloon' : null;
  }
  orbit(x, y) {
    this.transition = null;
    this.goal.yaw += x;
    this.goal.pitch = clamp(this.goal.pitch + y, -1.55, 1.56);
    this.invalidate();
  }
  zoom(f) {
    this.transition = null;
    this.goal.range = clamp(this.goal.range * f, this.mode === 'balloon' ? 0.46 : 0.097, this.maxRange);
    if (this.mode === 'rig' && this.goal.range < 8) {
      this.goal.focus = 0;
      this.mode = 'probe';
      this.onView?.(this.mode);
    }
    if (this.mode === 'route' && this.goal.range < this.fitRange * 0.62) {
      this.mode = 'probe';
      this.goal.center = 0;
      this.goal.focus = 0;
      this.onView?.(this.mode);
    }
    this.invalidate();
  }
  resize() {
    this.w = this.canvas.clientWidth;
    this.h = this.canvas.clientHeight;
    this.mobile = matchMedia('(max-width: 720px), (pointer: coarse)').matches;
    // A tall phone needs extra room to frame Earth. Keep the preset inside
    // the zoom limits so that zooming out can never move the camera closer.
    this.maxRange = this.mobile && this.h > this.w ? 45000000 : 35000000;
    const dpr = Math.min(devicePixelRatio, 1.75, Math.sqrt(2300000 / (this.w * this.h)));
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(this.w, this.h, false);
    const hud = this.ctx.canvas;
    hud.width = this.w * devicePixelRatio;
    hud.height = this.h * devicePixelRatio;
    this.ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    this.earth.previous = null;
    this.camera.aspect = this.w / this.h;
    this.camera.setViewOffset(
      this.w,
      this.h,
      this.w * (this.w > 850 ? -0.045 : 0.023),
      this.h * (this.w > 700 ? 0.065 : 0.037),
      this.w,
      this.h,
    );
    // The route fit depends on aspect ratio, even when the user rotates
    // the phone in a close-up before switching to Route.
    this.path = null;
    if (this.goal && this.mode !== 'route') this.select(this.mode);
    this.invalidate();
  }
  select(name, instant = false) {
    const [yaw, pitch] = pose[name],
      correction = this.h / this.w;
    this.mode = name;
    const wide = ['route', 'globe'].includes(name);
    let factor =
      name === 'rig' ? (this.w < 700 ? 1.34 : 1.04) : Math.max(1, (wide ? 1.1 : 0.96) * correction);
    if (name === 'rig' && this.w < 700 && this.h > this.w) {
      // Keep the balloon below the telemetry at the current mobile font size.
      const top = document.querySelector('.readings').getBoundingClientRect().bottom + 8;
      const available = Math.max(80, this.h * 0.463 - top);
      factor = Math.max(factor, 0.33 * this.h / available);
    }
    let range = name === 'route' ? this.fitRange || 750000 : spacing[name] * factor;
    if (name === 'globe' && this.mobile) range = Math.min(range, this.maxRange * 0.9);
    this.goal = {
      yaw,
      pitch,
      range,
      focus: name === 'balloon' ? balloonCenter : name === 'rig' ? 0.45 : 0,
      center: name === 'route' ? 1 : 0,
    };
    this.transition = null;
    if (instant) this.cam = { ...this.goal };
    else {
      this.cam.yaw = yaw + Math.atan2(Math.sin(this.cam.yaw - yaw), Math.cos(this.cam.yaw - yaw));
      const octaves = Math.abs(Math.log2(range / this.cam.range));
      this.transition = { from: { ...this.cam }, elapsed: 0, duration: Math.min(1.65, 0.72 + octaves * 0.04) };
    }
    this.onView?.(name);
    this.invalidate();
  }
  frame(p, track, dt, estimates, playing = false, band = null) {
    const { cam: c, goal: g, camera } = this;
    if (!p) return;
    const pathChanged = this.path !== track.points || this.estimates !== estimates || this.band !== band;
    if (pathChanged) {
      this.band = band;
      this.path = track.points;
      this.estimates = estimates;
      // The geographic positions don't change as the camera moves. Reuse
      // the coordinates computed for the bounding box for every HUD draw.
      this.positions = new Map();
      const box = new T.Box3();
      const add = point => {
        const position = xyz(point);
        this.positions.set(point, position);
        box.expandByPoint(position);
      };
      this.path.forEach(add);
      for (const { points } of estimates) points.forEach(add);
      if (band) for (const edge of [band.left, band.right, band.tip]) edge.forEach(add);
      this.center = box.getCenter(vec());
      const span = box.getSize(vec()).length();
      const oldRange = this.fitRange;
      this.fitRange = Math.max(160, span * 1.94 * Math.max(1, 1.28 / this.camera.aspect));
      this.fitRange = Math.min(this.mobile && this.camera.aspect < 0.5 ? 32000000 : 27800000, this.fitRange);
      if (this.mode === 'route' && this.fitRange !== oldRange) {
        this.goal.range = this.fitRange;
        // The initial preset is chosen before telemetry supplies a bounding box.
        if (oldRange == null && !this.transition) c.range = this.fitRange;
      }
    }
    if (this.transition) {
      const change = this.transition;
      change.elapsed += dt;
      Object.assign(c, presetPose(change.from, g, change.elapsed / change.duration));
      if (change.elapsed >= change.duration) this.transition = null;
    } else {
      // Direct mouse, wheel and touch input retain their responsive damping.
      const r = 1 - Math.exp(-dt * 8);
      for (const k of ['yaw', 'pitch', 'focus', 'center']) c[k] = tween(c[k], g[k], r);
      c.range = Math.exp(tween(Math.log(c.range), Math.log(g.range), r));
    }
    // Finish the exponential approach at subpixel precision, so a settled
    // camera can stop requesting frames entirely.
    this.moving = Math.abs(c.range - g.range) > 1e-7 * g.range ||
      Math.abs(c.yaw - g.yaw) > 1e-7 || Math.abs(c.pitch - g.pitch) > 1e-7 ||
      Math.abs(c.focus - g.focus) > 1e-7 || Math.abs(c.center - g.center) > 1e-9;
    if (!this.moving) {
      this.transition = null;
      Object.assign(c, g);
    }
    let pitch = c.pitch;
    if (this.motion) this.time += dt;
    const clock =
      this.light === 'now'
        ? Math.floor(Date.now() / 1000)
        : this.light === 'night'
          ? Math.floor(p.t / 86400) * 86400 - p.lon * 240
          : this.light === 'day'
            ? Math.floor(p.t / 86400) * 86400 + (12 - p.lon / 15) * 3600
            : p.t;
    const base = this.rig.pivot.localToWorld(vec(0, c.focus, 0));
    if (c.center > 0) {
      const mat = basis(p.lat, p.lon).transpose();
      base.lerp(this.center.clone().sub(xyz(p)).applyMatrix4(mat), c.center);
    }
    // Interpolate in distance-normalized space so a long flight overview
    // never strands the close camera hundreds of kilometres off-target.
    if (c.center < 1 && base.length() > c.range * 0.67 + 6) base.setLength(c.range * 0.67 + 6);
    // Keep nearby orbits above the local ground plane. Ease out this
    // restriction when the entire orbit clears the opposite hemisphere.
    const floor = Math.asin(clamp((1 - p.alt - base.y) / c.range, -1, 1));
    const clear = T.MathUtils.smoothstep(c.range - p.alt, 2 * R, 3 * R);
    pitch = Math.max(tween(floor, -Math.PI / 2, clear), pitch);
    camera.position
      .set(Math.sin(c.yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(c.yaw) * Math.cos(pitch))
      .multiplyScalar(c.range)
      .add(base);
    camera.lookAt(base);
    const near = c.range < 150;
    const { inv, origin, direction, skip } = this.earth.draw(
      this.renderer,
      camera,
      p,
      clock,
      this.clouds,
      this.detail,
      near,
      this.motion,
      playing || this.moving,
    );
    if (near && !skip) {
      this.rig.animate(this.time, direction, p.alt);
      fitRigCamera(camera, this.rig.pivot);
      this.renderer.clearDepth();
      this.renderer.toneMapping = T.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.12;
      this.renderer.render(this.rig.scene, camera);
      this.renderer.toneMapping = T.NoToneMapping;
    }
    // The position pulse is composited separately so a stationary route
    // doesn't force a full-resolution canvas clear and redraw on each frame.
    if ((c.range >= 3 || !this.hudClear) && (!skip || pathChanged)) this.hud(p, inv, origin);
    this.hudClear = c.range < 3;
    return c;
  }
  hud(p, inv, origin) {
    const { ctx: x, w, h, camera, cam } = this;
    this.routeSegments = [];
    this.contactPixels = [];
    this.launchPixel = null;
    x.clearRect(0, 0, w, h);
    const showTrack = cam.range >= 22 && !(this.mode === 'rig' && this.w < 700 && cam.range < 50);
    if (!showTrack && !this.pulse.hidden) this.pulse.hidden = true;
    if (cam.range < 3) return;
    const toPixel = (v, t) => {
      v.applyMatrix4(camera.matrixWorldInverse);
      if (v.z >= -0.0001) return null;
      const depth = -v.z;
      v.applyMatrix4(camera.projectionMatrix);
      return { x: w * (0.5 + 0.5 * v.x), y: h * (0.5 - 0.5 * v.y), depth, t };
    };
    if (cam.range > 3 && cam.range < 105) {
      // The rig was just rendered. Use its final transform for the entire
      // wire instead of updating the scene hierarchy at every vertex.
      const wire = vec(), matrix = this.rig.pivot.matrixWorld;
      x.globalAlpha = clamp((cam.range - 3) * 0.4, 0, 0.65);
      x.strokeStyle = '#ffcc93';
      x.lineWidth = 1;
      x.beginPath();
      for (let j = -36; j <= 36; j++) {
        const f = j / 36,
          v = toPixel(wire.set(0.025 * Math.sin(f * 11 + this.time * 0.6) * Math.sin(Math.PI * f),
            4.528 * f, 0).applyMatrix4(matrix));
        if (v) x.lineTo(v.x, v.y);
      }
      x.stroke();
      x.globalAlpha = 1;
    }
    // On small screens the preset has to pull back past the usual route
    // threshold. Keep the position marker from covering the probe.
    if (!showTrack) return;
    const alpha = clamp((cam.range - 22) / 22, 0, 1);
    const ec = camera.position.clone().add(vec(0, R + p.alt, 0));
    const v = vec(), d = vec(), nearest = vec();
    const pos = (point) => {
      v.copy(this.positions.get(point) || xyz(point)).sub(origin).applyMatrix4(inv);
      d.copy(v).sub(camera.position);
      nearest.copy(ec).addScaledVector(d, clamp(-ec.dot(d) / d.lengthSq(), 0, 1));
      if (nearest.length() < R - 1) return null;
      return toPixel(v, point.t);
    };
    // The envelope is at flight altitude. Project its edges with the same
    // horizon test as the track, but keep route picking on the centerline.
    if (this.band) drawEnvelope(x, this.band, pos, alpha);
    // Use exactly the geometry drawn on the HUD. A hidden endpoint,
    // signal gap or new stroke breaks both drawing and hit testing.
    const trace = (path, a, b) => {
      if (!b) return null;
      if (a && b.t - a.t <= GAP_SECONDS) {
        path.lineTo(b.x, b.y);
        this.routeSegments.push([a, b]);
      } else path.moveTo(b.x, b.y);
      return b;
    };
    const travel = this.path.filter((a) => a.t <= p.t);
    // Project a faint vertical below each fix to show its true altitude when
    // viewing the trajectory obliquely. Dim the later portions during replay.
    if (cam.range < 4000000 || p.t < this.path.at(-1).t) {
      x.save();
      x.lineWidth = 2.6;
      x.globalAlpha = 0.58 * alpha;
      x.strokeStyle = '#70f4cb';
      x.beginPath();
      let last = null;
      if (p.interpolated && !p.projected) last = trace(x, null, pos(p));
      for (const a of this.path) {
        if (a.t < p.t) continue;
        last = trace(x, last, pos(a));
      }
      x.stroke();
      x.lineWidth = 1.2;
      x.strokeStyle = '#17313988';
      x.beginPath();
      if (cam.range < 4000000) for (const a of travel) {
        const b = pos(a),
          c = pos({ ...a, alt: 0.6 });
        if (b && c) {
          x.moveTo(b.x, b.y);
          x.lineTo(c.x, c.y);
        }
      }
      x.stroke();
      x.restore();
    }
    if (p.interpolated && !p.projected) travel.push(p);
    const path = new Path2D(),
      nodes = [];
    let prev = null;
    for (const point of travel) {
      prev = trace(path, prev, pos(point));
      if (prev) nodes.push(prev);
    }
    x.save();
    x.globalAlpha = alpha;
    x.lineCap = 'round';
    x.lineJoin = 'round';
    x.shadowBlur = 10;
    x.shadowColor = '#082633';
    x.strokeStyle = '#102937a0';
    x.lineWidth = 5.5;
    x.stroke(path);
    x.shadowBlur = 0;
    x.lineWidth = 2.6;
    x.strokeStyle = '#70f4cb';
    x.stroke(path);
    const disk = (v, r, c) => {
      x.beginPath();
      x.arc(v.x, v.y, r, 0, Math.PI * 2);
      x.fillStyle = c;
      x.fill();
    };
    if (nodes.length && cam.range < 4000000) {
      disk(nodes[0], 6, '#ecfff8');
      disk(nodes[0], 4, '#173947');
    }
    if (cam.range < 4000000)
      for (const node of nodes) {
        disk(node, 3.5, '#16454a');
        disk(node, 2.2, '#cdfefe');
      }
    if (this.estimates.length) {
      const fixes = [];
      const drift = (points, opacity, color, dotted = false) => {
        if (points.length < 2) return;
        const line = new Path2D();
        let last = null;
        for (const sample of points) last = trace(line, last, pos(sample));
        x.globalAlpha = alpha * opacity;
        if (dotted) x.setLineDash([0.1, 7]);
        x.lineWidth = dotted ? 5.4 : 5;
        x.strokeStyle = dotted ? '#101820bd' : '#281708bb';
        x.stroke(line);
        x.lineWidth = dotted ? 3.2 : 2.8;
        x.strokeStyle = color;
        x.stroke(line);
        if (dotted) x.setLineDash([]);
      };
      for (const { points: segment, online, partial, marker } of this.estimates) {
        const first = segment[0], last = segment.at(-1);
        if (last.forecasted) {
          // The first run starts at the present. Each subsequent run
          // starts on a predicted radio transition, never a received fix.
          const color = forecastColor(online);
          drift(segment, 1, color, true);
          const edge = first.forecasted && pos(first);
          if (edge) {
            this.contactPixels.push(edge);
            disk(edge, 6, '#132430');
            disk(edge, 4, color);
          }
          continue;
        }
        const color = partial ? partialColor : '#ffbc62';
        if (p.t >= last.t) drift(segment, 1, color);
        else if (p.t <= first.t) drift(segment, 0.48, color);
        else {
          const before = segment.filter(a => a.t <= p.t);
          const after = segment.filter(a => a.t >= p.t);
          if (p.interpolated) {
            before.push(p);
            after.unshift(p);
          }
          drift(before, 1, color);
          drift(after, 0.48, color);
        }
        if (partial) {
          // Keep a single two-minute slot visible and selectable at globe scale.
          const hit = pos(marker);
          if (hit) {
            this.contactPixels.push(hit);
            x.globalAlpha = alpha * (hit.t <= p.t ? 1 : 0.65);
            disk(hit, 4, '#1a132a');
            disk(hit, 2.8, partialColor);
          }
          continue;
        }
        for (const anchor of [first, last]) {
          if (anchor.projected) continue;
          const fix = pos(anchor);
          if (!fix) continue;
          fixes.push(fix);
          x.globalAlpha = alpha * (anchor.t <= p.t ? 1 : 0.55);
          disk(fix, 6, '#132430');
          disk(fix, 4, '#70f4cb');
        }
      }
      // A partial slot and a complete fix may project to adjacent pixels.
      // Keep the fix selectable and its mint center visible in the overview.
      for (const fix of fixes) {
        x.globalAlpha = alpha * (fix.t <= p.t ? 1 : 0.55);
        disk(fix, 2, '#70f4cb');
        this.contactPixels.push(fix);
      }
      x.globalAlpha = alpha;
    }
    // Keep the launch selectable even when its first wind samples are
    // closer together than a pixel or the next point is below the horizon.
    if (this.path[0].launch) {
      const start = this.launchPixel = pos(this.path[0]);
      if (start) {
        disk(start, 6, '#132430');
        disk(start, 4, '#ecfff8');
        disk(start, 2, '#16454a');
      }
    }
    const mark = pos(p);
    this.pulse.hidden = !mark;
    if (mark) {
      this.pulse.classList.toggle('projected', !!p.projected);
      this.pulse.classList.toggle('partial', !!p.partial);
      this.pulse.classList.toggle('forecasted', !!p.forecasted);
      this.pulse.style.left = mark.x + 'px';
      this.pulse.style.top = mark.y + 'px';
      disk(mark, 9, '#132430');
      disk(mark, 7, '#ebffff');
      disk(mark, 5, p.forecasted ? '#9098a3' : p.partial ? partialColor : p.projected ? '#ffae4a' : '#16d9ad');
    }
    x.restore();
  }
}

// Fill adjacent strips in a single operation to avoid alpha seams. Break
// strokes at occluded vertices instead of closing them across the globe.
function drawEnvelope(ctx, band, pos, alpha) {
  const outline = new Path2D(), area = new Path2D();
  function edge(points) {
    let previous = null;
    return points.map(point => {
      const p = pos(point);
      if (p) {
        if (previous) outline.lineTo(p.x, p.y);
        else outline.moveTo(p.x, p.y);
      }
      previous = p;
      return p;
    });
  }
  const left = edge(band.left), right = edge(band.right), tip = edge(band.tip);
  for (let i = 1; i < left.length; i++) {
    const a = left[i - 1], b = left[i], c = right[i], d = right[i - 1];
    if (!a || !b || !c || !d) continue;
    area.moveTo(a.x, a.y);
    area.lineTo(b.x, b.y);
    area.lineTo(c.x, c.y);
    area.lineTo(d.x, d.y);
    area.closePath();
  }
  if (tip.every(Boolean)) {
    area.moveTo(tip[0].x, tip[0].y);
    for (const p of tip) area.lineTo(p.x, p.y);
    area.closePath();
  }
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.fillStyle = 'rgba(206, 222, 239, .10)';
  ctx.fill(area);
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = 'rgba(10, 18, 27, .48)';
  ctx.stroke(outline);
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(231, 239, 248, .86)';
  ctx.stroke(outline);
  ctx.restore();
}
