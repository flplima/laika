// The legs of the two cubes on legs (urdf/two_cube_v2_robot.urdf), as
// parts: the plates, the servos, the crank and push rod, the springs, the
// bearings, the belts, what changes inside the wheel module, and the cables.
// Everything is drawn with details.js's helpers, handed in as `d` so the two
// files do not import each other. Nothing here is used by the current body.
//
// y is measured from the robot's centre in the numbers below (the URDF's leg
// comment has the same stack); each link's frame sits on the leg's plane,
// LEG.y out.
import * as THREE from 'three';
import { LEG_EXIT as EXIT } from './acrylic.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);

export const LEG = {
  y: 0.097,                                  // the leg's middle plane
  t: 0.003,                                  // plates: 3 mm aluminium
  shinIn: 0.0835, thighIn: 0.0880, thighOut: 0.1030, shinOut: 0.1075,   // each plate's inner face
  half: 0.013,                               // plates' half width
  crank: { z: -0.030, r: 0.024, y: 0.100 },  // the knee servo's spline on the thigh; the crank, and the shin's lever
  rodY: 0.103,
  spring: { y: 0.0925, post: [-0.024, -0.008], r: 0.0043, wire: 0.0007, coils: 34, hook: 0.014 },
  servoTop: 0.1070,
  motorZ: -0.032,                            // the motor, down the shin from the knee
  belt: 0.097,
};
// Inside the module, per side: the bearing block and the hip plate on the
// wall, the hub through them, the hip servo's top face.
export const HIP = { plate: { x: [-0.037, 0.031], z: [-0.0215, 0.022] }, block: 0.036, blockY: [0.062, 0.074], hub: [0.058, 0.088], servoTop: 0.0501 };
// On the right wall beside the bank: the leg servos' own XL4016 and the board
// their leads plug into.
export const LEG_BUCK = [-0.046, -0.0742, -0.048];
export const LEG_BOARD = [-0.040, -0.0742, -0.004];
export const LEG_HEADERS = [-0.012, -0.004, 0.004, 0.012];   // hip left, hip right, knee left, knee right, along x

// A servo's housing on the leg board's pins: the board faces the bank (+y).
const ONTO_BOARD = { kind: 'servo', dir: [0, 1, 0], across: [0, 0, 1] };

const sideOf = (link) => (link.name.includes('left') ? 1 : -1);
const YX = new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI / 2);

// A plate: a shape drawn in (x, z), its inner face at |y| = y0 from the centre.
function plate(d, g, shape, sy, y0, t = LEG.t, mat = d.MATS.plateAlu) {
  const geo = new THREE.ExtrudeGeometry(shape, { depth: t, bevelEnabled: false, curveSegments: 20 });
  return d.add(g, geo, mat, V(0, sy > 0 ? y0 + t - LEG.y : -(y0 - LEG.y), 0), YX);
}
const Y = (sy, y) => sy * (y - LEG.y);
const rod = (d, g, r, sy, a, b, mat, x, z, seg = 16) => d.cyl(g, r, Math.abs(b - a), 'y', mat, V(x, Y(sy, (a + b) / 2), z), seg);
const hole = (x, z, r) => new THREE.Path().absarc(x, z, r, 0, Math.PI * 2, true);
const slot = (z0, z1, r) => new THREE.Path().absarc(0, z1, r, 0, Math.PI, false).absarc(0, z0, r, Math.PI, Math.PI * 2, false).closePath();
// A bar with round ends between z0 and z1.
const stadium = (z0, z1, r) => new THREE.Shape().absarc(0, z1, r, 0, Math.PI, false).absarc(0, z0, r, Math.PI, Math.PI * 2, false).closePath();
// A flat ring (a bearing seen end on), turned so the audits' tests take it.
function bearing(d, g, od, id, w, sy, y0, x, z) {
  const h = w / 2, geo = new THREE.LatheGeometry([[id / 2, -h], [od / 2, -h], [od / 2, h], [id / 2, h], [id / 2, -h]].map(([r, y]) => new THREE.Vector2(r, y)), 28);
  return d.add(g, geo, d.MATS.steel, V(x, Y(sy, y0 + h), z));
}

