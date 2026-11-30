import * as THREE from 'three';
import { loadArea } from './osm';
import { buildWorld, disposeWorld, GROUND_COLOR, Obstacles, Surfaces } from './world';
import { updateBuildingLod } from './buildings';
import { buildMartinitoren, martinitorenFootprint } from './landmarks';
import { TileStreamer, TILE, START } from './stream';
import { loadAerial } from './aerial';
import { loadBag } from './bag';
import { loadFacadeColours } from './facades';
import { Traffic } from './traffic';
import { buildBike, hitboxOutline } from './bike';
import { Fixie, SURFACES } from './fixie';
import { klinkerTexture } from './textures';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
renderer.shadowMap.enabled = true;
// PCFSoftShadowMap is gone in three r187; PCF with a blur radius gives the same soft edge.
renderer.shadowMap.type = THREE.PCFShadowMap;
document.body.prepend(renderer.domElement);

const FOG = 0xb4cbdc; // hazy horizon: the sky dome fades into exactly this, so far streets dissolve into the sky
const scene = new THREE.Scene();
scene.background = new THREE.Color(FOG);
scene.fog = new THREE.Fog(FOG, 150, 900);
const BASE_FOV = 62;
const camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.1, 2000);

// Gradient sky dome: a back-faced sphere that rides with the camera. Zenith blue → fog colour at the horizon
// → a dull ground tone below it (only seen in the reflections baked from it).
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(1500, 32, 16),
  new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      zenith: { value: new THREE.Color(0x4f86c0) },
      horizon: { value: new THREE.Color(FOG) },
      below: { value: new THREE.Color(0x6d7068) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position.z = gl_Position.w; // always on the far plane
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 zenith, horizon, below;
      varying vec3 vDir;
      void main() {
        float h = vDir.y;
        vec3 c = h > 0.0 ? mix(horizon, zenith, pow(h, 0.55)) : mix(horizon, below, smoothstep(0.0, 0.15, -h));
        gl_FragColor = vec4(c, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }),
);
sky.renderOrder = -1;
sky.frustumCulled = false;
scene.add(sky);

// Bake the sky once into an environment map: gives the standard materials soft sky light and the canals a reflection.
{
  const pmrem = new THREE.PMREMGenerator(renderer);
  const skyScene = new THREE.Scene();
  skyScene.add(sky.clone());
  scene.environment = pmrem.fromScene(skyScene, 0, 0.1, 2000).texture;
  scene.environmentIntensity = 0.35;
  pmrem.dispose();
}

// Warm low-ish sun, cool sky fill from above and a warm bounce from the brick below.
scene.add(new THREE.HemisphereLight(0xcfe0ff, 0x6b5a48, 1.1));
const SUN_DIR = new THREE.Vector3(40, 80, 30).normalize();
const sun = new THREE.DirectionalLight(0xffe7c4, 2.6);
sun.castShadow = true;
const SHADOW_HALF = 60, SHADOW_RES = 2048;
sun.shadow.mapSize.set(SHADOW_RES, SHADOW_RES);
sun.shadow.radius = 3;
sun.shadow.bias = -0.0002;
sun.shadow.normalBias = 0.04; // stops acne on the big flat roads and facades
Object.assign(sun.shadow.camera, { left: -SHADOW_HALF, right: SHADOW_HALF, top: SHADOW_HALF, bottom: -SHADOW_HALF, near: 1, far: 300 });
scene.add(sun, sun.target);

// The shadow camera follows the bike, but only in whole shadow-map texels (measured in the light's own frame),
// so the shadow edges stay put instead of shimmering as the rider moves.
const sunRight = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), SUN_DIR).normalize();
const sunUp = new THREE.Vector3().crossVectors(SUN_DIR, sunRight);
const TEXEL = (SHADOW_HALF * 2) / SHADOW_RES;
const sunCenter = new THREE.Vector3();
function followSun(x: number, z: number) {
  sunCenter.set(x, 0, z);
  const r = Math.round(sunCenter.dot(sunRight) / TEXEL) * TEXEL;
  const u = Math.round(sunCenter.dot(sunUp) / TEXEL) * TEXEL;
  const d = sunCenter.dot(SUN_DIR);
  sunCenter.copy(sunRight).multiplyScalar(r).addScaledVector(sunUp, u).addScaledVector(SUN_DIR, d);
  sun.target.position.copy(sunCenter);
  sun.position.copy(sunCenter).addScaledVector(SUN_DIR, 120);
}

// Optional ambient occlusion (O toggles it): contact shadows where facades meet the street. Off by default
// because it costs real frame time; built lazily the first time it is switched on.
let composer: EffectComposer | null = null;
let aoOn = false;
function buildComposer() {
  const c = new EffectComposer(renderer);
  c.addPass(new RenderPass(scene, camera));
  const ao = new GTAOPass(scene, camera, innerWidth, innerHeight);
  ao.updateGtaoMaterial({ radius: 1.5, distanceExponent: 1.5, thickness: 2, scale: 1 });
  ao.blendIntensity = 0.8;
  c.addPass(ao);
  c.addPass(new OutputPass()); // tone mapping + sRGB, as the renderer does when drawing directly
  c.setPixelRatio(1); // AO at full retina resolution costs several times the whole frame; 1× is plenty for soft occlusion
  c.setSize(innerWidth, innerHeight);
  return c;
}

