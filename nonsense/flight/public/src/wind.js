// Open-Meteo gives meteorological directions (where wind comes FROM).
// Convert to east and north components before averaging across 0° or 360°.
import { R, DEG, wrap, clamp, distance } from './data.js?v=6';

const levels = [
  [1000, 110], [975, 320], [950, 500], [925, 800], [900, 1000], [850, 1500],
  [800, 1900], [700, 3000], [600, 4200], [500, 5600], [400, 7200], [300, 9200],
  [250, 10400], [200, 11800], [150, 13500], [100, 15800], [70, 17700],
  [50, 19300], [30, 22000],
];
const hour = 3600;
export const maxAge = 48 * hour;
export const forecastHorizon = 48 * hour;

function mix(a, b, f) {
  return { east: a.east + (b.east - a.east) * f, north: a.north + (b.north - a.north) * f };
}

export function windAt(hourly, pressures, altitude, t, member = '') {
  const at = i => {
    const samples = [];
    for (const pressure of pressures) {
      const key = pressure + 'hPa' + member;
      const h = hourly['geopotential_height_' + key]?.[i];
      const speed = hourly['wind_speed_' + key]?.[i];
      const from = hourly['wind_direction_' + key]?.[i];
      if (![h, speed, from].every(Number.isFinite) || speed < 0 || speed > 200) continue;
      samples.push({ h, east: -speed * Math.sin(from * DEG), north: -speed * Math.cos(from * DEG) });
    }
    samples.sort((a, b) => a.h - b.h);
    const upper = samples.findIndex(v => v.h >= altitude);
    if (upper >= 0 && samples[upper].h === altitude) return samples[upper];
    // The launch can be below the lowest pressure surface. In that case
    // use the model's near-surface wind measured 10 m above local ground.
    if (upper === 0) {
      const speed = hourly['wind_speed_10m' + member]?.[i], from = hourly['wind_direction_10m' + member]?.[i];
      if (Number.isFinite(speed) && speed >= 0 && speed <= 200 && Number.isFinite(from))
        return { east: -speed * Math.sin(from * DEG), north: -speed * Math.cos(from * DEG) };
    }
    if (upper < 1) throw Error('Wind data does not cover the reported altitude');
    const a = samples[upper - 1], b = samples[upper];
    return mix(a, b, (altitude - a.h) / (b.h - a.h));
  };
  const times = hourly.time;
  const i = times.findIndex(s => s >= t);
  if (i >= 0 && times[i] === t) return at(i);
  if (i < 1 || times[i] - times[i - 1] !== hour) throw Error('Wind data does not cover the flight time');
  return mix(at(i - 1), at(i), (t - times[i - 1]) / hour);
}

export function pressureLevels(altitude) {
  let closest = 0;
  levels.forEach(([, h], i) => {
    if (Math.abs(h - altitude) < Math.abs(levels[closest][1] - altitude)) closest = i;
  });
  const start = clamp(closest - 1, 0, levels.length - 3);
  return levels.slice(start, start + 3).map(([v]) => v);
}

