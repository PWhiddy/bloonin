import { MathUtils } from '../lib/three.module.js';
import { liveFeed, replayPoints, receptionSections, sample, geography, clamp, GAP_SECONDS } from './data.js?v=9';
import { View } from './view.js?v=19';
import { sunAngle, solarEvents, contactCutoff, forecastWindows } from './earth.js?v=12';
import { icon } from './icons.js?v=8';
import { maxAge, project, forecastPath } from './wind.js?v=7';
import { FlightClock } from './clock.js';
import { remainingWindows, splitForecast } from './playback.js';
import { flightGaps, initialPath, reconstruct } from './gaps.js?v=6';

const el = (id) => document.getElementById(id);
const txt = (id, value) => {
  if (el(id).textContent !== value) el(id).textContent = value;
};
let view,
  tracks = [],
  track,
  lookup,
  point,
  t = 0,
  playback = 'paused',
  connected = false,
  checked = null;
let first, lastFix, end, replay, peak;
let routeSeek = null, lastHeard, receptionTimer;
let projection = null, outlook = null, weatherRequest, weatherKey, nextWeather = 0, retryOutlook = 0;
let replacingEstimate = false;
let gaps = [], estimates = [], gapRequest, gapKey, retryGaps = 0;
let windows = [], partials = [];
const gapCache = new Map();
const savedWinds = fetch('./winds.json')
  .then(r => r.ok ? r.json() : null)
  .catch(() => null);
let savedTime;
const clock = new FlightClock();
// Keep timestamped service messages current without repeating the requests.
const messages = new Map();
function statusText(id, message) {
  if (typeof message === 'function') messages.set(id, message);
  else messages.delete(id);
  txt(id, typeof message === 'function' ? message() : message);
}
const numbers = [0, 1].map(n => new Intl.NumberFormat('en-US', {
  minimumFractionDigits: n, maximumFractionDigits: n,
}));
const num = (v, n = 0) => v == null ? '—' : numbers[n].format(v);
// Convert only for display. The globe and weather integrations use SI units.
const feet = meters => num(Math.round(meters / 0.3048));
const miles = km => num(km == null ? null : km / 1.609344, 1);
const coord = (x, a, b) => Math.abs(x).toFixed(4) + '° ' + (x >= 0 ? a : b);
function message(s) {
  txt('notice', s);
  el('notice').hidden = false;
}
// Live advances on UTC seconds. Replay advances on animation frames.
// Offline archives have a fixed latest point and start paused.
const following = () => playback === 'live' || playback === 'latest';
function setPlayback(mode) {
  routeSeek = null;
  playback = mode;
  if (mode === 'live') el('rate').selectedIndex = 0;
  const enabled = mode === 'live' || mode === 'replay';
  el('play').innerHTML = icon(enabled ? 'pause' : 'play');
  el('play').setAttribute('aria-label', mode === 'live' ? 'Pause live tracking' : enabled ? 'Pause replay' : 'Play flight');
  requestFrame();
}
function followLatest() {
  setPlayback(connected === null ? 'latest' : 'live');
  select(tracks[0]);
}
function select(a, cursor) {
  const sameFlight = track?.id === a.id;
  if (!sameFlight) routeSeek = null;
  track = a;
  const fix = track.points.at(-1);
  first = track.points[0].t;
  clock.start = first;
  clock.hasLaunch = !!track.points[0].launch;
  lastFix = fix.t;
  el('mission').value = a.id;
  updateMissionDates();
  updateReportTimes();
  const key = [a.id, lastFix, fix.lat, fix.lon, fix.alt, fix.km].join('/');
  if (key !== weatherKey) {
    // A report usually arrives several minutes after its timestamp. Keep the
    // current timeline until we have winds anchored to the replacement fix.
    const replace = sameFlight && (replacingEstimate || !!projection) && t > lastFix;
    clearWind();
    replacingEstimate = replace;
    weatherKey = key;
  }
  updateGaps();
  timeline(cursor);
  updateWind();
}

// Match each reconstruction to its exact pair of neighbours. A late WSPR
// report splits the gap and invalidates only the affected interval.
async function updateGaps() {
  if (!track) return;
  const enabled = el('fill-gaps').checked;
  const candidates = enabled ? flightGaps(track.points) : [];
  const key = candidates.map(g => g.key).join('|');
  if (key !== gapKey) {
    gapRequest?.abort();
    gapRequest = null;
    gapKey = key;
    retryGaps = 0;
    gaps = candidates.map(g => gapCache.get(g.key) ?? initialPath(g, archive));
  }
  const pending = () => gaps.filter(path => path[1].provisional).length;
  const status = () => {
    const count = gaps.length - pending();
    statusText('gap-status', !enabled ? 'Gap estimates off' : !gaps.length ? 'No airborne gaps over one hour'
      : !count ? 'Past winds unavailable. Interpolating between fixes.'
      : count < gaps.length ? count + ' of ' + gaps.length + ' gaps use past winds. Others are interpolated.'
      : count + (count === 1 ? ' gap' : ' gaps') + ' estimated from past winds');
  };
  if (gapRequest) return;
  if (!pending() || connected === null || document.hidden || Date.now() < retryGaps) {
    status();
    return;
  }
  const request = gapRequest = new AbortController();
  try {
    for (const [i, { a, b, key }] of candidates.entries()) {
      if (!gaps[i][1].provisional) continue;
      statusText('gap-status', () => 'Loading winds for ' + clock.label(a.t) + '…');
      try {
        const path = await reconstruct(a, b, request.signal);
        if (request.signal.aborted) return;
        if (gapCache.size >= 64) gapCache.delete(gapCache.keys().next().value);
        gapCache.set(key, path);
        gaps = gaps.slice();
        gaps[i] = path;
        timeline(following() ? null : t);
      } catch (error) {
        if (request.signal.aborted) return;
        retryGaps = Date.now() + 300000;
        console.warn('Gap winds unavailable', error);
      }
    }
  } finally {
    if (gapRequest === request) {
      gapRequest = null;
      status();
    }
  }
}
el('fill-gaps').onchange = () => {
  updateGaps();
  timeline(following() ? null : t);
};

