import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { project } from './geo';
import type { Pt } from './osm';

// Martinitoren, the 97 m bell tower at the north-east corner of the Grote Markt.
const TOWER_AT = project(53.2193, 6.5682);
// A building whose footprint centre lies this close (m) to the tower's position is the tower, whatever its tags.
const MATCH_RADIUS = 12;

function centroid(p: Pt[]): Pt {
  let x = 0, z = 0;
  const n = p.length - 1; // closed ring: the last point repeats the first
  for (let i = 0; i < n; i++) { x += p[i][0]; z += p[i][1]; }
  return [x / n, z / n];
}

/** True for the OSM building that is the Martinitoren, which gets a model instead of an extruded box. */
export function isMartinitoren(tags: Record<string, string>, pts: Pt[]): boolean {
  if (/martinitoren/i.test(tags.name ?? '')) return true;
  const [x, z] = centroid(pts);
  return Math.hypot(x - TOWER_AT[0], z - TOWER_AT[1]) < MATCH_RADIUS;
}

/** A square footprint at the tower's position, for when the map has no building there. */
export function martinitorenFootprint(): Pt[] {
  const [x, z] = TOWER_AT, h = 6.5;
  return [[x - h, z - h], [x + h, z - h], [x + h, z + h], [x - h, z + h], [x - h, z - h]];
}

const COLORS = {
  brick: 0x8b6f5a, stone: 0xb7a58a, copper: 0x5d8c74, dark: 0x2a2420, clock: 0xe8e2d0, gold: 0xd4a937,
};

/**
 * A low-poly Martinitoren: three square stages with stone ledges, lancet windows and clock faces, then three
 * narrowing octagonal stages and a copper cupola, lantern and spire, 96.8 m in all. It sits on `footprint`,
 * square to its longest edge and sized to fit it.
 */