// The ground follows the bike (see the loop), so it never runs out however far the map streams. Off the mapped
// ways the city floor is faded klinker; UVs are in metres like the streets', and the plane moves in whole texture
// tiles so the pattern stays put under the rider.
const GROUND_TILE = 3.2; // klinker texture repeat, m
const groundGeo = new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2);
{
  const p = groundGeo.attributes.position, uv = groundGeo.attributes.uv;
  for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i), p.getZ(i));
}
const ground = new THREE.Mesh(groundGeo, new THREE.MeshStandardMaterial({
  map: klinkerTexture(), color: GROUND_COLOR, roughness: 0.95,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // behind the tiles' photo-tinted ground, 1 mm above
}));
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

// Kerbs: riding up one jolts and slows you; hitting it square at speed is a failed bunny hop. Riding down is fine.
const KERB_STEP = 0.06;      // m of rise between two frames that counts as hitting a kerb (ramps rise slower)
const HOP_FAIL_SPEED = 5.5;  // m/s (≈20 km/h)
let jolt = 0;                // camera dip after a kerb hit, 1 → 0
function kerbCheck(prevX: number, prevZ: number) {
  if (fixie.v < 0.5 || fixie.crashed > 0) return;
  const before = surfaces.kerbAt(prevX, prevZ)?.h ?? 0, now = surfaces.kerbAt(fixie.x, fixie.z);
  if (!now || now.h - before < KERB_STEP) return;
  // Angle to the kerb line: |cos| near 0 means riding straight at it.
  const along = Math.abs(-Math.sin(fixie.heading) * now.dx - Math.cos(fixie.heading) * now.dz);
  if (along < 0.5 && fixie.v > HOP_FAIL_SPEED) { fixie.crash('KERB!'); return; }
  fixie.v *= Math.max(0.6, 0.85 - fixie.v * 0.03); // a harder knock the faster you hit it
  jolt = 1;
}

const keys = new Set<string>();
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyR') resetBike();
  if (e.code === 'KeyO' && !e.repeat) { aoOn = !aoOn; if (aoOn && !composer) composer = buildComposer(); }
  if (e.code === 'KeyH') bike.hitbox.visible = !bike.hitbox.visible;
  if (e.code === 'KeyB' && !e.repeat) fixie.brakes = fixie.brakes === 'none' ? 'front' : 'none';
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => keys.clear()); // a key released while the tab is unfocused never fires keyup

const status = document.getElementById('status')!;
// Beyond the start area the map streams in tiles as the rider approaches them.
const streamer = new TileStreamer({
  load(ways, owner, aerial, bag) {
    traffic.add(ways, owner);
    return buildWorld(ways, scene, obstacles, surfaces, owner, aerial, bag);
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
// The start area's aerial photos (real roof and street colours) and 3DBAG table (real building heights),
// fetched alongside the map, with the wall colours sampled from street photos.
const startTiles: [number, number][] = [];
for (let i = START.min; i <= START.max; i++) for (let j = START.min; j <= START.max; j++) startTiles.push([i, j]);
Promise.all([loadArea(1200, (message) => { status.textContent = message; }), loadAerial(startTiles, TILE), loadBag(startTiles, TILE), loadFacadeColours()])
  .then(([ways, aerial, bag]) => {
    buildWorld(ways, scene, obstacles, surfaces, 'start', aerial, bag);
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
  composer?.setSize(innerWidth, innerHeight);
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
  kerbCheck(prevX, prevZ);
  jolt = Math.max(0, jolt - dt * 5);

  if (mapReady) streamer.update(fixie.x, fixie.z, now / 1000);
  updateBuildingLod(fixie.x, fixie.z);
  traffic.update(dt, fixie);
  ground.position.set(Math.round(fixie.x / GROUND_TILE) * GROUND_TILE, 0, Math.round(fixie.z / GROUND_TILE) * GROUND_TILE);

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
  camera.position.y -= 0.08 * jolt * jolt;
  // Aim a bit ahead of the bike so it sits in the lower third of the frame.
  camera.lookAt(fixie.x - back.x * 2, bikeY + 1.0, fixie.z - back.z * 2);
  // Slight FOV widening at speed for a sense of pace; eased so it doesn't pump on every pedal stroke.
  const fov = BASE_FOV + speed01 * speed01 * 12;
  if (Math.abs(camera.fov - fov) > 0.01) {
    camera.fov += (fov - camera.fov) * Math.min(1, dt * 3);
    camera.updateProjectionMatrix();
  }

  followSun(fixie.x, fixie.z);
  sky.position.copy(camera.position);

  const flag = fixie.crashed > 0 ? ` · ${fixie.crashCause}` : fixie.skidding ? ' · SKID' : fixie.sprinting ? ' · SPRINT' : '';
  speedEl.textContent = `${Math.round(Math.abs(fixie.v) * 3.6)} km/h${flag}`;
  cadEl.textContent = `${Math.round(fixie.cadence)} rpm · ${fixie.brakes === 'front' ? 'front brake' : 'brakeless'}`;
  const gear = `${fixie.chainring}×${fixie.cog} = ${fixie.ratio.toFixed(2)}`;
  if (gearEl.textContent !== gear) gearEl.textContent = gear;
  staminaEl.style.width = `${fixie.stamina * 100}%`;
  staminaEl.classList.toggle('winded', fixie.winded);
  if (surf.label !== shownSurface) surfaceEl.textContent = shownSurface = surf.label;
  if (aoOn && composer) composer.render(dt);
  else renderer.render(scene, camera);
});
if (import.meta.env.DEV) Object.assign(window, { __dbg: { fixie, surfaces, scene, camera } }); // TEMP R3 check
