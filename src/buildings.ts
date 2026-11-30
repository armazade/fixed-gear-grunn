import * as THREE from 'three';
import type { Pt } from './osm';
import { Builder, UP, type V3 } from './geometry';
import { BAY, STOREY, SHOP_FLOOR, pickLook, tagColor, facadeMaterial, shopMaterial, farColor, roofMaterial, type Look } from './facades';
import { concreteTexture, rng } from './textures';
import type { Aerial } from './aerial';
import type { Bag } from './bag';

/**
 * Buildings: walls UV'd in bays × storeys with a shopfront ground floor where it fits, and roofs — a gable facing
 * the street on narrow canal houses, flat with a parapet on wide or tall blocks, or whatever `roof:shape` says.
 * Built per 200 m chunk in two versions: textured close by, flat-coloured boxes far away (`updateBuildingLod`).
 */

export interface BuildingInput { tags: Record<string, string>; pts: Pt[]; holes?: Pt[][] }

// ---------------------------------------------------------------------------------------------------------------
// The street next to a building: which way its front faces, and how likely its ground floor is a shop.

interface StreetSeg { ax: number; az: number; bx: number; bz: number; shop: number }

export class Streets {
  private cell = 25;
  private grid = new Map<string, StreetSeg[]>();
  add(p: Pt[], shop: number) {
    for (let i = 0; i < p.length - 1; i++) {
      const s = { ax: p[i][0], az: p[i][1], bx: p[i + 1][0], bz: p[i + 1][1], shop };
      const x0 = Math.floor(Math.min(s.ax, s.bx) / this.cell), x1 = Math.floor(Math.max(s.ax, s.bx) / this.cell);
      const z0 = Math.floor(Math.min(s.az, s.bz) / this.cell), z1 = Math.floor(Math.max(s.az, s.bz) / this.cell);
      for (let x = x0; x <= x1; x++)
        for (let z = z0; z <= z1; z++) {
          const k = `${x},${z}`;
          if (!this.grid.has(k)) this.grid.set(k, []);
          this.grid.get(k)!.push(s);
        }
    }
  }
  /** Nearest street segment within one cell's reach: its unit direction, distance and shop chance. */
  nearest(x: number, z: number) {
    let best: { dx: number; dz: number; d: number; shop: number } | undefined;
    const cx = Math.floor(x / this.cell), cz = Math.floor(z / this.cell);
    for (let i = cx - 1; i <= cx + 1; i++)
      for (let j = cz - 1; j <= cz + 1; j++)
        for (const s of this.grid.get(`${i},${j}`) ?? []) {
          const dx = s.bx - s.ax, dz = s.bz - s.az, len2 = dx * dx + dz * dz;
          if (!len2) continue;
          const t = Math.max(0, Math.min(1, ((x - s.ax) * dx + (z - s.az) * dz) / len2));
          const d = Math.hypot(x - (s.ax + t * dx), z - (s.az + t * dz));
          if (!best || d < best.d) { const l = Math.sqrt(len2); best = { dx: dx / l, dz: dz / l, d, shop: s.shop }; }
        }
    return best;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Footprint maths

/** Open ring (no repeated closing point), without repeated points. */
function openRing(p: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const q of p) {
    const last = out.at(-1);
    if (!last || Math.hypot(q[0] - last[0], q[1] - last[1]) > 0.02) out.push(q);
  }
  if (out.length > 1 && Math.hypot(out[0][0] - out.at(-1)![0], out[0][1] - out.at(-1)![1]) <= 0.02) out.pop();
  return out;
}

function signedArea(r: Pt[]) {
  let a = 0;
  for (let i = 0; i < r.length; i++) {
    const [x0, z0] = r[i], [x1, z1] = r[(i + 1) % r.length];
    a += x0 * z1 - x1 * z0;
  }
  return a / 2;
}

const dot = (p: Pt, d: Pt) => p[0] * d[0] + p[1] * d[1];

/** Oriented bounding box by trying each edge direction: `u` the long axis, `v` the short one, and their lengths. */
function obb(r: Pt[]) {
  let best = { u: [1, 0] as Pt, v: [0, 1] as Pt, lu: 0, lv: 0, area: Infinity };
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.5) continue;
    const u: Pt = [(b[0] - a[0]) / len, (b[1] - a[1]) / len], v: Pt = [-u[1], u[0]];
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const q of r) { const pu = dot(q, u), pv = dot(q, v); u0 = Math.min(u0, pu); u1 = Math.max(u1, pu); v0 = Math.min(v0, pv); v1 = Math.max(v1, pv); }
    const area = (u1 - u0) * (v1 - v0);
    if (area < best.area) best = u1 - u0 >= v1 - v0 ? { u, v, lu: u1 - u0, lv: v1 - v0, area } : { u: v, v: u, lu: v1 - v0, lv: u1 - u0, area };
  }
  return best;
}

