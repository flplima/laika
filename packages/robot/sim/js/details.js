// The two cubes (urdf/two_cube_robot.urdf) as parts, not boxes. Every piece
// here is built from the numbers in the URDF and in docs/03-hardware.md — plate sizes, servo bodies, the
// NEMA 17, pulleys and belt, the boards, the bank, the eyes — placed in the
// link frames the URDF defines, so the parts ride the physics bodies exactly
// as the primitives did. Cables are the exception: they span links, so they
// are rebuilt every frame in world space from anchor points on the parts.
//
// Nothing is loaded: no meshes, no textures. A servo is a box with a horn, a
// stepper a chamfered block with a boss and a shaft, a board a slab with its
// headers. That is enough to read the assembly, and it stays honest about
// what is and is not known about the build.
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { quatFromRPY } from './urdf.js';
import * as legs from './legs.js';
import * as armsV3 from './arms-v3.js';
import { moduleLayout, WALL, FLOOR_TOP, PILLOW_LAYERS, PLACES, ANGLE, BEARING, NEMA_L, NECK } from './acrylic.js';
import { LED_SPOT } from './eyes.js';
import { BOX, makeBoxHead } from './box-head.js';
import { boardTexture, perfTexture, chipTexture, shieldTexture, socketTexture, faceMaterials } from './textures.js';

const std = (o) => new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.1, ...o });
export const MATS = {
  // Cases: the opacity control works on these — see RobotView.setCaseOpacity.
  plate: std({ color: 0xb9bec4, roughness: 0.38, metalness: 0.75, side: THREE.DoubleSide }),
  lid: std({ color: 0x1e2024, roughness: 0.55, metalness: 0.05, side: THREE.DoubleSide }),    // black PETG
  // The wheel module's shell: 3 mm smoked grey acrylic ("fumê"), the inside
  // seen dimly through it, and its edges, which catch the light.
  clear: std({ color: 0x3b4047, roughness: 0.06, metalness: 0.1, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }),
  clearEdge: new THREE.LineBasicMaterial({ color: 0x8a939e, transparent: true, opacity: 0.6 }),
  holder: std({ color: 0x2b2e33, roughness: 0.7, metalness: 0.05, side: THREE.DoubleSide }),
  // The face: 2 mm smoked acrylic (~20 % transmission), glossy, and the
  // matt black mask on its inside. The acrylic is open over the camera's lens
  // only; the mask is also open over the two eyes, which glow through the
  // acrylic.
  acrylic: new THREE.MeshPhysicalMaterial({ color: 0x07080a, roughness: 0.06, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.04,
    transparent: true, opacity: 0.86, side: THREE.DoubleSide, depthWrite: false }),
  mask: std({ color: 0x050506, roughness: 0.95, side: THREE.DoubleSide }),
  // Parts.
  servo: std({ color: 0x1a1c20, roughness: 0.55 }),
  horn: std({ color: 0xc9cdd2, roughness: 0.35, metalness: 0.8 }),
  bracket: std({ color: 0x9ea4ab, roughness: 0.4, metalness: 0.7 }),
  blackSteel: std({ color: 0x2a2c30, roughness: 0.45, metalness: 0.6 }),        // the NEMA brackets, powder-coated
  zinc: std({ color: 0xc8b97a, roughness: 0.35, metalness: 0.8 }),               // the L brackets, bichromated
  stepper: std({ color: 0x24262b, roughness: 0.6 }),
  steel: std({ color: 0xd6d9dd, roughness: 0.25, metalness: 0.9 }),
  pulley: std({ color: 0xb7bcc3, roughness: 0.4, metalness: 0.8 }),
  belt: std({ color: 0x111214, roughness: 0.9 }),
  tyre: std({ color: 0x17181b, roughness: 0.95 }),
  rim: std({ color: 0x3a3d43, roughness: 0.5, metalness: 0.4 }),
  hub: std({ color: 0xb04a2e, roughness: 0.45, metalness: 0.6 }),
  pcbGreen: std({ color: 0x1b6b3e, roughness: 0.6 }),
  pcbBlue: std({ color: 0x1d4f8c, roughness: 0.6 }),
  pcbRed: std({ color: 0x8c2222, roughness: 0.6 }),
  chip: std({ color: 0x151618, roughness: 0.5 }),
  pins: std({ color: 0xd8b84a, roughness: 0.4, metalness: 0.8 }),
  header: std({ color: 0x0f0f10, roughness: 0.7 }),
  port: std({ color: 0x9aa0a6, roughness: 0.4, metalness: 0.8 }),
  heatsink: std({ color: 0x3f6fb5, roughness: 0.5, metalness: 0.6 }),
  // Connectors: a plug's metal shell, its moulded body, a pin's gold, the
  // cream nylon of a JST and the black of a servo plug.
  shell: std({ color: 0xc9cdd2, roughness: 0.28, metalness: 0.9 }),
  overmold: std({ color: 0x141517, roughness: 0.6 }),
  gold: std({ color: 0xd4b15a, roughness: 0.3, metalness: 0.9 }),
  nylon: std({ color: 0xece5d2, roughness: 0.65 }),
  pinHole: std({ color: 0x050505, roughness: 0.9 }),
  aluminium: std({ color: 0xb7bcc2, roughness: 0.35, metalness: 0.85 }),
  plateAlu: std({ color: 0x9ba1a8, roughness: 0.5, metalness: 0.7 }),           // the legs' plates and the hips': brushed
  bank: std({ color: 0x33363c, roughness: 0.6, metalness: 0.2 }),
  pc: std({ color: 0x2a2c30, roughness: 0.55, metalness: 0.3 }),
  // The eyes: the PET bottle cap wrapped in black electrical tape, the foam
  // tape that sticks it to the acrylic, and the baking-paper diffuser. The
  // LEDs and the light they throw through the face have a material each
  // (EYE_LEDS, below).
  eyeCap: std({ color: 0x0c0d0f, roughness: 0.55, metalness: 0.02, side: THREE.DoubleSide }),   // the taped cap
  foam: std({ color: 0x1b1c1e, roughness: 1 }),
  frost: new THREE.MeshStandardMaterial({ color: 0xdfe4e8, roughness: 0.9, transparent: true, opacity: 0.1, depthWrite: false }),
  // The printed eyes: black PETG, and a translucent white PETG diffuser.
  eyeCup: std({ color: 0x141518, roughness: 0.6, metalness: 0, side: THREE.DoubleSide }),
  eyeDiffuser: new THREE.MeshStandardMaterial({ color: 0xeef1f3, roughness: 0.75, transparent: true, opacity: 0.82, side: THREE.DoubleSide }),
  screen: new THREE.MeshStandardMaterial({ color: 0x0c1a2a, emissive: 0x2f7fd8, emissiveIntensity: 0.55, roughness: 0.2 }),
  lens: std({ color: 0x0a0a0c, roughness: 0.2, metalness: 0.3 }),
  led: new THREE.MeshStandardMaterial({ color: 0xfff4d6, emissive: 0xffe9b0, emissiveIntensity: 0.9, roughness: 0.3 }),
  cableRed: std({ color: 0xc8322b, roughness: 0.7 }),
  cableBlack: std({ color: 0x1a1a1d, roughness: 0.7 }),
  cableYellow: std({ color: 0xd9b23a, roughness: 0.7 }),
  cableWhite: std({ color: 0xe6e6e0, roughness: 0.7 }),
  cableBlue: std({ color: 0x2f62b8, roughness: 0.7 }),
  cableGreen: std({ color: 0x2f9a4c, roughness: 0.7 }),
  cableBrown: std({ color: 0x6b3f22, roughness: 0.7 }),
  cableOrange: std({ color: 0xe0782a, roughness: 0.7 }),
  cap: std({ color: 0x23356b, roughness: 0.5, metalness: 0.2 }),
  capTop: std({ color: 0xc7ccd2, roughness: 0.3, metalness: 0.8 }),
  rocker: std({ color: 0xb8231d, roughness: 0.5 }),
  fuse: new THREE.MeshStandardMaterial({ color: 0xe8e2c8, roughness: 0.2, transparent: true, opacity: 0.6 }),
  rubber: std({ color: 0x18191b, roughness: 0.95 }),                             // the nose rest
  // The head's box: matte black ABS.
  abs: std({ color: 0x26282b, roughness: 0.82, metalness: 0.02, side: THREE.DoubleSide }),
  // The adult sunglasses: a glossy frame and dark tinted lenses.
  glassesFrame: std({ color: 0x1d3f8f, roughness: 0.35, metalness: 0.05 }),
  glassesLens: new THREE.MeshPhysicalMaterial({ color: 0x111418, roughness: 0.05, metalness: 0.1, clearcoat: 1, transparent: true, opacity: 0.72, depthWrite: false, side: THREE.DoubleSide }),
  // The bank's lamp and its beam through the smoked front: what the lamp
  // switch (setLamp) turns on and off.
  lamp: new THREE.MeshStandardMaterial({ color: 0xe9e4d6, emissive: 0xffe9b0, emissiveIntensity: 0, roughness: 0.3 }),
  beam: new THREE.MeshBasicMaterial({ color: 0xffe9b0, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }),
};

// The lamp switch. In the build it is the bank's own button, by hand; here it
// lights the lamp and the beam, and the spotlight the module
// carries (see cubeModule).
const lampLights = [];
export function setLamp(on) {
  MATS.lamp.emissiveIntensity = on ? 1.6 : 0;
  MATS.beam.opacity = on ? 0.10 : 0;
  for (const l of lampLights) l.visible = on;
}
MATS.acrylic.userData.baseOpacity = 0.86;
MATS.clear.userData.baseOpacity = 0.5;
export const CASE_MATS = [MATS.plate, MATS.clear, MATS.holder, MATS.acrylic, MATS.mask, MATS.abs];

// The eyes' LEDs, one pair of materials each (left eye 0-6, right eye 7-13,
// 0 the centre of each): the lit 5050 window, and the soft disc of light it
// throws through the sanded acrylic (a radial gradient, added to the face).
// Their colours are written in place every frame by paintEyeLed; nothing is
// allocated.
const GLOW_MAP = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.45, 'rgba(255,255,255,0.55)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
})();
export const EYE_LEDS = Array.from({ length: 14 }, () => ({
  lit: new THREE.MeshStandardMaterial({ color: 0x8e8e86, emissive: 0x000000, emissiveIntensity: 2.2, roughness: 0.3 }),
  glow: new THREE.MeshBasicMaterial({ map: GLOW_MAP, color: 0x000000, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
  soft: new THREE.MeshBasicMaterial({ map: GLOW_MAP, color: 0x000000, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
}));
// What holds and softens the eyes' light: 'cap', the taped bottle cap and its
// baking paper (what the build guide makes), or 'printed', the cup and diffuser
// of print/. `apart`, 0 to 1, slides the printed one out of the face to look at.
// Drawing only: the physics keeps the caps' mass. RobotView.setEyes changes it.
export const EYES = { kind: 'cap', apart: 0 };
// How much of the light the face lets out: all of it, until the case goes
// see-through (then the discs fade, and the LEDs inside show).
export const EYE_GLOW = { gain: 0.6 };
export function paintEyeLed(i, r, g, b) {
  const { lit, glow, soft } = EYE_LEDS[i], m = Math.max(r, g, b);
  lit.emissive.setRGB(0.65 * r + 0.35 * m, 0.65 * g + 0.35 * m, 0.65 * b + 0.35 * m);
  glow.color.setRGB(r * EYE_GLOW.gain, g * EYE_GLOW.gain, b * EYE_GLOW.gain);
  const s = EYE_GLOW.gain * 0.13;                  // wide discs overlap more: the same light, spread
  soft.color.setRGB(r * s, g * s, b * s);
}
// A rounded rectangle as a THREE.Shape, centred, with per-corner radii
// [bottom-left, bottom-right, top-right, top-left].
function roundRect(w, h, [bl, br, tr, tl], shape = new THREE.Shape()) {
  shape.moveTo(-w / 2 + bl, -h / 2);
  shape.lineTo(w / 2 - br, -h / 2); if (br) shape.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + br);
  shape.lineTo(w / 2, h / 2 - tr); if (tr) shape.quadraticCurveTo(w / 2, h / 2, w / 2 - tr, h / 2);
  shape.lineTo(-w / 2 + tl, h / 2); if (tl) shape.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - tl);
  shape.lineTo(-w / 2, -h / 2 + bl); if (bl) shape.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + bl, -h / 2);
  return shape;
}

// --------------------------------------------------------------- helpers
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const AX = { x: new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), -Math.PI / 2), y: new THREE.Quaternion(), z: new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI / 2) };

// The build step a mesh belongs to (see build.js): each builder starts with
// its link's name and switches with part() where one link holds several
// steps' worth of parts — the wheel module above all. Within a part, item()
// names the physical thing (the ESP32, the TMC2208s): what the step's parts
// list shows, one line each, and lights when hovered. Untagged, a mesh's
// item is its part.
let PART = null, ITEM = null;
const part = (id) => { PART = id; ITEM = null; };
const item = (id) => { ITEM = id; };
// Links that are one item in two places.
const LINK_ITEMS = {
  motor_left_link: 'steppers', motor_right_link: 'steppers', wheel_left_link: 'wheels', wheel_right_link: 'wheels',
  ballast_left_link: 'ballast', ballast_right_link: 'ballast', lift_arm_link: 'upper-arms', lift_forearm_link: 'forearms',
  lift_plate_link: 'crossbar', imu_link: 'mpu6050', mcu_link: 'perfboard',
};

function add(parent, geo, mat, pos, quat) {
  const m = new THREE.Mesh(geo, mat);
  m.userData.part = PART;
  m.userData.item = ITEM;
  m.castShadow = true; m.receiveShadow = true;
  if (pos) m.position.copy(pos);
  if (quat) m.quaternion.copy(quat);
  parent.add(m);
  return m;
}
const box = (parent, size, mat, pos, quat) => add(parent, new THREE.BoxGeometry(...size), mat, pos, quat);
const rbox = (parent, size, r, mat, pos, quat) => add(parent, new RoundedBoxGeometry(size[0], size[1], size[2], 3, r), mat, pos, quat);
// A cylinder along a link axis.
const cyl = (parent, r, len, axis, mat, pos, seg = 32, r2 = r) => add(parent, new THREE.CylinderGeometry(r2, r, len, seg), mat, pos, AX[axis]);
const ring = (parent, r, tube, axis, mat, pos) => add(parent, new THREE.TorusGeometry(r, tube, 8, 32), mat, pos, axis === 'y' ? AX.z : axis === 'x' ? AX.x.clone().multiply(AX.z) : new THREE.Quaternion());

// A transform group for a part drawn in a rotated sub-frame (the leg plates).
function frame(parent, pos, rpy) {
  const g = new THREE.Group();
  g.position.copy(pos);
  g.quaternion.copy(quatFromRPY(rpy));
  parent.add(g);
  return g;
}

// A standard-size servo (DS3235 / MG996R class): 40 x 20 x 40.5 mm body, ears, a 25T horn disc on the
// output. Drawn with the output shaft along the local +y of `g`.
function servo(g, pos, { shaftDir = 1, horn = true } = {}) {
  const s = new THREE.Group(); s.position.copy(pos); g.add(s);
  rbox(s, [0.040, 0.020, 0.0405], 0.0015, MATS.servo);
  box(s, [0.054, 0.003, 0.010], MATS.servo, V(0, 0, 0.012));            // mounting ears
  const y = shaftDir * 0.010;
  cyl(s, 0.0065, 0.004, 'y', MATS.servo, V(0.010, y + shaftDir * 0.002, 0.012));   // output boss
  cyl(s, 0.003, 0.006, 'y', MATS.steel, V(0.010, y + shaftDir * 0.006, 0.012));    // spline
  if (horn) cyl(s, 0.012, 0.0025, 'y', MATS.horn, V(0.010, y + shaftDir * 0.0095, 0.012));
  return s;
}

// A servo drawn the way it is built: its output shaft out of the top face,
// along local +z, at `pos`, the top face at z = 0. L along x (the shaft
// `fromEnd` from the -x end), W along y, H the case below the top; the
// mounting ears on the L ends at `ear` above the bottom; the boss and spline
// above the top, `boss` tall. Used for the neck's two (an MG996R, an MG90S);
// the older servo() above stands for the arm servos.
const SERVO_DIMS = {
  mg996r: { L: 0.0407, W: 0.0197, H: 0.037, fromEnd: 0.010, ear: 0.0275, span: 0.054, boss: 0.0059, bossR: 0.0065 },
  mg90s: { L: 0.0228, W: 0.0122, H: 0.0227, fromEnd: 0.006, ear: 0.015, span: 0.0322, boss: 0.0058, bossR: 0.0055 },
};
function servoUp(g, pos, quat, d, { horn = 0 } = {}) {
  const s = new THREE.Group(); s.position.copy(pos); if (quat) s.quaternion.copy(quat); g.add(s);
  const cx = d.L / 2 - d.fromEnd;
  rbox(s, [d.L, d.W, d.H], 0.001, MATS.servo, V(cx, 0, -d.H / 2));
  box(s, [d.span, d.W, 0.0025], MATS.servo, V(cx, 0, -d.H + d.ear + 0.00125));            // the ears
  cyl(s, d.bossR, d.boss * 0.6, 'z', MATS.servo, V(0, 0, d.boss * 0.3));                    // the gear tower's boss
  cyl(s, 0.0025, d.boss * 0.4, 'z', MATS.steel, V(0, 0, d.boss * 0.8));                     // spline
  if (horn) cyl(s, horn, 0.002, 'z', MATS.horn, V(0, 0, d.boss + 0.001), 32);
  return s;
}

// NEMA 17: 42 x 42 x 40 mm, chamfered, round boss and 5 mm shaft along +y
// (the URDF's motor_*_link is axis-aligned with the shin, shaft toward the
// pulley plane between the plates).
function stepper(g, shaftDir = 1) {
  rbox(g, [0.042, 0.040, 0.042], 0.004, MATS.stepper);
  const y = shaftDir * 0.020;
  cyl(g, 0.011, 0.002, 'y', MATS.steel, V(0, y + shaftDir * 0.001, 0));
  cyl(g, 0.0025, 0.018, 'y', MATS.steel, V(0, y + shaftDir * 0.009, 0));           // the shaft, cut from 24 to 18 mm to clear the wall
  for (const [x, z] of [[-0.0155, -0.0155], [0.0155, -0.0155], [-0.0155, 0.0155], [0.0155, 0.0155]]) {
    cyl(g, 0.0017, 0.002, 'y', MATS.chip, V(x, y + shaftDir * 0.0005, z), 12);
  }
  box(g, [0.014, 0.006, 0.010], MATS.cableWhite, V(0, -shaftDir * 0.021, 0.012));    // connector, turned to the top: the IMU is below it
}

