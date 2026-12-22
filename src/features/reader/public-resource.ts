// One request per public representation. Subscriptions can be cancelled
// independently; never put account data or mutations in this cache.
type Entry = {
  request: Promise<unknown>;
  controller: AbortController;
  users: number;
  expires: number;
  weight: number;
  value?: unknown;
};
const cache = new Map<string, Entry>();
const maxWeight = 8 * 1024 * 1024;
const maxEntries = 48;

function trim() {
  let bytes = 0;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
    else bytes += entry.weight;
  }
  for (const [key, entry] of cache) {
    if (cache.size <= maxEntries && bytes <= maxWeight) break;
    if (entry.expires !== Infinity) {
      cache.delete(key);
      bytes -= entry.weight;
    }
  }
}

// Immutable content can be used for the very first render of a warmed route.
export function readyResource<T>(key: string) {
  const entry = cache.get(key);
  if (entry && entry.expires > Date.now()) return entry.value as T | undefined;
}

export function publicResource<T>(
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>,
  ttl = 60_000,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let entry = cache.get(key);
  if (!entry || entry.expires <= Date.now()) {
    const controller = new AbortController();
    const item: Entry = { controller, users: 0, weight: 0, expires: Infinity, request: Promise.resolve() };
    const timeout = setTimeout(() => controller.abort(new DOMException("读取超时", "TimeoutError")), 10_000);
    item.request = Promise.resolve().then(() => load(controller.signal)).then(value => {
      controller.signal.throwIfAborted();
      // A conservative serialized-size budget prevents a handful of large
      // offline search shards from crowding out an entire reading session.
      item.weight = ttl ? 2 * (JSON.stringify(value)?.length ?? 0) : 0;
      item.value = value;
      item.expires = Date.now() + ttl;
      trim();
      return value;
    }).catch(error => {
      if (cache.get(key) === item) cache.delete(key);
      throw error;
    }).finally(() => clearTimeout(timeout));
    entry = item;
  }
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > maxEntries) trim();
  const current = entry;
  current.users++;
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    current.request.then(value => resolve(value as T), reject).finally(() => signal.removeEventListener("abort", cancel));
  }).finally(() => {
    if (--current.users || current.expires !== Infinity) return;
    // Permit an immediate remount to adopt a preload or StrictMode subscription.
    queueMicrotask(() => {
      if (current.users || current.expires !== Infinity) return;
      if (cache.get(key) === current) cache.delete(key);
      current.controller.abort();
    });
  });
}

export async function publicJson<T>(url: string, signal: AbortSignal, cache: RequestCache = "default") {
  const response = await fetch(url, { credentials: "omit", signal, cache });
  if (!response.ok) throw new Error(`读取失败（HTTP ${response.status}）`);
  return response.json() as Promise<T>;
}
