// Samples a wall colour for each building from Mapillary street-level photos (CC BY-SA) and writes them, by BAG
// building number, to public/facade-colours.json, which the game loads. Run once (and again whenever you like):
//
//   node scripts/facade-colours.mjs [radius in metres around the Grote Markt, default 1200]
//
// Needs MAPILLARY_TOKEN in .env.local (a Mapillary client token; it stays on this machine). Downloads are cached
// in .cache/facades/, so a second run is quick. Options: --debug=<n> also writes n annotated photos there.
//
// How: for every chosen photo, each image column is a ray from the camera across the map. The first building
// footprint it hits is the building seen in that column; the pixels where that wall should be (between shopfront
// and eave) are its colour samples. Many photos per building, then a mean that ignores the darkest (windows,
// shadow) and brightest (sky, glare) samples.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pointsOf } from './mvt.mjs';

const jpeg = createRequire(import.meta.url)('jpeg-js');
const root = new URL('..', import.meta.url).pathname;
const cacheDir = `${root}.cache/facades/`;
mkdirSync(`${cacheDir}thumbs`, { recursive: true });

const args = process.argv.slice(2);
const RADIUS = Number(args.find((a) => /^\d+$/.test(a)) ?? 1200);
const DEBUG = Number(/--debug=(\d+)/.exec(args.join(' '))?.[1] ?? 0);
const token = /^MAPILLARY_TOKEN=(.+)$/m.exec(readFileSync(`${root}.env.local`, 'utf8'))?.[1].trim();
if (!token) throw new Error('MAPILLARY_TOKEN missing from .env.local');
const AUTH = { headers: { Authorization: `OAuth ${token}` } };

// The game's projection (src/geo.ts): metres around the Grote Markt, +x east, +z south.
const ORIGIN = { lat: 53.2194, lon: 6.5665 }, R = 6378137, COS = Math.cos((ORIGIN.lat * Math.PI) / 180);
const project = (lat, lon) => [((lon - ORIGIN.lon) * Math.PI / 180) * R * COS, -((lat - ORIGIN.lat) * Math.PI / 180) * R];
const dLat = (RADIUS / R) * 180 / Math.PI, dLon = dLat / COS;
const BOX = { s: ORIGIN.lat - dLat, w: ORIGIN.lon - dLon, n: ORIGIN.lat + dLat, e: ORIGIN.lon + dLon };

const bagId = (v) => String(v).split(';')[0].replace(/\D/g, '').padStart(16, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cachedText(name, get) {
  const path = `${cacheDir}${name}`;
  if (existsSync(path)) return readFileSync(path, 'utf8');
  const text = await get();
  writeFileSync(path, text);
  return text;
}

/** Runs `job` over `items`, `n` at a time. */
async function pool(items, n, job) {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < items.length) { const i = next++; await job(items[i], i); } }));
}

// ---------------------------------------------------------------------------------------------------------------
// Buildings: OSM footprints carrying a BAG number, and their measured wall heights from 3DBAG.

async function loadBuildings() {
  const osm = JSON.parse(await cachedText(`osm-${RADIUS}.json`, async () => {
    const q = `[out:json][timeout:90];way["building"]["ref:bag"](${BOX.s},${BOX.w},${BOX.n},${BOX.e});out geom;`;
    for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter']) {
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'User-Agent': 'facade-colour-sampler/1.0' } });
        const text = await res.text();
        if (res.ok && text.startsWith('{') && !JSON.parse(text).remark) return text;
        console.warn(`Overpass ${new URL(url).host}: HTTP ${res.status}`);
      } catch (err) { console.warn(`Overpass ${new URL(url).host}: ${err.message}`); }
    }
    throw new Error('No Overpass server answered: try again later');
  }));
  const csv = await cachedText(`bag-${RADIUS}.csv`, async () => {
    const url = 'https://data.3dbag.nl/api/BAG3D/wfs?service=WFS&version=2.0.0&request=GetFeature&typeNames=BAG3D:lod12&outputFormat=csv' +
      `&propertyName=identificatie,b3_h_maaiveld,b3_h_70p&bbox=${BOX.s},${BOX.w},${BOX.n},${BOX.e},urn:ogc:def:crs:EPSG::4326`;
    const res = await fetch(url), text = await res.text();
    if (!res.ok || !text.startsWith('FID,')) throw new Error(`3DBAG: HTTP ${res.status}`);
    return text;
  });
  const [head, ...rows] = csv.trim().split(/\r?\n/), col = Object.fromEntries(head.split(',').map((n, k) => [n, k]));
  const heights = new Map();
  for (const row of rows) {
    const f = row.split(','), h = parseFloat(f[col.b3_h_70p]) - parseFloat(f[col.b3_h_maaiveld]);
    if (h > 2) heights.set(bagId(f[col.identificatie]), h);
  }
  return osm.elements.filter((e) => e.geometry?.length > 3).map((e) => {
    const id = bagId(e.tags['ref:bag']), ring = e.geometry.map((g) => project(g.lat, g.lon));
    const xs = ring.map((p) => p[0]), zs = ring.map((p) => p[1]);
    return { id, ring, top: heights.get(id) ?? 9, box: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)], samples: [] };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Photos: positions from Mapillary's vector tiles, thinned to one per spot and heading; details and thumbnails
