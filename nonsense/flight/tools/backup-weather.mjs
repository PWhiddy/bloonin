#!/usr/bin/env -S node --experimental-default-type=module
// Save the V1 flight outside the public site. No npm packages or server required.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { decode, flightReports, query, replayPoints } from '../public/src/data.js';
import { flightGaps, historicalWinds, initialPath, reconstruct } from '../public/src/gaps.js';
import { forecastPath, maxAge, project } from '../public/src/wind.js';
import { uncertainty } from '../public/src/uncertainty.js';

const viewer = fileURLToPath(new URL('../', import.meta.url));
const root = join(viewer, '../..');
const output = join(root, 'weather_data_backup/v1_flight');
const snapshots = join(output, 'snapshots');
const historyFile = join(output, 'history.json'), windsFile = join(output, 'winds.json');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const iso = t => new Date(t * 1000).toISOString();
const signal = new AbortController().signal;

function save(file, data) {
  const temp = file + '.' + process.pid + '.tmp';
  writeFileSync(temp, data, { flag: 'wx' });
  renameSync(temp, file);
}

function flight(history) {
  const { flights } = flightReports(history, history.frames);
  const track = flights.find(f => f.points[0].launch);
  assert(track, 'No V1 launch and confirmed fixes');
  return track;
}

async function reports(now) {
  const config = read(join(viewer, 'public/history.json'));
  const launch = flight(config).points[0];
  const signs = new Set(config.families[launch.variant].map(f => f[1]));
  const rows = new Map();
  // These sources overlap. Retain ambiguous locators but never count a spot twice.
  function merge(frames) {
    for (const frame of frames) {
      const [t, sign, loc, count] = frame;
      if (t < launch.t || t > now || !signs.has(sign)) continue;
      const key = [t, sign, loc].join('/');
      if (count > (rows.get(key)?.[3] ?? 0)) rows.set(key, frame);
    }
  }
  merge(config.frames);
  if (existsSync(historyFile)) merge(read(historyFile).frames);
  if (existsSync(join(root, 'wspr_20m.csv'))) {
    const source = "from telemetry import snapshot, ROOT; print(snapshot(ROOT / 'wspr_20m.csv').decode())";
    merge(JSON.parse(execFileSync('python3', ['-B', '-c', source], { cwd: viewer, maxBuffer: 32e6 })).frames);
  }
  try {
    merge(await query(config, launch.t, now));
  } catch (error) {
    console.warn('WSPR Live unavailable, using local reports.', error.message);
  }
  const frames = [...rows.values()].sort((a, b) => a[0] - b[0]);
  const fixes = decode(config, frames).map(p => ({
    time_utc: iso(p.t).slice(0, 19).replace('T', ' '), variant: p.variant, latitude: p.lat,
    longitude: p.lon, altitude_meters: p.alt, temperature_celsius: p.temp,
  }));
  return { ...config, endpoint: null, frames, fixes };
}

// The viewer samples a second time along the bent path when needed. The
// refined samples supersede the interior of the first pass, preserving both ends.
async function sampleGap(gap) {
  const samples = new Map();
  let failure;
  const path = await reconstruct(gap.a, gap.b, signal, async points => {
    let winds;
    try {
      winds = await historicalWinds(points, signal);
    } catch (error) {
      failure = error;
      throw error;
    }
    points.forEach(({ t, lat, lon, alt }, i) => samples.set(t,
      [t, +lat.toFixed(2), +lon.toFixed(2), alt, winds[i].east, winds[i].north]));
    return winds;
  });
  // The interactive viewer can fall back to its first pass during outages.
  // Leave this interval pending for a future backup if refinement failed.
  if (failure) throw failure;
  const rows = [...samples.values()];
  assert.deepEqual(initialPath(gap, { [gap.key]: rows }), path);
  return rows;
}

function verifyHistory(history, winds) {
  const { points } = flight(history);
  const gaps = flightGaps(points);
  const paths = gaps.map(gap => {
    const path = initialPath(gap, winds.intervals);
    assert(!path[1].provisional, 'Missing wind samples for ' + gap.key);
    return path;
  });
  const route = replayPoints(points, null, paths);
  assert(route.every((p, i) => Number.isFinite(p.lat + p.lon + p.alt + p.km) &&
    (!i || (p.t > route[i - 1].t && p.t - route[i - 1].t <= 3600))), 'Broken replay');
  console.log(points.length - 1, 'GPS fixes through', iso(points.at(-1).t), 'and', gaps.length, 'wind-filled gaps');
  return points.at(-1);
}

async function saveHistory(now) {
  const history = await reports(now);
  const winds = read(join(viewer, 'public/winds.json'));
  winds.source = 'Open-Meteo historical forecast and recent forecast fallback (CC BY 4.0), https://open-meteo.com/';
  if (existsSync(windsFile)) Object.assign(winds.intervals, read(windsFile).intervals);
  for (const gap of flightGaps(flight(history).points)) {
    if (!initialPath(gap, winds.intervals)[1].provisional) continue;
    console.log('Fetching winds from', iso(gap.a.t), 'to', iso(gap.b.t));
    winds.intervals[gap.key] = await sampleGap(gap);
    // Keep completed intervals even if the next one hits a service limit.
    save(windsFile, JSON.stringify(winds) + '\n');
  }
  const fix = verifyHistory(history, winds);
  save(windsFile, JSON.stringify(winds) + '\n');
  save(historyFile, JSON.stringify(history) + '\n');
  return { history, winds, fix };
}