/** The part of a ring where f(p) ≥ 0 (one Sutherland–Hodgman step). */
function clipHalf(r: Pt[], f: (p: Pt) => number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < r.length; i++) {
    const a = r[i], b = r[(i + 1) % r.length], fa = f(a), fb = f(b);
    if (fa >= 0) out.push(a);
    if ((fa >= 0) !== (fb >= 0)) { const t = fa / (fa - fb); out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]); }
  }
  return out;
}

/** Triangles covering a ring with holes. */
function triangulate(ring: Pt[], holes: Pt[][]): Pt[][] {
  const contour = ring.map(([x, z]) => new THREE.Vector2(x, z)), hs = holes.map((h) => h.map(([x, z]) => new THREE.Vector2(x, z)));
  const faces = THREE.ShapeUtils.triangulateShape(contour, hs);
  const all = [...contour, ...hs.flat()];
  return faces.map((f) => f.map((i) => [all[i].x, all[i].y] as Pt));
}

// ---------------------------------------------------------------------------------------------------------------
// Massing: heights and roof from the tags (or a seeded guess)

type Roof =
  | { kind: 'flat'; parapet: number }
  | { kind: 'gable'; w: Pt; mid: number; half: number; h: number }
  | { kind: 'pyramid'; apex: Pt; h: number };

interface Mass { ring: Pt[]; holes: Pt[][]; base: number; eave: number; roof: Roof; look: Look }

const num = (v: string | undefined) => { const x = parseFloat(v ?? ''); return x > 0 ? x : undefined; };
const GABLED = new Set(['gabled', 'hipped', 'half-hipped', 'gambrel', 'mansard', 'saltbox', 'round', 'side_hipped']);
const POINTY = new Set(['pyramidal', 'dome', 'onion', 'cone']);
const HOUSE = new Set(['yes', 'house', 'residential', 'terrace', 'apartments', 'retail', 'commercial', 'warehouse', 'detached', 'semidetached_house']);
const PITCH = Math.tan((50 * Math.PI) / 180); // canal-house roofs are steep

function seedOf(p: Pt[]) { return (Math.round(p[0][0] * 100) * 73856093) ^ (Math.round(p[0][1] * 100) * 19349663); }

