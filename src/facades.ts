import * as THREE from 'three';
import { rng } from './textures';
import { bagId } from './bag';

/**
 * Facade textures and the choice of facade per building. One facade texture is one **bay (4 m) × one storey
 * (3.2 m)**; walls are UV'd in bays and storeys (see `buildings.ts`), so windows line up with real floors and a
 * wall always shows whole window bays. Each texture comes with a roughness map: wet-looking glass reflects the
 * sky, brick and plaster stay matte.
 */

export const BAY = 4, STOREY = 3.2;
/** A shop's ground floor is taller than a storey above it. */
export const SHOP_FLOOR = 3.6;
const PX = 64; // pixels per metre

type Ctx = CanvasRenderingContext2D;
type RGB = [number, number, number];
const rgb = ([r, g, b]: RGB, k = 1) => `rgb(${(r * k) | 0},${(g * k) | 0},${(b * k) | 0})`;
const grey = (v: number) => `rgb(${v},${v},${v})`;

/** Paints the colour and roughness canvases together: `d` gets the colour, `r` the roughness (white = rough). */
interface Paint { d: Ctx; r: Ctx; w: number; h: number; rand: () => number }

function canvasPair(w: number, h: number) {
  const mk = () => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
  const dc = mk(), rc = mk();
  return { dc, rc, d: dc.getContext('2d')!, r: rc.getContext('2d')! };
}

function fill(p: Paint, x: number, y: number, w: number, h: number, color: string, rough: number) {
  p.d.fillStyle = color; p.d.fillRect(x, y, w, h);
  p.r.fillStyle = grey(rough); p.r.fillRect(x, y, w, h);
}

/** Stretcher-bond brickwork over the whole canvas: courses and bricks are whole numbers, so it tiles. */
function bricks(p: Paint, brick: RGB, mortar: RGB) {
  fill(p, 0, 0, p.w, p.h, rgb(mortar), 235);
  const courses = Math.round(p.h / (0.075 * PX)) & ~1, ch = p.h / courses;
  const n = Math.round(p.w / (0.22 * PX)), bw = p.w / n;
  for (let c = 0; c < courses; c++)
    for (let i = -1; i < n; i++) {
      const x = (i + (c % 2) * 0.5) * bw, k = 0.82 + p.rand() * 0.3;
      p.d.fillStyle = rgb(brick, k);
      p.d.fillRect(x + 0.6, c * ch + 0.6, bw - 1.2, ch - 1.2);
    }
}

/** Light plaster with faint blotches. Near-white, so a building's own colour tints it. */
function plaster(p: Paint, base: RGB) {
  fill(p, 0, 0, p.w, p.h, rgb(base), 225);
  for (let i = 0; i < 400; i++) {
    p.d.fillStyle = `rgba(0,0,0,${p.rand() * 0.04})`;
    p.d.fillRect(p.rand() * p.w, p.rand() * p.h, 2 + p.rand() * 6, 2 + p.rand() * 6);
  }
}

/** Glass with a sky reflection fading down to a dark interior, smooth in the roughness map. */
function glass(p: Paint, x: number, y: number, w: number, h: number, warm = false) {
  const g = p.d.createLinearGradient(0, y, 0, y + h);
  g.addColorStop(0, warm ? '#6d6a60' : '#7f93a3');
  g.addColorStop(0.45, warm ? '#3a3026' : '#2d3a45');
  g.addColorStop(1, warm ? '#55402a' : '#1b2228');
  p.d.fillStyle = g; p.d.fillRect(x, y, w, h);
  p.r.fillStyle = grey(25); p.r.fillRect(x, y, w, h);
}

/** A sash window: frame, glass, a transom and a centre bar in the upper light. Sizes in pixels. */
function sash(p: Paint, x: number, y: number, w: number, h: number, frame: string) {
  const f = Math.max(3, w * 0.07);
  fill(p, x, y, w, h, frame, 150);
  glass(p, x + f, y + f, w - 2 * f, h - 2 * f);
  const ty = y + h * 0.38;
  fill(p, x, ty, w, f * 0.8, frame, 150);
  fill(p, x + w / 2 - f * 0.4, y, f * 0.8, ty - y, frame, 150);
}