export async function windProfiles(host, locations, pressures, window, signal) {
  const fields = pressures.flatMap(h =>
    ['wind_speed', 'wind_direction', 'geopotential_height'].map(name => name + '_' + h + 'hPa'));
  if (locations.some(p => p.alt < 350)) fields.push('wind_speed_10m', 'wind_direction_10m');
  const query = new URLSearchParams({
    latitude: locations.map(p => p.lat.toFixed(2)).join(','),
    longitude: locations.map(p => p.lon.toFixed(2)).join(','),
    hourly: fields.join(','), wind_speed_unit: 'ms', timeformat: 'unixtime',
    cell_selection: 'nearest', ...window,
  });
  const endpoint = host === 'ensemble-api.open-meteo.com' ? 'ensemble' : 'forecast';
  const response = await fetch('https://' + host + '/v1/' + endpoint + '?' + query, {
    cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (!response.ok) throw Error('Weather service returned ' + response.status);
  const data = await response.json();
  const rows = Array.isArray(data) ? data : [data];
  if (rows.length !== locations.length || rows.some(r => !r.hourly?.time?.length))
    throw Error('Incomplete wind profiles');
  return rows.map(r => r.hourly);
}

// Keep a small number of hourly profiles in this tab while following a fix.
const profiles = new Map();
export async function forecast(p, t, signal) {
  const pressures = pressureLevels(p.alt);
  const latitude = p.lat.toFixed(2), longitude = p.lon.toFixed(2);
  const key = [latitude, longitude, ...pressures].join('/');
  const now = Date.now() / 1000;
  let record = profiles.get(key);
  if (!record || now - record.updated >= 1800 || record.hourly.time[0] > t || record.hourly.time.at(-1) < t) {
    const [hourly] = await windProfiles('api.open-meteo.com', [p], pressures, {
      past_hours: Math.max(1, Math.ceil((now - t) / hour) + 1), forecast_hours: 3,
    }, signal);
    record = { updated: now, hourly };
    if (profiles.size >= 96) profiles.delete(profiles.keys().next().value);
    profiles.set(key, record);
  }
  return windAt(record.hourly, pressures, p.alt, t);
}

export function advance(p, v, seconds) {
  const speed = Math.hypot(v.east, v.north);
  const course = Math.atan2(v.east, v.north);
  const d = speed * seconds / (R + p.alt);
  const a = p.lat * DEG;
  const b = Math.asin(clamp(Math.sin(a) * Math.cos(d) + Math.cos(a) * Math.sin(d) * Math.cos(course), -1, 1));
  const delta = Math.atan2(Math.sin(course) * Math.sin(d) * Math.cos(a), Math.cos(d) - Math.sin(a) * Math.sin(b));
  return {
    t: p.t + seconds, lat: b / DEG, lon: wrap(p.lon + delta / DEG), alt: p.alt,
    km: p.km + R * d / 1000, speed: speed * 3.6, projected: true,
  };
}

// Both legs use the same ten-minute integration and distance accounting.
function integrate(path, wind, end, seconds, forecasted = false) {
  let p = path.at(-1);
  for (let dt = 0; dt < seconds; dt += 600) {
    const step = Math.min(600, seconds - dt);
    p = advance(p, mix(wind, end, (dt + step / 2) / seconds), step);
    const v = mix(wind, end, (dt + step) / seconds);
    p.speed = Math.hypot(v.east, v.north) * 3.6;
    if (forecasted) p.forecasted = true;
    path.push(p);
  }
  return p;
}

// Integrate at the last reported GPS altitude. Estimate the endpoint of each
// hour, resample the wind there, then correct the track in ten-minute steps.
export async function project(fix, until, signal, sample = forecast) {
  if (until <= fix.t || until - fix.t > maxAge) return [];
  const path = [fix];
  let p = fix;
  let wind = await sample(p, p.t, signal);
  while (p.t < until) {
    signal.throwIfAborted();
    const seconds = Math.min(hour, until - p.t);
    const guess = advance(p, wind, seconds);
    const end = await sample(guess, guess.t, signal);
    signal.throwIfAborted();
    p = integrate(path, wind, end, seconds);
    wind = end;
  }
  return path;
}

// Sample on UTC hours so a one-minute advance of the live clock can reuse
// the same weather. Fetch nearby hours together along the expected course.
const futureProfiles = new Map();
const isoHour = t => new Date(t * 1000).toISOString().slice(0, 13) + ':00';
async function futureWind(guess, wind, until, pressures, signal) {
  const now = Date.now() / 1000;
  let record = futureProfiles.get(guess.t);
  // Correct the sampling locations when the wind turns or a new fix moves us.
  if (!record || now - record.updated >= 1800 || record.level !== pressures[1] ||
      distance(guess, record.location) > 30000) {
    const locations = [guess];
    while (locations.length < 6 && locations.at(-1).t < until)
      locations.push(advance(locations.at(-1), wind, hour));
    const rows = await windProfiles('api.open-meteo.com', locations, pressures, {
      start_hour: isoHour(guess.t), end_hour: isoHour(locations.at(-1).t),
    }, signal);
    signal.throwIfAborted();
    for (const [i, location] of locations.entries()) {
      futureProfiles.set(location.t, { location, hourly: rows[i], updated: now, level: pressures[1] });
    }
    for (const t of futureProfiles.keys()) if (t < until - forecastHorizon || t > until) futureProfiles.delete(t);
    record = futureProfiles.get(guess.t);
  }
  try {
    return windAt(record.hourly, pressures, guess.alt, guess.t);
  } catch (error) {
    // Allow the next retry to replace a profile with missing pressure data.
    futureProfiles.delete(guess.t);
    throw error;
  }
}

// The shared first point still describes the present. Only points strictly
// after it are forecasted. Interpolate the last partial hour to exactly +48 h.
export async function forecastPath(present, signal) {
  signal.throwIfAborted();
  const path = [present], until = present.t + forecastHorizon;
  const pressures = pressureLevels(present.alt);
  let p = present, wind = await forecast(p, p.t, signal);
  while (p.t < until) {
    signal.throwIfAborted();
    const seconds = hour - p.t % hour;
    const guess = advance(p, wind, seconds);
    const next = await futureWind(guess, wind, Math.ceil(until / hour) * hour, pressures, signal);
    signal.throwIfAborted();
    const step = Math.min(seconds, until - p.t);
    const end = mix(wind, next, step / seconds);
    p = integrate(path, wind, end, step, true);
    wind = end;
  }
  return path;
}