// from the API.

async function loadPhotos() {
  const z = 14, n = 2 ** z;
  const tx = (lon) => Math.floor(((lon + 180) / 360) * n);
  const ty = (lat) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
  const best = new Map();
  for (let x = tx(BOX.w); x <= tx(BOX.e); x++)
    for (let y = ty(BOX.n); y <= ty(BOX.s); y++) {
      const path = `${cacheDir}tile-${z}-${x}-${y}.mvt`;
      if (!existsSync(path)) {
        const res = await fetch(`https://tiles.mapillary.com/maps/vtp/mly1_public/2/${z}/${x}/${y}?access_token=${encodeURIComponent(token)}`);
        if (!res.ok) throw new Error(`Mapillary tile ${x},${y}: HTTP ${res.status}`);
        writeFileSync(path, Buffer.from(await res.arrayBuffer()));
      }
      for (const p of pointsOf(readFileSync(path), 'image')) {
        const lon = ((x + p.x) / n) * 360 - 180, lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + p.y)) / n))) * 180) / Math.PI;
        const [px, pz] = project(lat, lon);
        if (Math.abs(px) > RADIUS || Math.abs(pz) > RADIUS || p.props.is_pano) continue;
        // One photo per 9 m square and 45° of heading: the newest.
        const key = `${Math.floor(px / 9)},${Math.floor(pz / 9)},${Math.floor((p.props.compass_angle ?? 0) / 45)}`;
        const old = best.get(key);
        if (!old || p.props.captured_at > old.captured_at) best.set(key, { id: String(p.props.id), captured_at: p.props.captured_at });
      }
    }
  const ids = [...best.values()].map((b) => b.id);
  const metaPath = `${cacheDir}meta.json`, meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : {};
  const missing = ids.filter((id) => !(id in meta)), batches = [];
  for (let i = 0; i < missing.length; i += 50) batches.push(missing.slice(i, i + 50));
  let done = 0;
  let refused = 0;
  /** Details of a batch of photos. One photo Mapillary no longer serves makes it refuse the whole batch (HTTP 400): halve it to find and skip that one. */
  const details = async (batch) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const res = await fetch(`https://graph.mapillary.com/?ids=${batch.join(',')}&fields=id,computed_geometry,computed_compass_angle,camera_type,camera_parameters,width,height,thumb_256_url`, AUTH);
        if (res.status === 400) {
          if (batch.length === 1) { meta[batch[0]] = null; refused++; return; }
          await details(batch.slice(0, batch.length >> 1));
          await details(batch.slice(batch.length >> 1));
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        for (const id of batch) meta[id] = j[id] ?? null;
        return;
      } catch (err) { if (attempt === 3) console.warn(`photo details failed (${err.message}); skipping ${batch.length}`); else await sleep(2000 * (attempt + 1)); }
    }
  };
  await pool(batches, 4, async (batch) => {
    await details(batch);
    if (++done % 20 === 0) { writeFileSync(metaPath, JSON.stringify(meta)); process.stdout.write(`\r  photo details ${done}/${batches.length} batches`); }
  });
  writeFileSync(metaPath, JSON.stringify(meta));
  if (batches.length) console.log();
  if (refused) console.log(`  ${refused} photos no longer served by Mapillary`);
  return ids.map((id) => meta[id]).filter((m) => m?.computed_geometry && m.thumb_256_url && m.camera_type === 'perspective' && m.computed_compass_angle != null);
}

