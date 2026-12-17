// Robot control: leg IK for ride height, a cascaded balance loop for the
// wheels, and the servo commands that drive both. Nothing here hardcodes link
// lengths — they are read back out of the URDF so the model stays the source
// of truth.
import * as THREE from 'three';
import { makeBoxHead } from './box-head.js';
import { TwoArms } from './arms-control.js';
import { OneLeg, ONE_LEG } from './one-leg.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// The policy interface, shared with the training environment in ../../ml.
// Change one side and the other, and the parity fixture, together.
export const OBS_LAYOUT = {
  base_ang_vel: [0, 3], projected_gravity: [3, 6], velocity_command: [6, 9],
  joint_pos: [9, 14],            // hip L, hip R, neck, knee L, knee R — offsets from the stance pose
  joint_vel: [14, 21],           // the same five, then wheel L, wheel R
  last_action: [21, 28],
  base_pose_command: [28, 31],   // pitch, roll, ride height (m)
  head_ang_vel: [31, 34],        // a gyro in the head
};
export const OBS_DIM = 34;
export const ACTION_DIM = 7;
// The arms: shoulder and elbow, angles from straight up, positive swinging
// forward and down; the elbow relative to the upper arm. FK and IK of the plate
// pin (where the plate hangs from the forearms) in the wheel module's x-z,
// from the URDF's numbers: shoulder at (22, 78) mm, 130 + 130 mm, the hooks
// hanging 28 mm under the crossbar's pivot, 0.105 m + z − 0.028 off the floor.
export const ARM = { shoulder: [0.022, 0.078], L1: 0.130, L2: 0.130, hang: 0.028, base: 0.105 };
export function armFK(s, e) {
  const ex = ARM.shoulder[0] + ARM.L1 * Math.sin(s), ez = ARM.shoulder[1] + ARM.L1 * Math.cos(s);
  return { elbow: [ex, ez], pin: [ex + ARM.L2 * Math.sin(s + e), ez + ARM.L2 * Math.cos(s + e)] };
}
// Gains of the two cubes on legs, where they differ from the cascade's own
// (docs/07 has the numbers): gentle accelerations and slow, shaped height
// moves (dropSlew m/s, dropAccel m/s²). axleTau, axleRate, axleReach: how fast and how far
// the axle follows the centre of mass, seconds, m/s, m.
const CUBE_LEG_GAINS = { kp: 60, kd: 2, kv: 0.8, ki: 0.4, maxLean: 0.40, accelShare: 0.15, dropSlew: 0.06, dropAccel: 0.10, axleTau: 0.8, axleRate: 0.05, axleReach: 0.035 };
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));
// The pose that puts the plate pin at (x, z), elbow up (the other solution
// puts the elbow through the floor or the module for every target in front).
export function armIK(x, z) {
  const dx = x - ARM.shoulder[0], dz = z - ARM.shoulder[1], { L1, L2 } = ARM;
  const d = clamp(Math.hypot(dx, dz), Math.abs(L1 - L2) + 0.01, L1 + L2 - 1e-4);
  const t = Math.atan2(dx, dz), a = Math.acos(clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1));
  const sol = [t - a, t + a].map((sh) => {
    const ex = L1 * Math.sin(sh), ez = L1 * Math.cos(sh);
    return { s: sh, e: wrap(Math.atan2(dx - ex, dz - ez) - sh), ez };
  });
  return sol[0].ez >= sol[1].ez ? sol[0] : sol[1];
}
// The pose that puts the hooks at x ahead of the module's centre and h off
// the floor.
const hooksAt = (x, h) => armIK(x, h - ARM.base + ARM.hang);
// Named poses. fold: hooks 75 mm up just in front of the module, like
// Vector's; carry: 62 mm; pick: hooks ~8 mm off the floor at the standing
// lean; reach: forward and up; up and park are the arms straight.
export const POSES = {
  fold: hooksAt(0.095, 0.075), carry: hooksAt(0.120, 0.062), pick: hooksAt(0.140, 0.023),
  reach: hooksAt(0.230, 0.160), up: { s: 0, e: 0 }, back: { s: -Math.PI / 2, e: 0 }, park: { s: -2.09, e: -0.31 },
};
const CARRY_HOOKS = ARM.base + armFK(POSES.carry.s, POSES.carry.e).pin[1] - ARM.hang;
// Past this, swinging back, the shoulder puts the CoM so far behind the axle
// that the trim would pass the module's front edge: balancing stops there on
// the way to parking, and starts there on the way back.
const PARK_RELEASE = -0.33;      // hip L, hip R, knee L, knee R, wheel L, wheel R, neck
// The two cubes on legs (two_cube_v2_robot.urdf): the ride heights the
// sandbox offers, metres from the floor to the module's centre. The knee could
// fold and stretch a little further either way; docs/07 says what each end is
// limited by.
export const LEG_RIDE = { min: 0.225, max: 0.340 };
export const ACTION_SCALE = { leg: 0.25, wheel: 20.0, neck: 0.5 };

