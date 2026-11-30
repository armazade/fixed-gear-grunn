import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Way, Pt } from './osm';
import type { SurfaceKind } from './fixie';
import { isMartinitoren, buildMartinitoren } from './landmarks';
import { asphaltTexture, concreteTexture, fietspadTexture, klinkerTexture, paintTexture, settTexture } from './textures';

const ROAD_WIDTH: Record<string, number> = {
  primary: 12, secondary: 10, tertiary: 9, residential: 7, unclassified: 7,
  living_street: 6, service: 4, pedestrian: 8, cycleway: 3, footway: 2, path: 2, steps: 2,
};

/** Priority at junctions: a way gives way (shark teeth) to a road of a higher rank. */
const ROAD_RANK: Record<string, number> = {
  primary: 5, secondary: 4, tertiary: 3, residential: 2, unclassified: 2, living_street: 1, service: 1,
};

const SURFACE_TAG: Record<string, SurfaceKind> = {
  asphalt: 'asphalt', paved: 'asphalt', concrete: 'asphalt', chipseal: 'asphalt',
  paving_stones: 'paving', 'concrete:plates': 'paving', 'concrete:lanes': 'paving', bricks: 'paving', brick: 'paving',
  wood: 'paving', metal: 'paving',
  sett: 'sett', cobblestone: 'sett', unhewn_cobblestone: 'sett', 'cobblestone:flattened': 'sett',
  unpaved: 'unpaved', gravel: 'unpaved', fine_gravel: 'unpaved', compacted: 'unpaved', dirt: 'unpaved',
  ground: 'unpaved', earth: 'unpaved', sand: 'unpaved', grass: 'unpaved', pebblestone: 'unpaved', mud: 'unpaved',
  woodchips: 'unpaved', grass_paver: 'unpaved',
};
// No (known) surface tag: Groningen's pedestrian streets, woonerven and pavements are mostly klinkers.
const SURFACE_DEFAULT: Record<string, SurfaceKind> = {
  pedestrian: 'paving', living_street: 'paving', footway: 'paving', path: 'paving',
};

/** Own-key lookup: OSM values are free text, and `surface=constructor` must not hit Object.prototype. */
const own = <T>(table: Record<string, T>, key: string | undefined) =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;

/** A fietspad: a cycleway, or the common Dutch `highway=path` + `bicycle=designated`. */
export const isCycleway = (tags: Record<string, string>) =>
  tags.highway === 'cycleway' || (tags.highway === 'path' && tags.bicycle === 'designated');

/** What a highway way rides like, from its road type and `surface` tag. */
export function surfaceOf(tags: Record<string, string>): SurfaceKind {
  if (tags.highway === 'steps') return 'steps';
  const kind = own(SURFACE_TAG, tags.surface) ?? (isCycleway(tags) ? 'asphalt' : own(SURFACE_DEFAULT, tags.highway)) ?? 'asphalt';
  return kind === 'asphalt' && isCycleway(tags) ? 'fietspad' : kind;
}

/** Road width in metres for a drawn highway, or undefined for highway types the map does not draw. */
export const roadWidth = (tags: Record<string, string>) => own(ROAD_WIDTH, tags.highway);

/** A road deck over water (or anything else): `bridge=yes`, `viaduct`, `movable` (the Diepenring's draw bridges)… */
const isBridge = (tags: Record<string, string>) => !!tags.bridge && tags.bridge !== 'no';

/**
 * Deck heights along a bridge way: a gentle hump, highest mid-span and back to street level at both ends so it
 * joins the roads. About 4 cm of rise per metre of span, capped so long bridges stay rideable without slopes.
 */
function bridgeHeights(p: Pt[]): number[] {
  const s = arcs(p);
  const len = s.at(-1)! || 1, rise = Math.min(0.9, Math.max(0.25, len * 0.04));
  return s.map((d) => rise * Math.sin(Math.PI * d / len));
}

export function isClosed(p: Pt[]) { return p.length > 3 && p[0][0] === p.at(-1)![0] && p[0][1] === p.at(-1)![1]; }

function buildingHeight(tags: Record<string, string>): number {
  const h = parseFloat(tags.height ?? '');
  if (h > 0) return h;
  const lv = parseFloat(tags['building:levels'] ?? '');
  if (lv > 0) return lv * 3.2 + 1.5;
  return 9 + Math.random() * 6; // Groningen centre: mostly 3–4 storey canal houses
}

// ---------------------------------------------------------------------------------------------------------------
// Geometry helpers. Everything on the ground carries world-space UVs in metres (u = x, v = z), so a texture runs
// on unbroken from one way to the next; each texture's `repeat` scales metres to its own tile size.

type V3 = [number, number, number];
const UP: V3 = [0, 1, 0];

/** Collects triangles (position + uv) for one material; fixes the winding so each face points the way asked. */
class Builder {
  pos: number[] = [];
  uv: number[] = [];
  tri(a: V3, b: V3, c: V3, want: V3 = UP, ta?: Pt, tb?: Pt, tc?: Pt) {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2], e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    if (nx * want[0] + ny * want[1] + nz * want[2] < 0) { [b, c] = [c, b]; [tb, tc] = [tc, tb]; }
    this.pos.push(...a, ...b, ...c);
    this.uv.push(ta?.[0] ?? a[0], ta?.[1] ?? a[2], tb?.[0] ?? b[0], tb?.[1] ?? b[2], tc?.[0] ?? c[0], tc?.[1] ?? c[2]);
  }
  quad(a: V3, b: V3, c: V3, d: V3, want: V3 = UP, ta?: Pt, tb?: Pt, tc?: Pt, td?: Pt) {
    this.tri(a, b, c, want, ta, tb, tc);
    this.tri(a, c, d, want, ta, tc, td);
  }
  geometry() {
    if (!this.pos.length) return undefined;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeVertexNormals();
    return g;
  }
}

