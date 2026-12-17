// The wheel module's shell as laser-cut panels of 3 mm smoked grey acrylic: what
// to cut (outlines and holes, for tools/acrylic-panels.mjs) and what screws
// into them (brackets, bearings, pillow blocks, for details.js) — one source,
// so the cut files and the model cannot drift apart. The small parts cut from
// the same sheet (the bearings' retaining rings, the pillow blocks' layers)
// come from here too.
//
// Pure numbers, no three.js: the tool runs in Node. Everything is in metres
// in the module's frame (base_link: x forward, y left, z up, origin at the
// box's centre) except the panels' 2D outlines, which are in millimetres as
// seen from outside each panel.
//
// Nothing here is printed (2026-10-26: there is no printer; what cannot be
// cut or bought goes to a print service, and only the arms' tube sleeves
// that touch these panels do).
//
// The joinery. The two side walls are the full 160 x 175 mm; front, back and
// floor sit between them, the floor between all four walls. Steel L brackets
// from a furniture kit (20 x 20 mm, one hole per leg, for M4 — measure the
// ones that arrive before cutting: the holes here are a guess) hold the
// corners wherever the inside leaves room for one: every vertical corner near
// the top, the front-left one near the bottom too (the XL4016 fills the
// front-right one), and the floor along both sides and at the front. The back
// edge of the floor has the ballast and the bank against it and gets none.
//
// 3 mm, not 4 (2026-10-26): one sheet for everything the laser cuts, the head
// and shelf included. The outside stays 160 x 160 x 175, so the inside gains
// 1 mm a side; the floor, held only by its brackets, sits 1 mm up between the
// walls (FLOOR_TOP), so everything standing on it stays where it was. Every
// corner is rounded (ROUND, and the tube slot's mouth): acrylic cracks from a
// sharp corner.
//
// The axles. A 3 mm sheet cannot hold a press-fit bearing, and there is no
// room inside the wall for a second seat — the 60T pulley sits 1 mm off it.
// So each stub axle runs in two flanged F625ZZ: the outer through a 16 mm
// hole in the wall, its flange outside, held by an acrylic ring screwed over
// it; the inner in a pillow block on the floor beside the bank, four layers
// of the same acrylic glued together, its flange on the pulley's side. The
// arms' tube runs in a printed sleeve through each wall.

export const WALL = 0.003;          // acrylic thickness
export const FLOOR_TOP = 0.004;     // the floor's top above the walls' bottom edges (its 3 mm, 1 mm up)
export const ROUND = 0.001, SLOT_ROUND = 0.0015;   // corner radii: every panel and cut-out, the tube slot's mouth
export const PILLOW_LAYERS = 4;     // each pillow block: 12 mm of glued sheet
export const M3 = 0.0034, M4 = 0.0045, M6 = 0.0065, SLEEVE = 0.018, F625 = 0.016;   // hole diameters
// The F625ZZ: 5 mm bore, 16 mm across, 5 mm wide, an 18 mm flange 1 mm thick.
export const BEARING = { od: 0.016, w: 0.005, flange: 0.018, ft: 0.001 };
// A steel L bracket from the kit: leg, width, thickness, the hole's distance from the inside of the corner.
export const ANGLE = { leg: 0.020, width: 0.015, t: 0.0015, hole: 0.012 };
// The NEMA 17 bracket (bent steel L): the upright the motor's face bolts to,
// the foot under the motor, their thickness. The foot's two holes, on the
// motor's centre line fore and aft, 12 mm either side; slotted in the foot,
// round in the floor. The upright must stay under 47 mm: the shelf is 2 mm
// above it (measure the one that arrives; a taller one gets cut down).
export const NEMA_L = { up: 0.045, foot: 0.030, width: 0.042, t: 0.0025, holes: 0.012 };
export const ROCKER = [0.019, 0.0135];                    // rocker switch cut-out, w x h