// The altitude paths and ticks share the chart's 48-unit SVG scale.
const profileY = p => 47 - 43 * p.alt / peak;
function positionTick(tick, p) {
  tick.style.left = 100 * (p.t - first) / Math.max(1, end - first) + '%';
  tick.style.setProperty('--profile-y', 100 * profileY(p) / 48 + '%');
}

function timeline(cursor, clockTick = false) {
  if (replacingEstimate) return;
  const now = savedTime ?? Math.floor(Date.now() / 1000);
  const { drift, future } = splitForecast(projection, outlook, now);
  replay = replayPoints(track.points, drift, gaps, future);
  const past = drift ? [...gaps, drift] : gaps;
  const present = drift?.at(-1).t ?? lastFix;
  if (!clockTick) windows = [];
  if (!clockTick && future) {
    const contacts = track.contacts;
    const through = Math.min(outlook[0].t, Math.max(checked || 0, contacts.at(-1) || 0));
    // Hiding the amber gap paths shouldn't change the observed angles.
    // Reuse available positions without requesting any disabled weather.
    const history = el('fill-gaps').checked ? replay : replayPoints(track.points, projection,
      flightGaps(track.points).map(g => gapCache.get(g.key) ?? initialPath(g, archive)));
    const { angle, count } = contactCutoff(history, contacts, through);
    windows = forecastWindows(future, angle);
    txt('cutoff', angle == null ? 'Waiting for a radio contact boundary to estimate the Sun angle.' :
      'Forecast online above ' + angle.toFixed(1) + '° solar elevation, averaged from ' + count +
      (count === 1 ? ' observed start or stop.' : ' observed starts and stops.') +
      ' Circles mark predicted changes. Reception can vary.');
  }
  const runs = past.flatMap(path => receptionSections(path, track.partials));
  partials = runs.filter(s => s.partial).map(s => s.points);
  estimates = runs.concat(clockTick ? remainingWindows(windows, drift.at(-1)) : windows);
  // The timeline's scale, markers and altitude graph only change on a
  // data refresh. Avoid rebuilding the SVG and replacing focused controls.
  if (clockTick) return seek(present);
  const offline = runs.filter(s => !s.partial).map(s => s.points);
  el('cutoff').hidden = !outlook;
  el('partial-key').hidden = !partials.length;
  const calibrated = windows[0]?.online != null;
  el('forecast-key').hidden = !outlook;
  el('forecast-off-key').hidden = !calibrated;
  txt('forecast-key', calibrated ? 'Forecast online' : 'Forecasted');
  end = replay.at(-1).t;
  const span = Math.max(1, end - first);
  const split = (lastFix - first) / span;
  const slider = el('slider');
  slider.min = first;
  slider.max = end;
  slider.disabled = el('play').disabled = first === end;
  if (slider.disabled && playback === 'replay') setPlayback('paused');
  const scrub = el('scrub');
  scrub.style.setProperty('--split', (projection ? split : 1) * 100 + '%');
  scrub.classList.toggle('has-projection', !!projection);
  scrub.classList.toggle('has-forecast', !!outlook);
  peak = Math.max(50, ...track.points.map(p => p.alt));
  const path = points => 'M' + points.map(p =>
    (1000 * (p.t - first) / span).toFixed(2) + ' ' + profileY(p).toFixed(2)
  ).join('L');
  const x = p => (1000 * (p.t - first) / span).toFixed(2);
  const area = run => path(run) + 'L' + x(run.at(-1)) + ' 48L' + x(run[0]) + ' 48Z';
  const reported = [];
  for (const p of track.points) {
    if (!reported.length || p.t - reported.at(-1).at(-1).t > GAP_SECONDS) reported.push([]);
    reported.at(-1).push(p);
  }
  el('topline').setAttribute('d', reported.map(path).join(''));
  el('profile').setAttribute('d', reported.map(area).join(''));
  el('estimate-line').setAttribute('d', offline.map(path).join(''));
  el('estimate-area').setAttribute('d', offline.map(area).join(''));
  el('partial-line').setAttribute('d', partials.map(path).join(''));
  el('partial-area').setAttribute('d', partials.map(area).join(''));
  el('forecast-line').setAttribute('d', windows.filter(w => w.online !== false).map(w => path(w.points)).join(''));
  el('forecast-off-line').setAttribute('d', windows.filter(w => w.online === false).map(w => path(w.points)).join(''));
  el('forecast-area').setAttribute('d', outlook ? area(outlook) : '');
  const sections = [
    ...reported.map(run => [run, 'var(--mint)']),
    ...runs.map(run => [run.points, run.partial ? 'var(--partial)' : 'var(--amber)']),
    ...windows.map(w => [w.points, w.online === false ? 'var(--forecast-off)' : 'var(--forecast)']),
  ].sort(([a], [b]) => a[0].t - b[0].t);
  const stops = sections.map(([run, color]) => {
    const start = x(run[0]) / 10 + '%', end = x(run.at(-1)) / 10 + '%';
    return '#687078 ' + start + ', ' + color + ' ' + start + ' ' + end + ', #687078 ' + end;
  });
  scrub.style.setProperty('--sections', 'linear-gradient(to right,' + stops.join(',') + ')');
  drawSunEvents(span);
  updateTimelineTimes();
  el('hover').hidden = true;
  // Live follows the join between the amber estimate and the gray forecast.
  seek(cursor ?? present);
}