/** Replaces a geometry's UVs with world-space ones (x, z in metres). */
function worldUV(g: THREE.BufferGeometry) {
  const p = g.attributes.position, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) { uv[i * 2] = p.getX(i); uv[i * 2 + 1] = p.getZ(i); }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Flat polygon at height y. Shape is in (x, -z) so rotateX(-90°) maps it to the ground. */
function flatPoly(p: Pt[], y: number) {
  const g = new THREE.ShapeGeometry(new THREE.Shape(p.map(([x, z]) => new THREE.Vector2(x, -z))));
  g.rotateX(-Math.PI / 2);
  g.translate(0, y, 0);
  return worldUV(g);
}

/** Drops repeated points (OSM ways sometimes have them), which would give zero-length segments without a normal. */
function clean(p: Pt[]): Pt[] {
  const out: Pt[] = [p[0]];
  for (let i = 1; i < p.length; i++) {
    const q = out.at(-1)!;
    if (Math.hypot(p[i][0] - q[0], p[i][1] - q[1]) > 0.01) out.push(p[i]);
  }
  return out;
}

/** Cumulative length along a polyline at each point. */
function arcs(p: Pt[]): number[] {
  const s = [0];
  for (let i = 1; i < p.length; i++) s.push(s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  return s;
}

/** Unit normal to the right of each segment (seen from above, travelling from point i to i + 1). */
function rightNormals(p: Pt[]): Pt[] {
  const n: Pt[] = [];
  for (let i = 0; i < p.length - 1; i++) {
    const dx = p[i + 1][0] - p[i][0], dz = p[i + 1][1] - p[i][1], len = Math.hypot(dx, dz) || 1;
    n.push([-dz / len, dx / len]);
  }
  return n;
}

/**
 * The polyline moved `d` metres to its right (negative: left), with mitred joins: at each bend the offset point
 * sits where both neighbouring edges meet, so strips neither gap nor overlap. Very sharp bends are capped.
 */
function offsetLine(p: Pt[], d: number): Pt[] {
  const n = rightNormals(p);
  return p.map((q, i) => {
    const a = n[Math.max(0, i - 1)], b = n[Math.min(n.length - 1, i)];
    let mx = a[0] + b[0], mz = a[1] + b[1];
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-6) { mx = b[0]; mz = b[1]; } else { mx /= ml; mz /= ml; }
    const k = d / Math.max(0.35, mx * b[0] + mz * b[1]);
    return [q[0] + mx * k, q[1] + mz * k];
  });
}

/** Inserts points at the given arc lengths (sorted or not); returns the new polyline and its arc lengths. */
function resample(p: Pt[], at: number[]): { pts: Pt[]; s: number[] } {
  const s0 = arcs(p), L = s0.at(-1)!;
  const marks = [...new Set(at.filter((x) => x > 0.02 && x < L - 0.02))].sort((a, b) => a - b);
  const pts: Pt[] = [p[0]], s = [0];
  let m = 0;
  for (let i = 1; i < p.length; i++) {
    while (m < marks.length && marks[m] < s0[i] - 0.02) {
      if (marks[m] > s.at(-1)! + 0.02) {
        const t = (marks[m] - s0[i - 1]) / (s0[i] - s0[i - 1]);
        pts.push([p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t]);
        s.push(marks[m]);
      }
      m++;
    }
    pts.push(p[i]); s.push(s0[i]);
  }
  return { pts, s };
}

type Keep = (segment: number) => boolean;
const all: Keep = () => true;

/** Ground strip between right offsets d0 and d1 of `p`, at height y(i) at point i; segments failing `keep` are skipped. */
function band(out: Builder, p: Pt[], d0: number, d1: number, y: (i: number) => number, keep = all) {
  const a = offsetLine(p, d0), b = offsetLine(p, d1);
  for (let k = 0; k < p.length - 1; k++) {
    if (!keep(k)) continue;
    out.quad([a[k][0], y(k), a[k][1]], [a[k + 1][0], y(k + 1), a[k + 1][1]], [b[k + 1][0], y(k + 1), b[k + 1][1]], [b[k][0], y(k), b[k][1]]);
  }
}

/** Vertical face along right offset d from bot(i) up to top(i), facing right (+1) or left (-1) of the polyline. */
function face(out: Builder, p: Pt[], d: number, bot: (i: number) => number, top: (i: number) => number, facing: number, keep = all) {
  const a = offsetLine(p, d), n = rightNormals(p), s = arcs(a);
  for (let k = 0; k < p.length - 1; k++) {
    if (!keep(k) || (top(k) - bot(k) < 1e-3 && top(k + 1) - bot(k + 1) < 1e-3)) continue;
    out.quad(
      [a[k][0], bot(k), a[k][1]], [a[k + 1][0], bot(k + 1), a[k + 1][1]], [a[k + 1][0], top(k + 1), a[k + 1][1]], [a[k][0], top(k), a[k][1]],
      [n[k][0] * facing, 0, n[k][1] * facing],
      [s[k], bot(k)], [s[k + 1], bot(k + 1)], [s[k + 1], top(k + 1)], [s[k], top(k)],
    );
  }
}

