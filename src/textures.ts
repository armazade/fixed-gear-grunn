import * as THREE from 'three';

/**
 * Procedural ground textures, drawn once on a canvas and cached. Every texture tiles seamlessly and is seeded, so
 * the city looks the same on every visit. Geometry carries world-space UVs in metres (see `world.ts`); each
 * texture's `repeat` turns metres into texture tiles, so a pattern runs on unbroken across neighbouring ways.
 */

/** Small fast seeded PRNG (mulberry32): returns floats in [0, 1). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Draw = (ctx: CanvasRenderingContext2D, size: number, rand: () => number) => void;

const cache = new Map<string, THREE.CanvasTexture>();

/** A cached, tiling texture of `px` pixels covering `metres` of ground. */
function make(name: string, px: number, metres: number, seed: number, draw: Draw, srgb = true) {
  let tex = cache.get(name);
  if (tex) return tex;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = px;
  const ctx = canvas.getContext('2d')!;
  draw(ctx, px, rng(seed));
  tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1 / metres, 1 / metres);
  tex.anisotropy = 8; // three clamps this to what the GPU supports
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  cache.set(name, tex);
  return tex;
}

/** Calls `f` at (x, y) and at its wrapped copies, so shapes crossing the canvas edge continue on the other side. */
function wrapped(size: number, x: number, y: number, reach: number, f: (x: number, y: number) => void) {
  for (const ox of [-size, 0, size])
    for (const oy of [-size, 0, size])
      if (x + ox > -reach && x + ox < size + reach && y + oy > -reach && y + oy < size + reach) f(x + ox, y + oy);
}

const rgb = (r: number, g: number, b: number, a = 1) => `rgba(${r | 0},${g | 0},${b | 0},${a})`;

/** Fine grain: `n` single-pixel-ish specks, light and dark, of strength `amp` (0..255). */
function grain(ctx: CanvasRenderingContext2D, size: number, rand: () => number, n: number, amp: number, dot = 1.5) {
  for (let i = 0; i < n; i++) {
    const v = rand() < 0.5 ? 0 : 255;
    ctx.fillStyle = rgb(v, v, v, (rand() * amp) / 255);
    const s = dot * (0.5 + rand());
    ctx.fillRect(rand() * size, rand() * size, s, s);
  }
}

/** Large soft blotches (wear, patches, oil) that break up the tiling at a distance. */
function blotches(ctx: CanvasRenderingContext2D, size: number, rand: () => number, n: number, amp: number) {
  for (let i = 0; i < n; i++) {
    const x = rand() * size, y = rand() * size, r = size * (0.05 + rand() * 0.15);
    const v = rand() < 0.5 ? 0 : 255, a = (rand() * amp) / 255;
    wrapped(size, x, y, r, (cx, cy) => {
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, rgb(v, v, v, a));
      g.addColorStop(1, rgb(v, v, v, 0));
      ctx.fillStyle = g;
      ctx.fillRect(cx - r, cy - r, r * 2, r * 2);
    });
  }
}

/** Asphalt with stone grain: `base` is the binder colour (grey road, or the red of a fietspad). */
function asphaltDraw(base: [number, number, number]): Draw {
  return (ctx, size, rand) => {
    ctx.fillStyle = rgb(...base);
    ctx.fillRect(0, 0, size, size);
    blotches(ctx, size, rand, 14, 18);
    grain(ctx, size, rand, size * size * 0.18, 40, 1.2);
    // Exposed aggregate: a scatter of slightly lighter chips.
    for (let i = 0; i < size * size * 0.01; i++) {
      const v = 130 + rand() * 60;
      ctx.fillStyle = rgb(v, v * 0.97, v * 0.94, 0.08 + rand() * 0.12);
      ctx.fillRect(rand() * size, rand() * size, 1 + rand() * 2, 1 + rand() * 2);
    }
  };
}

/** Grey road asphalt, 4 m tile. */
export const asphaltTexture = () => make('asphalt', 512, 4, 11, asphaltDraw([92, 92, 96]));

/** Red asphalt of a Dutch fietspad, 4 m tile. */
export const fietspadTexture = () => make('fietspad', 512, 4, 23, asphaltDraw([168, 70, 58]));

/**
 * Klinkers (fired clay bricks) in a 90° herringbone, Groningen's standard pavement. Bricks are 2×1 units of 10 cm.
 * A herringbone staircase — horizontal brick at (k, k), vertical brick at (k, k + 1) — repeats every 4 units across,
 * so a 32-unit canvas (3.2 m) tiles exactly.
 */
