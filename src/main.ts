import * as THREE from 'three';
import { loadArea } from './osm';
import { buildWorld, disposeWorld, Obstacles, Surfaces } from './world';
import { buildMartinitoren, martinitorenFootprint } from './landmarks';
import { TileStreamer } from './stream';
import { Traffic } from './traffic';
import { buildBike, hitboxOutline } from './bike';
import { Fixie, SURFACES } from './fixie';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9cc3e0);
scene.fog = new THREE.Fog(0x9cc3e0, 150, 900);
const BASE_FOV = 62;
const camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.1, 2000);

scene.add(new THREE.HemisphereLight(0xdfefff, 0x445533, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, far: 300 });
scene.add(sun, sun.target);

// The ground follows the bike (see the loop), so it never runs out however far the map streams.
const ground = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), new THREE.MeshLambertMaterial({ color: 0x8a8a80 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const bike = buildBike();
scene.add(bike.root);
const fixie = new Fixie();
const obstacles = new Obstacles();
const surfaces = new Surfaces();
const traffic = new Traffic(scene, (x, z) => surfaces.heightAt(x, z));

const blocked = (x: number, z: number, h: number) =>
  hitboxOutline(x, z, h).some(([px, pz]) => obstacles.hits(px, pz) || traffic.hits(px, pz));

// The map origin can land in or against a building, which blocks pedalling from the first frame.
// Once the map is loaded, spawn at the nearest spot (searching outward in rings) where the whole
// hitbox is clear, with half a metre of room ahead.
const spawn = { x: 0, z: 0 };
function findSpawn() {
  for (let r = 0; r <= 150; r += 0.5) {
    const steps = Math.max(1, Math.ceil(r * 2 * Math.PI));
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (!blocked(x, z, 0) && !blocked(x, z - 0.5, 0)) { spawn.x = x; spawn.z = z; return; }
    }
  }
}
function resetBike() { fixie.x = spawn.x; fixie.z = spawn.z; fixie.v = 0; fixie.heading = 0; fixie.recover(); }

const keys = new Set<string>();
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyR') resetBike();
  if (e.code === 'KeyH') bike.hitbox.visible = !bike.hitbox.visible;
  if (e.code === 'KeyB' && !e.repeat) fixie.brakes = fixie.brakes === 'none' ? 'front' : 'none';
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear()); // a key released while the tab is unfocused never fires keyup

const status = document.getElementById('status')!;
// Beyond the start area the map streams in tiles as the rider approaches them.
const streamer = new TileStreamer({
  load(ways, owner) {
    traffic.add(ways, owner);
    return buildWorld(ways, scene, obstacles, surfaces, owner);
  },
  unload(owner, group) {
    disposeWorld(group);
    obstacles.remove(owner);
    surfaces.remove(owner);
    traffic.remove(owner);
  },
  status(pending) { status.textContent = pending ? 'Groningen · loading the map ahead…' : 'Groningen'; },
});
let mapReady = false;
loadArea(1200, (message) => { status.textContent = message; })
  .then((ways) => {
    buildWorld(ways, scene, obstacles, surfaces, 'start');
    if (!scene.getObjectByName('Martinitoren')) {
      // The map has no building where the tower stands: put it there anyway, it is the city's landmark.
      const foot = martinitorenFootprint();
      scene.add(buildMartinitoren(foot));
      obstacles.add(foot, 'start');
    }
    traffic.add(ways, 'start');
    streamer.addStartArea(ways);
    mapReady = true;
    findSpawn();
    if (Math.hypot(fixie.x, fixie.z) < 2) resetBike(); // only move the bike if the rider hasn't left the start yet
    status.textContent = 'Groningen';
  })
  .catch((err) => { status.textContent = `Could not load map data (${err}). Reload to try again.`; });

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

const speedEl = document.getElementById('speed')!;
const cadEl = document.getElementById('cadence')!;
const gearEl = document.getElementById('gear')!;
const staminaEl = document.getElementById('stamina-fill')!;
const surfaceEl = document.getElementById('surface')!;
let shownSurface = '';
let shakePhase = 0;
let bikeY = 0;
const camPos = new THREE.Vector3(0, 1.9, 4.2);
let last = performance.now();

renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  fixie.surface = surfaces.at(fixie.x, fixie.z);
  const prevX = fixie.x, prevZ = fixie.z, prevHeading = fixie.heading;
  fixie.update(dt, {
    pedal: keys.has('KeyW') || keys.has('ArrowUp'),
    resist: keys.has('KeyS') || keys.has('ArrowDown'),
    left: keys.has('KeyA') || keys.has('ArrowLeft'),
    right: keys.has('KeyD') || keys.has('ArrowRight'),
    skid: keys.has('Space'),
    sprint: keys.has('ShiftLeft') || keys.has('ShiftRight'),
    brake: keys.has('KeyF'),
  });
  // Any part of the bike + rider footprint hitting a wall: stop dead. If the previous pose was already
  // inside a building (e.g. a reset onto one), let the rider move so they can get out.
  if (blocked(fixie.x, fixie.z, fixie.heading) && !blocked(prevX, prevZ, prevHeading)) {
    fixie.x = prevX; fixie.z = prevZ; fixie.heading = prevHeading; fixie.v = 0;
  }

  if (mapReady) streamer.update(fixie.x, fixie.z, now / 1000);
  traffic.update(dt, fixie);
  ground.position.set(fixie.x, 0, fixie.z);

  // Ride over bridge humps: the bike follows the deck height (looks only; the riding model stays flat).
  const deck = surfaces.heightAt(fixie.x, fixie.z);
  bikeY += (deck - bikeY) * Math.min(1, dt * 12);
  bike.root.position.set(fixie.x, bikeY, fixie.z);
  bike.root.rotation.set(0, fixie.heading, 0);
  bike.root.rotateZ(fixie.lean);
  if (fixie.pitch) {
    // Over the bars: tip forward around the front tyre's contact patch.
    bike.root.translateZ(-0.5).rotateX(-fixie.pitch).translateZ(0.5);
  }
  bike.pose(fixie);

  // Chase camera
  const back = new THREE.Vector3(Math.sin(fixie.heading), 0, Math.cos(fixie.heading));
  // Close and low behind the rider; pulls back a little as speed builds so the road ahead stays readable.
  const speed01 = Math.min(1, Math.abs(fixie.v) / 11.5); // 0 at a standstill, 1 at ≈41 km/h (sprint top speed)
  const want = new THREE.Vector3(fixie.x, bikeY + 1.75 + speed01 * 0.2, fixie.z).addScaledVector(back, 3.8 + speed01 * 0.6);
  camPos.lerp(want, Math.min(1, dt * 4));
  camera.position.copy(camPos);
  // Road shake: bumps come faster the faster you ride; strength builds up to ≈20 km/h. Applied after the lerp so
  // the smoothed chase position is not disturbed.
  const surf = SURFACES[fixie.surface];
  shakePhase += Math.abs(fixie.v) * dt * 7;
  const amp = surf.shake * 0.05 * Math.min(1, Math.abs(fixie.v) / 5.5);
  if (amp > 0) {
    camera.position.y += amp * (Math.sin(shakePhase) * 0.5 + Math.sin(shakePhase * 2.7 + 1) * 0.3 + Math.sin(shakePhase * 4.3 + 2) * 0.2);
    // Sideways along the camera's right axis (perpendicular to `back`), whatever the heading.
    const side = amp * 0.5 * (Math.sin(shakePhase * 1.9 + 3) * 0.6 + Math.sin(shakePhase * 3.7) * 0.4);
    camera.position.x += back.z * side;
    camera.position.z -= back.x * side;
  }
  // Aim a bit ahead of the bike so it sits in the lower third of the frame.
  camera.lookAt(fixie.x - back.x * 2, bikeY + 1.0, fixie.z - back.z * 2);
  // Slight FOV widening at speed for a sense of pace; eased so it doesn't pump on every pedal stroke.
  const fov = BASE_FOV + speed01 * speed01 * 12;
  if (Math.abs(camera.fov - fov) > 0.01) {
    camera.fov += (fov - camera.fov) * Math.min(1, dt * 3);
    camera.updateProjectionMatrix();
  }

  sun.position.set(fixie.x + 40, 80, fixie.z + 30);
  sun.target.position.set(fixie.x, 0, fixie.z);

  const flag = fixie.crashed > 0 ? ' · OVER THE BARS' : fixie.skidding ? ' · SKID' : fixie.sprinting ? ' · SPRINT' : '';
  speedEl.textContent = `${Math.round(Math.abs(fixie.v) * 3.6)} km/h${flag}`;
  cadEl.textContent = `${Math.round(fixie.cadence)} rpm · ${fixie.brakes === 'front' ? 'front brake' : 'brakeless'}`;
  const gear = `${fixie.chainring}×${fixie.cog} = ${fixie.ratio.toFixed(2)}`;
  if (gearEl.textContent !== gear) gearEl.textContent = gear;
  staminaEl.style.width = `${fixie.stamina * 100}%`;
  staminaEl.classList.toggle('winded', fixie.winded);
  if (surf.label !== shownSurface) surfaceEl.textContent = shownSurface = surf.label;
  renderer.render(scene, camera);
});
(window as any).__dbg = { fixie, scene, traffic, surfaces, streamer }; // TEMP-DEBUG
