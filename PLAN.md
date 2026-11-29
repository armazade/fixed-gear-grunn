# Groningen Fixie – plan

A fixed-gear bike game in Groningen, built from scratch on OpenStreetMap data and three.js.
Written as a clean rewrite: no code copied from other projects.

## Done (v0.1)
- [x] Vite + TypeScript project, three.js from npm
- [x] Local metre projection around Grote Markt (`src/geo.ts`)
- [x] Overpass loader for buildings, roads, cycleways, water, parks, cached in localStorage (`src/osm.ts`)
- [x] Buildings extruded from OSM height/levels, brick palette; roads, red fietspaden, canals (`src/world.ts`)
- [x] Building collision via spatial grid + point-in-polygon
- [x] Fixie mesh: track frame, spoked wheels, crankset locked to rear wheel (`src/bike.ts`)
- [x] Fixed-gear physics: no coasting, back-pressure braking, skid stops, gear ratio, cadence, lean (`src/fixie.ts`)

## Next
- [ ] Tile streaming beyond the 1.2 km starting area
- [ ] Cobblestones (`surface=sett`) slow you down and shake the camera
- [ ] Other cyclists on the fietspaden, cars and buses on roads
- [ ] Bridges over the Diepenring, Martinitoren landmark
- [ ] Gear selection (chainring/cog) and a parts shop
- [ ] Touch controls
- [ ] Deploy to GitHub Pages via a GitHub Action (`npm run build` → `dist/`)

## Attribution required
- Map data © OpenStreetMap contributors (ODbL) – shown in the footer
- three.js – MIT, ships in `node_modules/three/LICENSE`
