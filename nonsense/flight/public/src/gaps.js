// Retrospective wind reconstruction between two known positions.
import { DEG, GAP_SECONDS, R, distance } from './data.js?v=6';
import { advance, pressureLevels, windAt, windProfiles } from './wind.js?v=6';
import { cachedWeather } from './weather-cache.js';

const hour = 3600;
const isoHour = t => new Date(t * 1000).toISOString().slice(0, 13) + ':00';

export function flightGaps(points) {
  const gaps = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (b.t - a.t <= GAP_SECONDS || (!a.launch && a.alt < 100) || b.alt < 100 || a.variant !== b.variant) continue;
    const key = [a.variant, a.t, a.lat, a.lon, a.alt, b.t, b.lat, b.lon, b.alt].join('/');
    gaps.push({ a, b, key });
  }
  return gaps;
}

// Request short, dated windows in batches, so a long gap does not require
// downloading the full archive at every point along the flight.
export async function historicalWinds(points, signal) {
  const result = [];
  for (let i = 0; i < points.length; i += 10) {
    signal.throwIfAborted();
    const batch = points.slice(i, i + 10);
    const pressures = [...new Set(batch.flatMap(p => pressureLevels(p.alt)))];
    const dates = {
      start_hour: isoHour(batch[0].t),
      end_hour: isoHour(Math.ceil(batch.at(-1).t / hour) * hour),
    };
    const key = 'past/' + batch.map(p => [p.t, p.lat, p.lon, p.alt].join(',')).join('/');
    const winds = await cachedWeather(key, 7 * 86400000, signal, async () => {
      const read = async host => {
        const profiles = await windProfiles(host, batch, pressures, dates, signal);
        return profiles.map((row, j) => windAt(row, pressures, batch[j].alt, batch[j].t));
      };
      try {
        return await read('historical-forecast-api.open-meteo.com');
      } catch (error) {
        // Recent model runs can arrive at the archive later than the live API.
        signal.throwIfAborted();
        if (Date.now() / 1000 - batch[0].t > 90 * 86400) throw error;
        return read('api.open-meteo.com');
      }
    });
    result.push(...winds);
  }
  return result;
}

// Interpolate on the sphere so eastbound and westbound date-line crossings
// stay short. Altitude is a linear interpolation of the two GPS heights.
function between(a, b, f) {
  const p = a.lat * DEG, q = b.lat * DEG, d = (b.lon - a.lon) * DEG;
  const heading = Math.atan2(Math.sin(d) * Math.cos(q),
    Math.cos(p) * Math.sin(q) - Math.sin(p) * Math.cos(q) * Math.cos(d));
  const angle = distance(a, b) * f / R;
  const lat = Math.asin(Math.max(-1, Math.min(1,
    Math.sin(p) * Math.cos(angle) + Math.cos(p) * Math.sin(angle) * Math.cos(heading))));
  const lon = a.lon + Math.atan2(Math.sin(heading) * Math.sin(angle) * Math.cos(p),
    Math.cos(angle) - Math.sin(p) * Math.sin(lat)) / DEG;
  return { lat: lat / DEG, lon: ((lon + 540) % 360) - 180, alt: a.alt + (b.alt - a.alt) * f };
}

// Integrate the same field forward from the earlier fix and backward from
// the later one. Blend the trajectories smoothly to avoid snapping at either
// report. The model never fabricates new receiver reports.
function integrate(a, b, stations, winds) {
  const samples = [{ t: a.t, alt: a.alt }];
  for (let i = 1; i < stations.length; i++) {
    const left = stations[i - 1].t, right = stations[i].t;
    const steps = Math.ceil((right - left) / 600);
    for (let j = 1; j <= steps; j++) {
      const t = left + Math.round((right - left) * j / steps);
      const f = (j - 0.5) / steps;
      const wind = {};
      for (const k of ['east', 'north']) wind[k] = winds[i - 1][k] * (1 - f) + winds[i][k] * f;
      samples.push({ t, alt: a.alt + (b.alt - a.alt) * (t - a.t) / (b.t - a.t), wind, station: j === steps });
    }
  }
  const forward = [a], reverse = [];
  reverse[samples.length - 1] = b;
  for (let i = 1; i < samples.length; i++) {
    const s = samples[i];
    forward[i] = advance(forward[i - 1], s.wind, s.t - samples[i - 1].t);
    forward[i].alt = s.alt;
  }
  for (let i = samples.length - 2; i >= 0; i--) {
    const s = samples[i];
    reverse[i] = advance(reverse[i + 1], samples[i + 1].wind, s.t - samples[i + 1].t);
    reverse[i].alt = s.alt;
  }
  const path = [a], positions = [a];
  for (let i = 1; i < samples.length - 1; i++) {
    const s = samples[i], f = (s.t - a.t) / (b.t - a.t);
    const p = between(forward[i], reverse[i], f * f * (3 - 2 * f));
    const estimate = { ...p, t: s.t, projected: true, reconstructed: true };
    path.push(estimate);
    if (s.station) positions.push(estimate);
  }
  positions.push(b);
  path.push(b);
  return { path, positions };
}

// The bundled archive holds wind vectors sampled along the refined route.
// Match the full pair of fixes before using it, including coordinates and heights.
export function initialPath({ a, b, key }, archive) {
  const rows = archive[key];
  if (rows?.[0]?.[0] === a.t && rows.at(-1)[0] === b.t &&
      rows.every((row, i) => row.length === 6 && row.every(Number.isFinite) &&
        (!i || (row[0] > rows[i - 1][0] && row[0] - rows[i - 1][0] <= hour)))) {
    const stations = rows.map(([t]) => ({ t }));
    const winds = rows.map(([, , , , east, north]) => ({ east, north }));
    return integrate(a, b, stations, winds).path;
  }
  // Keep the slider usable while the archive is loading or unavailable.
  // This direct interpolation is labelled separately from wind estimates.
  const steps = Math.ceil((b.t - a.t) / 600);
  const path = [a];
  for (let i = 1; i < steps; i++) {
    const t = a.t + Math.round((b.t - a.t) * i / steps);
    path.push({ ...between(a, b, (t - a.t) / (b.t - a.t)), t,
      projected: true, reconstructed: true, provisional: true });
  }
  path.push(b);
  return path;
}

export async function reconstruct(a, b, signal, read = historicalWinds) {
  // Sample changing wind layers during ascent at most 500 vertical metres apart.
  const count = Math.ceil(Math.max((b.t - a.t) / hour, Math.abs(b.alt - a.alt) / 500));
  const stations = Array.from({ length: count + 1 }, (_, i) => {
    const t = a.t + Math.round((b.t - a.t) * i / count);
    return { ...between(a, b, (t - a.t) / (b.t - a.t)), t };
  });
  const winds = await read(stations, signal);
  signal.throwIfAborted();
  const first = integrate(a, b, stations, winds);
  // Refine the wind samples along the estimated arc when it differs
  // appreciably from the direct route. Keep both endpoints unchanged.
  if (!stations.some((p, i) => distance(p, first.positions[i]) > 10000)) return first.path;
  let refined;
  try {
    refined = await read(first.positions.slice(1, -1), signal);
  } catch {
    signal.throwIfAborted();
    // The entire first pass is already based on sampled winds.
    return first.path;
  }
  signal.throwIfAborted();
  return integrate(a, b, stations, [winds[0], ...refined, winds.at(-1)]).path;
}