let band = null, worker, job = 0;
function rateLimit(retryAt) {
  return 'Weather service rate limit reached. Retry at ' + clock.time(retryAt / 1000) + '.';
}
function showSpread(result, retryAt) {
  band = result || null;
  statusText('spread', band ? 'The outlines start at the last GPS fix. At each time step an ellipse covers at least 90% of the positions ' +
    'simulated with ' + band.members + ' ECMWF wind scenarios. The balloon may fly outside these bounds.' :
    retryAt ? () => rateLimit(retryAt) + ' Showing the path without uncertainty bounds.' :
    'Ensemble winds unavailable. Showing the estimated path without uncertainty bounds.');
  requestFrame();
}
function updateSpread(path) {
  el('spread').hidden = !path;
  if (!path) band = null;
  if (!path && !worker) return;
  const id = ++job;
  if (!path) {
    worker.postMessage({ id });
    return;
  }
  if (band && band.left.at(-1).t > path.at(-1).t) band = null;
  if (!band) statusText('spread', 'Calculating wind uncertainty since the last report…');
  try {
    if (!worker) {
      worker = new Worker(new URL('./uncertainty-worker.js?v=4', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => {
        if (data.id !== job) return;
        if (data.error && !data.retryAt) console.warn('Ensemble winds unavailable', data.error);
        showSpread(data.band, data.retryAt);
      };
      worker.onerror = () => {
        worker.terminate();
        worker = null;
        showSpread(null);
      };
    }
    worker.postMessage({ id, path });
  } catch (error) {
    console.warn('Forecast uncertainty unavailable', error);
    showSpread(null);
  }
}
function clearWind() {
  weatherRequest?.abort();
  weatherRequest = null;
  replacingEstimate = false;
  if (projection) updateSpread(null);
  projection = outlook = null;
  nextWeather = retryOutlook = 0;
}

// Following controls the cursor. Pausing or scrubbing keeps the same forecast.
async function updateWind() {
  if (!track) return;
  const fix = track.points.at(-1);
  // An exported offline replay can include the prediction as it stood then.
  const anchor = snapshot?.projection?.[0];
  if (savedTime && el('predict').checked && anchor?.t === fix.t &&
      anchor.lat === fix.lat && anchor.lon === fix.lon && anchor.alt === fix.alt) {
    if (projection === snapshot.projection) return;
    projection = snapshot.projection;
    outlook = snapshot.outlook;
    statusText('wind-status', () => 'Saved forecast · ' + clock.label(savedTime) + '.');
    el('spread').hidden = false;
    showSpread(snapshot.band);
    timeline(following() ? null : t);
    return;
  }
  const now = Math.floor(Date.now() / 1000);
  const disabled = connected === null || !el('predict').checked;
  const reason = disabled ? 'Wind estimates off' : track !== tracks[0] ? 'Estimates apply to the latest flight'
    : now - lastFix > maxAge ? `Last fix is over ${maxAge / 3600} hours old`
    : now <= lastFix || fix.alt < 100 ? 'Waiting for an airborne fix' : '';
  if (reason) {
    statusText('wind-status', reason);
    const hadForecast = !!projection || replacingEstimate;
    clearWind();
    if (hadForecast) timeline(following() ? null : t);
    return;
  }
  if (weatherRequest || now < nextWeather || document.hidden) return;
  const request = weatherRequest = new AbortController();
  statusText('wind-status', 'Loading winds along the flight path…');
  try {
    const path = await project(fix, now, request.signal);
    if (request.signal.aborted) return;
    if (!outlook && !replacingEstimate) {
      // Make the present available as soon as possible on first load.
      projection = path;
      timeline(following() ? null : t);
    }
    let future = null;
    if (now >= retryOutlook) {
      if (!outlook) statusText('wind-status', 'Loading the next 48 hours of forecast winds…');
      try {
        future = await forecastPath(path.at(-1), request.signal);
      } catch (error) {
        if (request.signal.aborted) return;
        retryOutlook = error.retryAt ? error.retryAt / 1000 : now + 300;
        if (!error.retryAt) console.warn('Future winds unavailable', error);
      }
    }
    if (request.signal.aborted) return;
    projection = path;
    outlook = future;
    statusText('wind-status', () => 'Amber estimates drift since ' + clock.time(lastFix) + '. ' +
      (outlook ? 'Gray dots forecast the next 48 hours.' :
        'Forecast unavailable. Retry at ' + clock.time(retryOutlook) + '.'));
  } catch (error) {
    if (request.signal.aborted) return;
    projection = outlook = null;
    statusText('wind-status', () => (error.retryAt ? rateLimit(error.retryAt) : 'Winds unavailable.') +
      ' Showing the last reported fix.');
    if (!error.retryAt) console.warn('Wind estimate paused', error);
  } finally {
    if (weatherRequest === request) {
      weatherRequest = null;
      replacingEstimate = false;
      nextWeather = now + (projection ? 60 : 300);
      // Start at the last complete fix. Join the amber drift and dotted
      // forecast at their shared present point without resetting the spread.
      updateSpread(projection && replayPoints(projection, outlook));
      timeline(following() ? null : t);
    }
  }
}
el('predict').onchange = updateWind;
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    updateReception();
    updateWind();
    updateGaps();
  }
});
setInterval(updateGaps, 60000);
setInterval(updateWind, 15000);