/** Upright end face across right offsets d0..d1 at the start (end = 0) or end (end = 1) of `p`, `h` tall. */
function endCap(out: Builder, p: Pt[], end: 0 | 1, d0: number, d1: number, h: number) {
  const i = end ? p.length - 1 : 0, j = end ? p.length - 2 : 1;
  const tx = p[i][0] - p[j][0], tz = p[i][1] - p[j][1], len = Math.hypot(tx, tz) || 1;
  const nx = -tz / len * (end ? 1 : -1), nz = tx / len * (end ? 1 : -1); // right normal of the end segment
  const A: Pt = [p[i][0] + nx * d0, p[i][1] + nz * d0], B: Pt = [p[i][0] + nx * d1, p[i][1] + nz * d1];
  out.quad([A[0], 0, A[1]], [B[0], 0, B[1]], [B[0], h, B[1]], [A[0], h, A[1]], [tx / len, 0, tz / len], [0, 0], [d1 - d0, 0], [d1 - d0, h], [0, h]);
}

/** Flat disc: rounds off way ends and fills the wedges between ribbons meeting at a junction. */
function disc(out: Builder, x: number, z: number, r: number, y: number, n = 14) {
  for (let k = 0; k < n; k++) {
    const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
    out.tri([x, y, z], [x + Math.cos(a0) * r, y, z + Math.sin(a0) * r], [x + Math.cos(a1) * r, y, z + Math.sin(a1) * r]);
  }
}

/**
 * Dashed line `width` wide at right offset `d`, `on` metres of paint then `off` metres of gap. Dashes whose middle
 * falls in one of `gaps` (arc-length intervals, e.g. a side street's mouth) are left out.
 */
