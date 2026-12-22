// Timestamps here and throughout the playback controller are UTC seconds.
export const R = 6371008.8,
  DEG = Math.PI / 180;
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const wrap = (x) => ((((x + 180) % 360) + 360) % 360) - 180;
export const epoch = (str) => Date.parse(str.replace(' ', 'T') + 'Z') / 1000;
const DAY = 86400;
export const GAP_SECONDS = 3600;

// 08:10 EST. This is a known launch location, independent of radio reception.
const launch = Object.freeze({
  t: epoch('2026-12-13 13:10:00'), variant: 'Y', lat: 40.694462, lon: -73.963566,
  alt: 30, temp: null, launch: true,
});

export function withLaunch(fixes) {
  const i = fixes.findIndex(p => p.variant === launch.variant && p.t >= launch.t);
  if (i < 0 || fixes[i].t === launch.t || fixes[i].t - launch.t >= DAY) return fixes;
  return [...fixes.slice(0, i), launch, ...fixes.slice(i)];
}

function payload(loc) {
  if (!/^[A-R]{2}\d\d$/.test(loc)) return NaN;
  return (
    (179 - (loc.charCodeAt(0) - 65) * 10 - Number(loc[2])) * 180 +
    (loc.charCodeAt(1) - 65) * 10 +
    Number(loc[3])
  );
}

// Mirror wspr_decode.decode_reports. Never pair by arrival order, infer missing
// values from a previous snapshot or use the message's reported TX centroid.
export function decodeReports({ families, slot }, frames, onContact) {
  let lastHeard = null;
  const bySign = new Map(),
    groups = new Map();
  for (const [variant, defs] of Object.entries(families)) {
    defs.forEach(([, sign, max], index) => bySign.set(sign, { variant, index, max }));
  }
  for (const [time, sign, loc, n] of frames) {
    const def = bySign.get(sign),
      x = payload(loc);
    if (!def || time % slot || !Number.isFinite(x) || x > def.max) continue;
    // A valid transmission establishes contact even before a full fix arrives.
    if (n > 0) {
      if (time > lastHeard) lastHeard = time;
      onContact?.(def.variant, time);
    }
    const start = time - def.index * slot,
      id = def.variant + start;
    if (!groups.has(id))
      groups.set(id, {
        t: start,
        variant: def.variant,
        slots: [new Map(), new Map(), new Map(), new Map()],
      });
    groups.get(id).slots[def.index].set(x, Number(n));
  }
  const fixes = [];
  for (const { t, variant, slots } of groups.values()) {
    if (slots.some((s) => s.size !== 1)) continue;
    const [a, b, alt, c] = slots.map((s) => s.keys().next().value);
    const extra = Math.floor(c / 128);
    const lat = -90 + (a % 180) + (b % 180) / 180 + ((extra % 15) + 0.5) / 2700;
    const lon =
      -180 +
      (179 - Math.floor(a / 180)) * 2 +
      Math.floor(b / 180) / 90 +
      (Math.floor(extra / 15) + 0.5) / 1350;
    fixes.push({
      t,
      variant,
      lat: +lat.toFixed(6),
      lon: +lon.toFixed(6),
      alt,
      temp: (c % 128) - 80,
      reports: slots.reduce((sum, s) => sum + s.values().next().value, 0),
    });
  }
  return { fixes: fixes.sort((a, b) => a.t - b.t), lastHeard };
}

export function decode(config, frames) {
  return decodeReports(config, frames).fixes;
}

export function distance(a, b) {
  const h =
    Math.sin(((a.lat - b.lat) * DEG) / 2) ** 2 +
    Math.cos(a.lat * DEG) * Math.cos(b.lat * DEG) * Math.sin(((b.lon - a.lon) * DEG) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function tracks(fixes) {
  const current = {},
    list = [];
  for (const point of fixes) {
    let track = current[point.variant],
      prev = track?.points.at(-1);
    // A multi-day gap on the ground separates lab sessions from a launch.
    if (!prev || (point.t - prev.t > 7 * DAY && prev.alt < 1000)) {
      track = { id: point.variant + point.t, variant: point.variant, points: [], length: 0 };
      current[point.variant] = track;
      list.push(track);
      prev = null;
    }
    const dt = prev ? point.t - prev.t : 0,
      leg = prev ? distance(prev, point) : 0;
    track.length += leg;
    track.points.push({
      ...point,
      km: track.length / 1000,
      speed: dt > 0 && dt <= GAP_SECONDS ? (leg * 3.6) / dt : null,
    });
  }
  return list.sort((a, b) => b.points.at(-1).t - a.points.at(-1).t);
}

// The wind path starts with the last fix. Keep that boundary exactly once
// in the replay sequence and leave the receiver's points untouched.
export function replayPoints(points, projection, gaps = [], outlook = null) {
  if (outlook?.length > 1 && projection?.length > 1 && projection.at(-1).t === outlook[0].t)
    projection = projection.concat(outlook.slice(1));
  const forward = projection?.length > 1 && projection[0].t === points.at(-1).t;
  if (!gaps.length) return forward ? points.concat(projection.slice(1)) : points;
  const byStart = new Map(gaps.map(path => [path[0].t, path]));
  const replay = [points[0]];
  let extra = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], path = byStart.get(a.t);
    if (path && path.at(-1).t === b.t) {
      let km = replay.at(-1).km;
      for (let j = 1; j < path.length; j++) {
        const step = distance(path[j - 1], path[j]);
        km += step / 1000;
        if (j < path.length - 1) {
          const speed = step * 3.6 / (path[j].t - path[j - 1].t);
          replay.push({ ...path[j], km, speed });
        }
      }
      extra = km - b.km;
    }
    replay.push({ ...b, km: b.km + extra });
  }
  if (forward) for (const p of projection.slice(1)) replay.push({ ...p, km: p.km + extra });
  return replay;
}