// These describe the selected route time. Last heard always uses real radio
// traffic and the wall clock, including while replaying a forecast.
function readingAt(time) {
  const p = sample(replay, time);
  if (p.projected && !p.gap && !p.forecasted && partials.some(run => run[0].t <= p.t && p.t <= run.at(-1).t))
    return { ...p, partial: true };
  return p;
}
function routeStatus(p) {
  if (p.forecasted) {
    const run = windows.findLast(w => p.t >= w.points[0].t);
    return run?.online == null ? 'Forecasted' : 'Forecasted · ' + (run.online ? 'Online' : 'Offline');
  }
  if (p.gap) return 'Offline';
  if (p.launch) return 'Launch';
  if (p.partial) return 'Partial online';
  return p.projected ? 'Offline' : 'Online';
}
function showReadings(p, prefix = '') {
  const { lat, lon, alt, speed, km, projected, reconstructed } = p;
  const place = el(prefix + 'place');
  const key = lat.toFixed(3) + ',' + lon.toFixed(3);
  if (lookup && key !== place.dataset.key) {
    txt(prefix + 'place', lookup(lat, lon));
    place.dataset.key = key;
  }
  const source = el(prefix + 'estimate');
  source.hidden = false;
  source.classList.toggle('online', !projected && !p.gap && !p.partial);
  source.classList.toggle('partial', !!p.partial);
  source.classList.toggle('forecasted', !!p.forecasted);
  txt(prefix + 'estimate', routeStatus(p) + (p.provisional ? ' · Interpolated' : ''));
  txt(prefix + 'alt-label', reconstructed ? 'Est. altitude' : projected ? 'Last altitude' : 'Altitude');
  txt(prefix + 'speed-label', projected ? 'Est. speed' : 'Ground speed');
  txt(prefix + 'distance-label', projected ? 'Est. distance' : 'Distance');
  txt(prefix + 'coords', coord(lat, 'N', 'S') + '   ' + coord(lon, 'E', 'W'));
  txt(prefix + 'height', feet(alt));
  txt(prefix + 'speed', miles(speed));
  txt(prefix + 'distance', miles(km));
  const angle = sunAngle(p);
  txt(prefix + 'sun-elevation', num(Math.abs(angle) < 0.05 ? 0 : angle, 1));
}

function seek(when) {
  t = clamp(when, first, end);
  point = readingAt(t);
  showReadings(point);
  if (!view) updatePhoto();
  const estimated = !!point.projected;
  el('slider').value = t;
  el('slider').classList.toggle('projected', estimated);
  el('slider').classList.toggle('partial', !!point.partial);
  el('slider').classList.toggle('forecasted', !!point.forecasted);
  const pct = (end === first ? 1 : (t - first) / (end - first)) * 100 + '%';
  el('slider').style.setProperty('--pct', pct);
  el('grip').style.left = pct;
  updateClock();
  updateStatus();
  // Dragging the thumb can seek while playback and the globe are idle.
  requestFrame();
}

function updateClock() {
  const time = clock.time(point.t);
  const stamp = clock.caption(point.t);
  txt('clock', time);
  el('clock').classList.toggle('long', time.length > 14);
  txt('stamp', stamp);
  el('slider').setAttribute('aria-valuetext', stamp + ' · ' + time + ', ' + feet(point.alt) + ' ft, ' + routeStatus(point));
}

