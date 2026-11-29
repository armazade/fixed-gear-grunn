import * as THREE from 'three';
import type { Pt } from './osm';

export const WHEEL_R = 0.335;
/** Collision footprint of bike + rider in metres, centred on the bike origin. Length runs along the bike. */
export const HITBOX = { width: 0.6, length: 1.8 } as const;

const CRANK_LEN = 0.17;
const PEDAL_X = 0.13;                  // pedal centre, measured from the frame centreline
const GRIP_X = 0.17;                   // where the hands sit on the bars (bar ends are at ±0.2)

const UP = new THREE.Vector3(0, 1, 0);
const _dir = new THREE.Vector3();

/** Orients a unit-height, y-aligned mesh so it spans from `a` to `b` (stretches scale.y to the length). */
export function placeBetween(obj: THREE.Object3D, a: THREE.Vector3, b: THREE.Vector3) {
  _dir.subVectors(b, a);
  const len = _dir.length();
  obj.position.addVectors(a, b).multiplyScalar(0.5);
  if (len > 1e-6) obj.quaternion.setFromUnitVectors(UP, _dir.divideScalar(len));
  obj.scale.y = Math.max(len, 1e-6);
}

/** Cylinder from `a` to `b`. `rEnd` tapers the `b` end (defaults to `r`). */
export function tube(a: THREE.Vector3, b: THREE.Vector3, r: number, mat: THREE.Material, rEnd = r, segments = 8) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rEnd, r, 1, segments), mat);
  placeBetween(m, a, b);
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

// ---------------------------------------------------------------------------------------------
// Rider

const _u = new THREE.Vector3(), _bend = new THREE.Vector3();

/** Two-segment limb (thigh+shin, upper arm+forearm) posed with analytic two-bone IK. */
class Limb {
  /** Knee / elbow and foot / hand position after the last `reach`, in the parent's space. */
  readonly joint = new THREE.Vector3();
  readonly end = new THREE.Vector3();
  private readonly upper: THREE.Mesh;
  private readonly lower: THREE.Mesh;
  private readonly knob: THREE.Mesh;
  private readonly l1: number;
  private readonly l2: number;
  /** Direction the joint bends towards (knees forward, elbows out). */
  private readonly pole: THREE.Vector3;

  constructor(
    parent: THREE.Object3D, mat: THREE.Material, l1: number, l2: number,
    radii: [start: number, joint: number, end: number], pole: THREE.Vector3,
  ) {
    this.l1 = l1; this.l2 = l2; this.pole = pole;
    const seg = (r0: number, r1: number) => {
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, 1, 6), mat);
      m.castShadow = true;
      return m;
    };
    this.upper = seg(radii[0], radii[1]);
    this.lower = seg(radii[1], radii[2]);
    this.knob = new THREE.Mesh(new THREE.IcosahedronGeometry(radii[1], 0), mat);
    this.knob.castShadow = true;
    parent.add(this.upper, this.lower, this.knob);
  }

  /** Bends the limb from `from` towards `target`. Out-of-reach targets get as close as the limb allows. */
  reach(from: THREE.Vector3, target: THREE.Vector3) {
    const { l1, l2 } = this;
    _u.subVectors(target, from);
    const d = THREE.MathUtils.clamp(_u.length(), Math.abs(l1 - l2) + 1e-3, l1 + l2 - 1e-3);
    _u.normalize();
    // Law of cosines: angle at the hip/shoulder between the reach line and the upper segment.
    const cos = (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d);
    const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
    _bend.copy(this.pole).addScaledVector(_u, -this.pole.dot(_u)).normalize();
    this.joint.copy(from).addScaledVector(_u, l1 * cos).addScaledVector(_bend, l1 * sin);
    this.end.subVectors(target, this.joint).setLength(l2).add(this.joint);
    placeBetween(this.upper, from, this.joint);
    placeBetween(this.lower, this.joint, this.end);
    this.knob.position.copy(this.joint);
  }
}

const ANKLE_ABOVE_PEDAL = new THREE.Vector3(0, 0.07, 0.06);  // ball of the foot on the pedal, heel behind it
const FOOT_ABOVE_PEDAL = new THREE.Vector3(0, 0.045, 0.03);

