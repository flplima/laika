// v3's two separate arms (urdf/two_cube_v3_robot.urdf), as parts: the shoulder
// turntables on the walls, the servos, the beams and brackets, the geared jaws
// with their pads, the PCA9685 and the arm servos' own XL4016, and the cables.
// Drawn with details.js's helpers, handed in as `d`, like legs.js. The arms are
// each other's mirror image, except the hands, which are the same part twice.
//
// Link frames: x forward, y left, z along the limb. `sy` is +1 on the left;
// "out" is away from the robot.
import * as THREE from 'three';

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const sideOf = (link) => (link.name.includes('left') ? 1 : -1);
const basis = (x, y, z) => new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(...x), V(...y), V(...z)));
const XZ = new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI / 2);     // a shape's (x, y) onto (x, z), extruded towards -y
const YZ = basis([0, 1, 0], [0, 0, 1], [1, 0, 0]);                                // onto (y, z), extruded towards +x
const PAD = new THREE.MeshStandardMaterial({ color: 0xe07b39, roughness: 0.95, metalness: 0 });

// The MG92B: the MG90S's outline, 31 mm tall over the spline by its datasheet.
const MG92B = { L: 0.0228, W: 0.0120, H: 0.0245, fromEnd: 0.006, ear: 0.0165, span: 0.0322, boss: 0.0058, bossR: 0.0055 };
// Where a joint's two cheeks run, |y|: inner face, thickness.
const CHEEK = { in: 0.0255, t: 0.002 }, WRIST = { in: 0.0175, t: 0.0015 };
// On the wall: the bearing block over the turning servo, module frame, from the shoulder's axis.
const MOUNT = { plate: 0.083, servoTop: 0.025, block: [0.028, 0.049], r: 0.016 };
// Where an arm's leads leave the side wall (x, z), the boards on the walls.
export const ARM_EXIT = [0.0120, 0.0000];
export const ARM_BUCK = [0.0320, 0.0742, 0.0430];
export const ARM_PCA = [0.0752, 0.0420, 0.0300];

const circle = (x, y, r) => new THREE.Path().absarc(x, y, r, 0, Math.PI * 2, true);
const poly = (pts) => new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y)));
const extrude = (shape, depth) => new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: 24 });
// Plates standing in x-z, between y0 and y0 + t.
const plateXZ = (d, g, shape, y0, t, mat = d.MATS.plateAlu) => d.add(g, extrude(shape, t), mat, V(0, y0 + t, 0), XZ);
function ringZ(d, g, od, id, w, x, y, z) {
  const s = new THREE.Shape().absarc(0, 0, od / 2, 0, Math.PI * 2, false); s.holes.push(circle(0, 0, id / 2));
  return d.add(g, extrude(s, w), d.MATS.steel, V(x, y, z));
}