// Hover is independent of playback. Updating the tooltip on a stationary
// globe doesn't require redrawing the scene or the route canvas.
let pointer = null, tappedPhoto = null;
const photoAlt = {
  probe: 'Solar-powered probe on a digital scale',
  balloon: 'Clear balloon with a hand-drawn tree',
  contraption: 'The balloon, probe and trailing wire in flight against a blue sky',
  launch: el('path-launch').alt,
};
function updatePhoto() {
  const photo = el('reference');
  const part = tappedPhoto || (pointer && view?.photoAt(pointer.x, pointer.y));
  const launch = point?.launch && t === first && el('path-hover').hidden;
  const kind = part || (launch && 'launch');
  if (!kind) {
    if (!photo.hidden) photo.hidden = true;
    return;
  }
  if (photo.dataset.photo !== kind) {
    photo.dataset.photo = kind;
    photo.alt = photoAlt[kind];
    photo.src = './photos/' + kind + '.webp';
  }
  // Leave the cursor and the selected point clear at very close zoom levels.
  const x = part ? pointer?.x : view?.launchPixel?.x;
  photo.classList.toggle('left', view?.w > 720 && x > view.w * 0.7);
  if (photo.hidden) photo.hidden = false;
}
function clearPathHover() {
  pointer = tappedPhoto = null;
  el('path-hover').hidden = el('path-dot').hidden = el('path-tick').hidden = true;
  el('space').classList.remove('inspecting');
  updatePhoto();
}
function updatePathHover() {
  if (!pointer || !view || !replay) return;
  showPathHit(view.pathAt(pointer.x, pointer.y));
}
function showPathHit(hit) {
  const tip = el('path-hover'), dot = el('path-dot'), tick = el('path-tick');
  if (!hit && tip.hidden) return;
  tip.hidden = dot.hidden = tick.hidden = !hit;
  el('space').classList.toggle('inspecting', !!hit);
  if (!hit) return;
  const p = readingAt(hit.t);
  showReadings(p, 'path-');
  el('path-launch').hidden = !p.launch;
  const time = Math.round(p.t);
  el('path-time').dataset.time = time;
  txt('path-time', clock.label(time));
  tip.classList.toggle('projected', !!p.projected);
  tip.classList.toggle('partial', !!p.partial);
  tip.classList.toggle('forecasted', !!p.forecasted);
  dot.style.left = hit.x + 'px';
  dot.style.top = hit.y + 'px';
  positionTick(tick, p);
  const width = tip.offsetWidth, height = tip.offsetHeight;
  let left = hit.x + 16, top = hit.y - height / 2;
  // The launch card is taller. Place it west of the eastbound track
  // when there's space beside or below the live readings.
  if (p.launch && hit.x > width + 24) {
    const bounds = el('place').parentElement.getBoundingClientRect();
    const beside = hit.x - width - 16 > bounds.right + 12;
    if (beside || bounds.bottom + height + 116 < view.h) {
      left = hit.x - width - 16;
      if (!beside) top = Math.max(top, bounds.bottom + 12);
    }
  }
  if (left + width + 8 > view.w) left = hit.x - width - 16;
  if (left < 8 && hit.x + width + 24 > view.w) {
    left = hit.x - width / 2;
    top = hit.y >= height + 28 ? hit.y - height - 20 : hit.y + 20;
  }
  tip.style.left = clamp(left, 8, view.w - width - 8) + 'px';
  tip.style.top = clamp(top, 8, view.h - height - 8) + 'px';
}
el('space').addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  if (e.buttons) return clearPathHover();
  pointer = { x: e.offsetX, y: e.offsetY };
  updatePathHover();
  updatePhoto();
});
// Touch has no hover. Leave the photo or held route details visible until
// the next interaction, even after the browser releases pointer capture.
document.addEventListener('pointerdown', e => {
  if (e.pointerType === 'touch' || e.target === el('space')) clearPathHover();
}, { capture: true, passive: true });
el('space').addEventListener('pointerleave', e => {
  if (e.pointerType !== 'touch') clearPathHover();
});
el('space').addEventListener('pointercancel', clearPathHover);
window.addEventListener('resize', clearPathHover);
window.addEventListener('blur', clearPathHover);

