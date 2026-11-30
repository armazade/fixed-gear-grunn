import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Way, Pt } from './osm';
import { isCycleway, roadWidth } from './world';

type Kind = 'cyclist' | 'car' | 'bus' | 'pedestrian';
type Net = 'cycle' | 'car' | 'foot';

/** One OSM way as part of one network. A residential street is in all three: cars, bikes and people use it. */
interface Path {
  pts: Pt[]; seg: number[]; width: number; owner: string; net: Net;
  /** Direction vehicles may travel: 1 along the way, -1 against it, 0 both. */
  oneway: number;
  /** Direction bikes may travel; Dutch one-way streets are mostly two-way for bikes (`oneway:bicycle=no`). */
  onewayBike: number;
  /** Main road: where buses spawn, and which they prefer at junctions. */
  main: boolean;
  /** Relative chance of spawning here: cyclists mostly on fietspaden, pedestrians mostly on footways. */
  weight: number;
}

const KINDS: Record<Kind, {
  net: Net; count: number; speed: [number, number]; accel: number; length: number; width: number;
}> = {
  // Count is how many live around the rider; speeds in m/s. Cyclists ≈15–21 km/h, just below the player's cruise,
  // so you can overtake them.
  cyclist: { net: 'cycle', count: 26, speed: [4.2, 5.8], accel: 1.2, length: 1.8, width: 0.6 },
  car: { net: 'car', count: 12, speed: [7, 9], accel: 1.8, length: 4.3, width: 1.9 },   // 25–32 km/h: a 30 zone
  bus: { net: 'car', count: 3, speed: [6.5, 8], accel: 1, length: 12, width: 2.6 },
  pedestrian: { net: 'foot', count: 34, speed: [1.1, 1.6], accel: 2, length: 0.5, width: 0.6 },
};
// Agents appear this far (m) from the rider, out of the close field of view, and vanish beyond DESPAWN.
const SPAWN_MIN = 90, SPAWN_MAX = 260, DESPAWN = 320;
// Right after a map loads the streets are empty: fill them nearer than SPAWN_MIN once.
const FIRST_FILL_MIN = 25;

const CAR_ROADS = new Set(['primary', 'secondary', 'tertiary', 'residential', 'unclassified', 'living_street']);
const MAIN_ROADS = new Set(['primary', 'secondary', 'tertiary']);
const BIKE_ROADS = new Set(['residential', 'unclassified', 'living_street', 'tertiary', 'secondary']);
const FOOT_ROADS = new Set(['footway', 'pedestrian', 'path', 'steps', 'living_street', 'residential', 'unclassified']);

const onewayOf = (v: string | undefined) => (v === 'yes' || v === '1' || v === 'true' ? 1 : v === '-1' ? -1 : 0);
const no = (v: string | undefined) => v === 'no' || v === 'private';

/** The networks an OSM way belongs to, with their per-network settings. */
function pathsOf(w: Way, owner: string): Path[] {
  const t = w.tags, width = roadWidth(t);
  if (!width || w.pts.length < 2 || no(t.access)) return [];
  const seg: number[] = [];
  for (let i = 0; i < w.pts.length - 1; i++) seg.push(Math.hypot(w.pts[i + 1][0] - w.pts[i][0], w.pts[i + 1][1] - w.pts[i][1]));
  const base = { pts: w.pts, seg, width, owner, main: MAIN_ROADS.has(t.highway) };
  const oneway = onewayOf(t.oneway), out: Path[] = [];
  if (CAR_ROADS.has(t.highway) && !no(t.motor_vehicle) && !no(t.motorcar))
    out.push({ ...base, net: 'car', oneway, onewayBike: oneway, weight: 1 });
  const cycle = isCycleway(t);
  if ((cycle || BIKE_ROADS.has(t.highway)) && !no(t.bicycle)) {
    // On a fietspad, `oneway` is for bikes; on a road, only an explicit `oneway:bicycle` binds them.
    const bike = t['oneway:bicycle'] !== undefined ? onewayOf(t['oneway:bicycle']) : cycle ? oneway : 0;
    out.push({ ...base, net: 'cycle', oneway: bike, onewayBike: bike, weight: cycle ? 5 : 1 });
  }
  if (FOOT_ROADS.has(t.highway) && !no(t.foot))
    out.push({ ...base, net: 'foot', oneway: 0, onewayBike: 0, weight: t.highway === 'footway' || t.highway === 'pedestrian' ? 4 : 1 });
  return out;
}