interface Rider {
  group: THREE.Group;
  /** All inputs in bike-root space. Index 0 = left, 1 = right. */
  update(pedals: THREE.Vector3[], grips: THREE.Vector3[], steer: number): void;
}

/** Low-poly rider in a city-fixie riding pose, sized for the bike below (saddle top ≈ 1.0 m). */
function buildRider(): Rider {
  const mat = (color: number) => new THREE.MeshStandardMaterial({ color, roughness: 0.85, flatShading: true });
  const skin = mat(0xd9a07a), jersey = mat(0xe0a526), pants = mat(0x2c3d5a), shoe = mat(0x1b1b1b), cap = mat(0x1a1a1a);
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const group = new THREE.Group();
  group.name = 'rider';

  const pelvis = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.13, 0.2), pants);
  pelvis.position.set(0, 1.08, 0.22);
  pelvis.castShadow = true;
  group.add(pelvis);
  const hips = [v(-0.09, 1.06, 0.22), v(0.09, 1.06, 0.22)];

  // Upper body pivots at the pelvis so the shoulders can twist a little towards the bars when steering.
  const chest = new THREE.Group();
  chest.position.set(0, 1.1, 0.2);
  group.add(chest);
  const torso = tube(v(0, 0, 0), v(0, 0.32, -0.38), 0.115, jersey, 0.15, 6);
  torso.scale.x = 1.1; torso.scale.z = 0.7;       // broad and flat; local x stays world x for a y–z tube
  chest.add(torso);
  chest.add(tube(v(0, 0.3, -0.37), v(0, 0.4, -0.46), 0.045, skin, 0.045, 6)); // neck
  const head = new THREE.Group();
  head.position.set(0, 0.47, -0.5);
  const skull = new THREE.Mesh(new THREE.IcosahedronGeometry(0.105, 1), skin);
  const crown = new THREE.Mesh(new THREE.SphereGeometry(0.112, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2), cap);
  crown.position.y = 0.01;
  const brim = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.012, 0.08), cap);
  brim.position.set(0, 0.02, -0.12);
  for (const m of [skull, crown, brim]) m.castShadow = true;
  head.add(skull, crown, brim);
  chest.add(head);
  const shoulders = [v(-0.17, 0.3, -0.36), v(0.17, 0.3, -0.36)]; // chest-local

  const legs = [-1, 1].map((s) => new Limb(group, pants, 0.47, 0.47, [0.07, 0.05, 0.035], v(0.25 * s, 0, -1)));
  const arms = [-1, 1].map((s) => new Limb(group, jersey, 0.31, 0.3, [0.05, 0.04, 0.03], v(s, 0.2, 0.5)));
  const feet = [0, 1].map(() => {
    const f = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.07, 0.24), shoe);
    f.rotation.x = -0.12; // toes slightly down
    f.castShadow = true;
    group.add(f);
    return f;
  });
  const hands = [0, 1].map(() => {
    const h = new THREE.Mesh(new THREE.IcosahedronGeometry(0.04, 0), skin);
    h.castShadow = true;
    group.add(h);
    return h;
  });

  const shoulder = new THREE.Vector3(), ankle = new THREE.Vector3();
  return {
    group,
    update(pedals, grips, steer) {
      chest.rotation.y = steer * 0.35;
      chest.updateMatrix();
      for (let i = 0; i < 2; i++) {
        legs[i].reach(hips[i], ankle.copy(pedals[i]).add(ANKLE_ABOVE_PEDAL));
        feet[i].position.copy(pedals[i]).add(FOOT_ABOVE_PEDAL);
        arms[i].reach(shoulder.copy(shoulders[i]).applyMatrix4(chest.matrix), grips[i]);
        hands[i].position.copy(arms[i].end);
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Bike

/** The parts of the riding state the mesh needs to animate itself. `Fixie` satisfies this directly. */
export interface BikePose { steer: number; wheelAngle: number; crank: number }

export interface BikeMesh {
  root: THREE.Group; front: THREE.Group; rear: THREE.Group; crank: THREE.Group; fork: THREE.Group;
  rider: THREE.Group;
  /** Wireframe of the collision box; hidden by default. */
  hitbox: THREE.Object3D;
  /** Turns fork, wheels and cranks and moves the rider's legs and arms to match. */
  pose(p: BikePose): void;
}

/** A track-style fixed-gear bike with rider, built from simple primitives. Faces -z. */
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
  const gripLocal = [v(-GRIP_X, 0.06, -0.08), v(GRIP_X, 0.06, -0.08)]; // fork space

  const rear = wheel(black, silver);
  rear.position.copy(rearHub);
  root.add(rear);

  // Crankset: chainring + two arms + pedals. Turns locked to the rear wheel (that is the fixie part).
  const crank = new THREE.Group();
  crank.position.copy(bb);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(0.1, 0.008, 6, 24), silver);
  ring.rotation.y = Math.PI / 2; ring.position.x = 0.07;
  crank.add(ring);
  // Right pedal starts at the bottom, left at the top. Order matches the rider: [left, right].
  const pedalLocal = [v(-PEDAL_X, CRANK_LEN, 0), v(PEDAL_X, -CRANK_LEN, 0)]; // crank space
  for (const p of pedalLocal) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.015, CRANK_LEN, 0.025), silver);
    arm.position.set(Math.sign(p.x) * 0.08, p.y / 2, 0);
    const pedal = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.02, 0.06), black);
    pedal.position.copy(p);
    crank.add(arm, pedal);
  }
  root.add(crank);
  // Chain line (static)
  root.add(tube(v(0.07, 0.4, 0.08), v(0.07, WHEEL_R + 0.04, 0.5), 0.004, black));
  root.add(tube(v(0.07, 0.2, 0.08), v(0.07, WHEEL_R - 0.04, 0.5), 0.004, black));

  const rider = buildRider();
  root.add(rider.group);

  const hitbox = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(HITBOX.width, 1.7, HITBOX.length)),
    new THREE.LineBasicMaterial({ color: 0xff3355 }),
  );
  hitbox.position.y = 0.85;
  hitbox.visible = false;
  root.add(hitbox);

  const pedals = [v(0, 0, 0), v(0, 0, 0)], grips = [v(0, 0, 0), v(0, 0, 0)];
  function pose(p: BikePose) {
    fork.rotation.y = p.steer;
    front.rotation.x = -p.wheelAngle;
    rear.rotation.x = -p.wheelAngle;
    crank.rotation.x = -p.crank;
    crank.updateMatrix();
    fork.updateMatrix();
    for (let i = 0; i < 2; i++) {
      pedals[i].copy(pedalLocal[i]).applyMatrix4(crank.matrix);
      grips[i].copy(gripLocal[i]).applyMatrix4(fork.matrix);
    }
    rider.update(pedals, grips, p.steer);
  }
  pose({ steer: 0, wheelAngle: 0, crank: 0 });

  return { root, front, rear, crank, fork, rider: rider.group, hitbox, pose };
}

/**
 * World x/z points along the outline of the hitbox, at most `spacing` apart, for a bike at (x, z) with
 * `heading` (0 = facing -z). Test them against obstacle polygons for a box-vs-polygon check.
 */
export function hitboxOutline(x: number, z: number, heading: number, spacing = 0.3): Pt[] {
  const s = Math.sin(heading), c = Math.cos(heading);
  const hw = HITBOX.width / 2, hl = HITBOX.length / 2;
  // Corners as (right, forward) offsets: front-left, front-right, rear-right, rear-left.
  const corners: Pt[] = [[-hw, hl], [hw, hl], [hw, -hl], [-hw, -hl]];
  const out: Pt[] = [];
  for (let i = 0; i < 4; i++) {
    const [r0, f0] = corners[i], [r1, f1] = corners[(i + 1) % 4];
    const n = Math.max(1, Math.ceil(Math.hypot(r1 - r0, f1 - f0) / spacing));
    for (let k = 0; k < n; k++) {
      const r = r0 + ((r1 - r0) * k) / n, f = f0 + ((f1 - f0) * k) / n;
      out.push([x + r * c - f * s, z - r * s - f * c]);
    }
  }
  return out;
}
