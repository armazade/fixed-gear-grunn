import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Way, Pt } from './osm';

const ROAD_WIDTH: Record<string, number> = {
  primary: 12, secondary: 10, tertiary: 9, residential: 7, unclassified: 7,
  living_street: 6, service: 4, pedestrian: 8, cycleway: 3, footway: 2, path: 2, steps: 2,
};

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

export function buildWorld(ways: Way[], scene: THREE.Scene) {
  const buildings: THREE.BufferGeometry[] = [];
  const roads: THREE.BufferGeometry[] = [];
  const bikeLanes: THREE.BufferGeometry[] = [];
  const water: THREE.BufferGeometry[] = [];
  const green: THREE.BufferGeometry[] = [];
  const obstacles = new Obstacles();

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
    } else if (t.highway && ROAD_WIDTH[t.highway]) {
      (t.highway === 'cycleway' ? bikeLanes : roads).push(ribbon(w.pts, ROAD_WIDTH[t.highway], t.highway === 'cycleway' ? 0.03 : 0.02));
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
  add(roads, new THREE.MeshLambertMaterial({ color: 0x555559 }));
  add(bikeLanes, new THREE.MeshLambertMaterial({ color: 0xa8443a })); // Dutch red asphalt fietspad
  add(water, new THREE.MeshLambertMaterial({ color: 0x3d6f8f }));
  add(green, new THREE.MeshLambertMaterial({ color: 0x5f9a4a }));

  return obstacles;
}