// A GT2 belt between two pulleys lying in a plane of constant y: a flat loop
// around the two circles, extruded 6 mm and centred on y. Returns the mesh.
function belt(g, c1, r1, c2, r2, y, width = 0.006) {
  const d = Math.hypot(c2.x - c1.x, c2.z - c1.z);
  const ang = Math.atan2(c2.z - c1.z, c2.x - c1.x);
  const off = Math.asin((r2 - r1) / d);
  const pts = [];
  const arc = (c, r, a0, a1, n) => { for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push(new THREE.Vector2(c.x + r * Math.cos(a), c.z + r * Math.sin(a))); } };
  // tangent points: the belt leaves pulley 1 at ang + π/2 + off and arrives on pulley 2 at the same angle.
  const t1 = ang + Math.PI / 2 + off, t2 = ang - Math.PI / 2 - off;
  arc(c1, r1 + 0.0016, t1, t2 + 2 * Math.PI, 18);
  arc(c2, r2 + 0.0016, t2, t1, 18);
  const outer = new THREE.Shape(pts);
  const inner = [];
  const arcIn = (c, r, a0, a1, n) => { for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; inner.push(new THREE.Vector2(c.x + r * Math.cos(a), c.z + r * Math.sin(a))); } };
  arcIn(c1, r1 + 0.0004, t1, t2 + 2 * Math.PI, 18);
  arcIn(c2, r2 + 0.0004, t2, t1, 18);
  outer.holes.push(new THREE.Path(inner));
  const geo = new THREE.ExtrudeGeometry(outer, { depth: width, bevelEnabled: false });
  // The shape lives in (x, z) drawn as (x, y); rotate so its y becomes link z and its extrusion runs along link y.
  const m = add(g, geo, MATS.belt, V(0, y + width / 2, 0), new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI / 2));
  m.scale.set(1, 1, 1);
  return m;
}

// A pulley with flanges, axis y.
function pulley(g, pos, r, w) {
  cyl(g, r, w, 'y', MATS.pulley, pos);
  cyl(g, r + 0.0015, 0.0008, 'y', MATS.pulley, V(pos.x, pos.y - w / 2, pos.z));
  cyl(g, r + 0.0015, 0.0008, 'y', MATS.pulley, V(pos.x, pos.y + w / 2, pos.z));
}

// A board: its top textured (traces, pads, vias, silkscreen, label — or a
// perfboard's grid), its edges the FR4. Headers are real strips of pins;
// chips carry their marking: [x, y, w, d, label].
function pcb(g, size, mat, pos, { headers = [], chips = [], usb = null, label = '', perf = false, headerEdge = 'none' } = {}) {
  const color = mat.color.getHex();
  const map = perf ? perfTexture(color, size) : boardTexture(color, size, label, { headerEdge });
  box(g, [size[0], size[1], 0.0016], faceMaterials(mat, map), pos);
  for (const [x, y, n, along] of headers) header(g, V(pos.x + x, pos.y + y, pos.z + 0.0008), n, along);
  for (const [x, y, w, d, text = ''] of chips) chip(g, [w, d, 0.0015], V(pos.x + x, pos.y + y, pos.z + 0.0016), text);
  if (usb) box(g, [0.012, 0.016, 0.011], MATS.port, V(pos.x + usb[0], pos.y + usb[1], pos.z + 0.0063));
}

// A chip: black epoxy, its part number on top.
function chip(g, size, pos, label = '', face = 'z') {
  return box(g, size, label ? faceMaterials(MATS.chip, chipTexture(label, size.filter((_, i) => i !== { x: 0, y: 1, z: 2 }[face])), face) : MATS.chip, pos);
}

// A strip of n pin headers along x or y, standing on z: the black plastic
// base and a gold pin through each.
function header(g, pos, n, along = 'x', { pin = 0.006 } = {}) {
  const len = n * 0.00254, ax = along === 'x';
  box(g, ax ? [len, 0.0025, 0.0025] : [0.0025, len, 0.0025], MATS.header, V(pos.x, pos.y, pos.z + 0.00125));
  for (let i = 0; i < n; i++) {
    const o = (i - (n - 1) / 2) * 0.00254;
    box(g, [0.00064, 0.00064, pin], MATS.gold, V(pos.x + (ax ? o : 0), pos.y + (ax ? 0 : o), pos.z + 0.0025 + pin / 2 - 0.0005));
  }
}

// A board that plugs in: a female header of n pins soldered to the board
// below (top at pos.z + 8.5 mm, a square entry per pin), and on it the
// plugged board's own male strip, its 2.5 mm plastic spacer. The plugged
// board's underside sits at pos.z + SOCKET_H + SPACER.
const SOCKET_H = 0.0085, SPACER = 0.0025;
function socket(g, pos, n, along = 'x') {
  const len = n * 0.00254, ax = along === 'x';
  const size = ax ? [len, 0.0025, SOCKET_H] : [0.0025, len, SOCKET_H];
  const map = ax ? socketTexture(n) : socketTexture(n).clone();   // a turned copy: the cached one is shared
  if (!ax) { map.center.set(0.5, 0.5); map.rotation = Math.PI / 2; }
  box(g, size, faceMaterials(MATS.header, map, 'z', { roughness: 0.7 }), V(pos.x, pos.y, pos.z + SOCKET_H / 2));
  box(g, ax ? [len, 0.0025, SPACER] : [0.0025, len, SPACER], MATS.header, V(pos.x, pos.y, pos.z + SOCKET_H + SPACER / 2));
}

// A screw terminal block of n ways along y, the wire entries facing -x:
// its body, a slotted screw on top and an opening for each way.
function terminal(g, pos, n, mat = MATS.cableBlue) {
  const len = n * 0.005;
  box(g, [0.007, len, 0.010], mat, pos);
  for (let i = 0; i < n; i++) {
    const y = pos.y + (i - (n - 1) / 2) * 0.005;
    cyl(g, 0.0015, 0.0008, 'z', MATS.steel, V(pos.x, y, pos.z + 0.0052), 12);
    box(g, [0.0024, 0.0004, 0.0003], MATS.pinHole, V(pos.x, y, pos.z + 0.0057));
    box(g, [0.0006, 0.0028, 0.0028], MATS.pinHole, V(pos.x - 0.0035, y, pos.z - 0.001));
  }
}

// A finned heatsink: a base and fins along y.
function finnedHeatsink(g, size, pos, mat = MATS.heatsink, fins = 5) {
  const [w, d, h] = size, base = 0.0012, ft = Math.min(0.0009, w / (fins * 2.2));
  box(g, [w, d, base], mat, V(pos.x, pos.y, pos.z - h / 2 + base / 2));
  for (let i = 0; i < fins; i++) box(g, [ft, d, h - base], mat, V(pos.x - w / 2 + ft / 2 + i * (w - ft) / (fins - 1), pos.y, pos.z + base / 2));
}

// The XL4016 converter (66 x 47 x 25 mm), its board in the frame's x-y plane.
function xl4016(f) {
  pcb(f, [0.047, 0.066], MATS.pcbBlue, V(0, 0, 0), { label: 'XL4016 DC-DC 8A' });
  finnedHeatsink(f, [0.022, 0.022, 0.018], V(0.004, -0.014, 0.010), MATS.aluminium, 7);   // heatsink over the XL4016
  ring(f, 0.0075, 0.0035, 'z', MATS.copper ??= std({ color: 0xb0662e, roughness: 0.35, metalness: 0.8 }), V(-0.008, 0.014, 0.0045));   // the toroid inductor, wound
  cyl(f, 0.0045, 0.006, 'z', MATS.nylon, V(-0.008, 0.014, 0.004), 16);
  for (const y of [0.004, 0.026]) cyl(f, 0.005, 0.016, 'z', MATS.cap, V(-0.012, y, 0.009), 16);
  for (const y of [-0.026, 0.026]) box(f, [0.008, 0.010, 0.010], MATS.cableBlue, V(0.018, y, 0.006));   // terminals
  for (const y of [-0.002, 0.008]) box(f, [0.004, 0.010, 0.010], MATS.cableBlue, V(0.012, y, 0.005));  // trimpots
}

// What the legs' drawing (legs.js) needs of this file.
const kit = () => ({ add, chip, box, rbox, cyl, ring, frame, servoUp, SERVO_DIMS, stepper, belt, pulley, pcb, header, terminal, finnedHeatsink, xl4016, WHEEL_HUB, MATS, part, item });

// ------------------------------------------------------------ the parts
// Each builder fills a group expressed in that link's frame
// (urdf/two_cube_robot.urdf, and its legged variant).
const onLegs = (m) => !!m.joints.hip_left;
const twoArms = (m) => !!m.joints.shoulder_yaw_left;         // v3 (arms-v3.js)
const PARTS = {
  base_link: cubeModule,
  powerbank_link(g, link) {
    // A Powerkit-style station standing up: the round lamp on the face, the
    // top split into the torch, display and buttons (front) and the ports
    // (back). Ports in the bank's frame — the cables plug into the same spots.
    const s = link.visuals[0].geometry.size, top = s[2] / 2;
    rbox(g, s, 0.008, MATS.bank);
    cyl(g, 0.022, 0.002, 'x', MATS.lamp, V(s[0] / 2 + 0.001, 0, s[2] * 0.15), 40);      // the lamp
    cyl(g, 0.024, 0.0015, 'x', MATS.steel, V(s[0] / 2 + 0.0003, 0, s[2] * 0.15), 40);
    box(g, [0.034, s[1] - 0.008, 0.0015], MATS.chip, V(s[0] / 2 - 0.022, 0, top + 0.0005));   // the front panel
    cyl(g, 0.008, 0.002, 'z', MATS.lens, V(0.024, 0.024, top + 0.001), 24);             // torch
    box(g, [0.020, 0.026, 0.001], MATS.screen, V(0.022, -0.006, top + 0.0015));         // display
    for (const y of [-0.024, -0.033]) cyl(g, 0.0035, 0.002, 'z', MATS.port, V(0.022, y, top + 0.001), 16);   // buttons
    // The round buttons the leather strap hangs from, high on each side face:
    // the strap comes off for the robot, these stay.
    for (const sy of [1, -1]) {
      cyl(g, 0.011, 0.005, 'y', MATS.chip, V(0, sy * (s[1] / 2 + 0.0025), top - 0.036), 32);
      cyl(g, 0.007, 0.0015, 'y', MATS.port, V(0, sy * (s[1] / 2 + 0.0052), top - 0.036), 24);
    }
    for (const y of BANK_PORTS.usbA) box(g, [0.006, 0.013, 0.002], MATS.port, V(BANK_PORTS.x, y, top + 0.0005));
    for (const y of BANK_PORTS.usbC) box(g, [0.004, 0.009, 0.002], MATS.port, V(BANK_PORTS.x, y, top + 0.0005));
  },
  mcu_link(g) {
    // One 80 x 60 mm perfboard: the ESP32-S3 DevKitC-1 (63 x 28 mm) on its
    // headers, two TMC2208 v1.2 (15 x 20 mm) under heatsinks, an MP1584
    // (22 x 17 mm) making the ESP32's 5 V from the 20 V bus, the 20 V and
    // 6 V screw terminals, the IMU's header, and the five servos' 3-pin
    // headers (neck tilt, shoulder, elbow, crossbar, neck pan). The eyes are not its: the
    // ESP32-CAM in the head drives them.
    pcb(g, [0.080, 0.060], MATS.pcbGreen, V(0, 0, PERF_TOP - 0.0008), { perf: true });    // perfboard
    // The DevKitC and both drivers plug in: female headers soldered to the
    // perfboard, each board's male pins in them, so a dead one swaps out.
    const seated = PERF_TOP + SOCKET_H + SPACER + 0.0008;                                  // a plugged board's centre
    item('esp32');
    {
      // the DevKitC: its black board on two rows of 22 pins; the WROOM module
      // across it, antenna end flush with the board's end and the rest under
      // a shield can; two USB-Cs at the other end; BOOT and RESET; the regulator
      const bp = V(-0.004, -0.014, seated);
      for (const sy of [-1, 1]) socket(g, V(bp.x, bp.y + sy * 0.01273, PERF_TOP), 22, 'x');
      pcb(g, [0.063, 0.028], MATS.pcbBlack ??= std({ color: 0x1a1c20, roughness: 0.6 }), bp, { label: 'ESP32-S3-DevKitC-1', headerEdge: 'topbottom' });
      const mx = bp.x + 0.0315 - 0.01275;                                                  // the module's centre
      box(g, [0.0255, 0.018, 0.0008], faceMaterials(MATS.pcbBlack, boardTexture(0x1c2a4a, [0.0255, 0.018], '')), V(mx, bp.y, bp.z + 0.0012));
      box(g, [0.0175, 0.0172, 0.0024], faceMaterials(MATS.aluminium, shieldTexture('ESP32-S3-WROOM-1\nN16R8\nESPRESSIF', [0.0175, 0.0172])), V(mx - 0.004, bp.y, bp.z + 0.0028));
      for (const y of [-0.006, 0.006]) box(g, [0.007, 0.009, 0.0032], MATS.shell, V(bp.x - 0.0295, bp.y + y, bp.z + 0.0024));   // its two USB-Cs
      for (const y of [-0.008, 0.008]) { box(g, [0.004, 0.003, 0.0014], MATS.chip, V(bp.x - 0.020, bp.y + y, bp.z + 0.0015)); cyl(g, 0.0008, 0.0006, 'z', MATS.steel, V(bp.x - 0.020, bp.y + y, bp.z + 0.0025), 10); }
      chip(g, [0.004, 0.0035, 0.0012], V(bp.x - 0.012, bp.y + 0.004, bp.z + 0.0014), 'AMS\n1117');
    }
    item('tmc2208');
    for (const x of DRIVERS) {
      // a StepStick: two rows of 8 pins down its long sides, the heatsink on
      // the thermal pad over the chip, the current-setting trimpot
      for (const sx of [-1, 1]) socket(g, V(x + sx * 0.00635, 0.017, PERF_TOP), 8, 'y');
      pcb(g, [0.0152, 0.0203], MATS.pcbPurple ??= std({ color: 0x4b2a7a, roughness: 0.6 }), V(x, 0.017, seated), { label: 'TMC2208', headerEdge: 'leftright' });
      finnedHeatsink(g, [0.009, 0.009, 0.006], V(x, 0.0155, seated + 0.0008 + 0.003));
      box(g, [0.003, 0.003, 0.0015], MATS.nylon, V(x + 0.002, 0.0245, seated + 0.0016));       // trimpot
      box(g, [0.0018, 0.0004, 0.0002], MATS.pinHole, V(x + 0.002, 0.0245, seated + 0.0024));
      header(g, V(x, 0.029, PERF_TOP), 4, 'x');                                             // motor header
    }
    item('mp1584');
    pcb(g, [0.022, 0.017], MATS.pcbBlue, V(0.022, 0.018, -0.007), { chips: [[0.004, -0.003, 0.004, 0.003, 'MP1584']], label: 'MINI-360' });
    box(g, [0.006, 0.006, 0.003], MATS.chip, V(0.017, 0.022, -0.0047));                    // its inductor
    item('terminals');
    terminal(g, V(-0.036, 0.017, PERF_TOP + 0.005), 2);                                     // 20 V
    terminal(g, V(0.036, 0.004, PERF_TOP + 0.005), 2);                                      // 6 V
    item('headers');
    for (const y of SERVO_HEADERS) header(g, V(0.035, y, PERF_TOP), 3, 'x');
    header(g, V(-0.038, IMU_HEADER_Y, PERF_TOP), 4, 'y');                                    // IMU (3.3 V, GND, SDA, SCL)
  },
  imu_link(g, link) {
    const s = link.visuals[0].geometry.size;
    pcb(g, [s[0], s[1]], MATS.pcbBlue, V(0, 0, 0), { chips: [[0.002, 0, 0.004, 0.004, 'MPU\n6050']], headers: [[-0.008, 0, 8, 'y']], label: 'GY-521' });
    item('imu-standoffs');
    for (const [x, y] of [[0.008, 0.006], [0.008, -0.006], [-0.008, 0.006], [-0.008, -0.006]]) cyl(g, 0.0015, 0.010, 'z', MATS.steel, V(x, y, -0.006), 8);   // standoffs
  },
  mini_pc_link(g, link) {
    // Flat over the head's floor, ports on its back end: USB-C power, two
    // USB-A, 3.5 mm P2 audio out, HDMI. A vent grille on top, under the head's vent holes.
    const s = link.visuals[0].geometry.size;
    rbox(g, s, 0.003, MATS.pc);
    const x = -s[0] / 2 - 0.0005;
    box(g, [0.002, 0.009, 0.0035], MATS.port, V(x, PC_PORTS.usbC, 0));
    for (const y of PC_PORTS.usbA) box(g, [0.002, 0.013, 0.006], MATS.port, V(x, y, 0));
    cyl(g, 0.0028, 0.002, 'x', MATS.port, V(x, PC_PORTS.p2, 0), 14);                     // 3.5 mm P2 audio out
    box(g, [0.002, 0.015, 0.006], MATS.port, V(x, -0.040, 0));                          // HDMI
    for (let i = 0; i < 6; i++) box(g, [0.002, 0.060, 0.0006], MATS.chip, V(-0.015 + i * 0.006, 0, s[2] / 2 + 0.0002));
  },
  neck_link: cubeNeck,
  head_link: cubeHead,
  eye_left_link: eye,
  eye_right_link: eye,
  esp32cam_link: esp32Cam,
  ov5640_link: ov5640,
  head_board_link: headBoard,
  speaker_left_link: earSpeaker,
  speaker_right_link: earSpeaker,
  lift_arm_link(g, link, m) {
    // Upper arms outside the head, cut from 3/4" x 1/8" aluminium flat bar
    // (19 x 3.2 mm), each held to the end of the 1/2" tube by a printed hub
    // that straddles the elbow's pulley: the 8 mm shaft runs on inside the
    // tube, on a 608 in the hub, out to its 20T pulley, and the hub's two
    // straps leave the belt's path free along the arm. Drawn in the arm's
    // frame (z along the arm): pulleys are round, so the belt looks the same
    // at any angle. Inside the module the tube is in two pieces, joined by a
    // printed yoke where the elbow servo's horn grips the shaft.
    const L = m.joints.lift_elbow.origin.xyz[2], y = LIFT_GEO.armY, H = ARM_HUB;
    for (const sy of [1, -1]) {
      rbox(g, [0.019, 0.0032, L + 0.020], 0.0016, MATS.bracket, V(0, sy * y, L / 2));
      part('arm-drive'); item('arm-hubs');
      cyl(g, H.r, H.body[1] - H.body[0], 'y', MATS.lid, V(0, sy * (H.body[0] + H.body[1]) / 2, 0), 24);   // the hub: tube socket, then the 608
      for (const x of [-0.01325, 0.01325]) box(g, [0.0035, H.plate[0] - H.body[1], 0.014], MATS.lid, V(x, sy * (H.body[1] + H.plate[0]) / 2, 0));   // straps past the 20T
      box(g, [0.030, H.plate[1] - H.plate[0], 0.014], MATS.lid, V(0, sy * (H.plate[0] + H.plate[1]) / 2, 0));   // the plate the bar bolts to
      item('tube');
      const t0 = LIFT_GEO.wall + 0.0035, t1 = H.body[0] + H.socket;
      cyl(g, 0.00635, t1 - t0, 'y', MATS.rim, V(0, sy * (t0 + t1) / 2, 0), 16);       // the 1/2" tube, into the hub's socket
      part('lift_arm_link'); item('arm-pulleys');
      const yb = sy * H.belt;
      pulley(g, V(0, yb, 0), 0.0064, 0.005);
      item('belts-300');
      belt(g, { x: 0, z: 0 }, 0.0064, { x: 0, z: L }, 0.0064, yb, 0.005);
      item('elbow-pins');
      const p0 = H.belt - 0.0035, p1 = y + 0.00725;
      cyl(g, 0.0045, p1 - p0, 'y', MATS.steel, V(0, sy * (p0 + p1) / 2, L), 12);
      item('upper-arms');        // elbow pin: through the pulley, the bar and the forearm, clear of the head
    }
    part('arm-drive'); item('shaft-8');
    cyl(g, 0.004, 2 * (H.belt + 0.004), 'y', MATS.steel, V(0, 0, 0), 16);               // the 8 mm shaft (the elbow's)
    // Inside the module: the tube's two pieces, the shoulder's pulley on one,
    // the elbow's on the shaft in the gap between them, and the yoke that
    // joins the pieces arching over the gap on the arms' side — so it sweeps
    // the upper half, never through the belts that run down to the servos.
    const W = LIFT_GEO.wall, D = ARM_DRIVE, gap = D.gap, yr = D.r + 0.0065;
    item('tube');
    for (const [a, b] of [[-W, gap[0]], [gap[1], W]]) cyl(g, 0.00635, b - a, 'y', MATS.rim, V(0, (a + b) / 2, 0), 16);
    item('drive-pulleys');
    pulley(g, V(0, D.shoulderY, 0), D.r, 0.008);
    pulley(g, V(0, D.elbowY, 0), D.r, 0.008);
    item('yoke');
    box(g, [0.006, gap[1] - gap[0] + 0.012, 0.006], MATS.lid, V(0, (gap[0] + gap[1]) / 2, yr));
    for (const yy of gap) box(g, [0.006, 0.006, yr - 0.006], MATS.lid, V(0, yy + (yy === gap[0] ? -0.003 : 0.003), (yr + 0.006) / 2));
  },
  lift_forearm_link(g, link, m) {
    // Forearms on the elbow pins, outside the upper arms, flat bar like them;
    // the elbow's driven pulley at the pin. At the far end of the left one,
    // the MG90S that keeps the crossbar level.
    const L = m.joints.lift_plate.origin.xyz[2], y = LIFT_GEO.armY + 0.005;
    for (const sy of [1, -1]) {
      rbox(g, [0.019, 0.0032, L + 0.018], 0.0016, MATS.bracket, V(0, sy * y, L / 2));
      cyl(g, 0.008, 0.005, 'y', MATS.steel, V(0, sy * (y + 0.003), 0), 16);            // elbow boss
      item('forearm-pulleys');
      pulley(g, V(0, sy * ARM_HUB.belt, 0), 0.0064, 0.005);                             // driven by the belt
      item('forearms');
    }
    // The bar's right end turns on an M4 x 20 through the right forearm,
    // threaded into the bar; its head outside, on a nylon washer.
    item('plate-pins');
    cyl(g, 0.002, 0.018, 'y', MATS.steel, V(0, -(y - 0.0055), L), 12);
    cyl(g, 0.0035, 0.0028, 'y', MATS.steel, V(0, -(y + 0.0016 + 0.0019), L), 6);
    // The MG90S on the left forearm's outside, its gear tower through the
    // forearm and its shaft on the bar's axis: the horn screws to the bar's
    // paddle (print/crossbar.stl). Its ears stand 6.5 mm off the forearm on
    // two M2 standoffs.
    item('mg90s');
    const D = SERVO_DIMS.mg90s, earZ = -D.H + D.ear + 0.00125, cx = D.L / 2 - D.fromEnd;
    const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(0, 0, -1), V(1, 0, 0), V(0, -1, 0)));
    servoUp(g, V(0, y + 0.0016, L), q, D);
    for (const dx of [-0.0138, 0.0138]) cyl(g, 0.0018, -earZ - 0.0012, 'y', MATS.steel, V(0, y + 0.0016 + (-earZ - 0.0012) / 2, L - (cx + dx)), 6);
  },
  lift_plate_link(g, link) {
    // The crossbar between the forearm ends (print/crossbar.stl), drawn level,
    // in a frame turned back by the geometry's turn (see the URDF), the pivot
    // at its origin on the bar's back top edge: the bar 6 x 12 behind and
    // under it, a boss round the pivot at the right end for the M4, a paddle
    // up at the left end for the MG90S's horn, and two small hooks screwed
    // to its front face (print/crossbar-hook.stl).
    const C = CROSSBAR_GEO, yr = -C.right, yl = C.left;
    g = frame(g, V(0, 0, 0), link.visuals[0].origin.rpy);
    item('crossbar');
    rbox(g, [0.006, yl - yr, 0.012], 0.001, MATS.holder, V(0.003, (yl + yr) / 2, -0.006));
    box(g, [0.011, 0.008, 0.017], MATS.holder, V(0.0005, yr + 0.004, -0.0035));         // the right end's boss
    cyl(g, 0.00675, 0.006, 'y', MATS.holder, V(0, yl - 0.003, 0), 24);                   // the paddle
    cyl(g, 0.0053, 0.006, 'y', MATS.holder, V(0, yl - 0.003, 0.015), 24);
    box(g, [0.0106, 0.006, 0.015], MATS.holder, V(0, yl - 0.003, 0.0075));
    box(g, [0.0055, 0.0016, 0.016], MATS.horn, V(0, yl - 0.0012, 0.0075));               // the horn, in the paddle's pocket
    cyl(g, 0.0035, C.gap - 0.0004, 'y', MATS.horn, V(0, yl + C.gap / 2, 0), 16);        // its hub, on the spline
    for (const sy of [1, -1]) {
      const hy = sy * C.hookY;
      box(g, [0.003, 0.006, 0.012], MATS.holder, V(0.0075, hy, -0.006));                  // plate, on the bar's face
      box(g, [0.004, 0.006, 0.016], MATS.holder, V(0.008, hy, -0.020));                    // drop
      box(g, [0.010, 0.006, 0.004], MATS.holder, V(0.011, hy, -0.026));                    // foot
      box(g, [0.003, 0.006, 0.008], MATS.holder, V(0.0145, hy, -0.024));                   // tip, turned up
    }
  },
  ballast_left_link: ballast,
  ballast_right_link: ballast,
  // On legs the motors hang outside the shin, shafts inward.
  motor_left_link(g, link, m) { stepper(g, onLegs(m) ? -1 : 1); },
  motor_right_link(g, link, m) { stepper(g, onLegs(m) ? 1 : -1); },
  thigh_left(g, link, m) { legs.thigh(kit(), g, link, m); },
  thigh_right(g, link, m) { legs.thigh(kit(), g, link, m); },
  shin_left(g, link) { legs.shin(kit(), g, link); },
  shin_right(g, link) { legs.shin(kit(), g, link); },
  ...Object.fromEntries(['left', 'right'].flatMap((s) => [
    [`shoulder_${s}`, armsV3.shoulder], [`upper_arm_${s}`, armsV3.upperArm], [`forearm_${s}`, armsV3.forearm],
    [`hand_${s}`, armsV3.hand], [`jaw_a_link_${s}`, armsV3.jaw], [`jaw_b_link_${s}`, armsV3.jaw],
  ]).map(([name, draw]) => [name, (g, link, m) => draw(kit(), g, link, m)])),
  wheel_left_link(g, link) { wheel(g, link, 1); },
  wheel_right_link(g, link) { wheel(g, link, -1); },
};

