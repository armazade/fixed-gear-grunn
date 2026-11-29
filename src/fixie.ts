import { WHEEL_R } from './bike';

export type Brakes = 'none' | 'front';

export interface FixieInput {
  pedal: boolean; resist: boolean; left: boolean; right: boolean; skid: boolean;
  /** Pedal flat out; implies `pedal`. Limited by `stamina`. */
  sprint: boolean;
  /** Front brake lever; does nothing on a brakeless bike. */
  brake: boolean;
}

// Cadence where rider push fades to zero. Against drag, normal riding settles at ≈69 rpm (≈24 km/h on 48×17)
// and a sprint at ≈114 rpm (≈41 km/h on 48×17). Both speeds scale with the gear ratio.
const CRUISE_RPM = 74;
const SPRINT_RPM = 140;
const SPRINT_SECONDS = 6;      // full stamina bar lasts this long flat out
const RECOVER_SECONDS = 10;    // empty to full when not sprinting
const SPRINT_REARM = 0.25;     // after running dry, stamina must recover this far before you can sprint again
// Front brake: the lever squeezes from 3 to 8 m/s² over half a second, so a tap is gentle and a grab is not.
// Past ≈0.6 g with the bike still fast the rear lifts and the rider goes over the bars.
const BRAKE_MIN = 3, BRAKE_MAX = 8, BRAKE_RAMP = 10;
const FLIP_DECEL = 6, FLIP_SPEED = 7; // m/s², m/s (≈25 km/h)
const CRASH_SECONDS = 1.5;

/** Fixed-gear riding model. Pedals are locked to the rear wheel: no freewheel, no coasting. */
export class Fixie {
  x = 0; z = 0; heading = 0;      // heading 0 = facing -z (north)
  v = 0;                           // m/s, negative = backwards
  steer = 0;                       // rad
  crank = 0; wheelAngle = 0;       // rad, for animation
  skidding = false;

  chainring = 48; cog = 17;        // gear ratio 2.82, a classic city fixie gear
  mass = 85;                       // rider + bike, kg
  brakes: Brakes = 'none';

  stamina = 1;                     // 0..1, drained by sprinting
  /** Ran out of stamina; no sprint until it recovers to SPRINT_REARM. */
  winded = false;
  sprinting = false;
  /** Seconds left of an over-the-bars crash; input is ignored meanwhile. */
  crashed = 0;
  private brakeHeld = 0;

  get ratio() { return this.chainring / this.cog; }
  /** Pedal cadence in rpm. Always follows the wheel – that is what "fixed" means. */
  get cadence() { return (this.v / (2 * Math.PI * WHEEL_R)) * 60 / this.ratio; }

  /** Back on the bike: full stamina, no crash in progress. */
  recover() { this.stamina = 1; this.winded = false; this.crashed = 0; this.brakeHeld = 0; this.steer = 0; }

  update(dt: number, input: FixieInput) {
    const g = 9.81;
    const rpm = Math.abs(this.cadence);
    let force = 0;

    this.sprinting = input.sprint && !this.winded && this.crashed <= 0;
    if (this.sprinting) {
      this.stamina -= dt / SPRINT_SECONDS;
      if (this.stamina <= 0) { this.stamina = 0; this.winded = true; }
    } else {
      this.stamina = Math.min(1, this.stamina + dt / RECOVER_SECONDS);
      if (this.winded && this.stamina >= SPRINT_REARM) this.winded = false;
    }

    if (this.crashed > 0) {
      // Over the bars: lying in a heap until the timer runs out.
      this.crashed = Math.max(0, this.crashed - dt);
      this.v = 0; this.steer = 0; this.skidding = false; this.brakeHeld = 0;
      return;
    }

    if (input.pedal || input.sprint) { // winded on SHIFT alone: fall back to normal pedalling
      // Rider push falls off as cadence rises towards the limit. A higher gear = more speed, less push.
      const limit = this.sprinting ? SPRINT_RPM : CRUISE_RPM;
      force += Math.max(0, 260 * (1 - rpm / limit)) * (2.8 / this.ratio);
    }
    if (input.resist) {
      // Back-pressure on the pedals: the fixie brake. At walking pace it lets you roll backwards.
      force -= this.v > 0.3 ? 180 : 60;
    }
    this.skidding = input.skid && this.v > 1;
    if (this.skidding) {
      // Locked rear wheel slides; rear carries ~60% of the weight on a tyre with µ≈0.6.
      force -= this.mass * g * 0.6 * 0.6;
    }
    const braking = this.brakes === 'front' && input.brake;
    if (braking) {
      this.brakeHeld += dt;  // the squeeze builds until the lever is released, even if the wheel stops
      const decel = Math.min(BRAKE_MAX, BRAKE_MIN + BRAKE_RAMP * this.brakeHeld);
      if (decel > FLIP_DECEL && this.v > FLIP_SPEED) {
        this.crashed = CRASH_SECONDS;
        this.v = 0; this.skidding = false; this.brakeHeld = 0;
        return;
      }
      if (this.v > 0) force -= this.mass * decel;
    } else {
      this.brakeHeld = 0;
    }
    const drag = 0.5 * 1.2 * 0.5 * this.v * Math.abs(this.v); // air, CdA ≈ 0.5 upright
    const rolling = this.mass * g * 0.006 * Math.sign(this.v);
    this.v += ((force - drag - rolling) / this.mass) * dt;
    if (braking && this.v < 0) this.v = 0;  // a held brake stops the wheel: no pushing or rolling backwards
    if (!input.pedal && !input.resist && !input.sprint && Math.abs(this.v) < 0.05) this.v = 0;
    this.v = Math.max(-1.5, this.v);

    // Steering: less lock at speed; a skid makes the rear slide out a bit.
    const maxSteer = 0.6 / (1 + Math.abs(this.v) * 0.15);
    const target = (input.left ? 1 : 0) - (input.right ? 1 : 0);
    this.steer += (target * maxSteer - this.steer) * Math.min(1, dt * 6);
    const wheelbase = 1.0;
    const yawRate = (this.v / wheelbase) * Math.tan(this.steer) * (this.skidding ? 1.4 : 1);
    this.heading += yawRate * dt;

    this.x += -Math.sin(this.heading) * this.v * dt;
    this.z += -Math.cos(this.heading) * this.v * dt;

    this.wheelAngle += (this.v / WHEEL_R) * dt * (this.skidding ? 0 : 1);
    this.crank = this.wheelAngle / this.ratio;
  }

  /** Lean into turns like a real bike. */
  get lean() { return Math.max(-0.5, Math.min(0.5, -Math.atan((this.v * this.v * Math.tan(this.steer)) / (1.0 * 9.81)))); }

  /** Nose-down pitch (rad) while going over the bars: tips forward onto the front wheel and settles back. */
  get pitch() { return this.crashed > 0 ? 0.7 * Math.sin(Math.PI * (1 - this.crashed / CRASH_SECONDS)) : 0; }
}