/** Two tall sash windows per bay under stone lintels, on a sill: the Groningen canal-house storey. */
function canalStorey(frame: string, lintel: string) {
  return (p: Paint) => {
    for (const cx of [1, 3]) {
      const w = 0.95 * PX, h = 1.9 * PX, x = cx * PX - w / 2, y = p.h - 0.9 * PX - h;
      fill(p, x - 4, y - 9, w + 8, 9, lintel, 200);           // lintel
      fill(p, x - 3, y + h, w + 6, 5, lintel, 200);           // sill
      sash(p, x, y, w, h, frame);
    }
  };
}

export type StyleName = 'brickRed' | 'brickBrown' | 'brickYellow' | 'plaster' | 'modern' | 'warehouse' | 'plain';
export type ShopName = 'shopDark' | 'shopRed' | 'shopWhite';

interface StyleDef { far: number; draw: (p: Paint) => void }

const STYLES: Record<StyleName, StyleDef> = {
  brickRed: {
    far: 0x7e4033,
    draw: (p) => { bricks(p, [138, 60, 46], [178, 168, 152]); canalStorey('#f1efe8', '#d8d2c4')(p); },
  },
  brickBrown: {
    far: 0x5e4034,
    draw: (p) => { bricks(p, [96, 58, 44], [150, 140, 126]); canalStorey('#ece8dc', '#c8bfae')(p); },
  },
  brickYellow: {
    far: 0xb39466,
    draw: (p) => { bricks(p, [192, 158, 104], [214, 204, 184]); canalStorey('#2f4a3a', '#e8e2d4')(p); },
  },
  plaster: {
    far: 0xd6cfbf,
    draw: (p) => {
      plaster(p, [238, 234, 224]);
      fill(p, 0, p.h - 6, p.w, 6, '#d2cbbd', 220); // string course between storeys
      canalStorey('#3c4740', '#e2dccd')(p);
    },
  },
  modern: {
    far: 0x7b8086,
    draw: (p) => {
      fill(p, 0, 0, p.w, p.h, '#8d9296', 180);                       // panels
      const top = 0.35 * PX, bottom = p.h - 0.85 * PX;
      glass(p, 0, top, p.w, bottom - top);
      for (let i = 0; i <= 3; i++) fill(p, (i * p.w) / 3 - 2, top, 4, bottom - top, '#33373b', 120); // mullions
      fill(p, 0, top - 3, p.w, 3, '#33373b', 120);
      fill(p, 0, bottom, p.w, 3, '#33373b', 120);
    },
  },
  warehouse: {
    far: 0x6a3c30,
    draw: (p) => {
      bricks(p, [112, 56, 44], [140, 128, 112]);
      // One loading-door window per bay, with green and white shutters folded open.
      const w = 1.1 * PX, h = 1.8 * PX, x = 2 * PX - w / 2, y = p.h - 0.8 * PX - h;
      for (const sx of [x - w / 2 - 2, x + w + 2]) {
        fill(p, sx, y, w / 2, h, '#2f5a3c', 190);
        p.d.strokeStyle = '#e6e2d6'; p.d.lineWidth = 3;
        p.d.beginPath(); p.d.moveTo(sx + 2, y + 2); p.d.lineTo(sx + w / 2 - 2, y + h - 2);
        p.d.moveTo(sx + w / 2 - 2, y + 2); p.d.lineTo(sx + 2, y + h - 2); p.d.stroke();
      }
      fill(p, x - 3, y - 10, w + 6, 10, '#b8ab94', 200);
      sash(p, x, y, w, h, '#e6e2d6');
    },
  },
  plain: {
    far: 0x7a4a3c,
    draw: (p) => bricks(p, [124, 62, 50], [160, 150, 134]),
  },
};

