// Geometry audits for the drawn robot, run from the browser console:
//
//   await __sim.audit.parts()            // parts passing into other parts
//   await __sim.audit.cables()           // cables and plugs passing through parts
//   await __sim.audit.cables({ poses })  // the same with the arms and neck posed
//   await __sim.audit.parts({ poses: __sim.audit.NECK_POSES })   // arm poses × pan × tilt extremes
//   await __sim.audit.parts({ poses: __sim.audit.LEG_POSES })    // on legs: ride heights × arms × neck
// On v3 both take V3_POSES by default: its two arms apart and together, and one leg.
//
// Exact triangle intersection (three-mesh-bvh, loaded on first use). A pose is
// { s, e, neck, pan } — shoulder, elbow, tilt, pan — or a POSES name; the default set
// covers the arms' range. On legs a pose may add `ride`, the height in metres.
// Both return a list of findings; empty is clean.
//
// What does not count: parts that only touch (each tested part is shrunk 1%
// about its own centre), a cable's last 8 mm at either end (where it plugs
// in), a plug against the part its own port is on or the pins it is pushed
// onto. And the overlaps that
// are holes in the real part, which the drawing does not cut: listed in
// THROUGH, by build-part pair.
import * as THREE from 'three';
import { POSES } from './control.js';
import { ARM_POSES } from './arms-control.js';

const BVH_URL = 'https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.8.3/+esm';
let bvh = null;
const lib = async () => (bvh ??= await import(BVH_URL));

// Parts that pass through holes in other parts: the axle through its sleeve
// and wheel, the tube through the walls and the hubs, pins through the arm
// bars, bolts and standoffs into the floor, the rocker through its wall, a
// pulley on its motor's shaft; on legs the hubs, knee pins and axles through
// their plates, the servos' splines, the rod ends and spring hooks on their pins.
export const THROUGH = new Set([
  'arm-drive × module-box', 'axles × module-box', 'module-box × power-switch', 'axles × wheel_left_link', 'axles × wheel_right_link',
  'axles × outrigger_left_link', 'axles × outrigger_right_link',
  'lift_forearm_link × lift_plate_link', 'lift_arm_link × lift_forearm_link', 'arm-drive × lift_arm_link',
  'motor-mounts × motor_left_link', 'motor-mounts × motor_right_link', 'ballast_left_link × module-box', 'ballast_right_link × module-box',
  'module-box × shelf', 'imu_link × module-box',
  'leg-servos × legs-thigh', 'leg-linkage × leg-pins', 'axles × leg-drive', 'leg-drive × motor_left_link', 'leg-drive × motor_right_link',
  'legs-shin × motor_left_link', 'legs-shin × motor_right_link',
  // v3: the hub in its bearings, the splines and idler stubs in the next limb's cheeks, the pivots, the gears' mesh
  ...['left', 'right'].flatMap((s) => [`shoulder-mounts × shoulder_${s}`, `shoulder_${s} × upper_arm_${s}`, `forearm_${s} × upper_arm_${s}`, `forearm_${s} × hand_${s}`,
    `hand_${s} × jaw_a_link_${s}`, `hand_${s} × jaw_b_link_${s}`, `jaw_a_link_${s} × jaw_b_link_${s}`]),
]);

export const DEFAULT_POSES = [null, 'fold', 'carry', 'pick', 'reach', 'up', 'back',
  { s: -1.4, e: 0.5 }, { s: -0.7, e: 1.8 }, { s: 0.5, e: -0.6 }, { s: 1.0, e: 2.3 }, { s: 1.69, e: 1.0 }, { s: 1.2, e: 0.2, neck: 0.52 }, { s: 0.0, e: 0.0, neck: -0.44 }];

// Every arm pose above × the pan at both ends and centred × the tilt at both
// ends: what a turned head has to clear.
export const NECK_POSES = ['fold', 'carry', 'pick', 'reach', 'up', 'back', { s: -1.4, e: 0.5 }, { s: 0.5, e: -0.6 }, { s: 1.69, e: 1.0 }]
  .flatMap((a) => [-1.57, 0, 1.57].flatMap((pan) => [-0.44, 0.52].map((neck) => ({
    ...(typeof a === 'string' ? { ...POSES[a], name: a } : a), pan, neck }))));

