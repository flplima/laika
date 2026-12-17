// Standing on one wheel-leg (v3 with outriggers: urdf/two_cube_v3_robot.urdf).
//
// No joint turns about x. Each leg's axle carries two discs: the driven wheel under
// the module, and, outside the shin, a smaller one that clears the floor on two
// wheels. Lean the body until both touch and the leg stands on two lines
// ~75 mm apart with the centre of mass between them: sideways it just stands there.
// What leans the body is the difference in length of the two legs, and what brings
// it back is the ride height: crouched, the centre of mass comes back over the
// driven wheel (docs/07, "Standing on one leg"). RobotController owns one OneLeg and asks it for the
// two legs' lengths and for which wheels push.
//
// `side` is the IMU's sideways lean, rad, positive to the left. S: the leg it stands on.
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const OTHER = { left: 'right', right: 'left' };

export const ONE_LEG = {
  rideOver: 0.250,      // m, ride height while it tips over: low, so that the last of it is a short drop
  rideHold: 0.340,      // m, standing: tall is where the centre of mass is furthest in and the knee holds least
  rideBack: 0.225,      // m, coming back
  lift: 0.042,          // m, the lifted wheel over the floor
  trail: 0.060,         // m, and behind the one it stands on: that unloads both knees (docs/07)
  tipRate: 0.012, liftRate: 0.04, backRate: 0.012, catchRate: 0.20, trailRate: 0.03,     // m/s, the legs' difference; and fore and aft
  late: 0.07,           // rad: this far off the two lines, it is falling back to two wheels: put the foot down
  rated: 1.57,          // N·m, what an STS3250 class servo is sold to hold for long (4.9 is its stall)
  gains: { wheel: 1.5, kv: 0.5, kx: 0.2, ki: 0.2 }, // the balance loop on one wheel, where it differs; wheel: times the speed loop's gain
  orbit: 0.10,          // m/s, the most it may be driven on one leg
  nudge: 0.28,          // m/s, a short roll that helps it back when the crouch does not
  level: 0.10, levelMax: 0.015,   // on two wheels: m/s of leg difference per rad of sideways lean, and its limit
};
// Arms coming back: out on the side it should lean to, folded on the other; and, if that is not enough, across.
const OUT = { yaw: 1.45, pitch: 1.25, elbow: 0.15, wrist: 0 }, REST = { yaw: 0, pitch: 0.5, elbow: 2.45, wrist: 0 };
const ACROSS = { yaw: -0.75, pitch: 1.25, elbow: 0.15, wrist: 0 };