// What the module carries: per wall a plate, the turning MG996R in its shelf, the
// bearing block with two 6803-2RS; inside, the PCA9685 and the third XL4016.
export function shoulderMounts(d, g, m) {
  const { MATS } = d;
  for (const sy of [1, -1]) {
    const [sx, , ] = m.joints[sy > 0 ? 'shoulder_yaw_left' : 'shoulder_yaw_right'].origin.xyz, Y = Math.abs(m.joints.shoulder_yaw_left.origin.xyz[1]);
    const f = new THREE.Group(); f.position.set(sx, 0, 0); g.add(f);
    d.part('shoulder-mounts'); d.item('shoulder-blocks');
    // the plate on the wall's outside, 3 mm
    const p = poly([[-0.039, -0.014], [0.018, -0.014], [0.018, 0.052], [-0.039, 0.052]]);
    plateXZ(d, f, p, sy > 0 ? 0.0800 : -0.0830, 0.003);
    for (const [x, z] of [[-0.033, -0.008], [0.012, -0.008], [-0.033, 0.046], [0.012, 0.046]]) d.cyl(f, 0.0027, 0.0016, 'y', MATS.steel, V(x, sy * 0.0838, z), 12);
    // the shelf the servo's ears screw to, with the opening for its case
    const D = d.SERVO_DIMS.mg996r, cx = D.L / 2 - D.fromEnd, ear = MOUNT.servoTop - D.H + D.ear + 0.0025;
    const at = (y) => sy * y, yy = [at(MOUNT.plate), at(Y + 0.0135)].sort((a, b) => a - b);
    const shelf = poly([[-cx - 0.0285, yy[0]], [-cx + 0.0285, yy[0]], [-cx + 0.0285, yy[1]], [-cx - 0.0285, yy[1]]]);
    const hw = D.L / 2 + 0.0004, hh = D.W / 2 + 0.0004, c = at(Y);
    shelf.holes.push(new THREE.Path([[-cx - hw, c - hh], [-cx - hw, c + hh], [-cx + hw, c + hh], [-cx + hw, c - hh]].map(([x, y]) => new THREE.Vector2(x, y))));
    d.add(f, extrude(shelf, 0.003), MATS.plateAlu, V(0, 0, ear + 0.0001));
    for (const dx of [-0.0243, 0.0243]) for (const dy of [-0.005, 0.005]) d.cyl(f, 0.0026, 0.0016, 'z', MATS.steel, V(-cx + dx, c + dy, ear + 0.0039), 10);
    // the block: round at the outside, bored for the bearings
    const b = new THREE.Shape(), r = MOUNT.r, y0 = at(MOUNT.plate);
    b.moveTo(-r, y0); if (sy > 0) { b.lineTo(r, y0); b.lineTo(r, c); b.absarc(0, c, r, 0, Math.PI, false); } else { b.lineTo(-r, c); b.absarc(0, c, r, Math.PI, Math.PI * 2, false); b.lineTo(r, y0); }
    b.closePath(); b.holes.push(circle(0, c, 0.01302));
    d.add(f, extrude(b, MOUNT.block[1] - MOUNT.block[0]), MATS.aluminium, V(0, 0, MOUNT.block[0]));
    for (const z of [MOUNT.block[0] + 0.0045, MOUNT.block[1] - 0.005]) ringZ(d, f, 0.026, 0.0170, 0.005, 0, c, z);
    d.item('mg996r-turn');
    d.servoUp(f, V(0, c, MOUNT.servoTop), basis([-1, 0, 0], [0, -1, 0], [0, 0, 1]), D);
  }
  d.part('arm-boards'); d.item('xl4016-arms');
  d.xl4016(d.frame(g, V(...ARM_BUCK), [Math.PI / 2, 0, 0]));
  d.item('pca9685');
  // 62 x 25 mm on the front wall, standing: 16 servo headers along the edge, I²C at the bottom
  const f = new THREE.Group(); f.position.set(...ARM_PCA); f.quaternion.copy(basis([0, 0, 1], [0, 1, 0], [-1, 0, 0])); g.add(f);
  d.pcb(f, [0.062, 0.0254], MATS.pcbBlue, V(0, 0, 0), { label: 'PCA9685', chips: [[-0.002, 0.005, 0.010, 0.005, 'PCA9685']] });
  for (let k = 0; k < 4; k++) for (let i = 0; i < 4; i++) d.header(f, V(-0.0215 + k * 0.0135 + i * 0.00254, -0.0065, 0.0008), 3, 'y');
  d.header(f, V(-0.0295, 0.0, 0.0008), 6, 'y');
  d.terminal(f, V(0.004, 0.0075, 0.0058), 2);
}