export class RobotController {
  constructor(model, physics) {
    this.model = model; this.physics = physics;
    this.base = physics.bodies.get(model.root === 'base_footprint' ? 'base_link' : model.root);
    this.baseLink = physics.bodies.get(physics.owner.get('base_link'));

    this.wheelRadius = model.links.wheel_left_link.collisions[0].geometry.radius;
    // The URDF states the drive's ceilings — effort at the wheel and the
    // step-rate limit; honour them rather than commanding what no motor can do.
    this.wheelLimit = model.joints.wheel_left.limit;

    // Leg geometry straight from the URDF — or none: the no-legs variant
    // bolts the wheels to the chassis, and then there is no IK, no crouch,
    // no posture trim, only the balance loop on the wheels.
    // 'knee': hip + knee, the project's leg. 'hip': one segment on the hip
    // alone — the hip then sets fore-aft axle position and height TOGETHER,
    // so "ride height" here is a swing of the leg that the body has to lean
    // to follow. 'none': wheels on the body (the no-legs and two-cube bodies).
    this.legType = model.joints.knee_left ? 'knee' : model.joints.hip_left ? 'hip' : 'none';
    this.legged = this.legType !== 'none';
    this.hipJoints = ['hip_left', 'hip_right'];
    // The two cubes on legs: the wheel module and its arms, on hips and knees.
    // Its IK puts the axle anywhere under the module, not only straight below
    // the hip, and keeps it under the centre of mass as that moves.
    const twoArms = !!model.joints.shoulder_yaw_left;        // v3: two separate arms instead of the joined pair
    this.cubeLegs = this.legType === 'knee' && (!!model.joints.lift || twoArms);
    if (this.legType === 'knee') {
      const knee = model.joints.knee_left.origin.xyz;      // in thigh frame
      const axle = model.joints.wheel_left.origin.xyz;     // in shin frame
      this.k = new THREE.Vector2(knee[0], knee[2]);
      this.a = new THREE.Vector2(axle[0], axle[2]);
      this.kneeLimit = model.joints.knee_left.limit;
      this.hipLimit = model.joints.hip_left.limit;
      this.hipZ = model.joints.hip_left.origin.xyz[2];
      // Tyre centre to tyre centre: the wheels hang outboard of the leg plane.
      this.track = Math.abs(
        (model.joints.hip_left.origin.xyz[1] + model.joints.wheel_left.origin.xyz[1])
        - (model.joints.hip_right.origin.xyz[1] + model.joints.wheel_right.origin.xyz[1]));
      this.dropRange = [this.dropFor(this.kneeLimit.lower), this.dropFor(this.kneeLimit.upper)];
      this.restDrop = this.dropFor(0);
      // Default stance. The URDF's zero pose stands 0.38 m up, six wheel radii;
      // Beni stands at three. A lower stance shortens the pendulum, drops the
      // CoM, and leaves room to stand UP as well as crouch. 0.30 m is the middle
      // of the workspace: knee -57°, hip +30°.
      this.stanceDrop = this.dropForRide(0.30);
      if (this.cubeLegs) this.#initCubeLegs(model);
    } else if (this.legType === 'hip') {
      const axle = model.joints.wheel_left.origin.xyz;     // in the leg frame
      this.legLength = Math.hypot(axle[0], axle[2]);
      this.kneeLimit = null;
      this.hipLimit = model.joints.hip_left.limit;
      this.hipZ = model.joints.hip_left.origin.xyz[2];
      this.track = Math.abs(
        (model.joints.hip_left.origin.xyz[1] + model.joints.wheel_left.origin.xyz[1])
        - (model.joints.hip_right.origin.xyz[1] + model.joints.wheel_right.origin.xyz[1]));
      // "drop" is the vertical hip-to-axle distance, L·cos(hip). There is no
      // usable crouch: swinging the leg puts the axle behind the hip, the body
      // has to lean to follow, and the posture trim then swings it straight
      // back. Tried in the sandbox — 40° of swing was 42° of pitch and a fall
      // — so the stance is the leg straight down and the hip is the trim.
      this.dropRange = [this.legLength, this.legLength];
      this.restDrop = this.legLength;
      this.stanceDrop = this.legLength;
    } else {
      this.kneeLimit = this.hipLimit = null;
      this.hipZ = model.joints.wheel_left.origin.xyz[2];   // the axle, in the chassis frame
      this.track = Math.abs(model.joints.wheel_left.origin.xyz[1] - model.joints.wheel_right.origin.xyz[1]);
      this.dropRange = [0, 0]; this.restDrop = 0; this.stanceDrop = 0;
    }

    // Passive springs declared in the URDF (Gazebo per-joint tags), in
    // parallel with the servo on that joint. `springScale` is the sandbox's
    // knob for taking them out again; the firmware never sees them.
    this.springs = Object.entries(model.springs ?? {}).map(([joint, sp]) => ({ joint, ...sp }));
    this.springOf = Object.fromEntries(this.springs.map((sp) => [sp.joint, sp]));

    // How fast this robot may be ASKED to go, which is not how fast it can go.
    // To hold a lean the inner loop has to command wheel speed on top of the
    // travelling speed, and it can only do that with speed the drive command has
    // not already spent: pin the wheels at their limit and the balance loop has
    // nothing left, so the robot simply falls over while tracking its setpoint
    // perfectly. With the stepper drive the cliff is torque rather than speed:
    // past the motor's corner speed the ceiling falls as 1/ω, so the reserve
    // has to be taken from the speed where torque is still there, not from the
    // step-rate limit. `motorCorner` below is that speed.
    this.speedLimit = 0;
    this.turnLimit = 0;
    this.govern = 1;                                   // 0..1, the live envelope
    this.demand = 0;                                   // smoothed wheel-speed demand

    this.gains = {
      kp: 90, kd: 4, ki: 0.8, kv: 0.8, maxLean: 0.28,
      // Share of the room between the trim and each bottom edge of the wheel
      // module the predicted pitch may use (bodies whose box can touch the floor).
      // 0.5 measured on the two cubes: the box touches a couple of degrees
      // before the geometric edge angle (tyre sink, contact skin), and at
      // 0.6 a 5 N·s backward shove rolled it over the rear edge.
      edgeShare: 0.5,
      // N·m per rad/s of wheel-speed error. With a gearmotor this was the
      // motor's own compliance; with a stepper it is the FIRMWARE's: the step
      // rate chases the commanded speed with a time constant of (load inertia /
      // this), ~10 ms here, under the torque ceiling. A stiff chase (8) bangs
      // between the torque limits and falls off a 2 N·s shove; 1.0 absorbs
      // 4 N·s. Measured in docs/05-simulator.md.
      wheelTorque: 1.0,
      // Stepper pull-out corner, rad/s AT THE WHEEL: 250 rpm at the motor
      // through the 3:1 belt. Below it the drive delivers the URDF's effort;
      // above it the ceiling decays as corner/ω. A property of the motor, not a
      // tuning knob — see docs/03-hardware.md.
      motorCorner: 8.7,
      servo: { stiffness: 40, damping: 3 },
      springScale: 1,   // 0 removes the knee springs, 1 is what the URDF says
      // Posture: a slow integrator that moves the axle under the centre of
      // mass by rotating the hips, so the body sits level instead of carrying
      // the balance trim as a permanent nose-down tilt — 5° standing and 10°
      // crouched without it. rad of hip per rad·s of held lean.
      kPosture: 0.3,
      postureMax: 0.35,
      // Command latency, seconds. The loop the sandbox models runs on the
      // controller (the ESP32-S3), so it is the IMU's sample interval plus the
      // step generator's ramp; a policy evaluated on the mini PC over Wi-Fi is
      // 20–40 ms. Beni trains under 20–50 ms of randomised lag.
      latency: 0.01,
      // Ride-height slew, m/s. A step in the height command is a step in the
      // axle's position under the body, which the balance loop reads as a
      // shove: commanded straight from the zero pose to 0.24 m it falls over.
      dropSlew: 0.12,
      // Station keeping and heading hold. Not on the panel: these are what make
      // it stand still rather than what make it balance, and they want tuning
      // about as often as the wheel radius does.
      // The neck's command, shaped: rad/s and rad/s². A step at the servo's
      // own speed rocked the body 9° and more; see the comment in step().
      neckRate: 2.5,
      neckAccel: 12,
      neckMargin: 0.09,   // rad: how far the trim the head asks for must stay from either edge
      // The pan's command, shaped the same way. Its load is inertia only
      // (~8.6e-4 kg·m² with the sunglasses), so 30 rad/s² is 0.026 N·m on the
      // MG90S and a yaw kick into the body the heading hold does not notice.
      panRate: 4.0,
      panAccel: 30,
      kx: 0.3,          // station error (m) -> lean (rad)
      leanTau: 0.10,    // s, low-pass on the lean setpoint
      station: 0.25,    // m, how far off station the position term may argue for
      kYaw: 4.0,        // heading error (rad) -> yaw rate (rad/s)
      kYawRate: 0.35,   // yaw rate error -> extra differential
      // Wheel speed is one budget and balancing is paid out of it first. This is
      // the share of it reserved for balancing, which travelling and turning may
      // not touch.
      balanceReserve: 0.5,
      // Share of the lean budget an acceleration may spend, via the drive slew.
      // Capping what the OUTER loop may ask for was tried and is actively
      // harmful: that lean is the only thing that arrests speed, so a robot that
      // may not lean fully cannot stop, and it falls off a 3 N·s shove.
      accelShare: 0.45,
      governAt: 0.90,   // wheel-speed demand that starts spending the envelope
      governDown: 15,   // how fast the envelope collapses when the wheels saturate
      governUp: 0.4,    // and how slowly it is handed back
      governTau: 0.10,  // s, smoothing on the demand so transients do not flap it
    };
    if (this.cubeLegs) Object.assign(this.gains, CUBE_LEG_GAINS);
    this.cmd = { drive: 0, turn: 0, drop: this.stanceDrop, neck: 0, pan: 0, levelFace: false, getUp: false,
      shoulder: POSES.carry.s, elbow: POSES.carry.e, balance: true, mode: 'pid' };
    this.armCmd = { ...POSES.carry };                  // the slewed arm targets
    this.drop = this.stanceDrop;                       // the slewed height command
    this.hipTrim = 0;
    // The delay line: what was decided `latency` ago is what the joints see.
    this.queue = [];
    // The policy interface — see observe() and applyAction(). A policy is a
    // function from the observation vector to seven actions; null means the
    // cascade below drives the robot.
    this.policy = null;
    this.lastAction = new Float32Array(ACTION_DIM);
    this.policyLeg = null;
    // What the wheels are actually being asked for, after slew limiting. A step
    // change on the turn command topples the robot; real drive commands ramp.
    this.applied = { drive: 0, turn: 0 };
    // Accelerating is leaning: a m/s² costs atan(a/g) of lean, on top of the trim
    // the robot is already holding and whatever the balance loop needs next.
    // Spend the whole budget on it and the loop has nothing left to catch itself
    // with, which is why a held key used to be a fall — and why it fell going
    // backwards first, since there the acceleration lean and the nose-down trim
    // add instead of cancelling.
    this.slew = { drive: 9.81 * Math.tan(this.gains.maxLean * this.gains.accelShare), turn: 3.0 };
    // The speed budget is the lesser of the step-rate limit and the speed at
    // which the torque curve has already halved — a stepper has no business
    // cruising where it has lost most of its torque.
    const wMax = Math.min(this.wheelLimit?.velocity ?? Infinity, 2 * this.gains.motorCorner);
    const budget = wMax * (1 - this.gains.balanceReserve);
    this.speedLimit = budget * this.wheelRadius;
    // Turning spends from the same budget: a yaw rate costs w*(track/2)/R of
    // wheel speed. Half of what travelling may spend keeps a full-lock turn from
    // eating the reserve on its own.
    this.turnLimit = (budget * 0.5) / (this.track / 2 / this.wheelRadius);
    // On legs the pendulum is three to five times longer: at 0.55 m/s it fell in
    // the crouch, and turning faster than this while tall it crept off its spot.
    if (this.cubeLegs) { this.speedLimit = Math.min(this.speedLimit, 0.45); this.turnLimit = Math.min(this.turnLimit, 1.0); }

    this.integ = 0;
    this.lean = 0;
    // Odometry, as the step counters would give it: how far the wheels have
    // actually carried the robot, and how far the drive command says they should have.
    this.odom = 0;
    // Share of recent time the drive asked for more torque than the stepper
    // has — on hardware, time spent losing steps.
    this.stall = 0;
    this.prevLeg = null;
    this.station = 0;
    this.yawRef = null;
    // CoM height above the axle — the lever the body swings on. Read from the
    // model at the rest pose rather than written down, so it follows the URDF.
    // The no-legs body is lighter and shorter in the lever: the legged
    // tuning parks its steppers in the stall band a third of the time while
    // standing still. Measured in the sandbox, docs/07-no-legs.md.
    if (!this.legged) { this.gains.kp = 60; this.gains.kd = 3; }
    this.comHeight = Math.max(0.05, physics.centerOfMass().z - this.wheelRadius);
    // Trim: the body pitch that puts the centre of mass over the axle. A
    // body built to fall backward when switched off (the two cubes: the bank
    // at the back, the CoM 5 mm behind the axle) has to stand leaning a few
    // degrees forward, and the lean limits below are measured from there,
    // not from upright. Legged bodies trim with their hips instead.
    this.trim = this.legged && !this.cubeLegs ? 0 : this.trimNow();
    // A wheel module whose own bottom edges are the stops (the cube) must not
    // be asked to lean past them. On the edge the lean the speed loop asks
    // for never arrives, the wheels keep pushing, and the robot skids along
    // on its edge instead of stopping — measured: a 2 N·s shove left it
    // dragging its rear edge at 0.14 m/s indefinitely. What touches the
    // edge is the body's actual pitch, not the setpoint: the inner loop
    // commands wheel speed kp·(pitch − lean), so at a steady speed v the
    // pitch sits v/(R·kp) ahead of the setpoint — 6° at 0.45 m/s. A fixed
    // cap on the setpoint therefore either lets it overshoot onto the front
    // edge while accelerating or stops it braking out of a backward roll;
    // the bounds are applied to the predicted pitch instead (see step()), at
    // `edgeShare` of the room between the trim and each edge.
    this.edges = this.cubeLegs ? null : edgeAngles(model, this.wheelRadius);   // on legs the module never reaches the floor
    // The load a wheel motor pushes against: its own spin inertia plus half
    // the robot at the rolling radius. Used to make the sandbox's implicit motor
    // honour the stepper's torque ceiling — see RobotPhysics.driveWheel.
    this.driveInertia = (model.links.wheel_left_link.inertial?.iyy ?? 0)
      + physics.totalMass() / 2 * this.wheelRadius ** 2;
    this.telemetry = {};
    this.arms = twoArms ? new TwoArms(model, physics, this) : null;
    this.oneLeg = model.links.outrigger_left_link ? new OneLeg(model, this) : null;      // stands on one leg too
    // Its leg servos: 12 V bus servos (STS3250 class), 4.9 N·m at stall, 7.9 rad/s free,
    // and half a degree of lash in gears, horn and linkage together.
    if (this.oneLeg) this.gains.legServo = { stall: 4.9, free: 7.9, play: 0.0087 };
    this.auto = null;              // v3: a sequence (pick.js) that writes the commands while it runs
    this.basePos = new THREE.Vector3();
    this.baseQuat = new THREE.Quaternion();
  }

