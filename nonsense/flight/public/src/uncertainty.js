// Propagate ECMWF wind perturbations from the last fix through the forecast.
// Distances here are metres in the moving balloon's east/north tangent plane.
import { DEG, R, clamp, sample, distance } from './data.js?v=6';
import { advance, windAt, coversWind, windProfiles, pressureLevels } from './wind.js?v=6';
import { cachedWeather, halfHour } from './weather-cache.js';

const hour = 3600, interval = 6 * hour, radius = 120000;
const isoHour = t => new Date(t * 1000).toISOString().slice(0, 13) + ':00';
const move = (p, east, north) => {
  if (!east && !north) return { lat: p.lat, lon: p.lon, alt: p.alt, t: p.t };
  const { lat, lon } = advance(p, { east, north }, 1);
  return { lat, lon, alt: p.alt, t: p.t };
};
function offset(p, q) {
  const a = p.lat * DEG, b = q.lat * DEG, d = (q.lon - p.lon) * DEG;
  const x = Math.cos(b) * Math.sin(d);
  const y = Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(d);
  const length = Math.hypot(x, y);
  if (!length) return [0, 0];
  const scale = distance(p, q) * (1 + p.alt / R) / length;
  return [scale * x, scale * y];
}

const levels = [[1000,110], [925,800], [850,1500], [700,3000], [600,4200],
  [500,5600], [400,7200], [300,9200], [250,10400], [200,11800], [150,13500],
  [100,15800], [50,19300]];
function ensembleLevels(alt) {
  // Request a third level near a pressure surface that could move across
  // the balloon in different members. Interpolation uses actual heights.
  const i = levels.findIndex(([, h]) => h >= alt);
  if (i < 0) throw Error('Outside ensemble pressure range');
  const lo = Math.max(0, i - 1 - (i > 0 && alt - levels[i - 1][1] < 300 ? 1 : 0));
  const hi = Math.min(levels.length, i + 1 + (levels[i][1] - alt < 300 ? 1 : 0));
  return levels.slice(lo, hi).map(([pressure]) => pressure);
}

const components = v => [v.east, v.north];
const blend = (a, b, f) => a.map((x, i) => x + (b[i] - x) * f);
const mean = a => a.reduce((sum, v) => sum + v, 0) / a.length;
const average = a => [mean(a.map(v => v[0])), mean(a.map(v => v[1]))];
const membersOf = row => [...new Set(Object.keys(row)
  .filter(k => /^wind_speed_\d+hPa(_member\d+)?$/.test(k)).map(k => k.split('hPa')[1]))];

// Save each expensive ensemble batch as it succeeds. If a later request is
// throttled we can resume without paying for the earlier stations again.
async function stationWinds(group, pressures, range, ensemble, signal) {
  const model = ensemble ? 'ecmwf_ifs025' : 'gradient';
  const key = [model, range.start_hour, range.end_hour, ...pressures, group[0].alt < 350].join('/');
  const batch = await cachedWeather(key, ensemble ? 3 * hour * 1000 : halfHour, signal, async () => {
    const locations = ensemble ? group : group.flatMap(p => [move(p, radius, 0), move(p, -radius, 0),
      move(p, 0, radius), move(p, 0, -radius)]);
    const rows = ensemble
      ? await windProfiles('ensemble-api.open-meteo.com', locations, pressures, { ...range, models: model }, signal)
      : await windProfiles('api.open-meteo.com', locations, pressures, range, signal);
    for (const [i, row] of rows.entries()) {
      const { alt, t } = locations[i];
      if (!ensemble) windAt(row, pressures, alt, t);
      else if (membersOf(row).filter(id => coversWind(row, pressures, alt, t, id)).length < 20)
        throw Error('Insufficient complete ensemble members');
    }
    return { group, rows };
  }, saved => saved.group.length === group.length &&
    group.every((p, i) => distance(p, saved.group[i]) <= 60000));
  return batch.rows;
}

// Each station represents six hours of the trajectory. Sample the local
// change of the wind field too, so a displaced member can enter faster,
// slower or turning airflow. Locations are batched, never one call per member.
async function weather(path, signal) {
  const start = path[0], end = path.at(-1);
  const pressures = ensembleLevels(start.alt), local = pressureLevels(start.alt);
  const stations = [];
  for (let t = start.t; t < end.t; t += interval) stations.push(sample(path, t));
  stations.push(end);
  const winds = [], gradients = [];
  for (let i = 0; i < stations.length; i += 3) {
    signal.throwIfAborted();
    const group = stations.slice(i, i + 3);
    const range = {
      start_hour: isoHour(group[0].t - interval / 2),
      end_hour: isoHour(Math.ceil((group.at(-1).t + interval / 2) / hour) * hour),
    };
    winds.push(...await stationWinds(group, pressures, range, true, signal));
    gradients.push(...await stationWinds(group, local, range, false, signal));
  }
  // Keep the member IDs aligned across every time and location. Never replace
  // a missing member with another forecast or with a zero wind.
  const members = membersOf(winds[0]);
  const fields = [];
  for (let i = 0; i < stations.length * 2 - 1; i++) {
    const j = Math.floor(i / 2), k = Math.ceil(i / 2);
    const t = (stations[j].t + stations[k].t) / 2;
    const at = (n, member) => components(windAt(winds[n], pressures, start.alt, t, member));
    const values = members.map(id => {
      try {
        const a = at(j, id);
        return j === k ? a : blend(a, at(k, id), 0.5);
      } catch { return null; }
    });
    const nearby = (n, side) => components(windAt(gradients[4 * n + side], local, start.alt, t));
    const [e, w, n, s] = [0, 1, 2, 3].map(side =>
      j === k ? nearby(j, side) : blend(nearby(j, side), nearby(k, side), 0.5));
    fields.push({ t, values, dx: e.map((v, a) => (v - w[a]) / 2), dy: n.map((v, a) => (v - s[a]) / 2) });
  }
  const valid = members.map((_, i) => i).filter(i => fields.every(f => f.values[i]));
  if (valid.length < 20) throw Error('Insufficient complete ensemble members');
  for (const field of fields) {
    const rows = valid.map(i => field.values[i]), center = average(rows);
    field.values = rows.map(v => [v[0] - center[0], v[1] - center[1]]);
  }
  return { fields, stations };
}