interface Agent {
  kind: Kind; path: Path; seg: number; dir: 1 | -1;
  /** Metres travelled along the current segment, from the end the agent started at. */
  t: number;
  v: number; maxV: number;
  /** Sideways offset to the right of travel (m): drive on the right, walk along the edge. */
  offset: number;
  x: number; z: number; fx: number; fz: number;
  /** Smoothed pose for drawing, so corners and lane offsets do not snap. */
  rx: number; rz: number; heading: number;
  phase: number;
  color: number;
  /** Stranded at a one-way dead end: removed on the next update. */
  done: boolean;
}

const _m = new THREE.Matrix4(), _c = new THREE.Color();

// --------------------------------------------------------------------------------------------------------------
// Low-poly models, all facing -z like the player's bike. Each has a part tinted per agent (paint, clothes) and a
// fixed-colour part (tyres, glass, skin), drawn as two instanced meshes that share the same matrices.

function part(w: number, h: number, d: number, x: number, y: number, z: number, color?: number) {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  g.deleteAttribute('uv');
  g.translate(x, y, z);
  if (color !== undefined) paint(g, color);
  return g;
}
function ball(r: number, x: number, y: number, z: number, color: number) {
  const g = new THREE.IcosahedronGeometry(r, 1);
  g.deleteAttribute('uv');
  g.translate(x, y, z);
  return paint(g, color);
}
function paint(g: THREE.BufferGeometry, color: number) {
  const c = new THREE.Color(color), a = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < a.length; i += 3) { a[i] = c.r; a[i + 1] = c.g; a[i + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return g;
}
const merge = (gs: THREE.BufferGeometry[]) => { const m = mergeGeometries(gs)!; gs.forEach((g) => g.dispose()); return m; };

const TYRE = 0x1b1b1b, GLASS = 0x1c2630, SKIN = [0xe6c2a0, 0xc99a78, 0x8d5a3b, 0xf1d3b8], JEANS = 0x2b3550;

function models(): Record<Kind, { tint: THREE.BufferGeometry; fixed: THREE.BufferGeometry; colors: number[] }> {
  const wheels = (x: number, z: number, r: number, w: number) =>
    [[-x, -z], [x, -z], [-x, z], [x, z]].map(([px, pz]) => part(w, r * 2, r * 2, px, r, pz, TYRE));
  return {
    car: {
      tint: merge([part(1.8, 0.75, 4.2, 0, 0.62, 0), part(1.6, 0.55, 2.1, 0, 1.25, 0.2)]),
      fixed: merge([part(1.64, 0.4, 2.14, 0, 1.22, 0.2, GLASS), ...wheels(0.82, 1.35, 0.32, 0.26)]),
      colors: [0xf2f2f0, 0xb8bcc0, 0x1d1f22, 0x24395e, 0x9c2a26, 0x5b6066, 0x7e8d74],
    },
    bus: {
      tint: part(2.55, 2.6, 12, 0, 1.6, 0),
      fixed: merge([
        part(2.57, 1.05, 11.2, 0, 2.15, 0.2, GLASS), part(2.57, 1.6, 0.06, 0, 1.75, -6.0, GLASS),
        part(2.3, 0.2, 10, 0, 3.0, 0, 0xd8d8d8), ...wheels(1.1, 3.8, 0.5, 0.35),
      ]),
      colors: [0x2b6cb0, 0xd9d9d9, 0x3f8f5a],
    },
    cyclist: {
      tint: merge([part(0.38, 0.58, 0.26, 0, 1.36, 0.12), part(0.12, 0.4, 0.5, -0.2, 1.3, -0.12), part(0.12, 0.4, 0.5, 0.2, 1.3, -0.12)]),
      fixed: merge([
        part(0.05, 0.68, 0.68, 0, 0.34, -0.55, TYRE), part(0.05, 0.68, 0.68, 0, 0.34, 0.55, TYRE),
        part(0.05, 0.06, 1.0, 0, 0.62, 0, 0x30353a), part(0.5, 0.04, 0.04, 0, 1.05, -0.4, 0x30353a),
        part(0.32, 0.55, 0.18, 0, 0.88, 0.05, JEANS), ball(0.12, 0, 1.8, 0.1, SKIN[0]),
      ]),
      colors: [0x1f2a44, 0x8a2f2f, 0x2f6b4f, 0xd9a43a, 0x6b6b6b, 0x3a6fa8, 0xe0e0e0, 0x111111],
    },
    pedestrian: {
      tint: merge([part(0.42, 0.62, 0.26, 0, 1.15, 0), part(0.1, 0.55, 0.12, -0.27, 1.12, 0), part(0.1, 0.55, 0.12, 0.27, 1.12, 0)]),
      fixed: merge([part(0.16, 0.84, 0.18, -0.1, 0.42, 0, JEANS), part(0.16, 0.84, 0.18, 0.1, 0.42, 0, JEANS), ball(0.11, 0, 1.6, 0, SKIN[1])]),
      colors: [0x1f2a44, 0x8a2f2f, 0x2f6b4f, 0xd9a43a, 0x6b6b6b, 0xb05a85, 0xe0e0e0, 0x111111, 0x7a5a3a],
    },
  };
}

/** Instanced meshes for one agent kind. */
class Crowd {
  readonly tint: THREE.InstancedMesh;
  readonly fixed: THREE.InstancedMesh;
  constructor(scene: THREE.Scene, m: { tint: THREE.BufferGeometry; fixed: THREE.BufferGeometry }, max: number) {
    this.tint = new THREE.InstancedMesh(m.tint, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6 }), max);
    this.fixed = new THREE.InstancedMesh(m.fixed, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7 }), max);
    for (const mesh of [this.tint, this.fixed]) {
      mesh.castShadow = true;
      mesh.frustumCulled = false; // instances spread over 600 m: the geometry's own bounds say nothing about them
      mesh.count = 0;
      scene.add(mesh);
    }
  }
}