// Where the parts that are not URDF links sit, as far as the panels care:
// the rocker switch through the right wall, the XL4016 screwed to the
// front, the shelf whose rail screws to the front.
// The neck's pan stage, in the module's frame (see the URDF's neck_pan): a
// 3 mm acrylic plate flush with the top edge over the front right of the
// open top, its 6803 bearing on the pan axis, the MG90S hanging under it by
// its ears 30 mm to the right, belted 1:1 to the hub; the plate's front edge
// on a flange on the front wall (the two holes the tilt servo's bracket had),
// its right edge on a flange on the right wall. x0 stops 3 mm behind the
// bearing, 1.6 mm over the arms' tube.
export const NECK = { x0: 0.026, y1: 0.016, top: 0.0875, t: 0.003, bearing: { od: 0.026, id: 0.017, w: 0.005 },
  servo: [0.042, -0.030], belt: 0.079, r30: 0.00955, frontHoles: [0.060, 0.080], frontY: -0.031, rightHoles: [0.050, 0.066], rightZ: 0.0785 };

// Where each leg's leads leave the side wall, for the module on legs: x, z.
export const LEG_EXIT = [0.050, -0.028];

export const PLACES = {
  rocker: [-0.050, -0.0785, 0.055],
  buck: [0.0752, -0.030, -0.060],
  shelfZ: -0.035,
};