function dashes(out: Builder, p: Pt[], d: number, width: number, on: number, off: number, y: number, gaps: [number, number][] = []) {
  const s = arcs(p), n = rightNormals(p), period = on + off;
  for (let k = 0; k < p.length - 1; k++) {
    const [ax, az] = p[k], [bx, bz] = p[k + 1], len = s[k + 1] - s[k];
    if (len <= 0) continue;
    for (let start = Math.floor(s[k] / period) * period; start < s[k + 1]; start += period) {
      const mid = start + on / 2;
      if (gaps.some(([a, b]) => mid > a && mid < b)) continue;
      const t0 = Math.max(0, (start - s[k]) / len), t1 = Math.min(1, (start + on - s[k]) / len);
      if (t1 <= t0) continue;
      const pt = (t: number, o: number): V3 => [ax + (bx - ax) * t + n[k][0] * o, y, az + (bz - az) * t + n[k][1] * o];
      out.quad(pt(t0, d - width / 2), pt(t1, d - width / 2), pt(t1, d + width / 2), pt(t0, d + width / 2));
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Bridges

interface Deck { p: Pt[]; width: number; ys: number[]; box: [number, number, number, number] }
// Parallel bridge ways closer than this (m, edge to edge) are one bridge: the gap between them gets paved over.
const DECK_GAP = 10;

function deck(p: Pt[], width: number, ys: number[]): Deck {
  const xs = p.map((q) => q[0]), zs = p.map((q) => q[1]), m = width / 2 + 0.5;
  return { p, width, ys, box: [Math.min(...xs) - m, Math.min(...zs) - m, Math.max(...xs) + m, Math.max(...zs) + m] };
}

/** True if (x, z) lies on one of `decks` other than `self`. */
function onOtherDeck(decks: Deck[], self: Deck, x: number, z: number) {
  for (const d of decks) {
    if (d === self || x < d.box[0] || z < d.box[1] || x > d.box[2] || z > d.box[3]) continue;
    for (let i = 0; i < d.p.length - 1; i++) {
      const [ax, az] = d.p[i], [bx, bz] = d.p[i + 1], dx = bx - ax, dz = bz - az, len2 = dx * dx + dz * dz;
      const t = len2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len2)) : 0;
      if (Math.hypot(x - (ax + t * dx), z - (az + t * dz)) < d.width / 2 + 0.5) return true;
    }
  }
  return false;
}

/**
 * The sides of a bridge: a stone skirt from the deck edge down below street level (so the deck reads as a slab
 * from the water) and a low parapet on top. OSM often maps one bridge as parallel ways (road, fietspaden,
 * pavements) a few metres apart: where another deck lies within DECK_GAP, the gap is paved (added to `fill`)
 * instead of walled. Visual only: no collision.
 */
function bridgeSides(deck: Deck, decks: Deck[], fill: Builder) {
  const { p, width, ys } = deck;
  const pos: number[] = [];
  const half = width / 2, wall = 0.25, top = 0.75, bottom = -0.8;
  const quad = (a: number[], b: number[], c: number[], d: number[]) => pos.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let i = 0; i < p.length - 1; i++) {
    const [ax, az] = p[i], [bx, bz] = p[i + 1], ya = ys[i] + 0.04, yb = ys[i + 1] + 0.04;
    const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1, ux = -dz / len, uz = dx / len;
    for (const side of [-1, 1]) {
      let gap = 0;
      for (let k = 0.5; k <= DECK_GAP && !gap; k += 0.75)
        if (onOtherDeck(decks, deck, (ax + bx) / 2 + ux * side * (half + k), (az + bz) / 2 + uz * side * (half + k))) gap = k;
      if (gap) {
        // Pave from this edge to the neighbour (a little past, to overlap its edge), just below the decks' surface.
        const o0 = side * half, o1 = side * (half + gap + 0.3);
        const v = (x: number, z: number, o: number, y: number): V3 => [x + ux * o, y + 0.02, z + uz * o];
        fill.quad(v(ax, az, o0, ya), v(bx, bz, o0, yb), v(bx, bz, o1, yb), v(ax, az, o1, ya));
        continue;
      }
      const o = side * half, w = side * (half + wall);
      const ia = [ax + ux * o, az + uz * o], ib = [bx + ux * o, bz + uz * o];  // inner edge (deck edge)
      const oa = [ax + ux * w, az + uz * w], ob = [bx + ux * w, bz + uz * w];  // outer face of the parapet
      quad([oa[0], bottom, oa[1]], [ob[0], bottom, ob[1]], [ob[0], yb + top, ob[1]], [oa[0], ya + top, oa[1]]); // outer
      quad([ia[0], ya, ia[1]], [ib[0], yb, ib[1]], [ib[0], yb + top, ib[1]], [ia[0], ya + top, ia[1]]);         // inner
      quad([ia[0], ya + top, ia[1]], [ib[0], yb + top, ib[1]], [ob[0], yb + top, ob[1]], [oa[0], ya + top, oa[1]]); // cap
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

// ---------------------------------------------------------------------------------------------------------------
// Collision and surface lookup

/** Spatial grid of building footprints for collision tests. */
export class Obstacles {
  private cell = 40;
  private grid = new Map<string, { poly: Pt[]; owner: string }[]>();
  /** `owner` names the map tile the footprint came from, so `remove` can drop it when the tile unloads. */
  add(poly: Pt[], owner = '') {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of poly) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    for (let i = Math.floor(x0 / this.cell); i <= Math.floor(x1 / this.cell); i++)
      for (let j = Math.floor(z0 / this.cell); j <= Math.floor(z1 / this.cell); j++) {
        const k = `${i},${j}`;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k)!.push({ poly, owner });
      }
  }
  remove(owner: string) { removeOwner(this.grid, owner); }
  hits(x: number, z: number): boolean {
    const list = this.grid.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`);
    if (!list) return false;
    for (const { poly: p } of list) {
      let inside = false;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const [xi, zi] = p[i], [xj, zj] = p[j];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  }
}

/** Drops every grid entry of `owner` and the cells left empty. */
function removeOwner<T extends { owner: string }>(grid: Map<string, T[]>, owner: string) {
  for (const [k, list] of grid) {
    const keep = list.filter((e) => e.owner !== owner);
    if (!keep.length) grid.delete(k);
    else if (keep.length !== list.length) grid.set(k, keep);
  }
}

interface Segment {
  ax: number; az: number; bx: number; bz: number; half: number; kind: SurfaceKind; owner: string;
  cycleway: boolean;
  /** Part of a road or fietspad (not a footway): a raised pavement never pokes up through it. */
  carriage: boolean;
  /** A raised pavement: ya/yb are its top height. Otherwise ya/yb are bridge deck heights (0 off bridges). */
  kerb: boolean;
  ya: number; yb: number;
}

export interface SurfaceOpts {
  cycleway?: boolean; carriage?: boolean; kerb?: boolean;
  /** Height at each point: bridge deck rise, or the pavement top for kerbs. */
  ys?: number[];
  /** Register only the segments this accepts. */
  keep?: Keep;
}

/** A raised pavement under a point: its height there and the kerb line's direction (unit vector). */
export interface KerbHit { h: number; dx: number; dz: number }

/** Spatial grid of drawn road ribbons and pavements, to look up the surface and ground height under the bike. */
export class Surfaces {
  private cell = 40;
  private grid = new Map<string, Segment[]>();
  add(p: Pt[], width: number, kind: SurfaceKind, owner = '', o: SurfaceOpts = {}) {
    const half = width / 2, keep = o.keep ?? all;
    for (let n = 0; n < p.length - 1; n++) {
      if (!keep(n)) continue;
      const [ax, az] = p[n], [bx, bz] = p[n + 1];
      const seg: Segment = {
        ax, az, bx, bz, half, kind, owner, cycleway: !!o.cycleway, carriage: !!o.carriage, kerb: !!o.kerb,
        ya: o.ys?.[n] ?? 0, yb: o.ys?.[n + 1] ?? 0,
      };
      const x0 = Math.floor((Math.min(ax, bx) - half) / this.cell), x1 = Math.floor((Math.max(ax, bx) + half) / this.cell);
      const z0 = Math.floor((Math.min(az, bz) - half) / this.cell), z1 = Math.floor((Math.max(az, bz) + half) / this.cell);
      for (let i = x0; i <= x1; i++)
        for (let j = z0; j <= z1; j++) {
          const k = `${i},${j}`;
          if (!this.grid.has(k)) this.grid.set(k, []);
          this.grid.get(k)!.push(seg);
        }
    }
  }
  private cellAt(x: number, z: number) { return this.grid.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`); }
  /**
   * Surface at (x, z): a fietspad wins (it is drawn on top), then the nearest road or footway centreline, then a
   * raised pavement. Off everything: pavement.
   */
  at(x: number, z: number): SurfaceKind {
    const list = this.cellAt(x, z);
    if (!list) return 'paving';
    let best: Segment | undefined, bestD = Infinity, kerb: Segment | undefined;
    for (const s of list) {
      const d = dist(s, x, z);
      if (d > s.half) continue;
      if (s.kerb) { kerb = s; continue; }
      if (s.cycleway && !best?.cycleway) { best = s; bestD = d; continue; }
      if (best?.cycleway && !s.cycleway) continue;
      if (d < bestD) { best = s; bestD = d; }
    }
    return (best ?? kerb)?.kind ?? 'paving';
  }
  remove(owner: string) { removeOwner(this.grid, owner); }
  /** Ground height at (x, z): the highest bridge deck or raised pavement there, else street level (0). */
  heightAt(x: number, z: number): number {
    const list = this.cellAt(x, z);
    if (!list) return 0;
    let deck = 0, kerb = 0, carriage = false;
    for (const s of list) {
      if (!s.ya && !s.yb && !s.carriage) continue;
      const t = along(s, x, z);
      if (Math.hypot(x - (s.ax + t * (s.bx - s.ax)), z - (s.az + t * (s.bz - s.az))) > s.half) continue;
      const y = s.ya + (s.yb - s.ya) * t;
      if (s.kerb) kerb = Math.max(kerb, y);
      else { deck = Math.max(deck, y); carriage ||= s.carriage; }
    }
    return Math.max(deck, carriage ? 0 : kerb);
  }
  /** The raised pavement at (x, z), if any (not where a road or fietspad runs over it). */
  kerbAt(x: number, z: number): KerbHit | undefined {
    const list = this.cellAt(x, z);
    if (!list) return undefined;
    let hit: KerbHit | undefined;
    for (const s of list) {
      if (!s.kerb && !s.carriage) continue;
      const t = along(s, x, z);
      if (Math.hypot(x - (s.ax + t * (s.bx - s.ax)), z - (s.az + t * (s.bz - s.az))) > s.half) continue;
      if (!s.kerb) return undefined;
      const h = s.ya + (s.yb - s.ya) * t;
      if (!hit || h > hit.h) {
        const len = Math.hypot(s.bx - s.ax, s.bz - s.az) || 1;
        hit = { h, dx: (s.bx - s.ax) / len, dz: (s.bz - s.az) / len };
      }
    }
    return hit;
  }
}

