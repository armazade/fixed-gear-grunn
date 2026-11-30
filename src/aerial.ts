import * as THREE from 'three';
import type { Pt } from './osm';
import { cacheGet, cachePut } from './osm';
import { bboxOfRect } from './geo';

/**
 * Real colours from the air: PDOK's national aerial photo (Beeldmateriaal Nederland, CC BY 4.0), fetched per map
 * tile at 1 m per pixel and only ever *sampled* — a roof's colour inside its footprint, a street's colour along
 * its centre line. The photo itself is never drawn: at street level it is a blur with parked cars baked in.
 * Everything here is optional: no photo (offline, server down, slow) means the seeded colours, as before.
 */

const WMS = 'https://service.pdok.nl/hwh/luchtfotorgb/wms/v1_0';
const LAYER = 'Actueel_orthoHR';
const RES = 1;        // metres per pixel
const MARGIN = 60;    // m of photo around the tile, for buildings and roads that stick out of it
const TIMEOUT_MS = 12_000;
const CACHE_VERSION = 1;

/** `x0`, `z0`: the photo's north-west corner (the tile's, less the margin). `tile`: the tile's own square. */
interface Photo { x0: number; z0: number; w: number; h: number; data: Uint8ClampedArray; tile: { x0: number; z0: number; size: number } }

// sRGB byte → linear, the space three's vertex colours are in.
const LINEAR = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });

async function fetchPhoto(i: number, j: number, size: number): Promise<Photo | undefined> {
  const x0 = i * size - MARGIN, z0 = j * size - MARGIN, span = size + 2 * MARGIN, px = Math.round(span / RES);
  const key = `aerial-v${CACHE_VERSION}-tile${size}-${i},${j}`;
  try {
    // Some browsers never answer an IndexedDB open: after 3 s go on without the cache.
    let bytes = await Promise.race([cacheGet<ArrayBuffer>(key), new Promise<undefined>((r) => setTimeout(r, 3000))]).catch(() => undefined);
    if (!(bytes instanceof ArrayBuffer)) {
      // The game's projection is linear in lat/lon, so an EPSG:4326 image maps straight onto x/z.
      const [s, w, n, e] = bboxOfRect(x0, z0, x0 + span, z0 + span);
      const url = `${WMS}?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=${LAYER}&STYLES=&SRS=EPSG:4326` +
        `&BBOX=${w},${s},${e},${n}&WIDTH=${px}&HEIGHT=${px}&FORMAT=image/jpeg`;
      const abort = new AbortController(), timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
      try {
        const res = await fetch(url, { signal: abort.signal });
        if (!res.ok || !res.headers.get('content-type')?.startsWith('image/')) throw new Error(`HTTP ${res.status}`);
        bytes = await res.arrayBuffer();
      } finally { clearTimeout(timer); }
      cachePut(key, bytes).catch(() => {});
    }
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      const img = new Image();
      img.src = blobUrl;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = px;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(img, 0, 0, px, px);
      return { x0, z0, w: px, h: px, data: ctx.getImageData(0, 0, px, px).data, tile: { x0: i * size, z0: j * size, size } };
    } finally { URL.revokeObjectURL(blobUrl); }
  } catch (err) {
    console.warn(`Aerial photo for tile ${i},${j} unavailable: its colours stay guessed`, err);
    return undefined;
  }
}

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** The photos of some tiles, as a colour sampler in world metres. */
export class Aerial {
  constructor(private photos: Photo[]) {}

  /** The pixel data and offset of the pixel at (x, z); undefined outside every photo. */
  private at(x: number, z: number): [Uint8ClampedArray, number] | undefined {
    for (const p of this.photos) {
      const px = Math.floor((x - p.x0) / RES), py = Math.floor((z - p.z0) / RES);
      if (px >= 0 && py >= 0 && px < p.w && py < p.h) return [p.data, (py * p.w + px) * 4];
    }
    return undefined;
  }

