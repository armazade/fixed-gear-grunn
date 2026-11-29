import { project, bboxAround } from './geo';

export type Pt = [number, number];
export interface Way { tags: Record<string, string>; pts: Pt[] }

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

/** Fetches buildings, roads, water and green areas around the origin. */
export async function loadArea(radiusM: number): Promise<Way[]> {
  const cacheKey = `osm-v1-${radiusM}`;
  const cached = localStorage.getItem(cacheKey);
  let json: any;
  if (cached) json = JSON.parse(cached);
  else {
    const [s, w, n, e] = bboxAround(radiusM);
    const bb = `${s},${w},${n},${e}`;
    const q = `[out:json][timeout:60];(
      way["building"](${bb});
      way["highway"](${bb});
      way["natural"="water"](${bb});
      way["waterway"~"canal|river"](${bb});
      way["leisure"="park"](${bb});
      way["landuse"~"grass|park"](${bb});
    );out geom;`;
    let lastErr: unknown;
    for (const url of ENDPOINTS) {
      try {
        const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q) });
        if (!res.ok) throw new Error(`${res.status}`);
        json = await res.json();
        break;
      } catch (err) { lastErr = err; }
    }
    if (!json) throw lastErr;
    try { localStorage.setItem(cacheKey, JSON.stringify(json)); } catch { /* quota */ }
  }
  return (json.elements as any[])
    .filter((el) => el.type === 'way' && el.geometry)
    .map((el) => ({
      tags: el.tags ?? {},
      pts: el.geometry.map((g: { lat: number; lon: number }) => project(g.lat, g.lon)),
    }));
}