// The thigh: two plates, the hub the hip servo turns, the knee servo at its hip
// end with its crank, the push rod and the spring.
export function thigh(d, g, link, m) {
  const sy = sideOf(link), side = sy > 0 ? 'left' : 'right', { MATS } = d;
  const tilt = link.visuals[0].origin.rpy[1], L = link.visuals[0].geometry.size[2];
  const f = d.frame(g, V(0, 0, 0), [0, tilt, 0]);       // local -z down the thigh, -x its upper, rear side
  d.part('legs-thigh'); d.item('thigh-plates');
  for (const y0 of [LEG.thighIn, LEG.thighOut]) {
    const sh = stadium(-L, 0, LEG.half);
    sh.holes.push(hole(0, -L, 0.005), slot(-L + 0.024, -0.054, 0.0055));
    if (y0 === LEG.thighOut) sh.holes.push(hole(0, LEG.crank.z, 0.0075));
    plate(d, f, sh, sy, y0);
  }
  {
    // the ear the spring's post stands on, on the inner plate
    const [x, z] = LEG.spring.post, sh = new THREE.Shape();
    sh.moveTo(x, z - 0.005); sh.lineTo(-0.010, z - 0.008); sh.lineTo(-0.010, z + 0.008); sh.lineTo(x, z + 0.005);
    sh.absarc(x, z, 0.005, Math.PI / 2, Math.PI * 1.5, false);
    plate(d, f, sh, sy, LEG.thighIn);
    d.part('leg-linkage'); d.item('knee-springs');
    rod(d, f, 0.0018, sy, LEG.thighIn + LEG.t, LEG.spring.y + 0.004, MATS.steel, x, z, 12);
  }
  d.part('legs-thigh'); d.item('leg-spacers');
  for (const z of [-0.052, -L + 0.020]) rod(d, f, 0.0032, sy, LEG.thighIn + LEG.t, LEG.thighOut, MATS.steel, 0, z, 6);
  for (const a of [45, 135, 225, 315]) {                 // the hub's four M3, in the inner plate
    const r = a * Math.PI / 180;
    rod(d, f, 0.0026, sy, LEG.thighIn + LEG.t, LEG.thighIn + LEG.t + 0.0016, MATS.steel, 0.0055 * Math.cos(r), 0.0055 * Math.sin(r), 10);
  }
  d.item('knee-bearings');
  for (const y0 of [LEG.thighIn, LEG.thighOut]) bearing(d, f, 0.0098, 0.0062, 0.003, sy, y0, 0, -L);

  // the hub: from the servo's horn through the two 6803s to the inner plate
  d.part('hip-hubs'); d.item('hip-hubs');
  rod(d, g, 0.0084, sy, HIP.hub[0], HIP.hub[1], MATS.aluminium, 0, 0, 28);
  rod(d, g, 0.0125, sy, HIP.hub[0] - 0.002, HIP.hub[0], MATS.horn, 0, 0, 28);     // the 25T horn
  rod(d, g, 0.0115, sy, HIP.hub[1] - 0.0015, HIP.hub[1], MATS.aluminium, 0, 0, 28);

  // the knee servo: spline inward through the outer plate, its case toward
  // the hip, on four standoffs
  d.part('leg-servos'); d.item('ds3235');
  const D = d.SERVO_DIMS.mg996r, q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(0, 0, 1), V(-sy, 0, 0), V(0, -sy, 0)));
  d.servoUp(f, V(0, Y(sy, LEG.servoTop), LEG.crank.z), q, D);
  const mid = LEG.crank.z + D.L / 2 - D.fromEnd, ear = LEG.servoTop + D.H - D.ear - 0.0025;
  for (const z of [mid - 0.0238, mid + 0.0238]) for (const x of [-0.005, 0.005]) {
    rod(d, f, 0.002, sy, LEG.thighOut + LEG.t, ear, MATS.steel, x, z, 6);
    rod(d, f, 0.0026, sy, ear + 0.0025, ear + 0.0041, MATS.steel, x, z, 10);
  }

  // The linkage: posed every frame from the shin (RobotView.sync calls it).
  d.part('leg-linkage'); d.item('knee-linkage');
  const C = LEG.crank, crank = new THREE.Group(), push = new THREE.Group(), S = LEG.spring;
  f.add(crank, push);
  crank.position.set(0, Y(sy, C.y), C.z);
  d.box(crank, [0.007, 0.002, C.r], MATS.horn, V(0, 0, C.r / 2));
  d.cyl(crank, 0.0075, 0.002, 'y', MATS.horn, V(0, 0, 0), 24);
  d.cyl(crank, 0.0035, 0.002, 'y', MATS.horn, V(0, 0, C.r), 16);
  const span = L + C.z;                                  // parallel to the thigh, as long as the two axes are apart
  d.cyl(push, 0.0015, span - 0.012, 'z', MATS.steel, V(0, Y(sy, LEG.rodY), -span / 2), 12);
  for (const z of [0, -span]) d.cyl(push, 0.0036, 0.0032, 'y', MATS.chip, V(0, Y(sy, LEG.rodY), z), 16);   // M3 ball ends
  d.cyl(push, 0.0013, 0.006, 'y', MATS.steel, V(0, Y(sy, LEG.rodY - 0.001), 0), 10);                          // the crank's pin
  d.item('knee-springs');
  const spring = new THREE.Group(), coil = new THREE.Group(), hooks = [0, 1].map(() => d.cyl(spring, S.wire, S.hook, 'z', MATS.steel, V(0, 0, 0), 8));
  spring.add(coil); f.add(spring);
  {
    const pts = [], turns = S.coils, n = turns * 10;
    for (let i = 0; i <= n; i++) { const a = i / n * turns * Math.PI * 2; pts.push(V(S.r * Math.cos(a), S.r * Math.sin(a), i / n - 0.5)); }
    // swept by hand, one unit long: scaling the length must not flatten the wire
    coil.userData.pts = pts;
    d.add(coil, new THREE.BufferGeometry(), MATS.steel);
    coil.userData.len = 0;
  }
  const axleSide = new THREE.Vector3(), inv = new THREE.Matrix4();
  g.userData.linkage = (groups) => {
    const shinG = groups.get(`shin_${side}`); if (!shinG) return;
    const st = m.links[`shin_${side}`].visuals[0].origin.rpy[1];
    f.updateWorldMatrix(true, false); shinG.updateWorldMatrix(true, false);
    // the lever's pin: straight on from the shin, past the knee
    axleSide.set(C.r * Math.sin(st), 0, C.r * Math.cos(st)).applyMatrix4(shinG.matrixWorld).applyMatrix4(inv.copy(f.matrixWorld).invert());
    const dx = axleSide.x, dz = axleSide.z + L;
    crank.rotation.y = Math.atan2(dx, dz);
    push.position.set(dx, 0, dz + C.z);
    const a = V(axleSide.x, Y(sy, S.y), axleSide.z), b = V(S.post[0], Y(sy, S.y), S.post[1]), dir = b.clone().sub(a), len = dir.length();
    spring.position.copy(a).addScaledVector(dir, 0.5);
    spring.quaternion.setFromUnitVectors(V(0, 0, 1), dir.normalize());
    hooks.forEach((h, i) => h.position.set(0, 0, (i ? 1 : -1) * (len - S.hook) / 2));
    const body = len - 2 * S.hook;
    if (Math.abs(body - coil.userData.len) > 2e-4) {     // it stretches with the knee: redrawn when it has moved 0.2 mm
      coil.userData.len = body;
      const mesh = coil.children[0], curve = new THREE.CatmullRomCurve3(coil.userData.pts.map((p) => V(p.x, p.y, p.z * body)));
      mesh.geometry.dispose();
      mesh.geometry = new THREE.TubeGeometry(curve, S.coils * 12, S.wire, 5, false);
    }
  };
}