function massOf(b: BuildingInput, streets: Streets, aerial?: Aerial, bag?: Bag): Mass | undefined {
  const t = b.tags, ring = openRing(b.pts), holes = (b.holes ?? []).map(openRing).filter((h) => h.length >= 3);
  if (ring.length < 3) return undefined;
  const area = Math.abs(signedArea(ring)) - holes.reduce((s, h) => s + Math.abs(signedArea(h)), 0);
  const seed = seedOf(ring), rand = rng(seed + 1);
  const cx = ring.reduce((s, q) => s + q[0], 0) / ring.length, cz = ring.reduce((s, q) => s + q[1], 0) / ring.length;
  const street = streets.nearest(cx, cz);
  const box = obb(ring);

  const base = num(t.min_height) ?? (num(t['building:min_level']) ?? 0) * STOREY;
  const levels = num(t['building:levels']), height = num(t.height);
  const small = ['garage', 'garages', 'shed', 'hut', 'carport', 'roof', 'service'].includes(t.building ?? '') || area < 25;
  // The laser-measured height of a whole building standing on the ground; a tagged `height` or a building part
  // (one piece of a building mapped in several heights) knows better.
  const real = height === undefined && !base && !t['building:part'] ? bag?.get(t) : undefined;
  if (real) coverage.measured++;
  // Without any of those: a seeded 3–4 storeys (the centre is mostly canal houses), sheds a single low storey.
  let eave = height ?? (real ? real.eave : base + (levels ?? (small ? 0.8 : 3 + (rand() < 0.45 ? 1 : 0))) * STOREY);
  const seenRoof = t['roof:colour'] ? undefined : aerial?.roof(ring);
  if (seenRoof) coverage.seenRoofs++;
  const look = pickLook(t, seed, { area, eave }, street && street.d < 30 ? street.shop : 0, seenRoof);
  if (look.shop && height === undefined && !real) eave += SHOP_FLOOR - STOREY;

  // Roof axis: across the street the house faces (so the gable end looks onto it), else across the footprint's short side.
  const facing: Pt | undefined = street && street.d < 25 ? [street.dx, street.dz] : undefined;
  const frontage = (w: Pt) => { let lo = Infinity, hi = -Infinity; for (const q of ring) { const d = dot(q, w); lo = Math.min(lo, d); hi = Math.max(hi, d); } return { lo, hi }; };
  const front = facing && frontage(facing);
  const narrow = !!front && front.hi - front.lo <= 9.5;
  const shape = t['roof:shape'];
  let roof: Roof;
  if (holes.length || shape === 'flat' || shape === 'skillion') roof = { kind: 'flat', parapet: small ? 0 : 0.5 };
  else if (shape && POINTY.has(shape)) {
    const h = num(t['roof:height']) ?? Math.min(25, Math.max(1.5, box.lu * 0.75));
    roof = { kind: 'pyramid', apex: [cx, cz], h };
  } else if (real && !shape && !real.ridge) roof = { kind: 'flat', parapet: small ? 0 : eave - base > 7 ? 0.6 : 0.3 };
  else if ((shape && GABLED.has(shape)) || (real?.ridge && !shape && box.lv >= 3) || (!real && !shape && narrow && box.lv >= 3 && eave - base <= 16 && area < 400 &&
    HOUSE.has(t.building ?? 'yes') && look.style !== 'modern' && look.style !== 'plain')) {
    const w = narrow ? facing! : box.v, { lo, hi } = frontage(w), half = (hi - lo) / 2;
    const lv = num(t['roof:levels']);
    // A measured ridge, though never steeper than 65°: on a wide block the ridge is that of a smaller roof on top.
    const h = num(t['roof:height']) ?? (real?.ridge ? Math.min(real.ridge, half * 2.15) : lv ? lv * 2.6 : Math.min(7, Math.max(1.5, half * PITCH)));
    roof = { kind: 'gable', w, mid: (lo + hi) / 2, half, h };
  } else roof = { kind: 'flat', parapet: small ? 0 : eave - base > 7 ? 0.6 : 0.3 };
  // A measured pitched roof drawn flat after all (a courtyard block): the walls go up to the middle of the pitch.
  if (real?.ridge && roof.kind === 'flat') eave += real.ridge / 2;
  // A tagged total height includes the roof.
  if (height !== undefined && roof.kind !== 'flat') eave = Math.max(base + 2.5, height - roof.h);
  if (eave <= base + 0.5) eave = base + 2.5;
  return { ring, holes, base, eave, roof, look };
}

/** Height of the roof surface (or wall top) above point p. */
function topAt(m: Mass, p: Pt) {
  const r = m.roof;
  if (r.kind === 'gable') return m.eave + r.h * Math.max(0, 1 - Math.abs(dot(p, r.w) - r.mid) / r.half);
  if (r.kind === 'flat') return m.eave + r.parapet;
  return m.eave;
}

// ---------------------------------------------------------------------------------------------------------------
// Meshing

const farMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 });
const flatRoofMaterial = new THREE.MeshStandardMaterial({ map: concreteTexture(), vertexColors: true, roughness: 0.95 });
const FLAT_ROOF: V3 = [0.36, 0.36, 0.38];

interface Out { near: Map<THREE.Material, Builder>; far: Builder }
function nearOf(o: Out, m: THREE.Material) {
  let b = o.near.get(m);
  if (!b) o.near.set(m, b = new Builder(true));
  return b;
}
const rgbOf = (c: THREE.Color): V3 => [c.r, c.g, c.b];