/**
 * Other road users on the OSM network: cyclists on the fietspaden (and quiet streets), cars and buses on the
 * roads, pedestrians on footways and pavements. They spawn out of sight around the rider, follow the ways,
 * pick a random turn at junctions, keep their distance from whoever is ahead (the player included) and vanish
 * once far behind. Crossing traffic is not resolved: agents at a junction pass through each other.
 */
export class Traffic {
  private nets: Record<Net, Path[]> = { car: [], cycle: [], foot: [] };
  /** Junctions: every way point, by position, with the paths through it. OSM ways that meet share the node. */
  private nodes: Record<Net, Map<string, { path: Path; idx: number }[]>> = { car: new Map(), cycle: new Map(), foot: new Map() };
  private agents: Record<Kind, Agent[]> = { cyclist: [], car: [], bus: [], pedestrian: [] };
  private crowds: Record<Kind, Crowd>;
  private colors: Record<Kind, number[]>;
  private firstFill = true;

  constructor(scene: THREE.Scene, private heightAt: (x: number, z: number) => number) {
    const m = models();
    this.crowds = {
      cyclist: new Crowd(scene, m.cyclist, KINDS.cyclist.count),
      car: new Crowd(scene, m.car, KINDS.car.count),
      bus: new Crowd(scene, m.bus, KINDS.bus.count),
      pedestrian: new Crowd(scene, m.pedestrian, KINDS.pedestrian.count),
    };
    this.colors = { cyclist: m.cyclist.colors, car: m.car.colors, bus: m.bus.colors, pedestrian: m.pedestrian.colors };
  }

  /** Adds the ways of one map tile to the networks. */
  add(ways: Way[], owner: string) {
    for (const w of ways)
      for (const p of pathsOf(w, owner)) {
        this.nets[p.net].push(p);
        const nodes = this.nodes[p.net];
        p.pts.forEach(([x, z], idx) => {
          const k = `${x.toFixed(2)},${z.toFixed(2)}`;
          const list = nodes.get(k);
          if (list) list.push({ path: p, idx }); else nodes.set(k, [{ path: p, idx }]);
        });
      }
    this.firstFill = true;
  }

  /** Drops a tile's ways, and the agents on them. */
  remove(owner: string) {
    for (const net of Object.keys(this.nets) as Net[]) {
      this.nets[net] = this.nets[net].filter((p) => p.owner !== owner);
      for (const [k, list] of this.nodes[net]) {
        const keep = list.filter((e) => e.path.owner !== owner);
        if (!keep.length) this.nodes[net].delete(k); else if (keep.length !== list.length) this.nodes[net].set(k, keep);
      }
    }
    for (const kind of Object.keys(this.agents) as Kind[])
      this.agents[kind] = this.agents[kind].filter((a) => a.path.owner !== owner);
  }

