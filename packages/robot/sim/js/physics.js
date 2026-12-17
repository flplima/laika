// URDF -> Rapier. One rigid body per movable link; fixed joints are lumped into
// the nearest movable ancestor (standard URDF practice) so we don't pay for a
// pile of rigid constraints and the mass properties stay exact.
import * as THREE from 'three';
import { quatFromRPY, forwardKinematics } from './urdf.js';
import { tensorOf, rotateTensor, combine, principal } from './inertia.js';

// membership<<16 | filter. Robot parts see the world and each other — a
// forearm cannot pass through a wheel, nor the crossbar through the head.
// Bodies joined by a joint collide too, the head with the module, an arm
// with its forearm: the URDF convention of letting them pass is only needed
// when their colliders overlap at the joint, and #build checks for that.
export const GROUP_WORLD = (0x0001 << 16) | 0xffff;
export const GROUP_ROBOT = (0x0002 << 16) | 0x0003;

const CYL_FIX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2); // y-axis -> z-axis

export class RobotPhysics {
  constructor(RAPIER, world, model, spawn = { pos: new THREE.Vector3(), quat: new THREE.Quaternion() }) {
    this.RAPIER = RAPIER; this.world = world; this.model = model; this.spawn = spawn;
    this.bodies = new Map();      // owner link name -> RigidBody
    this.joints = new Map();      // joint name -> { joint, def }
    this.members = new Map();     // owner -> [{ link, pos, quat }]  (transforms in owner frame)
    this.owner = new Map();       // link name -> owner link name
    this.warnings = [];
    this.#partition();
    this.#build();
  }