async function thumb(m) {
  const path = `${cacheDir}thumbs/${m.id}.jpg`;
  if (!existsSync(path)) {
    // A dropped connection gets two more tries; a photo that still fails is skipped, not fatal.
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(m.thumb_256_url);
        if (!res.ok) return undefined; // thumbnail links expire: delete .cache/facades/meta.json to renew them
        writeFileSync(path, Buffer.from(await res.arrayBuffer()));
        break;
      } catch {
        if (attempt === 2) return undefined;
        await sleep(1500 * (attempt + 1));
      }
    }
  }
  try { return jpeg.decode(readFileSync(path), { useTArray: true }); } catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Which wall each image column sees.

const CELL = 50, grid = new Map();
function index(buildings) {
  for (const b of buildings)
    for (let i = Math.floor(b.box[0] / CELL); i <= Math.floor(b.box[2] / CELL); i++)
      for (let j = Math.floor(b.box[1] / CELL); j <= Math.floor(b.box[3] / CELL); j++) {
        const k = `${i},${j}`;
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(b);
      }
}
const REACH = 45; // m: farther walls are too few pixels and too often hidden
function near(x, z) {
  const out = new Set();
  for (let i = Math.floor((x - REACH) / CELL); i <= Math.floor((x + REACH) / CELL); i++)
    for (let j = Math.floor((z - REACH) / CELL); j <= Math.floor((z + REACH) / CELL); j++)
      for (const b of grid.get(`${i},${j}`) ?? []) out.add(b);
  return [...out];
}

/** First wall hit by the ray from (x, z) along unit (dx, dz): the building, the distance, and how squarely it is hit. */
function cast(list, x, z, dx, dz) {
  let hit;
  for (const b of list) {
    const r = b.ring;
    for (let i = 0; i < r.length - 1; i++) {
      const ex = r[i + 1][0] - r[i][0], ez = r[i + 1][1] - r[i][1], den = dx * ez - dz * ex;
      if (Math.abs(den) < 1e-9) continue;
      const ox = r[i][0] - x, oz = r[i][1] - z, t = (ox * ez - oz * ex) / den, u = (ox * dz - oz * dx) / den;
      if (t > 0 && u >= 0 && u <= 1 && (!hit || t < hit.d)) hit = { b, d: t, square: Math.abs(den) / Math.hypot(ex, ez) };
    }
  }
  return hit;
}

const CAMERA_H = 2; // m above the street: car roofs and handlebars average out around here
const stats = { photos: 0, samples: 0 };

function sample(m, img, buildings, mark) {
  const [lon, lat] = m.computed_geometry.coordinates, [x, z] = project(lat, lon);
  const list = near(x, z);
  if (!list.length) return;
  // Inside a footprint (a passage, or a misplaced photo): every ray would start in a wall.
  const W = img.width, H = img.height, f = (m.camera_parameters?.[0] || 0.85) * Math.max(W, H);
  const heading = (m.computed_compass_angle * Math.PI) / 180; // clockwise from north
  stats.photos++;
  for (let c = 2; c < W - 2; c += 4) {
    const az = Math.atan((c + 0.5 - W / 2) / f), a = heading + az;
    const dx = Math.sin(a), dz = -Math.cos(a), hit = cast(list, x, z, dx, dz);
    // Too close is a wall the photo was taken through; too oblique smears a whole street front into one column.
    if (!hit || hit.d < 3 || hit.d > REACH || hit.square < 0.3) continue;
    const forward = hit.d * Math.cos(az), top = hit.b.top;
    // Above the shopfront and the vans, below the eave; low buildings: the middle of the wall.
    const heights = top > 6 ? [Math.max(4.2, top * 0.5), Math.max(4.6, top * 0.72)] : [top * 0.6];
    for (const h of heights) {
      const row = Math.round(H / 2 - (f * (h - CAMERA_H)) / forward);
      if (row < 2 || row >= H - 2) continue;
      const o = (row * W + c) * 4, r = img.data[o], g = img.data[o + 1], b = img.data[o + 2];
      const sky = (b > r && b >= g && r + g + b > 420) || (r > 235 && g > 235 && b > 235);
      const leaf = g > r * 1.06 && g > b * 1.06;
      mark?.(c, row, sky || leaf);
      if (sky || leaf) continue;
      hit.b.samples.push(r, g, b);
      stats.samples++;
    }
  }
}

const toLin = (c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
const toSrgb = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

function hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return { h: 0, s: 0, l };
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: h * 60, s: d / (1 - Math.abs(2 * l - 1)), l };
}