  /** True if (x, z) is inside any road user's footprint. */
  hits(x: number, z: number): boolean {
    for (const kind of Object.keys(this.agents) as Kind[]) {
      const k = KINDS[kind], reach = k.length / 2 + 0.5;
      for (const a of this.agents[kind]) {
        const dx = x - a.rx, dz = z - a.rz;
        if (Math.abs(dx) > reach || Math.abs(dz) > reach) continue;
        const fx = -Math.sin(a.heading), fz = -Math.cos(a.heading);
        if (Math.abs(dx * fx + dz * fz) < k.length / 2 && Math.abs(dx * -fz + dz * fx) < k.width / 2) return true;
      }
    }
    return false;
  }

  update(dt: number, player: { x: number; z: number }) {
    const all: Agent[] = [];
    for (const kind of Object.keys(this.agents) as Kind[]) {
      const list = this.agents[kind];
      for (let i = list.length - 1; i >= 0; i--)
        if (list[i].done || Math.hypot(list[i].x - player.x, list[i].z - player.z) > DESPAWN) list.splice(i, 1);
      for (let tries = 0; tries < 6 && list.length < KINDS[kind].count; tries++) this.spawn(kind, player);
      all.push(...list);
    }
    if (all.length) this.firstFill = false;

    for (const a of all) this.drive(a, dt, all, player);

    for (const kind of Object.keys(this.agents) as Kind[]) {
      const list = this.agents[kind], crowd = this.crowds[kind];
      list.forEach((a, i) => {
        // Walkers bob a little with each step.
        const bob = kind === 'pedestrian' ? Math.abs(Math.sin(a.phase)) * 0.04 : 0;
        _m.makeRotationY(a.heading).setPosition(a.rx, this.heightAt(a.rx, a.rz) + bob, a.rz);
        crowd.tint.setMatrixAt(i, _m);
        crowd.fixed.setMatrixAt(i, _m);
        crowd.tint.setColorAt(i, _c.setHex(a.color)); // per frame: despawns shift the instance slots
      });
      crowd.tint.count = crowd.fixed.count = list.length;
      crowd.tint.instanceMatrix.needsUpdate = crowd.fixed.instanceMatrix.needsUpdate = true;
      if (crowd.tint.instanceColor) crowd.tint.instanceColor.needsUpdate = true;
    }
  }

  private spawn(kind: Kind, player: { x: number; z: number }) {
    const k = KINDS[kind];
    const paths = this.nets[k.net];
    if (!paths.length) return;
    const p = paths[Math.floor(Math.random() * paths.length)];
    if (Math.random() * 5 > p.weight) return;            // weighted: a fietspad is 5× likelier than a street
    if (kind === 'bus' && !p.main) return;
    const seg = Math.floor(Math.random() * p.seg.length);
    const [ax, az] = p.pts[seg], [bx, bz] = p.pts[seg + 1];
    const mx = (ax + bx) / 2, mz = (az + bz) / 2, d = Math.hypot(mx - player.x, mz - player.z);
    if (d < (this.firstFill ? FIRST_FILL_MIN : SPAWN_MIN) || d > SPAWN_MAX) return;
    const allowed = kind === 'pedestrian' ? 0 : kind === 'cyclist' ? p.onewayBike : p.oneway;
    const dir: 1 | -1 = allowed ? (allowed > 0 ? 1 : -1) : Math.random() < 0.5 ? 1 : -1;
    const maxV = k.speed[0] + Math.random() * (k.speed[1] - k.speed[0]);
    const half = p.width / 2;
    const offset = kind === 'pedestrian'
      ? (Math.random() < 0.5 ? -1 : 1) * Math.max(0, half - 0.5) * (p.width > 3 ? 1 : Math.random())
      : kind === 'cyclist' ? half * 0.4 : half * 0.5;
    const a: Agent = {
      kind, path: p, seg, dir, t: p.seg[seg] * Math.random(), v: maxV, maxV, offset,
      x: mx, z: mz, fx: 0, fz: -1, rx: mx, rz: mz, heading: 0, phase: Math.random() * 6,
      color: this.colors[kind][Math.floor(Math.random() * this.colors[kind].length)], done: false,
    };
    this.place(a);
    a.rx = a.x; a.rz = a.z; a.heading = Math.atan2(-a.fx, -a.fz);
    this.agents[kind].push(a);
  }