/** Where (x, z) projects onto segment s, 0..1. */
function along(s: Segment, x: number, z: number) {
  const dx = s.bx - s.ax, dz = s.bz - s.az, len2 = dx * dx + dz * dz;
  return len2 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2)) : 0;
}
function dist(s: Segment, x: number, z: number) {
  const t = along(s, x, z);
  return Math.hypot(x - (s.ax + t * (s.bx - s.ax)), z - (s.az + t * (s.bz - s.az)));
}

// ---------------------------------------------------------------------------------------------------------------
// Materials: one set for every tile, so unloading a tile only frees its geometry.

// Ground layers overlap at junctions on nearly the same plane: a polygon offset per layer keeps them from z-fighting.
function groundMat(o: THREE.MeshStandardMaterialParameters, layer: number) {
  return new THREE.MeshStandardMaterial({ ...o, polygonOffset: true, polygonOffsetFactor: -layer, polygonOffsetUnits: -layer });
}
const MATS = {
  buildings: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88 }),
  unpaved: groundMat({ map: concreteTexture(), color: 0xa08e6c, roughness: 0.97 }, 1),  // gravel / sand
  asphalt: groundMat({ map: asphaltTexture(), roughness: 0.85 }, 2),
  paving: groundMat({ map: klinkerTexture(), bumpMap: klinkerTexture(), bumpScale: 1.5, roughness: 0.9 }, 3), // klinkers
  sett: groundMat({ map: settTexture(), bumpMap: settTexture(), bumpScale: 2.5, roughness: 0.75 }, 4), // worn cobbles
  bikeLanes: groundMat({ map: fietspadTexture(), roughness: 0.85 }, 5), // Dutch red asphalt fietspad
  kerbs: groundMat({ map: concreteTexture(), roughness: 0.9 }, 6),     // kerb stones and their faces
  paint: groundMat({ map: paintTexture(), alphaTest: 0.5, roughness: 0.6 }, 8),
  bridgeSides: new THREE.MeshStandardMaterial({ color: 0x8c7f72, roughness: 0.92, side: THREE.DoubleSide }), // weathered brick/stone
  water: new THREE.MeshStandardMaterial({ color: 0x2f5a73, roughness: 0.1, envMapIntensity: 2.5 }), // canal: reflects the sky
  green: new THREE.MeshStandardMaterial({ color: 0x5f9a4a, roughness: 0.95 }),
};

/** Removes a group made by `buildWorld` from the scene and frees its geometry (materials are shared). */
export function disposeWorld(group: THREE.Group) {
  group.removeFromParent();
  group.traverse((o) => { if (o instanceof THREE.Mesh && o.userData.ownGeometry) o.geometry.dispose(); });
}

// ---------------------------------------------------------------------------------------------------------------
// Streets

const ROAD_Y = 0.02, BIKE_Y = 0.03, PAINT_LIFT = 0.012;
// Raised pavements: top height, street level they ramp down to at a lowered kerb, ramp length, kerb stone width.
const KERB_H = 0.12, KERB_BASE = ROAD_Y, KERB_RAMP = 0.6, KERB_STONE = 0.15;
const SIDEWALK_W = 1.8;

interface Road {
  t: Record<string, string>; p: Pt[]; half: number; kind: SurfaceKind;
  cycleway: boolean;
  /** Road or fietspad, as opposed to a footway, path or steps. */
  carriage: boolean;
  /** A road cars use: where zebras, centre lines and shark teeth belong. */
  car: boolean;
  rank: number;
  /** A footway or cycleway crossing a road: `foot` crossings are painted (zebra), not drawn as a strip. */
  crossing?: 'foot' | 'cycle';
  /** `footway=sidewalk`: a separately mapped pavement, drawn raised. */
  sidewalk: boolean;
  /** 1 one-way along the way, -1 against it, 0 both ways. */
  oneway: number;
  ys?: number[];
  y: number;
}

const nodeKey = (q: Pt) => `${q[0].toFixed(2)},${q[1].toFixed(2)}`;
type NodeIndex = Map<string, { r: Road; i: number }[]>;