function walls(m: Mass, o: Out) {
  const { look } = m, wall = nearOf(o, facadeMaterial(look.style)), shop = look.shop && nearOf(o, shopMaterial(look.shop));
  wall.color = rgbOf(look.tint);
  if (shop) shop.color = rgbOf(look.tint.clone().lerp(new THREE.Color(1, 1, 1), 0.6));
  o.far.color = rgbOf(farColor(look.style).multiply(look.tint));
  const gable = m.roof.kind === 'gable' ? m.roof : undefined;
  const parapet = m.roof.kind === 'flat' ? m.roof.parapet : 0;
  const rings = [m.ring, ...m.holes];
  rings.forEach((ring, ri) => {
    // Outward = away from the solid: the right normal on a clockwise outer ring (see `signedArea`), flipped for holes.
    const out = (signedArea(ring) > 0 ? -1 : 1) * (ri ? -1 : 1);
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.05) continue;
      const n: V3 = [(-(b[1] - a[1]) / len) * out, 0, ((b[0] - a[0]) / len) * out];
      const bays = Math.max(1, Math.round(len / BAY));
      // Split the edge where it crosses the ridge line, so the wall top follows the gable exactly.
      const ts = [0];
      if (gable) {
        const fa = dot(a, gable.w) - gable.mid, fb = dot(b, gable.w) - gable.mid;
        if (fa * fb < 0) ts.push(fa / (fa - fb));
      }
      ts.push(1);
      for (let k = 0; k < ts.length - 1; k++) {
        const P: Pt = [a[0] + (b[0] - a[0]) * ts[k], a[1] + (b[1] - a[1]) * ts[k]];
        const Q: Pt = [a[0] + (b[0] - a[0]) * ts[k + 1], a[1] + (b[1] - a[1]) * ts[k + 1]];
        const uP = ts[k] * bays, uQ = ts[k + 1] * bays, tP = topAt(m, P), tQ = topAt(m, Q);
        const quad = (to: Builder, y0: number, tp: number, tq: number, v0: number, scale: number) =>
          to.quad([P[0], y0, P[1]], [Q[0], y0, Q[1]], [Q[0], tq, Q[1]], [P[0], tp, P[1]], n,
            [uP, (y0 - v0) / scale], [uQ, (y0 - v0) / scale], [uQ, (tq - v0) / scale], [uP, (tp - v0) / scale]);
        let y0 = m.base;
        if (shop && !ri && m.base === 0) {
          quad(shop, 0, SHOP_FLOOR, SHOP_FLOOR, 0, SHOP_FLOOR);
          y0 = SHOP_FLOOR;
        }
        if (tP > y0 || tQ > y0) quad(wall, y0, Math.max(tP, y0), Math.max(tQ, y0), y0, STOREY);
        if (parapet) {
          // Inner face of the parapet, so a flat roof never shows through it from above.
          const e = m.eave, inn: V3 = [-n[0], 0, -n[2]];
          wall.quad([P[0], e, P[1]], [Q[0], e, Q[1]], [Q[0], tQ, Q[1]], [P[0], tP, P[1]], inn,
            [uP, 0], [uQ, 0], [uQ, parapet / STOREY], [uP, parapet / STOREY]);
        }
        o.far.quad([P[0], m.base, P[1]], [Q[0], m.base, Q[1]], [Q[0], tQ, Q[1]], [P[0], tP, P[1]], n);
      }
    }
  });
}