// Contact follows the radio's wall-clock timestamps, independent of playback
// and whether the weather or WSPR services currently respond.
function updateReception() {
  if (lastHeard === undefined) return;
  clearTimeout(receptionTimer);
  const age = lastHeard == null ? Infinity : (savedTime ?? Date.now() / 1000) - lastHeard;
  const online = age >= 0 && age < 30 * 60;
  el('feed').classList.toggle('recent', age >= 0 && age < 60);
  txt('reception', online ? 'online' : 'offline');
  el('reception').classList.toggle('online', online);
  if (lastHeard == null || age < 0) {
    txt('feed', 'No messages');
    txt('heard-at', '');
    el('connection').removeAttribute('title');
    return;
  }
  const days = Math.floor(age / 86400), hours = Math.floor(age / 3600) % 24, minutes = Math.floor(age / 60) % 60;
  const ageText = days ? days + 'd' + (hours ? ' ' + hours + 'h' : '')
    : hours ? hours + 'h' + (minutes ? ' ' + minutes + 'm' : '')
    : minutes ? minutes + 'm' : 'less than a minute';
  txt('feed', 'Last heard ' + ageText + ' ago');
  updateReportTimes();
  // Wake at the next whole minute since contact, including the 30-minute cutoff.
  if (!savedTime) receptionTimer = setTimeout(updateReception, Math.ceil((60 - age % 60) * 1000));
  updateStatus();
}
function updateStatus() {
  if (!point) return;
  const age = Date.now() / 1000 - tracks[0].points.at(-1).t;
  txt('age', point.forecasted ? 'Forecasted' : routeStatus(point));
  el('age').classList.toggle('partial', !!point.partial);
  const follow = following();
  el('live').setAttribute('aria-pressed', follow);
  const showFix = follow && point.projected;
  el('live').title = showFix ? 'Return to the last reported fix' : 'Follow the latest position';
  const action = showFix ? 'Show fix' : connected === null
    ? (follow ? 'Last fix' : 'Latest')
    : (follow ? (age >= 30 * 60 ? 'Last fix' : 'Live') : 'Go live');
  txt('live-label', action);
}
function updateReportTimes() {
  if (!track) return;
  if (lastHeard != null && lastHeard <= (savedTime ?? Date.now() / 1000)) {
    el('connection').title = clock.label(lastHeard) + ' · ' +
      (connected === null ? 'Local data' : connected ? 'WSPR Live' : 'Using saved reports');
    txt('heard-at', 'Last heard · ' + el('connection').title);
  }
  txt('source', 'WSPR · 14 MHz · ZL3X' + track.variant + 'Z. Last complete fix · ' +
    clock.label(lastFix) + ' from ' + track.points.at(-1).reports + ' reports. ' +
    (connected ? 'Feed checked at ' + clock.time(checked) + '.' : 'Using saved fixes.'));
}
let signature;
function receive(list, heard) {
  lastHeard = heard;
  updateReception();
  // Repeated polls should not move the camera or the playback cursor.
  const next = JSON.stringify(list);
  if (signature === next) return;
  signature = next;
  if (!list.length) {
    message('Waiting for a complete WSPR fix');
    return;
  }
  tracks = list;

  el('mission').replaceChildren(...list.map(a => new Option('', a.id)));
  const selected = list.find(x => x.id === track?.id);
  if (!selected || (following() && selected !== list[0])) followLatest();
  else select(selected, following() ? null : t);
}
function toggle() {
  if (!replay || first === end) return;
  if (playback === 'live' || playback === 'replay') setPlayback('paused');
  else {
    if (t >= end) seek(first);
    setPlayback('replay');
  }
  updateStatus();
}
el('play').onclick = toggle;
el('rate').onchange = () => {
  if (playback !== 'live') return;
  setPlayback('replay');
  updateStatus();
};
el('mission').onchange = (e) => {
  if (e.target.value === tracks[0].id) return followLatest();
  setPlayback('paused');
  select(tracks.find((x) => x.id === e.target.value));
};
function scrubTo(time) {
  setPlayback('paused');
  seek(time);
}
function seekAlongRoute(time) {
  setPlayback('paused');
  const to = clamp(Math.round(time), first, end);
  if (to === t) return seek(to);
  const fraction = Math.abs(to - t) / Math.max(1, end - first);
  routeSeek = { from: t, to, elapsed: 0, duration: 0.42 + 0.78 * Math.sqrt(fraction) };
}
el('slider').oninput = e => scrubTo(Number(e.target.value));
function updateMissionDates() {
  const menu = el('mission');
  tracks.forEach((flight, i) => {
    menu.options[i].text = 'V1 ' + flight.variant + '  ·  ' + clock.day(flight.points[0].t, true);
  });
  menu.parentElement.dataset.short = 'V1 ' + track.variant + ' · ' + clock.day(first);
  const names = { utc: 'UTC', local: 'local time (' + clock.zone + ')',
    launch: clock.hasLaunch ? 'time from launch' : 'time from start', now: 'time from now' };
  el('time-mode').title = names[clock.mode] + ' · Switch to ' + names[clock.next];
}
function updateTimelineTimes() {
  const includeDay = clock.day(first, true) !== clock.day(end, true);
  txt('start', clock.tick(first, includeDay));
  const prefix = clock.relative ? '' : outlook ? '+48h · ' : projection ? 'Est. ' : '';
  txt('finish', prefix + clock.tick(end, includeDay));
  el('fix-mark').title = 'Last report · ' + clock.label(lastFix);
  for (const marker of el('sun-events').children) {
    const event = marker.className === 'sunrise' ? 'Sunrise' : 'Sunset';
    marker.setAttribute('aria-label', event + ' · ' + clock.label(Number(marker.dataset.time)));
  }
}

// A paused position still moves relative to now. Only touch the text, leaving
// the WebGL renderer, playback cursor and weather requests asleep.
let clockTimer;
function refreshTimes(tick = false) {
  clearTimeout(clockTimer);
  if (!point || document.hidden) return;
  // Live advances the cursor on the next animation frame. Let seek() update
  // its clock too, so the previous second never flashes as T−00:00:01.
  if (!tick || playback !== 'live' || !outlook || t >= end) updateClock();
  updateTimelineTimes();
  updateReportTimes();
  if (!el('path-hover').hidden) txt('path-time', clock.label(Number(el('path-time').dataset.time)));
  if (!el('hover').hidden) txt('hover', hintLabel());
  for (const [id, render] of messages) txt(id, render());
  if (clock.mode === 'now') clockTimer = setTimeout(() => refreshTimes(true), 1000 - Date.now() % 1000);
}
el('time-mode').onclick = () => {
  if (!point) return;
  clock.mode = clock.next;
  updateMissionDates();
  refreshTimes();
};
document.addEventListener('visibilitychange', () => refreshTimes(true));

