// The two separate arms of v3 (urdf/two_cube_v3_robot.urdf): kinematics, the
// keep-out, the slewed joint commands and the grippers. Each arm is its own
// chain and is commanded on its own; the only thing either knows of the other
// is where it is, so as not to hit it. RobotController owns one TwoArms.
//
// Angles are the URDF's: yaw positive outward on both sides; pitch, elbow and
// wrist zero straight up, positive forward and down, each relative to the limb
// before it. A hand's place is where its pads meet, in the module's frame, plus
// `phi`, the way it points in its arm's vertical plane (0 up, pi/2 level
// ahead, pi straight down).
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const SIDES = ['left', 'right'];
export const JOINTS = ['yaw', 'pitch', 'elbow', 'wrist'];
const URDF_JOINT = { yaw: 'shoulder_yaw', pitch: 'shoulder_pitch', elbow: 'elbow', wrist: 'wrist' };
// Joint servos as the solver sees them: stiffness N·m/rad, damping, and the
// speed (rad/s) and acceleration (rad/s²) the commands are shaped to.
const DRIVE = {
  yaw: { K: 20, D: 1.0, v: 1.5, a: 6 }, pitch: { K: 40, D: 2.0, v: 1.2, a: 6 },
  elbow: { K: 30, D: 1.2, v: 1.6, a: 8 }, wrist: { K: 8, D: 0.15, v: 2.5, a: 14 },
};
// Jaws: `grip` is the share of the servo's stall torque the hand squeezes with
// (a servo held at stall burns). Angles: open, shut past the tips' meeting.
export const JAWS = { open: 0.38, shut: -0.42, empty: -0.30, grip: 0.6, v: 2.5, K: 3, D: 0.03, mesh: 6 };
// Keep-out distances, m: to the robot itself, to the floor settled, and to the
// floor while it drives (it leans ~11 degrees, and a hand ahead dips).
const GAP = 0.004, FLOOR = 0.001, FLOOR_MOVING = 0.05;

export const ARM_POSES = {
  rest: { yaw: 0, pitch: 0.5, elbow: 2.45, wrist: 0 },
  wave: { yaw: 1.0, pitch: 0.25, elbow: 0, wrist: 0 },
};
// The hand out in front, open and ready; and where it carries a load. x, y (outward), z, phi.
export const HAND_POSES = { ready: [0.245, 0.121, -0.02, 2.2], carry: [0.205, 0.121, 0.0, 2.75] };
// The spot both hands reach: on the robot's centre line, in the module's frame.
export const SHARED_SPOT = [0.290, 0, -0.06];

export class TwoArms {
  constructor(model, physics, ctl) {
    this.model = model; this.physics = physics; this.ctl = ctl;
    const at = (j) => model.joints[j].origin.xyz;
    const jaw = model.links.jaw_a_link_left, pad = jaw.collisions[1];
    const jz = at('jaw_a_left')[2];
    this.geo = {
      S: at('shoulder_yaw_left').slice(), L1: at('elbow_left')[2], L2: at('wrist_left')[2],
      pivot: [at('jaw_a_left')[1], jz], L3: jz + pad.origin.xyz[2],
      padFace: pad.origin.xyz[1] - pad.geometry.size[1] / 2, padR: pad.origin.xyz[2],
    };
    this.limits = Object.fromEntries(JOINTS.map((k) => [k, model.joints[`${URDF_JOINT[k]}_left`].limit]));
    this.mass = Object.fromEntries(['upper_arm', 'forearm', 'hand', 'jaw_a_link'].map((l) => {
      const i = model.links[`${l}_left`].inertial;
      return [l, { m: i.mass, z: i.origin.xyz[2] }];
    }));
    this.arms = Object.fromEntries(SIDES.map((side) => [side, {
      side, sy: side === 'left' ? 1 : -1, cmd: {}, q: {}, v: {}, jaw: 0, jawCmd: 0, stillFor: 0, blocked: false,
    }]));
    this.#initObstacles();
    this.loadX = 0; this.pitchAvg = 0;
    this.reset();
  }

  reset() {
    for (const a of Object.values(this.arms)) {
      a.cmd = { ...ARM_POSES.rest };
      a.q = { yaw: 0, pitch: 0, elbow: 0, wrist: 0 };     // the URDF's zero, where the body is put
      a.v = { yaw: 0, pitch: 0, elbow: 0, wrist: 0 };
      a.jaw = 0; a.jawCmd = 0; a.stillFor = 0; a.blocked = false; a.out = false;
    }
    this.loadX = 0; this.pitchAvg = 0; this.holdDrive = false;
  }