function openSnapshot(name) {
  const files = existsSync(snapshots) ? readdirSync(snapshots).filter(n => n.endsWith('.json.gz')).sort() : [];
  name ??= files.at(-1);
  if (!name) return null;
  assert(files.includes(name), 'No matching forecast snapshot');
  const file = join(snapshots, name);
  return { file, saved: JSON.parse(gunzipSync(readFileSync(file))) };
}

async function predict(saved, result, verify = false) {
  const now = Math.floor(saved.captured / 1000);
  const fix = flight(saved.history).points.at(-1);
  const network = globalThis.fetch, clock = Date.now;
  // Each URL includes its model, coordinates, fields, units and time range.
  // Relative past_hours requests must be reproduced at the capture time.
  if (verify) Date.now = () => saved.captured;
  globalThis.fetch = async (url, options) => {
    if (Object.hasOwn(saved.profiles, url)) return Response.json(saved.profiles[url]);
    assert(!verify, 'Missing archived profile for ' + url);
    const response = await network(url, options);
    if (response.ok) saved.profiles[url] = await response.clone().json();
    return response;
  };
  try {
    result.projection ??= await project(fix, now, signal);
    if (verify && !saved.result.outlook) return;
    result.outlook ??= await forecastPath(result.projection.at(-1), signal);
    console.log('48-hour forecast through', iso(result.outlook.at(-1).t));
    if (verify && !saved.result.band) return;
    result.band = await uncertainty(replayPoints(result.projection, result.outlook), signal);
    console.log('Uncertainty from', result.band.members, 'ensemble members');
  } finally {
    globalThis.fetch = network;
    Date.now = clock;
  }
}

async function capture(file, saved) {
  if (saved.retryAt > Date.now())
    throw Error('Rate limited until ' + new Date(saved.retryAt).toISOString());
  try {
    await predict(saved, saved.result);
    saved.completed = Date.now();
    delete saved.error;
    delete saved.retryAt;
  } catch (error) {
    saved.error = error.message;
    saved.retryAt = error.retryAt;
    throw error;
  } finally {
    save(file, gzipSync(JSON.stringify(saved)));
    console.log('Saved', file, 'with', Object.keys(saved.profiles).length, 'weather responses');
  }
}

async function backup(historyOnly) {
  mkdirSync(snapshots, { recursive: true });
  const { history, winds, fix } = await saveHistory(Math.floor(Date.now() / 1000));
  const captured = Date.now(), now = Math.floor(captured / 1000);
  if (historyOnly || fix.alt < 100 || now <= fix.t || now - fix.t > maxAge) return;
  const name = new Date(captured).toISOString().replaceAll(':', '-') + '.json.gz';
  await capture(join(snapshots, name), { captured, history, winds, profiles: {}, result: {} });
}

async function resume(name) {
  const snapshot = openSnapshot(name);
  assert(snapshot, 'No forecast snapshot to resume');
  const { file, saved } = snapshot;
  assert(saved.result.outlook, 'No complete forecast to extend. Start a new backup.');
  if (saved.result.band) return console.log('Already complete', file);
  // Keep the original forecast and its timestamp fixed. Only retrieve the
  // missing ensemble and gradient inputs, which use absolute UTC hours.
  await capture(file, saved);
}

async function verify(name) {
  globalThis.fetch = async () => { throw Error('Unexpected network request'); };
  const snapshot = openSnapshot(name);
  if (!name) verifyHistory(read(historyFile), read(windsFile));
  if (!snapshot) return;
  const { file, saved } = snapshot;
  if (name) verifyHistory(saved.history, saved.winds);
  const result = {};
  if (saved.result.projection) await predict(saved, result, true);
  // Older snapshots predate the rendering axes. All of their original
  // values, including both boundaries and the end cap, must still match.
  if (result.band && !saved.result.band.ellipses) delete result.band.ellipses;
  assert.deepEqual(result, saved.result);
  console.log('Offline reproduction matched', file);
  assert(!saved.error && result.band, 'Incomplete snapshot — ' + (saved.error ?? 'missing uncertainty'));
}

// Build a separate offline site, leaving the public site and its data alone.
// A dated snapshot must always be paired with the frames it was based on.
async function exportReplay(directory, name) {
  const saved = openSnapshot(name)?.saved;
  const history = name ? saved.history : read(historyFile);
  const winds = name ? saved.winds : read(windsFile);
  if (saved?.result.outlook && JSON.stringify(history.frames) === JSON.stringify(saved.history.frames)) {
    // Recover the missing ellipse axes entirely from saved profiles. Leave
    // the user's original compressed backup unchanged.
    const result = saved.result;
    if (result.band && !result.band.ellipses) await predict(saved, result, true);
    winds.snapshot = result;
  }
  verifyHistory(history, winds);
  mkdirSync(directory);
  cpSync(join(viewer, 'public'), directory, { recursive: true });
  save(join(directory, 'history.json'), JSON.stringify(history));
  save(join(directory, 'winds.json'), JSON.stringify(winds));
  console.log('Exported offline replay to', directory);
}

try {
  const args = process.argv.slice(2);
  if (!args.length) await backup(false);
  else if (args.length === 1 && args[0] === '--history-only') await backup(true);
  else if (args.length <= 2 && args[0] === '--verify') await verify(args[1]);
  else if (args.length <= 2 && args[0] === '--resume') await resume(args[1]);
  else if (args.length >= 2 && args.length <= 3 && args[0] === '--export') await exportReplay(args[1], args[2]);
  else throw Error('Usage: backup-weather.mjs [--history-only | --verify [name] | --resume [name] | --export DIR [name]]');
} catch (error) {
  console.error(error.message.slice(0, 600), error.cause?.message ?? '');
  if (error.retryAt) console.error('Retry after', new Date(error.retryAt).toISOString());
  process.exitCode = 1;
}