function roadOf(t: Record<string, string>, pts: Pt[]): Road | undefined {
  const width = own(ROAD_WIDTH, t.highway), p = clean(pts);
  if (!width || p.length < 2) return undefined;
  const cycleway = isCycleway(t);
  const footish = t.highway === 'footway' || t.highway === 'path' || t.highway === 'steps';
  const crossingWay = t.footway === 'crossing' || t.cycleway === 'crossing' || t.path === 'crossing' || (footish && !!t.crossing);
  const ys = isBridge(t) && t.highway !== 'steps' ? bridgeHeights(p) : undefined;
  const ow = t.oneway;
  return {
    t, p, half: width / 2, kind: surfaceOf(t), cycleway, carriage: cycleway || !footish,
    car: !cycleway && !footish && t.highway !== 'pedestrian',
    rank: own(ROAD_RANK, t.highway) ?? 0,
    crossing: crossingWay ? (cycleway ? 'cycle' : 'foot') : undefined,
    sidewalk: t.highway === 'footway' && t.footway === 'sidewalk' && !ys,
    oneway: ow === 'yes' || ow === '1' || ow === 'true' ? 1 : ow === '-1' ? -1 : 0,
    ys,
    // A bridge deck sits a few cm above the street so it covers the road and canal ribbons it starts on.
    y: (cycleway ? BIKE_Y : ROAD_Y) + (ys ? 0.02 : 0),
  };
}

/** Which sides of a road have a pavement mapped on the road itself (`sidewalk=*`, `sidewalk:left|right|both=*`). */
function sidewalkSides(t: Record<string, string>) {
  let left = false, right = false;
  if (t.sidewalk === 'both' || t.sidewalk === 'yes') left = right = true;
  else if (t.sidewalk === 'left') left = true;
  else if (t.sidewalk === 'right') right = true;
  if (t['sidewalk:both']) left = right = t['sidewalk:both'] === 'yes';
  if (t['sidewalk:left']) left = t['sidewalk:left'] === 'yes';
  if (t['sidewalk:right']) right = t['sidewalk:right'] === 'yes';
  const w = (side: string) => {
    const v = parseFloat(t[`sidewalk:${side}:width`] ?? t['sidewalk:both:width'] ?? t['sidewalk:width'] ?? '');
    return v > 0.8 && v < 5 ? v : SIDEWALK_W;
  };
  return { left: left ? w('left') : 0, right: right ? w('right') : 0 };
}

/** Unit direction of the polyline through point i (averaged over its two segments). */
function tangent(p: Pt[], i: number): Pt {
  const a = p[Math.max(0, i - 1)], b = p[Math.min(p.length - 1, i + 1)];
  const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz) || 1;
  return [dx / len, dz / len];
}

/**
 * Stretches (arc length from..to) of road `r`'s `side` (+1 right, -1 left) where its pavement must drop to street
 * level: wherever another way joins or crosses on that side, wide enough to let that way through plus a corner.
 */
function kerbCuts(r: Road, side: number, index: NodeIndex): [number, number][] {
  const s = arcs(r.p), cuts: [number, number][] = [];
  for (let i = 0; i < r.p.length; i++) {
    const [tx, tz] = tangent(r.p, i), nx = -tz, nz = tx;
    for (const { r: o, i: j } of index.get(nodeKey(r.p[i])) ?? []) {
      if (o === r || o.sidewalk) continue;
      for (const q of [o.p[j - 1], o.p[j + 1]]) {
        if (!q) continue;
        const vx = q[0] - r.p[i][0], vz = q[1] - r.p[i][1], len = Math.hypot(vx, vz) || 1;
        const lateral = (vx * nx + vz * nz) / len;
        if (Math.abs(lateral) < 0.5 || Math.sign(lateral) !== side) continue; // runs on along the road, or other side
        const g = o.half + 1.2;
        cuts.push([s[i] - g, s[i] + g]);
      }
    }
  }
  return cuts;
}

interface Layers { paving: Builder; kerbs: Builder }

/**
 * A raised pavement along `p` between right offsets `inner` (kerb on the street side) and `outer`, KERB_H high,
 * ramping down to street level inside each `cut` (a lowered kerb at a crossing or side street). `drawLowered`:
 * draw the lowered stretches as flat pavement (a separately mapped sidewalk) or leave them out (a road's own
 * pavement, whose lowered stretch is where the other street runs). Registers the top in `surfaces` as a kerb.
 */
function raisedPavement(
  p: Pt[], inner: number, outer: number, cuts: [number, number][], drawLowered: boolean, kerbBoth: boolean,
  out: Layers, surfaces: Surfaces, owner: string,
) {
  const breaks = cuts.flatMap(([a, b]) => [a - KERB_RAMP, a, b, b + KERB_RAMP]);
  const { pts, s } = resample(p, breaks);
  const h = s.map((si) => {
    let d = Infinity;
    for (const [a, b] of cuts) d = Math.min(d, Math.max(0, a - si, si - b));
    return KERB_BASE + (KERB_H - KERB_BASE) * Math.min(1, d / KERB_RAMP);
  });
  const up = (i: number) => h[i] > KERB_BASE + 1e-3;
  const keep: Keep = drawLowered ? all : (k) => up(k) || up(k + 1);
  const y = (i: number) => h[i], ground = () => 0;
  const dir = Math.sign(outer - inner);
  const stoneIn = inner + dir * KERB_STONE, stoneOut = kerbBoth ? outer - dir * KERB_STONE : outer;
  band(out.kerbs, pts, inner, stoneIn, y, keep);
  band(out.paving, pts, stoneIn, stoneOut, y, keep);
  if (kerbBoth) band(out.kerbs, pts, stoneOut, outer, y, keep);
  face(out.kerbs, pts, inner, ground, y, -dir, keep);
  face(out.kerbs, pts, outer, ground, y, dir, keep);
  if (up(0)) endCap(out.kerbs, pts, 0, inner, outer, h[0]);
  if (up(pts.length - 1)) endCap(out.kerbs, pts, 1, inner, outer, h.at(-1)!);
  if (h.some((_, i) => up(i)))
    surfaces.add(offsetLine(pts, (inner + outer) / 2), Math.abs(outer - inner), 'paving', owner, { kerb: true, ys: h, keep });
}

