import { uncertainty } from './uncertainty.js?v=1';

// Parsing the profiles and propagating the ensemble must not block camera
// input. Keep only one active job and one recent set of winds in this tab.
let current, retry = 0;
self.onmessage = async ({ data: { id, path } }) => {
  current?.abort();
  if (!path) return;
  if (Date.now() < retry) return self.postMessage({ id });
  const controller = current = new AbortController();
  try {
    const band = await uncertainty(path, controller.signal);
    if (!controller.signal.aborted) self.postMessage({ id, band });
  } catch (error) {
    if (controller.signal.aborted) return;
    retry = Date.now() + 5 * 60 * 1000;
    self.postMessage({ id, error: error.message });
  }
};