// Where the connectors are, shared by the parts that draw them and the
// cables that plug into them.
const BANK_PORTS = { x: -0.024, usbA: [-0.030, -0.014, 0.002], usbC: [0.018, 0.030] };   // bank frame, on its top
const PC_PORTS = { usbC: 0.032, usbA: [0.014, -0.004], p2: -0.022 };                     // mini PC frame, on its back end
const DRIVERS = [-0.020, 0.000];                                                         // TMC2208 x on the controller board (X, Y)
const SERVO_HEADERS = [-0.028, -0.023, -0.018, -0.013, -0.008];                         // y of the neck tilt, shoulder, elbow, crossbar, neck pan headers
const IMU_HEADER_Y = 0.004;                                                               // its 4 pins, along y at x -0.038, clear of the USB-Cs
const PERF_TOP = -0.0082;                                                                 // the perfboard's top face, in mcu_link
// A housing pushed onto a header's pins: its top, where the wires leave it
// (2.5 mm header plastic, then the 14 mm housing).
const PLUG_TOP = PERF_TOP + 0.0025 + 0.014;
// Plugged onto upright pins: the housing stands along +z, as wide as the pin row.
const ON_PINS = (kind, across) => ({ kind, dir: [0, 0, 1], across });

// In the wheel module's frame: the boards and parts that are not links.
const MOD = {
  pd: [-0.065, -0.072, 0.028],       // PD trigger, flat against the right wall behind the bank's side, its USB-C facing up
  fuse: [-0.020, -0.070, 0.062],     // inline fuse holder on the 20 V line, clear of the rocker's body
  rocker: PLACES.rocker,             // the main switch, through the right wall
  buck: PLACES.buck,                 // the XL4016 (20 V -> 6 V for the servos), on edge against the front wall under the shelf
  capsV: [[0.026, -0.053], [0.042, -0.053]],   // 2 x 2200 uF on the 20 V bus, by the controller's 20 V terminal
  capsS: [[0.026, 0.053], [0.042, 0.053]],     // 2 x 2200 uF on the servo rail, by its 6 V terminal
  shelfZ: PLACES.shelfZ,
};

// On legs the XL4016 moves to the middle of the front wall, between the hip servos.
const LEG_FRONT_BUCK = [MOD.buck[0], 0, MOD.buck[2]];

// The lift: arm length between pivots, the arms' lateral offset (outside the
// head, on the printed hubs off the side walls), the walls' outer face, the hooks' spacing.
const LIFT_GEO = { length: 0.250, armY: 0.1266, wall: 0.080, hookY: 0.012 };
// The crossbar as printed (CROSSBAR in tools/print-parts.py): its right end
// 0.5 mm in from the forearm's inner face (a washer), its left end the
// horn's gap in from it; the hooks 12 mm either side of the centre.
const CROSSBAR_GEO = { right: 0.1295, left: 0.124, gap: 0.006, hookY: 0.012 };
// The printed arm hub (print/README.md), out from the centre: its body (the
// tube's socket, 10 mm, then the 608) from the wall's sleeve to the 20T
// pulley, two straps past the pulley, the plate the upper arm bolts to; the
// belt's plane, on the 20T's teeth.
const ARM_HUB = { r: 0.017, body: [0.083, 0.102], socket: 0.010, plate: [0.120, 0.125], belt: 0.115 };
// The arms' drive: each servo sits 50 mm below the shoulder axis and turns
// it 1:1 through a 160 mm closed GT2 belt between two 30T pulleys — on the
// servo, an aluminium one (6.35 mm bore, so the horn's screw passes through
// it) screwed to an aluminium 25T disc horn; the shoulder's printed and
// clamped on the tube (none is sold with a 12.7 mm bore), the elbow's
// aluminium on the 8 mm shaft in the gap between the tube's two pieces. Gears 1:1 would have to be 40 mm across
// to reach a servo below the tube and would meet the bank, 12 mm behind the
// axis; a 30T pulley (21 mm over its flanges) clears it by 1 mm. y of each
// pulley pair; the gap; the pulleys' pitch radius; the centre distance.
// The servos sit 8 mm ahead of the axis (the belts run slightly slanted), so
// their ears clear the bank's face and its lamp.
const ARM_DRIVE = { shoulderY: 0.034, elbowY: 0.062, gap: [0.050, 0.067], r: 0.0095, drop: 0.050, ahead: 0.008 };

// The ESP32-CAM (AI-Thinker style), in its link frame (x out of its camera
// side, toward the face; z along the board toward the PCB antenna; the board
// lies on its side in the head, so this z points left):
// 40.5 x 27 mm, a 1 mm PCB whose back is at x = -2.25 mm, the ESP32-S module
// under its shield, 3.5 mm proud, over the upper middle, the bare PCB antenna
// above it, the camera's FPC connector under the shield, the micro-SD slot
// below that and the white flash LED (GPIO4) in its corner. Two rows of 8 male
// pins (22.86 mm apart) point back from the bottom half: their 2.5 mm plastic,
// then 6 mm of pin. ESTIMATES from the common board: measure yours. Pin k
// counts up from the pins' end of the board; the 5V/GND/IO12/IO13 row is at
// -y here (on top in the head), 5V nearest the antenna (k = 7), IO4 at the end.
const CAM = { size: [0.027, 0.0405], pcb: 0.001, back: -0.00225, shield: [0.017, 0.0172, 0.0035], shieldZ: 0.0050,
  antenna: 0.0065, connZ: -0.0055, sd: [0.014, 0.0125, 0.0018], sdZ: -0.0135, sdY: -0.0005, led: [0.0115, -0.0175],
  rowY: 0.01143, pin0: -0.01795, spacer: 0.0025, pin: 0.006 };
const camPinZ = (k) => CAM.pin0 + k * 0.00254;
// The OV5640 module, in its link frame (origin at its centre, x forward): an
// 8.5 mm square housing 3.5 mm deep, the lens barrel 6.5 mm across and 2.5 mm
// long in front of it, through the face's hole.
const OV = { housing: [0.0035, 0.0085], barrel: [0.00325, 0.0025] };
// The head board, in its link frame (origin at the centre of its 30 x 24 x
// 12 mm box; the perfboard's top face at HB.top): the 5 V screw terminal at
// its back end, the 470 uF, the 74AHCT125 (DIP-14) along y, the 330 ohm and
// the 10 k, and the two 3-pin headers at its front end: to the ESP32-CAM (5 V,
// GND, IO13) and to the right jewel (5 V, GND, data).
const HB = { size: [0.030, 0.024], top: -0.0044, term: [-0.0115, -0.006], cap: [-0.0105, 0.006], chip: [0.0005, 0],
  camHeader: [0.0125, -0.006], eyeHeader: [0.0125, 0.006] };
const HB_PLUG_TOP = HB.top + 0.0025 + 0.014;                                              // a housing on its header: where the wires leave it
// The eye's light shroud, a PET soda-bottle cap, in the eye's frame (x out of
// the face, 0 on its outer surface, the acrylic 2 mm deep): a ring of
// double-sided foam tape against the acrylic's back, the cap's mouth on it
// (30 mm outside, 26 inside, 13 deep, its closed top 1.5 mm thick) wrapped in
// black electrical tape, a disc of baking paper inside the mouth, and the jewel
// hot-glued to the inside of the top, LEDs toward the face, ~12 mm behind it.
const SHROUD = { acrylic: 0.002, gasket: 0.001, length: 0.013, outer: 0.015, wall: 0.002, holder: 0.0015, tape: 0.0002 };
// The eyes' WS2812B Jewel: 7 LEDs (one in the centre, six round it), a round
// black PCB 23 mm across, 1.6 mm thick.
const JEWEL = { radius: 0.0115, pcb: 0.0016, spacing: 0.0075 };
// The printed eye, instead of the cap: the numbers of EYE_CUP in
// tools/print-parts.py, in metres. A black cup, its rim flat on the acrylic's
// back; the jewel on the ledge round the cup's open back; the diffuser, a disc
// with a short skirt, on the step inside the mouth, held there by the acrylic.
const EYE_CUP = { outer: 0.0144, bore: 0.0122, mouth: 0.0132, length: 0.014, back: 0.0012, opening: 0.010, step: 0.0016, disc: 0.013, face: 0.0008, skirt: 0.00155 };
// How far each piece slides out of the face when pulled fully apart.
const EYE_APART = { cup: 0.040, jewel: 0.064, diffuser: 0.070 };
// The adult sunglasses the head can wear: an ESTIMATE of a typical frame, to
// check against a real pair: lenses 55 x 45 mm, centres 73 mm apart (an 18 mm
// bridge), a 2.5 mm rim, the front 140 mm wide, 4 mm thick, standing 4 mm off
// the face on the nose rest; temples 2.5 x 5 mm and 140 mm long, hinged 14 mm
// above the lenses' centres. The lenses' centre height is the eyes'.
const GLASSES = { lens: [0.055, 0.045], lensY: 0.0365, rim: 0.0025, width: 0.140, depth: 0.004, standOff: 0.004,
  temple: [0.0025, 0.005], templeLen: 0.140, tip: 0.032, hinge: 0.014, bridge: [0.018, 0.005] };
// The nose rest: a 10 mm hemispherical rubber bumper glued to the face between
// the eyes, above the camera's hole, its top 15 mm above their centres (the
// bridge sits on it).
const NOSE = { r: 0.005, top: 0.015 };
// Whether the sunglasses are drawn (the sidebar's toggle; RobotView.setSunglasses).
export const SUNGLASSES = { on: false };
// A flat shape (x, y) turned to face +x: its x along the link's y, its y up.
const FACING_X = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(0, 1, 0), V(0, 0, 1), V(1, 0, 0)));
// A flat shape (x, z) turned to lie on a y-wall: its x along +x, its y along +z, extruded along -y.
const FACING_Y = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(V(1, 0, 0), V(0, 0, 1), V(0, -1, 0)));

