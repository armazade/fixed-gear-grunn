// Local flat projection around a fixed origin. Groningen is small and flat,
// so an equirectangular projection in metres is accurate enough.
export const ORIGIN = { lat: 53.2194, lon: 6.5665 }; // Grote Markt, Groningen

const R = 6378137;
const cosLat = Math.cos((ORIGIN.lat * Math.PI) / 180);

/** Returns [x, z] in metres. +x = east, -z = north (three.js convention). */
export function project(lat: number, lon: number): [number, number] {
  const x = ((lon - ORIGIN.lon) * Math.PI / 180) * R * cosLat;
  const z = -((lat - ORIGIN.lat) * Math.PI / 180) * R;
  return [x, z];
}

export function bboxAround(radiusM: number): [number, number, number, number] {
  const dLat = (radiusM / R) * 180 / Math.PI;
  const dLon = dLat / cosLat;
  return [ORIGIN.lat - dLat, ORIGIN.lon - dLon, ORIGIN.lat + dLat, ORIGIN.lon + dLon];
}

/** Inverse of `project`: [lat, lon] of the point (x, z) in metres. */
export function unproject(x: number, z: number): [number, number] {
  return [ORIGIN.lat - (z / R) * 180 / Math.PI, ORIGIN.lon + (x / (R * cosLat)) * 180 / Math.PI];
}

/** [south, west, north, east] of the metre rectangle x0..x1, z0..z1 (z grows southwards). */
export function bboxOfRect(x0: number, z0: number, x1: number, z1: number): [number, number, number, number] {
  const [s, w] = unproject(x0, z1), [n, e] = unproject(x1, z0);
  return [s, w, n, e];
}