/** A shop's ground floor: big display glass with a lit interior, a door, a sign band. One bay wide, SHOP_FLOOR tall. */
function shopfront(frame: string, sign: string) {
  return (p: Paint) => {
    fill(p, 0, 0, p.w, p.h, frame, 140);
    const sb = 0.5 * PX;
    fill(p, 0, 0, p.w, sb, sign, 160);                       // sign band
    fill(p, 0, sb, p.w, 3, '#1d1f21', 140);
    const plinth = 0.4 * PX, doorW = 1.0 * PX, f = 6;
    // Display window on the left, door on the right.
    glass(p, f, sb + f, p.w - doorW - 3 * f, p.h - sb - plinth - f, true);
    // A suggestion of what's inside: shelves and goods catching the light.
    for (let i = 0; i < 10; i++) {
      p.d.fillStyle = `hsla(${p.rand() * 360},40%,${45 + p.rand() * 20}%,0.35)`;
      p.d.fillRect(f + 8 + p.rand() * (p.w - doorW - 5 * f - 30), p.h - plinth - 20 - p.rand() * 70, 10 + p.rand() * 20, 8 + p.rand() * 18);
    }
    fill(p, 0, p.h - plinth, p.w, plinth, '#3a3a3c', 200);    // stone plinth
    const dx = p.w - doorW - f;
    glass(p, dx + 5, sb + f + 5, doorW - 10, p.h - sb - f - 10, true);
    p.d.strokeStyle = frame; p.d.lineWidth = 6; p.d.strokeRect(dx + 3, sb + f + 3, doorW - 6, p.h - sb - f - 6);
    fill(p, dx + doorW - 16, p.h * 0.62, 4, 14, '#c9c2b0', 60); // handle
  };
}

const SHOPS: Record<ShopName, (p: Paint) => void> = {
  shopDark: shopfront('#26292c', '#1c3d5a'),
  shopRed: shopfront('#5a1e1a', '#d9cfb5'),
  shopWhite: shopfront('#e8e4da', '#2c2c2c'),
};

const texCache = new Map<string, THREE.MeshStandardMaterial>();

function material(name: string, w: number, h: number, seed: number, draw: (p: Paint) => void) {
  let m = texCache.get(name);
  if (m) return m;
  const c = canvasPair(w, h);
  draw({ d: c.d, r: c.r, w, h, rand: rng(seed) });
  const map = new THREE.CanvasTexture(c.dc), rough = new THREE.CanvasTexture(c.rc);
  for (const t of [map, rough]) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; }
  map.colorSpace = THREE.SRGBColorSpace;
  m = new THREE.MeshStandardMaterial({ map, roughnessMap: rough, roughness: 1, vertexColors: true });
  texCache.set(name, m);
  return m;
}

/** The near (textured) wall material of a facade style; UVs in bays × storeys. */
export const facadeMaterial = (s: StyleName) =>
  material(s, BAY * PX, Math.round(STOREY * PX), s.length * 131 + 7, STYLES[s].draw);

/** A shopfront ground floor; UVs in bays × the whole floor height. */
export const shopMaterial = (s: ShopName) =>
  material(s, BAY * PX, Math.round(SHOP_FLOOR * PX), s.length * 97 + 3, SHOPS[s]);

/** Flat colour of a style for far LOD boxes. */
export const farColor = (s: StyleName) => new THREE.Color(STYLES[s].far);

/**
 * Roof tiles: courses of overlapping pantiles in neutral grey, tinted per building by vertex colour (dark tile,
 * slate, the odd orange pantile). UVs in metres: u along the ridge, v down the slope. 2 m tile.
 */