  // The two cubes on legs: segment lengths and their directions at joint zero
  // (angles from straight down, positive rearward), the ride-height range, and
  // where the axle goes, fore and aft of the module's centre.
  #initCubeLegs(model) {
    this.hipX = model.joints.hip_left.origin.xyz[0];
    this.thigh = { L: this.k.length(), at: Math.atan2(-this.k.x, -this.k.y) };
    this.shin = { L: this.a.length(), at: Math.atan2(-this.a.x, -this.a.y) };
    this.dropRange = [LEG_RIDE.min, LEG_RIDE.max].map((h) => h - this.wheelRadius + this.hipZ);
    this.stanceDrop = this.restDrop = -(this.k.y + this.a.y);          // joint zero is the stance
    this.axleX = this.stanceAxleX = this.hipX + this.k.x + this.a.x;
  }

  // Axle position in the hip frame with knee angle q2 (hip at zero).
  legVector(q2) {
    const c = Math.cos(q2), s = Math.sin(q2);
    return new THREE.Vector2(
      this.k.x + this.a.x * c + this.a.y * s,
      this.k.y - this.a.x * s + this.a.y * c,
    );
  }
  dropFor(q2) { return this.legType === 'knee' ? this.legVector(q2).length() : this.legType === 'hip' ? this.legLength * Math.cos(q2) : 0; }
  // Hip-to-axle distance that puts the chassis centre `ride` metres up.
  dropForRide(ride) { return clamp(ride - this.wheelRadius + this.hipZ, this.dropRange[0], this.dropRange[1]); }
  rideFor(drop) { return this.wheelRadius + drop - this.hipZ; }

  // Inverse: pick the knee angle giving this hip->axle distance, then rotate the
  // hip so the axle hangs directly below the hip. Bisection — d(q2) is monotonic
  // across the knee's legal range.
  solveLeg(drop) {
    if (this.legType === 'none') return { hip: 0, knee: 0 };
    if (this.cubeLegs) return this.solveCubeLeg(drop, this.axleX);
    if (this.legType === 'hip') return { hip: Math.acos(clamp(drop / this.legLength, 0, 1)), knee: 0 };
    let lo = this.kneeLimit.lower, hi = this.kneeLimit.upper;
    const target = clamp(drop, this.dropRange[0], this.dropRange[1]);
    for (let i = 0; i < 40; i++) {
      const mid = (lo + hi) / 2;
      if (this.dropFor(mid) < target) lo = mid; else hi = mid;
    }
    const q2 = (lo + hi) / 2;
    const v = this.legVector(q2);
    const q1 = clamp(Math.atan2(v.x, -v.y), this.hipLimit.lower, this.hipLimit.upper);
    return { hip: q1, knee: q2 };
  }

  // Two-link IK: hip and knee that put the axle `drop` under the hip and
  // `axleX` ahead of the module's centre, knee behind. Closed form.
  solveCubeLeg(drop, axleX) {
    const { thigh, shin, hipX, hipLimit: lh, kneeLimit: lk } = this;
    const x = axleX - hipX, D = clamp(Math.hypot(x, drop), Math.abs(thigh.L - shin.L) + 1e-3, thigh.L + shin.L - 1e-4);
    const acos = (v) => Math.acos(clamp(v, -1, 1));
    const t = Math.atan2(-x, drop) + acos((thigh.L ** 2 + D * D - shin.L ** 2) / (2 * thigh.L * D));   // thigh, from straight down, rearward
    const s = t - Math.PI + acos((thigh.L ** 2 + shin.L ** 2 - D * D) / (2 * thigh.L * shin.L));      // shin, the same way
    const hip = clamp(t - thigh.at, lh.lower, lh.upper);
    return { hip, knee: clamp(s - shin.at - hip, lk.lower, lk.upper) };
  }

  // Where the axle is in the module's frame, from the joints as they are.
  axleInModule() {
    const w = this.model.joints.wheel_left.origin.xyz;
    if (!this.cubeLegs) return [w[0], w[2]];
    const h = this.physics.jointAngle('hip_left'), t = this.thigh.at + h, s = this.shin.at + h + this.physics.jointAngle('knee_left');
    return [this.hipX - this.thigh.L * Math.sin(t) - this.shin.L * Math.sin(s), this.hipZ - this.thigh.L * Math.cos(t) - this.shin.L * Math.cos(s)];
  }

  // What holds one leg up where the legs are commanded now, by statics (the
  // weight over the axle, upright, standing still): N·m at the knee, the part
  // of it its spring carries, what is left for the servo, and the hip's.
  // `share` of the robot's weight on this leg: 0.5 standing, 1 on one leg.
  legLoad(share = 0.5, leg = this.solveLeg(this.drop)) {
    const { model: m, thigh, shin } = this, g = 9.81;
    const t = thigh.at + leg.hip, s = shin.at + leg.hip + leg.knee;
    const mass = (n) => m.links[n].inertial.mass, com = (n) => Math.hypot(m.links[n].inertial.origin.xyz[0], m.links[n].inertial.origin.xyz[2]);
    const mo = m.joints.motor_left_mount.origin.xyz, up = share * this.physics.totalMass() * g - (mass('wheel_left_link') + (m.links.outrigger_left_link?.inertial.mass ?? 0)) * g;   // what the axle pushes up with
    const xk = -thigh.L * Math.sin(t), sin = Math.sin(s);               // the knee behind the hip; everything on the shin, from the knee
    const below = [[up, -shin.L * sin], [-mass('shin_left') * g, -com('shin_left') * sin], [-mass('motor_left_link') * g, -Math.hypot(mo[0], mo[2]) * sin]];
    const knee = below.reduce((a, [f, x]) => a + f * x, 0), sp = this.springOf.knee_left;
    const hip = below.reduce((a, [f, x]) => a + f * (x + xk), 0) + mass('thigh_left') * g * com('thigh_left') * Math.sin(t);
    const spring = sp ? this.gains.springScale * sp.k * (sp.ref - leg.knee) : 0;
    return { knee, spring, servo: knee - spring, hip };
  }

  // Body attitude, yaw-invariant.
  attitude() {
    const b = this.baseLink;
    this.physics.linkTransform('base_link', this.basePos, this.baseQuat);
    const q = new THREE.Quaternion().copy(b.rotation());
    const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const left = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    const up = new THREE.Vector3(0, 0, 1).applyQuaternion(q);
    const w = new THREE.Vector3().copy(b.angvel());
    const v = new THREE.Vector3().copy(b.linvel());
    const flat = new THREE.Vector3(fwd.x, fwd.y, 0);
    if (flat.lengthSq() > 1e-9) flat.normalize();
    return {
      pitch: Math.asin(clamp(-fwd.z, -1, 1)),
      roll: Math.asin(clamp(up.y, -1, 1)),
      side: Math.asin(clamp(-left.z, -1, 1)),             // lean to the left, whichever way it faces
      // The rate of `pitch`. Leaning on one leg the gyro's y axis also picks up the turning
      // that comes with rolling, so y and z are combined; level, it is the y gyro.
      pitchRate: this.oneLeg ? w.x * -flat.y + w.y * flat.x : w.dot(left),
      yaw: Math.atan2(flat.y, flat.x),
      yawRate: w.z,
      // The BODY's forward velocity. Do not close the outer loop on this: the
      // body sits 0.24 m above the axle, so it carries h*pitchRate and reads
      // motion the wheels never made. Ground speed comes from the wheels.
      bodySpeed: v.dot(flat),
      height: this.basePos.z,
      upright: up.z,
    };
  }

  // The body pitch that puts the centre of mass over the axle, measured now:
  // anything that moves mass fore and aft (the lift and what it carries, the
  // neck) moves it, so a body without hips recomputes it every step instead of
  // leaving the integrator to find it after the fact.
  trimNow() {
    const { physics } = this, axle = this.tmpAxle ??= new THREE.Vector3(), q = this.tmpQ ??= new THREE.Quaternion();
    const base = this.tmpBase ??= new THREE.Vector3(), bq = this.tmpBQ ??= new THREE.Quaternion();
    physics.linkTransform(`wheel_${this.oneLeg?.only ?? 'left'}_link`, axle, q);
    physics.linkTransform('base_link', base, bq);
    const d = physics.centerOfMass().clone().sub(axle).applyQuaternion(bq.clone().invert());   // axle -> CoM, body frame
    this.comOffset = d;
    return Math.atan2(-d.x, d.z);
  }

  // The trim the body would need with the head turned to neck angle n
  // instead of where it is: the head's centre of mass swung about the neck
  // pivot, everything else left where it is.
  trimWithNeck(n) {
    const { physics } = this, j = this.model.joints.neck_tilt;
    const head = physics.bodies.get(physics.owner.get(j.child));
    if (!head) return this.trimNow();
    const axle = this.tmpAxle ??= new THREE.Vector3(), q = this.tmpQ ??= new THREE.Quaternion();
    const base = this.tmpBase ??= new THREE.Vector3(), bq = this.tmpBQ ??= new THREE.Quaternion();
    physics.linkTransform('wheel_left_link', axle, q);
    physics.linkTransform('base_link', base, bq);
    // The pivot where the tilt joint's parent (the pan stage) has it now.
    const pp = this.tmpPP ??= new THREE.Vector3(), pq = this.tmpPQ ??= new THREE.Quaternion();
    physics.linkTransform(j.parent, pp, pq);
    const pivot = new THREE.Vector3(...j.origin.xyz).applyQuaternion(pq).add(pp);
    const axis = new THREE.Vector3(...(j.axis ?? [0, 1, 0])).applyQuaternion(pq).normalize();
    const M = physics.totalMass(), m = head.mass(), ch = new THREE.Vector3().copy(head.worldCom());
    const moved = ch.clone().sub(pivot).applyAxisAngle(axis, n - physics.jointAngle('neck_tilt')).add(pivot);
    const com = physics.centerOfMass().multiplyScalar(M).addScaledVector(ch, -m).addScaledVector(moved, m).divideScalar(M);
    const d = com.sub(axle).applyQuaternion(bq.clone().invert());
    return Math.atan2(-d.x, d.z);
  }

  // The neck may only go where the body can still balance with room to
  // spare: with a 0.6 kg head, looking up put the balance point at 10°
  // nose-down with the front edge at 12° — no room left to lean further, and
  // the robot rolled away backward (measured: 2 m in 20 s of nodding). The
  // command is cut back to the angle whose trim keeps neckMargin from either
  // edge. Trim is monotonic in the neck angle, so a bisection finds it.
  neckWithinMargin(n) {
    if (!this.edges) return n;
    const hi = this.edges.front - this.gains.neckMargin, lo = -this.edges.back + this.gains.neckMargin;
    const ok = (x) => { const t = this.trimWithNeck(x); return t <= hi && t >= lo; };
    if (ok(n)) return n;
    let a = this.physics.jointAngle('neck_tilt');
    if (!ok(a)) a = 0;
    if (!ok(a)) return a;
    let b = n;
    for (let i = 0; i < 12; i++) { const mid = (a + b) / 2; if (ok(mid)) a = mid; else b = mid; }
    return a;
  }

  step(dt) {
    const { physics, cmd } = this;
    const gains = this.oneLeg?.only ? { ...this.gains, ...ONE_LEG.gains } : this.gains;      // one motor, all the weight
    this.dt = dt;
    this.auto?.step(dt);
    const att = this.attitude();
    if (!this.legged || this.cubeLegs) this.trim = this.trimNow();
    if (this.cubeLegs) {
      // The lever changes by half with the ride height: follow it. And walk the
      // axle to where the centre of mass is, so the module stands level
      // whatever the arms, the head and the height do to it.
      this.comHeight = Math.max(0.05, this.comOffset.z);
      let ahead = this.comOffset.x;
      if (this.arms) {
        // A load in the hands is in no model: it shows as a lean the model cannot explain.
        const settled = cmd.balance && Math.abs(this.applied.drive) < 0.02 && Math.abs(this.groundAvg ?? 0) < 0.06 && att.upright > 0.9;
        ahead += this.arms.senseLoad(dt, att, this.comOffset, settled);
        this.trim = Math.atan2(-ahead, this.comOffset.z);
      }
      if (cmd.balance) {
        const v = clamp(ahead / gains.axleTau, -gains.axleRate, gains.axleRate);
        this.axleX = clamp(this.axleX + v * dt, this.stanceAxleX - gains.axleReach, this.stanceAxleX + gains.axleReach);
      }
    }
    this.commandLift(dt);
    if (this.arms) {
      this.arms.setLegs(this.prevLeg ?? this.legsAt(this.drop));
      this.arms.step(dt, { moving: Math.abs(cmd.drive) > 0.03 || Math.abs(this.applied.drive) > 0.03 });
    }
    this.commandPan(dt);

    // The delay line carries each controller's own command shape; switching
    // controllers mid-flight must not replay the other one's.
    if (this.lastMode !== cmd.mode) { this.queue = []; this.lastMode = cmd.mode; }
    if (this.policy && cmd.mode === 'policy') return this.stepPolicy(dt, att);
    this.policyLeg = null; this.policyPrev = null;

    // Clamp what was asked for to what the wheels can still afford, then slew
    // towards it. `govern` is the live share of the envelope — see the tail of
    // this method, where saturation spends it.
    this.slew.drive = 9.81 * Math.tan(gains.maxLean * gains.accelShare);
    const driveCap = this.speedLimit * this.govern;
    const turnCap = this.turnLimit * this.govern;
    const want = { drive: clamp(cmd.drive, -driveCap, driveCap), turn: clamp(cmd.turn, -turnCap, turnCap) };
    // On one leg, or on the way: its own ride height, and only its own wheel to drive with.
    const ride = this.oneLeg?.step(dt, att.side, this.rideFor(this.drop)) ?? null;
    if (ride !== null) cmd.drop = this.dropForRide(ride);
    const only = this.oneLeg?.only ?? null;
    if (this.oneLeg?.active) { want.drive = this.oneLeg.drive(cmd); want.turn = 0; }
    if (this.arms?.holdDrive) want.drive = 0;               // a hand is still near the floor
    for (const k of ['drive', 'turn']) {
      const d = want[k] - this.applied[k], m = this.slew[k] * dt;
      this.applied[k] += clamp(d, -m, m);
    }

    // Legs: same command both sides, held by position-controlled servos. The
    // hip gets the posture trim on top of the IK, so the axle can sit under
    // the centre of mass rather than under the hip.
    (this.shaped ??= {}).drop ??= { x: this.drop, v: 0 };       // from where the legs are
    const dropWas = this.drop;
    if (this.cubeLegs) this.drop = this.shape('drop', cmd.drop, only ? Math.min(gains.dropSlew, 0.025) : gains.dropSlew, only ? 0.04 : gains.dropAccel, dt);
    else this.drop += clamp(cmd.drop - this.drop, -gains.dropSlew * dt, gains.dropSlew * dt);
    if (this.arms && this.drop !== dropWas && !this.#armsAllow(this.drop, dropWas)) {
      this.drop = dropWas; this.shaped.drop = { x: dropWas, v: 0 };      // an arm is in the way: wait for it
    }
    const legs = this.legsAt(this.drop), leg = legs.left;
    if (this.legged && !this.cubeLegs) leg.hip = clamp(leg.hip + this.hipTrim, this.hipLimit.lower, this.hipLimit.upper);
    // The leg servos have no feedback wire in v1, so the firmware knows the
    // hip and knee only by what it commanded. Use the commanded rates here,
    // not the simulated joints', so the odometry below is no better informed
    // than the robot's.
    const prev = this.prevLeg ?? legs;
    const legRate = (s) => (legs[s].hip - prev[s].hip) / dt + (legs[s].knee - prev[s].knee) / dt;
    this.prevLeg = legs;
    // The neck: level while the arms are over the head (its corners must stay
    // under the plate); otherwise the command, or minus the body's pitch when
    // asked to keep the face level.
    let neck = cmd.levelFace ? -att.pitch : cmd.neck;
    if (this.armsOverHead()) neck = 0;
    // The head is 0.45 kg on a 1 N·m servo: a step in its command is a kick
    // back into the body that the balance loop has to catch. Shaped, the same
    // move costs a fraction of the pitch (see stabilityLimits).
    if (cmd.balance && !this.gettingUp && !this.waking && this.physics.joints.has('neck_tilt')) neck = this.neckWithinMargin(neck);
    neck = this.shape('neck', neck, gains.neckRate, gains.neckAccel, dt);
    this.commandLegs(legs, neck);

    // Ground speed the way the robot would have to work it out. A step counter
    // reads its wheel against its own mount, and that mount is swinging: every
    // joint below the chassis turns about the same y axis, so the wheel's true
    // rotation is the gyro's pitch rate plus the hip, knee and wheel rates. Drop
    // any of those and the bias integrates into metres of phantom travel — the
    // wheel term alone accounted for 3 cm of a 58 cm walk. The hip and knee
    // terms are the commanded rates (no servo feedback); the wheel term is the
    // simulated joint, i.e. the step count on a motor that lost none.
    const chain = (side) => legRate(side) + physics.jointRate(`wheel_${side}`);
    const ground = ((only ? chain(only) : (chain('left') + chain('right')) / 2) + att.pitchRate) * this.wheelRadius;
    this.odom += ground * dt;

    // What the BODY travels at, which is not what the wheels travel at: the mass
    // rides a lever above the axle and lags them by h*pitchRate. To move forward
    // a wheeled pendulum has to drive its wheels BACKWARD first, to tip itself
    // into the lean, so a tight loop closed on wheel speed fights its own
    // control action where one closed on body speed does not.
    const bodyV = ground + this.comHeight * att.pitchRate;

    // Holding a spot is something to do once stopped, not a debt to run up while
    // driving: integrate the drive command into a setpoint and every metre the
    // robot could not deliver — speed limit, ramp, wall — is still owed when the
    // stick comes back to centre, and it sprints off to pay it. So there is no
    // station until it has actually come to rest, and then it is wherever it
    // came to rest.
    // Rest is judged on the ground speed averaged over ~1 s: a head or an
    // arm swinging rocks the wheels back and forth past 0.12 m/s several
    // times a second, and re-taking the station on each swing let the robot
    // walk off 2 m in 20 s of nodding (measured). The average sees through
    // the rocking; a real roll-away still moves it.
    this.groundAvg = (this.groundAvg ?? 0) + (ground - (this.groundAvg ?? 0)) * Math.min(1, dt / 1.0);
    if (Math.abs(this.applied.drive) > 0.02 || Math.abs(this.groundAvg) > 0.12) this.station = this.odom;
    if (this.yawRef === null) this.yawRef = att.yaw;

    // Sitting down. A body built to rest on its rear edge (the two cubes)
    // is still balanced — CoM over the axle — the moment it is told to stop,
    // and from there it falls whichever way the next disturbance says: in
    // the sandbox, forward about one time in three. So switching balance off
    // first leans it back past its trim, and only then lets the wheels go;
    // the firmware's standby does the same before it de-energises the
    // steppers. A power cut skips this, and the mass distribution is what is
    // left: from upright it always goes backward.
    // With the long lift, standby is better than sitting: keep balancing while
    // the arms sweep up over the head; past PARK_RELEASE let the wheels go,
    // and the robot settles back onto the plate as the arms put it on the
    // floor behind — it stands on its wheels and the plate. Waking reverses
    // it: the arms swing up off the floor first, and balancing starts once
    // they are back over the head (from the rear edge, if it got there).
    // On legs there is nothing to sit on: switched off, it falls.
    const parkable = !this.cubeLegs && this.physics.joints.has('lift') && this.model.joints.lift.limit.lower < POSES.back.s;
    const q = parkable ? this.physics.jointAngle('lift') : 0;
    if (cmd.balance) {
      this.sitting = 0; this.parking = 0;
      if (!this.wasBalancing && parkable && q < PARK_RELEASE) this.waking = true;
      if (this.waking && q > PARK_RELEASE + 0.05) this.waking = false;
    } else if (this.wasBalancing && Math.abs(att.upright) > 0.3) {
      if (parkable) this.parking = 1;
      else if (this.edges) this.sitting = 1.0;
    }
    this.wasBalancing = cmd.balance;
    // At the release the CoM is right over the axle (it is being balanced)
    // and the trim is still growing, so letting go there fell forward onto
    // the front edge (measured). Hand over to the sit instead: lean back past
    // the trim, then let go, and it settles back onto the plate.
    if (this.parking && q < PARK_RELEASE) { this.parking = 0; if (this.edges) this.sitting = 1.0; }
    // Getting up from a fall forward (asked for, and only then): the wheels
    // hold still, the arms lever the body up, and balancing resumes within 23°.
    if (cmd.getUp && cmd.balance && !this.gettingUp && att.pitch > 0.45 && this.physics.joints.has('lift_elbow')) { this.gettingUp = true; this.getUpTime = 0; this.getUpReach = 0.26; }
    if (this.gettingUp) {
      this.getUpTime += dt;
      // The arms carry it to ~23° (their foot coming in as it rises), and the
      // balance loop finishes from there. Handing over at 45°, the loop's
      // sprint under a body made heavier behind by the ballast swung it on
      // over its rear edge one time in two (measured); at 23°, 6 of 6 got up.
      if (att.pitch < (this.getUpHandover ?? 0.40) || this.getUpTime > 8) { this.gettingUp = false; cmd.getUp = false; this.integ = 0; }
    }
    if (this.sitting > 0) {
      this.sitting -= dt;
      if (att.pitch < this.trim - 0.12) this.sitting = 0;
    }
    const sitting = this.sitting > 0, parking = this.parking > 0;

    let wheelL = 0, wheelR = 0;
    if ((cmd.balance && !this.waking && !this.gettingUp) || sitting || parking) {
      // Cascade. Inner: pitch PD -> wheel velocity. Outer: body speed and
      // station error -> a pitch setpoint, with an integrator on station error
      // to find the trim — the centre of mass sits behind the axle (the power
      // bank), so the balance point is a few degrees nose-down, and position P
      // alone would sit a few centimetres off station forever holding it.
      //
      // Standing still is a position problem, not a velocity one: velocity
      // feedback alone leaves the robot free to wander anywhere at zero speed.
      // Wheeled bipeds put wheel displacement in the state to stop that —
      // DIABLO carries x and its integral in an 8-state LQR, and Upkie's
      // balancer holds station off wheel odometry as its second task.
      const vErr = this.applied.drive - bodyV;
      const posErr = clamp(this.station - this.odom, -gains.station, gains.station);
      // The integrator stays on speed error, where it zeroes the steady-state
      // cruise error; station error is a separate proportional term. Swapping
      // the integrator onto station instead holds a spot beautifully and then
      // cruises 17% fast, because nothing is left to trim the speed loop.
      // Lean is asked for around the trim; with edge stops, the pitch it
      // will actually produce (the setpoint plus the speed lag) is kept
      // inside the room to each edge.
      // Nor may it argue against the station once the robot is off it: with
      // the head nodding, the edge bound clipped every forward-leaning half
      // cycle and let every backward one through, so the integrator ratcheted
      // backward and walked the robot off 5 cm a nod (measured).
      const dI = gains.ki * vErr * dt;
      if (!(Math.abs(posErr) > 0.02 && dI * posErr < 0)) this.integ = clamp(this.integ + dI, -gains.maxLean, gains.maxLean);
      if (Math.abs(att.upright) < 0.3) { this.integ = 0; this.station = this.odom; }
      let want = this.trim + clamp(gains.kv * vErr + gains.kx * posErr + this.integ, -gains.maxLean, gains.maxLean);
      if (sitting) want = -this.edges.back;
      else if (this.edges) {
        const lag = ground / (this.wheelRadius * gains.kp), share = gains.edgeShare;
        const hi = this.trim + share * (this.edges.front - this.trim) - lag, lo = this.trim - share * (this.edges.back + this.trim) - lag;
        // No windup against the edges: while the bound holds the lean, the
        // integrator may unwind but not grow, or it is still asking for the
        // edge long after the robot has stopped.
        if ((want > hi && gains.ki * vErr > 0) || (want < lo && gains.ki * vErr < 0)) this.integ -= gains.ki * vErr * dt;
        want = clamp(want, lo, hi);
      }
      // The outer loop must stay slower than the inner one or the two fight.
      this.lean += (want - this.lean) * Math.min(1, dt / Math.max(gains.leanTau, dt));

      const err = att.pitch - this.lean;
      const u = gains.kp * err + gains.kd * att.pitchRate;
      if (only) {                                          // one wheel: it balances, and the heading follows from where it rolls
        const o = u * this.oneLeg.idle; this.yawRef = att.yaw; wheelL = only === 'left' ? u : o; wheelR = only === 'right' ? u : o;
      } else { const diff = this.yawToWheel(att); wheelL = u - diff; wheelR = u + diff; }

      // Posture. The lean the balance loop holds at rest is the angle the body
      // needs to put the CoM over the axle; move the axle instead, slowly
      // enough that the balance loop never sees it as a disturbance. Only at
      // rest: while accelerating the lean is doing its real job.
      if (Math.abs(this.applied.drive) < 0.02 && Math.abs(ground) < 0.15) {
        if (this.legged && !this.cubeLegs) this.hipTrim = clamp(this.hipTrim + gains.kPosture * this.lean * dt, -gains.postureMax, gains.postureMax);
      }
    } else {
      this.integ = 0;
      this.lean = 0;
      this.station = this.odom;
      this.yawRef = att.yaw;
      const v = this.applied.drive / this.wheelRadius;
      const diff = this.yawToWheel(att);
      wheelL = v - diff; wheelR = v + diff;
    }
    const wMax = this.wheelLimit?.velocity ?? Infinity;
    // What the loops asked for before the motor's ceiling truncated it. The
    // static envelope above sizes drive and turn separately; this catches what
    // it cannot — the two of them together, a slope, a shove, a heavier robot.
    // 0.8 m/s and 2.5 rad/s are each harmless alone and saturate the wheels 85%
    // of the time in combination, which is a fall.
    const demand = Math.max(Math.abs(wheelL), Math.abs(wheelR)) / wMax;
    // Smoothed, or a single transient at a step edge would collapse the envelope
    // and leave the robot crawling for the next two seconds.
    this.demand += (demand - this.demand) * Math.min(1, dt / Math.max(gains.governTau, dt));
    wheelL = clamp(wheelL, -wMax, wMax);
    wheelR = clamp(wheelR, -wMax, wMax);
    const sat = this.driveWheels(wheelL, wheelR, dt);

    // Give the envelope up quickly and take it back slowly: the cost of being
    // wrong in one direction is a fall and in the other it is a slow robot.
    this.govern = this.demand > gains.governAt
      ? Math.max(0.25, this.govern - (this.demand - gains.governAt) * gains.governDown * dt)
      : Math.min(1, this.govern + gains.governUp * dt);

    this.telemetry = {
      ...att, wheelL, wheelR, hip: leg.hip, knee: leg.knee, lean: this.lean,
      speed: ground, bodyV, integ: this.integ, station: this.station - this.odom,
      govern: this.govern, stall: this.stall,
      driveCap: this.speedLimit * this.govern, turnCap: this.turnLimit * this.govern,
      rideHeight: this.rideFor(this.drop),
    };
    return this.telemetry;
  }

  // May the legs go to `drop`, as far as the arms are concerned? Not when that brings
  // the body down onto a hand, or a leg into an arm, closer than they are.
  #armsAllow(drop, was) {
    const { arms } = this, at = (d) => { arms.setLegs(this.legsAt(d)); return Math.min(...['left', 'right'].map((s) => arms.clearance(s, arms.arms[s].q))); };
    const now = at(was), then = at(drop);
    return then >= 0.004 || then >= now;
  }

  // Stopped: this place is the station now. Stopped short of the old one it stands there on a lean the
  // integrator has wrong, up to 12 cm off (measured), and the next move was added to that and overshot.
  // The lean itself does not change: the integrator takes over what the station was asking for.
  settle() {
    const { gains } = this, e = clamp(this.station - this.odom, -gains.station, gains.station);
    this.integ = clamp(this.integ + gains.kx * e, -gains.maxLean, gains.maxLean);
    this.station = this.odom;
  }

  // Both legs at ride height `drop`: the same, but for levelling and while one of them is lifted.
  legsAt(drop) {
    const { oneLeg } = this;
    if (!oneLeg) { const l = this.solveLeg(drop); return { left: l, right: l }; }
    const leg = (s) => this.solveCubeLeg(oneLeg.drop(s, drop), this.axleX - (s === oneLeg.S ? 0 : oneLeg.back));
    return { left: leg('left'), right: leg('right') };
  }

  // One leg servo, with whatever spring the URDF hangs across that joint.
  servo(joint, target) {
    const { gains } = this;
    this.physics.setPosition(joint, target, gains.servo.stiffness, gains.servo.damping, this.springOf[joint], gains.springScale, gains.legServo);
  }

  // The leg servos, through the delay line. Position-controlled, no feedback.
  commandLegs({ left, right }, neck) {
    const { physics, gains } = this;
    if (this.oneLeg) {
      // The load each leg is holding is known: the command leads by what the servo gives under it.
      const lead = (side, l) => { const f = this.legLoad(this.oneLeg.share(side), l), K = gains.servo.stiffness; return { hip: l.hip + f.hip / K, knee: l.knee + f.servo / K }; };
      left = lead('left', left); right = lead('right', right);
    }
    this.delayed('legs', { left, right, neck }, (c) => {
      for (const side of ['left', 'right']) {
        if (this.legged) this.servo(`hip_${side}`, c[side].hip);
        if (this.legType === 'knee') this.servo(`knee_${side}`, c[side].knee);
      }
      physics.setPosition('neck_tilt', c.neck, 12, 1.2);
    });
  }

  // Are the arms over the head? Then it stays level and centred: its corners
  // must stay under the crossbar as it passes.
  armsOverHead() {
    if (!this.physics.joints.has('lift')) return false;
    const sh = this.physics.jointAngle('lift'), { pin, elbow } = armFK(sh, this.physics.jointAngle('lift_elbow'));
    return sh > -1.18 && sh < 1.17 && Math.max(pin[1], elbow[1]) > 0.12 && Math.min(pin[0], elbow[0]) < 0.10;
  }

  // The neck's pan: centred while the arms are over the head, never turned
  // into the crossbar (a turned head is longer fore and aft, and the bar
  // spans the whole width), and shaped. Its own delay line; the policy has no
  // pan slot, so it runs the same either way.
  commandPan(dt) {
    const { physics, gains, cmd } = this;
    if (!physics.joints.has('neck_pan')) return;
    let pan = cmd.pan ?? 0;
    if (this.armsOverHead()) pan = 0;
    if (physics.joints.has('lift')) pan = this.panClearOfArms(pan);
    pan = this.shape('pan', pan, gains.panRate, gains.panAccel, dt);
    this.delayed('pan', { pan }, (c) => physics.setPosition('neck_pan', c.pan, 6, 0.05));
  }

  // The pan angle nearest `p` whose head stays clear of the crossbar where
  // the arms are now: `p` if it is clear, else a bisection from where the
  // head is (or from centre) toward it.
  panClearOfArms(p) {
    const n = this.physics.jointAngle('neck_tilt'), arm = this.armCmd;
    const clear = (x) => this.headDepth(arm, n, x) === 0;
    if (clear(p)) return p;
    let a = this.physics.jointAngle('neck_pan');
    if (!clear(a)) a = 0;
    if (!clear(a)) return a;
    let b = p;
    for (let i = 0; i < 12; i++) { const mid = (a + b) / 2; if (clear(mid)) a = mid; else b = mid; }
    return a;
  }

  // The arms: shoulder and elbow servos, each slewed at its rated speed; the
  // plate's joint held at minus the forearm's absolute angle, which is what
  // the belts do. The rules below were each found by the robot falling over.
  commandLift(dt) {
    const { physics, cmd } = this;
    if (!physics.joints.has('lift')) return;
    const sh = physics.jointAngle('lift'), el = physics.jointAngle('lift_elbow');
    let target = { s: cmd.shoulder, e: cmd.elbow };
    // Switching off parks — or, with a shoulder that cannot reach behind,
    // folds the arms in front while the robot sits back onto its rear edge.
    if (!cmd.balance) target = this.cubeLegs ? this.armCmd : this.model.joints.lift.limit.lower < POSES.back.s ? POSES.park : POSES.fold;
    else if (this.waking) target = POSES.up;               // waking swings up first
    else if (this.gettingUp) target = this.getUpTarget();
    else {
      // Balancing, nothing goes further back than straight up (PARK_RELEASE):
      // behind, the CoM passes the module's front edge's reach.
      target = { s: Math.max(target.s, PARK_RELEASE), e: target.e };
      if (target.s + target.e < -0.6) target.e = -0.6 - target.s;
      // Below carrying height only when settled: moving, the robot leans to
      // accelerate and brake, a low plate meets the floor, props it, and the
      // next correction throws it over. Settled means standing still at its
      // trim, with hysteresis; a plate already on the floor props the body
      // off its trim, which lifts the forks and frees it.
      const t = this.telemetry, off = Math.abs((t.pitch ?? 0) - this.trim), v = Math.abs(t.speed ?? 0);
      const moving = Math.abs(this.applied.drive) > 0.02;
      if (this.liftFree && (moving || v > 0.10 || off > 0.08)) this.liftFree = false;
      else if (!this.liftFree && !moving && v < 0.04 && off < 0.04) this.liftFree = true;
      const { pin } = armFK(target.s, target.e);
      if (!this.liftFree && pin[0] > 0.05 && ARM.base + pin[1] - ARM.hang < CARRY_HOOKS - 0.002) target = POSES.carry;
    }
    const ls = this.model.joints.lift.limit, le = this.model.joints.lift_elbow.limit;
    target = { s: clamp(target.s, ls.lower, ls.upper), e: clamp(target.e, le.lower, le.upper) };
    // Slowly where it shifts the trim most: lowering the hooks in front, and
    // swinging back past straight up.
    const hooks = (a) => ARM.base + armFK(a.s, a.e).pin[1] - ARM.hang;
    const slow = (hooks(target) < hooks(this.armCmd) && hooks(target) < CARRY_HOOKS) || (this.armCmd.s < 0 && target.s < this.armCmd.s);
    const rate = (this.gettingUp ? this.getUpRate ?? 0.8 : slow ? 0.6 : ls.velocity ?? 1.5) * dt;
    // Deterministic keep-out: every step is checked against the robot's own
    // body before it is taken. The straight step first; if that would put the
    // crossbar, the hooks or an arm into the head, the module or a wheel, try
    // straightening the elbow (a straight arm clears the head by design),
    // then each joint alone; if nothing is clear, hold. A target inside the
    // body is therefore approached until contact would begin, and no further.
    const toward = (a, b) => a + clamp(b - a, -rate, rate);
    const cur = this.armCmd, curClear = this.armClear(cur);
    const tries = [
      { s: toward(cur.s, target.s), e: toward(cur.e, target.e) },
      { s: cur.s, e: toward(cur.e, 0) },
      { s: toward(cur.s, target.s), e: cur.e },
      { s: cur.s, e: toward(cur.e, target.e) },
    ];
    const moved = (a) => Math.abs(a.s - cur.s) + Math.abs(a.e - cur.e) > 1e-9;
    // Already touching (a reset, a shove): any step that does not make it worse.
    const next = tries.find((a) => moved(a) && (this.armClear(a) || (!curClear && this.armDepth(a) <= this.armDepth(cur))));
    this.armBlocked = !next && moved(tries[0]);
    if (next) { this.armCmd.s = next.s; this.armCmd.e = next.e; }
    // A hobby servo pushes close to its rated torque for a tenth of a radian
    // of error; 12 N·m/rad left the shoulder short of a park pose pressing on
    // the floor, levering the robot up over half a minute instead of seconds.
    physics.setPosition('lift', this.armCmd.s, 25, 1.6);
    physics.setPosition('lift_elbow', this.armCmd.e, 20, 1.3);
    // The plate's geometry is turned in its link (see the URDF): level is
    // minus the forearm's absolute angle minus that turn.
    const turn = this.model.links.lift_plate_link.visuals[0].origin.rpy[1];
    physics.setPosition('lift_plate', -(sh + el) - turn, 40, 2);
  }

  // The shapes the arms keep out of, in the module's frame, from the URDF.
  initKeepOut() {
    if (this.keepOut) return;
    const m = this.model;
    const hv = m.links.head_link.visuals[0], hs = hv.geometry.size, hc = hv.origin.xyz;
    const bs = m.links.base_link.collisions[0].geometry.size, w = m.joints.wheel_left.origin.xyz;
    const K = this.keepOut = {
      head: [hc[0] - hs[0] / 2, hc[0] + hs[0] / 2, hc[2] - hs[2] / 2, hc[2] + hs[2] / 2], headY: hs[1],
      headPts: makeBoxHead(hs, hc).corners,
      tilt: m.joints.neck_tilt.origin.xyz, pan: m.joints.neck_pan?.origin.xyz ?? [0, 0, 0],
      module: [-bs[0] / 2, bs[0] / 2, -bs[2] / 2, bs[2] / 2 + 0.012],     // + the servos above the top edge
      wheel: [w[0], w[2], this.wheelRadius],     // on legs it moves: armDepth reads it live
    };
    // The pan stage, swept: the turntable and the lying tilt servo turn
    // inside a 52 mm radius round the pan axis, up to the servo's top.
    const nv = m.links.neck_link?.visuals[0];
    if (nv) K.neck = [K.pan[0] - 0.052, K.pan[0] + 0.052, bs[2] / 2, K.pan[2] + nv.origin.xyz[2] + nv.geometry.size[2] / 2 + 0.001];
  }

  // The keep-out check. In the module's x-z plane, with the neck's current
  // angle: the crossbar (and its hooks) against the head's box, the module's
  // box, the wheels' discs (the bar runs the full width, past the wheels'
  // inner faces) and the floor; the arm bars, which run outside the head and
  // the module but inside the wheels' span, against the wheels and the floor. armDepth is how far in the
  // worst point is (0 when clear).
  armDepth({ s, e }) {
    const M = 0.006;
    this.initKeepOut();
    const K = this.keepOut;
    if (this.cubeLegs) [K.wheel[0], K.wheel[1]] = this.axleInModule();
    const inBox = (x, z, [x0, x1, z0, z1]) => Math.max(0, Math.min(x - (x0 - M), (x1 + M) - x, z - (z0 - M), (z1 + M) - z));
    const inHead = this.headSilhouette();
    const inWheel = (x, z) => Math.max(0, K.wheel[2] + M - Math.hypot(x - K.wheel[0], z - K.wheel[1]));
    // The floor, at the body's actual pitch, while it balances — parking and
    // getting up press the hooks into the floor on purpose. (Measured: asked
    // to fold down against the module, the hooks went into the floor and
    // threw the robot over backward.)
    const pitch = this.telemetry.pitch ?? 0, cp = Math.cos(pitch), sp = Math.sin(pitch);
    const floorOn = this.cmd.balance && !this.gettingUp && !this.waking;
    const inFloor = (x, z) => floorOn ? Math.max(0, 0.008 - (this.wheelRadius + (z - K.wheel[1]) * cp - (x - K.wheel[0]) * sp)) : 0;
    const { pin, elbow } = armFK(s, e);
    let worst = 0;
    // the crossbar's corners and the hooks' foot, level with the module
    for (const [ox, oz] of [[0, 0], [0.006, 0], [0, -0.012], [0.006, -0.012], [0.004, -ARM.hang], [0.016, -ARM.hang]]) {
      const x = pin[0] + ox, z = pin[1] + oz;
      worst = Math.max(worst, inHead(x, z), inBox(x, z, K.module), K.neck ? inBox(x, z, K.neck) : 0, inWheel(x, z), inFloor(x, z));
    }
    // the arm bars, sampled along both segments
    const sh = ARM.shoulder;
    for (let i = 1; i <= 6; i++) {
      const k = i / 6;
      const ux = sh[0] + (elbow[0] - sh[0]) * k, uz = sh[1] + (elbow[1] - sh[1]) * k;
      const fx = elbow[0] + (pin[0] - elbow[0]) * k, fz = elbow[1] + (pin[1] - elbow[1]) * k;
      worst = Math.max(worst, inWheel(ux, uz), inWheel(fx, fz), inFloor(ux, uz), inFloor(fx, fz));
    }
    return worst;
  }
  armClear(pose) { return this.armDepth(pose) === 0; }

  // The head as the crossbar sees it: the bar runs the full width, so what
  // matters is the head box's shadow on the module's x-z plane, at tilt n
  // and pan p (the joints' angles now by default) — a convex polygon. Returns
  // depth(x, z): how far (x, z) is inside it, grown by the keep-out margin.
  headSilhouette(n, p) {
    this.initKeepOut();
    const K = this.keepOut, M = 0.006, ph = this.physics;
    n ??= ph.joints.has('neck_tilt') ? ph.jointAngle('neck_tilt') : 0;
    p ??= ph.joints.has('neck_pan') ? ph.jointAngle('neck_pan') : 0;
    const cn = Math.cos(n), sn = Math.sin(n), cp = Math.cos(p), sp = Math.sin(p);
    const T = K.tilt, pts = [];
    for (const [hx, hy, hz] of K.headPts) {
      // tilt about y at the tilt joint, then pan about z (a body without a pan stage has p = 0 and pan at the origin)
      const tx = T[0] + hx * cn + hz * sn, ty = T[1] + hy, tz = T[2] - hx * sn + hz * cn;
      pts.push([K.pan[0] + tx * cp - ty * sp, K.pan[2] + tz]);
    }
    // convex hull (monotone chain), counter-clockwise
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const q of pts) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 0) lower.pop(); lower.push(q); }
    for (const q of [...pts].reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 0) upper.pop(); upper.push(q); }
    const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
    const edges = hull.map((a, i) => { const b = hull[(i + 1) % hull.length], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [a, (b[0] - a[0]) / L, (b[1] - a[1]) / L]; });
    return (x, z) => {
      let d = Infinity;
      for (const [a, ux, uz] of edges) d = Math.min(d, ux * (z - a[1]) - uz * (x - a[0]) + M);   // inward distance (left of a CCW edge)
      return Math.max(0, d);
    };
  }
  // How far the crossbar and its hooks are inside the head, arms at {s, e}, tilt n, pan p.
  headDepth({ s, e }, n, p) {
    const inHead = this.headSilhouette(n, p), { pin } = armFK(s, e);
    let worst = 0;
    for (const [ox, oz] of [[0, 0], [0.006, 0], [0, -0.012], [0.006, -0.012], [0.004, -ARM.hang], [0.016, -ARM.hang]]) worst = Math.max(worst, inHead(pin[0] + ox, pin[1] + oz));
    return worst;
  }

  // Getting up after a fall forward: the arms reach for the floor ahead of the
  // robot — a point fixed in the world ahead of the axle, the hooks 30 mm
  // into the floor, so they keep pressing as the body turns — and lever it
  // back up; the balance loop takes over within 23° of upright.
  getUpTarget() {
    const axle = this.tmpAxle ??= new THREE.Vector3(), q = this.tmpQ ??= new THREE.Quaternion();
    const base = this.tmpBase ??= new THREE.Vector3(), bq = this.tmpBQ ??= new THREE.Quaternion();
    this.physics.linkTransform('wheel_left_link', axle, q);
    this.physics.linkTransform('base_link', base, bq);
    // Forward along the floor: the body's x and z axes, flattened — x when
    // upright, z when lying on its face.
    const bx = new THREE.Vector3(1, 0, 0).applyQuaternion(bq), bz = new THREE.Vector3(0, 0, 1).applyQuaternion(bq);
    const fwd = bx.add(bz).setZ(0).normalize();
    // The foot comes in as the body rises — reaching for the same spot, the
    // arms ran out of reach at ~45° and handed over to a balance loop that,
    // with the ballast, swung the robot on over its rear edge.
    const pitch = clamp(this.telemetry.pitch ?? 1, 0, 1.3);
    const foot = axle.clone().addScaledVector(fwd, this.getUpReach * (0.45 + 0.55 * pitch / 1.3)); foot.z = -0.03;
    const f = foot.sub(base).applyQuaternion(bq.clone().invert());       // in the module's frame
    return armIK(f.x, f.z + ARM.hang);
  }

  // The wheels, through the delay line and the stepper's torque ceiling.
  // Returns whether either wheel was asked for more than the motor has.
  driveWheels(wheelL, wheelR, dt) {
    const { physics, gains } = this, only = this.oneLeg?.only;
    // On one leg that wheel pushes all of the robot: twice the load. The ceiling is the motor's own.
    const load = (s) => (only === s ? 2 : 1) * this.driveInertia, gain = (s) => (only === s ? ONE_LEG.gains.wheel : 1) * gains.wheelTorque;
    const effort = this.wheelLimit?.effort ?? Infinity;
    let sat = false;
    this.delayed('wheels', { wheelL, wheelR }, (c) => {
      sat = physics.driveWheel('wheel_left', c.wheelL, gain('left'), effort, gains.motorCorner, dt, load('left'))
        | physics.driveWheel('wheel_right', c.wheelR, gain('right'), effort, gains.motorCorner, dt, load('right'));
    });
    this.stall += ((sat ? 1 : 0) - this.stall) * Math.min(1, dt / 0.5);
    return sat;
  }

  // Command latency as a FIFO per channel: a command decided now is applied
  // `latency` later; until the line fills the newest is applied directly.
  delayed(channel, value, apply) {
    const n = Math.round(this.gains.latency / this.dt);
    const q = (this.queue[channel] ??= []);
    q.push(value);
    while (q.length > n + 1) q.shift();
    apply(q.length > n ? q[0] : q[q.length - 1]);
  }

  // ------------------------------------------------------------ policy I/O
  // The observation a learned policy sees, laid out as OBS_LAYOUT says. It is
  // built only from what the real robot can measure: the chassis IMU, a gyro
  // in the head (the legged body's phone; the two cubes have none, and no
  // policy of their own), the step counters, and its own last commands —
  // the leg servos have no feedback, so their "position" is the last target.
  observe(att = this.attitude()) {
    const { physics, cmd } = this;
    const o = new Float32Array(OBS_DIM);
    const q = this.baseQuat, inv = q.clone().invert();
    const w = new THREE.Vector3().copy(this.baseLink.angvel()).applyQuaternion(inv);
    const g = new THREE.Vector3(0, 0, -1).applyQuaternion(inv);
    const head = physics.bodies.get(physics.owner.get('head_link'));
    const hw = new THREE.Vector3().copy(head.angvel())
      .applyQuaternion(new THREE.Quaternion().copy(head.rotation()).invert());
    const def = this.solveLeg(this.stanceDrop);
    const leg = this.policyLeg ?? this.stanceLeg();
    const prev = this.policyPrev ?? leg;
    const rate = (k) => (leg[k] - prev[k]) / this.dt;
    const v = [
      w.x, w.y, w.z,                                   // base gyro
      g.x, g.y, g.z,                                   // projected gravity
      cmd.drive, 0, cmd.turn,                          // velocity command
      leg.hipL - def.hip, leg.hipR - def.hip, leg.neck, leg.kneeL - def.knee, leg.kneeR - def.knee,
      rate('hipL'), rate('hipR'), rate('neck'), rate('kneeL'), rate('kneeR'),
      physics.jointRate('wheel_left'), physics.jointRate('wheel_right'),
      ...this.lastAction,                              // 7
      0, 0, this.rideFor(cmd.drop),                    // base pose command: pitch, roll, height
      hw.x, hw.y, hw.z,                                // head gyro
    ];
    for (let i = 0; i < OBS_DIM; i++) o[i] = v[i];
    return o;
  }

  stanceLeg() {
    const def = this.solveLeg(this.stanceDrop);
    return { hipL: def.hip, hipR: def.hip, kneeL: def.knee, kneeR: def.knee, neck: 0 };
  }

  // Seven actions in [-1, 1]-ish: hip L, hip R, knee L, knee R as offsets from
  // the stance pose (×0.25 rad), wheel L, wheel R as speed (×20 rad/s), neck
  // (×0.5 rad). The same scales as the training env.
  applyAction(a, dt) {
    const def = this.solveLeg(this.stanceDrop), s = ACTION_SCALE;
    // Slots this body does not have are pinned at zero, as env_mjx.py masks
    // them: a policy trained on a body without a joint never saw it move.
    const hl = this.hipLimit ?? { lower: 0, upper: 0, velocity: 4 }, kl = this.kneeLimit ?? { lower: 0, upper: 0 };
    const hr = this.hipJoints[1] ? hl : { lower: 0, upper: 0 };
    const want = {
      hipL: clamp(def.hip + s.leg * a[0], hl.lower, hl.upper),
      hipR: clamp(def.hip + s.leg * a[1], hr.lower, hr.upper),
      kneeL: clamp(def.knee + s.leg * a[2], kl.lower, kl.upper),
      kneeR: clamp(def.knee + s.leg * a[3], kl.lower, kl.upper),
      neck: clamp(s.neck * a[6], -0.52, 0.52),
    };
    // A hobby servo slews to its target at its rated speed (the URDF's
    // velocity limit), and the policy was trained against that: hand it a
    // position motor that jumps and it twists itself over in a second.
    const prevLeg = this.policyLeg ?? this.stanceLeg(), leg = {};
    for (const k of Object.keys(want)) {
      const vmax = (k === 'neck' ? this.model.joints.neck_tilt.limit?.velocity : hl.velocity) ?? 4;
      leg[k] = prevLeg[k] + clamp(want[k] - prevLeg[k], -vmax * dt, vmax * dt);
    }
    const { physics, gains } = this;
    this.delayed('legs', leg, (c) => {
      // The policy's leg slots onto this body's joints, as env_mjx.py maps them.
      this.servo(this.hipJoints[0], c.hipL); if (this.hipJoints[1]) this.servo(this.hipJoints[1], c.hipR);
      if (this.legType === 'knee') { this.servo('knee_left', c.kneeL); this.servo('knee_right', c.kneeR); }
      physics.setPosition('neck_tilt', c.neck, 12, 1.2);
    });
    const wMax = this.wheelLimit?.velocity ?? Infinity;
    this.driveWheels(clamp(s.wheel * a[4], -wMax, wMax), clamp(s.wheel * a[5], -wMax, wMax), dt);
    this.policyPrev = this.policyLeg ?? leg;
    this.policyLeg = leg;
    this.lastAction.set(a);
    return leg;
  }

  stepPolicy(dt, att) {
    this.prevLeg = null;                              // the cascade's leg memory is stale now
    const obs = this.observe(att);
    const a = this.policy(obs);
    const leg = this.applyAction(a, dt);
    const { physics } = this;
    const ground = ((physics.jointRate('wheel_left') + physics.jointRate('wheel_right')) / 2 + att.pitchRate) * this.wheelRadius;
    this.odom += ground * dt;
    this.telemetry = {
      ...att, wheelL: ACTION_SCALE.wheel * a[4], wheelR: ACTION_SCALE.wheel * a[5],
      hip: (leg.hipL + leg.hipR) / 2, knee: (leg.kneeL + leg.kneeR) / 2, lean: 0,
      speed: ground, station: 0, govern: 1, stall: this.stall,
      driveCap: this.speedLimit, turnCap: this.turnLimit, rideHeight: this.rideFor(this.cmd.drop),
    };
    return this.telemetry;
  }

  // Differential wheel speed, in rad/s of wheel. Turning slews the heading
  // reference; letting go holds whatever heading it was left on, so an idle
  // robot stops slowly yawing away from where it was pointed.
  yawToWheel(att) {
    const { gains } = this;
    this.yawRef += this.applied.turn * this.dt;
    let err = this.yawRef - att.yaw;
    err = Math.atan2(Math.sin(err), Math.cos(err));       // shortest way round
    const want = this.applied.turn + clamp(gains.kYaw * err, -1.5, 1.5);
    const rate = want + gains.kYawRate * (want - att.yawRate);
    return rate * (this.track / 2) / this.wheelRadius;
  }

  // A setpoint followed under a speed and an acceleration limit (a
  // trapezoidal profile), so a step in a command arrives as a smooth move.
  shape(key, target, vMax, aMax, dt) {
    const st = (this.shaped ??= {})[key] ??= { x: target, v: 0 };
    const err = target - st.x;
    // the speed that can still stop at the target, capped at vMax
    const vWant = Math.sign(err) * Math.min(vMax, Math.sqrt(2 * aMax * Math.abs(err)));
    st.v += clamp(vWant - st.v, -aMax * dt, aMax * dt);
    st.x += st.v * dt;
    if (Math.abs(err) < 1e-4 && Math.abs(st.v) < 1e-3) { st.x = target; st.v = 0; }
    return st.x;
  }

  reset() {
    this.armCmd = { ...POSES.carry }; this.cmd.shoulder = POSES.carry.s; this.cmd.elbow = POSES.carry.e;
    this.liftFree = false; this.parking = 0; this.waking = false; this.gettingUp = false;
    this.integ = 0; this.lean = this.trim ?? 0; this.sitting = 0; this.wasBalancing = this.cmd.balance;
    this.odom = 0; this.station = 0; this.yawRef = null; this.groundAvg = 0; this.shaped = {};
    this.govern = 1; this.stall = 0; this.prevLeg = null;
    this.hipTrim = 0; this.queue = []; this.policyLeg = null; this.policyPrev = null; this.lastAction.fill(0);
    this.drop = this.cmd.drop = this.stanceDrop;
    if (this.cubeLegs) this.axleX = this.stanceAxleX;
    this.arms?.reset(); this.auto?.stop(); this.oneLeg?.reset();
    this.cmd.drive = 0; this.cmd.turn = 0;
    this.applied.drive = 0; this.applied.turn = 0;
  }
}

// The body pitch at which the box the wheels hang from touches the floor
// with its front and with its rear bottom edge, or null when it never can (a
// cabin far above the axle). An axle off the box's centre makes them differ.
function edgeAngles(model, wheelRadius) {
  const j = model.joints.wheel_left, col = model.links[j.parent]?.collisions?.[0];
  if (col?.geometry.type !== 'box') return null;
  const [X, , Z] = col.geometry.size, o = col.origin.xyz;
  const gap = wheelRadius + (o[2] - Z / 2) - j.origin.xyz[2];       // the box's bottom above the floor
  const dx = o[0] - j.origin.xyz[0];                                 // box centre ahead of the axle
  const front = Math.atan2(gap, X / 2 + dx), back = Math.atan2(gap, X / 2 - dx);
  return gap > 0 && Math.max(front, back) < 0.35 ? { front, back } : null;
}