// On legs: the ride height at both ends and the stance × the arms where they come
// nearest the legs, the module and the head × the neck's corners.
export const LEG_POSES = [0.225, 0.285, 0.340].flatMap((ride) => ['fold', 'carry', 'pick', 'up', { s: 1.69, e: 1.0 }]
  .flatMap((a) => [[0, 0], [-1.57, 0.52], [1.57, -0.44]].map(([pan, neck]) => ({ ...(typeof a === 'string' ? { ...POSES[a], name: a } : a), pan, neck, ride }))));

// v3: each arm where it comes nearest the robot, the two of them apart and together, the jaws
// at both ends, at three ride heights, the head at its corners. `left` and `right` are a pose
// (joint angles), a place for the hand [x, outward, z, phi], and `open` the jaw's command.
const V3_ARMS = [
  { name: 'rest' }, { name: 'out and up', left: { yaw: 1.5, pitch: 0.3, elbow: 0 }, right: { yaw: 1.5, pitch: 1.57, elbow: 0 } },
  { name: 'ahead and folded', left: { pitch: 1.57, elbow: 0 }, right: { pitch: -0.3, elbow: 2.45, wrist: 1.5 } },
  { name: 'low', left: [0.20, 0.118, -0.16, 2.85], right: [0.20, 0.118, -0.16, 2.85], open: true },
  { name: 'middle, left', left: [0.29, 0, -0.06, 2.2], right: { yaw: 0.8, pitch: 1.0, elbow: 1.0, wrist: -1.5 }, open: false },
  { name: 'inward', left: { yaw: -0.8, pitch: 1.2, elbow: 0.8 }, right: { yaw: 0, pitch: 0.5, elbow: 2.45, wrist: -1.5 } },
];
export const ARM2_POSES = [0.225, 0.285, 0.340].flatMap((ride) => V3_ARMS.map((a, i) => ({ ...a, ride, pan: [0, -1.57, 1.57][i % 3], neck: [0, 0.52, -0.44][i % 3] })));

// Standing on one leg, with the arms where they come nearest the legs and the floor, and
// crouched on it on the way back (`until`: the state of one-leg.js to stop in).
export const ONE_LEG_POSES = ['left', 'right'].flatMap((leg) => [
  { name: `on the ${leg} leg`, leg }, { ...V3_ARMS[1], name: `on the ${leg} leg, arms out`, leg }, { name: `back from the ${leg} leg`, leg, until: 'ready' }]);
export const V3_POSES = [...ARM2_POSES, ...ONE_LEG_POSES];

