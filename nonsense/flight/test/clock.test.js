import test from 'node:test';
import assert from 'node:assert/strict';
import { FlightClock } from '../public/src/clock.js';

const launch = Date.parse('2026-12-13T13:10:00Z') / 1000;

test('clock cycles without changing the selected timestamp', t => {
  const clock = new FlightClock('America/New_York');
  clock.start = launch;
  clock.hasLaunch = true;
  const at = launch + 123 * 3600 + 65;
  t.mock.method(Date, 'now', () => (at + 1) * 1000);
  assert.equal(clock.label(at), '18 Dec 2026 · 16:11:05 UTC');
  clock.mode = clock.next;
  assert.equal(clock.label(at), '18 Dec 2026 · 11:11:05 EST');
  clock.mode = clock.next;
  assert.equal(clock.label(launch), 'From launch · T+00:00:00');
  assert.equal(clock.tick(at, true), 'T+123:01:05');
  assert.equal(clock.time(launch - 1), 'T−00:00:01');
  clock.mode = clock.next;
  assert.equal(clock.label(at), 'From now · T−00:00:01');
  assert.equal(clock.time(at + 1), 'T+00:00:00');
  assert.equal(clock.time(at + 61), 'T+00:01:00');
  Date.now.mock.mockImplementation(() => (at + 2) * 1000);
  assert.equal(clock.time(at), 'T−00:00:02');
  clock.mode = clock.next;
  assert.equal(clock.mode, 'utc');
});

test('local dates, timeline ticks and zone abbreviations follow the selected instant', () => {
  const clock = new FlightClock('America/New_York');
  clock.mode = 'local';
  const t = Date.parse('2026-01-01T02:30:00Z') / 1000;
  assert.equal(clock.label(t), '31 Dec 2025 · 21:30:00 EST');
  assert.equal(clock.tick(t, true), '31 Dec · 21:30');
  assert.equal(clock.tick(t + 9000, true), '1 Jan · 00:00');
  const fall = Date.parse('2026-11-01T05:30:00Z') / 1000;
  assert.equal(clock.time(fall), '01:30:00 EDT');
  assert.equal(clock.time(fall + 3600), '01:30:00 EST');
});

test('a recording without a launch uses its own start as zero', () => {
  const clock = new FlightClock();
  clock.mode = 'launch';
  clock.start = launch - 86400;
  assert.equal(clock.label(clock.start), 'From start · T+00:00:00');
  assert.equal(clock.tick(launch, false), 'T+24:00:00');
});
