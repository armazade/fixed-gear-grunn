import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Way, Pt } from './osm';
import type { SurfaceKind } from './fixie';
import { isMartinitoren, buildMartinitoren } from './landmarks';

const ROAD_WIDTH: Record<string, number> = {
  primary: 12, secondary: 10, tertiary: 9, residential: 7, unclassified: 7,
  living_street: 6, service: 4, pedestrian: 8, cycleway: 3, footway: 2, path: 2, steps: 2,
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
  const s = [0];
  for (let i = 1; i < p.length; i++) s.push(s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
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

/** Flat polygon at height y. Shape is in (x, -z) so rotateX(-90°) maps it to the ground. */
function flatPoly(p: Pt[], y: number) {
  const g = new THREE.ShapeGeometry(new THREE.Shape(p.map(([x, z]) => new THREE.Vector2(x, -z))));
  g.deleteAttribute('uv'); // ribbons have none, and merging needs the same attributes everywhere (water mixes both)
  g.rotateX(-Math.PI / 2);
  g.translate(0, y, 0);
  return g;
}

/** A strip of quads along a polyline at height y, plus `ys[i]` at point i when given (bridge decks). */
function ribbon(p: Pt[], width: number, y: number, ys?: number[]) {
  const pos: number[] = [];
  const half = width / 2;
  for (let i = 0; i < p.length - 1; i++) {
    const [ax, az] = p[i], [bx, bz] = p[i + 1];
    const ya = y + (ys?.[i] ?? 0), yb = y + (ys?.[i + 1] ?? 0);
    const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1;
    const nx = (-dz / len) * half, nz = (dx / len) * half;
    // Wound counter-clockwise seen from above, so the strip faces up (the other way round it is culled).
    pos.push(
      ax + nx, ya, az + nz, bx + nx, yb, bz + nz, bx - nx, yb, bz - nz,
      ax + nx, ya, az + nz, bx - nx, yb, bz - nz, ax - nx, ya, az - nz,
    );
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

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
 * pavements) a few metres apart: where another deck lies within DECK_GAP, the gap is paved (pushed to `fill`)
 * instead of walled. Visual only: no collision.
 */
function bridgeSides(deck: Deck, decks: Deck[], fill: THREE.BufferGeometry[]) {
  const { p, width, ys } = deck;
  const filler: number[] = [];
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
        const v = (x: number, z: number, o: number, y: number) => [x + ux * o, y + 0.02, z + uz * o];
        const a0 = v(ax, az, o0, ya), b0 = v(bx, bz, o0, yb), a1 = v(ax, az, o1, ya), b1 = v(bx, bz, o1, yb);
        // Face up whichever side we are on (same winding as `ribbon`).
        if (side > 0) filler.push(...a0, ...b1, ...b0, ...a0, ...a1, ...b1);
        else filler.push(...a0, ...b0, ...b1, ...a0, ...b1, ...a1);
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
  if (filler.length) {
    const f = new THREE.BufferGeometry();
    f.setAttribute('position', new THREE.Float32BufferAttribute(filler, 3));
    f.computeVertexNormals();
    fill.push(f);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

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
  ax: number; az: number; bx: number; bz: number; half: number; kind: SurfaceKind; cycleway: boolean; owner: string;
  /** Deck height at a and b: non-zero only on bridges. */
  ya: number; yb: number;
}

/** Spatial grid of drawn road ribbons, to look up the surface under the bike. */
export class Surfaces {
  private cell = 40;
  private grid = new Map<string, Segment[]>();
  add(p: Pt[], width: number, kind: SurfaceKind, cycleway: boolean, owner = '', ys?: number[]) {
    const half = width / 2;
    for (let n = 0; n < p.length - 1; n++) {
      const [ax, az] = p[n], [bx, bz] = p[n + 1];
      const seg: Segment = { ax, az, bx, bz, half, kind, cycleway, owner, ya: ys?.[n] ?? 0, yb: ys?.[n + 1] ?? 0 };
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
  /** Surface at (x, z): a fietspad wins (it is drawn on top), else the nearest centreline. Off the roads: pavement. */
  at(x: number, z: number): SurfaceKind {
    const list = this.grid.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`);
    if (!list) return 'paving';
    let best: Segment | undefined, bestD = Infinity;
    for (const s of list) {
      const dx = s.bx - s.ax, dz = s.bz - s.az, len2 = dx * dx + dz * dz;
      const t = len2 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2)) : 0;
      const ex = x - (s.ax + t * dx), ez = z - (s.az + t * dz), d = Math.hypot(ex, ez);
      if (d > s.half) continue;
      if (s.cycleway && !best?.cycleway) { best = s; bestD = d; continue; }
      if (best?.cycleway && !s.cycleway) continue;
      if (d < bestD) { best = s; bestD = d; }
    }
    return best ? best.kind : 'paving';
  }
  remove(owner: string) { removeOwner(this.grid, owner); }
  /** Ground height at (x, z): the highest bridge deck there, else street level (0). */
  heightAt(x: number, z: number): number {
    const list = this.grid.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`);
    if (!list) return 0;
    let y = 0;
    for (const s of list) {
      if (!s.ya && !s.yb) continue;
      const dx = s.bx - s.ax, dz = s.bz - s.az, len2 = dx * dx + dz * dz;
      const t = len2 ? Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2)) : 0;
      if (Math.hypot(x - (s.ax + t * dx), z - (s.az + t * dz)) > s.half) continue;
      y = Math.max(y, s.ya + (s.yb - s.ya) * t);
    }
    return y;
  }
}

// One set of materials for every tile, so unloading a tile only frees its geometry.
// Road buckets overlap at junctions on the same plane: a polygon offset per bucket stops them z-fighting.
const roadMat = (color: number, layer: number, roughness = 0.92) =>
  new THREE.MeshStandardMaterial({ color, roughness, polygonOffset: true, polygonOffsetFactor: -layer, polygonOffsetUnits: -layer });
const MATS = {
  buildings: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88 }),
  unpaved: roadMat(0x9b8b6e, 1, 0.97),  // gravel / sand
  asphalt: roadMat(0x555559, 2, 0.85),
  paving: roadMat(0x7a6e66, 3, 0.9),    // klinkers: warm grey brick
  sett: roadMat(0x4e4740, 4, 0.8),      // dark, worn cobbles (polished a little by tyres)
  bikeLanes: new THREE.MeshStandardMaterial({ color: 0xa8443a, roughness: 0.85 }), // Dutch red asphalt fietspad
  bridgeSides: new THREE.MeshStandardMaterial({ color: 0x8c7f72, roughness: 0.92, side: THREE.DoubleSide }), // weathered brick/stone
  water: new THREE.MeshStandardMaterial({ color: 0x2f5a73, roughness: 0.1, envMapIntensity: 2.5 }), // canal: reflects the sky
  green: new THREE.MeshStandardMaterial({ color: 0x5f9a4a, roughness: 0.95 }),
};

/** Removes a group made by `buildWorld` from the scene and frees its geometry (materials are shared). */
export function disposeWorld(group: THREE.Group) {
  group.removeFromParent();
  group.traverse((o) => { if (o instanceof THREE.Mesh && o.userData.ownGeometry) o.geometry.dispose(); });
}

/**
 * Turns OSM ways into merged meshes in one group (added to `scene`) and registers their footprints and road
 * surfaces in `obstacles` / `surfaces` under `owner`, the map tile they belong to.
 */
export function buildWorld(ways: Way[], scene: THREE.Scene, obstacles: Obstacles, surfaces: Surfaces, owner = '') {
  const group = new THREE.Group();
  const buildings: THREE.BufferGeometry[] = [];
  const roads: Record<'asphalt' | 'paving' | 'sett' | 'unpaved', THREE.BufferGeometry[]> = { asphalt: [], paving: [], sett: [], unpaved: [] };
  const bikeLanes: THREE.BufferGeometry[] = [];
  const decks: Deck[] = [];
  const water: THREE.BufferGeometry[] = [];
  const green: THREE.BufferGeometry[] = [];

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
      const cycleway = isCycleway(t), width = ROAD_WIDTH[t.highway], kind = surfaceOf(t);
      const ys = isBridge(t) && t.highway !== 'steps' ? bridgeHeights(w.pts) : undefined;
      surfaces.add(w.pts, width, kind, cycleway, owner, ys);
      // Fietspaden stay red whatever they are made of; other roads are tinted by surface so cobbles show.
      const bucket = kind === 'fietspad' || kind === 'asphalt' ? roads.asphalt : kind === 'steps' ? roads.paving : roads[kind];
      // A bridge deck sits a few cm above the street so it covers the road and canal ribbons it starts on.
      (cycleway ? bikeLanes : bucket).push(ribbon(w.pts, width, (cycleway ? 0.03 : 0.02) + (ys ? 0.02 : 0), ys));
      if (ys) decks.push(deck(w.pts, width, ys));
    } else if (t.waterway) {
      water.push(ribbon(w.pts, t.waterway === 'river' ? 20 : 14, 0.01));
    } else if (t.natural === 'water' && isClosed(w.pts)) {
      water.push(flatPoly(w.pts, 0.01));
    } else if ((t.leisure === 'park' || t.landuse) && isClosed(w.pts)) {
      green.push(flatPoly(w.pts, 0.005));
    }
  }

  const add = (geos: THREE.BufferGeometry[], mat: THREE.Material, shadows = false) => {
    if (!geos.length) return;
    const parts = geos.map((g) => (g.index ? g.toNonIndexed() : g));
    const merged = mergeGeometries(parts);
    for (const g of new Set([...geos, ...parts])) g.dispose();
    if (!merged) return;
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = shadows; m.receiveShadow = true;
    m.userData.ownGeometry = true;
    group.add(m);
  };
  add(buildings, MATS.buildings, true);
  add(roads.unpaved, MATS.unpaved);
  add(roads.asphalt, MATS.asphalt);
  add(roads.sett, MATS.sett);
  add(bikeLanes, MATS.bikeLanes);
  const sides = decks.map((d) => bridgeSides(d, decks, roads.paving));
  add(roads.paving, MATS.paving);
  add(sides, MATS.bridgeSides, true);
  add(water, MATS.water);
  add(green, MATS.green);

  scene.add(group);
  return group;
}