/** Zebra (or signal lines, or cycle-crossing blocks) where crossing way `c` passes over a road at one of its nodes. */
function crossingMarks(c: Road, index: NodeIndex, paint: Builder) {
  const t = c.t;
  const zebra = ['zebra', 'marked', 'uncontrolled'].includes(t.crossing) || t.crossing_ref === 'zebra' ||
    t['crossing:markings'] === 'zebra' || t['crossing:markings'] === 'yes';
  const signals = t.crossing === 'traffic_signals';
  if (c.crossing === 'foot' && !zebra && !signals) return;
  for (let j = 0; j < c.p.length; j++) {
    const road = (index.get(nodeKey(c.p[j])) ?? []).find(({ r }) => r !== c && r.car && !r.ys)?.r;
    if (!road) continue;
    // Paint across the road's full width, centred on the shared node, along the crossing's own direction.
    const [tx, tz] = tangent(c.p, j), [cx, cz] = c.p[j], L = road.half;
    const line: Pt[] = [[cx - tx * L, cz - tz * L], [cx + tx * L, cz + tz * L]];
    const y = road.y + PAINT_LIFT;
    if (c.crossing === 'cycle') {
      // Dutch fietsoversteek: rows of square blocks along both edges of the (red) crossing.
      for (const side of [-1, 1]) dashes(paint, line, side * (c.half + 0.3), 0.5, 0.5, 0.5, y);
    } else if (zebra) {
      const W = Math.max(4, c.half * 2 + 1);
      for (let o = -W / 2 + 0.25; o <= W / 2 - 0.25 + 1e-6; o += 1) dashes(paint, line, o, 0.5, 2 * L, 0, y);
    } else {
      const W = Math.max(3, c.half * 2 + 0.5);
      for (const side of [-1, 1]) dashes(paint, line, side * W / 2, 0.12, 0.5, 0.4, y);
    }
  }
}

/**
 * Haaientanden: at a junction with a main road (tertiary or higher), every lower side street and fietspad that
 * meets it gives way. A row of white triangles across the approach lane, points towards the approaching rider.
 */
function sharkTeeth(at: { r: Road; i: number }[], paint: Builder) {
  let major = 0, majorHalf = 0;
  for (const { r } of at) if (r.car && !r.ys) {
    if (r.rank > major) { major = r.rank; majorHalf = r.half; }
    else if (r.rank === major) majorHalf = Math.max(majorHalf, r.half);
  }
  if (major < 3) return;
  for (const { r, i } of at) {
    const yields = r.ys ? false : r.car ? r.rank < major && r.t.highway !== 'service' : r.cycleway && !r.crossing;
    if (!yields) continue;
    const n = r.p[i];
    for (const [q, travel] of [[r.p[i - 1], 1], [r.p[i + 1], -1]] as const) {
      if (!q || r.oneway === -travel) continue; // no traffic arrives from that side of a one-way
      const vx = n[0] - q[0], vz = n[1] - q[1], len = Math.hypot(vx, vz), back = majorHalf + 0.5;
      if (len < back + 1) continue;
      const ux = vx / len, uz = vz / len, rx = -uz, rz = ux;    // travel direction and its right
      const cx = n[0] - ux * back, cz = n[1] - uz * back, y = r.y + PAINT_LIFT;
      // Two-way road: only the lane arriving at the junction (on the right). Fietspad or one-way: the full width.
      const lo = r.car && !r.oneway ? 0.15 : -r.half + 0.15, hi = r.half - 0.15;
      const pitch = 0.65, count = Math.floor((hi - lo) / pitch), start = (lo + hi) / 2 - ((count - 1) * pitch) / 2;
      for (let k = 0; k < count; k++) {
        const o = start + k * pitch;
        paint.tri(
          [cx + rx * (o - 0.22), y, cz + rz * (o - 0.22)],
          [cx + rx * (o + 0.22), y, cz + rz * (o + 0.22)],
          [cx + rx * o - ux * 0.55, y, cz + rz * o - uz * 0.55],
        );
      }
    }
  }
}