// A polyurethane wheel (scooter, inline skate): a crowned tyre on a spoked core.
export function disc(d, g, link) {
  const { radius: R, length: W } = link.visuals[0].geometry, { MATS } = d, h = W / 2, pts = [[R * 0.62, -h * 0.8]];
  for (let i = 0; i <= 12; i++) { const a = (i / 12 - 0.5) * Math.PI; pts.push([R - h + h * Math.cos(a), h * Math.sin(a)]); }
  pts.push([R * 0.62, h * 0.8], [R * 0.62, -h * 0.8]);
  d.add(g, new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 48), MATS.tyre);
  d.cyl(g, R * 0.63, W * 0.35, 'y', MATS.rim, V(0, 0, 0), 40);
  d.cyl(g, 0.013, W * 0.95, 'y', MATS.hub, V(0, 0, 0), 24);
}

// The shin: two plates with the thigh between them, the lever past the knee,
// the axle in two F625ZZ, the 60T, and the belt up to the motor's 20T.
export function shin(d, g, link, m) {
  const sy = sideOf(link), { MATS } = d, L = link.visuals[0].geometry.size[2], C = LEG.crank;
  const f = d.frame(g, V(0, 0, 0), link.visuals[0].origin.rpy);
  d.part('legs-shin'); d.item('shin-plates');
  const inner = stadium(-L, C.r, LEG.half);
  inner.holes.push(hole(0, -L, 0.008), slot(-0.092, -0.050, 0.0055), hole(0, 0, 0.0031), hole(0, C.r, 0.0026));
  plate(d, f, inner, sy, LEG.shinIn);
  {
    // the outer one widens to 42 mm round the motor's face
    const h = LEG.half, w = 0.021, z0 = LEG.motorZ - w, z1 = LEG.motorZ + w, sh = new THREE.Shape();
    sh.absarc(0, C.r, h, 0, Math.PI, false);
    sh.lineTo(-h, z1 + 0.008); sh.lineTo(-w, z1); sh.lineTo(-w, z0); sh.lineTo(-h, z0 - 0.008); sh.lineTo(-h, -L);
    sh.absarc(0, -L, h, Math.PI, Math.PI * 2, false);
    sh.lineTo(h, z0 - 0.008); sh.lineTo(w, z0); sh.lineTo(w, z1); sh.lineTo(h, z1 + 0.008); sh.closePath();
    sh.holes.push(hole(0, -L, 0.008), hole(0, LEG.motorZ, 0.0112), hole(0, 0, 0.0031), hole(0, C.r, 0.0026), slot(-0.104, -0.070, 0.0055));
    plate(d, f, sh, sy, LEG.shinOut);
  }
  d.item('leg-spacers');
  rod(d, f, 0.0032, sy, LEG.shinIn + LEG.t, LEG.shinOut, MATS.steel, 0, -0.064, 6);      // inside the belt's loop
  for (const y of [LEG.shinIn - 0.0012, LEG.shinOut + LEG.t]) rod(d, f, 0.0026, sy, y, y + 0.0012, MATS.steel, 0, -0.064, 10);
  d.part('leg-pins'); d.item('knee-pins');
  rod(d, f, 0.003, sy, LEG.shinIn - 0.001, LEG.shinOut + LEG.t + 0.001, MATS.steel, 0, 0, 20);
  for (const y of [LEG.shinIn - 0.0018, LEG.shinOut + LEG.t]) rod(d, f, 0.0048, sy, y, y + 0.0018, MATS.steel, 0, 0, 6);
  d.item('knee-linkage');
  rod(d, f, 0.0025, sy, LEG.shinIn, LEG.shinOut + LEG.t, MATS.steel, 0, C.r, 14);
  // the axle, its two bearings (flanges outside the plates), the pulleys, the belt
  d.part('axles'); d.item('stub-axles');
  // with an outrigger the axle goes through both ways, the wheel inside, the outrigger outside, 8 mm thick
  const out = m?.links.outrigger_left_link, wi = Math.abs(m?.joints.wheel_left.origin.xyz[1] + LEG.y) - 0.016;
  if (out) rod(d, f, 0.004, sy, wi, 0.141, MATS.steel, 0, -L, 16);
  else rod(d, f, 0.0025, sy, LEG.shinIn - 0.0025, 0.147 + d.WHEEL_HUB.nut + 0.004, MATS.steel, 0, -L, 16);
  d.item('f625zz');
  bearing(d, f, 0.016, 0.005, 0.005, sy, LEG.shinIn, 0, -L); bearing(d, f, 0.018, 0.005, 0.001, sy, LEG.shinIn - 0.001, 0, -L);
  bearing(d, f, 0.016, 0.005, 0.005, sy, LEG.shinOut - 0.002, 0, -L); bearing(d, f, 0.018, 0.005, 0.001, sy, LEG.shinOut + LEG.t, 0, -L);
  d.part('leg-drive'); d.item('60t');
  d.pulley(f, V(0, Y(sy, LEG.belt), -L), 0.0191, 0.009);
  d.item('20t');
  d.pulley(f, V(0, Y(sy, LEG.belt), LEG.motorZ), 0.0064, 0.009);
  rod(d, f, 0.0063, sy, LEG.belt + 0.0045, LEG.shinOut - 0.0005, MATS.pulley, 0, LEG.motorZ, 24);
  d.item('belts-280');
  d.belt(f, { x: 0, z: LEG.motorZ }, 0.0064, { x: 0, z: -L }, 0.0191, Y(sy, LEG.belt));
}

