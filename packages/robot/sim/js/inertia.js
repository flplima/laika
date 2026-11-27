// Rigid-body mass-property algebra. Rapier wants (mass, com, principal inertia,
// principal frame); URDF gives a tensor about each link's own inertial origin.
// Fixed joints are lumped away before simulating, so those tensors have to be
// rotated, shifted (parallel axis) and summed, then diagonalised.
import * as THREE from 'three';

export const tensorOf = (i) => [
  [i.ixx, i.ixy, i.ixz],
  [i.ixy, i.iyy, i.iyz],
  [i.ixz, i.iyz, i.izz],
];

const matFromQuat = (q) => {
  const m = new THREE.Matrix4().makeRotationFromQuaternion(q).elements; // column-major
  return [[m[0], m[4], m[8]], [m[1], m[5], m[9]], [m[2], m[6], m[10]]];
};
const mul = (A, B) => A.map((r, i) => B[0].map((_, j) => r.reduce((s, _v, k) => s + A[i][k] * B[k][j], 0)));
const T = (A) => A[0].map((_, j) => A.map((r) => r[j]));
const add = (A, B) => A.map((r, i) => r.map((v, j) => v + B[i][j]));
const scale = (A, s) => A.map((r) => r.map((v) => v * s));

// I' = R I Rᵀ  — re-express a tensor in a rotated frame.
export const rotateTensor = (I, quat) => { const R = matFromQuat(quat); return mul(mul(R, I), T(R)); };

// Parallel-axis: shift a tensor from the body's com out to a point offset by d.
export const shiftTensor = (I, m, d) => {
  const d2 = d.lengthSq();
  const outer = [[d.x * d.x, d.x * d.y, d.x * d.z], [d.y * d.x, d.y * d.y, d.y * d.z], [d.z * d.x, d.z * d.y, d.z * d.z]];
  const eye = [[d2, 0, 0], [0, d2, 0], [0, 0, d2]];
  return add(I, scale(add(eye, scale(outer, -1)), m));
};

// Combine parts given as { mass, com: Vector3, tensor } (all in one frame,
// each tensor taken about that part's own com).
export function combine(parts) {
  const mass = parts.reduce((s, p) => s + p.mass, 0);
  if (mass <= 0) return { mass: 0, com: new THREE.Vector3(), tensor: tensorOf({ ixx: 0, iyy: 0, izz: 0, ixy: 0, ixz: 0, iyz: 0 }) };
  const com = new THREE.Vector3();
  for (const p of parts) com.addScaledVector(p.com, p.mass / mass);
  let I = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const p of parts) I = add(I, shiftTensor(p.tensor, p.mass, p.com.clone().sub(com)));
  return { mass, com, tensor: I };
}

// Jacobi eigen-decomposition of a symmetric 3x3 -> principal moments + frame.
export function principal(I) {
  let a = I.map((r) => r.slice());
  let V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 24; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] ** 2;
    if (off < 1e-24) break;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(a[p][q]) < 1e-18) continue;
      const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      const R = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
      R[p][p] = c; R[q][q] = c; R[p][q] = s; R[q][p] = -s;
      a = mul(mul(T(R), a), R);
      V = mul(V, R);
    }
  }
  const m = new THREE.Matrix4().set(V[0][0], V[0][1], V[0][2], 0, V[1][0], V[1][1], V[1][2], 0, V[2][0], V[2][1], V[2][2], 0, 0, 0, 0, 1);
  return {
    moments: new THREE.Vector3(Math.max(0, a[0][0]), Math.max(0, a[1][1]), Math.max(0, a[2][2])),
    frame: new THREE.Quaternion().setFromRotationMatrix(m).normalize(),
  };
}