/** Centre and edge lines on main roads, dashed edges on fietspaden; edge lines break where a way joins. */
function laneMarks(r: Road, paint: Builder, index: NodeIndex) {
  if (r.ys || r.crossing) return;
  const y = r.y + PAINT_LIFT;
  if (r.car && r.rank >= 3) {
    if (!r.oneway) dashes(paint, r.p, 0, 0.12, 3, 6, y);
    for (const side of [-1, 1]) dashes(paint, r.p, side * (r.half - 0.4), 0.1, 1, 1, y, kerbCuts(r, side, index));
  } else if (r.cycleway && r.half >= 1) {
    for (const side of [-1, 1]) dashes(paint, r.p, side * (r.half - 0.15), 0.1, 1, 1, y, kerbCuts(r, side, index));
  }
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * Turns OSM ways into merged meshes in one group (added to `scene`) and registers their footprints and road
 * surfaces in `obstacles` / `surfaces` under `owner`, the map tile they belong to.
 */
export function buildWorld(ways: Way[], scene: THREE.Scene, obstacles: Obstacles, surfaces: Surfaces, owner = '') {
  const group = new THREE.Group();
  const buildings: THREE.BufferGeometry[] = [];
  const L = {
    asphalt: new Builder(), paving: new Builder(), sett: new Builder(), unpaved: new Builder(),
    bikeLanes: new Builder(), kerbs: new Builder(), paint: new Builder(),
  };
  const decks: Deck[] = [];
  const water: THREE.BufferGeometry[] = [];
  const green: THREE.BufferGeometry[] = [];
  const roads: Road[] = [];

  for (const w of ways) {
    const t = w.tags;
    if (t.building && isClosed(w.pts) && isMartinitoren(t)) {
      // The tower gets its own model instead of an extruded 97 m box; its OSM footprint still collides.
      group.add(buildMartinitoren(w.pts));
      obstacles.add(w.pts, owner);
    } else if (t.building && isClosed(w.pts)) {
      const shape = new THREE.Shape(w.pts.map(([x, z]) => new THREE.Vector2(x, -z)));
      const g = new THREE.ExtrudeGeometry(shape, { depth: buildingHeight(t), bevelEnabled: false });
      g.rotateX(-Math.PI / 2);
      // Tint each building a little: brick reds, browns and cream, typical for Groningen.
      const palette = [0x8e3b2e, 0xa0522d, 0x7a4a3a, 0xc9b79c, 0x6b3a2a, 0xb5651d];
      const c = new THREE.Color(palette[Math.floor(Math.abs(w.pts[0][0] * 7 + w.pts[0][1] * 13)) % palette.length]);
      const colors = new Float32Array(g.attributes.position.count * 3);
      for (let i = 0; i < colors.length; i += 3) { colors[i] = c.r; colors[i + 1] = c.g; colors[i + 2] = c.b; }
      g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      g.deleteAttribute('uv');
      buildings.push(g);
      obstacles.add(w.pts, owner);
    } else if (own(ROAD_WIDTH, t.highway)) {
      const r = roadOf(t, w.pts);
      if (r) roads.push(r);
    } else if (t.waterway) {
      const b = new Builder(), p = clean(w.pts), half = t.waterway === 'river' ? 10 : 7;
      if (p.length > 1) band(b, p, -half, half, () => 0.01);
      const g = b.geometry();
      if (g) water.push(g);
    } else if (t.natural === 'water' && isClosed(w.pts)) {
      water.push(flatPoly(w.pts, 0.01));
    } else if ((t.leisure === 'park' || t.landuse) && isClosed(w.pts)) {
      green.push(flatPoly(w.pts, 0.005));
    }
  }

  // Which ways meet at each node: junctions decide kerb breaks, corner fills, zebras and shark teeth.
  const index: NodeIndex = new Map();
  for (const r of roads)
    r.p.forEach((q, i) => {
      const k = nodeKey(q);
      if (!index.has(k)) index.set(k, []);
      index.get(k)!.push({ r, i });
    });

  for (const r of roads) {
    const { p, half, kind, ys } = r;
    if (r.crossing === 'foot') {
      crossingMarks(r, index, L.paint); // the road runs underneath: paint only, and it rides like the road
      continue;
    }
    if (r.sidewalk) {
      // A separately mapped pavement: raised along its length, kerbs both sides, lowered where a way joins it.
      const cuts: [number, number][] = [];
      const s = arcs(p);
      p.forEach((q, i) => {
        for (const { r: o } of index.get(nodeKey(q)) ?? [])
          if (o !== r && !o.sidewalk) cuts.push([s[i] - (o.carriage ? o.half + 0.6 : 0.6), s[i] + (o.carriage ? o.half + 0.6 : 0.6)]);
      });
      raisedPavement(p, -half, half, cuts, true, true, L, surfaces, owner);
      continue;
    }
    surfaces.add(p, half * 2, kind, owner, { cycleway: r.cycleway, carriage: r.carriage, ys });
    // Fietspaden stay red whatever they are made of; other roads are textured by surface so cobbles show.
    const out = r.cycleway ? L.bikeLanes : kind === 'fietspad' || kind === 'asphalt' ? L.asphalt : kind === 'steps' ? L.paving : L[kind];
    band(out, p, -half, half, (i) => r.y + (ys?.[i] ?? 0));
    if (ys) decks.push(deck(p, half * 2, ys));
    else if (r.carriage) {
      // Round off the ends and fill the corner wedges where ways meet.
      p.forEach((q, i) => {
        if (i === 0 || i === p.length - 1 || index.get(nodeKey(q))!.length > 1) disc(out, q[0], q[1], half, r.y);
      });
    }
    if (r.crossing === 'cycle') crossingMarks(r, index, L.paint);
    laneMarks(r, L.paint, index);
    if (r.car && !ys) {
      const sw = sidewalkSides(r.t);
      for (const [side, width] of [[1, sw.right], [-1, sw.left]] as const)
        if (width) raisedPavement(p, side * half, side * (half + width), kerbCuts(r, side, index), false, false, L, surfaces, owner);
    }
  }
  for (const at of index.values()) if (at.length > 1) sharkTeeth(at, L.paint);

  const add = (src: THREE.BufferGeometry[] | Builder, mat: THREE.Material, shadows = false) => {
    let merged: THREE.BufferGeometry | undefined | null;
    if (src instanceof Builder) merged = src.geometry();
    else if (src.length) {
      const parts = src.map((g) => (g.index ? g.toNonIndexed() : g));
      merged = mergeGeometries(parts);
      for (const g of new Set([...src, ...parts])) g.dispose();
    }
    if (!merged) return;
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = shadows; m.receiveShadow = true;
    m.userData.ownGeometry = true;
    group.add(m);
  };
  add(buildings, MATS.buildings, true);
  add(L.unpaved, MATS.unpaved);
  add(L.asphalt, MATS.asphalt);
  add(L.sett, MATS.sett);
  add(L.bikeLanes, MATS.bikeLanes);
  const sides = decks.map((d) => bridgeSides(d, decks, L.paving));
  add(L.paving, MATS.paving);
  add(L.kerbs, MATS.kerbs);
  add(L.paint, MATS.paint);
  add(sides, MATS.bridgeSides, true);
  add(water, MATS.water);
  add(green, MATS.green);

  scene.add(group);
  return group;
}
