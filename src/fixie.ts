import { WHEEL_R } from './bike';

/** Fixed-gear riding model. Pedals are locked to the rear wheel: no freewheel, no coasting. */
export class Fixie {
  x = 0; z = 0; heading = 0;      // heading 0 = facing -z (north)
  v = 0;                           // m/s, negative = backwards
  steer = 0;                       // rad
  crank = 0; wheelAngle = 0;       // rad, for animation
  skidding = false;

  chainring = 48; cog = 17;        // gear ratio 2.82, a classic city fixie gear
  mass = 85;                       // rider + bike, kg

  get ratio() { return this.chainring / this.cog; }
  /** Pedal cadence in rpm. Always follows the wheel – that is what "fixed" means. */
  get cadence() { return (this.v / (2 * Math.PI * WHEEL_R)) * 60 / this.ratio; }

  update(dt: number, input: { pedal: boolean; resist: boolean; left: boolean; right: boolean; skid: boolean }) {
    const g = 9.81;
    const rpm = Math.abs(this.cadence);
    let force = 0;

    if (input.pedal) {
      // Rider power falls off as cadence rises (spinning out around 140 rpm). A higher gear = more speed, less push.
      force += Math.max(0, 260 * (1 - rpm / 140)) * (2.8 / this.ratio);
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
    const drag = 0.5 * 1.2 * 0.5 * this.v * Math.abs(this.v); // air, CdA ≈ 0.5 upright
    const rolling = this.mass * g * 0.006 * Math.sign(this.v);
    this.v += ((force - drag - rolling) / this.mass) * dt;
    if (!input.pedal && !input.resist && Math.abs(this.v) < 0.05) this.v = 0;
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
}
