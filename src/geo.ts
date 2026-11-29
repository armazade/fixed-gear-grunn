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