// The wheel module: a 160 x 160 x 175 mm box of smoked acrylic panels (the
// side walls carry the stub axles), no lid: the top is open, the neck's pan
// stage on a plate at its front right. The bank stands at the back, its lamp
// shining through the front; the steppers lie on the floor in front of it, the
// controller board on a shelf above them, the buck and the 20 V capacitors
// beside them, the PD trigger, fuse and main switch by the right wall, the
// arm servos under the arms' axis, each on a short belt.
function cubeModule(g, link, m) {
  const [X, Y, Z] = link.visuals[0].geometry.size, t = 0.003;
  const legged = onLegs(m), buck = legged ? LEG_FRONT_BUCK : MOD.buck;
  const bank = m.joints.powerbank_mount.origin.xyz, B = m.links.powerbank_link.visuals[0].geometry.size;
  const b0 = bank[0] - B[0] / 2, b1 = bank[0] + B[0] / 2;        // the bank's back and face
  // The shell: laser-cut panels of 3 mm smoked grey acrylic (acrylic.js has the
  // layout, and the cut files come from it). Side walls full size; front,
  // back and floor between them. Steel L brackets at the corners, a screw
  // head outside at every hole; the rocker sits in its cut-out in the right
  // wall. No window: the bank's lamp shines through the smoked front.
  const w = WALL, xi = X / 2 - w, yi = Y / 2 - w, zf = -Z / 2 + FLOOR_TOP;
  const L = moduleLayout({
    X, Y, Z, bank, B, axle: m.joints.wheel_left.origin.xyz, lift: m.joints.lift?.origin.xyz ?? [0.022, 0, 0.078],
    motor: m.joints.motor_left_mount.origin.xyz, imu: m.joints.imu_mount.origin.xyz,
    ballast: legged ? [] : ['ballast_left_mount', 'ballast_right_mount'].map((j) => m.joints[j].origin.xyz.slice(0, 2)),
    rocker: MOD.rocker, buck, shelfZ: MOD.shelfZ, hip: m.joints.hip_left?.origin.xyz,
    armExit: twoArms(m) ? armsV3.ARM_EXIT : null,
  });
  part('module-box'); item('acrylic-panels');
  const panel = (size, pos) => {
    const mesh = box(g, size, MATS.clear, pos);
    mesh.castShadow = false;
    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), MATS.clearEdge));
    return mesh;
  };
  if (legged) for (const sy of [1, -1]) {                         // drawn with the openings the hips and the leads pass through
    const sh = new THREE.Shape([[-X / 2, -Z / 2], [X / 2, -Z / 2], [X / 2, Z / 2], [-X / 2, Z / 2]].map(([x, z]) => new THREE.Vector2(x, z)));
    for (const h of L.holes[sy > 0 ? 'left' : 'right']) if (h.kind === 'opening') sh.holes.push(new THREE.Path().absarc(h.p[0], h.p[2], h.d / 2, 0, Math.PI * 2, true));
    const mesh = add(g, new THREE.ExtrudeGeometry(sh, { depth: w, bevelEnabled: false, curveSegments: 24 }), MATS.clear, V(0, sy > 0 ? Y / 2 : -yi, 0), AX.z);
    mesh.castShadow = false;
    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), MATS.clearEdge));
  } else for (const sy of [1, -1]) panel([X, w, Z], V(0, sy * (Y / 2 - w / 2), 0));
  for (const sx of [1, -1]) panel([w, Y - 2 * w, Z], V(sx * (X / 2 - w / 2), 0, 0));
  panel([X - 2 * w, Y - 2 * w, w], V(0, 0, zf - w / 2));          // 1 mm up between the walls
  // Screw heads (and the ballast's bolt heads) outside each panel.
  item('m3-screws');
  const faceOut = { left: [0, 1, 0], right: [0, -1, 0], front: [1, 0, 0], back: [-1, 0, 0], floor: [0, 0, -1] };
  for (const [name, list] of Object.entries(L.holes)) {
    const [nx, ny, nz] = faceOut[name], axis = nx ? 'x' : ny ? 'y' : 'z';
    for (const h of list) {
      if (h.kind === 'sleeve' || h.kind === 'flange' || h.kind === 'opening') continue;     // under the sleeves' flanges, or an open hole
      const r = h.kind === 'bolt' ? 0.005 : 0.0028, d = 0.0008;
      cyl(g, r, 0.0016, axis, MATS.steel, V(h.p[0] + nx * d, h.p[1] + ny * d, h.p[2] + nz * d), h.kind === 'bolt' ? 6 : 12);
    }
  }
  // The brackets: steel L brackets from a furniture kit, two 20 mm legs.
  item('l-brackets');
  for (const b of L.brackets) {
    const [x, y, z] = b.at, { leg: a, width: wd, t: th } = ANGLE;
    if (b.kind === 'corner') {
      box(g, [a, th, wd], MATS.zinc, V(x - b.sx * a / 2, y - b.sy * th / 2, z));
      box(g, [th, a, wd], MATS.zinc, V(x - b.sx * th / 2, y - b.sy * a / 2, z));
    } else if (b.kind === 'floorSide') {
      box(g, [wd, a, th], MATS.zinc, V(x, y - b.sy * a / 2, z + th / 2));
      box(g, [wd, th, a], MATS.zinc, V(x, y - b.sy * th / 2, z + a / 2));
    } else {
      box(g, [a, wd, th], MATS.zinc, V(x - a / 2, y, z + th / 2));
      box(g, [th, wd, a], MATS.zinc, V(x - th / 2, y, z + a / 2));
    }
  }
  // The bank's lamp shines through the smoked front: the light it throws
  // ahead, for the scene, a spotlight at its height.
  const lz = bank[2] + B[2] * 0.15;
  {
    const spot = new THREE.SpotLight(0xffe9c4, 6, 3.5, 0.6, 0.6, 1.6);
    spot.position.set(X / 2 + 0.002, 0, lz);
    spot.target.position.set(X / 2 + 1, 0, lz - 0.15);
    spot.visible = false; g.add(spot, spot.target); lampLights.push(spot);
  }
  part('bank-cradle');
  // The bank's cradle: a printed hook from each side wall onto the round
  // button its strap used to hang from, and one angle bracket at its foot,
  // between the motors. Nothing crosses its top, where its ports and display are.
  const bankTop = bank[2] + B[2] / 2;
  item('bank-hooks');
  // (print/bank-hook.stl: its inner end cut away 0.5 mm over the button)
  for (const sy of [1, -1]) {
    const hz = bankTop - 0.024, u0 = B[1] / 2 + 0.0005, u1 = B[1] / 2 + 0.0075, over = hz - 0.012 + 0.011 + 0.0005;
    box(g, [0.012, yi - u1, 0.010], MATS.lid, V(bank[0], sy * (yi + u1) / 2, hz));
    box(g, [0.012, u1 - u0, hz + 0.005 - over], MATS.lid, V(bank[0], sy * (u0 + u1) / 2, (over + hz + 0.005) / 2));
  }
  item('bank-foot');
  const footW = legged ? 0.024 : 0.030;                                            // the hip servos stand closer than the steppers
  box(g, [0.004, footW, 0.020], MATS.lid, V(b1 + 0.002, 0, zf + 0.010));          // its upright, against the bank's face
  box(g, [0.010, footW, 0.003], MATS.lid, V(b1 + 0.009, 0, zf + 0.0015));         // and its foot, screwed to the floor (print/bank-foot.stl)
  // The shelf over the motors, with standoffs.
  part('shelf');
  // It stops short of the belt planes (the 60T pulleys reach up past it),
  // stands on three standoffs between the motors and in front of the left
  // one, and its front edge rests on a rail on the front wall, over the XL4016.
  // Its back edge stops 6.5 mm short of the bank's face: the stepper and IMU
  // leads drop through that gap from the board above.
  const shelfX0 = b1 + 0.0065, shelfX1 = xi;
  // 3 mm smoked acrylic, laser-cut with the head.
  item('shelf-plate');
  panel([shelfX1 - shelfX0, 0.128, t], V((shelfX0 + shelfX1) / 2, 0, MOD.shelfZ));
  const sTop = MOD.shelfZ - t / 2, sBot = zf;                         // the shelf's underside, the floor's top
  item('shelf-standoffs');
  for (const [x, y] of L.standoffs) cyl(g, 0.0025, sTop - sBot, 'z', MATS.steel, V(x, y, (sTop + sBot) / 2), 8);
  item('shelf-rail');
  panel([0.004, L.rail[1] - L.rail[0], 0.004], V(xi - 0.002, (L.rail[0] + L.rail[1]) / 2, MOD.shelfZ - t / 2 - 0.002));
  // On legs the drive is down the shins; here are the hips instead.
  if (legged) legs.hips(kit(), g, m, yi);
  // Drive: stub axles, bearings, pulleys, belts, motor brackets. Each axle
  // runs in two flanged F625ZZ — one through the wall under an acrylic ring,
  // one in an acrylic pillow block on the floor beside the bank — with the
  // 60T between them, against the wall. The axle runs on through the wall
  // and the wheel to an M5 nylock on its threaded end.
  const axle = m.joints.wheel_left.origin.xyz, motor = m.joints.motor_left_mount.origin.xyz;
  if (!legged) for (const sy of [1, -1]) {
    const yb = sy * (Y / 2 - (BEARING.w - BEARING.ft) - 0.001 - 0.0045);   // the belt plane: the 60T 1 mm off the wall bearing's inner end
    part('axles');
    const pb = L.pillows.find((q) => q.sy === sy), y0 = pb.at[1] - sy * 0.006, y1 = sy * (axle[1] + WHEEL_HUB.nut + 0.004);
    item('stub-axles');
    cyl(g, 0.0025, Math.abs(y1 - y0), 'y', MATS.steel, V(axle[0], (y0 + y1) / 2, axle[2]));                 // stub axle
    item('pillow-blocks');
    for (let k = 0; k < PILLOW_LAYERS; k++) panel([pb.size[0], pb.size[1] / PILLOW_LAYERS, pb.top - zf], V(pb.at[0], pb.at[1] + (k + 0.5 - PILLOW_LAYERS / 2) * pb.size[1] / PILLOW_LAYERS, (pb.top + zf) / 2));
    item('f625zz');
    const pf = pb.at[1] + sy * pb.size[1] / 2;                                                           // its outer face, toward the pulley
    ring(g, BEARING.od / 2, BEARING.w / 2, 'y', MATS.steel, V(axle[0], pf - sy * BEARING.w / 2, axle[2]));
    ring(g, BEARING.flange / 2, BEARING.ft / 2, 'y', MATS.steel, V(axle[0], pf + sy * BEARING.ft / 2, axle[2]));
    item('60t');
    pulley(g, V(axle[0], yb, axle[2]), 0.0191, 0.009);                                     // 60T
    part('motor-mounts'); item('20t');
    pulley(g, V(motor[0], yb, motor[2]), 0.0064, 0.009);                                   // 20T
    const hub0 = sy * (motor[1] + 0.020 + NEMA_L.t), hub1 = yb - sy * 0.0045;              // its hub, from the bracket to the teeth
    cyl(g, 0.0063, Math.abs(hub1 - hub0), 'y', MATS.pulley, V(motor[0], (hub0 + hub1) / 2, motor[2]), 24);
    item('belts-160');
    belt(g, { x: motor[0], z: motor[2] }, 0.0064, { x: axle[0], z: axle[2] }, 0.0191, yb);
    // The motor's face bolts to a bent steel L bracket: the upright between
    // the motor and its pulley (a hole for the boss and the shaft, four M3),
    // the foot under the motor, screwed to the floor through its slots so
    // the motor slides fore and aft to tension the belt.
    item('motor-brackets');
    const N = NEMA_L, mf = sy * (motor[1] + 0.020);                 // the motor's face
    {
      const up = new THREE.Shape();
      up.moveTo(-N.width / 2, 0); up.lineTo(N.width / 2, 0); up.lineTo(N.width / 2, N.up); up.lineTo(-N.width / 2, N.up); up.lineTo(-N.width / 2, 0);
      up.holes.push(new THREE.Path().absarc(0, motor[2] - zf, 0.0115, 0, Math.PI * 2, true));
      const geo = new THREE.ExtrudeGeometry(up, { depth: N.t, bevelEnabled: false, curveSegments: 24 });
      add(g, geo, MATS.blackSteel, V(motor[0], sy > 0 ? mf + N.t : mf, zf), new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI / 2));
    }
    box(g, [N.width, N.foot, N.t], MATS.blackSteel, V(motor[0], mf - sy * N.foot / 2, zf + N.t / 2));
    for (const dx of [-0.0155, 0.0155]) for (const dz of [-0.0155, 0.0155]) {
      cyl(g, 0.0028, 0.0016, 'y', MATS.steel, V(motor[0] + dx, mf + sy * (N.t + 0.0008), motor[2] + dz), 12);   // its four M3
    }
  }
  // Power: PD trigger, fuse, rocker switch.
  part('power-switch');
  {
    // Standing flat against the right wall, parts facing in: its USB-C on
    // the top edge, open upward to the cable from the bank's top; the screw
    // terminal for the 20 V out at the bottom.
    const [px, py, pz] = MOD.pd;
    item('pd-trigger');
    box(g, [0.020, 0.0016, 0.030], faceMaterials(MATS.pcbBlue, boardTexture(MATS.pcbBlue.color.getHex(), [0.020, 0.030], 'ZY12PDN'), 'y'), V(px, py, pz));
    chip(g, [0.006, 0.0015, 0.006], V(px, py + 0.0015, pz), 'CH224K', 'y');
    box(g, [0.009, 0.0035, 0.007], MATS.shell, V(px, py + 0.0026, pz + 0.0155));           // its USB-C input
    box(g, [0.010, 0.008, 0.008], MATS.cableBlue, V(px, py + 0.0048, pz - 0.011));         // screw terminal out
    item('fuse');
    cyl(g, 0.0045, 0.030, 'x', MATS.fuse, V(...MOD.fuse), 16);
    cyl(g, 0.0025, 0.020, 'x', MATS.steel, V(...MOD.fuse), 12);                             // the 5 A fuse inside
    item('rocker');
    box(g, [0.021, 0.006, 0.015], MATS.chip, V(MOD.rocker[0], MOD.rocker[1] - 0.001, MOD.rocker[2]));
    box(g, [0.017, 0.004, 0.011], MATS.rocker, V(MOD.rocker[0], MOD.rocker[1] - 0.004, MOD.rocker[2]),
      new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), 0.15));
    box(g, [0.018, 0.014, 0.013], MATS.chip, V(MOD.rocker[0], MOD.rocker[1] + 0.009, MOD.rocker[2]));   // its body inside
  }
  // Bulk capacitors: two on the 20 V bus at the controller, two on the servo rail.
  part('caps');
  for (const [x, y, it] of [...MOD.capsV.map((c) => [...c, 'caps-20v']), ...MOD.capsS.map((c) => [...c, 'caps-6v'])]) {
    item(it);
    cyl(g, 0.008, 0.030, 'z', MATS.cap, V(x, y, MOD.shelfZ + 0.0165), 20);
    cyl(g, 0.0075, 0.001, 'z', MATS.capTop, V(x, y, MOD.shelfZ + 0.032), 20);
  }
  // The XL4016 (66 x 47 x 25 mm, 8 A): on edge against the front wall
  // under the shelf, between the motors' faces and the wall, its parts
  // facing in; its terminals at the top edge, 20 V in and 6 V out.
  part('buck');
  {
    const f = frame(g, V(...buck), [0, -Math.PI / 2, 0]);
    xl4016(f);
  }
  // The neck's pan stage (acrylic.js NECK; the URDF's neck_pan): an acrylic
  // plate flush with the top edge over the front right of the open top, on
  // flanges on the front and right walls; the 6803 in it on the pan axis; the
  // MG90S hanging 30 mm to the right through the cut-out in a servo plate
  // held under the neck plate on three standoffs, belted 1:1 to the hub.
  // (The hub, its 30T teeth and the turntable turn with the pan: neck_link.)
  {
    const N = NECK, pan = m.joints.neck_pan?.origin.xyz ?? [0.042, 0, 0.0895];
    const zb = N.top - N.t, x0 = N.x0, x1 = xi, y0 = -yi, y1 = N.y1;
    part('neck-plate'); item('neck-plate');
    {
      // the plate, with the bearing's hole
      const sh = new THREE.Shape();
      // notched at the back right corner, round the shoulder tube's sleeve
      const nx = 0.041, ny = -0.073;
      sh.moveTo(nx, y0); sh.lineTo(x1, y0); sh.lineTo(x1, y1); sh.lineTo(x0, y1); sh.lineTo(x0, ny); sh.lineTo(nx, ny); sh.lineTo(nx, y0);
      sh.holes.push(new THREE.Path().absarc(pan[0], pan[1], N.bearing.od / 2, 0, Math.PI * 2, true));
      const mesh = add(g, new THREE.ExtrudeGeometry(sh, { depth: N.t, bevelEnabled: false, curveSegments: 32 }), MATS.clear, V(0, 0, zb));
      mesh.castShadow = false;
      mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), MATS.clearEdge));
    }
    // its flanges: a strip on the front wall (the tilt servo's old holes), one on the right wall
    panel([0.003, 0.012, 0.030], V(xi - 0.0015, N.frontY, zb - 0.015));
    panel([0.026, 0.003, 0.012], V((N.rightHoles[0] + N.rightHoles[1]) / 2, -yi + 0.0015, zb - 0.006));
    for (const z of N.frontHoles) cyl(g, 0.0016, 0.006, 'x', MATS.steel, V(xi - 0.003, N.frontY, z), 8);
    for (const x of N.rightHoles) cyl(g, 0.0016, 0.006, 'y', MATS.steel, V(x, -yi + 0.003, N.rightZ), 8);
    // the servo plate under it, the MG90S's ears on it, three standoffs up
    // (a fourth, back left, would stand in the belt or on the shoulder tube)
    const [sx, sy] = N.servo, D = SERVO_DIMS.mg90s, earTop = N.belt - 0.006 - D.boss - 0.0052, spZ = earTop - 0.0025 - 0.0015;
    {
      const sh = new THREE.Shape(), ax0 = 0.027, ax1 = 0.066, ay0 = -0.054, ay1 = -0.007;
      sh.moveTo(ax0, ay0); sh.lineTo(ax1, ay0); sh.lineTo(ax1, ay1); sh.lineTo(ax0, ay1); sh.lineTo(ax0, ay0);
      const cx = sx + D.L / 2 - D.fromEnd, hw = D.L / 2 + 0.0005, hh = D.W / 2 + 0.0005;
      const hole = new THREE.Path(); hole.moveTo(cx - hw, sy - hh); hole.lineTo(cx + hw, sy - hh); hole.lineTo(cx + hw, sy + hh); hole.lineTo(cx - hw, sy + hh); hole.lineTo(cx - hw, sy - hh);
      sh.holes.push(hole);
      const mesh = add(g, new THREE.ExtrudeGeometry(sh, { depth: 0.003, bevelEnabled: false }), MATS.clear, V(0, 0, spZ - 0.0015));
      mesh.castShadow = false;
    }
    for (const [x, y] of [[0.0565, -0.012], [0.032, -0.049], [0.0565, -0.049]]) cyl(g, 0.0016, zb - spZ - 0.0015, 'z', MATS.steel, V(x, y, (zb + spZ + 0.0015) / 2), 8);
    item('pan-bearing');
    {
      const z = zb - 0.0003 + N.bearing.w / 2;                      // 0.3 mm below the plate, 1.7 mm proud: the hub's shoulder clears its outer race
      const r = new THREE.Shape().absarc(0, 0, N.bearing.od / 2, 0, Math.PI * 2, false);
      r.holes.push(new THREE.Path().absarc(0, 0, N.bearing.id / 2, 0, Math.PI * 2, true));
      add(g, new THREE.ExtrudeGeometry(r, { depth: N.bearing.w, bevelEnabled: false, curveSegments: 32 }), MATS.steel, V(pan[0], pan[1], z - N.bearing.w / 2));
    }
    // the MG90S, standing, shaft up, its 30T on the horn, the belt
    part('pan-servo'); item('mg90s-pan');
    const hornZ = N.belt - 0.004 - 0.002 - D.boss;                  // its top face: the pulley's bottom, under it the horn and the boss
    servoUp(g, V(sx, sy, hornZ), null, D, { horn: 0.009 });
    item('pan-pulleys');
    const f = frame(g, V(0, 0, 0), [Math.PI / 2, 0, 0]);            // local y -> up, local z -> -y: belt() draws in its x-z plane
    pulley(f, V(sx, N.belt, -sy), N.r30, 0.008);
    item('pan-belt');
    belt(f, { x: sx, z: -sy }, N.r30, { x: pan[0], z: -pan[1] }, N.r30, N.belt);
  }
  // The arms: both servos lying in the top between the bank and the neck
  // servo, the shoulder's horn on the tube, the elbow's on the shaft in the
  // tube's gap; a printed bushing for the tube in each side wall.
  if (m.joints.lift) {
    part('arm-servos');
    const lp = m.joints.lift.origin.xyz, D = ARM_DRIVE;
    for (const gy of [D.shoulderY, D.elbowY]) {
      // the servo's spline under the axis, a pulley on its horn, the belt up
      const sx = lp[0] + D.ahead;
      item('ds3218mg');
      servo(frame(g, V(sx + 0.010, gy - 0.0225, lp[2] - D.drop + 0.012), [0, Math.PI, 0]), V(0, 0, 0), { shaftDir: 1 });
      item('servo-pulleys');
      pulley(g, V(sx, gy, lp[2] - D.drop), D.r, 0.008);
      item('servo-belts');
      belt(g, { x: sx, z: lp[2] - D.drop }, D.r, { x: lp[0], z: lp[2] }, D.r, gy);
    }
    part('arm-drive');
  }
  if (twoArms(m)) armsV3.shoulderMounts(kit(), g, m);
  // Through the side walls: each axle's outer F625ZZ, its flange outside
  // under a ring of the same acrylic on three screws; and the arms' tube in
  // a printed bushing, flanged both sides.
  for (const sl of L.sleeves) {
    const [x, y, z] = sl.at, sy = sl.sy, out = sy * Y / 2;          // the wall's outer face
    let top = out + sy * 0.002;                                     // where the screw heads sit
    if (sl.what === 'tube') {
      part('arm-drive'); item('tube-sleeves');
      cyl(g, sl.flange, 0.002, 'y', MATS.lid, V(x, out + sy * 0.001, z), 32);
      cyl(g, 0.0089, w, 'y', MATS.lid, V(x, sy * (Y / 2 - w / 2), z), 24);
      cyl(g, sl.flange, 0.002, 'y', MATS.lid, V(x, sy * (yi - 0.001), z), 32);
    } else {
      part('axles'); item('f625zz');
      ring(g, BEARING.od / 2, BEARING.w / 2, 'y', MATS.steel, V(x, out - sy * (BEARING.w / 2 - BEARING.ft), z));
      ring(g, BEARING.flange / 2, BEARING.ft / 2, 'y', MATS.steel, V(x, out + sy * BEARING.ft / 2, z));
      item('axle-rings');
      const rg = new THREE.Shape().absarc(0, 0, sl.flange, 0, Math.PI * 2, false);
      rg.holes.push(new THREE.Path().absarc(0, 0, 0.0055, 0, Math.PI * 2, true));
      const mesh = add(g, new THREE.ExtrudeGeometry(rg, { depth: w, bevelEnabled: false, curveSegments: 32 }), MATS.clear,
        V(x, sy > 0 ? out + BEARING.ft + w : out - BEARING.ft - w, z), new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), sy > 0 ? Math.PI / 2 : -Math.PI / 2));
      mesh.castShadow = false;
      top = out + sy * (BEARING.ft + w + 0.0008);
    }
    for (const a of sl.screws) {
      const r = (a * Math.PI) / 180, R = sl.flange - 0.0035;
      cyl(g, 0.0028, 0.0016, 'y', MATS.steel, V(x + R * Math.cos(r), top, z + R * Math.sin(r)), 12);
    }
  }
  // The lamp's beam, faint, from the bank's face through the smoked front.
  {
    const len = xi - b1, beam = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.034, len, 32, 1, true), MATS.beam);
    beam.position.set(b1 + len / 2, 0, lz); beam.quaternion.copy(AX.x); beam.userData.part = 'powerbank_link'; g.add(beam);
  }
}