  /**
   * Mean colour (linear) of the samples between two brightness percentiles: the low cut drops shadows, the high
   * one glare, skylights and white vans. Undefined with fewer than `min` usable samples.
   */
  private mean(pts: Pt[], lo: number, hi: number, min: number, skipGreen: boolean): THREE.Color | undefined {
    const s: [number, number, number, number][] = [];
    for (const [x, z] of pts) {
      const hit = this.at(x, z);
      if (!hit) continue;
      const [d, o] = hit, r = d[o], g = d[o + 1], b = d[o + 2];
      if (skipGreen && g > r * 1.04 && g > b * 1.04) continue; // a tree over the street
      s.push([LINEAR[r], LINEAR[g], LINEAR[b], lum(r, g, b)]);
    }
    if (s.length < min) return undefined;
    s.sort((a, b) => a[3] - b[3]);
    const from = Math.floor(s.length * lo), to = Math.max(from + 1, Math.ceil(s.length * hi));
    let r = 0, g = 0, b = 0;
    for (let k = from; k < to; k++) { r += s[k][0]; g += s[k][1]; b += s[k][2]; }
    const n = to - from;
    return new THREE.Color(r / n, g / n, b / n);
  }

  /** The map tiles (their squares in world metres) these photos cover. */
  get tiles() { return this.photos.map((p) => p.tile); }

  /**
   * The colour of open ground around (x, z), from a few samples `reach` m apart; `blocked` says where a building
   * stands, whose roof must not count. Undefined under trees or where too little ground shows.
   */
  ground(x: number, z: number, reach: number, blocked: (x: number, z: number) => boolean): THREE.Color | undefined {
    const pts: Pt[] = [];
    for (const [dx, dz] of [[0, 0], [-1, -1], [1, -1], [-1, 1], [1, 1]])
      if (!blocked(x + dx * reach, z + dz * reach)) pts.push([x + dx * reach, z + dz * reach]);
    return this.mean(pts, 0.4, 1, 3, true);
  }

  /** The colour of the roof over a footprint, seen from above. */
  roof(ring: Pt[]): THREE.Color | undefined {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, cx = 0, cz = 0;
    for (const [x, z] of ring) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); cx += x; cz += z; }
    cx /= ring.length; cz /= ring.length;
    const inside = (x: number, z: number) => {
      let hit = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, zi] = ring[i], [xj, zj] = ring[j];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) hit = !hit;
      }
      return hit;
    };
    // A grid of at most ≈100 points, pulled 20% towards the middle: tall buildings lean in the photo, so the
    // footprint's edge may show the wall or the street.
    const step = Math.max(RES, Math.max(x1 - x0, z1 - z0) / 10), pts: Pt[] = [];
    for (let x = x0 + step / 2; x < x1; x += step)
      for (let z = z0 + step / 2; z < z1; z += step)
        if (inside(x, z)) pts.push([cx + (x - cx) * 0.8, cz + (z - cz) * 0.8]);
    if (!pts.length && inside(cx, cz)) pts.push([cx, cz]);
    return this.mean(pts, 0.3, 0.9, 1, false);
  }

  /** The colour of a street's surface: sampled left and right of its centre line (which may be painted). */
  road(p: Pt[], half: number): THREE.Color | undefined {
    const pts: Pt[] = [];
    let total = 0;
    for (let i = 0; i < p.length - 1; i++) total += Math.hypot(p[i + 1][0] - p[i][0], p[i + 1][1] - p[i][1]);
    const step = Math.max(2, total / 80), off = half * 0.4;
    for (let i = 0; i < p.length - 1; i++) {
      const [ax, az] = p[i], dx = p[i + 1][0] - ax, dz = p[i + 1][1] - az, len = Math.hypot(dx, dz);
      if (len < 0.01) continue;
      const nx = -dz / len, nz = dx / len;
      for (let d = step / 2; d < len; d += step)
        for (const side of [-1, 1]) pts.push([ax + (dx * d) / len + nx * off * side, az + (dz * d) / len + nz * off * side]);
    }
    return this.mean(pts, 0.5, 0.9, 6, true);
  }
}

/** The aerial photos of the given tiles (those that could be had), or undefined when none could. Never rejects. */
export async function loadAerial(tiles: [number, number][], size: number): Promise<Aerial | undefined> {
  const photos = (await Promise.all(tiles.map(([i, j]) => fetchPhoto(i, j, size)))).filter((p): p is Photo => !!p);
  return photos.length ? new Aerial(photos) : undefined;
}
