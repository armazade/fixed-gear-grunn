import { project, bboxAround, bboxOfRect } from './geo';

export type Pt = [number, number];
export interface Way { tags: Record<string, string>; pts: Pt[] }

// Public Overpass instances, tried in order. Any one can be overloaded (502) or stall without answering.
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];
// The query may run 60 s server-side: no answer within 90 s means the server is stalled. Once it answers, the ≈21 MB
// download gets its own, longer limit so slow connections still finish.
const HEADERS_TIMEOUT_MS = 90_000;
const BODY_TIMEOUT_MS = 180_000;
// When every server fails, wait this long (s) before the next round; after the last round, give up.
const RETRY_WAITS = [15, 30];

export type StatusFn = (message: string) => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Cached form of one way: every tag, raw lat/lon pairs. Projection happens on load, so changing `geo.ts` or reading
 * a new tag needs no re-fetch. Bump CACHE_VERSION when this shape changes; old entries are then simply not found.
 */
interface StoredWay { tags: Record<string, string>; ll: Float64Array }
const CACHE_VERSION = 2;

// The 1.2 km area is ≈21 MB of Overpass JSON, four times the ≈5 MB localStorage quota, so it lives in IndexedDB.
const DB_NAME = 'groningen-fixie', STORE = 'osm';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close(); // never hold up a newer tab's upgrade
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB upgrade blocked by another tab'));
  });
}

async function idb<T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = op(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? req.error);
    });
  } finally {
    db.close();
  }
}

/** v1 cached the raw JSON in localStorage; the full area never fit, but smaller or partial entries free space. */
function dropLocalStorageCache() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('osm-v1-')) localStorage.removeItem(k);
  } catch { /* storage blocked: nothing to clean */ }
}

function isStored(x: unknown, allowEmpty = false): x is StoredWay[] {
  return Array.isArray(x) && (allowEmpty || x.length > 0) &&
    x.every((w) => w && w.tags !== null && typeof w.tags === 'object' && w.ll instanceof Float64Array && w.ll.length % 2 === 0);
}

/**
 * Downloads one bounding box. `tile`: a streamed tile out in the fields may hold no ways at all, which is a valid
 * answer there (the 1.2 km start area never is); and a tile tries each server once with no waiting rounds, since
 * the streamer retries it later, by then perhaps after a nearer tile.
 */
async function fetchBox([s, w, n, e]: [number, number, number, number], onStatus: StatusFn, tile = false): Promise<StoredWay[]> {
  const bb = `${s},${w},${n},${e}`;
  const q = `[out:json][timeout:60];(
    way["building"](${bb});
    way["highway"](${bb});
    way["natural"="water"](${bb});
    way["waterway"~"canal|river"](${bb});
    way["leisure"="park"](${bb});
    way["landuse"~"grass|park"](${bb});
  );out geom;`;
  let json: any, lastErr: unknown;
  for (let round = 0; !json; round++) {
    for (const url of ENDPOINTS) {
      const host = new URL(url).host;
      onStatus(`Downloading map from OpenStreetMap (${host}), first visit can take a minute…`);
      // AbortController + setTimeout rather than AbortSignal.timeout, which iOS 15 Safari lacks.
      const abort = new AbortController();
      let timer = setTimeout(() => abort.abort(new Error(`no answer in ${HEADERS_TIMEOUT_MS / 1000} s`)), HEADERS_TIMEOUT_MS);
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), signal: abort.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        clearTimeout(timer);
        timer = setTimeout(() => abort.abort(new Error(`download took over ${BODY_TIMEOUT_MS / 1000} s`)), BODY_TIMEOUT_MS);
        const body = await res.json().catch((err) => {
          if (abort.signal.aborted) throw abort.signal.reason;
          throw new Error(`${host} sent no map data (HTTP ${res.status})`, { cause: err }); // e.g. an HTML error page
        });
        // A timed-out or out-of-memory query still answers 200, with a `remark` and partial elements: never use it.
        if (body.remark || !Array.isArray(body.elements) || (!tile && !body.elements.length)) throw new Error(body.remark ?? 'no elements');
        json = body;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`Overpass ${host} failed`, err);
      } finally {
        clearTimeout(timer);
      }
    }
    if (json) break;
    if (tile || round >= RETRY_WAITS.length) throw lastErr;
    for (let sec = RETRY_WAITS[round]; sec > 0; sec--) {
      onStatus(`Map servers are busy, retrying in ${sec} s…`);
      await sleep(1000);
    }
  }
  return (json.elements as any[])
    .filter((el) => el.type === 'way' && el.geometry)
    .map((el) => ({
      tags: el.tags ?? {},
      ll: Float64Array.from(el.geometry.flatMap((g: { lat: number; lon: number }) => [g.lat, g.lon])),
    }));
}

/** Reads `key` from the cache, or fetches it with `fetch` and caches the result. Never blocks on a broken cache. */
async function cached(key: string, fetch: () => Promise<StoredWay[]>, allowEmpty = false): Promise<Way[]> {
  // A cache that can't be read or written never blocks the game: it just fetches, as without a cache.
  // Some browsers never answer an IndexedDB open at all; after 5 s just fetch (a healthy read takes well under 1 s).
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), 5000));
  const hit = await Promise.race([idb<unknown>('readonly', (s) => s.get(key)), timeout])
    .catch((err) => { console.warn('OSM cache read failed', err); });
  let ways: StoredWay[];
  if (isStored(hit, allowEmpty)) ways = hit;
  else {
    const fresh = ways = await fetch();
    idb('readwrite', (s) => s.put(fresh, key)).catch((err) => console.warn('OSM cache write failed', err));
  }
  return ways.map((w) => {
    const pts: Pt[] = [];
    for (let i = 0; i < w.ll.length; i += 2) pts.push(project(w.ll[i], w.ll[i + 1]));
    return { tags: w.tags, pts };
  });
}

/** Fetches buildings, roads, water and green areas around the origin, cached in IndexedDB. */
export function loadArea(radiusM: number, onStatus: StatusFn = () => {}): Promise<Way[]> {
  dropLocalStorageCache();
  return cached(`osm-v${CACHE_VERSION}-${radiusM}`, () => fetchBox(bboxAround(radiusM), onStatus));
}

/**
 * One streamed tile: the `size` m square with its north-west corner at (i·size, j·size). Same layers and cache as
 * `loadArea`, under its own key. Ways crossing a tile edge come back from both sides: the caller drops duplicates.
 */
export function loadTile(i: number, j: number, size: number, onStatus: StatusFn = () => {}): Promise<Way[]> {
  const box = bboxOfRect(i * size, j * size, (i + 1) * size, (j + 1) * size);
  return cached(`osm-v${CACHE_VERSION}-tile${size}-${i},${j}`, () => fetchBox(box, onStatus, true), true);
}