// The same eye with the printed cup and diffuser (EYE_CUP), drawn in the same
// place and shown instead of the cap when EYES.kind says so.
function printedEye(g, first) {
  const c = EYE_CUP, front = -SHROUD.acrylic, back = front - c.length, seat = back + c.back;
  const lathe = (pts) => new THREE.LatheGeometry(pts.map(([r, z]) => new THREE.Vector2(r, z)), 64).rotateX(Math.PI / 2);   // about +z, from the cup's back
  const put = (m, pull) => { m.userData.eye = 'printed'; m.userData.pull = { from: m.position.x, by: pull }; m.visible = false; return m; };
  item('eye-cup');
  put(add(g, lathe([[c.opening, 0], [c.outer, 0], [c.outer, c.length], [c.mouth, c.length], [c.mouth, c.length - c.step],
    [c.bore, c.length - c.step], [c.bore, c.back], [c.opening, c.back], [c.opening, 0]]), MATS.eyeCup, V(back, 0, 0), FACING_X), EYE_APART.cup);
  item('eye-diffuser');
  put(add(g, lathe([[0, c.length], [c.disc, c.length], [c.disc, c.length - c.skirt], [c.bore, c.length - c.skirt],
    [c.bore, c.length - c.face], [0, c.length - c.face]]), MATS.eyeDiffuser, V(back - 0.00002, 0, 0), FACING_X), EYE_APART.diffuser).castShadow = false;
  item('led-jewels');
  put(add(g, new THREE.CylinderGeometry(JEWEL.radius, JEWEL.radius, JEWEL.pcb - 0.00004, 48).rotateZ(Math.PI / 2),
    MATS.pcbBlack ??= std({ color: 0x1a1c20, roughness: 0.6 }), V(seat + JEWEL.pcb / 2, 0, 0)), EYE_APART.jewel);
  LED_SPOT.forEach(([y, z], i) => {
    const led = (m) => { m.userData.led = first + i; return m; };
    led(put(box(g, [0.0016, 0.005, 0.005], MATS.nylon, V(seat + JEWEL.pcb + 0.0008, y, z)), EYE_APART.jewel));
    led(put(cyl(g, 0.0019, 0.0004, 'x', EYE_LEDS[first + i].lit, V(seat + JEWEL.pcb + 0.0018, y, z), 12), EYE_APART.jewel));
    // This LED's light on the diffuser: the whole disc, brightest in front of the
    // LED. Nearly 9 mm of air spreads it past its neighbours, 7.5 mm away.
    const disc = new THREE.CircleGeometry(c.disc, 48), p = disc.attributes.position, uv = disc.attributes.uv, spread = 0.0135;
    for (let k = 0; k < p.count; k++) uv.setXY(k, 0.5 + (p.getX(k) - y) / (2 * spread), 0.5 + (p.getY(k) - z) / (2 * spread));
    const glow = led(put(add(g, disc, EYE_LEDS[first + i].soft, V(0.0004, 0, 0), FACING_X), EYE_APART.diffuser));
    glow.castShadow = false; glow.receiveShadow = false; glow.renderOrder = 10;
    glow.userData.item = 'eye-diffuser';
  });
}

// One eye, in its link frame (origin on the face's outer surface, x out of
// the face): a ring of foam tape on the acrylic's back, the PET bottle cap
// (wrapped in black electrical tape) on it, mouth forward, a disc of baking
// paper in its mouth, and the 7-LED jewel hot-glued inside its closed top,
// LEDs forward, ~12 mm behind the face. Nothing sticks out of the face.
function eye(g, link) {
  const right = link.name === 'eye_right_link', first = right ? 7 : 0;
  const { acrylic, gasket, length, outer, wall, holder, tape } = SHROUD;
  const front = -acrylic, mouth = front - gasket, back = mouth - length, topIn = back + holder;
  const ringShape = (ro, ri) => { const sh = new THREE.Shape().absarc(0, 0, ro, 0, Math.PI * 2, false); sh.holes.push(new THREE.Path().absarc(0, 0, ri, 0, Math.PI * 2, true)); return sh; };
  const disc = (r, depth) => new THREE.ExtrudeGeometry(new THREE.Shape().absarc(0, 0, r, 0, Math.PI * 2, false), { depth, bevelEnabled: false, curveSegments: 48 });
  const along = (geo, x0) => add(g, geo, MATS.eyeCap, V(x0, 0, 0), FACING_X);   // extruded +z -> +x from x0
  const before = new Set(g.children);
  item('diffuser-paper');
  {
    const paper = add(g, new THREE.CircleGeometry(outer - wall, 48), MATS.frost, V(mouth - 0.0003, 0, 0), FACING_X);
    paper.castShadow = false; paper.receiveShadow = false;
  }
  item('foam-tape');
  add(g, new THREE.ExtrudeGeometry(ringShape(outer, outer - wall), { depth: gasket, bevelEnabled: false, curveSegments: 48 }), MATS.foam, V(mouth, 0, 0), FACING_X);
  item('eye-caps');
  // the skirt, with the tape round it, and the closed top
  along(new THREE.ExtrudeGeometry(ringShape(outer + tape, outer - wall), { depth: length, bevelEnabled: false, curveSegments: 48 }), back);
  along(disc(outer + tape, holder), back);
  cyl(g, 0.0012, 0.0004, 'x', MATS.pinHole, V(back - 0.0001, right ? 0.006 : -0.006, 0.005), 10);   // the wires' hole in the top, toward the nose, up
  item('led-jewels');
  {
    const pcbBack = topIn + 0.0004;                                                  // on a film of hot glue
    const board = new THREE.Shape().absarc(0, 0, JEWEL.radius, 0, Math.PI * 2, false);
    add(g, new THREE.ExtrudeGeometry(board, { depth: JEWEL.pcb, bevelEnabled: false, curveSegments: 48 }),
      MATS.pcbBlack ??= std({ color: 0x1a1c20, roughness: 0.6 }), V(pcbBack, 0, 0), FACING_X);
    // seven 5050s: one in the centre, six round it — LED_SPOT, the same layout the panel draws
    LED_SPOT.forEach(([y, z], i) => {
      box(g, [0.0016, 0.005, 0.005], MATS.nylon, V(pcbBack + JEWEL.pcb + 0.0008, y, z));       // the 5050's body
      const lit = cyl(g, 0.0019, 0.0004, 'x', EYE_LEDS[first + i].lit, V(pcbBack + JEWEL.pcb + 0.0018, y, z), 12);   // its lit window
      lit.userData.led = first + i;
      // the soft disc of its light, through the paper and the acrylic, seen
      // from the front: together they fill the cap's 26 mm mouth
      const glow = add(g, new THREE.CircleGeometry(0.0062, 24), EYE_LEDS[first + i].glow, V(0.0004, y, z), FACING_X);
      glow.castShadow = false; glow.receiveShadow = false; glow.renderOrder = 10; glow.userData.led = first + i;
      glow.userData.part = PART; glow.userData.item = 'diffuser-paper';
    });
  }
  for (const m of g.children) if (!before.has(m)) m.userData.eye = 'cap';
  printedEye(g, first);
  // The 1000 uF across the jewels' 5 V, behind the first jewel's cap.
  if (right) { item('eye-capacitor'); cyl(g, 0.004, 0.010, 'y', MATS.cap, V(back - 0.0045, -0.003, 0.003), 16); }
}

// The ESP32-CAM (CAM), lying on its side between the eye caps, its camera
// side to the face, antenna to the left: the board, the shield over the ESP32-S, the PCB antenna's
// meander, the FPC connector the OV5640's flex plugs into, the micro-SD slot
// (unused), the flash LED under a square of black tape, and on its back the
// two rows of male pins, the reset button and the 3.3 V regulator. The
// ESP32-CAM-MB it came on stays on the bench.
function esp32Cam(g) {
  const [W, H] = CAM.size, front = CAM.back + CAM.pcb, x = (d) => front + d / 2;
  item('esp32-cam');
  box(g, [CAM.pcb, W, H], faceMaterials(MATS.pcbBlack ??= std({ color: 0x1a1c20, roughness: 0.6 }),
    boardTexture(0x1a1c20, [W, H], 'ESP32-CAM'), 'x'), V(CAM.back + CAM.pcb / 2, 0, 0));
  const [sw, sh, sd] = CAM.shield;
  box(g, [sd, sw, sh], faceMaterials(MATS.aluminium, shieldTexture('ESP32-S\nAI-THINKER', [sw, sh]), 'x'), V(x(sd), 0, CAM.shieldZ));
  // the PCB antenna: a gold meander on the bare board above the shield
  for (let i = 0; i < 6; i++) box(g, [0.0002, 0.0007, CAM.antenna - 0.0015], MATS.gold, V(front + 0.0001, -0.0075 + i * 0.003, H / 2 - CAM.antenna / 2));
  box(g, [0.0002, 0.0157, 0.0007], MATS.gold, V(front + 0.0001, 0, H / 2 - 0.0012));
  box(g, [0.0012, 0.011, 0.003], MATS.header, V(x(0.0012), 0, CAM.connZ));                    // the camera's FPC connector
  const [dw, dh, dd] = CAM.sd;
  box(g, [dd, dw, dh], MATS.steel, V(x(dd), CAM.sdY, CAM.sdZ));                                // the micro-SD slot, empty
  box(g, [0.0008, 0.003, 0.003], MATS.led, V(x(0.0008), CAM.led[0], CAM.led[1]));            // the flash LED on GPIO4 ...
  item('cam-led-tape');
  box(g, [0.0002, 0.004, 0.004], MATS.cableBlack, V(front + 0.0008 + 0.0001, CAM.led[0], CAM.led[1]));   // ... under black tape
  item('esp32-cam');
  // the back: two rows of 8 pins, the reset button, the AMS1117
  for (const sy of [1, -1]) {
    const y = sy * CAM.rowY, zc = camPinZ(3.5);
    box(g, [CAM.spacer, 0.0025, 8 * 0.00254], MATS.header, V(CAM.back - CAM.spacer / 2, y, zc));
    for (let k = 0; k < 8; k++) box(g, [CAM.pin, 0.00064, 0.00064], MATS.gold, V(CAM.back - CAM.spacer - CAM.pin / 2 + 0.0005, y, camPinZ(k)));
  }
  box(g, [0.0015, 0.004, 0.003], MATS.chip, V(CAM.back - 0.00075, 0.004, 0.012));            // reset
  chip(g, [0.0016, 0.0065, 0.0035], V(CAM.back - 0.0008, -0.004, 0.006), '', 'x');           // AMS1117-3.3
}

// The OV5640 (OV), stuck behind the face with foam tape, its lens barrel in the
// face's hole, and its flex rising to the ESP32-CAM's connector.
function ov5640(g, link, m) {
  const [hd, hw] = OV.housing, [br, bl] = OV.barrel, x0 = -0.003;                            // the housing's back
  item('ov5640');
  box(g, [hd, hw, hw], MATS.chip, V(x0 + hd / 2, 0, 0));
  cyl(g, br, bl, 'x', MATS.header, V(x0 + hd + bl / 2, 0, 0), 24);
  cyl(g, 0.0021, 0.0003, 'x', MATS.lens, V(x0 + hd + bl + 0.00005, 0, 0), 24);
  // the flex, a thin amber ribbon: from behind the housing toward the
  // connector under the ESP32-CAM's shield, then back into it (the rest of
  // its ~21 mm folded). The connector, from the board's frame into this one.
  const j = m.joints.ov5640_mount.origin, conn = V(CAM.back + CAM.pcb + 0.0012, 0, CAM.connZ)
    .sub(V(...j.xyz)).applyQuaternion(quatFromRPY(j.rpy).invert());
  const fx = x0 - 0.001, cx = conn.x + 0.0008, to = V(0, conn.y, conn.z), L = to.length() + 0.0003;
  MATS.flex ??= std({ color: 0xc98a2b, roughness: 0.5 });
  const along = new THREE.Quaternion().setFromUnitVectors(V(0, 0, 1), to.clone().normalize());
  box(g, [0.0003, 0.008, L], MATS.flex, V(fx, conn.y / 2, conn.z / 2), along);       // across, behind the housing
  box(g, [fx - cx, 0.008, 0.0003], MATS.flex, V((fx + cx) / 2, conn.y, conn.z), along);   // and back into the connector
  item('ov5640-tape');
  const ring = new THREE.Shape(); roundRect(hw, hw, [0.0005, 0.0005, 0.0005, 0.0005], ring);
  ring.holes.push(new THREE.Path().absarc(0, 0, br + 0.0005, 0, Math.PI * 2, true));
  add(g, new THREE.ExtrudeGeometry(ring, { depth: 0.0009, bevelEnabled: false, curveSegments: 24 }), MATS.foam, V(x0 + hd + 0.00005, 0, 0), FACING_X);
}

// The head board (HB): a small perfboard on foam tape on the mini PC's top,
// where the head's 5 V comes in and the eyes' data is lifted to 5 V.
function headBoard(g) {
  const [w, d] = HB.size, t = HB.top;
  item('head-perfboard');
  pcb(g, [w, d], MATS.pcbGreen, V(0, 0, t - 0.0008), { perf: true });
  box(g, [w, d, 0.001], MATS.foam, V(0, 0, t - 0.0021));                                       // its foam tape
  item('head-terminal');
  terminal(g, V(HB.term[0], HB.term[1], t + 0.005), 2, MATS.cableBlue);
  item('head-cap');
  cyl(g, 0.004, 0.012, 'z', MATS.cap, V(HB.cap[0], HB.cap[1], t + 0.006), 20);
  cyl(g, 0.0039, 0.0004, 'z', MATS.capTop, V(HB.cap[0], HB.cap[1], t + 0.0122), 20);
  item('level-shifter');
  chip(g, [0.0064, 0.0193, 0.0033], V(HB.chip[0], HB.chip[1], t + 0.0022), '74AHCT125');
  for (const sx of [-1, 1]) for (let k = 0; k < 7; k++) box(g, [0.0012, 0.0005, 0.0012], MATS.pins, V(HB.chip[0] + sx * 0.0035, (k - 3) * 0.00254, t + 0.0008));
  cyl(g, 0.0009, 0.006, 'y', MATS.cableOrange, V(0.007, 0.0035, t + 0.001), 10);              // 330 ohm
  cyl(g, 0.0009, 0.006, 'y', MATS.cableBrown, V(0.007, -0.0035, t + 0.001), 10);              // 10 k pull-down
  header(g, V(HB.camHeader[0], HB.camHeader[1], t), 3, 'y');                                    // to the ESP32-CAM
  header(g, V(HB.eyeHeader[0], HB.eyeHeader[1], t), 3, 'y');                                    // to the right jewel
}

// One intact HP DHS-2111 2.0 6 W USB+P2 desktop speaker satellite (78 x 55 x
// 64 mm lying on its side), mounted straight (0 deg yaw) on the left or right
// side of the head and projecting 14.5 mm outward past the 136 mm visor like
// an ear. Modelled after the real HP DHS-2111: glossy piano-black rounded
// squircle body, inset satin-silver faceplate, black rubber surround roll, and
// a concave brushed-silver cone with a domed silver dust cap.
function earSpeaker(g, link) {
  const sy = link.name === 'speaker_left_link' ? 1 : -1;
  MATS.hpGloss ??= new THREE.MeshPhysicalMaterial({ color: 0x111215, roughness: 0.14, metalness: 0.05, clearcoat: 0.9, clearcoatRoughness: 0.12 });
  MATS.hpSilver ??= std({ color: 0xd0d5dc, roughness: 0.32, metalness: 0.35 });
  MATS.hpCone ??= std({ color: 0xdce1e7, roughness: 0.30, metalness: 0.35, side: THREE.DoubleSide });
  MATS.hpCap ??= std({ color: 0xedf1f5, roughness: 0.18, metalness: 0.42, side: THREE.DoubleSide });
  MATS.hpSurround ??= std({ color: 0x131417, roughness: 0.85, metalness: 0.04 });
  MATS.hpLogo ??= std({ color: 0x545960, roughness: 0.4, metalness: 0.3 });
  const extrudeY = (sh, depth, yStart, mat) => {
    const geo = new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: false, curveSegments: 24 });
    // FACING_Y extrudes along -y, so place at the +y end of the desired [y0, y1] span.
    return add(g, geo, mat, V(0, sy > 0 ? yStart + depth : -yStart, 0), FACING_Y);
  };
  item('speakers');
  // 1. Glossy piano-black rounded pebble/squircle cabinet (ends at y = 0.0208, behind the recessed cone!)
  add(g, new RoundedBoxGeometry(0.0772, 0.0476, 0.0632, 5, 0.014), MATS.hpGloss, V(0, -sy * 0.0030, 0));
  // 2. Glossy piano-black outer bezel lip carrying the cabinet smoothly forward around the silver faceplate
  {
    const lip = roundRect(0.075, 0.061, [0.0155, 0.0155, 0.0155, 0.0155]);
    const inner = new THREE.Path(); roundRect(0.0626, 0.0496, [0.0138, 0.0138, 0.0138, 0.0138], inner);
    lip.holes.push(inner);
    extrudeY(lip, 0.0062, 0.0204, MATS.hpGloss);
  }
  // 3. Satin-silver inset rounded-squircle faceplate with circular driver opening
  {
    const face = roundRect(0.0632, 0.0502, [0.014, 0.014, 0.014, 0.014]);
    face.holes.push(new THREE.Path().absarc(0, 0, 0.0204, 0, Math.PI * 2, true));
    extrudeY(face, 0.0020, 0.0242, MATS.hpSilver);
  }
  // 4. Black rubber half-roll surround ring + subtle inner silver rim + dark backing behind cone
  ring(g, 0.0196, 0.0022, 'y', MATS.hpSurround, V(0, sy * 0.0252, 0));
  // 5. Real 3D concave brushed-silver speaker cone + shiny convex dome dust cap (clear of cabinet at 0.0208!)
  {
    const flip = sy < 0 ? new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), Math.PI) : null;
    const conePts = [[0.0188, 0.0254], [0.0154, 0.0238], [0.0118, 0.0222], [0.0088, 0.0212]].map(([r, y]) => new THREE.Vector2(r, y));
    add(g, new THREE.LatheGeometry(conePts, 40), MATS.hpCone, null, flip);
    const capPts = [];
    for (let i = 0; i <= 12; i++) {
      const a = (i / 12) * (Math.PI / 2);
      capPts.push(new THREE.Vector2(0.0090 * Math.cos(a), 0.0212 + 0.0040 * Math.sin(a)));
    }
    add(g, new THREE.LatheGeometry(capPts, 32), MATS.hpCap, null, flip);
  }
  // 6. Subtle circular HP badge embossed on the top of the glossy shell (flush under the temple)
  cyl(g, 0.0052, 0.0002, 'z', MATS.hpLogo, V(0, sy * 0.001, 0.03165), 24);
  cyl(g, 0.0044, 0.00025, 'z', MATS.hpGloss, V(0, sy * 0.001, 0.03168), 24);
}