  // Decide which links get their own body, and where every lumped link sits.
  #partition() {
    const { model } = this;
    const walk = (link, owner, pos, quat) => {
      this.owner.set(link, owner);
      (this.members.get(owner) ?? this.members.set(owner, []).get(owner)).push({ link, pos, quat });
      for (const j of model.childJoints[link] ?? []) {
        const jp = pos.clone().add(new THREE.Vector3(...j.origin.xyz).applyQuaternion(quat));
        const jq = quat.clone().multiply(quatFromRPY(j.origin.rpy));
        if (j.type === 'fixed') walk(j.child, owner, jp, jq);
        else walk(j.child, j.child, new THREE.Vector3(), new THREE.Quaternion());
      }
    };
    walk(model.root, model.root, new THREE.Vector3(), new THREE.Quaternion());
  }

  #massProps(owner) {
    const parts = [];
    for (const m of this.members.get(owner) ?? []) {
      const inr = this.model.links[m.link].inertial;
      if (!inr || inr.mass <= 0) continue;
      const q = m.quat.clone().multiply(quatFromRPY(inr.origin.rpy));
      parts.push({
        mass: inr.mass,
        com: m.pos.clone().add(new THREE.Vector3(...inr.origin.xyz).applyQuaternion(m.quat)),
        tensor: rotateTensor(tensorOf(inr), q),
      });
    }
    if (!parts.length) return null;
    const c = combine(parts);
    return { mass: c.mass, com: c.com, ...principal(c.tensor) };
  }

  #colliderDescs(owner) {
    const { RAPIER } = this;
    const out = [];
    for (const m of this.members.get(owner) ?? []) {
      const link = this.model.links[m.link];
      // Prefer <collision>; fall back to <visual> so a link is never invisible to physics.
      for (const c of (link.collisions.length ? link.collisions : link.visuals)) {
        const g = c.geometry;
        let desc = null, extra = new THREE.Quaternion();
        if (g.type === 'box') desc = RAPIER.ColliderDesc.cuboid(g.size[0] / 2, g.size[1] / 2, g.size[2] / 2);
        else if (g.type === 'cylinder') { desc = RAPIER.ColliderDesc.cylinder(g.length / 2, g.radius); extra = CYL_FIX; }
        else if (g.type === 'sphere') desc = RAPIER.ColliderDesc.ball(g.radius);
        else { this.warnings.push(`No collider for ${g.type} geometry on ${m.link}`); continue; }

        const pos = m.pos.clone().add(new THREE.Vector3(...c.origin.xyz).applyQuaternion(m.quat));
        const quat = m.quat.clone().multiply(quatFromRPY(c.origin.rpy)).multiply(extra);
        const surf = this.model.surfaces[m.link];
        desc.setTranslation(pos.x, pos.y, pos.z)
          .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
          .setDensity(0)                          // mass comes from the URDF tensors, not geometry
          .setFriction(surf?.mu ?? 0.7)
          .setRestitution(0.02)
          .setCollisionGroups(GROUP_ROBOT);
        out.push(desc);
      }
    }
    return out;
  }

  #build() {
    const { RAPIER, world, model, spawn } = this;

    // A seven-joint chain of stiff motors standing on two contact patches does
    // not converge in the default handful of solver iterations, and what leaks
    // is friction and joint stiffness: the wheels slide across the floor
    // without turning, and a loaded knee sags below its servo target. Measured
    // at 120 Hz, standing at the 0.30 m stance over 30 s: 16 iterations drift
    // 48 cm with the knee 6° below target; 32 drift 22 cm at 2.4°; 64 drift
    // 13 cm at 0.5°, at 0.15 / 0.26 / 0.46 ms per step. 32 is the knee of
    // that curve. It reads exactly like a controller that cannot hold station
    // or a servo that cannot hold its load, which is why it is set here, next
    // to the joints that need it, rather than left to whoever built the world.
    world.integrationParameters.numSolverIterations = Math.max(
      world.integrationParameters.numSolverIterations, 32,
    );
    // This build ships 0 additional friction iterations, and friction is part
    // of what is leaking: 8 of them for about 40 us a step.
    world.integrationParameters.numAdditionalFrictionIterations = Math.max(
      world.integrationParameters.numAdditionalFrictionIterations, 8,
    );
    // Contacts as stiff as the joints. At the defaults (30 Hz, one internal
    // iteration) an arm servo stalled against the head held the 38 g crossbar
    // 5-6 mm inside it — the joint motors win over a soft contact, and the
    // parts visibly pass into each other. At 480 Hz with two internal
    // iterations the deepest contact under that stall is 1.1 mm, Rapier's own
    // 1 mm slop, for ~0.1 ms more a step (measured).
    world.integrationParameters.contact_natural_frequency = Math.max(
      world.integrationParameters.contact_natural_frequency ?? 30, 480,
    );
    world.integrationParameters.numInternalPgsIterations = Math.max(
      world.integrationParameters.numInternalPgsIterations, 2,
    );
    // Knees under load need more of them: at 2 a knee carrying half of the two
    // cubes on legs sags 2 degrees under a servo that its spring has all but
    // unloaded, at 8 it is 0.4 (measured), for ~0.8 ms more a step.
    if (model.joints.knee_left && (model.joints.lift || model.joints.shoulder_yaw_left)) world.integrationParameters.numInternalPgsIterations = 8;

    // Rest pose from forward kinematics, then offset to the spawn transform.
    const pose = new Map();
    forwardKinematics(model, {}, (link, pos, quat) => pose.set(link, { pos: pos.clone(), quat: quat.clone() }));
    this.restPose = pose;

    for (const owner of this.members.keys()) {
      const p = pose.get(owner);
      const wp = p.pos.clone().applyQuaternion(spawn.quat).add(spawn.pos);
      const wq = spawn.quat.clone().multiply(p.quat);
      let desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(wp.x, wp.y, wp.z)
        .setRotation({ x: wq.x, y: wq.y, z: wq.z, w: wq.w })
        .setLinearDamping(0.02).setAngularDamping(0.02)
        // A balancing robot is never at rest, it is only ever being held still,
        // and Rapier cannot tell the difference: hold it steady enough and the
        // whole robot falls asleep, after which the joint motors command a body
        // that is no longer being simulated and it sits there ignoring the
        // controls. Tuning the balance loop makes this MORE likely, not less.
        .setCanSleep(false)
        .setCcdEnabled(true);
      const mp = this.#massProps(owner);
      if (mp) {
        desc = desc.setAdditionalMassProperties(
          mp.mass,
          { x: mp.com.x, y: mp.com.y, z: mp.com.z },
          { x: mp.moments.x, y: mp.moments.y, z: mp.moments.z },
          { x: mp.frame.x, y: mp.frame.y, z: mp.frame.z, w: mp.frame.w },
        );
      }
      const body = world.createRigidBody(desc);
      for (const cd of this.#colliderDescs(owner)) world.createCollider(cd, body);
      // Rapier caches mass properties at creation and does not fold in
      // setAdditionalMassProperties until asked. Without this the body
      // simulates as massless. Colliders are density 0, so the recompute
      // yields exactly the URDF tensors.
      body.recomputeMassPropertiesFromColliders();
      this.bodies.set(owner, body);
    }

    for (const j of Object.values(model.joints)) {
      if (j.type === 'fixed') continue;
      const parentOwner = this.owner.get(j.parent);
      const b1 = this.bodies.get(parentOwner), b2 = this.bodies.get(j.child);
      if (!b1 || !b2) { this.warnings.push(`Joint ${j.name}: missing body`); continue; }

      // Anchor + axis expressed in each body's own frame.
      const pm = (this.members.get(parentOwner) ?? []).find((m) => m.link === j.parent);
      const a1 = pm.pos.clone().add(new THREE.Vector3(...j.origin.xyz).applyQuaternion(pm.quat));
      const qj = pm.quat.clone().multiply(quatFromRPY(j.origin.rpy));
      const axis1 = new THREE.Vector3(...j.axis).normalize().applyQuaternion(qj);
      const axis2 = new THREE.Vector3(...j.axis).normalize();
      if (axis1.distanceTo(axis2) > 1e-6) this.warnings.push(`Joint ${j.name}: axis differs between frames; using the parent's.`);

      const params = RAPIER.JointData.revolute(
        { x: a1.x, y: a1.y, z: a1.z }, { x: 0, y: 0, z: 0 },
        { x: axis1.x, y: axis1.y, z: axis1.z },
      );
      const joint = world.createImpulseJoint(params, b1, b2, true);
      // Solid to each other like everything else, unless their colliders
      // already overlap at rest — then the contact would fight the joint
      // forever, so it is left off and said so: shape the colliders apart.
      const overlap = this.#overlapping(b1, b2);
      joint.setContactsEnabled(!overlap);
      if (overlap) this.warnings.push(`Joint ${j.name}: ${overlap} — the two bodies pass through each other`);
      // Limits are properties of the joint, not of JointData — assigning
      // `params.limits` looks like it works and is silently dropped.
      if (j.type === 'revolute' && j.limit) joint.setLimits(j.limit.lower, j.limit.upper);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      this.joints.set(j.name, { joint, def: j });
    }
  }

  // The first pair of colliders, one on each body, that intersect where the
  // bodies stand now; null when none does.
  #overlapping(b1, b2) {
    for (let i = 0; i < b1.numColliders(); i++) {
      const c1 = b1.collider(i);
      for (let k = 0; k < b2.numColliders(); k++) {
        const c2 = b2.collider(k);
        if (c1.shape.intersectsShape(c1.translation(), c1.rotation(), c2.shape, c2.translation(), c2.rotation())) {
          return `colliders ${i} and ${k} overlap at rest`;
        }
      }
    }
    return null;
  }

  // --- actuation -----------------------------------------------------------
  // A position servo, optionally in parallel with a passive spring
  // tau = k (ref - angle). The two linear springs add into one: stiffness
  // K + k about the target that balances them, (K t + k ref) / (K + k). Done
  // this way rather than as a torque on the bodies because Rapier's reported
  // angular velocities pick up a steady bias from a user torque held against
  // a motor — 0.15 rad/s of pitch rate on a body that was not moving, which
  // the balance loop then chased across the floor at 4 cm/s.
  setPosition(name, target, stiffness, damping, spring = null, scale = 1, servo = null) {
    const e = this.joints.get(name); if (!e) return;
    const l = e.def.limit;
    let t = l ? Math.min(l.upper, Math.max(l.lower, target)) : target;
    let K = stiffness;
    // A servo has a stall torque, and Rapier's motor has none: K × error,
    // unbounded. Pressed against the head, the arm servo's 25 N·m/rad pushed
    // the crossbar 15 mm into it — no contact holds against an infinite
    // motor. Cap it at the URDF's effort the way the stepper's ceiling is
    // capped: the target may sit no further than effort / K from where the
    // joint is.
    let tau = l?.effort;
    if (tau > 0) {
      const a = this.jointAngle(name);
      // `servo`: what a bought one adds to that. Its torque falls with speed, from
      // `stall` at rest to nothing at `free` rad/s, in the direction it is pushing; and
      // `play` rad of lash: that close to the target it pushes neither way.
      if (servo) {
        const e = t - a, w = this.jointRate(name) * Math.sign(e);
        tau = Math.max(0, Math.min(tau, servo.stall * (1 - Math.max(0, w) / servo.free)));
        t = a + Math.sign(e) * Math.max(0, Math.abs(e) - servo.play / 2);
      }
      const reach = tau / K;
      t = Math.min(a + reach, Math.max(a - reach, t));
      e.torque = K * (t - a);                        // the servo's own share, for the readouts
    }
    // The spring is added after the cap: it is not the servo's torque.
    if (spring && scale > 0) {
      const k = spring.k * scale;
      t = (K * t + k * spring.ref) / (K + k);
      K += k;
    }
    e.joint.configureMotorPosition(t, K, damping);
  }
  // One servo turning two joints through a pair of equal gears, a gripper's
  // jaws: both are given the same angle (their axes are mirrored), each gets half
  // of the torque (the URDF's effort is already the half), scaled by `share`,
  // and the gears' mesh pulls the two angles together. Without that last part a
  // held object could swing sideways between two constant forces.
  setGeared(a, b, target, K, damping, share, mesh) {
    const A = this.joints.get(a), B = this.joints.get(b); if (!A || !B) return;
    const qa = this.jointAngle(a), qb = this.jointAngle(b), cap = A.def.limit.effort * share;
    const tau = Math.max(-cap, Math.min(cap, K * (target - (qa + qb) / 2)));
    A.torque = B.torque = tau;
    A.joint.configureMotorPosition(qa + (tau + mesh * (qb - qa) / 2) / K, K, damping);
    B.joint.configureMotorPosition(qb + (tau + mesh * (qa - qb) / 2) / K, K, damping);
  }
  // The torque a position servo was last asked for, N·m, without its spring's. Under a
  // heavy load it reads high, because 32 solver iterations leave a joint a little short
  // of its target: the knee v3 stands on reads 1.65 where the load is 1.12. At 256
  // iterations it reads 1.12 (docs/07-no-legs.md, "The knee: 1.65 or 1.12").
  servoTorque(name) { return this.joints.get(name)?.torque ?? 0; }
  setVelocity(name, target, factor) {
    const e = this.joints.get(name); if (!e) return;
    e.joint.configureMotorVelocity(target, factor);
  }
  // A stepper drive: a velocity source with a torque ceiling that falls off
  // with speed. Rapier's velocity motor has a gain but no ceiling, so the
  // ceiling is enforced by clamping the velocity error the motor is allowed to
  // see. Done this way rather than applying torque impulses by hand because an
  // explicit torque loop stiff enough to behave like a stepper does not
  // integrate at 120 Hz: the wheel alone is 4e-4 kg·m², and off the ground it
  // would chatter.
  //
  // The motor is implicit, so its torque is gain × (target − ω_END), not
  // gain × the error it was handed: driving a load of inertia I over one step it
  // delivers gain·err / (1 + gain·dt/I). With gain 8 on a wheel pushing half the
  // robot that is about a quarter of the naive figure, which is why the clamp
  // below is scaled by the same factor — leave it out and a 0.9 N·m ceiling
  // behaves like 0.2 and the robot falls on the spot. `inertia` is the load
  // seen through the wheel: its own iyy plus half the robot at the rolling
  // radius; off the ground the real load is smaller and the motor over-delivers
  // nothing, it just reaches its target sooner.
  //
  // `effort` is the usable low-speed torque at the wheel; above `corner` rad/s
  // it decays as corner/|rate|, the shape of a stepper's pull-out curve.
  // Returns true when the request exceeded the ceiling. On hardware that is
  // the moment the motor loses sync and the open-loop odometry goes wrong —
  // and it is worse than here, where the motor merely pushes at the cap.
  driveWheel(name, target, gain, effort, corner, dt, inertia) {
    const e = this.joints.get(name); if (!e) return false;
    const rate = this.jointRate(name);
    const cap = effort * Math.min(1, corner / Math.max(Math.abs(rate), 1e-9));
    const allowed = (cap / gain) * (1 + gain * dt / inertia);
    const want = target - rate;
    const err = Math.max(-allowed, Math.min(allowed, want));
    e.joint.configureMotorVelocity(rate + err, gain);
    return Math.abs(want) > allowed;
  }
  jointAngle(name) {
    const e = this.joints.get(name); if (!e) return 0;
    // Rapier has no angle read-back on the JS joint handle: recover it from the
    // relative orientation of the two bodies about the joint axis.
    const b1 = this.bodies.get(this.owner.get(e.def.parent)), b2 = this.bodies.get(e.def.child);
    const q1 = new THREE.Quaternion().copy(b1.rotation()), q2 = new THREE.Quaternion().copy(b2.rotation());
    const rel = q1.clone().invert().multiply(q2);
    const axis = new THREE.Vector3(...e.def.axis).normalize();
    const v = new THREE.Vector3(rel.x, rel.y, rel.z);
    return 2 * Math.atan2(v.dot(axis), rel.w);
  }

  // Relative rate about the joint axis — what an encoder on that joint reads.
  // Rapier exposes no joint velocity either, so it comes from the difference of
  // the two bodies' angular velocities projected on the axis.
  jointRate(name) {
    const e = this.joints.get(name); if (!e) return 0;
    const b1 = this.bodies.get(this.owner.get(e.def.parent)), b2 = this.bodies.get(e.def.child);
    if (!b1 || !b2) return 0;
    const w = new THREE.Vector3().copy(b2.angvel()).sub(new THREE.Vector3().copy(b1.angvel()));
    const axis = new THREE.Vector3(...e.def.axis).normalize()
      .applyQuaternion(new THREE.Quaternion().copy(b2.rotation()));
    return w.dot(axis);
  }

  // --- read-back -----------------------------------------------------------
  // World transform of any link, including lumped ones.
  linkTransform(link, outPos, outQuat) {
    const owner = this.owner.get(link);
    const body = this.bodies.get(owner);
    const m = this.members.get(owner).find((x) => x.link === link);
    const bq = new THREE.Quaternion().copy(body.rotation());
    const bp = new THREE.Vector3().copy(body.translation());
    outQuat.copy(bq).multiply(m.quat);
    outPos.copy(m.pos).applyQuaternion(bq).add(bp);
  }

  totalMass() { return [...this.bodies.values()].reduce((s, b) => s + b.mass(), 0); }

  centerOfMass() {
    const c = new THREE.Vector3(); let m = 0;
    for (const b of this.bodies.values()) {
      const bm = b.mass(); if (!bm) continue;
      c.addScaledVector(new THREE.Vector3().copy(b.worldCom ? b.worldCom() : b.translation()), bm); m += bm;
    }
    return m ? c.divideScalar(m) : c;
  }

  reset(spawn = this.spawn) {
    for (const [owner, body] of this.bodies) {
      const p = this.restPose.get(owner);
      const wp = p.pos.clone().applyQuaternion(spawn.quat).add(spawn.pos);
      const wq = spawn.quat.clone().multiply(p.quat);
      body.setTranslation({ x: wp.x, y: wp.y, z: wp.z }, true);
      body.setRotation({ x: wq.x, y: wq.y, z: wq.z, w: wq.w }, true);
      body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }
}