// What the module gains: hip plates, bearing blocks, hip servos, and the leg
// servos' converter and board. (details.js leaves out the drive it loses.)
export function hips(d, g, m, wallIn) {
  const { MATS } = d, at = (sy, y) => sy * y;
  for (const sy of [1, -1]) {
    const [hx, , hz] = m.joints[sy > 0 ? 'hip_left' : 'hip_right'].origin.xyz;
    const bar = (r, a, c, mat, x, z, seg = 16) => d.cyl(g, r, Math.abs(c - a), 'y', mat, V(x, at(sy, (a + c) / 2), z), seg);
    d.part('hip-plates'); d.item('hip-plates');
    const P = HIP.plate, sh = new THREE.Shape([[P.x[0], P.z[0]], [P.x[1], P.z[0]], [P.x[1], P.z[1]], [P.x[0], P.z[1]]].map(([x, z]) => new THREE.Vector2(hx + x, hz + z)));
    sh.holes.push(hole(hx, hz, 0.0131));
    d.add(g, new THREE.ExtrudeGeometry(sh, { depth: 0.003, bevelEnabled: false, curveSegments: 24 }), MATS.plateAlu, V(0, sy > 0 ? wallIn : -(wallIn - 0.003), 0), YX);
    d.item('hip-blocks');
    const h = HIP.block / 2, [y0, y1] = HIP.blockY, bl = new THREE.Shape([[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, z]) => new THREE.Vector2(hx + x, hz + z)));
    bl.holes.push(hole(hx, hz, 0.0131));
    d.add(g, new THREE.ExtrudeGeometry(bl, { depth: y1 - y0, bevelEnabled: false, curveSegments: 24 }), MATS.aluminium, V(0, sy > 0 ? y1 : -y0, 0), YX);
    for (const x of [-0.0145, 0.0145]) for (const z of [-0.0145, 0.0145]) bar(0.0026, y0 - 0.0016, y0, MATS.steel, hx + x, hz + z, 10);
    d.item('hip-bearings');
    for (const y of [y0, wallIn - 0.005]) {
      const geo = new THREE.LatheGeometry([[0.0086, 0], [0.013, 0], [0.013, 0.005], [0.0086, 0.005], [0.0086, 0]].map(([r, v]) => new THREE.Vector2(r, v)), 32);
      d.add(g, geo, MATS.steel, V(hx, sy > 0 ? y : -y - 0.005, hz));
    }
    // the hip servo: lying, shaft out, its ears on an aluminium angle screwed to the floor
    d.part('leg-servos'); d.item('ds3235');
    const D = d.SERVO_DIMS.mg996r;
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(1, 0, 0), V(0, 0, -sy), V(0, sy, 0)));
    d.servoUp(g, V(hx, at(sy, HIP.servoTop), hz), q, D);
    d.item('hip-servo-brackets');
    const ear = HIP.servoTop - D.H + D.ear + 0.0025, cx = hx + D.L / 2 - D.fromEnd, floor = -0.0835;
    for (const s of [-1, 1]) {                            // two cheeks, one each end of the case
      d.box(g, [0.0058, 0.002, hz + 0.011 - floor], MATS.aluminium, V(cx + s * 0.0237, at(sy, ear + 0.0011), (hz + 0.011 + floor) / 2));
      d.box(g, [0.0058, 0.012, 0.002], MATS.aluminium, V(cx + s * 0.0237, at(sy, ear + 0.0071), floor + 0.0011));
    }
  }
  // the second XL4016, on edge on the right wall beside the bank
  d.part('leg-power'); d.item('xl4016-legs');
  d.xl4016(d.frame(g, V(...LEG_BUCK), [-Math.PI / 2, 0, 0]));
  d.item('leg-servo-board');
  const f = d.frame(g, V(...LEG_BOARD), [-Math.PI / 2, 0, 0]);
  d.pcb(f, [0.044, 0.022], MATS.pcbGreen, V(0, 0, 0), { perf: true });
  for (const x of LEG_HEADERS) d.header(f, V(x, 0.004, 0.0008), 3, 'y');
  d.terminal(f, V(-0.0185, 0, 0.0058), 2);
  d.cyl(f, 0.0042, 0.016, 'z', MATS.cap, V(0.0185, 0.002, 0.0088), 16);
}

