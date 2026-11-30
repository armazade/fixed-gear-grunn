import * as THREE from 'three';
import type { Pt } from './osm';

// Geometry helpers. Everything on the ground carries world-space UVs in metres (u = x, v = z), so a texture runs
// on unbroken from one way to the next; each texture's `repeat` scales metres to its own tile size.

export type V3 = [number, number, number];
export const UP: V3 = [0, 1, 0];

/** Collects triangles (position + uv) for one material; fixes the winding so each face points the way asked. */
export class Builder {
  pos: number[] = [];
  uv: number[] = [];
  /** Per-vertex colours, only when built with `colored`; `color` is applied to every vertex pushed after it is set. */
  col?: number[];
  color: V3 = [1, 1, 1];
  constructor(colored = false) { if (colored) this.col = []; }
  tri(a: V3, b: V3, c: V3, want: V3 = UP, ta?: Pt, tb?: Pt, tc?: Pt) {
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e1z = b[2] - a[2], e2x = c[0] - a[0], e2y = c[1] - a[1], e2z = c[2] - a[2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    if (nx * want[0] + ny * want[1] + nz * want[2] < 0) { [b, c] = [c, b]; [tb, tc] = [tc, tb]; }
    this.pos.push(...a, ...b, ...c);
    this.uv.push(ta?.[0] ?? a[0], ta?.[1] ?? a[2], tb?.[0] ?? b[0], tb?.[1] ?? b[2], tc?.[0] ?? c[0], tc?.[1] ?? c[2]);
    this.col?.push(...this.color, ...this.color, ...this.color);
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
    if (this.col) g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    g.computeVertexNormals();
    return g;
  }
}

/** Replaces a geometry's UVs with world-space ones (x, z in metres). */
export function worldUV(g: THREE.BufferGeometry) {
  const p = g.attributes.position, uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) { uv[i * 2] = p.getX(i); uv[i * 2 + 1] = p.getZ(i); }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** Flat polygon at height y. Shape is in (x, -z) so rotateX(-90°) maps it to the ground. */
export function flatPoly(p: Pt[], y: number, holes: Pt[][] = []) {
  const shape = new THREE.Shape(p.map(([x, z]) => new THREE.Vector2(x, -z)));
  for (const h of holes) shape.holes.push(new THREE.Path(h.map(([x, z]) => new THREE.Vector2(x, -z))));
  const g = new THREE.ShapeGeometry(shape);
  g.rotateX(-Math.PI / 2);
  g.translate(0, y, 0);
  return worldUV(g);
}

/** Drops repeated points (OSM ways sometimes have them), which would give zero-length segments without a normal. */
export function clean(p: Pt[]): Pt[] {
  const out: Pt[] = [p[0]];
  for (let i = 1; i < p.length; i++) {
    const q = out.at(-1)!;
    if (Math.hypot(p[i][0] - q[0], p[i][1] - q[1]) > 0.01) out.push(p[i]);
  }
  return out;
}

/** Cumulative length along a polyline at each point. */
export function arcs(p: Pt[]): number[] {
  const s = [0];
  for (let i = 1; i < p.length; i++) s.push(s[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
  return s;
}

/** Unit normal to the right of each segment (seen from above, travelling from point i to i + 1). */
export function rightNormals(p: Pt[]): Pt[] {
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
export function offsetLine(p: Pt[], d: number): Pt[] {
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
export function resample(p: Pt[], at: number[]): { pts: Pt[]; s: number[] } {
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

export type Keep = (segment: number) => boolean;
export const all: Keep = () => true;

/** Ground strip between right offsets d0 and d1 of `p`, at height y(i) at point i; segments failing `keep` are skipped. */
export function band(out: Builder, p: Pt[], d0: number, d1: number, y: (i: number) => number, keep = all) {
  const a = offsetLine(p, d0), b = offsetLine(p, d1);
  for (let k = 0; k < p.length - 1; k++) {
    if (!keep(k)) continue;
    out.quad([a[k][0], y(k), a[k][1]], [a[k + 1][0], y(k + 1), a[k + 1][1]], [b[k + 1][0], y(k + 1), b[k + 1][1]], [b[k][0], y(k), b[k][1]]);
  }
}

/** Vertical face along right offset d from bot(i) up to top(i), facing right (+1) or left (-1) of the polyline. */
export function face(out: Builder, p: Pt[], d: number, bot: (i: number) => number, top: (i: number) => number, facing: number, keep = all) {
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
export function endCap(out: Builder, p: Pt[], end: 0 | 1, d0: number, d1: number, h: number) {
  const i = end ? p.length - 1 : 0, j = end ? p.length - 2 : 1;
  const tx = p[i][0] - p[j][0], tz = p[i][1] - p[j][1], len = Math.hypot(tx, tz) || 1;
  const nx = -tz / len * (end ? 1 : -1), nz = tx / len * (end ? 1 : -1); // right normal of the end segment
  const A: Pt = [p[i][0] + nx * d0, p[i][1] + nz * d0], B: Pt = [p[i][0] + nx * d1, p[i][1] + nz * d1];
  out.quad([A[0], 0, A[1]], [B[0], 0, B[1]], [B[0], h, B[1]], [A[0], h, A[1]], [tx / len, 0, tz / len], [0, 0], [d1 - d0, 0], [d1 - d0, h], [0, h]);
}

/** Flat disc: rounds off way ends and fills the wedges between ribbons meeting at a junction. */
export function disc(out: Builder, x: number, z: number, r: number, y: number, n = 14) {
  for (let k = 0; k < n; k++) {
    const a0 = (k / n) * Math.PI * 2, a1 = ((k + 1) / n) * Math.PI * 2;
    out.tri([x, y, z], [x + Math.cos(a0) * r, y, z + Math.sin(a0) * r], [x + Math.cos(a1) * r, y, z + Math.sin(a1) * r]);
  }
}

/**
 * Dashed line `width` wide at right offset `d`, `on` metres of paint then `off` metres of gap. Dashes whose middle
 * falls in one of `gaps` (arc-length intervals, e.g. a side street's mouth) are left out.
 */
export function dashes(out: Builder, p: Pt[], d: number, width: number, on: number, off: number, y: number, gaps: [number, number][] = []) {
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