export function makeAudit(sim) {
  const { physics, controller: c, view } = sim;

  function pose(p) {
    sim.setPaused(true);
    physics.reset(); c.reset(); c.cmd.balance = true; c.cmd.pan = 0; sim.settle(2);
    if (c.arms && p) {
      c.cmd.drop = c.dropForRide(p.ride ?? 0.285); c.cmd.neck = p.neck ?? 0; c.cmd.pan = p.pan ?? 0;
      for (const s of ['left', 'right']) {
        const q = p[s] ?? ARM_POSES.rest;
        if (Array.isArray(q)) c.arms.reach(s, [q[0], (s === 'left' ? 1 : -1) * q[1], q[2]], q[3]); else c.arms.set(s, { yaw: 0, wrist: 0, ...q });
        if (p.open !== undefined) c.arms.grip(s, p.open);
      }
      sim.settle(7);
      if (p.leg) {
        c.oneLeg.stand(p.leg);
        for (let i = 0; i < 30 && c.oneLeg.state !== 'hold'; i++) sim.settle(1);
        if (p.until) { c.oneLeg.stand(null); for (let i = 0; i < 300 && c.oneLeg.state !== p.until; i++) sim.settle(0.1); }
        if (c.oneLeg.state !== (p.until ?? 'hold')) throw new Error(`${p.name}: it did not get there`);
      }
    } else if (p) {
      const q = typeof p === 'string' ? { ...POSES[p] } : p;
      c.cmd.shoulder = q.s; c.cmd.elbow = q.e; c.cmd.neck = q.neck ?? 0; c.cmd.pan = q.pan ?? 0; if (q.ride) c.cmd.drop = c.dropForRide(q.ride); c.liftFree = true; sim.settle(4);
    }
    view.sync(physics);
  }

  function solids() {
    const list = [...view.linkMeshes.values()].flat()
      .filter((m) => m.visible && !m.userData.primitive && m.geometry.attributes.position && !m.material.isMeshBasicMaterial);
    for (const m of list) {
      m.updateWorldMatrix(true, false);
      m.geometry.boundsTree ??= new bvh.MeshBVH(m.geometry);
      m.userData.wbox = new THREE.Box3().setFromBufferAttribute(m.geometry.attributes.position).applyMatrix4(m.matrixWorld);
    }
    return list;
  }

  const label = (p) => (p == null ? 'rest' : typeof p === 'string' ? p : `${p.name ?? `s ${p.s} e ${p.e}`}${p.neck ? ` neck ${p.neck}` : ''}${p.pan ? ` pan ${p.pan}` : ''}${p.ride ? ` ride ${p.ride}` : ''}`);

  async function parts({ poses = c.arms ? V3_POSES : [null, 'pick', 'back'] } = {}) {
    await lib();
    const found = new Map();
    for (const p of poses) {
      pose(p);
      const list = solids();
      for (let i = 0; i < list.length; i++) for (let k = i + 1; k < list.length; k++) {
        const a = list[i], b = list[k];
        if (a.userData.part === b.userData.part) continue;
        const key = [a.userData.part, b.userData.part].sort().join(' × ');
        if (THROUGH.has(key) || found.has(key) || !a.userData.wbox.intersectsBox(b.userData.wbox)) continue;
        b.geometry.computeBoundingBox();
        const cc = b.geometry.boundingBox.getCenter(new THREE.Vector3());
        const shrink = new THREE.Matrix4().makeTranslation(cc.x, cc.y, cc.z)
          .multiply(new THREE.Matrix4().makeScale(0.99, 0.99, 0.99)).multiply(new THREE.Matrix4().makeTranslation(-cc.x, -cc.y, -cc.z));
        const mat = a.matrixWorld.clone().invert().multiply(b.matrixWorld).multiply(shrink);
        if (a.geometry.boundsTree.intersectsGeometry(b.geometry, mat)) found.set(key, label(p));
      }
    }
    sim.setPaused(false);
    return [...found].map(([k, p]) => `${k} (${p})`);
  }

  async function cables({ poses = c.arms ? V3_POSES : DEFAULT_POSES } = {}) {
    await lib();
    const found = new Set();
    for (const p of poses) {
      pose(p);
      const list = solids();
      view.cables.items.forEach((it, idx) => {
        if (it.rod || !it.meshes[0]?.visible) return;
        const curve = new THREE.CatmullRomCurve3(it.world, false, 'catmullrom', 0.6), len = curve.getLength();
        const R = it.def.r * (1 + Math.sqrt(it.def.wires.length - 1));          // n wires bundled round
        for (let a = 0.008; a < len - 0.008; a += 0.010) {
          const b = Math.min(len - 0.008, a + 0.010), pts = [];
          for (let k = 0; k <= 6; k++) pts.push(curve.getPointAt((a + (b - a) * k / 6) / len));
          const geo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 8, R, 6, false);
          const box = new THREE.Box3().setFromBufferAttribute(geo.attributes.position), tb = new bvh.MeshBVH(geo);
          for (const m of list) {
            if (m.userData.wbox.intersectsBox(box) && tb.intersectsGeometry(m.geometry, m.matrixWorld)) {
              found.add(`cable #${idx} ${it.def.part} × ${m.userData.part} (${label(p)}, ${Math.round(a * 1000)} mm along)`);
            }
          }
          geo.dispose();
        }
        it.plugs.forEach((pl, k) => {
          if (!pl) return;
          const end = pl.port ?? it.world[k === 0 ? 0 : it.world.length - 1];   // where it meets its port
          pl.mesh.updateWorldMatrix(true, false);
          const g = pl.mesh.geometry; g.boundsTree ??= new bvh.MeshBVH(g);
          const pbox = new THREE.Box3().setFromObject(pl.mesh), around = pbox.clone().expandByScalar(0.001);
          for (const m of list) {
            if (!m.userData.wbox.intersectsBox(pbox) || m.userData.wbox.clone().expandByScalar(0.0025).containsPoint(end)) continue;
            if (around.containsBox(m.userData.wbox)) continue;                   // the pins it is pushed onto
            if (g.boundsTree.intersectsGeometry(m.geometry, pl.mesh.matrixWorld.clone().invert().multiply(m.matrixWorld))) {
              found.add(`plug ${k ? 'end' : 'start'} of cable #${idx} ${it.def.part} × ${m.userData.part} (${label(p)})`);
            }
          }
        });
      });
    }
    sim.setPaused(false);
    return [...found];
  }

  return { parts, cables, NECK_POSES, LEG_POSES, ARM2_POSES, ONE_LEG_POSES, V3_POSES };
}