export function sample(points, t) {
  let i = points.findIndex((p) => p.t > t);
  if (i < 0) return points.at(-1);
  if (i === 0 || points[i - 1].t === t) return points[Math.max(i - 1, 0)];
  const a = points[i - 1],
    b = points[i],
    f = (t - a.t) / (b.t - a.t);
  if (b.t - a.t > GAP_SECONDS) return { ...a, gap: true };
  const lerp = (k) => a[k] + f * (b[k] - a[k]);
  const reconstructed = a.reconstructed || b.reconstructed;
  const projected = reconstructed || b.projected;
  return {
    ...(projected ? { projected: true, forecasted: b.forecasted, reconstructed, provisional: a.provisional || b.provisional }
      : a.launch ? { variant: a.variant } : a),
    t,
    lat: lerp('lat'),
    lon: wrap(a.lon + wrap(b.lon - a.lon) * f),
    alt: lerp('alt'),
    temp: projected || a.launch ? null : lerp('temp'),
    km: lerp('km'),
    speed: reconstructed ? 3600 * (b.km - a.km) / (b.t - a.t)
      : a.projected && b.projected ? lerp('speed') : b.speed,
    interpolated: true,
  };
}

// Each query covers a bounded interval; grouping by locator preserves ambiguous
// frames while avoiding a copy of every receiver's full report in the browser.
export async function query(config, start, end) {
  const signs = Object.values(config.families)
    .flat()
    .map((f) => "'" + f[1] + "'")
    .join(',');
  const sql =
    'SELECT toUInt32(time) AS t, tx_sign, tx_loc, count() AS n FROM wspr.rx ' +
    'WHERE band = ' +
    config.band +
    ' AND tx_sign IN (' +
    signs +
    ') ' +
    'AND time >= toDateTime(' +
    start +
    ", 'UTC') AND time < toDateTime(" +
    end +
    ", 'UTC') " +
    'GROUP BY time, tx_sign, tx_loc ORDER BY time FORMAT JSON';
  const res = await fetch(config.endpoint + '?' + new URLSearchParams({ query: sql }), {
    signal: AbortSignal.timeout(30000),
    cache: 'no-store',
  });
  if (!res.ok) throw Error('WSPR Live ' + res.status);
  const json = await res.json();
  if (json.exception || !Array.isArray(json.data) || json.rows !== json.data.length)
    throw Error('Incomplete WSPR response');
  return json.data.map((r) => [Number(r.t), r.tx_sign, r.tx_loc, Number(r.n)]);
}

// Short fix-to-fix intervals are already online. For longer gaps, the
// remaining slots of the preceding complete sequence are not partials.
function partialTimes(points, contacts, sequenceLength) {
  let i = 0;
  return contacts.filter(t => {
    while (points[i + 1]?.t <= t) i++;
    const fix = points[i], next = points[i + 1];
    if (next && next.t - fix.t <= GAP_SECONDS) return false;
    return fix.launch || t >= fix.t + sequenceLength;
  });
}

// Split a single reconstructed gap or the current drift at actual contact
// times. Shared vertices keep the route, picking and timeline in agreement.
export function receptionSections(path, partials) {
  const a = path[0], b = path.at(-1);
  const groups = [];
  for (const t of partials) {
    if (t <= a.t) continue;
    if (t > b.t) break;
    const prev = groups.at(-1);
    if (prev && t - prev.end <= GAP_SECONDS) prev.end = t;
    else groups.push({ start: t, end: t });
  }
  if (!groups.length) return [{ points: path }];
  const runs = [];
  let cursor = a;
  function append(to, partial = false) {
    if (to.t === cursor.t && !partial) return;
    // A lone message between two silences has coincident ends and draws as a dot.
    const points = [cursor, ...path.filter(p => p.t > cursor.t && p.t < to.t), to];
    runs.push({ points, partial });
    cursor = to;
  }
  for (const { start, end } of groups) {
    // Extend purple to the neighboring full fixes, leaving markers on
    // the sides facing silence. Neither launch nor "now" is a radio fix.
    const left = !a.launch && start - a.t <= GAP_SECONDS ? a : sample(path, start);
    const right = !b.projected && b.t - end <= GAP_SECONDS ? b : sample(path, end);
    append(left);
    append(right, true);
  }
  append(b);
  return runs;
}

