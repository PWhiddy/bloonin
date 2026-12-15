import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cachedWeather, halfHour, weatherResponse } from '../public/src/weather-cache.js';
import { forecast } from '../public/src/wind.js';

const signal = new AbortController().signal;
const start = Date.UTC(2026, 11, 15, 12);

test('wind batches work in memory without IndexedDB and expire from the original load', async t => {
  let now = start, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const load = async batch => {
    batch.push(['second', 'b']);
    return ++calls;
  };
  const read = (key, matches) => cachedWeather(key, halfHour, signal, load, matches);
  assert.equal(await read('first'), 1);
  assert.equal(await read('second'), 'b');
  now += halfHour - 1;
  assert.equal(await read('first'), 1);
  now++;
  assert.equal(await read('first'), 2);
  assert.equal(await read('first', value => value === 3), 3);
  await assert.rejects(cachedWeather('first', halfHour, AbortSignal.abort(), load), { name: 'AbortError' });
  assert.equal(calls, 3);
});

test('failed and cancelled loads cannot populate the cache', async () => {
  const request = new AbortController();
  await assert.rejects(cachedWeather('cancelled', halfHour, request.signal, async batch => {
    batch.push(['extra', 1]);
    request.abort();
    return 1;
  }), { name: 'AbortError' });
  await assert.rejects(cachedWeather('failed', halfHour, signal, async () => {
    throw Error('Incomplete wind profiles');
  }), /Incomplete/);
  for (const key of ['cancelled', 'extra', 'failed'])
    assert.equal(await cachedWeather(key, halfHour, signal, async () => 2), 2);
});

test('429 honors Retry-After, allows cached winds and leaves other weather hosts available', async t => {
  let now = start, calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls > 1) return new Response();
    return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
  });
  const load = host => weatherResponse(host, 'https://' + host + '/v1/forecast', signal);
  const ensemble = () => load('ensemble.example');
  const limit = { status: 429, retryAt: now + 600000 };
  await cachedWeather('valid', halfHour, signal, async () => 'stored');
  await assert.rejects(ensemble(), limit);
  now += 599999;
  await assert.rejects(ensemble(), limit);
  assert.equal(await cachedWeather('valid', halfHour, signal, ensemble), 'stored');
  assert.equal(calls, 1);
  assert.ok((await load('other.example')).ok);
  now++;
  assert.ok((await ensemble()).ok);
  assert.equal(calls, 3);
});

test('429 accepts a UTC retry date and backs off for five minutes without a header', async t => {
  t.mock.method(Date, 'now', () => start);
  t.mock.method(globalThis, 'fetch', async url => new Response(null, {
    status: 429, headers: url.includes('date.') ? { 'Retry-After': new Date(start + 900000).toUTCString() } : {},
  }));
  for (const [host, ms] of [['date.example', 900000], ['default.example', 300000]]) {
    await assert.rejects(weatherResponse(host, 'https://' + host, signal), { status: 429, retryAt: start + ms });
  }
});

test('live profiles require usable winds at the right place, altitude and UTC time', async t => {
  const p = { lat: 42, lon: -71, alt: 12000 };
  const hour = start / 1000;
  let calls = 0;
  t.mock.method(Date, 'now', () => start);
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const time = calls === 3 ? hour - 3600 : hour;
    return Response.json({ hourly: {
      time: [time], geopotential_height_200hPa: [12000],
      wind_direction_200hPa: [270], wind_speed_200hPa: [calls === 1 ? null : calls],
    } });
  });
  await assert.rejects(forecast(p, hour, signal), /altitude/);
  assert.equal((await forecast(p, hour, signal)).east, 2);
  assert.equal((await forecast(p, hour, signal)).east, 2);
  assert.equal((await forecast(p, hour - 3600, signal)).east, 3);
  assert.equal((await forecast({ ...p, lat: 43 }, hour, signal)).east, 4);
  await assert.rejects(forecast({ ...p, lat: 43, alt: 12100 }, hour, signal), /altitude/);
  assert.equal(calls, 5);
});