// The cables: the current body's, without its stepper leads, and the legs'.
// `ON_PINS`, the board's connector positions and the current body's cables
// come from details.js.
export function legCables({ CABLES, ON_PINS, PLUG_TOP, DRIVERS, buck, J, PIN_TOP, model }) {
  // A point on a leg given in the plates' own directions (x across, z along), in the link's frame.
  const along = (link, x, y, z) => {
    const a = model.links[link].visuals[0].origin.rpy[1], c = Math.cos(a), s = Math.sin(a);
    return [link, x * c + z * s, y, -x * s + z * c];
  };
  const out = CABLES.filter((c) => c.item !== 'lead-stepper-left' && c.item !== 'lead-stepper-right').map((c) => {
    // the front XL4016 sits in the middle of the wall here, between the hip servos
    if (c.item === 'wire-split-xl4016') return { ...c, pts: [...c.pts.slice(0, 5), ['base_link', buck[0] - 0.007, buck[1] - 0.032, -0.0425], ['base_link', buck[0] - 0.007, buck[1] - 0.0265, buck[2] + 0.019]] };
    if (c.item === 'wire-6v') return { ...c, pts: [['base_link', buck[0] - 0.007, buck[1] + 0.026, buck[2] + 0.019], ['base_link', 0.068, 0.040, -0.0425], ...c.pts.slice(3)] };
    return c;
  });
  const leg = (sy) => {
    const s = sy > 0 ? 'left' : 'right', th = `thigh_${s}`, sh = `shin_${s}`, [ex, ez] = EXIT;
    const T = (x, y, z) => along(th, x, sy * (y - LEG.y), z), S = (x, y, z) => along(sh, x, sy * (y - LEG.y), z);
    return {
      wall: [['base_link', 0.047, sy * 0.054, -0.0425], ['base_link', ex, sy * 0.0665, -0.0400], ['base_link', ex, sy * 0.0725, -0.0310], ['base_link', ex, sy * 0.0785, ez], ['base_link', ex - 0.001, sy * 0.090, ez]],
      toMotor: [T(0.027, 0.1035, 0.016), T(0.0185, 0.1120, 0.000), T(0.0165, 0.1120, -0.030), T(0.0100, 0.1130, -0.054), T(-0.0100, 0.1135, -0.072), T(-0.0140, 0.1140, -0.100),
        S(-0.0225, 0.1165, 0.000), S(-0.0285, 0.1280, -0.012), S(-0.0285, 0.1490, -0.017), S(-0.014, 0.1620, -0.018)],
      toServo: [T(0.029, 0.1035, 0.016), T(0.0195, 0.1140, 0.004), T(0.0165, 0.1300, -0.004), T(0.0110, 0.1390, -0.008)],
    };
  };
  for (const [s, sy, dx] of [['left', 1, DRIVERS[1]], ['right', -1, DRIVERS[0]]]) {
    const L = leg(sy), motor = `motor_${s}_link`;
    out.push({ part: 'lead-legs', item: `lead-stepper-${s}`, wires: ['cableRed', 'cableBlue', 'cableGreen', 'cableBlack'], r: 0.0006, ends: [ON_PINS('dupont', [1, 0, 0]), 'jst'], pts: [
      ['mcu_link', dx, 0.029, PLUG_TOP], ['mcu_link', dx, 0.031, PLUG_TOP + 0.004], ['mcu_link', dx, 0.033, -0.002], ['base_link', 0.0137, dx, -0.034], ['base_link', 0.018, dx + sy * 0.004, -0.0405], ['base_link', 0.030, sy * 0.034, -0.0420],
      ...L.wall.map(([l, x, y, z]) => [l, x + 0.0015, y, z]), ...L.toMotor, [motor, 0, sy * 0.034, 0.012], [motor, 0, sy * 0.024, 0.012]] });
    const iKnee = sy > 0 ? 2 : 3, iHip = sy > 0 ? 0 : 1, B = LEG_BOARD;
    const start = (i) => [['base_link', B[0] + LEG_HEADERS[i], B[1] + PIN_TOP, B[2] - 0.004], ['base_link', B[0] + LEG_HEADERS[i] + 0.002, B[1] + PIN_TOP + 0.003, B[2] - 0.006],
      ['base_link', -0.012, -0.052, -0.018], ['base_link', 0.002, -0.050, -0.030], ['base_link', 0.0135, -0.042, -0.0405]];
    out.push({ part: 'lead-legs', item: `lead-knee-${s}`, wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, ends: [ONTO_BOARD, null], pts: [
      ...start(iKnee), ...(sy > 0 ? [['base_link', 0.022, 0.000, -0.0435]] : []), ['base_link', 0.032, sy * 0.036, -0.0435], ...L.wall.map(([l, x, y, z]) => [l, x - 0.003, y, z]), ...L.toServo] });
    out.push({ part: 'lead-legs', item: `lead-hip-${s}`, wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, ends: [ONTO_BOARD, null], pts: [
      ...start(iHip), ['base_link', 0.024, sy > 0 ? 0.004 : -0.030, -0.0435], ['base_link', 0.036, sy * 0.020, -0.0440], ['base_link', 0.038, sy * 0.0185, -0.0490]] });
  }
  // power to the second converter, its 6 V to the board, and the four signals
  const K = LEG_BUCK, B = LEG_BOARD;
  out.push({ part: 'leg-power', item: 'wire-legs-20v', wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', ...J], ['base_link', 0.022, -0.068, -0.003], ['base_link', -0.004, -0.066, -0.006], ['base_link', -0.013, -0.060, -0.014], ['base_link', K[0] + 0.018, K[1] + 0.012, K[2] + 0.034], ['base_link', K[0] + 0.018, K[1] + 0.0115, K[2] + 0.0265]] });
  out.push({ part: 'leg-power', item: 'wire-legs-6v', wires: ['cableYellow', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', K[0] + 0.018, K[1] + 0.0115, K[2] - 0.0265], ['base_link', K[0] + 0.030, K[1] + 0.020, K[2] - 0.016], ['base_link', -0.016, -0.052, -0.040], ['base_link', -0.030, -0.050, -0.014], ['base_link', -0.056, -0.052, -0.016], ['base_link', -0.068, -0.062, -0.010], ['base_link', B[0] - 0.0225, B[1] + 0.0048, B[2]]] });
  out.push({ part: 'leg-power', item: 'lead-legs-signal', wires: ['cableOrange', 'cableYellow', 'cableWhite', 'cableBlue'], r: 0.0006, pts: [
    ['mcu_link', -0.030, 0.0285, -0.0070], ['mcu_link', -0.034, 0.033, -0.004], ['base_link', 0.008, -0.043, -0.026], ['base_link', -0.004, -0.050, -0.020], ['base_link', -0.011, -0.060, -0.016], ['base_link', B[0] + 0.019, B[1] + 0.003, B[2] - 0.010]] });
  return out;
}