export class OneLeg {
  constructor(model, ctl) {
    this.ctl = ctl;
    const c = (n) => model.links[n].collisions[0].geometry, W = c('wheel_left_link'), O = c('outrigger_left_link');
    const y = Math.abs(model.joints.hip_left.origin.xyz[1] + model.joints.wheel_left.origin.xyz[1]);
    const yo = y + model.joints.outrigger_left_mount.origin.xyz[1];
    this.pivot = y + W.length / 2;                                  // where the driven wheel carries it once it leans
    this.inner = y - W.length / 2;
    this.lean = Math.atan2(W.radius - O.radius, yo + O.length / 2 - this.pivot);      // both discs down
    this.touch = (this.pivot + this.inner) * Math.tan(this.lean);   // the legs' difference with the other wheel down too
    this.rho = W.radius / Math.sin(this.lean);                      // the two discs roll as a cone: round a point this far outside
    this.reset();
  }
  reset() { this.level = 0; this.back = 0; this.stuck = 0; this.want = null; this.S = null; this.state = 'two'; this.d = 0; this.t = 0; this.saved = null; this.tipped = 0; this.heldFor = 0; this.note = ''; this.armsSaved = null; this.push = 0; this.tries = 0; }
  // Asked to stand on 'left' or 'right', or on both (null).
  stand(side) { this.want = side; }
  // Why it cannot start standing on one leg now; '' when it can, or already is on one.
  refusal() {
    const { ctl: c } = this, { cmd, telemetry: t } = c;
    if (Math.abs(t.pitch ?? 0) > 0.8 || (t.upright ?? 1) < 0.6) return 'It has fallen: press Reset first.';
    if (!cmd.balance) return 'The motors are off: press Stand first.';
    if (this.active) return '';
    if (cmd.mode === 'policy') return 'The trained policy does not know how: choose the cascade.';
    if (c.auto?.running) return 'A hand is busy: wait for it, or press Stop in the Arms tab.';
    if (Math.abs(cmd.drive) > 0.02 || Math.abs(cmd.turn) > 0.05 || Math.abs(c.groundAvg ?? 0) > 0.06) return 'It is moving: let it stop first.';
    return '';
  }
  get sy() { return this.S === 'left' ? 1 : -1; }
  get active() { return this.state !== 'two'; }
  // The leg that alone carries and balances it; null with both wheels down.
  get only() { return ['settle', 'lift', 'hold', 'crouch', 'ready'].includes(this.state) || (this.state === 'back' && this.leaning > this.lean - 0.06) || (this.state === 'catch' && this.d < this.contact - 0.003) ? this.S : null; }
  // The legs' difference that has the other wheel on the floor at the lean it is at.
  get contact() { return (this.pivot + this.inner) * Math.tan(clamp(this.leaning, 0, this.lean)); }
  get leaning() { return this.S ? (this.side ?? 0) * this.sy : 0; }      // toward S
  // The other wheel's speed, as a share of the one it stands on: near the floor, what rolls
  // along with it on its wider circle (a braked one drags the robot round); up, nothing.
  get idle() { return this.d > this.touch - 0.015 ? 1 + (this.pivot + this.inner) / Math.cos(this.lean) / this.rho : 0; }
  // The share of the weight on one leg: by where the lean has put the centre of mass.
  share(side) {
    if (!this.S) return 0.5;
    const s = 0.5 + 0.5 * clamp(this.leaning / (this.lean * 0.8), 0, 1);
    return side === this.S ? s : 1 - s;
  }
  // Leg length of one side, given the ride height's.
  drop(side, drop) { return (this.S && side !== this.S ? drop + this.d : drop) + (side === 'left' ? 0.5 : -0.5) * this.level; }
  // On two wheels, level by the IMU: the wheels are close together, and an arm held out
  // or a centre of mass 10 mm off would lean it by 3 to 5 degrees on the legs' own give.
  #level(dt, on) {
    const P = ONE_LEG;
    if (on) { if (Math.abs(this.side) < 0.2) this.level = clamp(this.level + this.side * P.level * dt, -P.levelMax, P.levelMax); }
    else this.level -= clamp(this.level, -P.tipRate * dt, P.tipRate * dt);
  }

  // The lifted foot behind the other by `to`; true when it is there.
  #trail(to, dt, rate = ONE_LEG.trailRate) { this.back += clamp(to - this.back, -rate * dt, rate * dt); return this.back === to; }
  #go(state) { this.state = state; this.t = 0; }
  #arms(out, other = REST) {                                           // a hand that holds something, or a sequence, keeps its arm
    const { arms, auto } = this.ctl; if (!arms || auto?.running) return;
    for (const s of ['left', 'right']) if (arms.state(s) !== 'holding') arms.set(s, s === out ? OUT : other);
  }
  // Every control step. Returns the ride height it wants, or null.
  step(dt, side, rideNow) {
    this.side = side; this.t += dt;
    const P = ONE_LEG, at = (r) => Math.abs(rideNow - r) < 0.003, cmd = this.ctl.cmd;
    const toward = (d, rate) => { this.d += clamp(d - this.d, -rate * dt, rate * dt); return this.d === d; };
    if (!cmd.balance) return null;
    this.#level(dt, this.state === 'two' || this.state === 'end' || (this.state === 'back' && this.d === 0));
    const over = this.lean - 0.035;                      // leaning more than this is standing on both discs
    switch (this.state) {
      case 'two':
        // Shoved over onto one leg's two discs, unasked: come back.
        this.tipped = Math.abs(side) > over ? this.tipped + dt : 0;
        if (this.tipped > 0.4) { this.S = side > 0 ? 'left' : 'right'; this.want = null; this.saved ??= cmd.drop; this.note = 'caught'; this.tipped = 0; this.#go('crouch'); break; }
        if (!this.want) return null;
        this.S = this.want; this.saved = cmd.drop; this.d = 0; this.note = ''; this.#go('low');
        break;
      case 'low':                                        // to the height it tips over at
        if (this.want !== this.S) { this.#go('back'); break; }
        if (at(P.rideOver) && this.t > 0.5) this.#go('tip');
        return P.rideOver;
      case 'tip':                                        // lengthen the other leg until it leans onto both discs
        if (this.want !== this.S) { this.#go('back'); break; }
        toward(this.touch + 0.006, P.tipRate);
        if (this.leaning > over && this.t > 1) this.#go('settle');
        else if (this.d >= this.touch + 0.006 && this.t > 6) { this.want = null; this.note = 'did not tip over'; this.#go('back'); }
        return P.rideOver;
      case 'settle':
        if (this.leaning < over - 0.02) { this.#go('tip'); return P.rideOver; }
        if (this.t > 0.8) this.#go('lift');
        return P.rideOver;
      case 'lift': case 'hold': {
        // Up to its full height first, the other foot just clear of the floor; then that foot up.
        if (this.state === 'lift' && !at(P.rideHold)) toward(this.touch - 0.003, P.tipRate);
        const up = (this.state === 'hold' || at(P.rideHold)) && toward(this.touch - P.lift / Math.cos(this.lean), P.liftRate);
        if (this.leaning < this.lean - P.late) { this.note = 'put the foot down'; this.want = null; this.#go('catch'); return rideNow; }
        const aft = up && this.#trail(P.trail, dt);
        if (this.state === 'lift' && aft) { this.#go('hold'); this.heldFor = 0; }
        if (this.state === 'hold') this.heldFor += dt;
        if (this.want !== this.S) this.#go('crouch');
        return P.rideHold;
      }
      case 'catch': {                                    // falling back toward the lifted side: that wheel on the floor, now
        const there = toward(this.contact, P.catchRate);
        if (this.#trail(0, dt, P.catchRate) && (there || this.t > 1)) this.#go('back');
        return rideNow;
      }
      case 'crouch': {                                   // the other wheel just over the floor, down low, arms to that side
        // That foot first, still standing tall: tipping back with it high is a drop.
        const down = this.#trail(0, dt) && toward(this.touch - 0.004, P.liftRate);
        if (this.t < dt * 1.5) { this.#arms(OTHER[this.S]); this.stuck = 0; this.low = false; }
        if (this.leaning < this.lean - P.late) { this.#go('back'); return P.rideBack; }
        if (at(P.rideBack) && down) this.#go('ready');
        this.low ||= down;
        return this.low ? P.rideBack : rideNow;
      }
      case 'ready':                                      // low, and it has not come back by itself: lower the lifted side
        this.push = 0;
        if (this.t > 0.6) { this.#go('back'); }
        return P.rideBack;
      case 'back': {
        // Follow the lean down: no faster than the body comes.
        const stuck = this.leaning > over;
        // Right through and onto the other leg's two discs: the same again, from that side.
        this.tipped = this.leaning < -over ? this.tipped + dt : 0;
        if (this.tipped > 0.4) { this.S = OTHER[this.S]; this.d = -this.d; this.want = null; this.note = 'caught'; this.tipped = 0; this.#go('crouch'); return rideNow; }
        if (stuck && this.state === 'back' && this.S !== this.want && this.d < this.touch - 0.018) {
          // Still on both discs with the other foot coming up again. Rolling on them is
          // going round a circle, and that throws the centre of mass inward: a short run.
          // First the other arm across as well; then, 3 s later, that.
          if (!this.stuck) this.#arms(OTHER[this.S], ACROSS);
          this.stuck += dt; this.note = 'both arms over to come back';
          if (this.stuck > 3) { this.push = this.stuck % 3 < 1.6 ? P.nudge : 0; this.tries += dt; this.note = 'a short run to come back'; }
          toward(this.touch - 0.012, P.backRate);
        } else { this.push = 0; toward(0, P.backRate); }
        if (this.d === 0 && Math.abs(side) < 0.05 && this.t > 0.5) this.#go('end');
        return P.rideBack;
      }
      case 'end':                                        // both down and level: arms and height as they were
        this.push = 0; this.d = 0; this.back = 0;
        if (this.t < dt * 1.5) this.#arms(null);
        if (this.t > 0.4) { cmd.drop = this.saved ?? cmd.drop; this.saved = null; this.S = null; this.tipped = 0; this.#go('two'); return null; }
        return rideNow;
    }
    return rideNow;
  }
  // What may be asked of the one wheel: forward and turning are the same thing on it, a
  // circle of `rho` round a point outside the leg.
  drive(cmd) {
    if (this.push) return this.push;
    if (this.state !== 'hold') return 0;
    return clamp(cmd.drive + this.sy * cmd.turn * this.rho, -ONE_LEG.orbit, ONE_LEG.orbit);
  }
}