export function buildMartinitoren(footprint: Pt[]): THREE.Mesh {
  const [cx, cz] = centroid(footprint);
  // Orientation and size from the footprint: the longest edge sets the angle, the narrower extent the width.
  let angle = 0, longest = 0;
  for (let i = 0; i < footprint.length - 1; i++) {
    const dx = footprint[i + 1][0] - footprint[i][0], dz = footprint[i + 1][1] - footprint[i][1];
    const len = Math.hypot(dx, dz);
    if (len > longest) { longest = len; angle = Math.atan2(dz, dx); }
  }
  const c = Math.cos(angle), s = Math.sin(angle);
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const [x, z] of footprint) {
    const u = (x - cx) * c + (z - cz) * s, v = -(x - cx) * s + (z - cz) * c;
    u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v);
  }
  const B = Math.max(9, Math.min(15, Math.min(u1 - u0, v1 - v0)));

  const parts: THREE.BufferGeometry[] = [];
  const part = (g: THREE.BufferGeometry, color: number, x = 0, y = 0, z = 0, ry = 0) => {
    const geo = g.index ? g.toNonIndexed() : g;
    if (geo !== g) g.dispose();
    geo.deleteAttribute('uv');
    if (ry) geo.rotateY(ry);
    geo.translate(x, y, z);
    const col = new THREE.Color(color), arr = new Float32Array(geo.attributes.position.count * 3);
    for (let i = 0; i < arr.length; i += 3) { arr[i] = col.r; arr[i + 1] = col.g; arr[i + 2] = col.b; }
    geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    parts.push(geo);
  };
  const box = (w: number, y0: number, y1: number, color: number) =>
    part(new THREE.BoxGeometry(w, y1 - y0, w), color, 0, (y0 + y1) / 2);
  // Octagon with flat faces towards the square stages below (8 segments, turned by half a segment).
  const octagon = (r0: number, r1: number, y0: number, y1: number, color: number) =>
    part(new THREE.CylinderGeometry(r1, r0, y1 - y0, 8), color, 0, (y0 + y1) / 2, 0, Math.PI / 8);
  /** `n` tall dark windows per face of a square stage `w` wide, between heights y0 and y1. */
  const windows = (w: number, y0: number, y1: number, n: number) => {
    const ww = (w / n) * 0.35;
    for (let f = 0; f < 4; f++)
      for (let k = 0; k < n; k++) {
        const off = ((k + 0.5) / n - 0.5) * w;
        const g = new THREE.BoxGeometry(ww, y1 - y0, 0.3);
        g.translate(off, 0, w / 2);
        part(g, COLORS.dark, 0, (y0 + y1) / 2, 0, (f * Math.PI) / 2);
      }
  };

  // Square stages, each set back a little, with a sandstone ledge on top.
  box(B, 0, 24, COLORS.brick);
  windows(B, 6, 20, 2);
  box(B + 0.6, 24, 25, COLORS.stone);
  const b2 = B * 0.92;
  box(b2, 25, 41, COLORS.brick);
  windows(b2, 28, 39, 2);
  box(b2 + 0.6, 41, 42, COLORS.stone);
  const b3 = B * 0.84;
  box(b3, 42, 55, COLORS.brick);
  windows(b3, 43, 47.5, 3);
  for (let f = 0; f < 4; f++) {
    // Clock face with two hands, one on each side of the tower.
    const face = new THREE.CylinderGeometry(b3 * 0.22, b3 * 0.22, 0.2, 20);
    face.rotateX(Math.PI / 2);
    face.translate(0, 0, b3 / 2 + 0.1);
    part(face, COLORS.clock, 0, 51, 0, (f * Math.PI) / 2);
    const hand = new THREE.BoxGeometry(0.25, b3 * 0.18, 0.1);
    hand.translate(0, b3 * 0.08, b3 / 2 + 0.25);
    part(hand, COLORS.dark, 0, 51, 0, (f * Math.PI) / 2);
  }
  box(b3 + 0.6, 55, 56, COLORS.stone);
  // Corner pinnacles around the foot of the octagon.
  for (const [px, pz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]])
    part(new THREE.ConeGeometry(0.6, 5, 4), COLORS.stone, px * b3 * 0.42, 58.5, pz * b3 * 0.42, Math.PI / 4);

  // Octagonal stages: open belfry arches shown as a dark band, then the lantern stages.
  const r4 = B * 0.42, r5 = B * 0.34, r6 = B * 0.27;
  octagon(r4, r4, 56, 66, COLORS.brick);
  octagon(r4 * 1.01, r4 * 1.01, 58, 64, COLORS.dark);
  octagon(r4 + 0.3, r5 + 0.3, 66, 67, COLORS.stone);
  octagon(r5, r5, 67, 75, COLORS.brick);
  octagon(r5 * 1.01, r5 * 1.01, 68.5, 73.5, COLORS.dark);
  octagon(r5 + 0.3, r6 + 0.3, 75, 76, COLORS.stone);
  octagon(r6, r6, 76, 83, COLORS.brick);
  octagon(r6 * 1.01, r6 * 1.01, 77.5, 81.5, COLORS.dark);

  // Copper cupola, lantern, spire and a gilded ball on top.
  const dome = new THREE.SphereGeometry(r6 * 0.95, 8, 6, 0, Math.PI * 2, 0, Math.PI / 2);
  dome.scale(1, 1.3, 1);
  part(dome, COLORS.copper, 0, 83, 0, Math.PI / 8);
  octagon(r6 * 0.35, r6 * 0.35, 86, 90, COLORS.copper);
  part(new THREE.ConeGeometry(r6 * 0.3, 6, 8), COLORS.copper, 0, 93, 0, Math.PI / 8);
  part(new THREE.SphereGeometry(0.4, 8, 6), COLORS.gold, 0, 96.4);

  const merged = mergeGeometries(parts)!;
  for (const g of parts) g.dispose();
  // Box faces were built along x/z: turn the whole tower square to the footprint (y-rotation of -angle maps x to
  // the edge direction, since three.js turns +x towards -z for positive angles).
  merged.rotateY(-angle);
  merged.translate(cx, 0, cz);
  const mesh = new THREE.Mesh(merged, new THREE.MeshLambertMaterial({ vertexColors: true }));
  mesh.castShadow = mesh.receiveShadow = true;
  mesh.userData.ownGeometry = true;
  mesh.name = 'Martinitoren';
  return mesh;
}
