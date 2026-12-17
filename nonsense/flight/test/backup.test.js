import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';

// Each CLI invocation starts with an empty in-memory cache. Only the files
// written by a previous invocation can provide data for verification.
async function fakeService(url) {
  const { hostname, searchParams: q } = new URL(url);
  if (hostname === 'db1.wspr.live') return Response.json({ data: [], rows: 0 });
  const ensemble = hostname === 'ensemble-api.open-meteo.com';
  if (ensemble && process.env.BACKUP_TEST === 'limit')
    return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
  if (process.env.BACKUP_TEST === 'resume' && !ensemble && !q.has('start_hour'))
    throw Error('Resume tried to download the original projection again');
  const hour = key => Date.parse(q.get(key) + 'Z') / 1000;
  const base = Math.floor(Date.now() / 3600000) * 3600;
  const start = q.has('start_hour') ? hour('start_hour') : base - 3600 * Number(q.get('past_hours'));
  const end = q.has('end_hour') ? hour('end_hour') : base + 7200;
  const time = [];
  for (let t = start; t <= end; t += 3600) time.push(t);
  const hourly = { time };
  for (let id = 0; id < (ensemble ? 20 : 1); id++) {
    const member = id ? '_member' + String(id).padStart(2, '0') : '';
    for (const [level, height] of [[200, 11800], [150, 13500]]) {
      const key = level + 'hPa' + member;
      hourly['geopotential_height_' + key] = time.map(() => height);
      hourly['wind_speed_' + key] = time.map(() => 18 + id);
      hourly['wind_direction_' + key] = time.map(() => 270 + id % 4);
    }
  }
  return Response.json(q.get('latitude').split(',').map(() => ({ hourly })));
}

test('weather backup resumes after throttling and reproduces a standalone snapshot offline', t => {
  const root = mkdtempSync(join(tmpdir(), 'bloonin-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'nonsense/flight'), folder = join(root, 'weather_data_backup/v1_flight');
  mkdirSync(cwd, { recursive: true });
  for (const file of ['tools/backup-weather.mjs', 'public/src', 'public/history.json', 'public/winds.json'])
    cpSync(file, join(cwd, file), { recursive: true });
  function run(mode, ...args) {
    const code = `
      Date.now = () => Date.parse("2026-12-14T14:58:01Z") + (process.env.BACKUP_TEST === 'resume' ? 180000 : 0);
      globalThis.fetch = ${fakeService};
      await import('./tools/backup-weather.mjs');
    `;
    const result = spawnSync(process.execPath,
      ['--experimental-default-type=module', '--input-type=module', '-e', code, 'backup', ...args],
      { cwd, encoding: 'utf8', env: { ...process.env, BACKUP_TEST: mode } });
    assert.equal(result.status, mode === 'limit' ? 1 : 0, result.stderr);
    return result;
  }
  assert.match(run('limit').stderr, /429/);
  const [name] = readdirSync(join(folder, 'snapshots'));
  const snapshot = () => JSON.parse(gunzipSync(readFileSync(join(folder, 'snapshots', name))));
  const partial = snapshot();
  assert.ok(partial.result.outlook && !partial.result.band);
  assert.match(run('limit', '--resume').stderr, /Rate limited until/);
  run('resume', '--resume');
  const complete = snapshot();
  assert.deepEqual(complete.result.outlook, partial.result.outlook);
  assert.equal(complete.result.band.members, 20);
  assert.equal(complete.history.endpoint, null);
  assert.match(run('offline', '--verify').stdout, /Offline reproduction matched/);
  rmSync(join(folder, 'history.json'));
  rmSync(join(folder, 'winds.json'));
  run('offline', '--verify', name);
  run('offline', '--export', 'replay', name);
  const exported = JSON.parse(readFileSync(join(cwd, 'replay/winds.json')));
  assert.deepEqual(exported.snapshot, complete.result);

  // Snapshots saved before the renderer kept full ellipses can recover
  // them using archived wind profiles without changing the original file.
  const legacy = snapshot();
  delete legacy.result.band.ellipses;
  writeFileSync(join(folder, 'snapshots', name), gzipSync(JSON.stringify(legacy)));
  run('offline', '--verify', name);
  run('offline', '--export', 'legacy', name);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'legacy/winds.json'))).snapshot, complete.result);
  assert.deepEqual(snapshot(), legacy);
});