export const roofMaterial = (() => {
  let m: THREE.MeshStandardMaterial | undefined;
  return () => {
    if (m) return m;
    const size = 256, c = canvasPair(size, size), rand = rng(401);
    const rows = 8, cols = 10, rh = size / rows, cw = size / cols;
    c.d.fillStyle = grey(120); c.d.fillRect(0, 0, size, size);
    c.r.fillStyle = grey(200); c.r.fillRect(0, 0, size, size);
    for (let r = 0; r < rows; r++)
      for (let i = -1; i < cols; i++) {
        const x = (i + (r % 2) * 0.5) * cw, y = r * rh, v = 150 + rand() * 50;
        const g = c.d.createLinearGradient(x, 0, x + cw, 0);
        g.addColorStop(0, grey(v * 0.75)); g.addColorStop(0.5, grey(v)); g.addColorStop(1, grey(v * 0.7));
        c.d.fillStyle = g; c.d.fillRect(x + 1, y + 1, cw - 2, rh - 2);
        c.d.fillStyle = 'rgba(0,0,0,0.35)'; c.d.fillRect(x + 1, y + rh - 5, cw - 2, 4); // shadow of the course above
      }
    const map = new THREE.CanvasTexture(c.dc), rough = new THREE.CanvasTexture(c.rc);
    for (const t of [map, rough]) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 8; t.repeat.set(0.5, 0.5); }
    map.colorSpace = THREE.SRGBColorSpace;
    m = new THREE.MeshStandardMaterial({ map, roughnessMap: rough, roughness: 0.85, vertexColors: true });
    return m;
  };
})();

/** Roof colours: mostly dark glazed tile and slate, some red and orange pantiles. */
const ROOF_PALETTE = [0x2f2f33, 0x3a3735, 0x45494f, 0x4a2a24, 0x6b3526, 0x8a4a2e];

// ---------------------------------------------------------------------------------------------------------------
// Choosing a look

export interface Look {
  style: StyleName;
  shop?: ShopName;
  /** Wall tint (vertex colour): brightness variation, or the tagged `building:colour` on plaster. */
  tint: THREE.Color;
  roofTint: THREE.Color;
  /** `roofTint` is the real roof's colour (its tags, or the aerial photo), not one from the seeded palette. */
  roofTagged: boolean;
}

// OSM colour names that are not CSS colour names.
const EXTRA_COLOURS: Record<string, number> = {
  cream: 0xf3ead2, anthracite: 0x383e42, terracotta: 0xb5583c, sand: 0xd8c59a, ochre: 0xc98a2b, offwhite: 0xf2efe6,
  darkgrey: 0x4f5154, lightbrown: 0xb08a66, darkbrown: 0x4a3324, // CSS darkgrey is lighter than grey, CSS brown is red
  brick: 0x8a3c2e, redbrown: 0x7a3b2e, brownred: 0x7a3b2e, yellowbrown: 0xa9864a, greybrown: 0x6f6257,
};
const CSS_NAMES = THREE.Color.NAMES as Record<string, number>;

/**
 * An OSM colour tag as a colour: a hex code (`#a0522d`, `a0522d`, `#fff`) or a name (`red`, `dark_grey`,
 * `light_brown`). Of a list (`red;white`) the first counts. Undefined when it is not a colour we know.
 */
export function tagColor(v: string | undefined): THREE.Color | undefined {
  const s = v?.split(';')[0].trim().toLowerCase();
  if (!s) return undefined;
  const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(s)?.[1];
  if (hex) return new THREE.Color().setStyle('#' + hex, THREE.SRGBColorSpace);
  const named = (n: string) => { const h = EXTRA_COLOURS[n] ?? CSS_NAMES[n]; return h === undefined ? undefined : new THREE.Color(h); };
  const name = s.replace(/[^a-z]/g, '').replace(/gray/g, 'grey');
  const whole = named(name);
  if (whole) return whole;
  // `light_brown`, `dark_orange`: shade the base colour.
  const shade = /^(light|dark)(.+)$/.exec(name), base = shade && named(shade[2]);
  return base ? base.lerp(new THREE.Color(shade![1] === 'light' ? 0xffffff : 0x000000), 0.35) : undefined;
}

/**
 * The brick texture closest to a wall colour, or undefined when no brick comes close (white, grey, blue…).
 * `minSat`: how colourful it must be to count as brick; lower for colours from photos, which are duller than tags.
 */