let hintLabel;
function showTimeHint(f, label, p) {
  const width = el('slider').parentElement.clientWidth;
  const hint = el('hover');
  hintLabel = label;
  txt('hover', label());
  hint.classList.toggle('projected', !!p?.projected);
  hint.classList.toggle('partial', !!p?.partial);
  hint.classList.toggle('forecasted', !!p?.forecasted);
  hint.hidden = false;
  const margin = Math.min(width, hint.offsetWidth) / 2;
  hint.style.left = clamp(f * width, margin, width - margin) + 'px';
}
function drawSunEvents(span) {
  const markers = solarEvents(replay).map(({ t: time, type }) => {
    const marker = document.createElement('button');
    const f = (time - first) / span;
    marker.className = type;
    marker.dataset.time = time;
    positionTick(marker, sample(replay, time));
    marker.onpointerenter = marker.onfocus = () => showTimeHint(f, () => marker.getAttribute('aria-label'));
    marker.onpointerleave = marker.onblur = () => (el('hover').hidden = true);
    marker.onclick = () => scrubTo(time);
    return marker;
  });
  el('sun-events').replaceChildren(...markers);
}
function showSliderHint(f) {
  const s = first + f * (end - first);
  const hovered = readingAt(s);
  showTimeHint(f, () => clock.tick(s, clock.day(first, true) !== clock.day(end, true)) +
    ' · ' + feet(hovered.alt) + ' ft · ' + routeStatus(hovered), hovered);
}
el('slider').onpointermove = (e) => {
  if (!track) return;
  const rect = el('slider').parentElement.getBoundingClientRect();
  showSliderHint(clamp((e.clientX - rect.left) / rect.width, 0, 1));
};
// A native touch on the edge of the thumb can jump several hours. Drag
// from the original grab point instead. Track taps and keys stay native.
const grip = el('grip');
let drag;
grip.onpointerdown = e => {
  if (!e.isPrimary || e.button !== 0 || !point || first === end) return;
  e.preventDefault();
  el('slider').focus({ preventScroll: true });
  grip.setPointerCapture(e.pointerId);
  drag = { id: e.pointerId, x: e.clientX, time: t, width: grip.parentElement.getBoundingClientRect().width };
  scrubTo(t);
};
grip.onpointermove = e => {
  if (!e.isPrimary || !point || first === end) return;
  if (drag?.id === e.pointerId) {
    seek(Math.round(drag.time + (e.clientX - drag.x) / drag.width * (end - first)));
  }
  showSliderHint((t - first) / (end - first));
};
grip.onlostpointercapture = () => {
  drag = null;
  el('hover').hidden = true;
};
grip.onpointerleave = el('slider').onpointerleave = () => (el('hover').hidden = true);
el('fix-mark').onclick = () => scrubTo(lastFix);
el('live').onclick = () => {
  if (!tracks.length) return;
  if (following() && point?.projected) scrubTo(lastFix);
  else followLatest();
};
function settings(open) {
  el('preferences').hidden = !open;
  if (open && view) txt('tile-status', view.earth.terrain.status);
  el('options').setAttribute('aria-expanded', open);
}
el('options').onclick = () => settings(el('preferences').hidden);
el('close').onclick = () => settings(false);
el('space').addEventListener('pointerdown', () => settings(false));
document.addEventListener('keydown', (e) => {
  if (el('stage').hasAttribute('inert')) return;
  if (e.key === 'Escape') settings(false);
  if (e.code === 'Space' && ['BODY', 'CANVAS'].includes(e.target.tagName) && track) {
    e.preventDefault();
    toggle();
  }
});
el('fullscreen').hidden = !document.fullscreenEnabled;
el('fullscreen').onclick = () =>
  document.fullscreenElement ? document.exitFullscreen() : el('stage').requestFullscreen();
el('north').onclick = () => view.orbit(-view.goal.yaw, 0);
el('plus').onclick = () => view.zoom(0.54);
el('minus').onclick = () => view.zoom(1.85);
el('reset').onclick = () => view.select('probe');
const presets = document.querySelectorAll('[data-mode]');
for (const b of presets) b.onclick = () => view.select(b.dataset.mode);
for (const id of ['light', 'motion', 'clouds', 'detail']) {
  el(id).onchange = (e) => {
    view[id] = id === 'light' ? e.target.value : e.target.checked;
    el('idle-rate').disabled = !view.motion;
    requestFrame();
  };
}
el('idle-rate').onchange = requestFrame;

// Coalesce input and async completions. A fixed camera with no moving rig
// needs no animation loop. Lighting and tile deadlines can wake it directly.
let scheduled = null, timer, rendering = false, previous, previousYaw, windDue, idleDeadline;
function requestFrame() {
  // Input and new data always take precedence over the idle timer.
  idleDeadline = undefined;
  if (document.hidden || rendering || scheduled !== null || el('stage').hasAttribute('inert')) return;
  clearTimeout(timer);
  scheduled = requestAnimationFrame(render);
}
// Data and asset loading may already be complete by the time the form closes.
el('stage').addEventListener('unlock', requestFrame, { once: true });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return requestFrame();
  clearTimeout(timer);
  if (scheduled !== null) cancelAnimationFrame(scheduled);
  scheduled = null;
  previous = windDue = undefined;
});