  // ------------------------------------------------------------ kinematics
  // Points of the arm in the module's frame. Returns a function (t, phi-chain):
  // `pt(base, phi, along, across, side)`.
  #frame(arm, yaw) {
    const a = arm.sy * yaw, c = Math.cos(a), s = Math.sin(a), [sx, sy0, sz] = this.geo.S, y0 = arm.sy * sy0;
    // r outward in the arm's plane, z up, l to the arm's own left
    return (r, z, l = 0) => [sx + r * c - l * s, y0 + r * s + l * c, sz + z];
  }
  // Where the pads meet, and the way the hand points, for joint angles q.
  fk(side, q = this.arms[side].q) {
    const { L1, L2, L3 } = this.geo, f1 = q.pitch, f2 = f1 + q.elbow, phi = f2 + q.wrist;
    const P = this.#frame(this.arms[side], q.yaw);
    return { p: P(L1 * Math.sin(f1) + L2 * Math.sin(f2) + L3 * Math.sin(phi), L1 * Math.cos(f1) + L2 * Math.cos(f2) + L3 * Math.cos(phi)), phi };
  }
  // Joint angles that put the pads at p (module frame), the hand pointing phi.
  // Closed form, the elbow always up and forward. `ok` is false when the place is
  // out of reach: the angles are then the nearest the arm gets.
  ik(side, [x, y, z], phi) {
    const { S, L1, L2, L3 } = this.geo, arm = this.arms[side], l = this.limits;
    const dx = x - S[0], dy = arm.sy * y - S[1], r = Math.hypot(dx, dy);
    const yaw = Math.atan2(dy, dx);
    const u = r - L3 * Math.sin(phi), w = z - S[2] - L3 * Math.cos(phi), D = Math.hypot(u, w);
    const ce = (D * D - L1 * L1 - L2 * L2) / (2 * L1 * L2);
    const elbow = Math.acos(clamp(ce, -1, 1));
    const pitch = Math.atan2(u, w) - Math.atan2(L2 * Math.sin(elbow), L1 + L2 * Math.cos(elbow));
    const q = { yaw, pitch: pitch < -2 ? pitch + 2 * Math.PI : pitch, elbow, wrist: 0 };
    q.wrist = phi - q.pitch - q.elbow;
    let ok = ce < 0.999 && ce > -1;
    for (const k of JOINTS) { const c = clamp(q[k], l[k].lower + 0.01, l[k].upper - 0.01); if (Math.abs(c - q[k]) > 1e-6) ok = false; q[k] = c; }
    q.ok = ok;
    return q;
  }

  // ------------------------------------------------------------ keep-out
  // The arm as spheres: [x, y, z, radius, part], part 0 for the cheeks
  // round the shoulder servo, which turn 3 mm off the wall and the block by design.
  #spheres(arm, q, jaw = arm.jaw) {
    const { L1, L2, pivot } = this.geo, P = this.#frame(arm, q.yaw), out = [];
    const f1 = q.pitch, f2 = f1 + q.elbow, f3 = f2 + q.wrist;
    const limb = (r0, z0, f) => { const s = Math.sin(f), c = Math.cos(f); return (t, fwd, l, R, part = 1) => out.push([...P(r0 + t * s + fwd * c, z0 + t * c - fwd * s, l), R, part]); };
    const up = limb(0, 0, f1);
    for (const l of [-0.0245, 0.0245]) { up(0.008, 0, l, 0.0105, 0); up(0.017, 0, l, 0.0090, 0); up(L1, 0, l, 0.0105); }
    for (const t of [0.032, 0.045, 0.058, 0.071, 0.084, 0.097]) for (const l of [-0.006, 0.006]) up(t, 0, l, 0.0075);
    for (const l of [-0.010, 0.010]) up(L1, -0.019, l, 0.0135);                        // the elbow servo's back
    const x1 = L1 * Math.sin(f1), z1 = L1 * Math.cos(f1), fo = limb(x1, z1, f2);
    for (const l of [-0.0245, 0.0245]) fo(0.018, 0, l, 0.0105); fo(0.030, 0, 0, 0.014); fo(0.055, 0, 0, 0.013); fo(0.080, 0, 0, 0.013);
    for (const l of [-0.011, 0.011]) fo(0.110, 0, l, 0.0125);
    const ha = limb(x1 + L2 * Math.sin(f2), z1 + L2 * Math.cos(f2), f3);
    for (const l of [-0.013, 0.013]) ha(0.026, 0, l, 0.0135);
    ha(0.033, -0.026, 0.012, 0.015);                                                    // the gripper servo
    for (const k of [1, -1]) {
      const s = Math.sin(jaw), c = Math.cos(jaw);                                       // a jaw open by `jaw` swings out
      for (const [y, t, R] of [[0.0195, 0.014, 0.007], [0.0195, 0.028, 0.007], [0.0185, 0.044, 0.007], [0.017, 0.062, 0.0085], [0.017, 0.066, 0.007]]) ha(pivot[1] + t * c - y * s, 0, k * (pivot[0] + y * c + t * s), R);
    }
    return out;
  }

  #initObstacles() {
    const m = this.model, cols = m.links.base_link.collisions;
    const half = (c) => c.geometry.size.map((v) => v / 2);
    this.module = { c: cols[0].origin.xyz, h: half(cols[0]) };
    const blocks = cols.slice(1).map((c) => ({ c: c.origin.xyz, h: half(c) }));
    this.blocks = { left: blocks.filter((b) => b.c[1] > 0), right: blocks.filter((b) => b.c[1] < 0) };
    // Everything the head can sweep, pan and tilt anywhere in their ranges: a
    // drum round the pan axis. The arms stay out of all of it, so the head
    // never has to wait for an arm.
    const h = m.links.head_link.collisions[0], pan = m.joints.neck_pan.origin.xyz, tz = m.joints.neck_tilt.origin.xyz[2], lt = m.joints.neck_tilt.limit;
    let R = 0, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i <= 20; i++) {
      const n = lt.lower + (lt.upper - lt.lower) * i / 20, c = Math.cos(n), s = Math.sin(n);
      for (const ex of [-1, 1]) for (const ez of [-1, 1]) {
        const x = h.origin.xyz[0] + ex * h.geometry.size[0] / 2, z = h.origin.xyz[2] + ez * h.geometry.size[2] / 2;
        R = Math.max(R, Math.hypot(x * c + z * s, h.geometry.size[1] / 2));
        z0 = Math.min(z0, -x * s + z * c); z1 = Math.max(z1, -x * s + z * c);
      }
    }
    this.head = { x: pan[0], y: pan[1], R, z0: pan[2] + tz + z0, z1: pan[2] + tz + z1 };
    this.levelHead = { ...this.head, R: Math.hypot(h.geometry.size[0] / 2 + Math.abs(h.origin.xyz[0]), h.geometry.size[1] / 2) };
    this.neck = { x: pan[0], y: pan[1], R: 0.056, z0: this.module.h[2], z1: this.head.z0 };
    // the wheels, and the discs outside the shins where a body has them
    const disc = (l) => m.links[l]?.visuals[0].geometry;
    this.discs = SIDES.flatMap((side, i) => [[`wheel_${side}_link`, 0], [`outrigger_${side}_link`, m.joints[`outrigger_${side}_mount`]?.origin.xyz[1]]]
      .filter(([l]) => disc(l)).map(([l, dy]) => ({ i, dy, radius: disc(l).radius, half: disc(l).length / 2 })));
    // the legs' boxes, each turning with its limb about y
    this.legBoxes = [];
    for (const side of SIDES) for (const [link, limb, off, turn] of [['thigh', 'hip', [0, 0, 0], 0], ['shin', 'knee', [0, 0, 0], 0], ['motor', 'knee', m.joints[`motor_${side}_mount`].origin.xyz, m.joints[`motor_${side}_mount`].origin.rpy[1]]]) {
      const l = m.links[link === 'motor' ? `motor_${side}_link` : `${link}_${side}`];
      for (const c of l.collisions) this.legBoxes.push({ side, limb, at: c.origin.xyz.map((v, i) => v + off[i]), turn: c.origin.rpy[1] + turn, h: half(c), c: [0, 0, 0], cos: 1, sin: 0 });
    }
    this.wheels = SIDES.map(() => [0, 0, 0]);
    this.setLegs({ left: { hip: 0, knee: 0 }, right: { hip: 0, knee: 0 } });
  }
  // Put the legs' shapes where the hip and knee angles have them.
  setLegs(legs) {
    const m = this.model;
    for (const [i, side] of SIDES.entries()) {
      const { hip, knee } = legs[side];
      const H = m.joints[`hip_${side}`].origin.xyz, K = m.joints[`knee_${side}`].origin.xyz, W = m.joints[`wheel_${side}`].origin.xyz;
      const rot = (a, [x, y, z]) => [x * Math.cos(a) + z * Math.sin(a), y, -x * Math.sin(a) + z * Math.cos(a)];
      const plus = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
      const kn = plus(H, rot(hip, K));
      this.wheels[i] = plus(kn, rot(hip + knee, W));
      for (const b of this.legBoxes) if (b.side === side) {
        const a = b.limb === 'hip' ? hip : hip + knee;
        b.c = plus(b.limb === 'hip' ? H : kn, rot(a, b.at));
        b.cos = Math.cos(a + b.turn); b.sin = Math.sin(a + b.turn);
      }
    }
  }

  // The floor under a point of the module's frame, m, at body pitch `pitch`.
  #height(x, z, pitch, y = 0) {
    const one = this.ctl.oneLeg, S = one?.only, side = S ? this.ctl.telemetry.side ?? 0 : 0;
    const [ax, , az] = this.wheels[S === 'right' ? 1 : 0];
    const h = this.ctl.wheelRadius + (z - az) * Math.cos(pitch) - (x - ax) * Math.sin(pitch);
    // leaning on one leg the floor comes up on that side, from where its wheel stands
    return S ? h * Math.cos(side) - (y - one.sy * one.pivot) * Math.sin(side) : h;
  }
  // The pads' middle above the floor, as it stands.
  height(side) { const { p } = this.fk(side); return this.#height(p[0], p[2], this.ctl.telemetry.pitch ?? 0, p[1]); }
  // The lowest point of an arm above the floor, body at `pitch`, `lower` metres lower than it stands.
  lowest(side, q = this.arms[side].q, pitch = this.ctl.telemetry.pitch ?? 0) {
    let low = Infinity;
    for (const [x, y, z, R] of this.#spheres(this.arms[side], q)) low = Math.min(low, this.#height(x, z, pitch, y) - R);
    return low;
  }

  // How far arm `side` at q is from the nearest thing on the robot, and from
  // the floor less its own margin: the smaller, m. Negative is inside.
  // Straight up, where a reset puts it, an arm is inside the edge of the drum the
  // head can sweep. Until it has come out (a second), what counts is the drum a
  // level head sweeps, and the head is level then: a reset centres it.
  clearance(side, q, jaw, full = this.arms[side].out) {
    const arm = this.arms[side], S = this.#spheres(arm, q, jaw), other = this.arms[side === 'left' ? 'right' : 'left'];
    const O = this.#spheres(other, other.q), pitch = this.ctl.telemetry.pitch ?? 0, M = this.module, H = full ? this.head : this.levelHead, N = this.neck;
    const box = (x, y, z, h) => {
      const dx = Math.abs(x) - h[0], dy = Math.abs(y) - h[1], dz = Math.abs(z) - h[2];
      return Math.hypot(Math.max(dx, 0), Math.max(dy, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dy, dz), 0);
    };
    const drum = (x, y, z, d) => { const r = Math.hypot(x - d.x, y - d.y) - d.R, v = Math.max(d.z0 - z, z - d.z1); return Math.hypot(Math.max(r, 0), Math.max(v, 0)) + Math.min(Math.max(r, v), 0); };
    let best = Infinity, near = '';
    for (const [x, y, z, R, part] of S) {
      const see = (d, name) => { if (d - R < best) { best = d - R; near = name; } };
      see(Math.min(drum(x, y, z, H), drum(x, y, z, N)), 'the head');
      if (part) see(box(x - M.c[0], y - M.c[1], z - M.c[2], M.h), 'the module');
      for (const s of SIDES) if (part || s !== side) for (const b of this.blocks[s]) see(box(x - b.c[0], y - b.c[1], z - b.c[2], b.h), 'a shoulder');
      for (const W of this.discs) {
        const w = this.wheels[W.i], r = Math.hypot(x - w[0], z - w[2]) - W.radius, v = Math.abs(y - w[1] - W.dy) - W.half;
        see(Math.hypot(Math.max(r, 0), Math.max(v, 0)) + Math.min(Math.max(r, v), 0), 'a wheel');
      }
      for (const b of this.legBoxes) { const dx = x - b.c[0], dz = z - b.c[2]; see(box(dx * b.cos - dz * b.sin, y - b.c[1], dx * b.sin + dz * b.cos, b.h), 'a leg'); }
      for (const o of O) see(Math.hypot(x - o[0], y - o[1], z - o[2]) - o[3], 'the other arm');
      see(this.#height(x, z, pitch, y) - FLOOR + GAP, 'the floor');
    }
    arm.near = near;                                    // what it was nearest to, as last asked
    return best;
  }
  clear(side, q, jaw) { return this.clearance(side, q, jaw) >= GAP; }

  // ------------------------------------------------------------ commands
  set(side, pose) { for (const k of JOINTS) if (pose[k] !== undefined) this.arms[side].cmd[k] = clamp(pose[k], this.limits[k].lower, this.limits[k].upper); }
  // Hand to a place. False (and nothing moves) when it is out of reach.
  reach(side, p, phi) { const q = this.ik(side, p, phi); if (q.ok) this.set(side, q); return q.ok; }
  // A named pose: ARM_POSES by joints, HAND_POSES by the hand's place.
  pose(side, name) {
    const h = HAND_POSES[name];
    if (h) return this.reach(side, [h[0], this.arms[side].sy * h[1], h[2]], h[3]);
    this.set(side, ARM_POSES[name]); return true;
  }
  // Move the hand from where it is being sent, by (forward, outward, up) metres and
  // `tilt` rad. Refused, whole, where the arm does not reach or would not be clear.
  nudge(side, [dx, dOut, dz], tilt = 0) {
    const arm = this.arms[side], now = this.fk(side, arm.cmd);
    const q = this.ik(side, [now.p[0] + dx, now.p[1] + arm.sy * dOut, now.p[2] + dz], now.phi + tilt);
    if (!q.ok || (!this.clear(side, q) && this.clearance(side, q) <= this.clearance(side, arm.cmd))) return false;
    this.set(side, q);
    return true;
  }
  grip(side, open) { const a = this.arms[side]; a.jawCmd = open === true ? JAWS.open : open === false ? JAWS.shut : clamp(open, JAWS.shut, JAWS.open); a.stillFor = 0; }
  jawAngle(side) { const p = this.physics; return (p.jointAngle(`jaw_a_${side}`) + p.jointAngle(`jaw_b_${side}`)) / 2; }
  // The gap between the pads' middles, m.
  gap(side) { const { pivot, padFace, padR } = this.geo, t = this.jawAngle(side); return Math.max(0, 2 * (pivot[0] + padFace * Math.cos(t) + padR * Math.sin(t))); }
  // open | closed | holding | moving. Holding: told to shut, stopped short of it.
  state(side) {
    const a = this.arms[side], t = this.jawAngle(side);
    if (a.stillFor < 0.15) return 'moving';
    if (a.jawCmd > JAWS.empty) return a.jawCmd > 0.15 ? 'open' : 'part open';
    return t > JAWS.empty ? 'holding' : 'closed';
  }

  // --------------------------------------------------------------- the step
  // The load in the hands moves the centre of mass, and nothing on the robot
  // weighs it. What it can feel is the lean it ends up needing to stand still:
  // the difference from the lean its own masses ask for is the load's doing.
  // Returns metres the centre of mass is ahead of where the model has it.
  senseLoad(dt, att, com, settled) {
    this.pitchAvg += (att.pitch - this.pitchAvg) * Math.min(1, dt / 0.7);
    if (settled) {
      const seen = -Math.tan(this.pitchAvg) * com.z - com.x;
      this.loadX = clamp(this.loadX + (seen - this.loadX) * dt / 2.5, -0.03, 0.03);
    }
    return this.loadX;
  }

  step(dt, { moving }) {
    this.holdDrive = false;
    for (const side of SIDES) this.#stepArm(this.arms[side], dt, moving);
    for (const side of SIDES) this.#stepJaws(this.arms[side], dt);
  }

  #stepArm(arm, dt, moving) {
    const { side } = arm, { physics, ctl } = this;
    let target = arm.cmd;
    // Off the floor as the body rocks, before it drives, and before the body comes down on them:
    // the same pose, raised by what is missing.
    const sink = Math.max(0, ctl.drop - ctl.cmd.drop), need = moving ? FLOOR_MOVING : FLOOR + 0.003;
    if (ctl.cmd.balance) {
      const low = this.lowest(side, target, moving ? 0 : undefined) - sink;
      if (low < need) {
        const h = this.fk(side, target), up = this.ik(side, [h.p[0], h.p[1], h.p[2] + need - low + 0.002], h.phi);
        target = up.ok ? up : ARM_POSES.rest;
      }
      if (moving && this.lowest(side, arm.q, 0) < FLOOR_MOVING - 0.008) this.holdDrive = true;
    }
    const now = this.clearance(side, arm.q);
    if (!arm.out && this.clearance(side, arm.q, arm.jaw, true) >= GAP) arm.out = true;
    // Every joint under its speed and acceleration, then the whole step checked
    // before it is taken. If it is not clear, each joint alone; if none is, stay.
    const next = {}, vel = {};
    for (const k of JOINTS) {
      const d = DRIVE[k], err = target[k] - arm.q[k];
      const want = Math.sign(err) * Math.min(d.v, Math.sqrt(2 * d.a * 0.8 * Math.abs(err)), Math.abs(err) / dt);
      vel[k] = arm.v[k] + clamp(want - arm.v[k], -d.a * dt, d.a * dt);
      next[k] = arm.q[k] + vel[k] * dt;
      if ((target[k] - next[k]) * err < 0 && Math.abs(vel[k]) < 2 * d.a * dt) { next[k] = target[k]; vel[k] = 0; }
    }
    const moved = (q) => JOINTS.some((k) => Math.abs(q[k] - arm.q[k]) > 1e-9);
    const fine = (q) => { const c = this.clearance(side, q); return c >= GAP || c > now; };
    let q = null;
    if (!moved(next)) q = next;
    else if (fine(next)) q = next;
    else for (const k of ['elbow', 'pitch', 'wrist', 'yaw']) { const one = { ...arm.q, [k]: next[k] }; if (moved(one) && fine(one)) { q = one; break; } }
    arm.blocked = !q;
    q ??= arm.q;
    for (const k of JOINTS) { arm.v[k] = q[k] === next[k] ? vel[k] : 0; arm.q[k] = q[k]; }

    // The weight of the arm itself is known, so the command leads by what the servo
    // gives under it; a load in the hand is not known, and sags.
    const { L1, L2 } = this.geo, g = 9.81, M = this.mass, p = ctl.telemetry.pitch ?? 0;
    const f1 = arm.q.pitch + p, f2 = f1 + arm.q.elbow, f3 = f2 + arm.q.wrist, hm = M.hand.m + 2 * M.jaw_a_link.m;
    const hz = (M.hand.m * M.hand.z + 2 * M.jaw_a_link.m * (this.geo.pivot[1] + M.jaw_a_link.z)) / hm;
    const tw = g * hm * hz * Math.sin(f3);
    const te = tw + g * (hm * L2 + M.forearm.m * M.forearm.z) * Math.sin(f2);
    const tp = te + g * ((hm + M.forearm.m) * L1 + M.upper_arm.m * M.upper_arm.z) * Math.sin(f1);
    const lead = { yaw: 0, pitch: tp / DRIVE.pitch.K, elbow: te / DRIVE.elbow.K, wrist: tw / DRIVE.wrist.K };
    ctl.delayed(`arm_${side}`, { ...arm.q }, (c) => { for (const k of JOINTS) physics.setPosition(`${URDF_JOINT[k]}_${side}`, c[k] - lead[k], DRIVE[k].K, DRIVE[k].D); });
  }

  #stepJaws(arm, dt) {
    const { side } = arm, p = this.physics, step = clamp(arm.jawCmd - arm.jaw, -JAWS.v * dt, JAWS.v * dt);
    // opening into something of the robot's own: stop there
    if (step < 0 || this.clearance(side, arm.q, arm.jaw + step) >= GAP || this.clearance(side, arm.q, arm.jaw + step) >= this.clearance(side, arm.q)) arm.jaw += step;
    p.setGeared(`jaw_a_${side}`, `jaw_b_${side}`, arm.jaw, JAWS.K, JAWS.D, JAWS.grip, JAWS.mesh);
    const t = this.jawAngle(side);
    arm.stillFor = Math.abs(arm.jaw - arm.jawCmd) < 1e-3 && Math.abs(t - (arm.seen ?? t)) / dt < 0.25 ? arm.stillFor + dt : 0;
    arm.seen = t;
  }
}