function roof(m: Mass, o: Out) {
  const r = m.roof;
  // A flat roof is grey roofing felt unless its colour or material is tagged.
  const flat: V3 = m.look.roofTagged ? rgbOf(m.look.roofTint) : FLAT_ROOF;
  o.far.color = r.kind === 'flat' ? flat : rgbOf(m.look.roofTint);
  if (r.kind === 'flat') {
    const near = nearOf(o, flatRoofMaterial);
    near.color = flat;
    for (const [a, b, c] of triangulate(m.ring, m.holes))
      for (const to of [near, o.far]) to.tri([a[0], m.eave, a[1]], [b[0], m.eave, b[1]], [c[0], m.eave, c[1]]);
  } else if (r.kind === 'gable') {
    const near = nearOf(o, roofMaterial());
    near.color = rgbOf(m.look.roofTint);
    const along: Pt = [-r.w[1], r.w[0]], slope = Math.hypot(1, r.h / r.half);
    for (const side of [1, -1]) {
      const half = clipHalf(m.ring, (p) => side * (dot(p, r.w) - r.mid));
      if (half.length < 3) continue;
      for (const tri of triangulate(half, [])) {
        const v = tri.map((p): V3 => [p[0], topAt(m, p), p[1]]);
        const uv = tri.map((p): Pt => [dot(p, along), (r.half - Math.abs(dot(p, r.w) - r.mid)) * slope]);
        near.tri(v[0], v[1], v[2], UP, uv[0], uv[1], uv[2]);
        o.far.tri(v[0], v[1], v[2]);
      }
    }
  } else {
    const near = nearOf(o, roofMaterial());
    near.color = rgbOf(m.look.roofTint);
    const apex: V3 = [r.apex[0], m.eave + r.h, r.apex[1]];
    for (let i = 0; i < m.ring.length; i++) {
      const a = m.ring[i], b = m.ring[(i + 1) % m.ring.length], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const A: V3 = [a[0], m.eave, a[1]], B: V3 = [b[0], m.eave, b[1]];
      const slant = Math.hypot(r.h, Math.hypot(r.apex[0] - (a[0] + b[0]) / 2, r.apex[1] - (a[1] + b[1]) / 2));
      near.tri(A, B, apex, UP, [0, 0], [len, 0], [len / 2, slant]);
      o.far.tri(A, B, apex);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Chunks and LOD

const CHUNK = 200;          // m
const NEAR = 300, HYST = 20; // textured within NEAR of a chunk (± HYST so the border doesn't flicker)

interface Chunk { x0: number; z0: number; x1: number; z1: number; near: THREE.Group; far?: THREE.Mesh; isNear: boolean }
const chunks = new Set<Chunk>();

/** Swaps chunks between textured and far versions around (x, z). Cheap: call every frame. */
export function updateBuildingLod(x: number, z: number) {
  for (const c of chunks) {
    const d = Math.hypot(Math.max(c.x0 - x, 0, x - c.x1), Math.max(c.z0 - z, 0, z - c.z1));
    const near = c.isNear ? d < NEAR + HYST : d < NEAR - HYST;
    if (near === c.isNear) continue;
    c.isNear = near;
    c.near.visible = near;
    if (c.far) c.far.visible = !near;
  }
}

/** Forgets the LOD chunks inside `group` (its tile is being unloaded). */
export function forgetBuildingLod(group: THREE.Object3D) {
  group.traverse((o) => { if (o.userData.lodChunk) chunks.delete(o.userData.lodChunk); });
}

// How many of the buildings built so far carry each appearance tag (all tiles together), for `logCoverage`.
const COVERAGE_TAGS = ['building:colour', 'roof:colour', 'building:material', 'roof:material', 'roof:shape', 'building:levels', 'height'];
const coverage = { buildings: 0, seenRoofs: 0, measured: 0, unreadable: new Set<string>(), tags: Object.fromEntries(COVERAGE_TAGS.map((k) => [k, 0])) };

function countCoverage(t: Record<string, string>) {
  coverage.buildings++;
  for (const k of COVERAGE_TAGS) if (t[k]) coverage.tags[k]++;
  for (const k of ['building:colour', 'roof:colour']) if (t[k] && !tagColor(t[k])) coverage.unreadable.add(t[k]);
}

/** One console line: the share of buildings with real appearance tags, the rest being seeded guesses. */
function logCoverage() {
  const n = coverage.buildings;
  if (!n) return;
  const parts = COVERAGE_TAGS.map((k) => `${k} ${coverage.tags[k]} (${((100 * coverage.tags[k]) / n).toFixed(1)}%)`);
  console.info(`OSM appearance tags on ${n} buildings: ${parts.join(', ')}`);
  console.info(`Height and roof type from 3DBAG: ${coverage.measured} buildings (${((100 * coverage.measured) / n).toFixed(1)}%)`);
  console.info(`Roof colour from the aerial photo: ${coverage.seenRoofs} buildings (${((100 * coverage.seenRoofs) / n).toFixed(1)}%)`);
  if (coverage.unreadable.size) console.info('Colour tags not understood:', [...coverage.unreadable].join(', '));
}

/** Builds every building into per-chunk near/far meshes under `group`. */
export function buildBuildings(list: BuildingInput[], streets: Streets, group: THREE.Group, aerial?: Aerial, bag?: Bag) {
  const byChunk = new Map<string, { ix: number; iz: number; out: Out }>();
  for (const b of list) countCoverage(b.tags);
  for (const b of list) {
    const m = massOf(b, streets, aerial, bag);
    if (!m) continue;
    const ix = Math.floor(m.ring[0][0] / CHUNK), iz = Math.floor(m.ring[0][1] / CHUNK), k = `${ix},${iz}`;
    if (!byChunk.has(k)) byChunk.set(k, { ix, iz, out: { near: new Map(), far: new Builder(true) } });
    const { out } = byChunk.get(k)!;
    walls(m, out);
    roof(m, out);
  }
  logCoverage();
  for (const { ix, iz, out } of byChunk.values()) {
    const near = new THREE.Group();
    for (const [mat, b] of out.near) {
      const g = b.geometry();
      if (!g) continue;
      const mesh = new THREE.Mesh(g, mat);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.userData.ownGeometry = true;
      near.add(mesh);
    }
    const fg = out.far.geometry();
    const far = fg ? new THREE.Mesh(fg, farMaterial) : undefined;
    if (far) far.userData.ownGeometry = true;
    near.visible = false; // until the first `updateBuildingLod`
    const chunk: Chunk = { x0: ix * CHUNK - 30, z0: iz * CHUNK - 30, x1: (ix + 1) * CHUNK + 30, z1: (iz + 1) * CHUNK + 30, near, far, isNear: false };
    near.userData.lodChunk = chunk;
    chunks.add(chunk);
    group.add(near);
    if (far) group.add(far);
  }
}
