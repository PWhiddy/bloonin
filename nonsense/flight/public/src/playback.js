import { sample } from './data.js?v=8';

// The wind model refreshes less often than the clock. Move the boundary
// between elapsed drift and future winds along the original, unmodified path.
export function splitForecast(projection, outlook, now) {
  if (!projection || !outlook || now <= outlook[0].t)
    return { drift: projection, future: outlook };
  const elapsed = p => ({ ...p, forecasted: false });
  const i = outlook.findIndex(p => p.t >= now);
  if (i < 0) return { drift: projection.concat(outlook.slice(1).map(elapsed)), future: null };
  const present = elapsed(sample(outlook, now));
  const drift = projection.concat(outlook.slice(1, i).map(elapsed), present);
  const rest = outlook.slice(outlook[i].t === now ? i + 1 : i);
  return { drift, future: rest.length ? [present, ...rest] : null };
}

// Reuse the sunlight crossings calculated on the last weather update. Only
// the first visible forecast stroke needs a new start point each second.
export function remainingWindows(windows, present) {
  const remaining = windows.filter(w => w.points.at(-1).t > present.t);
  if (remaining.length) {
    const first = remaining[0];
    remaining[0] = { ...first, points: [present, ...first.points.filter(p => p.t > present.t)] };
  }
  return remaining;
}
