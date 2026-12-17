// v3's sequences: pick up, put down, wave. Each is a generator that writes the
// robot's ordinary commands (drive, turn, ride height, arm targets, gripper) one
// step at a time, through the same controller, limits and keep-out as the
// sliders. Nothing holds an object but the jaws' friction.
//
// Where the objects are comes from the simulator. A real robot would have to see
// them: that part is not here. Whether a hand holds something is read from its
// jaws, as on the robot: told to shut, stopped short of it.
import * as THREE from 'three';
import { JAWS, SIDES, SHARED_SPOT } from './arms-control.js';
import { LEG_RIDE } from './control.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const ANY = 1.0;                        // m: how far from the robot it will go for an object
const DOWN = 2.85;                      // rad: the way the hand points over an object, 17 degrees short of straight down
const TIP = 0.021, PALM = 0.034;        // the pads' middle: at least this above what the object stands on, at most this under its top
const OUT = 0.145, SHOULDER = [0.060, 0.121];   // m: the hand ahead of its shoulder when it goes down, and the shoulder
const RUN = [0.16, 0.22, 0.32], HALF = 0.205, BUMP = 40;         // m: how long the last straight stretch to an object may be, the room the robot needs round its centre, and what running into something costs the plan
const SQUARE = 0.12;                    // rad: how far off a block's face the jaws may be: past it they can close on two corners
const CENTRE = 0.005;                   // the pads' middle below the top of a low object's own middle

class Stop extends Error {}

export class Sequencer {
  // world: TestWorld, for where the objects and the stands are.
  constructor(controller, world) {
    this.c = controller; this.arms = controller.arms; this.world = world;
    this.run = null; this.text = 'Nothing running.'; this.name = null; this.last = null;
    this.held = { left: null, right: null };      // { prop, above }: what it picked up, and the pads' height over its underside
  }
  get running() { return this.name; }
  start(name, gen) { this.stop(); this.fresh = true; this.name = name; this.run = gen; this.last = null; }
  stop(why = 'Stopped.') {
    if (!this.run) return;
    this.run = null; this.name = null; this.anchor = null; this.text = why; this.last = { ok: false, why };
    this.c.cmd.drive = 0; this.c.cmd.turn = 0;
  }
  step(dt) {
    if (!this.run) return;
    if (!this.c.cmd.balance) { this.stop('Stopped: the motors are off.'); return; }
    if (this.c.attitude().upright < 0.5) { this.stop('Stopped: it has fallen over.'); return; }
    if (this.name !== 'wave' && this.c.oneLeg?.active) { this.stop(`${this.fresh ? 'It' : 'Stopped: it'} is standing on one leg. Press On both in the Drive tab first.`); return; }
    this.fresh = false;
    this.dt = dt;
    this.#stay();
    try {
      const r = this.run.next();
      if (r.done) { this.#end(true, r.value ?? 'Done.'); }
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      this.#end(false, e.message);
    }
  }
  // It creeps a millimetre or two a second when it stands, and more while an arm moves
  // (v2 does too). While a hand works at a place, the station follows that place, slowly:
  // fast enough for the creep, too slow to start it rocking.
  #stay() {
    if (!this.anchor) return;
    const [x, y, gx] = this.anchor, e = this.#toLevel([x, y, 0], 0)[0] - gx;
    this.c.station += clamp(Math.abs(e) > 0.006 ? 0.25 * e : 0, -0.008, 0.008) * this.dt;
  }
  #end(ok, why) { this.run = null; this.name = null; this.anchor = null; this.text = why; this.last = { ok, why }; this.c.cmd.drive = 0; this.c.cmd.turn = 0; }