// The adult sunglasses (GLASSES), worn: the frame on the nose rest, two dark
// lenses over the eyes, the temples running straight back past the 136 mm visor
// and resting right on top of the angled HP DHS-2111 ear speakers, their tips
// curving down right behind the ears. A visual accessory: not in the URDF, the
// physics or the build; drawn only while SUNGLASSES.on.
function sunglasses(g, link, m, P) {
  part('sunglasses');
  const G = GLASSES, [lw, lh] = G.lens, [, , ez] = m.joints.eye_left_mount.origin.xyz;
  const back = P.front + G.standOff, fx = back + G.depth / 2;      // the frame's front, 4 mm thick
  const lensShape = (sh = new THREE.Shape()) => roundRect(lw, lh, [0.018, 0.018, 0.012, 0.012], sh);
  const yz = FACING_X;
  for (const sy of [1, -1]) {
    // the rim: the lens's outline grown by the rim, with the lens cut out
    const rim = roundRect(lw + 2 * G.rim, lh + 2 * G.rim, [0.0205, 0.0205, 0.0145, 0.0145]);
    const hole = new THREE.Path(); lensShape(hole); rim.holes.push(hole);
    add(g, new THREE.ExtrudeGeometry(rim, { depth: G.depth, bevelEnabled: false, curveSegments: 16 }), MATS.glassesFrame, V(back, sy * G.lensY, ez), yz);
    const lens = add(g, new THREE.ExtrudeGeometry(lensShape(), { depth: 0.0015, bevelEnabled: false, curveSegments: 16 }), MATS.glassesLens, V(fx - 0.00075, sy * G.lensY, ez), yz);
    lens.castShadow = false; lens.renderOrder = 11;                    // over the eyes' glow: the tint dims it
    // the end piece out to the hinge, and the hinge
    const outer = G.lensY + lw / 2 + G.rim, end = G.width / 2;
    box(g, [G.depth, end - outer + 0.001, 0.010], MATS.glassesFrame, V(fx, sy * (outer + end) / 2, ez + G.hinge - 0.002));
    // the temple: runs straight back past the 136 mm acrylic visor, resting on
    // top of the protruding HP DHS-2111 ear speaker ledge, then hooks down behind it
    const yHinge = sy * (end - G.temple[0] / 2), ySide = sy * Math.max(end - G.temple[0] / 2, P.W + G.temple[0] * 0.6 + 0.0010);
    const z = ez + G.hinge, x0 = back + G.depth, xCorner = P.front - BOX.corner, x1 = Math.min(x0 - (G.templeLen - G.tip), -0.056), R = 0.012;
    const arm = [V(x0, yHinge, z), V(P.front + 0.0035, ySide, z), V(xCorner, ySide, z), V(x1, ySide, z)];
    for (let i = 1; i <= 8; i++) { const a = (i / 8) * 1.2; arm.push(V(x1 - R * Math.sin(a), ySide, z - R * (1 - Math.cos(a)))); }
    arm.push(arm.at(-1).clone().addScaledVector(V(-Math.cos(1.2), 0, -Math.sin(1.2)), G.tip - R * 1.2));
    add(g, new THREE.TubeGeometry(new THREE.CatmullRomCurve3(arm), 24, G.temple[0] * 0.6, 8, false), MATS.glassesFrame);
  }
  // the bridge, between the rims, on the nose rest
  // (its bottom edge where the dome meets the frame's back, standOff out of the face)
  const seat = ez + NOSE.top - NOSE.r + Math.sqrt(NOSE.r ** 2 - G.standOff ** 2);
  box(g, [G.depth, G.bridge[0] + 0.002, G.bridge[1]], MATS.glassesFrame, V(fx, 0, seat + G.bridge[1] / 2));
  g.traverse((o) => { if (o.isMesh && o.userData.part === 'sunglasses') o.visible = SUNGLASSES.on; });
  part(link.name);
}

// The head: a bent 2 mm smoked acrylic U-shell (roof -> R10 bend -> continuous
// dead-front front visor -> R10 chin bend -> bottom lip) wrapping two intact
// HP DHS-2111 speaker satellites angled 12 deg outward like ears, over a 3 mm
// base floor, with the mini PC stick resting on top of both speakers.
function cubeHead(g, link, m) {
  const v = link.visuals[0], J = m.joints, { sheet, bend: R, plate, pad } = BOX;
  const eyes = [J.eye_left_mount, J.eye_right_mount].map((j) => j.origin.xyz), ez = eyes[0][2];
  const P = makeBoxHead(v.geometry.size, v.origin.xyz, eyes.map(([, y, z]) => [y, z]));
  const extrude = (sh, depth, seg = 16) => new THREE.ExtrudeGeometry(sh, { depth, bevelEnabled: false, curveSegments: seg });
  const circle = (x, y, r) => new THREE.Path().absarc(x, y, r, 0, Math.PI * 2, true);
  const fullW = 2 * P.W;
  const xBend = P.front - R, zTopB = P.top - R, zBotB = P.z0 + R;

  // Helper: 90-degree bent strip in (x, z) extruded across the full width along -y from +W.
  const bendStrip = (zCenter, a0, a1) => {
    const sh = new THREE.Shape(), rIn = R - sheet, N = 16;
    for (let i = 0; i <= N; i++) {
      const a = a0 + (a1 - a0) * (i / N);
      const x = xBend + R * Math.cos(a), z = zCenter + R * Math.sin(a);
      if (i === 0) sh.moveTo(x, z); else sh.lineTo(x, z);
    }
    for (let i = N; i >= 0; i--) {
      const a = a0 + (a1 - a0) * (i / N);
      sh.lineTo(xBend + rIn * Math.cos(a), zCenter + rIn * Math.sin(a));
    }
    sh.closePath();
    add(g, extrude(sh, fullW, 1), MATS.acrylic, V(0, P.W, 0), FACING_Y);
  };

  part('head-box'); item('head-box');
  // 1. Continuous dead-front 2 mm smoked acrylic front visor (only the 9 mm camera hole!)
  {
    const sh = new THREE.Shape([[-P.W, zBotB], [P.W, zBotB], [P.W, zTopB], [-P.W, zTopB]].map((p) => new THREE.Vector2(...p)));
    sh.holes.push(circle(0, ez, BOX.lens));
    add(g, extrude(sh, sheet, 24), MATS.acrylic, V(P.inside.front, 0, 0), FACING_X);
  }
  // 2. Smooth R10 top and bottom chin bends
  bendStrip(zTopB, 0, Math.PI / 2);
  bendStrip(zBotB, -Math.PI / 2, 0);
  // 3. Smoked acrylic top roof with 25 vent holes directly over the top-mounted mini PC
  {
    const sh = new THREE.Shape([[P.back, -P.W], [xBend, -P.W], [xBend, P.W], [P.back, P.W]].map((p) => new THREE.Vector2(...p)));
    for (const x of BOX.vents.x) for (const y of BOX.vents.y) sh.holes.push(circle(x, y, BOX.vents.r));
    add(g, extrude(sh, sheet, 16), MATS.acrylic, V(0, 0, P.inside.top));
  }
  // 4. Matte-black inner backing strips behind the visor (clear of the eye caps and OV5640)
  part('face'); item('eye-acrylic');
  {
    const mx = P.inside.front - 0.00015, mt = 0.0002;
    const zLo = ez - 0.0165, zHi = ez + 0.0165, yOut = 0.0475;
    box(g, [mt, fullW - 0.004, zTopB - zHi - 0.002], MATS.eyeCap, V(mx, 0, (zTopB + zHi) / 2 - 0.001));
    box(g, [mt, fullW - 0.004, zLo - zBotB - 0.002], MATS.eyeCap, V(mx, 0, (zLo + zBotB) / 2 + 0.001));
    for (const sy of [1, -1]) {
      box(g, [mt, P.W - 0.002 - yOut, zHi - zLo], MATS.eyeCap, V(mx, sy * (P.W - 0.002 + yOut) / 2, ez));
    }
  }
  part('head-box');
  // 5. Base floor bolted to the neck U-bracket; speakers sit on vibration pads above the bolt plate
  item('head-lid');
  box(g, [xBend - P.back, fullW, BOX.lidFloor - 0.0001], MATS.abs, V((xBend + P.back) / 2, 0, P.z0 + BOX.lidFloor / 2));
  // 6. Matte-black 2 mm side & rear infill trim plates closing the gaps around the
  //    straight HP DHS-2111 ear speakers, front visor bay, top roof and rear centre bay
  //    (leaving a 92 x 17 mm rear window for the mini PC ports and an 18 x 15 mm bottom cable notch)
  {
    const trimT = 0.002, spFront = 0.0246, zLo = P.rim + 0.0002, zHi = P.inside.top - 0.0002;
    const rArc = R - sheet - 0.0004, aBot = -Math.asin((zBotB - zLo) / rArc), N = 10;
    const cheek = new THREE.Shape();
    cheek.moveTo(spFront, zLo);
    cheek.lineTo(xBend + rArc * Math.cos(aBot), zLo);
    for (let i = 1; i <= N; i++) {
      const a = aBot + (0 - aBot) * (i / N);
      cheek.lineTo(xBend + rArc * Math.cos(a), zBotB + rArc * Math.sin(a));
    }
    cheek.lineTo(xBend + rArc, zTopB);
    for (let i = 1; i <= N; i++) {
      const a = (Math.PI / 2) * (i / N);
      cheek.lineTo(xBend + rArc * Math.cos(a), zTopB + rArc * Math.sin(a));
    }
    cheek.lineTo(spFront, zTopB + rArc);
    cheek.closePath();
    const cheekGeo = extrude(cheek, trimT, 1);
    const railLen = spFront - 0.0002 - (P.back + 0.0002), railX = (P.back + 0.0002 + spFront - 0.0002) / 2;
    // Four tiny spandrel corner gussets closing the R14 rounded corners around the HP DHS-2111 speaker
    const spX = J.speaker_left_mount.origin.xyz[0], spZ = J.speaker_left_mount.origin.xyz[2];
    const spHw = 0.0392, spHh = 0.0322, spR = 0.0145;
    const cornerGeos = [[1, 1, 0, Math.PI / 2], [-1, 1, Math.PI / 2, Math.PI], [-1, -1, Math.PI, 1.5 * Math.PI], [1, -1, 1.5 * Math.PI, 2 * Math.PI]].map(([sx, sz, a0, a1]) => {
      const cx0 = spX + sx * (spHw - spR), cz0 = spZ + sz * (spHh - spR);
      const sh = new THREE.Shape();
      sh.moveTo(spX + sx * spHw, spZ + sz * spHh);
      sh.lineTo(cx0 + spR * Math.cos(a0), cz0 + spR * Math.sin(a0));
      for (let i = 1; i <= 8; i++) {
        const a = a0 + (a1 - a0) * (i / 8);
        sh.lineTo(cx0 + spR * Math.cos(a), cz0 + spR * Math.sin(a));
      }
      sh.closePath();
      return extrude(sh, trimT, 1);
    });
    for (const sy of [1, -1]) {
      // Front curved cheek sealing the side between the visor/bends and the speaker front
      add(g, cheekGeo, MATS.abs, V(0, sy > 0 ? P.W : -P.W + trimT, 0), FACING_Y);
      // Corner gussets hugging the four R14 rounded corners of the HP DHS-2111 speaker
      for (const cg of cornerGeos) add(g, cg, MATS.abs, V(0, sy > 0 ? P.W : -P.W + trimT, 0), FACING_Y);
      // Upper side rail closing the 18 mm slot between speaker top and smoked acrylic roof
      box(g, [railLen, trimT, zHi - 0.0984], MATS.abs, V(railX, sy * (P.W - trimT / 2), (0.0984 + zHi) / 2));
      // Lower side trim closing the 2.6 mm vibration-pad gap under the speaker
      box(g, [railLen, trimT, 0.0336 - zLo], MATS.abs, V(railX, sy * (P.W - trimT / 2), (zLo + 0.0336) / 2));
    }
    // Rear infill cover plates (x in [-0.0558, -0.0544], 0.4 mm behind the speakers' rear face)
    const rx = P.back + 0.0009, rt = 0.0014;
    // Center bay between the speakers (above the 18 x 15 mm bottom notch for the 5 V lead)
    box(g, [rt, 0.0542, 0.0980 - 0.0465], MATS.abs, V(rx, 0, (0.0465 + 0.0980) / 2));
    box(g, [rt, 0.0241, 0.0463 - zLo], MATS.abs, V(rx, 0.01505, (zLo + 0.0463) / 2));
    box(g, [rt, 0.0121, 0.0463 - zLo], MATS.abs, V(rx, -0.02105, (zLo + 0.0463) / 2));
    // Upper rear corner flanks framing the 92 x 17 mm mini PC port & exhaust bay
    box(g, [rt, 0.0218, zHi - 0.0984], MATS.abs, V(rx, 0.0549, (0.0984 + zHi) / 2));
    box(g, [rt, 0.0178, zHi - 0.0984], MATS.abs, V(rx, -0.0569, (0.0984 + zHi) / 2));
  }
  // Bolt plate + countersunk bolts
  const [px, py] = plate.at, zp = P.rim + plate.t;
  item('bolt-plate');
  box(g, [plate.x, plate.y, plate.t], MATS.aluminium, V(px, py, P.rim + plate.t / 2));
  item('bracket-bolts');
  for (const [x, y] of BOX.bolts) cyl(g, 0.0029, 0.0002, 'z', MATS.blackSteel, V(x, y, zp + 0.0001), 16);
  // Foam pads: 2.6 mm rubber/foam spacers under each HP DHS-2111 ear speaker (clearing the bolt plate)
  // and 0.8 mm double-sided foam strips on top of both speakers carrying the mini PC
  item('pc-foam');
  const spTop = J.speaker_left_mount.origin.xyz[2] + 0.032;
  for (const sy of [1, -1]) {
    box(g, [0.048, 0.018, 0.0026], MATS.foam, V(-0.015, sy * 0.053, P.rim + 0.0015));
    box(g, [0.044, 0.014, pad - 0.0002], MATS.foam, V(J.mini_pc_mount.origin.xyz[0], sy * 0.050, spTop + pad / 2));
  }

  // Nose rest & optional adult sunglasses
  part('face');
  item('nose-rest');
  {
    const dome = new THREE.SphereGeometry(NOSE.r, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2);
    add(g, dome, MATS.rubber, V(P.front, 0, ez + NOSE.top - NOSE.r), new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), -Math.PI / 2));
  }
  sunglasses(g, link, m, P);
  // Neck U-bracket under the base floor
  const bot = P.z0;
  part('neck-bracket');
  for (const y of [0.0185, -0.0335]) box(g, [0.024, 0.004, bot - 0.004], MATS.bracket, V(0, y, (bot - 0.004) / 2));
  box(g, [0.030, 0.056, 0.004], MATS.bracket, V(0, -0.0075, bot - 0.002));
  item('bracket-bolts');
  for (const [x, y] of BOX.bolts) {
    cyl(g, 0.0031, 0.0024, 'z', MATS.steel, V(x, y, bot - 0.0052), 6);
    cyl(g, 0.0015, 0.0006, 'z', MATS.blackSteel, V(x, y, bot - 0.0067), 10);
  }
}