// A joint's servo lying across the limb's end, shaft out, its ears on two
// uprights of a 3 mm plate below it. The limb goes on below the plate; the next
// one's two cheeks turn round it. Used at the shoulder and at the elbow.
function jointServo(d, g, sy, item) {
  const { MATS } = d, D = d.SERVO_DIMS.mg996r, top = 0.0180, cx = D.L / 2 - D.fromEnd;
  d.item('arm-links');
  const x0 = -cx - 0.0272, x1 = -cx + 0.0272, ear = top - D.H + D.ear;             // the ears' underside, |y|
  // narrower behind, where its corner would meet the wall with the arm turned outward
  const pl = poly([[x0, ear], [x1, ear], [x1, ear - 0.030], [x0 + 0.018, ear - 0.030], [x0, ear - 0.0155]].map(([x, y]) => [x, sy * y]));
  d.add(g, extrude(pl, 0.003), MATS.plateAlu, V(0, 0, -0.0131));
  for (const x of [x0 + 0.003, x1 - 0.003]) {
    d.box(g, [0.006, 0.003, 0.0200], MATS.plateAlu, V(x, sy * (ear - 0.0016), -0.0001));
    for (const z of [-0.005, 0.005]) d.cyl(g, 0.0026, 0.0016, 'y', MATS.steel, V(x, sy * (ear + 0.0034), z), 10);
  }
  d.item(item);
  d.servoUp(g, V(0, sy * top, 0), basis([-1, 0, 0], sy > 0 ? [0, 0, 1] : [0, 0, -1], [0, sy, 0]), D);
  d.cyl(g, 0.0120, 0.0014, 'y', MATS.horn, V(0, sy * (top + D.boss + 0.0007), 0), 28);           // the 25T horn
  d.item('arm-links');
  d.cyl(g, 0.0040, 0.0064, 'y', MATS.steel, V(0, -sy * (D.H - top + 0.0033), 0), 16);            // the idler's stub, in line with the shaft
}
// Two cheeks from the joint and the plate that joins them at z1.
function fork(d, g, { in: y, t }, z1, r, depth) {
  for (const s of [1, -1]) {
    const sh = new THREE.Shape().moveTo(-depth, z1); sh.lineTo(-r, 0); sh.absarc(0, 0, r, Math.PI, Math.PI * 2, false); sh.lineTo(depth, z1); sh.closePath();
    sh.holes.push(circle(0, 0, 0.0035));
    plateXZ(d, g, sh, s > 0 ? y : -y - t, t);
    d.cyl(g, 0.0030, 0.0014, 'y', d.MATS.steel, V(0, s * (y + t + 0.0007), 0), 6);
  }
  d.box(g, [2 * depth, 2 * (y + t), 0.003], d.MATS.plateAlu, V(0, 0, z1 + 0.0015));
}

export function shoulder(d, g, link) {
  const sy = sideOf(link), { MATS } = d;
  d.item('shoulder-blocks');
  d.cyl(g, 0.00845, 0.0265, 'z', MATS.aluminium, V(0, 0, -0.0305), 28);                          // the hub, in both bearings
  d.cyl(g, 0.0115, 0.0024, 'z', MATS.aluminium, V(0, 0, -0.0245), 28);                           // its shoulder, on the top one
  d.cyl(g, 0.0150, 0.0040, 'z', MATS.aluminium, V(0, 0, -0.0152), 32);                           // the turntable
  jointServo(d, g, sy, 'arm-ds3218');
}

export function upperArm(d, g, link, m) {
  const L = m.joints.elbow_left.origin.xyz[2], sy = sideOf(link), { MATS } = d;
  d.item('arm-links');
  fork(d, g, CHEEK, 0.0220, 0.0100, 0.0085);
  d.box(g, [0.014, 0.022, L - 0.0131 - 0.025], MATS.aluminium, V(0, 0, (0.025 + L - 0.0131) / 2));   // the beam: 14 x 22 tube
  for (const z of [0.034, L - 0.024]) d.cyl(g, 0.0026, 0.0238, 'y', MATS.steel, V(0, 0, z), 10);
  jointServo(d, d.frame(g, V(0, 0, L), [0, 0, 0]), sy, 'arm-ds3218');
}