/**
 * The wall colour of a building as `rrggbb`, or undefined with too few samples to trust. A facade's samples are a
 * mix of wall, window glass (dark, or the grey-blue of the sky it mirrors) and white frames, so their plain mean
 * is grey mush whatever the wall. Instead: decide what the wall is — warm (brick, or paint from red to yellow)
 * when a good share of the samples is, else another colour, else white-to-grey — and average only those samples.
 */
function colourOf(b) {
  const n = b.samples.length / 3;
  if (n < 16) return undefined;
  const warm = [], other = [], pale = [];
  for (let i = 0; i < n; i++) {
    const r = b.samples[i * 3], g = b.samples[i * 3 + 1], bl = b.samples[i * 3 + 2], c = hsl(r, g, bl);
    const s = [toLin(r), toLin(g), toLin(bl), 0.2126 * r + 0.7152 * g + 0.0722 * bl];
    if (c.s >= 0.14 && c.l > 0.1 && c.l < 0.85) ((c.h <= 65 || c.h >= 340) ? warm : (c.h > 180 && c.h < 260) ? pale : other).push(s); // blue: sky in glass
    else if (c.l >= 0.3) pale.push(s); // darker greys are window glass and shadow
  }
  // In between — some warm samples, not enough — it may be brick behind many windows or a white wall beside a
  // brick neighbour: no answer is better than a wrong one, the game then keeps its own guess.
  const pick = warm.length >= n * WARM_SHARE ? warm : other.length >= n * 0.35 ? other : warm.length <= n * 0.1 && n >= 30 ? pale : [];
  if (pick.length < 8) return undefined;
  pick.sort((p, q) => p[3] - q[3]);
  const from = Math.floor(pick.length * 0.25), to = Math.ceil(pick.length * 0.85);
  let r = 0, g = 0, bl = 0;
  for (let i = from; i < to; i++) { r += pick[i][0]; g += pick[i][1]; bl += pick[i][2]; }
  b.warmShare = warm.length / n;
  return [r, g, bl].map((v) => toSrgb(v / (to - from)).toString(16).padStart(2, '0')).join('');
}
const WARM_SHARE = 0.3;

// ---------------------------------------------------------------------------------------------------------------

console.log(`Facade colours within ${RADIUS} m of the Grote Markt`);
const buildings = await loadBuildings();
index(buildings);
console.log(`  ${buildings.length} buildings`);
const photos = await loadPhotos();
console.log(`  ${photos.length} photos chosen`);
let done = 0, debugLeft = DEBUG;
await pool(photos, 12, async (m) => {
  const img = await thumb(m);
  if (img) {
    const debug = debugLeft > 0 && done % 97 === 0 && debugLeft-- > 0;
    const marks = [];
    sample(m, img, buildings, debug ? (c, row, skip) => marks.push([c, row, skip]) : undefined);
    if (debug) {
      for (const [c, row, skip] of marks)
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const o = ((row + dy) * img.width + c + dx) * 4; img.data[o] = skip ? 0 : 255; img.data[o + 1] = skip ? 255 : 0; img.data[o + 2] = 255; }
      writeFileSync(`${cacheDir}debug-${m.id}.jpg`, jpeg.encode(img, 90).data);
    }
  }
  if (++done % 200 === 0) process.stdout.write(`\r  photos ${done}/${photos.length}`);
});
console.log(`\r  ${stats.photos} photos read, ${stats.samples} wall samples`);

const colours = {};
for (const b of buildings) { const c = colourOf(b); if (c) colours[b.id] = c; }
const count = Object.keys(colours).length;
mkdirSync(`${root}public`, { recursive: true });
writeFileSync(`${root}public/facade-colours.json`, JSON.stringify({
  source: 'Wall colours sampled from Mapillary street-level imagery (mapillary.com), CC BY-SA 4.0',
  radius: RADIUS,
  colours,
}));
const shares = buildings.filter((b) => b.warmShare !== undefined).map((b) => b.warmShare).sort((p, q) => p - q);
if (shares.length) console.log(`  warm share of samples per building: ${[0.1, 0.25, 0.5, 0.75, 0.9].map((q) => shares[Math.floor(shares.length * q)].toFixed(2)).join(' / ')} (10/25/50/75/90th percentile)`);
console.log(`  ${count} of ${buildings.length} buildings (${((100 * count) / buildings.length).toFixed(1)}%) got a colour → public/facade-colours.json`);