function brickFor(c: THREE.Color, minSat = 0.2): StyleName | undefined {
  const { h, s, l } = c.getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace), deg = h * 360;
  if (s < minSat || l > 0.8 || l < 0.08) return undefined;
  if (deg <= 30 || deg >= 340) return l < 0.32 ? 'brickBrown' : 'brickRed';
  if (deg <= 65) return l < 0.45 ? 'brickBrown' : 'brickYellow';
  return undefined;
}

// Wall colours seen in street-level photos, by BAG building number: made by scripts/facade-colours.mjs.
let seenWalls: Record<string, string> | undefined;

/** Loads the street-photo wall colours, if the file is there. Never rejects: without it walls keep their guessed colours. */
export async function loadFacadeColours() {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}facade-colours.json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    seenWalls = (await res.json()).colours;
    console.info(`Wall colours from street photos: ${Object.keys(seenWalls ?? {}).length} buildings on file`);
  } catch (err) {
    console.warn('No street-photo wall colours: walls keep their guessed colours', err);
  }
}

const OLD_ARCHITECTURE = new Set(['neoclassicism', 'classicism', 'renaissance', 'baroque', 'gothic', 'romanesque', 'neo-gothic', 'neo-renaissance', 'art_nouveau', 'amsterdam_school', 'eclectic']);
const MODERN_MATERIALS = new Set(['glass', 'metal', 'concrete', 'panel', 'steel', 'aluminium', 'metal_plates', 'mirror']);
const PLASTER_MATERIALS = new Set(['plaster', 'stucco', 'render', 'plastered', 'cement', 'cement_block', 'masonry']);
const BRICK_MATERIALS = new Set(['brick', 'bricks', 'clinker', 'clinker_brick']);
// Materials with no texture of their own: plaster in the material's usual colour (unless a colour is tagged too).
const MATERIAL_COLOURS: Record<string, number> = {
  stone: 0xb3aa98, sandstone: 0xc9b388, limestone: 0xcfc8b4, marble: 0xe4e1d8, granite: 0x8d8a86,
  wood: 0x7a5a3c, timber_framing: 0xd9cfb8, slate: 0x4a4e55,
};
const ROOF_MATERIAL_COLOURS: Record<string, number> = {
  roof_tiles: 0x7a3d2a, tile: 0x7a3d2a, tiles: 0x7a3d2a, slate: 0x3a3d42, copper: 0x5f9a86, zinc: 0x7c8186,
  metal: 0x70757a, metal_sheet: 0x70757a, thatch: 0x8a7a55, grass: 0x5d7a3a, concrete: 0x77777a,
  tar_paper: 0x2c2c2e, bitumen: 0x2c2c2e, gravel: 0x8a857c, glass: 0x7f93a3, solar_panels: 0x1e2a44,
};

const RETAIL = new Set(['retail', 'commercial', 'kiosk', 'supermarket']);

/**
 * The look of one building, from its tags and a random seeded by its footprint, so it never changes between
 * visits. `shopChance`: how likely an untagged ground floor on its street is a shop (high in the centre).
 * `seenRoof`: the roof's colour in the aerial photo, used when the tags give none.
 */
