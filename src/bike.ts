import * as THREE from 'three';

const WHEEL_R = 0.335;

function tube(a: THREE.Vector3, b: THREE.Vector3, r: number, mat: THREE.Material) {
  const len = a.distanceTo(b);
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 8), mat);
  m.position.copy(a).add(b).multiplyScalar(0.5);
  m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
  m.castShadow = true;
  return m;
}

function wheel(mat: THREE.Material, spokeMat: THREE.Material) {
  const g = new THREE.Group();
  const rim = new THREE.Mesh(new THREE.TorusGeometry(WHEEL_R, 0.025, 8, 32), mat);
  rim.rotation.y = Math.PI / 2;
  g.add(rim);
  for (let i = 0; i < 8; i++) {
    const s = new THREE.Mesh(new THREE.BoxGeometry(0.005, WHEEL_R * 2, 0.005), spokeMat);
    s.rotation.x = (i / 8) * Math.PI;
    g.add(s);
  }
  return g;
}

export interface BikeMesh { root: THREE.Group; front: THREE.Group; rear: THREE.Group; crank: THREE.Group; fork: THREE.Group }

/** A track-style fixed-gear bike built from simple primitives. Faces -z. */
export function buildBike(frameColor = 0x1a7f6e): BikeMesh {
  const frame = new THREE.MeshStandardMaterial({ color: frameColor, roughness: 0.4, metalness: 0.3 });
  const black = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.8 });
  const silver = new THREE.MeshStandardMaterial({ color: 0xcccccc, metalness: 0.8, roughness: 0.3 });
  const root = new THREE.Group();
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

  const rearHub = v(0, WHEEL_R, 0.5), frontHub = v(0, WHEEL_R, -0.5);
  const bb = v(0, 0.3, 0.08), seatTop = v(0, 0.88, 0.22), headTop = v(0, 0.86, -0.38), headBot = v(0, 0.7, -0.42);

  root.add(tube(bb, seatTop, 0.017, frame));            // seat tube
  root.add(tube(seatTop, headTop, 0.017, frame));       // top tube (horizontal, track style)
  root.add(tube(bb, headBot, 0.02, frame));             // down tube
  root.add(tube(headBot, headTop, 0.02, frame));        // head tube
  for (const s of [-0.06, 0.06]) {
    root.add(tube(bb.clone().setX(s), rearHub.clone().setX(s), 0.01, frame));      // chain stays
    root.add(tube(seatTop.clone().setX(s * 0.5), rearHub.clone().setX(s), 0.009, frame)); // seat stays
  }
  // Saddle
  const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.05, 0.26), black);
  saddle.position.set(0, 0.98, 0.24);
  root.add(saddle, tube(seatTop, v(0, 0.96, 0.24), 0.012, silver));

  // Fork + bars rotate with steering around the head tube.
  const fork = new THREE.Group();
  fork.position.copy(headTop);
  const local = (p: THREE.Vector3) => p.clone().sub(headTop);
  for (const s of [-0.05, 0.05]) fork.add(tube(local(headBot).setX(s), local(frontHub).setX(s), 0.012, frame));
  fork.add(tube(v(0, 0, 0), v(0, 0.06, -0.08), 0.012, silver)); // stem
  fork.add(tube(v(-0.2, 0.06, -0.08), v(0.2, 0.06, -0.08), 0.012, silver)); // flat bars (bullhorn-less, city fixie)
  const front = wheel(black, silver);
  front.position.copy(local(frontHub));
  fork.add(front);
  root.add(fork);

  const rear = wheel(black, silver);
  rear.position.copy(rearHub);
  root.add(rear);

  // Crankset: chainring + two arms + pedals. Turns locked to the rear wheel (that is the fixie part).
  const crank = new THREE.Group();
  crank.position.copy(bb);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.008, 6, 24), silver);
  ring.rotation.y = Math.PI / 2; ring.position.x = 0.07;
  crank.add(ring);
  for (const [x, dir] of [[0.08, 1], [-0.08, -1]] as const) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.17, 0.025), silver);
    arm.position.set(x, -0.085 * dir, 0);
    const pedal = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.02, 0.06), black);
    pedal.position.set(x + 0.05 * Math.sign(x), -0.17 * dir, 0);
    crank.add(arm, pedal);
  }
  root.add(crank);
  // Chain line (static)
  root.add(tube(v(0.07, 0.4, 0.08), v(0.07, WHEEL_R + 0.04, 0.5), 0.004, black));
  root.add(tube(v(0.07, 0.2, 0.08), v(0.07, WHEEL_R - 0.04, 0.5), 0.004, black));

  return { root, front, rear, crank, fork };
}

export { WHEEL_R };
