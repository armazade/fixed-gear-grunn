# Grand Theft Fixie – build plan

Turn the OSM driving game into a fixed-gear bike game, then add a garage for customising the bike.

The world engine (OSM streaming, terrain, buildings, traffic, pedestrians, coins) stays as it is.
Only three areas touch the player's vehicle: **the 3D model**, **the physics block**, and **the camera**.

Line numbers refer to the code as copied from `drive` (commit `6f57b81`) and will drift as you edit.

---

## Where the car lives today

| What | Where |
| --- | --- |
| Player state (`car` object: position, heading, speed, steer, pitch…) | `js/main.js:61` |
| Money / coin balance | `js/main.js:66-72` |
| Input → throttle/steer, speed, braking, steering, collisions, slope | `js/main.js:260-330` |
| Wheel spin animation | `js/main.js:613` |
| Chase camera (distance, height, FOV) | `js/main.js:617-641` |
| Speed HUD | `js/main.js:649` |
| Vehicle sizes (`VEHICLES`) | `js/actors.js:11` |
| Box-based vehicle builder (`VehicleBuilder`) | `js/actors.js:73` |
| Car mesh (`buildCar`) | `js/actors.js:103` |
| Player vehicle entry point (`buildVehicle(type, color, { player: true })`) | `js/actors.js:247` |
| Pedestrian mesh (reuse for the rider) | `js/actors.js:300`, animation at `:353` |
| Road widths incl. `cycleway`, `footway`, `path` | `js/world.js:20` |
| Sidewalk logic | `js/world.js:586` |

---

## Phase 1 – Playable fixie (≈ 1–2 days)

### 1.1 Bike model — `js/actors.js`
- [ ] Add `VEHICLES.fixie` with a narrow footprint (≈ 0.6 m × 1.8 m) for collisions.
- [ ] Add tube helpers to `VehicleBuilder` (cylinder between two points) – the current builder only does boxes.
- [ ] `buildFixie(b, parts)`: frame (top/down/seat tube, stays), fork, two spoked wheels, bars, stem, saddle, crankset + chainring + cog, chain line.
- [ ] Expose `userData.wheels` and `userData.cranks` so `main.js` can animate them.
- [ ] Rider: reuse the pedestrian parts in a riding pose; legs follow the crank angle.
- [ ] Route `buildVehicle('fixie', …)` through `assemble()`.

### 1.2 Fixed-gear physics — `js/main.js:260-330`
- [ ] **Gear ratio drives everything:** `speed = cadence × (chainring / cog) × wheelCircumference`.
      Big ratio = slow acceleration and high top speed; small ratio = punchy, spins out early.
- [ ] **No freewheel:** cranks always rotate with the rear wheel – animate cranks from wheel speed, even when not pedalling.
- [ ] **Realistic speeds:** top speed ≈ 30–45 km/h (replace `maxSpeed = 28` m/s and `accel = 12`).
- [ ] **Turbo (`SHIFT`) → sprint:** short burst limited by a stamina bar instead of a 110 m/s boost.
- [ ] **Skid stop:** holding back (`S`) while moving locks the rear wheel → long, low-grip slide, rear slides out a bit; skid sound + tyre mark later.
- [ ] **Brake setting:** brakeless (skid only) vs. front brake (`SPACE`, strong stop, risk of going over the bars at high speed?).
- [ ] **Backpedalling:** slow reverse/backwards riding at very low speed only.
- [ ] **Hills matter more:** increase the slope factor (`main.js:319`) – climbing is hard, descending spins your legs.
- [ ] **Lean:** roll the bike mesh into turns proportional to speed × turn rate; steering lock shrinks with speed.
- [ ] **Trackstand (stretch):** at ~0 speed, small balance mini-game instead of putting a foot down.

### 1.3 Surfaces — `js/world.js` / `main.js`
- [ ] Remove the off-road traction penalty on `cycleway`, `footway`, `path` (bikes belong there).
- [ ] Optional: bonus coins or speed boost while on cycleways; penalty for riding on the motorway.
- [ ] Check that kerbs/sidewalks (`CURB = 0.13`) don't block the bike – maybe allow hopping kerbs.

### 1.4 Camera & HUD — `js/main.js:617-649`
- [ ] Closer, lower chase camera; less FOV widening (bike speeds are low).
- [ ] HUD: speed, cadence (rpm), current gear ratio (e.g. `48×16 = 3.0`), stamina.

### 1.5 Collisions & money
- [ ] Use the narrow fixie hitbox for obstacle checks.
- [ ] Rethink penalties (`README`: house/tree −€500, vehicle −€1,000, pedestrian −€5,000) – maybe crashes knock you off the bike.

### 1.6 Car vs. bike
- [ ] Decide: replace the car entirely, or keep a car/bike toggle (barely more work – everything else is shared).

---

## Phase 2 – Garage & customisation (≈ 1–2 days)

### 2.1 Parts catalogue — new `js/parts.js`
Data-only list: `{ id, slot, name, price, stats, look }`.

| Slot | Options | Affects |
| --- | --- | --- |
| Frame | colour, track vs. road geometry, steel/alu/carbon | look, weight → acceleration |
| Wheels | box rims, deep-V, tri-spoke, rear disc | look, acceleration vs. top speed |
| Bars | bullhorns, risers, drops, pursuit | look, steering response |
| Chainring | e.g. 42–52 T | gear ratio |
| Cog | e.g. 13–19 T | gear ratio, skid patches |
| Tyres | width, colour | grip, skid length |
| Brakes | none / front | stopping |
| Saddle, grips, tyre colour | colours/styles | look only |

Nice detail: **skid patches** = number of distinct tyre spots a skid can land on, from the reduced gear ratio
(e.g. 48×16 → 1 patch, 47×17 → 17). Show it in the garage; wear tyres faster with few patches.

### 2.2 Garage UI — `index.html`, `style.css`, `js/main.js`
- [ ] "Garage" button + key (e.g. `G`) opens an overlay; pause the ride while open.
- [ ] Slot tabs, part cards with price and stat bars, live 3D preview (rebuild the bike mesh on change).
- [ ] Buy with coin money; equipped vs. owned state.

### 2.3 Persistence
- [ ] Save money, owned parts and equipped setup in `localStorage` (the game doesn't persist anything yet).

---

## Phase 3 – Polish (open-ended)
- [ ] Sounds: freehub-less chain whir, skid screech, bell.
- [ ] Skid marks decals on the road.
- [ ] Tricks: trackstand, skid combos, wheelie, bunny hop – score multiplier.
- [ ] Missions: courier/messenger deliveries between real OSM addresses with a timer.
- [ ] Rename the remaining "drive" wording in the UI (`index.html` place dialog, GitHub link) and update the README controls.

---

## Suggested order
1. Bike model with a placeholder rider → see it in the world.
2. Gear-ratio physics + no-freewheel crank animation.
3. Skid stop + lean.
4. Camera/HUD.
5. Cycleway surfaces.
6. Parts catalogue → garage UI → localStorage.
