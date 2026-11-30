import type * as THREE from 'three';
import { loadTile, type Way } from './osm';
import { loadAerial, type Aerial } from './aerial';
import { loadBag, type Bag } from './bag';

/** Tile edge in metres. 600 m divides the 2.4 km start square into 4×4 tiles, so tiles line up with its edge. */
export const TILE = 600;
/** The start area (±1200 m around the origin) is tiles -2..1 on both axes, loaded in one piece by `loadArea`. */
export const START = { min: -2, max: 1 };
// Fetch a tile once the bike is this close (m) to its edge. Around 2 km/min of riding, this leaves well over the
// minute a slow Overpass answer takes before the rider reaches it; fog hides the map 900 m out anyway.
const LOAD_DIST = 700;
// Drop a tile's meshes, collision and traffic once the bike is this far from it, to keep memory bounded. Far
// enough past LOAD_DIST that riding along a tile edge does not load and unload the same tile over and over.
const UNLOAD_DIST = 1500;
const RETRY_SECONDS = 60; // a tile whose fetch failed (every server busy) is tried again after this long

/** Same geometry, both ends and point count: the same OSM way returned by two neighbouring tiles. */
function wayKey(w: Way): string {
  const a = w.pts[0], b = w.pts.at(-1)!;
  return `${a[0].toFixed(2)},${a[1].toFixed(2)},${b[0].toFixed(2)},${b[1].toFixed(2)},${w.pts.length},${w.tags.highway ?? w.tags.building ?? ''}`;
}

export interface TileHandlers {
  /** Build meshes, collision and traffic for the ways of tile `owner`; returns the tile's scene group. */
  load(ways: Way[], owner: string, aerial?: Aerial, bag?: Bag): THREE.Group;
  /** Remove everything `load` made for `owner`. */
  unload(owner: string, group: THREE.Group): void;
  /** Background loading state for the HUD: the number of tiles still being fetched. */
  status(pending: number): void;
}

interface Tile { group?: THREE.Group; keys: string[]; failedAt?: number }

/**
 * Streams the map around the bike in TILE-sized squares beyond the start area: fetches tiles as the rider nears
 * them, one request at a time (the public Overpass servers rate-limit), and unloads tiles left far behind.
 */
export class TileStreamer {
  private tiles = new Map<string, Tile>();
  /** Ways already in the world, so a way crossing tile edges is built once. */
  private seen = new Set<string>();
  private loading = false;
  private lastCheck = -Infinity;
  private pending = 0;

  constructor(private handlers: TileHandlers) {}

  /** The start area's ways are in the world: mark them seen so neighbouring tiles skip their copies. */
  addStartArea(ways: Way[]) {
    for (const w of ways) this.seen.add(wayKey(w));
  }

  /** Call every frame with the bike position; works at most twice a second. */
  update(x: number, z: number, nowS: number) {
    if (nowS - this.lastCheck < 0.5) return;
    this.lastCheck = nowS;
    const wasLoading = this.loading;

    const r = Math.ceil(LOAD_DIST / TILE) + 1;
    const ci = Math.floor(x / TILE), cj = Math.floor(z / TILE);
    let next: { i: number; j: number; d: number } | undefined;
    let pending = 0;
    for (let i = ci - r; i <= ci + r; i++)
      for (let j = cj - r; j <= cj + r; j++) {
        if (i >= START.min && i <= START.max && j >= START.min && j <= START.max) continue;
        const d = this.distance(i, j, x, z);
        if (d > LOAD_DIST) continue;
        const t = this.tiles.get(`${i},${j}`);
        if (t?.group || (t && t.failedAt === undefined)) continue; // loaded, or being fetched
        if (t?.failedAt !== undefined && nowS - t.failedAt < RETRY_SECONDS) continue;
        pending++;
        if (!next || d < next.d) next = { i, j, d };
      }

    for (const [key, t] of this.tiles) {
      if (!t.group) continue;
      const [i, j] = key.split(',').map(Number);
      if (this.distance(i, j, x, z) > UNLOAD_DIST) this.drop(key, t);
    }

    if (!this.loading && next) this.fetch(next.i, next.j);
    const shown = pending + (wasLoading ? 1 : 0); // a fetch started just now is already counted in `pending`
    if (shown !== this.pending) this.handlers.status(this.pending = shown);
  }

  /** Distance (m) from (x, z) to the nearest point of tile (i, j); 0 inside it. */
  private distance(i: number, j: number, x: number, z: number) {
    const dx = Math.max(i * TILE - x, 0, x - (i + 1) * TILE);
    const dz = Math.max(j * TILE - z, 0, z - (j + 1) * TILE);
    return Math.hypot(dx, dz);
  }

  private async fetch(i: number, j: number) {
    const key = `${i},${j}`;
    const tile: Tile = { keys: [] };
    this.tiles.set(key, tile);
    this.loading = true;
    try {
      const [all, aerial, bag] = await Promise.all([loadTile(i, j, TILE), loadAerial([[i, j]], TILE), loadBag([[i, j]], TILE)]);
      const ways = all.filter((w) => {
        const k = wayKey(w);
        if (this.seen.has(k)) return false;
        this.seen.add(k); tile.keys.push(k);
        return true;
      });
      tile.group = this.handlers.load(ways, `tile:${key}`, aerial, bag);
    } catch (err) {
      console.warn(`Map tile ${key} failed`, err);
      for (const k of tile.keys) this.seen.delete(k);
      tile.keys = [];
      tile.failedAt = performance.now() / 1000;
    } finally {
      this.loading = false;
      this.lastCheck = -Infinity; // plan the next tile right away
    }
  }

  private drop(key: string, t: Tile) {
    this.handlers.unload(`tile:${key}`, t.group!);
    for (const k of t.keys) this.seen.delete(k);
    this.tiles.delete(key);
  }
}