export function flightReports(config, frames) {
  const contacts = new Map();
  const { fixes, lastHeard } = decodeReports(config, frames, (variant, t) => {
    if (!contacts.has(variant)) contacts.set(variant, new Set());
    contacts.get(variant).add(t);
  });
  const flights = tracks(withLaunch(fixes));
  for (const [i, flight] of flights.entries()) {
    const points = flight.points;
    const until = i === 0 ? Infinity : points.at(-1).t;
    flight.contacts = [...(contacts.get(flight.variant) || [])]
      .filter(t => t >= points[0].t && t <= until).sort((a, b) => a - b);
    flight.partials = partialTimes(points, flight.contacts, config.slot * config.families[flight.variant].length);
  }
  return { flights, lastHeard };
}

export async function liveFeed(update, status, initialLookback = 2 * DAY) {
  const deliver = (config, frames) => {
    const { flights, lastHeard } = flightReports(config, frames);
    update(flights, lastHeard);
  };
  const history = async () => {
    const res = await fetch('./history.json', { cache: 'no-store' });
    if (!res.ok) throw Error('Flight history unavailable');
    return res.json();
  };
  const config = await history();
  if (!config.endpoint || new URLSearchParams(location.search).has('offline')) {
    // A local collector can still append spots while the viewer is offline.
    status(null);
    const read = (c) => deliver(c, c.frames);
    read(config);
    setInterval(() => history().then(read).catch(console.warn), 120000);
    return;
  }
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem('bloonin-v1') || 'null');
  } catch {}
  const rows = new Map();
  function merge(frames) {
    for (const r of frames) rows.set(r.slice(0, 3).join('/'), r);
  }
  const emit = () => deliver(config, rows.values());
  merge(config.frames);
  merge(saved?.frames || []);
  emit();
  let through = saved?.through || config.frames.at(-1)?.[0] || Math.floor(Date.now() / 1000) - 2 * DAY;
  let first = true;
  async function poll() {
    let delay = 120000;
    try {
      if (!first) {
        try {
          merge((await history()).frames);
          emit();
        } catch {} // local collector snapshot
      }
      const now = Math.floor(Date.now() / 1000);
      // Load every eligible forecast fix before backfilling older history.
      // Keep subsequent polls smaller while still catching late reports.
      const start = now - (first ? initialLookback : 2 * DAY);
      first = false;
      merge(await query(config, start, now));
      emit();
      status(true, now);
      while (through < start) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const end = Math.min(start, through + 31 * DAY);
        merge(await query(config, through - 3600, end));
        through = end;
        emit();
      }
      through = now;
      try {
        localStorage.setItem('bloonin-v1', JSON.stringify({ through, frames: [...rows.values()] }));
      } catch {}
    } catch (e) {
      status(false);
      delay = 60000;
      console.warn('WSPR updates paused', e);
    } finally {
      setTimeout(poll, delay);
    }
  }
  poll();
}

export async function geography() {
  const response = await fetch('./maps/regions.gz');
  const file = new Uint8Array(await response.arrayBuffer());
  const raw = new Blob([file]).stream();
  const regions = await new Response(
    file[0] === 31 ? raw.pipeThrough(new DecompressionStream('gzip')) : raw,
  ).json();
  return (lat, lon) => regionAt(regions, lat, lon);
}
export function regionAt(regions, lat, lon) {
  const x = lon * 10000,
    y = lat * 10000;
  for (const [name, left, bottom, right, top, rings] of regions) {
    if (x < left || x > right || y < bottom || y > top) continue;
    let inside = false;
    for (const ring of rings) {
      for (let i = 2; i < ring.length; i += 2) {
        const a = ring[i - 1],
          b = ring[i + 1];
        if (a > y !== b > y && x < ring[i - 2] + ((ring[i] - ring[i - 2]) * (y - a)) / (b - a))
          inside = !inside;
      }
    }
    if (inside) return name;
  }
  if (lat < -60) return 'Southern Ocean';
  if (lat > 70) return 'Arctic Ocean';
  if (lon >= 20 && lon < 112 && lat < 25) return 'Indian Ocean';
  return (lat >= 0 ? 'North ' : 'South ') + (lon > -67 && lon < 20 ? 'Atlantic' : 'Pacific') + ' Ocean';
}
