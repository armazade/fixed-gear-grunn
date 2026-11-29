import * as THREE from 'three';
import { loadArea } from './osm';
import { buildWorld, Obstacles } from './world';
import { buildBike } from './bike';
import { Fixie } from './fixie';

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x9cc3e0);
scene.fog = new THREE.Fog(0x9cc3e0, 150, 900);
const camera = new THREE.PerspectiveCamera(65, 1, 0.1, 2000);

scene.add(new THREE.HemisphereLight(0xdfefff, 0x445533, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -60, right: 60, top: 60, bottom: -60, far: 300 });
scene.add(sun, sun.target);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), new THREE.MeshLambertMaterial({ color: 0x8a8a80 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

const bike = buildBike();
scene.add(bike.root);
const fixie = new Fixie();
let obstacles = new Obstacles();

const keys = new Set<string>();
addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (e.code === 'KeyR') { fixie.x = 0; fixie.z = 0; fixie.v = 0; fixie.heading = 0; }
});
addEventListener('keyup', (e) => keys.delete(e.code));

const status = document.getElementById('status')!;
loadArea(1200)
  .then((ways) => { obstacles = buildWorld(ways, scene); status.textContent = 'Groningen'; })
  .catch((err) => { status.textContent = 'Could not load map data: ' + err; });

function resize() {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

const speedEl = document.getElementById('speed')!;
const cadEl = document.getElementById('cadence')!;
const camPos = new THREE.Vector3(0, 3, 6);
let last = performance.now();

renderer.setAnimationLoop((now) => {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  const prevX = fixie.x, prevZ = fixie.z;
  fixie.update(dt, {
    pedal: keys.has('KeyW') || keys.has('ArrowUp'),
    resist: keys.has('KeyS') || keys.has('ArrowDown'),
    left: keys.has('KeyA') || keys.has('ArrowLeft'),
    right: keys.has('KeyD') || keys.has('ArrowRight'),
    skid: keys.has('Space'),
  });
  // Front of the bike hitting a wall: stop dead.
  const fx = fixie.x - Math.sin(fixie.heading) * 0.9 * Math.sign(fixie.v || 1);
  const fz = fixie.z - Math.cos(fixie.heading) * 0.9 * Math.sign(fixie.v || 1);
  if (obstacles.hits(fx, fz)) { fixie.x = prevX; fixie.z = prevZ; fixie.v = 0; }

  bike.root.position.set(fixie.x, 0, fixie.z);
  bike.root.rotation.set(0, fixie.heading, 0);
  bike.root.rotateZ(fixie.lean);
  bike.fork.rotation.y = fixie.steer;
  bike.front.rotation.x = -fixie.wheelAngle;
  bike.rear.rotation.x = -fixie.wheelAngle;
  bike.crank.rotation.x = -fixie.crank;

  // Chase camera
  const back = new THREE.Vector3(Math.sin(fixie.heading), 0, Math.cos(fixie.heading));
  const want = new THREE.Vector3(fixie.x, 2.4, fixie.z).addScaledVector(back, 5.5);
  camPos.lerp(want, Math.min(1, dt * 4));
  camera.position.copy(camPos);
  camera.lookAt(fixie.x, 1.1, fixie.z);

  sun.position.set(fixie.x + 40, 80, fixie.z + 30);
  sun.target.position.set(fixie.x, 0, fixie.z);

  speedEl.textContent = `${Math.round(Math.abs(fixie.v) * 3.6)} km/h${fixie.skidding ? ' · SKID' : ''}`;
  cadEl.textContent = `${Math.round(fixie.cadence)} rpm · ${fixie.chainring}×${fixie.cog}`;
  renderer.render(scene, camera);
});