// dims: { X, Y, Z, axle, lift, bank, B, motor, imu, ballast, rocker, buck, shelfZ }
// (positions in the module frame, as in the URDF; B the bank's size). With
// `hip` (the hip axis, for the module on legs) the walls carry hips instead of
// axles: no axle sleeves, pillow blocks or motor feet, a hole for each hip's
// bearing and its block's screws and one for the leg's leads, and what stood
// in the hip servos' or the XL4016's new place moved aside. With `armExit` (x, z:
// two separate arms, outside the walls) there is no tube across and no slot.
export function moduleLayout(d) {
  const { X, Y, Z } = d, w = WALL;
  const xi = X / 2 - w, yi = Y / 2 - w, zf = -Z / 2 + FLOOR_TOP;   // inner faces, the floor's top
  const bankTop = d.bank[2] + d.B[2] / 2, b1 = d.bank[0] + d.B[0] / 2;

  // ------------------------------------------------ what screws to the shell
  // Each item: where it is (3D), and the holes it needs in which panel.
  const brackets = [];      // { at: [x,y,z], kind: 'corner' | 'floorSide' | 'floorFront', sx, sy }
  for (const sx of [1, -1]) for (const sy of [1, -1]) brackets.push({ kind: 'corner', sx, sy, at: [sx * xi, sy * yi, 0.060] });
  brackets.push({ kind: 'corner', sx: 1, sy: 1, at: [xi, yi, d.hip ? -0.049 : -0.060] });
  for (const sy of [1, -1]) brackets.push({ kind: 'floorSide', sx: 0, sy, at: [-0.030, sy * yi, zf] });
  brackets.push({ kind: 'floorFront', sx: 1, sy: 0, at: [xi, d.hip ? 0.066 : 0.050, zf] });

  const standoffs = d.hip ? [[0.049, 0.0105], [0.049, -0.0105], [0.062, 0.035]] : [[0.054, 0.010], [0.054, -0.010], [0.062, 0.035]];   // under the shelf
  const sleeves = [];       // through the side walls: the axle's F625ZZ under its ring, the tube's printed sleeve: { at, flange, screws }
  for (const sy of [1, -1]) {
    if (!d.hip) sleeves.push({ what: 'axle', sy, at: [d.axle[0], sy * Y / 2, d.axle[2]], flange: 0.0165, screws: [90, 210, 330] });
    // The tube's axis is only 9.5 mm under the top edge, so its hole is an
    // open slot from the top (the tube drops in), its sleeve's screws below.
    if (!d.armExit) sleeves.push({ what: 'tube', sy, at: [d.lift[0], sy * Y / 2, d.lift[2]], flange: 0.017, screws: [225, 270, 315], slot: true });
  }
  // The pillow blocks: 24 mm wide (4 mm of acrylic either side of the
  // bearing), 12 mm thick (four layers), 16 mm over the axle.
  const pillows = (d.hip ? [] : [-1, 1]).map((sy) => ({ sy, at: [-0.002, sy * 0.050, d.axle[2]], size: [0.024, 0.012], top: d.axle[2] + 0.016 }));

  // Holes, as 3D points on a panel; turned into each panel's 2D below.
  const holes = { left: [], right: [], front: [], back: [], floor: [] };
  const slots = { left: [], right: [], front: [], back: [], floor: [] };   // open from the panel's top edge
  const side = (sy) => (sy > 0 ? 'left' : 'right');
  for (const b of brackets) {
    const [x, y, z] = b.at;
    const a = ANGLE.hole;
    if (b.kind === 'corner') {
      holes[side(b.sy)].push({ p: [x - b.sx * a, b.sy * Y / 2, z], d: M4 });
      holes[b.sx > 0 ? 'front' : 'back'].push({ p: [b.sx * X / 2, y - b.sy * a, z], d: M4 });
    } else if (b.kind === 'floorSide') {
      holes[side(b.sy)].push({ p: [x, b.sy * Y / 2, zf + a], d: M4 });
      holes.floor.push({ p: [x, y - b.sy * a, -Z / 2], d: M4 });
    } else {
      holes.front.push({ p: [X / 2, y, zf + a], d: M4 });
      holes.floor.push({ p: [x - a, y, -Z / 2], d: M4 });
    }
  }
  for (const s of sleeves) {
    if (s.slot) slots[side(s.sy)].push({ p: s.at, d: SLEEVE });
    else holes[side(s.sy)].push({ p: s.at, d: s.what === 'axle' ? F625 : SLEEVE, kind: 'sleeve' });
    for (const a of s.screws) {
      const r = (a * Math.PI) / 180, R = s.flange - 0.0035;   // 2 mm of acrylic left between screw and opening
      holes[side(s.sy)].push({ p: [s.at[0] + R * Math.cos(r), s.at[1], s.at[2] + R * Math.sin(r)], d: M3, kind: 'flange' });
    }
  }
  for (const p of pillows) for (const dx of [-0.006, 0.006]) holes.floor.push({ p: [p.at[0] + dx, p.at[1], -Z / 2], d: M3 });
  for (const sy of [1, -1]) holes[side(sy)].push({ p: [d.bank[0], sy * Y / 2, bankTop - 0.024], d: M3 });   // the bank's hooks
  for (const [x, y] of d.ballast) holes.floor.push({ p: [x, y, -Z / 2], d: M6, kind: 'bolt' });
  if (!d.hip) for (const sy of [1, -1]) for (const dx of [-NEMA_L.holes, NEMA_L.holes]) {
    holes.floor.push({ p: [d.motor[0] + dx, sy * (d.motor[1] + 0.020 - NEMA_L.foot / 2), -Z / 2], d: M3 });   // the motor brackets' feet
  }
  for (const [x, y] of standoffs) holes.floor.push({ p: [x, y, -Z / 2], d: M3 });   // shelf standoffs
  if (d.hip) for (const sy of [1, -1]) {                             // the hips: the bearing's hole, the block's four M3
    holes[side(sy)].push({ p: [d.hip[0], sy * Y / 2, d.hip[2]], d: 0.0262, kind: 'opening' });
    holes[side(sy)].push({ p: [LEG_EXIT[0], sy * Y / 2, LEG_EXIT[1]], d: 0.012, kind: 'opening' });
    for (const dx of [-0.0145, 0.0145]) for (const dz of [-0.0145, 0.0145]) holes[side(sy)].push({ p: [d.hip[0] + dx, sy * Y / 2, d.hip[2] + dz], d: M3 });
  }
  if (d.armExit) for (const sy of [1, -1]) holes[side(sy)].push({ p: [d.armExit[0], sy * Y / 2, d.armExit[1]], d: 0.014, kind: 'opening' });   // two separate arms: their leads
  for (const dx of [-0.008, 0.008]) for (const dy of [-0.006, 0.006]) holes.floor.push({ p: [d.imu[0] + dx, dy, -Z / 2], d: M3 });
  holes.floor.push({ p: [b1 + 0.008, 0, -Z / 2], d: M3 });                                      // the bank's foot bracket
  const rail = d.hip ? [0.036, 0.066] : [0.008, 0.068];              // the shelf's front rail, along y
  for (const y of d.hip ? [0.042, 0.060] : [0.015, 0.060]) holes.front.push({ p: [X / 2, y, d.shelfZ - 0.0035], d: M3 });   // the shelf's front rail
  for (const z of NECK.frontHoles) holes.front.push({ p: [X / 2, NECK.frontY, z], d: M3 });           // the neck plate's front flange
  for (const x of NECK.rightHoles) holes.right.push({ p: [x, -Y / 2, NECK.rightZ], d: M3 });          // and its right one
  for (const dy of [-0.0275, 0.0275]) for (const dz of [-0.0185, 0.0185]) holes.front.push({ p: [X / 2, d.buck[1] + dy, d.buck[2] + dz], d: M3 });   // the XL4016
  const cutouts = { right: [{ p: [d.rocker[0], -Y / 2, d.rocker[2]], size: ROCKER }] };

  // ------------------------------------------------ the panels, in 2D (mm)
  // u to the right and v up, seen from outside (the floor from below, front
  // at the top). Flip any panel over and it is its own mirror image, so the
  // view only matters for reading the labels.
  const mm = (v) => Math.round(v * 1e4) / 10;
  const panels = [
    { name: 'left', title: 'Left wall', size: [X, Z], uv: ([x, , z]) => [-x, z] },
    { name: 'right', title: 'Right wall', size: [X, Z], uv: ([x, , z]) => [x, z] },
    { name: 'front', title: 'Front', size: [Y - 2 * w, Z], uv: ([, y, z]) => [y, z] },
    { name: 'back', title: 'Back', size: [Y - 2 * w, Z], uv: ([, y, z]) => [-y, z] },
    { name: 'floor', title: 'Floor', size: [Y - 2 * w, X - 2 * w], uv: ([x, y]) => [y, x] },
  ].map((pn) => ({
    name: pn.name, title: pn.title, size: pn.size.map(mm),
    holes: holes[pn.name].map((h) => { const [u, v] = pn.uv(h.p); return { u: mm(u), v: mm(v), d: mm(h.d) }; }),
    cutouts: (cutouts[pn.name] ?? []).map((c) => { const [u, v] = pn.uv(c.p); return { u: mm(u), v: mm(v), w: mm(c.size[0]), h: mm(c.size[1]) }; }),
    slots: slots[pn.name].map((c) => { const [u, v] = pn.uv(c.p); return { u: mm(u), v: mm(v), d: mm(c.d) }; }),
  }));

  // ------------------------------------------------ small parts, same sheet
  // The axles' retaining rings: over each outer bearing's flange, on the
  // three screws round it. The pillow blocks' layers: four each, glued,
  // the bearing in the outer two, its flange against the outer face; two M3
  // from under the floor into the block's bottom edge, drilled and tapped
  // after gluing on the joint between the middle two layers.
  const parts = [];
  if (!d.hip) {
    const ring = sleeves.find((s) => s.what === 'axle'), pb = pillows[0];
    const ph = pb.top - zf, pz = d.axle[2] - zf - ph / 2;            // the layer's height, its hole above its centre
    parts.push(
      { name: 'ring', title: 'Bearing ring', count: 2, circle: true, size: [mm(2 * ring.flange), mm(2 * ring.flange)],
        holes: [{ u: 0, v: 0, d: 11 }, ...ring.screws.map((a) => { const r = (a * Math.PI) / 180, R = ring.flange - 0.0035; return { u: mm(R * Math.cos(r)), v: mm(R * Math.sin(r)), d: mm(M3) }; })] },
      { name: 'pillow', title: 'Pillow layer', count: 2 * PILLOW_LAYERS, size: [mm(pb.size[0]), mm(ph)], holes: [{ u: 0, v: mm(pz), d: mm(F625) }] },
    );
  }

  return { w, xi, yi, zf, brackets, sleeves, pillows, standoffs, rail, holes, cutouts, panels, parts, bankTop, b1 };
}