export function forearm(d, g, link, m) {
  const L = m.joints.wrist_left.origin.xyz[2], sy = sideOf(link), { MATS } = d, D = MG92B;
  d.item('arm-links');
  fork(d, g, CHEEK, 0.0220, 0.0100, 0.0080);
  d.box(g, [0.012, 0.018, 0.063], MATS.aluminium, V(0, 0, 0.0565));                                // 12 x 18 tube
  // the wrist servo in line with the beam, its ears on a plate that runs down the beam's side
  const top = 0.0100, ear = top - D.H + D.ear, zc = L - (D.L / 2 - D.fromEnd);
  const sh = poly([[-0.0090, 0.066], [0.0090, 0.066], [0.0090, zc + 0.0165], [-0.0090, zc + 0.0165]]), hw = D.W / 2 + 0.0003, hh = D.L / 2 + 0.0003;
  sh.holes.push(new THREE.Path([[-hw, zc - hh], [-hw, zc + hh], [hw, zc + hh], [hw, zc - hh]].map(([x, z]) => new THREE.Vector2(x, z))));
  const y1 = ear - 0.0001;
  plateXZ(d, g, sh, sy > 0 ? y1 - 0.0015 : -y1, 0.0015);
  d.box(g, [0.012, 0.0015, 0.018], MATS.plateAlu, V(0, sy * 0.0098, 0.076));                      // and the clip over the beam's other face
  d.item('arm-mg92b');
  d.servoUp(g, V(0, sy * top, L), basis([0, 0, -1], sy > 0 ? [-1, 0, 0] : [1, 0, 0], [0, sy, 0]), D);
  d.cyl(g, 0.0080, 0.0012, 'y', MATS.horn, V(0, sy * (top + D.boss + 0.0006), L), 24);
  d.item('arm-links');
  d.cyl(g, 0.0030, 0.0028, 'y', MATS.steel, V(0, -sy * (D.H - top + 0.0015), L), 14);
}

// The hand: fork, palm, the two plates the jaws pivot in, the jaws' servo behind.
export function hand(d, g, link, m) {
  const { MATS } = d, [, py, pz] = m.joints[`jaw_a_${sideOf(link) > 0 ? 'left' : 'right'}`].origin.xyz, D = MG92B;
  d.item('grippers');
  fork(d, g, WRIST, 0.0225, 0.0080, 0.0085);
  const top = -0.0092, ear = top - D.H + D.ear;                                                   // the ears' rear face, x
  d.box(g, [0.0215, 0.038, 0.0025], MATS.plateAlu, V(-0.0040, 0, 0.02675));
  const face = (y0, y1) => { const s = poly([[y0, 0.0280], [y1, 0.0280], [y1, pz + 0.006], [y1 - 0.005, pz + 0.010], [y0 + 0.005, pz + 0.010], [y0, pz + 0.006]]); return s; };
  d.add(g, extrude(face(-0.019, 0.019), 0.0015), MATS.plateAlu, V(0.0067, 0, 0), YZ);             // in front of the jaws
  d.add(g, extrude(face(-0.019, -0.0015), 0.0015), MATS.plateAlu, V(-0.0082, 0, 0), YZ);          // behind jaw b
  d.cyl(g, 0.0015, 0.0174, 'x', MATS.steel, V(0.0002, -py, pz), 12);
  d.cyl(g, 0.0015, 0.0050, 'x', MATS.steel, V(0.0062, py, pz), 12);
  for (const s of [1, -1]) d.cyl(g, 0.0026, 0.0014, 'x', MATS.steel, V(0.0089, s * py, pz), 6);
  // the strap round the servo's case, its ears on it
  const zc = pz - (D.L / 2 - D.fromEnd);
  for (const z of [zc - 0.0138, zc + 0.0138]) d.box(g, [0.0020, 0.0130, 0.0044], MATS.plateAlu, V(ear + 0.0036, py, z));
  d.box(g, [0.0020, 0.0022, 0.0320], MATS.plateAlu, V(ear + 0.0036, py + 0.0076, zc));
  d.item('arm-mg92b');
  d.servoUp(g, V(top, py, pz), basis([0, 0, -1], [0, 1, 0], [1, 0, 0]), D);
}