// The neck's pan stage, in neck_link's frame (z up the pan axis, origin
// on the bearing's top): the printed hub — its spool through the 6803, its
// 30T teeth under the neck plate in the belt's plane, the turntable on top —
// two lugs the tilt MG996R's ears screw to, and the MG996R lying on it,
// shaft along y at the tilt joint, horn to the left.
function cubeNeck(g, link, m) {
  part('neck-servo'); item('neck-turntable');
  const tilt = m.joints.neck_tilt.origin.xyz, D = SERVO_DIMS.mg996r, N = NECK;
  const pan = m.joints.neck_pan.origin.xyz, tt = 0.003, sp = 0.001;  // the turntable's thickness; the spacer ring under it (its top where it was, 4 mm up)
  const bore = 0.0065, ri = N.bearing.id / 2 - 0.0002;              // the hub is hollow (13 mm): the leads come up through it
  const ringZ = (ro, rin, z0, z1, mat = MATS.lid) => {             // turned, not extruded: an extruded ring trips the parts audit's BVH test
    const geo = new THREE.LatheGeometry([[rin, 0], [ro, 0], [ro, z1 - z0], [rin, z1 - z0], [rin, 0]].map(([r, z]) => new THREE.Vector2(r, z)), 32);
    geo.rotateX(Math.PI / 2);
    return add(g, geo, mat, V(0, 0, z0));
  };
  {
    // the turntable, with the slot the leads leave the bore by, back and to
    // the left: the MG996R lies over the axis, so the slot runs out to a tab
    // beside its top face, behind the horn, where the leads come up
    const sh = new THREE.Shape();
    sh.moveTo(-0.040, -0.032); sh.lineTo(0.020, -0.032); sh.lineTo(0.020, 0.010); sh.lineTo(-0.002, 0.010); sh.lineTo(-0.002, 0.021);
    sh.lineTo(-0.028, 0.021); sh.lineTo(-0.028, 0.010); sh.lineTo(-0.040, 0.010); sh.lineTo(-0.040, -0.032);
    const ex = -0.018, ey = 0.0125, a = Math.atan2(ey, ex), h = new THREE.Path();
    h.absarc(0, 0, bore, a + Math.PI / 2, a + Math.PI * 1.5, false);
    h.absarc(ex, ey, bore, a - Math.PI / 2, a + Math.PI / 2, false);
    h.closePath();
    sh.holes.push(h);
    add(g, new THREE.ExtrudeGeometry(sh, { depth: tt, bevelEnabled: false, curveSegments: 16 }), MATS.lid, V(0, 0, sp));
  }
  ringZ(N.r30 - 0.0004, bore, N.belt - pan[2] - 0.004, N.belt - pan[2] + 0.004, MATS.pulley);    // its 30T teeth, printed (drawn at the root, under the belt)
  for (const dz of [-0.004, 0.004]) ringZ(N.r30 + 0.0015, bore, N.belt - pan[2] + dz - 0.0004, N.belt - pan[2] + dz + 0.0004, MATS.pulley);
  ringZ(ri, bore, N.belt - pan[2] + 0.0044, 0);                      // the spool, from the teeth up through the bearing
  {
    // its key, and round it the spacer ring glued under the turntable,
    // both open toward the slot (145°): the leads leave over the bearing
    // (a ring with a straight 16 mm channel cut out of it toward the slot,
    // as tools/print-parts.py cuts them)
    const open = (r0, r1, z0, z1) => {
      const w = 0.008, rot = (145 * Math.PI) / 180, a1 = Math.asin(w / r1), a0 = Math.asin(Math.min(1, w / r0));
      const P = (r, t) => [r * Math.cos(t + rot), r * Math.sin(t + rot)];
      const sh = new THREE.Shape();
      sh.moveTo(...P(r1, a1));
      sh.absarc(0, 0, r1, a1 + rot, 2 * Math.PI - a1 + rot, false);
      sh.lineTo(...P(r0, -a0));
      sh.absarc(0, 0, r0, 2 * Math.PI - a0 + rot, a0 + rot, true);
      sh.closePath();
      add(g, new THREE.ExtrudeGeometry(sh, { depth: z1 - z0, bevelEnabled: false, curveSegments: 24 }), MATS.lid, V(0, 0, z0));
    };
    open(bore, ri, 0, sp + tt - 0.0002);
    open(N.bearing.id / 2 + 0.0001, 0.0095, 0.0001, sp);
  }
  ringZ(0.0095, ri, N.belt - pan[2] + 0.0044, N.belt - pan[2] + 0.005);   // its shoulder on the inner race
  // the MG996R on its side: shaft along +y (its top face to the left), the body back along -x
  const sy = -0.011 + 0.037 / 2;                                     // its top face
  const q = new THREE.Quaternion().setFromAxisAngle(V(1, 0, 0), -Math.PI / 2).multiply(new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), Math.PI));   // local z -> +y, the body back along -x
  const earY = sy - D.H + D.ear + 0.00125;
  for (const x of [-0.0351, 0.0144]) box(g, [0.007, 0.005, tilt[2] + D.W / 2 - tt - sp], MATS.lid, V(x, earY - 0.00375, tt + sp + (tilt[2] + D.W / 2 - tt - sp) / 2));   // the lugs, at the ears' holes
  item('mg996r');
  servoUp(g, V(0, sy, tilt[2]), q, D, { horn: 0.0095 });
}

// The ballast: a stack of steel washers on a bolt, on the module's floor.
function ballast(g, link) {
  const { radius: r, length: l } = link.visuals[0].geometry, n = Math.round(l / 0.0025);
  for (let i = 0; i < n; i++) cyl(g, r, 0.0022, 'z', MATS.steel, V(0, 0, -l / 2 + 0.00125 + i * 0.0025), 24);
  cyl(g, 0.003, l + 0.008, 'z', MATS.chip, V(0, 0, 0.002), 12);                          // the bolt
  cyl(g, 0.0065, 0.004, 'z', MATS.chip, V(0, 0, l / 2 + 0.004), 6);                      // its nut
}

// Along the axle from the wheel's centre: the hex adapter's middle, the nut's.
const WHEEL_HUB = { adapter: 0.0075, nut: 0.0242 };

// RC monster-truck wheel: a treaded tyre, a spoked rim, a hex hub.
function wheel(g, link, sy) {
  const c = link.collisions[0].geometry, R = c.radius, W = c.length;
  const prof = [];
  for (let i = 0; i <= 10; i++) { const t = i / 10; prof.push(new THREE.Vector2(R * (0.985 + 0.015 * Math.sin(t * Math.PI)), -W / 2 + t * W)); }
  prof.unshift(new THREE.Vector2(R * 0.72, -W / 2)); prof.push(new THREE.Vector2(R * 0.72, W / 2));
  add(g, new THREE.LatheGeometry(prof, 48), MATS.tyre);
  for (let i = 0; i < 24; i++) {
    const a = i / 24 * Math.PI * 2;
    box(g, [0.006, W * 0.9, 0.004], MATS.tyre, V(Math.cos(a) * (R + 0.001), 0, Math.sin(a) * (R + 0.001)),
      new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), -a));
  }
  cyl(g, R * 0.72, W * 0.5, 'y', MATS.rim, V(0, 0, 0), 48, R * 0.72);
  cyl(g, R * 0.68, W * 0.52, 'y', MATS.chip, V(0, 0, 0), 48, R * 0.68);
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * Math.PI * 2;
    box(g, [R * 0.6, W * 0.3, 0.010], MATS.rim, V(Math.cos(a) * R * 0.36, sy * W * 0.12, Math.sin(a) * R * 0.36),
      new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), -a));
  }
  cyl(g, 0.012, 0.014, 'y', MATS.hub, V(0, sy * W * 0.22, 0), 6);
  // What drives it: an aluminium 12 mm hex adapter in the hub's inner end,
  // set-screwed to the axle's flat; what holds it on: an M5 nylock on the
  // axle's threaded end.
  item('hex-adapters');
  cyl(g, 0.0069, 0.007, 'y', MATS.pulley, V(0, sy * WHEEL_HUB.adapter, 0), 6);
  cyl(g, 0.0046, 0.005, 'y', MATS.steel, V(0, sy * WHEEL_HUB.nut, 0), 6);
}

// Build the detail group for one link, or null if the link is a pure frame.
export function buildDetails(link, model) {
  const fn = PARTS[link.name];
  if (!fn) return null;
  const g = new THREE.Group();
  part(link.name);
  ITEM = LINK_ITEMS[link.name] ?? null;
  fn(g, link, model);
  part(null);
  const meshes = [];
  g.traverse((o) => {
    if (!o.isMesh) return;
    o.userData.link = link.name; o.userData.base = o.material; o.userData.part ??= link.name;
    o.userData.item = o.userData.item ?? o.userData.part;
    meshes.push(o);
  });
  return { group: g, meshes };
}

// ---------------------------------------------------------------- cables
// Each cable is a list of anchors in link frames, one or more wires laid side
// by side along it, and optionally a plug at either end. The tubes are rebuilt
// every frame in world space, so they follow the neck. The wiring is
// docs/03-hardware.md's, for the two cubes:
//
//   bank C1 ─USB-C─▶ PD trigger 20 V ─▶ fuse 5 A ─▶ switch ─┬▶ shield VMOT (+2 × 2200 µF) ─▶ 2 steppers
//                                                           └▶ 6 V buck (+2 × 2200 µF) ─▶ controller 6 V ─▶ 5 servos
//   bank C2 ─USB-C─▶ mini PC (head) ··Wi-Fi··▶ ESP32-S3 ─I²C─▶ MPU-6050
//   bank USB-A 5 V ─▶ head board (470 µF) ─┬▶ ESP32-CAM ··Wi-Fi··▶ mini PC (video; eyes' commands back)
//                                         └▶ right eye ─▶ left eye, data from ESP32-CAM GPIO13 via the 74AHCT125
const P = MOD.pd, F = MOD.fuse, R = MOD.rocker, Bk = MOD.buck;
const servoPin = (i, z = PLUG_TOP) => ['mcu_link', 0.035, SERVO_HEADERS[i], z];
const J = [0.044, -0.067, 0.002];       // where the 20 V splits: to the controller, and to the XL4016
export const CABLES = [
  // Routed around every part, not through it (checked with an exact
  // triangle test against the drawn parts, at rest and in the arm poses):
  // over the bank, along the right wall under the bank's hook, past the
  // shelf's edges and through the gap behind it, up the inner side of the
  // left arm. Points are in the frame of the link named first.
  //
  // bank C1 -> PD trigger: right-angle at the bank, over its top and down
  // the right wall into the trigger's USB-C, which faces up.
  { wires: ['cableBlack'], r: 0.0018, ends: ['usbc', 'usbc'], pts: [
    ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbC[0], 0.079], ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbC[0], 0.105],
    ['base_link', -0.058, -0.030, 0.098], ['base_link', -0.064, -0.062, 0.090], ['base_link', P[0], P[1] + 0.0026, P[2] + 0.045],
    ['base_link', P[0], P[1] + 0.0026, P[2] + 0.019]] },
  // 20 V: PD trigger's terminal -> along the wall under the bank's hook -> the fuse's far end ...
  { wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', P[0], P[1] + 0.009, P[2] - 0.011], ['base_link', P[0] + 0.012, -0.063, P[2] - 0.016], ['base_link', -0.030, -0.063, 0.012],
    ['base_link', -0.006, -0.064, 0.022], ['base_link', 0.004, -0.066, 0.045], ['base_link', 0.003, -0.070, 0.062], ['base_link', F[0] + 0.0155, F[1], F[2]]] },
  // ... the fuse's near end -> the rocker switch ...
  { wires: ['cableRed'], r: 0.0011, pts: [
    ['base_link', F[0] - 0.0155, F[1], F[2]], ['base_link', -0.040, -0.066, 0.066], ['base_link', -0.047, -0.060, 0.062], ['base_link', R[0], R[1] + 0.017, R[2]]] },
  // ... the switch -> under the hook, along the wall past the capacitors -> the split (J).
  { wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', R[0] + 0.004, R[1] + 0.017, R[2] - 0.005], ['base_link', -0.043, -0.061, 0.030], ['base_link', -0.010, -0.064, 0.014],
    ['base_link', 0.020, -0.066, 0.006], ['base_link', ...J]] },
  // J -> over the 20 V capacitors -> the controller's 20 V terminal.
  { wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', ...J], ['base_link', 0.036, -0.060, 0.006], ['base_link', 0.030, -0.042, 0.004], ['base_link', 0.029, -0.040, -0.006],
    ['mcu_link', -0.036, 0.017, 0.003]] },
  { wires: ['cableRed', 'cableBlack'], r: 0.0009, pts: [['base_link', ...MOD.capsV[0], MOD.shelfZ + 0.034], ['base_link', (MOD.capsV[0][0] + MOD.capsV[1][0]) / 2, -0.058, MOD.shelfZ + 0.040], ['base_link', ...MOD.capsV[1], MOD.shelfZ + 0.034]] },
  // J -> beside the shelf's right edge -> down to the XL4016's input under it.
  { wires: ['cableRed', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', ...J], ['base_link', 0.060, -0.068, -0.004], ['base_link', 0.069, -0.068, -0.030], ['base_link', 0.069, -0.066, -0.044],
    ['base_link', 0.068, -0.060, -0.043], ['base_link', Bk[0] - 0.007, Bk[1] - 0.0265, Bk[2] + 0.019]] },
  // 6 V: the XL4016's output -> under the shelf to its left edge -> up past
  // it -> over the servo-rail capacitors -> the controller's 6 V terminal.
  { wires: ['cableYellow', 'cableBlack'], r: 0.0011, pts: [
    ['base_link', Bk[0] - 0.007, Bk[1] + 0.026, Bk[2] + 0.019], ['base_link', 0.068, 0.004, -0.043], ['base_link', 0.068, 0.040, -0.043],
    ['base_link', 0.068, 0.068, -0.040], ['base_link', 0.066, 0.068, -0.015], ['base_link', 0.058, 0.064, 0.002], ['base_link', 0.050, 0.052, 0.004],
    ['base_link', 0.044, 0.040, -0.006], ['mcu_link', 0.036, 0.004, 0.003]] },
  // The tilt servo's header -> up the front, clear of the arm servos -> under
  // the pan hub, up through its hollow spool (panning twists the leads along
  // the axis instead of dragging them round it) and out of the turntable's
  // slot -> round the back of the lying MG996R to its lead's exit.
  { wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, ends: [ON_PINS('servo', [1, 0, 0]), null], pts: [
    servoPin(0), servoPin(0, 0.016), ['base_link', 0.071, 0.026, 0.020], ['base_link', 0.068, 0.010, 0.045],
    ['base_link', 0.058, -0.003, 0.058], ['base_link', 0.047, -0.002, 0.066], ['neck_link', 0.002, -0.003, -0.018], ['neck_link', 0.002, -0.003, -0.012],
    ['neck_link', 0.002, -0.003, -0.004], ['neck_link', 0.000, 0.000, 0.0026], ['neck_link', -0.008, 0.010, 0.0026], ['neck_link', -0.010, 0.0125, 0.009],
    ['neck_link', -0.024, 0.0125, 0.010], ['neck_link', -0.040, 0.008, 0.009], ['neck_link', -0.040, -0.020, 0.010], ['neck_link', -0.034, -0.027, 0.010], ['neck_link', -0.030, -0.026, 0.010]] },
  // The pan servo's header -> up the front right, under the servo plate -> the MG90S's lead, out of its far end.
  { wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, ends: [ON_PINS('servo', [1, 0, 0]), null], pts: [
    servoPin(4), servoPin(4, 0.016), ['base_link', 0.070, 0.012, 0.022], ['base_link', 0.068, -0.004, 0.044],
    ['base_link', 0.066, -0.022, 0.050], ['base_link', 0.064, -0.030, 0.050], ['base_link', 0.0585, -0.030, 0.049]] },
  // Each TMC2208 -> over the board's back edge, down through the gap behind
  // the shelf, over the motors -> down between them -> its stepper's
  // connector, on the motor's inner face.
  ...[['motor_left_link', 1, DRIVERS[1]], ['motor_right_link', -1, DRIVERS[0]]].map(([m, sy, dx]) => (
    { wires: ['cableRed', 'cableBlue', 'cableGreen', 'cableBlack'], r: 0.0006, ends: [ON_PINS('dupont', [1, 0, 0]), 'jst'], pts: [
      ['mcu_link', dx, 0.029, PLUG_TOP], ['mcu_link', dx, 0.031, PLUG_TOP + 0.004], ['mcu_link', dx, 0.033, -0.002],
      ['base_link', 0.0135, dx, -0.030], ['base_link', 0.0138, dx, -0.034], ['base_link', 0.0155, sy * 0.005, -0.041],
      ['base_link', 0.026, sy * 0.004, -0.046], [m, 0, -sy * 0.034, 0.012], [m, 0, -sy * 0.024, 0.012]] })),
  // I2C: a 4-pin Dupont housing on the controller's IMU header -> off the
  // board's edge, along it to the back, down the gap behind the shelf, just
  // above the right motor -> a 4-pin Dupont on the GY-521's first four pins
  // (VCC, GND, SCL, SDA).
  { wires: ['cableRed', 'cableBlack', 'cableBlue', 'cableYellow'], r: 0.0006, ends: [ON_PINS('dupont', [0, 1, 0]), ON_PINS('dupont', [0, 1, 0])], pts: [
    ['mcu_link', -0.038, IMU_HEADER_Y, PLUG_TOP], ['mcu_link', -0.039, IMU_HEADER_Y + 0.002, PLUG_TOP + 0.004], ['mcu_link', -0.041, 0.008, 0.006],
    ['base_link', 0.030, -0.041, -0.012], ['base_link', 0.015, -0.040, -0.016],
    ['base_link', 0.0135, -0.034, -0.032], ['base_link', 0.0135, -0.010, -0.040], ['base_link', 0.020, -0.004, -0.050], ['imu_link', -0.008, -0.00381, 0.0213],
    ['imu_link', -0.008, -0.00381, 0.0173]] },
  // The shoulder and elbow headers -> to the undersides of their servos.
  ...[[1, ARM_DRIVE.shoulderY - 0.0225], [2, ARM_DRIVE.elbowY - 0.0225]].map(([i, y]) => ({ wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0007, ends: [ON_PINS('servo', [1, 0, 0]), null], pts: [
    servoPin(i), servoPin(i, 0.016), ['base_link', 0.058, y, 0.004], ['base_link', 0.050, y, 0.0185]] })),
  // The crossbar's header -> up the gap by the left wall, over its top edge
  // and down outside it -> across the upper arm's plane 24 mm BELOW the
  // shoulder pivot: the arm only sweeps the upper half (83° back to 97°
  // forward), so nothing ever passes there -> up the OUTER side of the
  // upper arm, outboard of the forearm too -> round the elbow outboard of
  // its boss -> the forearm's outer side -> its MG90S.
  { wires: ['cableBrown', 'cableRed', 'cableOrange'], r: 0.0006, ends: [ON_PINS('servo', [1, 0, 0]), null], pts: [
    servoPin(3), servoPin(3, 0.016), ['base_link', 0.056, 0.056, -0.005], ['base_link', 0.058, 0.066, 0.015], ['base_link', 0.056, 0.067, 0.060],
    ['base_link', 0.052, 0.072, 0.084], ['base_link', 0.048, 0.084, 0.092], ['base_link', 0.046, 0.088, 0.062],
    ['base_link', 0.034, 0.093, 0.058], ['base_link', 0.022, 0.1296, 0.054], ['base_link', 0.020, 0.1376, 0.060],
    ['lift_arm_link', 0, 0.1376, 0.022], ['lift_arm_link', 0, 0.1376, 0.070], ['lift_arm_link', 0, 0.1376, 0.110], ['lift_arm_link', 0, 0.1406, 0.130],
    ['lift_forearm_link', 0, 0.1376, 0.020], ['lift_forearm_link', 0, 0.1376, 0.060], ['lift_forearm_link', 0, 0.1393, 0.0825]] },
  // The two leads that cross the neck, both power: bank C2 -> the mini PC,
  // and a bank USB-A -> the head board. Up from the bank, forward low over
  // the arms' tube (under the plane the turntable sweeps), down beside the
  // neck plate, under the pan hub and up through its hollow spool with the
  // tilt servo's lead -> along the turntable's slot under the MG996R and up
  // beside its top face, cable-tied there -> a loop behind the head for
  // the tilt -> in through the opening in the box's rear wall. Only the length inside
  // the spool twists when the head pans; the ~80 mm of slack before the
  // module's top takes it up.
  // bank C2 -> a right-angle plug in the top-mounted mini PC's USB-C through the open rear.
  { wires: ['cableBlack'], r: 0.0022, ends: ['usbc', 'usbcL'], pts: [
    ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbC[1], 0.079], ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbC[1], 0.100],
    ['base_link', -0.034, 0.028, 0.104], ['base_link', -0.010, 0.0255, 0.090], ['base_link', 0.012, 0.0245, 0.0865], ['base_link', 0.022, 0.0245, 0.0869], ['base_link', 0.030, 0.024, 0.0860],
    ['base_link', 0.034, 0.022, 0.080], ['base_link', 0.036, 0.014, 0.0695], ['base_link', 0.041, 0.003, 0.068],
    ['neck_link', -0.0015, -0.001, -0.018], ['neck_link', -0.0015, -0.001, -0.012], ['neck_link', -0.0015, -0.001, -0.004], ['neck_link', -0.003, 0.002, 0.0024],
    ['neck_link', -0.0125, 0.010, 0.0024], ['neck_link', -0.0155, 0.0125, 0.009], ['neck_link', -0.028, 0.016, 0.013],
    ['head_link', -0.066, PC_PORTS.usbC, 0.026], ['head_link', -0.066, PC_PORTS.usbC, 0.072], ['head_link', -0.062, PC_PORTS.usbC, 0.1055],
    ['mini_pc_link', -0.036, PC_PORTS.usbC, 0], ['mini_pc_link', -0.027, PC_PORTS.usbC, 0]] },
  // bank USB-A -> the head board's screw terminal on the base floor between the ear speakers.
  { wires: ['cableRed', 'cableBlack'], r: 0.0011, ends: ['usba', null], pts: [
    ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbA[2], 0.079], ['powerbank_link', BANK_PORTS.x, BANK_PORTS.usbA[2], 0.112],
    ['base_link', -0.030, 0.012, 0.108], ['base_link', -0.012, 0.0195, 0.090], ['base_link', 0.012, 0.0195, 0.0865], ['base_link', 0.022, 0.0195, 0.0869], ['base_link', 0.030, 0.0195, 0.0860],
    ['base_link', 0.034, 0.0185, 0.080], ['base_link', 0.037, 0.010, 0.0705], ['base_link', 0.042, 0.0045, 0.068],
    ['neck_link', 0.000, 0.0035, -0.018], ['neck_link', 0.000, 0.0035, -0.012], ['neck_link', 0.000, 0.0035, -0.004], ['neck_link', -0.002, 0.005, 0.0024],
    ['neck_link', -0.017, 0.0115, 0.0024], ['neck_link', -0.021, 0.0125, 0.009], ['neck_link', -0.032, 0.012, 0.012], ['neck_link', -0.048, 0.004, 0.012],
    ['head_link', -0.064, -0.006, 0.024], ['head_link', -0.062, -0.006, 0.041], ['head_link', -0.046, -0.006, 0.041],
    ['head_board_link', -0.024, -0.006, 0.0005], ['head_board_link', -0.0152, -0.006, -0.0004]] },
  // The head board -> the ESP32-CAM: straight up the central channel between the ear speakers.
  { wires: ['cableRed', 'cableBlack', 'cableGreen'], r: 0.0006,
    ends: [ON_PINS('servo', [0, 1, 0]), { kind: 'dupont', dir: [-1, 0, 0], across: [0, 0, 1] }], pts: [
    ['head_board_link', HB.camHeader[0], HB.camHeader[1], HB_PLUG_TOP], ['head_board_link', HB.camHeader[0], HB.camHeader[1], 0.022],
    ['head_link', 0.010, -0.009, 0.072], ['head_link', 0.014, -0.011, 0.081],
    ['esp32cam_link', -0.025, -CAM.rowY, camPinZ(5.5)], ['esp32cam_link', CAM.back - CAM.spacer - 0.014, -CAM.rowY, camPinZ(5.5)]] },
  // The head board -> the right jewel: up the central channel and over the right ear's front-top.
  { wires: ['cableRed', 'cableBlack', 'cableGreen'], r: 0.0006, ends: [ON_PINS('servo', [0, 1, 0]), null], pts: [
    ['head_board_link', HB.eyeHeader[0], HB.eyeHeader[1], HB_PLUG_TOP], ['head_board_link', HB.eyeHeader[0], HB.eyeHeader[1], 0.024],
    ['head_link', 0.018, 0.006, 0.086], ['head_link', 0.022, -0.016, 0.104], ['head_link', 0.028, -0.024, 0.102],
    ['eye_right_link', -0.0195, 0.006, 0.009], ['eye_right_link', -0.0165, 0.006, 0.006]] },
  // The chain: right jewel -> over the upright ESP32-CAM's top edge -> left jewel.
  { wires: ['cableRed', 'cableBlack', 'cableGreen'], r: 0.0006, pts: [
    ['eye_right_link', -0.0165, 0.006, 0.003], ['eye_right_link', -0.0195, 0.008, 0.012], ['head_link', 0.032, -0.012, 0.111],
    ['head_link', 0.032, 0.012, 0.111], ['eye_left_link', -0.0195, -0.008, 0.012], ['eye_left_link', -0.0165, -0.006, 0.003]] },
  // Mini PC P2 audio out -> main right HP DHS-2111 ear speaker (shortened rear lead).
  { wires: ['cableBlack'], r: 0.0012, pts: [
    ['mini_pc_link', -0.026, PC_PORTS.p2, 0], ['head_link', -0.060, PC_PORTS.p2, 0.1055],
    ['head_link', -0.063, -0.045, 0.086], ['speaker_right_link', -0.044, 0.008, 0.006], ['speaker_right_link', -0.039, 0.008, 0.006]] },
  // Mini PC free USB-A -> main right HP DHS-2111 ear speaker (5 V power, shortened rear lead).
  { wires: ['cableRed', 'cableBlack'], r: 0.0010, pts: [
    ['mini_pc_link', -0.026, PC_PORTS.usbA[0], 0], ['head_link', -0.061, PC_PORTS.usbA[0], 0.1055],
    ['head_link', -0.064, -0.020, 0.086], ['head_link', -0.064, -0.046, 0.066],
    ['speaker_right_link', -0.044, 0.016, -0.004], ['speaker_right_link', -0.039, 0.016, -0.004]] },
  // Inter-speaker cable: right HP DHS-2111 -> left HP DHS-2111 across the back.
  { wires: ['cableBlack'], r: 0.0010, pts: [
    ['speaker_right_link', -0.039, -0.006, -0.012], ['head_link', -0.062, -0.048, 0.054],
    ['head_link', -0.062, 0.048, 0.054], ['speaker_left_link', -0.039, 0.006, -0.012]] },
];

