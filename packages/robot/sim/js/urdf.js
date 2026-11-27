// Minimal URDF reader: XML -> { name, links, joints, materials, root }.
// Everything downstream (viz, physics) consumes this shape, so the parser is
// the single place that knows URDF's quirks.
import * as THREE from 'three';

const num = (s, d = 0) => (s === null || s === undefined || s === '' ? d : parseFloat(s));
const vec3 = (s, d = [0, 0, 0]) => {
  if (!s) return d.slice();
  const p = s.trim().split(/\s+/).map(Number);
  return [p[0] ?? d[0], p[1] ?? d[1], p[2] ?? d[2]];
};

// URDF fixed-axis roll/pitch/yaw is R = Rz(yaw)*Ry(pitch)*Rx(roll).
// Built explicitly rather than via THREE.Euler so the convention can't drift.
export function quatFromRPY([r, p, y]) {
  const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
  return new THREE.Quaternion().setFromAxisAngle(Z, y)
    .multiply(new THREE.Quaternion().setFromAxisAngle(Y, p))
    .multiply(new THREE.Quaternion().setFromAxisAngle(X, r));
}

export const originOf = (el) => {
  const o = el?.querySelector(':scope > origin');
  return { xyz: vec3(o?.getAttribute('xyz')), rpy: vec3(o?.getAttribute('rpy')) };
};

function geometryOf(el) {
  const g = el?.querySelector(':scope > geometry');
  if (!g) return null;
  const box = g.querySelector(':scope > box');
  if (box) return { type: 'box', size: vec3(box.getAttribute('size'), [0.1, 0.1, 0.1]) };
  const cyl = g.querySelector(':scope > cylinder');
  if (cyl) return { type: 'cylinder', radius: num(cyl.getAttribute('radius'), 0.05), length: num(cyl.getAttribute('length'), 0.1) };
  const sph = g.querySelector(':scope > sphere');
  if (sph) return { type: 'sphere', radius: num(sph.getAttribute('radius'), 0.05) };
  const msh = g.querySelector(':scope > mesh');
  if (msh) return { type: 'mesh', filename: msh.getAttribute('filename'), scale: vec3(msh.getAttribute('scale'), [1, 1, 1]) };
  return null;
}

function visualsOf(link, tag) {
  return [...link.querySelectorAll(`:scope > ${tag}`)].map((v) => ({
    origin: originOf(v),
    geometry: geometryOf(v),
    material: v.querySelector(':scope > material')?.getAttribute('name') ?? null,
  })).filter((v) => v.geometry);
}

function inertialOf(link) {
  const i = link.querySelector(':scope > inertial');
  if (!i) return null;
  const t = i.querySelector(':scope > inertia');
  return {
    origin: originOf(i),
    mass: num(i.querySelector(':scope > mass')?.getAttribute('value'), 0),
    // URDF gives the tensor about the inertial origin, in that frame.
    ixx: num(t?.getAttribute('ixx')), iyy: num(t?.getAttribute('iyy')), izz: num(t?.getAttribute('izz')),
    ixy: num(t?.getAttribute('ixy')), ixz: num(t?.getAttribute('ixz')), iyz: num(t?.getAttribute('iyz')),
  };
}

export function parseURDF(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const bad = doc.querySelector('parsererror');
  if (bad) throw new Error('URDF is not well-formed XML:\n' + bad.textContent.trim());
  const robot = doc.documentElement;
  if (robot.tagName !== 'robot') throw new Error(`Expected <robot> root, got <${robot.tagName}>`);

  const materials = {};
  for (const m of robot.querySelectorAll(':scope > material')) {
    const c = m.querySelector(':scope > color')?.getAttribute('rgba');
    if (c) {
      const [r, g, b, a] = c.trim().split(/\s+/).map(Number);
      materials[m.getAttribute('name')] = { color: new THREE.Color(r, g, b), opacity: a ?? 1 };
    }
  }

  const links = {};
  for (const l of robot.querySelectorAll(':scope > link')) {
    links[l.getAttribute('name')] = {
      name: l.getAttribute('name'),
      visuals: visualsOf(l, 'visual'),
      collisions: visualsOf(l, 'collision'),
      inertial: inertialOf(l),
    };
  }

  const joints = {};
  for (const j of robot.querySelectorAll(':scope > joint')) {
    const lim = j.querySelector(':scope > limit');
    const dyn = j.querySelector(':scope > dynamics');
    const type = j.getAttribute('type');
    joints[j.getAttribute('name')] = {
      name: j.getAttribute('name'),
      type,
      parent: j.querySelector(':scope > parent')?.getAttribute('link'),
      child: j.querySelector(':scope > child')?.getAttribute('link'),
      origin: originOf(j),
      axis: vec3(j.querySelector(':scope > axis')?.getAttribute('xyz'), [1, 0, 0]),
      limit: lim ? {
        lower: num(lim.getAttribute('lower'), -Math.PI),
        upper: num(lim.getAttribute('upper'), Math.PI),
        effort: num(lim.getAttribute('effort'), 10),
        velocity: num(lim.getAttribute('velocity'), 10),
      } : null,
      dynamics: { damping: num(dyn?.getAttribute('damping')), friction: num(dyn?.getAttribute('friction')) },
    };
  }

  // Gazebo blocks are the only place URDF can carry surface properties, and
  // the only place it can carry a passive joint spring. A reference naming a
  // link is a surface; one naming a joint is a spring, tau = k (ref - angle).
  const surfaces = {}, springs = {};
  for (const g of robot.querySelectorAll(':scope > gazebo')) {
    const ref = g.getAttribute('reference');
    if (!ref) continue;
    if (joints[ref]) {
      const k = num(g.querySelector('springStiffness')?.textContent, 0);
      if (k > 0) springs[ref] = { k, ref: num(g.querySelector('springReference')?.textContent, 0) };
      continue;
    }
    surfaces[ref] = {
      mu: num(g.querySelector('mu1')?.textContent, 1),
      mu2: num(g.querySelector('mu2')?.textContent, 1),
    };
  }

  const childNames = new Set(Object.values(joints).map((j) => j.child));
  const roots = Object.keys(links).filter((n) => !childNames.has(n));
  if (roots.length !== 1) throw new Error(`Expected exactly one root link, found: ${roots.join(', ') || 'none'}`);

  const childJoints = {};
  for (const j of Object.values(joints)) (childJoints[j.parent] ??= []).push(j);

  return { name: robot.getAttribute('name'), links, joints, materials, surfaces, springs, root: roots[0], childJoints };
}

// Walk the tree applying joint values; calls visit(linkName, worldPos, worldQuat, jointIn).
export function forwardKinematics(model, q = {}, visit) {
  const walk = (linkName, pos, quat, jointIn) => {
    visit(linkName, pos, quat, jointIn);
    for (const j of model.childJoints[linkName] ?? []) {
      const p = pos.clone().add(new THREE.Vector3(...j.origin.xyz).applyQuaternion(quat));
      const r = quat.clone().multiply(quatFromRPY(j.origin.rpy));
      if (j.type === 'revolute' || j.type === 'continuous') {
        r.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(...j.axis).normalize(), q[j.name] ?? 0));
      }
      walk(j.child, p, r, j);
    }
  };
  walk(model.root, new THREE.Vector3(), new THREE.Quaternion(), null);
}