  // ----------------------------------------------------------- where things are
  #pose() { const a = this.c.attitude(); return { p: this.c.basePos.clone(), q: this.c.baseQuat.clone(), yaw: a.yaw, pitch: a.pitch }; }
  #toBody(w) { const b = this.#pose(); return new THREE.Vector3(...w).sub(b.p).applyQuaternion(b.q.invert()).toArray(); }
  // The same, with the robot level at ride height `ride`: for planning.
  #toLevel(w, ride) { const b = this.#pose(), dx = w[0] - b.p.x, dy = w[1] - b.p.y, c = Math.cos(b.yaw), s = Math.sin(b.yaw); return [dx * c + dy * s, -dx * s + dy * c, w[2] - ride]; }
  #hand(side) { const b = this.#pose(); return new THREE.Vector3(...this.arms.fk(side).p).applyQuaternion(b.q).add(b.p).toArray(); }
  // An object's middle, and its half height as it stands now.
  #look(prop) {
    const t = prop.body.translation(), q = new THREE.Quaternion().copy(prop.body.rotation()), up = new THREE.Vector3(0, 0, 1);
    let h;
    if (prop.shape === 'cylinder') { const a = Math.abs(new THREE.Vector3(0, 1, 0).applyQuaternion(q).dot(up)); h = prop.size[2] / 2 * a + prop.size[0] / 2 * Math.sqrt(1 - Math.min(1, a * a)); }
    else h = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].reduce((s, v, i) => s + Math.abs(new THREE.Vector3(...v).applyQuaternion(q).z) * prop.size[i] / 2, 0);
    return { x: t.x, y: t.y, z: t.z, h, bottom: t.z - h, top: t.z + h };
  }
  // A block is held by two faces, not by two corners. How far the jaws are off the nearest
  // pair of faces when the arm points along `dir` (an angle in the world); 0 for a can.
  #askew(prop, dir) {
    if (prop.shape === 'cylinder') return 0;
    const q = new THREE.Quaternion().copy(prop.body.rotation());
    const a = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((v) => new THREE.Vector3(...v).applyQuaternion(q)).sort((m, n) => Math.abs(m.z) - Math.abs(n.z))[0];
    const d = Math.atan2(a.y, a.x) - dir, h = Math.PI / 2;
    return d - h * Math.round(d / h);
  }
  // What the robot must not run over on its way: pillars, stands, the other objects.
  #near(prop, side) {
    const held = SIDES.map((s) => this.held[s]?.prop), o = this.#look(prop);
    return [...(this.world.pillars ?? []), ...(this.world.stands ?? []),
      ...(this.world.graspables ?? []).filter((p) => p !== prop && !held.includes(p)).map((p) => { const a = this.#look(p); return { x: a.x, y: a.y, r: p.size[0] * 0.7 }; })]
      .filter((e) => Math.hypot(e.x - o.x, e.y - o.y) > 0.08);      // not the stand it is on
  }
  // How deep a straight drive from a to b would run into them, m (0: clear).
  #deep(things, a, b) {
    const ux = b[0] - a[0], uy = b[1] - a[1], L2 = Math.max(1e-6, ux * ux + uy * uy);
    return things.reduce((sum, e) => {
      const k = clamp(((e.x - a[0]) * ux + (e.y - a[1]) * uy) / L2, 0, 1);
      return sum + Math.max(0, e.r + HALF - Math.hypot(a[0] + ux * k - e.x, a[1] + uy * k - e.y));
    }, 0);
  }
  // Where to stand for an object, so that the arm, swung a little in or out at the
  // shoulder, meets it square: straight from here, or by way of a point from which the
  // last stretch runs square to one of its faces. Returns { gx, gy, via }, the object's
  // place ahead of the robot and that point, cheapest first.
  #station(side, prop, heights, ride) {
    const { arms } = this, { sy } = arms.arms[side], o = this.#look(prop), b = this.#pose(), me = [b.p.x, b.p.y], things = this.#near(prop, side);
    const places = [];
    for (let w = -0.6; w <= 0.6; w += 0.05) {
      const g = [SHOULDER[0] + OUT * Math.cos(w), SHOULDER[1] + OUT * Math.sin(w)];
      const ok = [-0.07, 0, 0.07].every((d) => heights.every((z) => {
        const q = arms.ik(side, [SHOULDER[0] + OUT * Math.cos(w + d), sy * (SHOULDER[1] + OUT * Math.sin(w + d)), z - ride], DOWN);
        return q.ok && arms.clear(side, q, JAWS.open);
      }));
      if (ok) places.push({ w, gx: g[0], gy: sy * g[1] });
    }
    let best = null;
    const weigh = (e) => { if (!best || e.cost < best.cost) best = e; };
    const base = (e, h) => [o.x - e.gx * Math.cos(h) + e.gy * Math.sin(h), o.y - e.gx * Math.sin(h) - e.gy * Math.cos(h)];
    const D = Math.hypot(o.x - me[0], o.y - me[1]), to = Math.atan2(o.y - me[1], o.x - me[0]);
    for (const e of places) {
      const h = to - Math.asin(clamp(e.gy / Math.max(D, 0.05), -1, 1)), end = base(e, h);
      if (D > 0.20) weigh({ ...e, via: null, cost: Math.hypot(end[0] - me[0], end[1] - me[1]) + Math.abs(wrap(h - b.yaw)) * 0.15 + 0.2 * Math.abs(e.w) + 8 * Math.max(0, Math.abs(this.#askew(prop, h + sy * e.w)) - 0.03) + BUMP * this.#deep(things, me, end) });
      const can = prop.shape === 'cylinder', n = can ? 24 : 4;
      if (can && Math.abs(e.w) > 0.32) continue;
      const off = this.#askew(prop, sy * e.w);               // headings that put this swing square on a face; any will do for a can
      for (let k = 0; k < n; k++) {
        const hh = off + k * 2 * Math.PI / n, goal = base(e, hh);
        for (const run of RUN) {
          const via = [goal[0] - run * Math.cos(hh), goal[1] - run * Math.sin(hh)];
          const h1 = Math.atan2(via[1] - me[1], via[0] - me[0]), l1 = Math.hypot(via[0] - me[0], via[1] - me[1]);
          const self = [{ x: o.x, y: o.y, r: prop.size[0] * 0.7 }];
          weigh({ ...e, via, cost: 0.15 + l1 + run + 0.15 * (Math.abs(wrap(h1 - b.yaw)) + Math.abs(wrap(hh - h1))) + 0.2 * Math.abs(e.w) + BUMP * (this.#deep([...things, ...self], me, via) + this.#deep(things, via, goal)) });
        }
      }
    }
    return best;
  }
  #grab(o) { return clamp(o.z + CENTRE, Math.max(o.bottom + TIP, o.top - PALM), Math.max(o.bottom + TIP, o.top - 0.008)); }
  nearest(side) {
    const b = this.#pose().p, mine = SIDES.map((s) => this.held[s]?.prop);
    return (this.world.graspables ?? []).filter((p) => !mine.includes(p))
      .map((p) => { const o = this.#look(p); return { p, d: Math.hypot(o.x - b.x, o.y - b.y), z: o.top }; })
      .filter((e) => e.d < ANY && e.z < 0.36 && e.z > 0.005).sort((a, c) => a.d - c.d)[0]?.p ?? null;
  }

  // -------------------------------------------------------------- moves
  *#wait(s) { for (let t = 0; t < s; t += this.dt) yield; }
  // Hand along a straight line to a place in the world; `to()` is asked every step.
  // The body's own rocking is taken out, as far as the IMU and the odometry see it.
  *#go(side, to, phi, speed, what, { settle = 0.15 } = {}) {
    const arm = this.arms.arms[side], from = this.#hand(side), f0 = this.arms.fk(side).phi;
    const end = to(), len = Math.hypot(...end.map((v, i) => v - from[i])), T = Math.max(0.3, len / speed, Math.abs(phi - f0) / 1.2);
    let still = 0;
    for (let t = 0; t < T + 5; t += this.dt) {
      const k = Math.min(1, t / T), s = k * k * (3 - 2 * k), goal = to(), w = goal.map((v, i) => from[i] + (v - from[i]) * s);
      const q = this.arms.ik(side, this.#toBody(w), f0 + (phi - f0) * s - this.#pose().pitch);
      if (q.ok) this.arms.set(side, q);
      else if (k >= 1 && t > T + 2) throw new Stop(`Out of reach: ${what}.`);
      const off = Math.hypot(...this.#hand(side).map((v, i) => v - goal[i]));
      still = k >= 1 && off < 0.008 ? still + this.dt : 0;
      if (still > settle) return;
      yield;
    }
    throw new Stop(arm.blocked ? `Stopped: the arm would touch the robot or the floor (${what}).` : `Out of reach: ${what}.`);
  }
  // To a named pose, or a place in the robot's own frame, by joints.
  *#pose_(side, name, T = 5) {
    if (!this.arms.pose(side, name)) throw new Stop(`Cannot take the ${name} pose.`);
    yield* this.#arrive(side, T);
  }
  // Roll back a little, by the station.
  *#back(d) { for (let t = 0; t < d / 0.05; t += this.dt) { this.c.station -= 0.05 * this.dt; yield; } yield* this.#wait(0.5); }
  *#arrive(side, T = 5) {
    const a = this.arms.arms[side];
    for (let t = 0; t < T; t += this.dt) { if (Object.keys(a.cmd).every((k) => Math.abs(a.cmd[k] - a.q[k]) < 0.01)) return; yield; }
  }
  *#ride(h) {
    const { c } = this; c.cmd.drop = c.dropForRide(clamp(h, LEG_RIDE.min, LEG_RIDE.max));
    for (let t = 0; t < 9; t += this.dt) { c.cmd.drop = c.dropForRide(clamp(h, LEG_RIDE.min, LEG_RIDE.max)); if (Math.abs(c.drop - c.cmd.drop) < 1e-3) return; yield; }
    throw new Stop('Stopped: an arm is in the way of the legs.');
  }
  // Turn, roll straight, stop, until `at()` (a place in the world) is gx ahead of the
  // module's centre and gy to the left. A planned run and then the station moved by what is
  // left: a loop closed on the distance itself rocks it back and forth for ever (measured).
  *#drive(at, gx, gy, aside = 0.04) {
    const { c } = this, ACC = 0.15, TOP = 0.20, COAST = 0.55;
    const see = () => {
      const [wx, wy] = at(), b = this.#pose(), dx = wx - b.p.x, dy = wy - b.p.y, D = Math.hypot(dx, dy), [lx, ly] = this.#toLevel([wx, wy, 0], 0);
      return { turn: wrap(Math.atan2(dy, dx) - Math.asin(clamp(gy / Math.max(D, 0.05), -1, 1)) - b.yaw), ahead: lx - gx, aside: ly - gy };
    };
    // Stopped means under 15 mm/s over a second. At 40 it passed while still creeping up on a
    // station 10 cm ahead, and the hand went out from a place the robot then rolled away from (measured).
    function* still(self) {
      c.cmd.drive = 0; c.cmd.turn = 0;
      for (let t = 0, ok = 0; t < 8 && ok < 0.4; t += self.dt) { ok = Math.abs(c.telemetry.speed ?? 0) < 0.05 && Math.abs(c.groundAvg ?? 0) < 0.015 ? ok + self.dt : 0; yield; }
      c.settle();
    }
    for (let round = 0; round < 5; round++) {
      let e = see();
      if (Math.abs(e.ahead) < 0.022 && Math.abs(e.aside) < aside) return;
      for (let t = 0; t < 8 && Math.abs(see().turn) > 0.02; t += this.dt) { c.cmd.turn = clamp(2 * see().turn, -0.8, 0.8); yield; }
      c.cmd.turn = 0;
      e = see();
      if (Math.abs(e.ahead) > 0.16) {
        // it coasts on for about half a second's travel after the command is over: stop short by that
        const d = Math.abs(e.ahead) - 0.03 - COAST * Math.min(TOP, Math.sqrt(Math.abs(e.ahead) * ACC)), sg = Math.sign(e.ahead), v = Math.min(TOP, Math.sqrt(d * ACC)), up = v / ACC, T = d / v + up;
        for (let t = 0; t < T; t += this.dt) { c.cmd.drive = sg * Math.max(0, Math.min(v, ACC * t, ACC * (T - t))); c.cmd.turn = clamp(1.5 * see().turn, -0.3, 0.3) * (see().ahead > 0.05 ? 1 : 0); yield; }
      } else {
        const sg = Math.sign(e.ahead), T = Math.abs(e.ahead) / 0.06;
        for (let t = 0; t < T; t += this.dt) { c.station += sg * 0.06 * this.dt; yield; }
        yield* this.#wait(0.8);
      }
      yield* still(this);
    }
    const e = see();
    if (Math.abs(e.ahead) < 0.03 && Math.abs(e.aside) < 0.05) return;
    throw new Stop('Could not line up with it.');
  }

  // --------------------------------------------------------------- pick up
  // `side`: the hand. `prop`: which object; the nearest free one when not said.
  pickUp(side, prop = null) {
    const sides = side === 'both' ? SIDES : [side], self = this;
    this.start('pick', (function* () { const out = []; for (const s of sides) out.push(yield* self.#pick(s, sides.length > 1 ? null : prop)); return out.join(' '); })());
  }
  // One hand, one object.
  *#pick(side, asked) {
    const { c, arms } = this, { sy } = arms.arms[side], hand = `the ${side} hand`;
    if (!c.cmd.balance) throw new Stop('The motors are off: press Stand first.');
    if (arms.state(side) === 'holding') throw new Stop(`${hand[0].toUpperCase()}${hand.slice(1)} is already holding something: put it down first.`);
    this.held[side] = null;
    const prop = asked ?? this.nearest(side);
    if (!prop) throw new Stop(`Out of reach: no object within ${ANY} m.`);
    const o0 = this.#look(prop), b0 = this.#pose().p;
    if (Math.hypot(o0.x - b0.x, o0.y - b0.y) > ANY) throw new Stop(`Out of reach: the ${prop.name} is more than ${ANY} m away.`);
    const zg = this.#grab(o0), ride = clamp(zg + 0.206, LEG_RIDE.min, LEG_RIDE.max), above = Math.max(zg + 0.055, o0.top + 0.032);
    for (const s of SIDES) if (s !== side && arms.state(s) !== 'holding') arms.pose(s, 'rest');
    // From here, or after a short drive?
    const here = this.#toLevel([o0.x, o0.y, zg], ride), up = this.#toLevel([o0.x, o0.y, above], ride);
    const fits = (p) => { const q = arms.ik(side, p, DOWN); return q.ok && arms.clear(side, q, JAWS.open) && q.yaw > -0.6 && q.yaw < 1.1; };
    const square = () => { const o = this.#look(prop), p = this.#toLevel([o.x, o.y, zg], ride); return Math.abs(this.#askew(prop, this.#pose().yaw + Math.atan2(p[1] - sy * SHOULDER[1], p[0] - SHOULDER[0]))); };
    let near = here[0] > 0.15 && here[0] < 0.235 && fits(up) && fits(here);
    for (let tries = 1; ; tries++) {
      for (let k = 0; k < 3 && !(near && square() < SQUARE); k++) {
        this.anchor = null;
        this.text = `Driving to the ${prop.name}${k ? ', to face it square' : ''}.`;
        yield* this.#pose_(side, 'rest');
        const s = this.#station(side, prop, [zg, above, above + 0.03], ride);
        if (!s) throw new Stop(`Out of reach: the ${prop.name}.`);
        this.plan = s;
        if (s.via) {
          // to the point itself: aim at a place as far beyond it as the drive likes to end from one
          const b = this.#pose().p, dx = s.via[0] - b.x, dy = s.via[1] - b.y, L = Math.hypot(dx, dy);
          if (L > 0.05) yield* this.#drive(() => [s.via[0] + 0.25 * dx / L, s.via[1] + 0.25 * dy / L], 0.25, 0);
        }
        yield* this.#drive(() => { const o = this.#look(prop); return [o.x, o.y]; }, s.gx, s.gy, prop.shape === 'cylinder' ? 0.04 : 0.02);
        near = true;
      }
      { const o = this.#look(prop); this.anchor = [o.x, o.y, this.#toLevel([o.x, o.y, 0], 0)[0]]; }
      this.text = `Reaching for the ${prop.name}${tries > 1 ? ', again' : ''}.`;
      yield* this.#ride(ride);
      arms.grip(side, true);
      const over = () => { const o = this.#look(prop); return [o.x, o.y, above]; };
      const h = this.#hand(side);
      if (h[2] < above - 0.01) yield* this.#go(side, () => [h[0], h[1], above], DOWN, 0.20, `above the ${prop.name}`, { settle: 0 });
      yield* this.#go(side, over, DOWN, 0.18, `above the ${prop.name}`);
      yield* this.#go(side, () => { const o = this.#look(prop); return [o.x, o.y, zg]; }, DOWN, 0.09, `the ${prop.name}`);
      const at = this.#hand(side); at[2] = zg;
      arms.grip(side, false);
      this.text = 'Closing the gripper.';
      const keep = () => { const q = arms.ik(side, this.#toBody(at), DOWN - this.#pose().pitch); if (q.ok) arms.set(side, q); };
      for (let t = 0; t < 2.5 && !['holding', 'closed'].includes(arms.state(side)); t += this.dt) { keep(); yield; }
      const got = arms.state(side) === 'holding';
      this.text = got ? `Lifting the ${prop.name}.` : 'Missed it.';
      if (!got) arms.grip(side, true);
      yield* this.#go(side, () => [at[0], at[1], above + 0.03], DOWN, 0.10, 'up');
      if (got && arms.state(side) === 'holding') { const o = this.#look(prop); this.held[side] = { prop, above: zg - o0.bottom, from: o0 }; break; }
      if (tries === 2) { yield* this.#pose_(side, 'rest'); throw new Stop(`Missed the ${prop.name} twice.`); }
    }
    this.anchor = null;
    if (o0.bottom > 0.02) yield* this.#back(0.07);         // away from the stand, before the arm or a wheel can touch it
    yield* this.#pose_(side, 'carry');
    yield* this.#ride(c.rideFor(c.stanceDrop));
    yield* this.#wait(0.3);
    const o = this.#look(prop), h = this.#hand(side);
    if (arms.state(side) !== 'holding' || Math.hypot(o.x - h[0], o.y - h[1], o.z - h[2]) > 0.09) { this.held[side] = null; throw new Stop(`Dropped the ${prop.name}.`); }
    return `Holding the ${prop.name} (${Math.round(prop.mass * 1000)} g) in ${hand}.`;
  }

  // -------------------------------------------------------------- put down
  putDown(side) {
    const sides = side === 'both' ? SIDES.filter((s) => this.arms.state(s) === 'holding') : [side], self = this;
    this.start('put', (function* () { if (!sides.length) throw new Stop('Neither hand is holding anything.'); const out = []; for (const s of sides) out.push(yield* self.#put(s)); return out.join(' '); })());
  }
  *#put(side) {
    const { c, arms } = this, { sy } = arms.arms[side];
    if (!c.cmd.balance) throw new Stop('The motors are off: press Stand first.');
    if (arms.state(side) !== 'holding') throw new Stop(`The ${side} hand is not holding anything.`);
    // picked up with the sliders: whatever is between the pads
    const h0 = this.#hand(side);
    const prop = this.held[side]?.prop ?? (this.world.graspables ?? []).map((p) => ({ p, o: this.#look(p) })).filter(({ o }) => Math.hypot(o.x - h0[0], o.y - h0[1], o.z - h0[2]) < 0.09)[0]?.p;
    if (!prop) throw new Stop('It is not holding an object it knows.');
    // onto the stand in front of it, if there is one; else onto the floor
    const near = (x, y, r) => { const p = this.#toLevel([x, y, 0], 0); return Math.hypot(p[0] - 0.195, p[1] - sy * 0.121) < r; };
    const free = (x, y, r) => !(this.world.graspables ?? []).some((p) => { const o = this.#look(p); return p !== prop && Math.hypot(o.x - x, o.y - y) < r; });
    const stand = (this.world.stands ?? []).find((s) => near(s.x, s.y, 0.11) && free(s.x, s.y, 0.09));
    const spot = (turn) => {
      const b = this.#pose(), f = [0.195, sy * 0.121], cs = Math.cos(b.yaw + turn), sn = Math.sin(b.yaw + turn);
      return stand ? [stand.x, stand.y] : [b.p.x + f[0] * cs - f[1] * sn, b.p.y + f[0] * sn + f[1] * cs];
    };
    const taken = ([x, y]) => !free(x, y, 0.09)
      || (!stand && (this.world.stands ?? []).some((s) => Math.hypot(s.x - x, s.y - y) < s.r + 0.06));
    // the place in front of the hand; if something is there, the nearest clear one by turning on the spot
    const turn = [0, 0.35, -0.35, 0.7, -0.7, 1.05, -1.05, 1.4, -1.4].find((a) => !taken(spot(a)));
    if (turn === undefined) throw new Stop('No clear place in front of the hand: drive somewhere else first.');
    if (turn) {
      this.text = 'Turning to a clear place.';
      const to = this.#pose().yaw + turn;
      for (let t = 0, ok = 0; t < 8 && ok < 0.3; t += this.dt) { const e = wrap(to - this.#pose().yaw); c.cmd.turn = clamp(2 * e, -0.6, 0.6); ok = Math.abs(e) < 0.03 ? ok + this.dt : 0; yield; }
      c.cmd.turn = 0; yield* this.#wait(0.6);
    }
    const [x, y] = spot(0), z = stand ? stand.h : 0;
    this.text = `Putting the ${prop.name} on the ${stand ? 'stand' : 'floor'}.`;
    const under = () => { const o = this.#look(prop); return this.#hand(side)[2] - o.bottom; };   // it may have slipped a little in the pads
    const ab = clamp(under(), TIP - 0.002, 0.12), ride = clamp(z + ab + 0.206, LEG_RIDE.min, LEG_RIDE.max);
    yield* this.#drive(() => [x, y], 0.195, sy * 0.121);              // it may have drifted, or not be square to the stand
    this.anchor = [x, y, 0.195];
    if (stand) yield* this.#ride(LEG_RIDE.max);
    const high = clamp(this.#hand(side)[2] - 0.02, z + ab + 0.05, z + ab + (stand ? 0.05 : 1));
    yield* this.#go(side, () => [x, y, high], DOWN, 0.12, 'over the place', { settle: 0 });
    yield* this.#ride(ride);
    yield* this.#go(side, () => [x, y, z + ab + 0.04], DOWN, 0.12, 'over the place');
    yield* this.#go(side, () => [x, y, z + ab + 0.001], DOWN, 0.06, 'the place itself');
    yield* this.#wait(0.2);
    arms.grip(side, true); yield* this.#wait(0.5);
    this.held[side] = null;
    const top = this.#look(prop).top;
    yield* this.#go(side, () => [x, y, Math.max(z + ab + 0.06, top + 0.035)], DOWN, 0.10, 'up', { settle: 0.05 });
    this.anchor = null;
    if (stand) yield* this.#back(0.07);
    yield* this.#ride(c.rideFor(c.stanceDrop));
    yield* this.#pose_(side, 'rest'); arms.grip(side, 0);
    const o = this.#look(prop);
    if (Math.abs(o.bottom - z) > 0.012 || Math.hypot(o.x - x, o.y - y) > 0.05) throw new Stop(`Let go of the ${prop.name}, but it did not stay where it was put.`);
    return `Put the ${prop.name} on the ${stand ? 'stand' : 'floor'}.`;
  }

  // ------------------------------------------------------------------ wave
  wave(side) {
    const s = side === 'both' ? 'right' : side, self = this, { arms } = this;
    this.start('wave', (function* () {
      if (arms.state(s) === 'holding') throw new Stop(`The ${s} hand is holding something.`);
      self.text = `Waving with the ${s} hand.`;
      arms.pose(s, 'wave'); arms.grip(s, true);
      yield* self.#arrive(s);
      for (let t = 0; t < 3.75; t += self.dt) { arms.set(s, { elbow: 0.30 * Math.sin(2 * Math.PI * 0.8 * t) }); yield; }
      yield* self.#pose_(s, 'rest'); arms.grip(s, 0);
      return 'Waved.';
    })());
  }
}
export { SHARED_SPOT };