// Each cable's build step, in the order above (build.js shows a cable from
// the step that lays it).
// ... and what each one is, for the parts lists (build.js names them).
const CABLE_ITEMS = [
  'cable-usb-pd', 'wire-pd-fuse', 'wire-fuse-switch', 'wire-switch-split', 'wire-split-controller', 'wire-caps-20v', 'wire-split-xl4016',
  'wire-6v', 'lead-neck', 'lead-pan', 'lead-stepper-left', 'lead-stepper-right', 'lead-imu', 'lead-shoulder', 'lead-elbow', 'lead-mg90s',
  'cable-usb-pc', 'lead-head-power', 'lead-cam', 'lead-eyes', 'lead-eyes-chain',
  'lead-amp-p2', 'lead-amp-usb', 'lead-speaker-left',
];
const CABLE_PARTS = [
  'usb-pd', 'wire-20v', 'wire-20v', 'wire-20v', 'wire-20v', 'wire-20v', 'wire-20v', 'wire-6v', 'lead-neck', 'lead-pan',
  'lead-steppers', 'lead-steppers', 'lead-imu', 'lead-arms', 'lead-arms', 'lead-mg90s', 'usb-pc', 'lead-head', 'head-wiring', 'head-wiring', 'head-wiring',
  'head-wiring', 'head-wiring', 'head-wiring',
];
if (CABLE_PARTS.length !== CABLES.length) throw new Error(`details.js: ${CABLES.length} cables, ${CABLE_PARTS.length} build parts`);
if (CABLE_ITEMS.length !== CABLES.length) throw new Error(`details.js: ${CABLES.length} cables, ${CABLE_ITEMS.length} items`);
CABLES.forEach((c, i) => { c.part = CABLE_PARTS[i]; c.item = CABLE_ITEMS[i]; });

// The cables of a body: the current one's, v2's or v3's.
const legWiring = (model) => legs.legCables({ CABLES, ON_PINS, PLUG_TOP, DRIVERS, buck: LEG_FRONT_BUCK, J, PIN_TOP: 0.0008 + 0.0025 + 0.014, model });
export const cablesFor = (model) => (twoArms(model) ? armsV3.armCables({ base: legWiring(model), J }) : onLegs(model) ? legWiring(model) : CABLES);

// Plug bodies, length along the cable.
const PLUGS = {
  usbc: [0.0085, 0.0035, 0.020], usba: [0.016, 0.0075, 0.030], usbb: [0.016, 0.014, 0.030],
  // right-angle plugs, short along the cable: where there is no room for a straight one
  usbcL: [0.004, 0.004, 0.008], usbaL: [0.016, 0.008, 0.010],
  servo: [0.008, 0.0035, 0.014], dupont: [0.0102, 0.0025, 0.014], jst: [0.010, 0.0045, 0.008],
};

// Side vectors along a curve's seg+1 spaced points, parallel-transported
// (no twist) from a given start side (sides[0]) or end side (sides[1]), or
// from the curve's own normal at the start.
function ribbonSides(curve, seg, sides) {
  const t = Array.from({ length: seg + 1 }, (_, k) => curve.getTangentAt(k / seg));
  const out = new Array(seg + 1);
  const fromEnd = !sides[0] && sides[1];
  const order = fromEnd ? [...t.keys()].reverse() : [...t.keys()];
  let s = (sides[0] ?? sides[1] ?? curve.computeFrenetFrames(1, false).normals[0]).clone();
  for (const k of order) {
    const next = s.clone().addScaledVector(t[k], -s.dot(t[k]));
    if (next.lengthSq() > 1e-8) s = next.normalize();
    out[k] = s.clone();
  }
  return out;
}

// A plug, its length along local +y, the port end at -y: the mesh is its
// body (what the audits test), the rest are children.
function plugMesh(kind) {
  const [w, h, l] = PLUGS[kind];
  const kid = (parent, size, mat, y, x = 0, z = 0, r = 0) => {
    const m = new THREE.Mesh(r ? new RoundedBoxGeometry(size[0], size[1], size[2], 2, r) : new THREE.BoxGeometry(...size), mat);
    m.position.set(x, y, z); m.castShadow = true; parent.add(m);
    return m;
  };
  if (kind === 'usbc' || kind === 'usba' || kind === 'usbcL' || kind === 'usbaL' || kind === 'usbb') {
    // metal shell at the port end, moulded body behind it, a strain relief
    const a = kind.startsWith('usba') || kind === 'usbb', L = kind.endsWith('L');
    const tip = a ? [0.012, 0.012, 0.0045] : [0.0083, 0.0065, 0.0025];
    const tipLen = L ? Math.min(tip[1], l * 0.45) : tip[1];
    const bodyLen = l - tipLen, bw = a ? w : w + 0.002, bh = a ? h : h + 0.002;
    const body = new THREE.Mesh(new RoundedBoxGeometry(bw, bodyLen, bh, 3, Math.min(bh, bw) * 0.3), MATS.overmold);
    body.castShadow = true;
    const shift = tipLen / 2;                                // body sits behind the tip
    body.geometry.translate(0, shift, 0);
    kid(body, [tip[0], tipLen, tip[2]], MATS.shell, -l / 2 + tipLen / 2, 0, 0, a ? 0 : tip[2] * 0.45);
    if (!L) kid(body, [bw * 0.55, 0.004, bh * 0.6], MATS.overmold, l / 2 + 0.0015, 0, 0, bh * 0.25);   // strain relief
    if (a) for (const x of [-0.0035, 0.0035]) kid(body, [0.002, 0.0005, 0.0008], MATS.pinHole, -l / 2 + 0.002, x, tip[2] / 2 + 0.0002);
    return body;
  }
  if (kind === 'servo' || kind === 'dupont') {
    // A black housing on the header pins, a cell per pin. On its face the
    // window where each contact's latch shows; a servo's (JR) has its
    // polarising ridge down one side and its back end stepped. The wires
    // enter at the back, one per cell.
    const n = Math.round(w / 0.00254), x = (i) => (i - (n - 1) / 2) * 0.00254;
    const body = new THREE.Mesh(new RoundedBoxGeometry(w, l, h, 2, 0.0003), MATS.overmold);
    body.castShadow = true;
    for (let i = 0; i < n; i++) {
      kid(body, [0.0011, 0.0002, 0.0011], MATS.pinHole, -l / 2 - 0.00005, x(i), 0);                    // pin entry
      kid(body, [0.0012, 0.0030, 0.0002], MATS.pinHole, -l / 2 + 0.0045, x(i), h / 2 + 0.00005);       // contact window
      kid(body, [0.0011, 0.0002, 0.0011], MATS.gold, l / 2 + 0.00005, x(i), 0);                         // crimp, at the back
    }
    if (kind === 'servo') {
      kid(body, [w * 0.92, 0.0050, 0.0007], MATS.overmold, -l / 2 + 0.0035, 0, -h / 2 - 0.00035);      // the ridge
      kid(body, [w, 0.0035, h * 0.15], MATS.overmold, l / 2 - 0.00175, 0, h / 2 + h * 0.075);          // stepped back end
    }
    return body;
  }
  // JST-XH: cream nylon, ribbed, its latch on top
  const body = new THREE.Mesh(new THREE.BoxGeometry(w, l, h), MATS.nylon);
  body.castShadow = true;
  kid(body, [w * 0.35, l * 0.45, 0.0009], MATS.nylon, -l * 0.1, 0, h / 2 + 0.00045);
  for (let i = 0; i < 4; i++) kid(body, [0.0004, l * 0.9, h + 0.0004], MATS.nylon, 0, -w / 2 + (i + 0.5) * w / 4, 0);
  return body;
}

export class Cables {
  constructor(scene, defs = CABLES) {
    this.items = defs.map((c) => {
      if (c.rod) {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(c.rod[0], 1, c.rod[1]), MATS[c.mat]);
        mesh.castShadow = true; scene.add(mesh);
        return { def: c, rod: mesh, meshes: [], plugs: [], world: c.pts.map(() => new THREE.Vector3()) };
      }
      const meshes = c.wires.map((mat) => {
        const mesh = new THREE.Mesh(new THREE.BufferGeometry(), MATS[mat]);
        mesh.castShadow = true; mesh.frustumCulled = false; scene.add(mesh);
        return mesh;
      });
      // An end is a plug kind, laid along the cable; or { kind, dir, across }
      // in its anchor link's frame: dir from the port out along the wires,
      // across the way its pin row runs. Either way the cable leaves the
      // plug's back, at the end's point.
      const plugs = (c.ends ?? []).map((end) => {
        if (!end) return null;
        const spec = typeof end === 'string' ? { kind: end } : end;
        const [, , l] = PLUGS[spec.kind];
        const mesh = plugMesh(spec.kind);
        scene.add(mesh);
        return { mesh, l, dir: spec.dir && new THREE.Vector3(...spec.dir), across: spec.across && new THREE.Vector3(...spec.across), port: new THREE.Vector3() };
      });
      return { def: c, meshes, plugs, world: c.pts.map(() => new THREE.Vector3()) };
    });
    this.up = new THREE.Vector3(0, 1, 0);
    this.side = new THREE.Vector3();
    this.on = true;
    this.shown = null;             // build parts on the robot so far; null is all of them
    this.current = null;           // the parts the current build step adds, lit
    this.hiMats = new Map();
  }
  // linkGroups: link name -> Object3D with a current world matrix.
  update(linkGroups) {
    for (const it of this.items) {
      if (!this.#isShown(it)) continue;
      let ok = true;
      it.def.pts.forEach(([link, x, y, z], i) => {
        const g = linkGroups.get(link);
        if (!g) { ok = false; return; }
        it.world[i].set(x, y, z).applyMatrix4(g.matrixWorld);
      });
      if (!ok) continue;
      if (it.rod) { this.#placeRod(it, linkGroups); continue; }
      const curve = new THREE.CatmullRomCurve3(it.world, false, 'catmullrom', 0.6);
      const n = it.meshes.length, seg = 18 + 4 * it.world.length;
      const base = curve.getSpacedPoints(seg);
      const sides = [null, null];                        // a set plug's pin row, in world: where a ribbon starts flat
      it.plugs.forEach((pl, i) => {
        if (!pl) return;
        const u = i === 0 ? 0 : 1, p = curve.getPointAt(u);
        if (pl.dir) {
          // Set by the port: the plug runs from the port to the cable's end.
          const m = linkGroups.get(it.def.pts[i === 0 ? 0 : it.def.pts.length - 1][0]).matrixWorld;
          const dir = pl.dir.clone().transformDirection(m), x = pl.across.clone().transformDirection(m);
          x.addScaledVector(dir, -x.dot(dir)).normalize();
          pl.mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, dir, new THREE.Vector3().crossVectors(x, dir)));
          pl.mesh.position.copy(p).addScaledVector(dir, -pl.l / 2);
          pl.port.copy(p).addScaledVector(dir, -pl.l);
          sides[i] = x;
        } else {
          const dir = curve.getTangentAt(u);
          if (i === 1) dir.negate();                      // pointing away from the port, along the cable
          pl.mesh.position.copy(p).addScaledVector(dir, pl.l / 2);
          pl.mesh.quaternion.setFromUnitVectors(this.up, dir);
          pl.port.copy(p);
        }
      });
      // Several wires lie side by side, a flat ribbon: the side vector is
      // carried along the curve without twisting, from a set plug's pin row
      // when there is one, so the wires leave the housing in its row.
      const offs = n > 1 ? ribbonSides(curve, seg, sides) : null;
      it.meshes.forEach((mesh, i) => {
        let pts = base;
        if (offs) {
          const off = (i - (n - 1) / 2) * it.def.r * 2.1;
          pts = base.map((p, k) => p.clone().addScaledVector(offs[k], off));
        }
        mesh.geometry.dispose();
        mesh.geometry = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), seg, it.def.r, 6, false);
      });
    }
  }
  // A straight bar between its two anchors, its flat face to the robot's side.
  #placeRod(it, linkGroups) {
    const [a, b] = it.world, dir = b.clone().sub(a), len = dir.length();
    dir.divideScalar(len);
    const side = new THREE.Vector3().setFromMatrixColumn(linkGroups.get('base_link').matrixWorld, 1).normalize();
    const x = side.addScaledVector(dir, -side.dot(dir)).normalize(), z = new THREE.Vector3().crossVectors(x, dir);
    it.rod.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, dir, z));
    it.rod.position.copy(a).add(b).multiplyScalar(0.5);
    it.rod.scale.set(1, len + 0.010, 1);
  }
  setVisible(on) { this.on = on; this.#apply(); }
  // World box around the cables of the given build parts, as last laid.
  boxOf(parts, box) {
    for (const it of this.items) if (parts.has(it.def.part) && this.#isShown(it)) for (const p of it.world) box.expandByPoint(p);
    return box;
  }
  // The build tutorial: which cables are in yet, and which to light.
  setBuild(shown, current) { this.shown = shown; this.current = current; this.#apply(); }
  setHover(id) { this.hovered = id; this.#apply(); }
  #isShown(it) { return this.on && (!this.shown || this.shown.has(it.def.part)); }
  #apply() {
    for (const it of this.items) {
      const on = this.#isShown(it), lit = !!this.current?.has(it.def.part), hover = !!this.hovered && it.def.item === this.hovered;
      const objs = [it.rod, ...it.meshes, ...it.plugs.flatMap((pl) => (pl ? [pl.mesh, ...pl.mesh.children] : []))].filter(Boolean);
      for (const o of objs) {
        o.visible = on;
        o.userData.base ??= o.material;
        o.material = hover ? this.#lit(o.userData.base, 0x4fd0ff, 0.9) : lit ? this.#lit(o.userData.base) : o.userData.base;
      }
    }
  }
  #lit(base, color = 0xd2603a, intensity = 0.55) {
    const key = `${base.uuid}:${color}`;
    let m = this.hiMats.get(key);
    if (!m) {
      m = base.clone();
      m.emissive = new THREE.Color(color); m.emissiveIntensity = intensity;
      this.hiMats.set(key, m);
    }
    return m;
  }
}