// A jaw: a 16-tooth gear of 24 mm on the pivot, the cranked finger, the pad.
// `k` +1 for jaw a (left of the hand), which the servo turns; jaw b follows by the gears.
export function jaw(d, g, link) {
  const k = link.name.startsWith('jaw_a') ? 1 : -1, { MATS } = d, N = 16, R = 0.012, pts = [];
  d.item('grippers');
  const meet = k > 0 ? Math.PI : Math.PI / N;                                                     // a tooth of a towards b, a gap of b towards a
  for (let i = 0; i < N; i++) for (const [da, r] of [[-0.27, R - 0.0016], [-0.13, R + 0.0011], [0.13, R + 0.0011], [0.27, R - 0.0016]]) {
    const a = meet + (i + da) * 2 * Math.PI / N; pts.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  const gear = poly(pts); gear.holes.push(circle(0, 0, 0.0016));
  d.add(g, extrude(gear, 0.0060), MATS.steel, V(-0.0030, 0, 0), YZ);
  const c = link.collisions[0], p = link.collisions[1], fy = Math.abs(c.origin.xyz[1]), ft = c.geometry.size[1], tip = c.origin.xyz[2] + c.geometry.size[2] / 2;
  const s = poly([[0.0005, 0.0065], [fy - ft / 2 - 0.004, 0.0160], [fy - ft / 2, 0.0220], [fy - ft / 2, tip], [fy + ft / 2 - 0.0015, tip], [fy + ft / 2 + 0.0010, tip - 0.012], [fy + ft / 2 + 0.0015, 0.0150], [0.0090, -0.0030], [0.0010, -0.0055]].map(([y, z]) => [k * y, z]));
  for (const x of [-0.0060, 0.0031]) d.add(g, extrude(s, 0.0029), MATS.aluminium, V(x, 0, 0), YZ);    // two 3 mm plates, the gear between them
  d.box(g, [0.0062, ft - 0.001, 0.0300], MATS.chip, V(0, k * (fy + 0.0002), p.origin.xyz[2]));        // the spacer the pad screws to
  d.item('gripper-pads');
  const [px, pt, pl] = p.geometry.size, y = p.origin.xyz[1];
  d.rbox(g, [px, pt - 0.0008, pl], 0.0012, PAD, V(0, y + k * 0.0004, p.origin.xyz[2]));
  for (let i = 0; i < 7; i++) d.box(g, [px - 0.001, 0.0010, 0.0022], PAD, V(0, y - k * (pt / 2 - 0.0005), p.origin.xyz[2] + (i - 3) * 0.0042));   // ribs
}

// The cables: v2's, without the joined arms' three leads, plus the arms'.
export function armCables({ base, J }) {
  const K = ARM_BUCK, P = ARM_PCA, b = (x, y, z) => ['base_link', x, y, z];
  // the neck's two servos hang on the PCA9685 here, not on the controller board
  const neck = { 'lead-neck': [b(P[0] - 0.012, P[1] - 0.006, P[2] + 0.014), b(0.060, 0.026, 0.050)], 'lead-pan': [b(P[0] - 0.012, P[1] - 0.006, P[2] + 0.024), b(0.061, 0.018, 0.046)] };
  const out = base.filter((c) => !['lead-shoulder', 'lead-elbow', 'lead-mg90s'].includes(c.item))
    .map((c) => (neck[c.item] ? { ...c, ends: null, pts: [...neck[c.item], ...c.pts.slice(c.item === 'lead-neck' ? 4 : 3)] } : c));
  // 20 V from the split, across the front under the neck to the left wall; its 6 V to the PCA9685's terminal
  out.push({ part: 'arm-power', item: 'wire-arms-20v', wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    b(...J), b(0.056, -0.066, 0.006), b(0.069, -0.056, 0.008), b(0.0715, -0.020, 0.006), b(0.0715, 0.020, -0.0065), b(0.066, 0.058, -0.0050), b(0.058, 0.066, 0.004), b(K[0] + 0.018, K[1] - 0.0115, K[2] - 0.0265)] });
  out.push({ part: 'arm-power', item: 'wire-arms-6v', wires: ['cableYellow', 'cableBlack'], r: 0.0011, pts: [
    b(K[0] + 0.018, K[1] - 0.0115, K[2] + 0.0265), b(0.056, 0.061, 0.078), b(0.061, 0.053, 0.070), b(0.062, 0.050, 0.050), b(P[0] - 0.0058, P[1] + 0.0075, P[2] + 0.0085)] });
  out.push({ part: 'arm-power', item: 'lead-arms-i2c', wires: ['cableRed', 'cableBlack', 'cableBlue', 'cableYellow'], r: 0.0006, pts: [
    ['mcu_link', 0.030, 0.0285, -0.0070], ['mcu_link', 0.034, 0.0330, -0.0040], b(0.014, 0.044, 0.000), b(0.030, 0.055, 0.0045), b(0.052, 0.056, 0.004), b(0.066, 0.046, -0.001), b(P[0] - 0.010, P[1], P[2] - 0.0295)] });
  for (const [s, sy] of [['left', 1], ['right', -1]]) {
    const [ex, ez] = ARM_EXIT, sh = `shoulder_${s}`, ua = `upper_arm_${s}`, fa = `forearm_${s}`, ha = `hand_${s}`;
    const inside = sy > 0
      ? [b(P[0] - 0.012, P[1] - 0.004, P[2] - 0.016), b(0.058, 0.036, 0.004), b(0.034, 0.050, 0.003), b(0.020, 0.062, 0.001)]
      : [b(P[0] - 0.012, P[1] - 0.006, P[2] - 0.020), b(0.064, 0.028, 0.012), b(0.064, 0.000, 0.014), b(0.063, -0.030, 0.014), b(0.050, -0.052, 0.016), b(0.030, -0.056, 0.012), b(0.019, -0.062, 0.004)];
    const wall = [b(ex - 0.0025, sy * 0.0700, ez), b(ex - 0.0025, sy * 0.0865, ez), b(ex - 0.003, sy * 0.0920, 0.022), b(ex + 0.004, sy * 0.0960, 0.050)];
    // one sleeved loom for the four servos on the arm, outside the limbs, with slack at each joint
    out.push({ part: 'arm-leads', item: 'arm-looms', wires: ['cableBlack'], r: 0.0020, pts: [...inside, ...wall,
      [sh, -0.030, sy * 0.010, -0.0180], [sh, -0.020, sy * 0.0250, -0.0180], [sh, -0.008, sy * 0.0330, -0.0120],
      [ua, 0, sy * 0.0335, 0.014], [ua, 0, sy * 0.0320, 0.029], [ua, 0, sy * 0.0175, 0.048], [ua, 0, sy * 0.0155, 0.066], [ua, 0, sy * 0.0175, 0.088], [ua, 0, sy * 0.0320, 0.108], [ua, 0, sy * 0.0335, 0.121],
      [fa, 0, sy * 0.0335, 0.014], [fa, 0, sy * 0.0320, 0.029], [fa, 0, sy * 0.0165, 0.047], [fa, 0, sy * 0.0150, 0.064], [fa, 0, sy * 0.0165, 0.082], [fa, 0, sy * 0.0240, 0.102],
      [ha, 0, sy * 0.0245, 0.010], ...(sy > 0 ? [[-0.006, 0.0250, 0.022], [-0.024, 0.0245, 0.031], [-0.036, 0.0165, 0.036]] : [[-0.010, -0.0240, 0.022], [-0.025, -0.0120, 0.023], [-0.0365, 0.0000, 0.029], [-0.0365, 0.0090, 0.036]]).map((p) => [ha, ...p])] });
    out.push({ part: 'arm-leads', item: 'lead-arm-turn', wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, pts: [
      ...inside.map(([l, x, y, z]) => [l, x, y, z + 0.005]), b(ex + 0.004, sy * 0.0700, ez), b(ex + 0.004, sy * 0.0850, ez), b(ex + 0.006, sy * 0.1060, -0.006), b(0.0285, sy * 0.1180, -0.0085)] });
  }
  return out;
}
