// Shared by the page and the ensemble worker. Only wind samples and the
// provider's retry times go here. Storage is optional (e.g. private browsing).
export const halfHour = 30 * 60 * 1000;
const memory = new Map();
const capacity = 192;
let opening;

async function database() {
  if (!globalThis.indexedDB) return;
  return opening ??= new Promise(resolve => {
    const request = indexedDB.open('bloonin-weather-v1', 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('weather');
      store.createIndex('expires', 'expires');
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
    request.onerror = request.onblocked = () => resolve(null);
  });
}

function remember(key, entry) {
  memory.delete(key);
  memory.set(key, entry);
  if (memory.size > capacity) memory.delete(memory.keys().next().value);
}

async function readStored(key) {
  try {
    const db = await database();
    if (!db) return;
    const entry = await new Promise((resolve, reject) => {
      const request = db.transaction('weather').objectStore('weather').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = reject;
    });
    if (entry?.expires > Date.now()) {
      remember(key, entry);
      return entry.value;
    }
  } catch { /* A blocked database must not prevent a live request. */ }
}

// A batch of future winds can fill several UTC hours in one transaction.
async function saveWeather(entries, lifetime) {
  const expires = Date.now() + lifetime;
  for (const [key, value] of entries) remember(key, { expires, value });
  try {
    const db = await database();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('weather', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = reject;
      const store = tx.objectStore('weather');
      for (const [key, value] of entries) store.put({ expires, value }, key);
      const index = store.index('expires');
      const count = store.count();
      count.onsuccess = () => {
        let excess = count.result - capacity;
        const oldest = index.openKeyCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor || (cursor.key > Date.now() && excess <= 0)) return;
          if (cursor.key <= Date.now() || !cursor.primaryKey.startsWith('retry/')) {
            store.delete(cursor.primaryKey);
            excess--;
          }
          cursor.continue();
        };
      };
    });
  } catch { /* Keep the bounded in-memory cache if storage is unavailable. */ }
}

// Recheck after acquiring the lock so two tabs opening together share a fetch.
export async function cachedWeather(key, lifetime, signal, load, matches = () => true) {
  signal.throwIfAborted();
  const local = memory.get(key);
  if (local?.expires > Date.now() && matches(local.value)) return local.value;
  const run = async () => {
    const stored = await readStored(key);
    signal.throwIfAborted();
    if (stored !== undefined && matches(stored)) return stored;
    const batch = [];
    const value = await load(batch);
    signal.throwIfAborted();
    await saveWeather([[key, value], ...batch], lifetime);
    signal.throwIfAborted();
    return value;
  };
  return globalThis.navigator?.locks
    ? navigator.locks.request('bloonin-weather/' + key, { signal }, run) : run();
}

function limited(retryAt) {
  return Object.assign(Error('Weather service rate limited requests (429)'), { status: 429, retryAt });
}

// Only check the cooldown on a cache miss. Successful batches remain usable
// when another batch hits a limit, including after reloading the page.
export async function weatherResponse(host, url, signal) {
  const key = 'retry/' + host;
  const local = memory.get(key);
  const until = local?.expires > Date.now() ? local.value : await readStored(key);
  signal.throwIfAborted();
  if (until > Date.now()) throw limited(until);
  const response = await fetch(url, {
    cache: 'no-store', credentials: 'omit', signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  if (response.status === 429) {
    const header = response.headers?.get('Retry-After');
    const now = Date.now();
    const retry = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
    const retryAt = retry > now ? retry : now + 5 * 60 * 1000;
    await saveWeather([[key, retryAt]], retryAt - now);
    throw limited(retryAt);
  }
  if (!response.ok) throw Error('Weather service returned ' + response.status);
  return response;
}