function windError(field, member, [east, north]) {
  // Bound the linear shear correction at the sampled radius.
  const r = Math.max(radius, Math.hypot(east, north));
  return field.values[member].map((v, i) => v + (field.dx[i] * east + field.dy[i] * north) / r);
}

// Integrate along the same spherical steps as the centerline. Use the
// predictor displacement for the wind correction at the end of each step.
export function propagate(path, fields) {
  const members = fields[0].values.length;
  const tracks = [Array.from({ length: members }, () => [0, 0])];
  let index = 0;
  const interpolate = t => {
    while (index < fields.length - 2 && fields[index + 1].t < t) index++;
    const a = fields[index], b = fields[index + 1];
    const f = clamp((t - a.t) / (b.t - a.t), 0, 1);
    return { dx: blend(a.dx, b.dx, f), dy: blend(a.dy, b.dy, f),
      values: a.values.map((v, i) => blend(v, b.values[i], f)) };
  };
  let left = interpolate(path[0].t);
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i], dt = b.t - a.t;
    const right = interpolate(b.t);
    const [e, n] = offset(a, b);
    const next = tracks.at(-1).map((d, m) => {
      const p = move(a, ...d);
      const step = ([x, y]) => offset(b, move(p, e + x * dt, n + y * dt));
      const initial = windError(left, m, d);
      return step(blend(initial, windError(right, m, step(initial)), 0.5));
    });
    const center = average(next);
    tracks.push(next.map(p => [p[0] - center[0], p[1] - center[1]]));
    left = right;
  }
  return tracks;
}

// A covariance ellipse scaled to enclose 90% of the *simulated* positions
// at this time. Use the measured rank rather than assuming Gaussian errors.
function ellipse(offsets, east, north) {
  let xx = 0, yy = 0, xy = 0;
  for (const [x, y] of offsets) {
    xx += x * x;
    yy += y * y;
    xy += x * y;
  }
  // A tiny variance floor stabilizes the inverse for collinear winds.
  const epsilon = Math.max(xx, yy) * 1e-10;
  if (!epsilon) return { side: [0, 0], front: [0, 0] };
  xx += epsilon;
  yy += epsilon;
  const det = xx * yy - xy * xy;
  const radii = offsets.map(([x, y]) => Math.sqrt((yy * x * x - 2 * xy * x * y + xx * y * y) / det));
  radii.sort((a, b) => a - b);
  const scale = radii[Math.ceil(0.9 * radii.length) - 1];
  // Support points of the ellipse on either side of the track. Keep the
  // covariance tilt, including where the main error is along the flight.
  const x = -xx * north + xy * east, y = -xy * north + yy * east;
  const f = scale / Math.sqrt(y * east - x * north);
  const reach = f * Math.sqrt(det);
  return { side: [f * x, f * y], front: [reach * east, reach * north] };
}

export function envelope(path, tracks) {
  const left = [], right = [], tip = [], ellipses = [];
  let ahead = [1, 0];
  for (const [i, p] of path.entries()) {
    // A partial step at the present can be just seconds long. Measure the
    // heading over ten minutes on each side so the edges turn smoothly.
    const before = offset(p, sample(path, p.t - 600));
    const after = offset(p, sample(path, p.t + 600));
    const dx = after[0] - before[0], dy = after[1] - before[1];
    const speed = Math.hypot(dx, dy);
    if (speed) ahead = [dx / speed, dy / speed];
    const { side: [x, y], front: [u, v] } = ellipse(tracks[i], ...ahead);
    // Preserve both axes for the swept footprint, even where the ellipse
    // is stretched along the direction of travel.
    ellipses.push([p.lat, p.lon, x, y, u, v]);
    left.push(move(p, x, y));
    right.push(move(p, -x, -y));
    if (i === path.length - 1) {
      // The forward half of the final ellipse joins the two boundaries.
      // Its reach comes from wind-speed spread, independent of its width.
      tip.push(left[i]);
      for (let j = 1; j < 48; j++) {
        const angle = Math.PI * j / 48;
        const a = Math.cos(angle), b = Math.sin(angle);
        tip.push(move(p, a * x + b * u, a * y + b * v));
      }
      tip.push(right[i]);
    }
  }
  return { left, right, tip, ellipses, members: tracks[0].length };
}

export async function uncertainty(path, signal) {
  signal.throwIfAborted();
  const start = path[0], end = path.at(-1);
  // The last fix can stay unchanged for hours. The end advances with the
  // live clock even while offline. Always recompute offsets from the fix.
  const { fields } = await cachedWeather('spread', halfHour, signal, () => weather(path, signal),
    ({ stations }) => start.t >= stations[0].t && Math.abs(end.t - stations.at(-1).t) < 1800 &&
      stations.every(p => Math.abs(p.alt - start.alt) <= 75 && distance(p, sample(path, p.t)) <= 60000));
  return envelope(path, propagate(path, fields));
}