  /** Sets x/z and forward from the path position. */
  private place(a: Agent) {
    const p = a.path.pts, len = a.path.seg[a.seg] || 1;
    const [sx, sz] = p[a.dir > 0 ? a.seg : a.seg + 1], [ex, ez] = p[a.dir > 0 ? a.seg + 1 : a.seg];
    a.fx = (ex - sx) / len; a.fz = (ez - sz) / len;
    const f = Math.min(1, a.t / len);
    // Right of travel is (-fz, fx): with x east and z south, facing north (0, -1) gives east.
    a.x = sx + (ex - sx) * f - a.fz * a.offset;
    a.z = sz + (ez - sz) * f + a.fx * a.offset;
  }

  private drive(a: Agent, dt: number, all: Agent[], player: { x: number; z: number }) {
    const k = KINDS[a.kind];
    // Keep a gap to whoever is ahead in our lane going our way, and to the player from any direction.
    let free = Infinity;
    const look = 6 + a.v * 2;
    const ahead = (ox: number, oz: number, olen: number, owidth: number) => {
      const dx = ox - a.x, dz = oz - a.z, along = dx * a.fx + dz * a.fz;
      if (along <= 0 || along > look + olen) return;
      if (Math.abs(dx * -a.fz + dz * a.fx) > (k.width + owidth) / 2 + 0.3) return;
      free = Math.min(free, along - (k.length + olen) / 2);
    };
    ahead(player.x, player.z, 1.8, 0.6);
    if (a.kind !== 'pedestrian')
      for (const o of all) {
        if (o === a || o.kind === 'pedestrian' || o.fx * a.fx + o.fz * a.fz < 0.3) continue;
        ahead(o.x, o.z, KINDS[o.kind].length, KINDS[o.kind].width);
      }
    const gap = a.kind === 'pedestrian' ? 0.4 : 1.5;
    const target = Math.max(0, Math.min(a.maxV, (free - gap) * 0.9));
    a.v = target < a.v ? Math.max(target, a.v - 6 * dt) : Math.min(target, a.v + k.accel * dt);
    a.phase += a.v * dt * 3.5;

    a.t += a.v * dt;
    while (a.t > a.path.seg[a.seg]) {
      a.t -= a.path.seg[a.seg];
      if (!this.turn(a)) { a.t = a.path.seg[a.seg]; a.done = true; break; }
    }
    this.place(a);
    const ease = Math.min(1, dt * 8);
    a.rx += (a.x - a.rx) * ease; a.rz += (a.z - a.rz) * ease;
    const want = Math.atan2(-a.fx, -a.fz);
    let dh = want - a.heading;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    a.heading += dh * Math.min(1, dt * 6);
  }

  /** At the end of a segment: carry on along the way, or take another way through this node. */
  private turn(a: Agent): boolean {
    const p = a.path, at = a.dir > 0 ? a.seg + 1 : a.seg;
    const [x, z] = p.pts[at];
    const through = this.nodes[p.net].get(`${x.toFixed(2)},${z.toFixed(2)}`) ?? [{ path: p, idx: at }];
    const may = (q: Path, dir: number) => {
      const rule = a.kind === 'pedestrian' ? 0 : a.kind === 'cyclist' ? q.onewayBike : q.oneway;
      return !rule || rule === dir;
    };
    const options: { path: Path; seg: number; dir: 1 | -1; w: number }[] = [];
    for (const { path: q, idx } of through) {
      const same = q === p;
      if (idx < q.pts.length - 1 && may(q, 1) && !(same && a.dir < 0 && idx === at))
        options.push({ path: q, seg: idx, dir: 1, w: same ? 3 : 1 });
      if (idx > 0 && may(q, -1) && !(same && a.dir > 0 && idx === at))
        options.push({ path: q, seg: idx - 1, dir: -1, w: same ? 3 : 1 });
    }
    let pick = options;
    if (a.kind === 'bus' && options.some((o) => o.path.main)) pick = options.filter((o) => o.path.main);
    if (!pick.length) {
      // Dead end: turn round if we may, else this one is done.
      if (!may(p, -a.dir)) return false;
      a.dir = a.dir > 0 ? -1 : 1;
      return true;
    }
    let r = Math.random() * pick.reduce((s, o) => s + o.w, 0);
    const o = pick.find((c) => (r -= c.w) < 0) ?? pick[pick.length - 1];
    a.path = o.path; a.seg = o.seg; a.dir = o.dir;
    return true;
  }
}
