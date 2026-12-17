// The obstacle course. Every prop is a matched pair: one three.js mesh, one
// Rapier collider, built from the same numbers so what you see is what you hit.
import * as THREE from 'three';
import { GROUP_WORLD } from './physics.js';

const PALETTE = {
  ground: 0x2a2f38, ramp: 0x3d6a8f, step: 0x4a5566,
  crate: 0xc08a4a, heavy: 0x8f4a4a, pillar: 0x5a6472,
  seesaw: 0x7a6a4a, ball: 0xc9d14a, bar: 0xb0563a,
};

export class TestWorld {
  constructor(RAPIER, world, scene) {
    this.RAPIER = RAPIER; this.world = world; this.scene = scene;
    this.props = [];     // { mesh, body } for dynamic props that need syncing
    this.spawned = [];
    this.pillars = [];   // where they stand: v3's pick-up drives round them
    this.#build();
  }

  #prop({ size, radius, height, pos, quat = new THREE.Quaternion(), color, mass = 0, shape = 'box', friction = 0.8 }) {
    const { RAPIER } = this;
    let geo, desc;
    if (shape === 'box') {
      geo = new THREE.BoxGeometry(...size);
      desc = RAPIER.ColliderDesc.cuboid(size[0] / 2, size[1] / 2, size[2] / 2);
    } else if (shape === 'cylinder') {
      geo = new THREE.CylinderGeometry(radius, radius, height, 32);
      geo.rotateX(Math.PI / 2);                       // three's y-axis cylinder -> z-axis
      desc = RAPIER.ColliderDesc.cylinder(height / 2, radius);
      quat = quat.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2));
    } else {
      geo = new THREE.SphereGeometry(radius, 28, 18);
      desc = RAPIER.ColliderDesc.ball(radius);
    }
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0.05 }));
    mesh.castShadow = mass > 0; mesh.receiveShadow = true;
    mesh.position.copy(pos);
    // Undo the geometry-level rotation baked in above so the mesh matches the body.
    mesh.quaternion.copy(shape === 'cylinder'
      ? quat.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2))
      : quat);
    this.scene.add(mesh);

    const bodyDesc = mass > 0 ? this.RAPIER.RigidBodyDesc.dynamic() : this.RAPIER.RigidBodyDesc.fixed();
    bodyDesc.setTranslation(pos.x, pos.y, pos.z).setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w });
    const body = this.world.createRigidBody(bodyDesc);
    desc.setFriction(friction).setRestitution(0.05).setCollisionGroups(GROUP_WORLD);
    if (mass > 0) desc.setMass(mass); else desc.setDensity(0);
    this.world.createCollider(desc, body);

    const prop = { mesh, body, dynamic: mass > 0, shape };
    if (mass > 0) this.props.push(prop);
    return prop;
  }

  #build() {
    const V = (x, y, z) => new THREE.Vector3(x, y, z);
    const pitch = (a) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), a);
    const roll = (a) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), a);

    // ground — a thick slab so nothing tunnels through it
    this.#prop({ shape: 'box', size: [24, 24, 0.4], pos: V(0, 0, -0.2), color: PALETTE.ground, friction: 1.0 });

    // two ramps of different grade, ahead and to the left
    for (const [x, y, deg] of [[2.6, 1.5, 8], [2.6, -1.5, 16]]) {
      const a = deg * Math.PI / 180, L = 1.8;
      this.#prop({
        shape: 'box', size: [L, 0.9, 0.06],
        pos: V(x, y, Math.sin(a) * L / 2), quat: pitch(-a), color: PALETTE.ramp, friction: 1.0,
      });
    }

    // step field — 30 / 50 / 70 mm rises, the leg-articulation test
    [0.030, 0.050, 0.070].forEach((h, i) => {
      this.#prop({ shape: 'box', size: [0.45, 1.2, h], pos: V(-1.6 - i * 0.45, 1.4, h / 2), color: PALETTE.step, friction: 1.0 });
    });

    // see-saw: dynamic plank resting on a fixed fulcrum
    this.#prop({ shape: 'cylinder', radius: 0.05, height: 0.9, pos: V(-2.2, -1.4, 0.05), quat: roll(Math.PI / 2), color: PALETTE.pillar });
    this.#prop({ shape: 'box', size: [1.8, 0.8, 0.04], pos: V(-2.2, -1.4, 0.122), color: PALETTE.seesaw, mass: 3.0, friction: 1.0 });

    // slalom pillars
    for (let i = 0; i < 5; i++) {
      this.#prop({ shape: 'cylinder', radius: 0.05, height: 0.7, pos: V(0.9, -3.0 + i * 0.75, 0.35), color: PALETTE.pillar });
      this.pillars.push({ x: 0.9, y: -3.0 + i * 0.75, r: 0.05 });
    }

    // crates to shove around, plus one deliberately heavy block
    for (let i = 0; i < 6; i++) {
      this.#prop({ shape: 'box', size: [0.12, 0.12, 0.12], pos: V(1.4 + (i % 3) * 0.18, 2.4 + Math.floor(i / 3) * 0.18, 0.06 + (i % 2) * 0.13), color: PALETTE.crate, mass: 0.4 });
    }
    this.#prop({ shape: 'box', size: [0.22, 0.22, 0.22], pos: V(-1.0, -2.4, 0.11), color: PALETTE.heavy, mass: 4.0 });

    // free-rolling ball
    this.#prop({ shape: 'sphere', radius: 0.09, pos: V(0.4, 2.0, 0.09), color: PALETTE.ball, mass: 0.35, friction: 0.6 });

    // limbo bar — clears a crouched robot but not a standing one
    for (const y of [-0.45, 0.45]) this.#prop({ shape: 'box', size: [0.06, 0.06, 0.40], pos: V(-3.2, y, 0.20), color: PALETTE.pillar });
    this.#prop({ shape: 'box', size: [0.06, 1.0, 0.05], pos: V(-3.2, 0, 0.395), color: PALETTE.bar });
  }

  // Things for v3's hands, and two low round stands to take them from: called
  // for that body only. Sizes in metres, masses in kg; a can stands on its end.
  // Friction 0.6 (painted wood, card) against the pads' 1.0: Rapier averages, 0.8.
  addGraspables() {
    const at = (x, y, z) => new THREE.Vector3(x, y, z);
    this.stands = [{ x: 0.35, y: 0.78, h: 0.18, r: 0.07 }, { x: 0.35, y: -0.78, h: 0.10, r: 0.07 }];
    for (const s of this.stands) this.#prop({ shape: 'cylinder', radius: s.r, height: s.h, pos: at(s.x, s.y, s.h / 2), color: PALETTE.step });
    this.graspables = [
      ['40 mm block', [0.040, 0.040, 0.040], 0.045, [0.42, 0.27], 0xd2603a],
      ['30 mm block', [0.030, 0.030, 0.030], 0.020, [0.42, -0.27], 0x3ec9a0],
      ['slim can', [0.053, 0.053, 0.115], 0.080, [0.66, 0.42], 0x4fa3d8],
      ['50 mm block', [0.050, 0.050, 0.050], 0.100, [0.66, -0.42], 0xe0b341],
      ['40 mm block on the stand', [0.040, 0.040, 0.040], 0.045, [0.35, 0.78, 0.18], 0xd2603a],
      ['slim can on the stand', [0.053, 0.053, 0.115], 0.080, [0.35, -0.78, 0.10], 0x4fa3d8],
    ].map(([name, size, mass, [x, y, z = 0], color]) => {
      const can = size[2] > size[0] * 1.5;
      const p = this.#prop({ ...(can ? { shape: 'cylinder', radius: size[0] / 2, height: size[2] } : { size }), pos: at(x, y, z + size[2] / 2 + 0.0005), color, mass, friction: 0.6 });
      p.body.setCcdEnabled?.(false);
      return Object.assign(p, { name, size, mass, home: { p: { ...p.body.translation() }, q: { ...p.body.rotation() } } });
    });
  }
  // Put one of them back, or all of them.
  resetGraspables(only = null) {
    for (const p of this.graspables ?? []) if (!only || only === p) {
      p.body.setTranslation(p.home.p, true); p.body.setRotation(p.home.q, true);
      p.body.setLinvel({ x: 0, y: 0, z: 0 }, true); p.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  // Drop a crate just in front of the robot — a quick, repeatable perturbation.
  spawnCrate(at) {
    const p = this.#prop({
      shape: 'box', size: [0.12, 0.12, 0.12],
      pos: at, color: PALETTE.crate, mass: 0.5,
    });
    this.spawned.push(p);
    if (this.spawned.length > 30) {
      const old = this.spawned.shift();
      this.scene.remove(old.mesh); old.mesh.geometry.dispose(); old.mesh.material.dispose();
      this.world.removeRigidBody(old.body);
      this.props.splice(this.props.indexOf(old), 1);
    }
    return p;
  }

  sync() {
    for (const p of this.props) {
      p.mesh.position.copy(p.body.translation());
      const q = new THREE.Quaternion().copy(p.body.rotation());
      if (p.shape === 'cylinder') q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2));
      p.mesh.quaternion.copy(q);
    }
  }
}
