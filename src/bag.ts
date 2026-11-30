import { cacheGet, cachePut } from './osm';
import { bboxOfRect } from './geo';

/**
 * Real building heights from 3DBAG (3dbag.nl, CC BY 4.0): every Dutch building measured from the national laser
 * scan. Fetched per map tile as a small table (no geometry) and matched to OSM buildings by their BAG number,
 * which nearly every Dutch building in OSM carries as `ref:bag`. Optional, like the aerial photo: without it
 * heights are guessed from `building:levels` or a seeded 3–4 storeys.
 */

const WFS = 'https://data.3dbag.nl/api/BAG3D/wfs';
const FIELDS = ['identificatie', 'b3_opp_grond', 'b3_h_maaiveld', 'b3_h_min', 'b3_h_50p', 'b3_h_70p', 'b3_h_max', 'b3_dak_type', 'b3_opp_dak_plat', 'b3_opp_dak_schuin'];
const TIMEOUT_MS = 15_000;
const CACHE_VERSION = 1;

/** A building's measured shape, in metres above its own ground level. */
export interface Measured {
  /** Top of the walls: the eave of a pitched roof, the roof itself when flat. */
  eave: number;
  /** Height of a pitched roof above its eave; undefined for a flat roof. */
  ridge?: number;
}

async function fetchTable(i: number, j: number, size: number): Promise<string | undefined> {
  const key = `bag-v${CACHE_VERSION}-tile${size}-${i},${j}`;
  try {
    // Some browsers never answer an IndexedDB open: after 3 s go on without the cache.
    const hit = await Promise.race([cacheGet<string>(key), new Promise<undefined>((r) => setTimeout(r, 3000))]).catch(() => undefined);
    if (typeof hit === 'string') return hit;
    const [s, w, n, e] = bboxOfRect(i * size, j * size, (i + 1) * size, (j + 1) * size);
    const url = `${WFS}?service=WFS&version=2.0.0&request=GetFeature&typeNames=BAG3D:lod12&outputFormat=csv` +
      `&propertyName=${FIELDS.join(',')}&bbox=${s},${w},${n},${e},urn:ogc:def:crs:EPSG::4326`;
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: abort.signal });
      const text = await res.text();
      // An error comes back as XML, sometimes with status 200.
      if (!res.ok || !text.startsWith('FID,')) throw new Error(`HTTP ${res.status}`);
      cachePut(key, text).catch(() => {});
      return text;
    } finally { clearTimeout(timer); }
  } catch (err) {
    console.warn(`3DBAG heights for tile ${i},${j} unavailable: its building heights stay guessed`, err);
    return undefined;
  }
}

/** A BAG building number as its 16 digits: OSM writes it with or without leading zeros, 3DBAG with a prefix. */
export const bagId = (v: string) => v.split(';')[0].replace(/\D/g, '').padStart(16, '0');

/** The measured buildings of some tiles, by BAG number. */
export class Bag {
  private byId = new Map<string, Measured & { area: number }>();

  constructor(tables: string[]) {
    for (const csv of tables) {
      const [head, ...rows] = csv.trim().split(/\r?\n/);
      const col = Object.fromEntries(head.split(',').map((name, k) => [name, k]));
      for (const row of rows) {
        const f = row.split(','), num = (name: string) => parseFloat(f[col[name]]);
        const ground = num('b3_h_maaiveld'), lo = num('b3_h_min') - ground, mid = num('b3_h_50p') - ground;
        const p70 = num('b3_h_70p') - ground, hi = num('b3_h_max') - ground, area = num('b3_opp_grond') || 0;
        if (![lo, mid, p70, hi].every(Number.isFinite) || hi < 2) continue; // not measured, or not above ground
        const id = bagId(f[col.identificatie] ?? ''), old = this.byId.get(id);
        if (old && old.area >= area) continue; // a building split in parts: its largest part stands for it
        // Pitched only when most of the roof slopes: `slanted` is also given to a flat roof with one sloping corner.
        const pitched = f[col.b3_dak_type] === 'slanted' && num('b3_opp_dak_schuin') > num('b3_opp_dak_plat');
        // Roof heights of a plain gable spread evenly from eave to ridge, so the eave lies as far under the
        // median as the ridge above it. A low extension drags the minimum down, never the median: take the higher.
        const eave = Math.max(2.2, pitched ? Math.max(lo, 2 * mid - hi) : p70);
        const ridge = pitched ? hi - eave : 0;
        this.byId.set(id, ridge >= 0.8 ? { eave, ridge: Math.min(ridge, 14), area } : { eave: Math.max(2.2, p70), area });
      }
    }
  }

  /** The measured shape of the OSM building with these tags, if it has a BAG number we hold. */
  get(tags: Record<string, string>): Measured | undefined {
    return tags['ref:bag'] ? this.byId.get(bagId(tags['ref:bag'])) : undefined;
  }
}

/** The measured buildings of the given tiles (those that could be had), or undefined when none could. Never rejects. */
export async function loadBag(tiles: [number, number][], size: number): Promise<Bag | undefined> {
  const tables = (await Promise.all(tiles.map(([i, j]) => fetchTable(i, j, size)))).filter((t): t is string => !!t);
  return tables.length ? new Bag(tables) : undefined;
}
