import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Way, Pt } from './osm';
import type { SurfaceKind } from './fixie';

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
const isCycleway = (tags: Record<string, string>) =>
  tags.highway === 'cycleway' || (tags.highway === 'path' && tags.bicycle === 'designated');

/** What a highway way rides like, from its road type and `surface` tag. */
export function surfaceOf(tags: Record<string, string>): SurfaceKind {
  if (tags.highway === 'steps') return 'steps';
  const kind = own(SURFACE_TAG, tags.surface) ?? (isCycleway(tags) ? 'asphalt' : own(SURFACE_DEFAULT, tags.highway)) ?? 'asphalt';
  return kind === 'asphalt' && isCycleway(tags) ? 'fietspad' : kind;
}

function isClosed(p: Pt[]) { return p.length > 3 && p[0][0] === p.at(-1)![0] && p[0][1] === p.at(-1)![1]; }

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
  g.rotateX(-Math.PI / 2);
  g.translate(0, y, 0);
  return g;
}

/** A flat strip of quads along a polyline. */
function ribbon(p: Pt[], width: number, y: number) {
  const pos: number[] = [];
  const half = width / 2;
  for (let i = 0; i < p.length - 1; i++) {
    const [ax, az] = p[i], [bx, bz] = p[i + 1];
    const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz) || 1;
    const nx = (-dz / len) * half, nz = (dx / len) * half;
    pos.push(
      ax + nx, y, az + nz, bx - nx, y, bz - nz, bx + nx, y, bz + nz,
      ax + nx, y, az + nz, ax - nx, y, az - nz, bx - nx, y, bz - nz,
    );
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** Spatial grid of building footprints for collision tests. */
export class Obstacles {
  private cell = 40;
  private grid = new Map<string, Pt[][]>();
  add(poly: Pt[]) {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const [x, z] of poly) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
    for (let i = Math.floor(x0 / this.cell); i <= Math.floor(x1 / this.cell); i++)
      for (let j = Math.floor(z0 / this.cell); j <= Math.floor(z1 / this.cell); j++) {
        const k = `${i},${j}`;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k)!.push(poly);
      }
  }
  hits(x: number, z: number): boolean {
    const list = this.grid.get(`${Math.floor(x / this.cell)},${Math.floor(z / this.cell)}`);
    if (!list) return false;
    for (const p of list) {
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

interface Segment { ax: number; az: number; bx: number; bz: number; half: number; kind: SurfaceKind; cycleway: boolean }

/** Spatial grid of drawn road ribbons, to look up the surface under the bike. */
export class Surfaces {
  private cell = 40;
  private grid = new Map<string, Segment[]>();
  add(p: Pt[], width: number, kind: SurfaceKind, cycleway: boolean) {
    const half = width / 2;
    for (let n = 0; n < p.length - 1; n++) {
      const [ax, az] = p[n], [bx, bz] = p[n + 1];
      const seg: Segment = { ax, az, bx, bz, half, kind, cycleway };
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
}

export function buildWorld(ways: Way[], scene: THREE.Scene) {
  const buildings: THREE.BufferGeometry[] = [];
  const roads: Record<'asphalt' | 'paving' | 'sett' | 'unpaved', THREE.BufferGeometry[]> = { asphalt: [], paving: [], sett: [], unpaved: [] };
  const bikeLanes: THREE.BufferGeometry[] = [];
  const water: THREE.BufferGeometry[] = [];
  const green: THREE.BufferGeometry[] = [];
  const obstacles = new Obstacles();
  const surfaces = new Surfaces();

  for (const w of ways) {
    const t = w.tags;
    if (t.building && isClosed(w.pts)) {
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
      obstacles.add(w.pts);
    } else if (own(ROAD_WIDTH, t.highway)) {
      const cycleway = isCycleway(t), width = ROAD_WIDTH[t.highway], kind = surfaceOf(t);
      surfaces.add(w.pts, width, kind, cycleway);
      // Fietspaden stay red whatever they are made of; other roads are tinted by surface so cobbles show.
      const bucket = kind === 'fietspad' || kind === 'asphalt' ? roads.asphalt : kind === 'steps' ? roads.paving : roads[kind];
      (cycleway ? bikeLanes : bucket).push(ribbon(w.pts, width, cycleway ? 0.03 : 0.02));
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
    const merged = mergeGeometries(geos.map((g) => (g.index ? g.toNonIndexed() : g)));
    if (!merged) return;
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = shadows; m.receiveShadow = true;
    scene.add(m);
  };
  add(buildings, new THREE.MeshLambertMaterial({ vertexColors: true }), true);
  // Road buckets overlap at junctions on the same plane: a polygon offset per bucket stops them z-fighting.
  const roadMat = (color: number, layer: number) =>
    new THREE.MeshLambertMaterial({ color, polygonOffset: true, polygonOffsetFactor: -layer, polygonOffsetUnits: -layer });
  add(roads.unpaved, roadMat(0x9b8b6e, 1)); // gravel / sand
  add(roads.asphalt, roadMat(0x555559, 2));
  add(roads.paving, roadMat(0x7a6e66, 3));  // klinkers: warm grey brick
  add(roads.sett, roadMat(0x4e4740, 4));    // dark, worn cobbles
  add(bikeLanes, new THREE.MeshLambertMaterial({ color: 0xa8443a })); // Dutch red asphalt fietspad
  add(water, new THREE.MeshLambertMaterial({ color: 0x3d6f8f }));
  add(green, new THREE.MeshLambertMaterial({ color: 0x5f9a4a }));

  return { obstacles, surfaces };
}
