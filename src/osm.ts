import { project, bboxAround } from './geo';

export type Pt = [number, number];
export interface Way { tags: Record<string, string>; pts: Pt[] }

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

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
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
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

function isStored(x: unknown): x is StoredWay[] {
  return Array.isArray(x) && x.every((w) => w && typeof w.tags === 'object' && w.ll instanceof Float64Array);
}

async function fetchArea(radiusM: number): Promise<StoredWay[]> {
  const [s, w, n, e] = bboxAround(radiusM);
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
  for (const url of ENDPOINTS) {
    try {
      const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q) });
      if (!res.ok) throw new Error(`${res.status}`);
      json = await res.json();
      break;
    } catch (err) { lastErr = err; }
  }
  if (!json) throw lastErr;
  return (json.elements as any[])
    .filter((el) => el.type === 'way' && el.geometry)
    .map((el) => ({
      tags: el.tags ?? {},
      ll: Float64Array.from(el.geometry.flatMap((g: { lat: number; lon: number }) => [g.lat, g.lon])),
    }));
}

/** Fetches buildings, roads, water and green areas around the origin, cached in IndexedDB. */
export async function loadArea(radiusM: number): Promise<Way[]> {
  dropLocalStorageCache();
  const key = `osm-v${CACHE_VERSION}-${radiusM}`;
  // A cache that can't be read or written never blocks the game: it just fetches, as without a cache.
  const cached = await idb<unknown>('readonly', (s) => s.get(key)).catch((err) => { console.warn('OSM cache read failed', err); });
  let ways: StoredWay[];
  if (isStored(cached)) ways = cached;
  else {
    const fresh = ways = await fetchArea(radiusM);
    idb('readwrite', (s) => s.put(fresh, key)).catch((err) => console.warn('OSM cache write failed', err));
  }
  return ways.map((w) => {
    const pts: Pt[] = [];
    for (let i = 0; i < w.ll.length; i += 2) pts.push(project(w.ll[i], w.ll[i + 1]));
    return { tags: w.tags, pts };
  });
}