export function pickLook(t: Record<string, string>, seed: number, size: { area: number; eave: number }, shopChance: number, seenRoof?: THREE.Color): Look {
  const rand = rng(seed);
  const material = (t['building:material'] ?? t['building:facade:material'] ?? '').split(';')[0].trim().toLowerCase();
  const tagged = tagColor(t['building:colour'] ?? t['building:facade:colour']);
  // The wall as street-level photos show it; a tagged colour knows better.
  const seen = tagged || !t['ref:bag'] ? undefined : tagColor(seenWalls?.[bagId(t['ref:bag'])]);
  const seenBrick = seen && brickFor(seen, 0.12);
  const materialColour = MATERIAL_COLOURS[material];
  const kind = t.building ?? 'yes';
  // Built before the war, or listed: whatever its size, never the glass-and-panel block of the size rules below.
  const built = parseInt(/\d{4}/.exec(t.start_date ?? '')?.[0] ?? '', 10);
  const old = built < 1940 || !!t.historic || !!t.heritage || OLD_ARCHITECTURE.has(t['building:architecture'] ?? '');
  // A tagged colour that is a brick's says brick, even where the material says stone (brick walls, stone trim).
  const taggedBrick = tagged && brickFor(tagged);
  let style: StyleName;
  if (['garage', 'garages', 'shed', 'hut', 'carport', 'roof', 'service'].includes(kind) || size.area < 25) style = 'plain';
  else if (MODERN_MATERIALS.has(material)) style = 'modern';
  else if (PLASTER_MATERIALS.has(material) || (materialColour && !taggedBrick)) style = 'plaster';
  else if (['warehouse', 'industrial', 'manufacture'].includes(kind)) style = 'warehouse';
  else if (['office', 'university', 'hospital', 'school', 'college', 'hotel'].includes(kind) && (size.eave > 14 || size.area > 1200) && !old) style = 'modern';
  else if ((size.eave > 20 || size.area > 2500) && !old) style = 'modern';
  else if (['church', 'cathedral', 'chapel'].includes(kind)) style = 'brickBrown';
  else {
    // A street of canal houses: mostly red and brown brick, some yellow brick, some plastered.
    const r = rand();
    style = r < 0.38 ? 'brickRed' : r < 0.64 ? 'brickBrown' : r < 0.8 ? 'brickYellow' : 'plaster';
    if (BRICK_MATERIALS.has(material) && style === 'plaster') style = 'brickRed';
    // A tagged colour decides: the brick of that colour, or — no brick being white, grey or blue — painted plaster.
    if (tagged) style = brickFor(tagged) ?? 'plaster';
    else if (seen) style = seenBrick ?? 'plaster';
  }
  // A big block guessed to be glass and panels, but seen to be brick.
  if (style === 'modern' && seenBrick && !MODERN_MATERIALS.has(material)) style = seenBrick;
  const tint = new THREE.Color(1, 1, 1).multiplyScalar(0.86 + rand() * 0.2);
  // A photographed white wall is grey in the photo (overcast, shade): lift what is not brick towards its paint.
  const seenPaint = seen && !seenBrick ? seen.clone().multiplyScalar(Math.min(1.6, 0.9 / Math.max(seen.r, seen.g, seen.b, 0.01))) : undefined;
  const wallColour = tagged ?? (materialColour === undefined ? undefined : new THREE.Color(materialColour)) ?? seenPaint;
  if (wallColour && style === 'plaster') tint.copy(wallColour).lerp(new THREE.Color(1, 1, 1), 0.1);
  else if (wallColour && style === 'modern') tint.copy(wallColour).lerp(new THREE.Color(1, 1, 1), 0.25);
  const roofPick = Math.floor(rand() * ROOF_PALETTE.length); // drawn even when unused, so the shop draw below stays put
  const roofMat = ROOF_MATERIAL_COLOURS[(t['roof:material'] ?? '').split(';')[0].trim().toLowerCase()];
  const roofTag = tagColor(t['roof:colour']) ?? (roofMat === undefined ? undefined : new THREE.Color(roofMat)) ?? seenRoof?.clone();
  // `roof:colour=black` is common, and pure black would swallow the tile texture and all light.
  if (roofTag) { const hsl = roofTag.getHSL({ h: 0, s: 0, l: 0 }, THREE.SRGBColorSpace); if (hsl.l < 0.12) roofTag.setHSL(hsl.h, hsl.s, 0.12, THREE.SRGBColorSpace); }
  const roofTint = roofTag ?? new THREE.Color(ROOF_PALETTE[roofPick]);

  const tallEnough = size.eave >= SHOP_FLOOR + 1.5 && style !== 'plain' && style !== 'warehouse';
  const tagShop = !!t.shop || !!t.amenity || RETAIL.has(kind);
  const shopNames: ShopName[] = ['shopDark', 'shopRed', 'shopWhite'];
  const shop = tallEnough && (tagShop || rand() < shopChance) ? shopNames[Math.floor(rand() * 3)] : undefined;
  return { style, shop, tint, roofTint, roofTagged: !!roofTag };
}