function scheduleNext(now, cam) {
  const wind = view.motion && cam.range < 150;
  const fps = Number(el('idle-rate').value);
  if (playback === 'replay' || routeSeek || view.moving || (wind && !fps)) {
    windDue = undefined;
    requestFrame();
    return;
  }
  let wake = view.earth.terrain.nextUpdate;
  if (view.light === 'now' || (playback === 'live' && outlook && t < end))
    wake = Math.min(wake, performance.now() + 1000 - Date.now() % 1000);
  if (wind) {
    // Keep the sway on wall time, even on high-refresh displays.
    const interval = 1000 / fps;
    windDue = windDue == null || Math.abs(now - windDue) > interval / 2
      ? now + interval : windDue + interval;
    wake = Math.min(wake, windDue - 5);
  } else {
    previous = windDue = undefined;
  }
  if (Number.isFinite(wake)) timer = setTimeout(() => {
    requestFrame();
    if (wind && wake === windDue - 5) idleDeadline = windDue;
  }, Math.max(0, wake - performance.now()));
}

function render(now) {
  scheduled = null;
  if (document.hidden || !view || !point) return;
  // A timeout can land just before a refresh with an earlier rAF timestamp.
  // Wait for the intended wind tick instead of rendering a duplicate frame.
  if (idleDeadline != null && now + 1 < idleDeadline) {
    scheduled = requestAnimationFrame(render);
    return;
  }
  rendering = true;
  const dt = previous == null ? 1 / 60 : Math.min(0.12, (now - previous) / 1000);
  previous = now;
  if (routeSeek) {
    const change = routeSeek;
    change.elapsed += dt;
    const u = MathUtils.smootherstep(change.elapsed, 0, change.duration);
    if (u === 1) routeSeek = null;
    seek(u === 1 ? change.to : MathUtils.lerp(change.from, change.to, u));
  } else if (playback === 'live') {
    const nowUTC = Math.floor(Date.now() / 1000);
    if (outlook && t !== Math.min(nowUTC, end)) timeline(null, true);
  } else if (playback === 'replay') {
    const next = replay.find((p) => p.t > t);
    // Only unfilled gaps (such as ground tests) are skipped. Airborne
    // estimates already have a continuous timeline before winds arrive.
    const atGap = next && (next.t - t > GAP_SECONDS || point.gap);
    seek(atGap ? next.t : t + dt * parseInt(el('rate').value));
    if (t >= end) setPlayback('paused');
  }
  const oldSegments = view.routeSegments;
  const cam = view.frame(point, track, dt, estimates, playback === 'replay' || !!routeSeek, band);
  if (pointer && oldSegments !== view.routeSegments) updatePathHover();
  if (pointer || point.launch || !el('reference').hidden) updatePhoto();
  const hideLegend = !estimates.length || cam?.range < 100;
  if (el('legend').hidden !== hideLegend) el('legend').hidden = hideLegend;
  if (!el('preferences').hidden && view) txt('tile-status', view.earth.terrain.status);
  if (cam && cam.yaw !== previousYaw) {
    el('needle').style.transform = 'rotate(' + -cam.yaw + 'rad)';
    previousYaw = cam.yaw;
  }
  rendering = false;
  scheduleNext(now, cam);
}
try {
  view = new View(el('space'), el('route'), () => (el('notice').hidden = true), requestFrame);
  view.motion = el('motion').checked = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  el('idle-rate').disabled = !view.motion;
  view.onView = (name) => presets.forEach((b) => b.setAttribute('aria-pressed', b.dataset.mode === name));
  view.onPathSelect = seekAlongRoute;
  view.onPathHold = hit => { showPathHit(hit); updatePhoto(); };
  view.onPhotoTap = part => { tappedPhoto = part; updatePhoto(); };
  view.rig.ready.catch((e) => {
    console.error(e);
    message('Unable to load the probe. Reload to retry.');
  });
  requestFrame();
} catch (e) {
  console.error(e);
  message('A browser with WebGL 2 is needed for the 3D flight.');
}
geography()
  .then((fn) => {
    lookup = fn;
    if (point) seek(t);
    updatePathHover();
  })
  .catch((e) => {
    console.warn(e);
    txt('place', 'Location unavailable');
    txt('path-place', 'Location unavailable');
  });
const { intervals: archive = {}, snapshot } = await savedWinds ?? {};
liveFeed(receive, (ok, when) => {
  connected = ok;
  if (ok === null) {
    el('detail').checked = false;
    el('detail').disabled = true;
    el('detail').parentElement.title = 'Terrain streaming is off during offline replay';
    savedTime = snapshot?.outlook?.[0]?.t;
    el('predict').checked = !!savedTime;
    el('predict').disabled = !savedTime;
    if (view) view.detail = false;
  }
  checked = when || savedTime || -1;
  updateReception();
}, maxAge).catch((e) => {
  console.error(e);
  message('Flight history unavailable. Reload to retry.');
});
