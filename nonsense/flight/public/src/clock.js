const modes = ['utc', 'local', 'launch', 'now'];
const pad = n => String(n).padStart(2, '0');

function offset(seconds) {
  const n = Math.abs(seconds);
  // Keep counting hours across midnight and on multi-day flights.
  return (seconds < 0 ? 'T−' : 'T+') + pad(Math.floor(n / 3600)) + ':' +
    pad(Math.floor(n / 60) % 60) + ':' + pad(n % 60);
}

// All inputs are Unix seconds. Only the presentation changes with the mode.
export class FlightClock {
  mode = 'utc';
  start = 0;
  hasLaunch = false;

  constructor(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    this.zone = zone;
    this.local = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
      timeZoneName: 'short',
    });
    this.dates = ['UTC', zone].map(timeZone => [undefined, 'numeric'].map(year =>
      new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year, timeZone })));
  }

  get next() {
    return modes[(modes.indexOf(this.mode) + 1) % modes.length];
  }

  get relative() {
    return this.mode === 'launch' || this.mode === 'now';
  }

  get origin() {
    return this.mode === 'now' ? 'now' : this.hasLaunch ? 'launch' : 'start';
  }

  day(t, year = false) {
    return this.dates[Number(this.mode === 'local')][Number(year)].format(t * 1000);
  }

  time(t) {
    if (this.relative) {
      const zero = this.mode === 'now' ? Math.floor(Date.now() / 1000) : this.start;
      return offset(Math.floor(t) - zero);
    }
    if (this.mode === 'local') return this.local.format(t * 1000).replace(/ UTC$/, ' Local');
    return new Date(t * 1000).toISOString().slice(11, 19) + ' UTC';
  }

  caption(t) {
    return this.relative ? 'From ' + this.origin : this.day(t, true);
  }

  label(t) {
    return this.caption(t) + ' · ' + this.time(t);
  }

  tick(t, includeDay) {
    if (this.relative) return this.time(t);
    return (includeDay ? this.day(t) + ' · ' : '') + this.time(t).slice(0, 5);
  }
}