export const klinkerTexture = () => make('klinker', 1024, 3.2, 37, (ctx, size, rand) => {
  const units = 32, u = size / units;
  ctx.fillStyle = rgb(70, 62, 56); // sand-filled joints
  ctx.fillRect(0, 0, size, size);
  const palette: [number, number, number][] = [[128, 70, 58], [118, 64, 54], [134, 80, 64], [108, 66, 60], [124, 76, 66], [100, 60, 54]];
  const brick = (x: number, y: number, w: number, h: number) => {
    const [r, g, b] = palette[Math.floor(rand() * palette.length)], k = 0.9 + rand() * 0.15;
    const fill = rgb(r * k, g * k, b * k);
    wrapped(size, x * u, y * u, 2 * u, (px, py) => {
      ctx.fillStyle = fill;
      ctx.fillRect(px + 1.5, py + 1.5, w * u - 3, h * u - 3);
      // A lighter top-left lip and darker bottom-right edge give the bricks a little relief.
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      ctx.fillRect(px + 1.5, py + 1.5, w * u - 3, 2);
      ctx.fillStyle = 'rgba(0,0,0,0.12)';
      ctx.fillRect(px + 1.5, py + h * u - 3.5, w * u - 3, 2);
    });
  };
  // Staircases m = 0..7 sit 4 units apart; each brick is drawn once (in canvas units, wrapped at the edge).
  for (let m = 0; m < units / 4; m++)
    for (let k = 0; k < units; k++) {
      const x = (k + 4 * m) % units;
      brick(x, k, 2, 1);
      brick(x, (k + 1) % units, 1, 2);
    }
  blotches(ctx, size, rand, 20, 22);
  grain(ctx, size, rand, size * size * 0.05, 30, 1.5);
});

/** Setts (cobbles): staggered rows of roughly square, rounded stones of ≈12.5 cm, dark and polished. 2 m tile. */
export const settTexture = () => make('sett', 512, 2, 53, (ctx, size, rand) => {
  const n = 16, s = size / n;
  ctx.fillStyle = rgb(36, 33, 30);
  ctx.fillRect(0, 0, size, size);
  for (let row = 0; row < n; row++)
    for (let col = 0; col < n; col++) {
      const x = (col + (row % 2) * 0.5) * s + (rand() - 0.5) * s * 0.1, y = row * s + (rand() - 0.5) * s * 0.1;
      const w = s * (0.8 + rand() * 0.12), h = s * (0.8 + rand() * 0.12);
      const v = 58 + rand() * 30, warm = rand() * 10;
      wrapped(size, x, y, s, (px, py) => {
        const g = ctx.createRadialGradient(px + w * 0.4, py + h * 0.35, 1, px + w / 2, py + h / 2, w * 0.7);
        g.addColorStop(0, rgb(v + 22 + warm, v + 20, v + 17));
        g.addColorStop(1, rgb(v * 0.7 + warm, v * 0.66, v * 0.62));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.roundRect(px, py, w, h, s * 0.22);
        ctx.fill();
      });
    }
  grain(ctx, size, rand, size * size * 0.06, 30, 1.2);
});

/** Kerb and paving concrete: light grey with fine grain. 2 m tile. */
export const concreteTexture = () => make('concrete', 256, 2, 71, (ctx, size, rand) => {
  ctx.fillStyle = rgb(168, 166, 160);
  ctx.fillRect(0, 0, size, size);
  blotches(ctx, size, rand, 10, 20);
  grain(ctx, size, rand, size * size * 0.3, 35, 1);
});

/**
 * Worn white road paint: alpha carries the wear (used with `alphaTest`), so old markings break up into flakes
 * where tyres run over them. 2 m tile.
 */
export const paintTexture = () => make('paint', 512, 2, 89, (ctx, size, rand) => {
  ctx.fillStyle = rgb(236, 236, 230);
  ctx.fillRect(0, 0, size, size);
  grain(ctx, size, rand, size * size * 0.08, 50, 1.5);
  // Punch worn patches: clusters of holes, more of them in a few spots.
  ctx.globalCompositeOperation = 'destination-out';
  for (let c = 0; c < 18; c++) {
    const cx = rand() * size, cy = rand() * size, spread = size * (0.03 + rand() * 0.1), holes = 30 + rand() * 120;
    for (let i = 0; i < holes; i++) {
      const x = cx + (rand() - 0.5) * spread * 2, y = cy + (rand() - 0.5) * spread * 2, r = 1 + rand() * 4;
      wrapped(size, x, y, r, (px, py) => {
        ctx.fillStyle = `rgba(0,0,0,${0.6 + rand() * 0.4})`;
        ctx.beginPath();
        ctx.arc(px, py, r, 0, Math.PI * 2);
        ctx.fill();
      });
    }
  }
  ctx.globalCompositeOperation = 'source-over';
});
