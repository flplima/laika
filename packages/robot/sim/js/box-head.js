// The head's shell: an off-the-shelf black ABS IP65 junction box,
// 160 x 110 x 90 mm, lying flat with its flanged lid DOWN: the lid (20 mm
// tall skirt, 3 mm bottom floor) is the head's floor and stays on the neck,
// its perimeter seam 20 mm up across the lower face visually simulating a
// mouth, while the upper body (70 mm) lifts off upward for service. Its long
// side runs across (y), and one 160 x 90 mm side is the face. In the head's
// frame (x forward, y left, z up, origin on the tilt pivot), from the URDF's
// head box (its outside) and the numbers below. Pure maths, no three.js: the
// drawing (details.js) and the arms' keep-out (control.js) both read the shape
// from here.
//
// Dimensions outside (160 x 110 x 90 mm) come from the listing; wall
// thickness, lid skirt height, corner radius and internal posts/bosses are
// ESTIMATES to measure on the real box. The cuts are ours.

export const BOX = {
  lid: 0.020,                      // flanged lid total height (ESTIMATE): seam 20 mm up simulates a mouth
  lidFloor: 0.003,                 // lid's bottom wall thickness, where the U-bracket bolts through (ESTIMATE)
  seam: 0.002,                     // visible recessed perimeter seam / gasket groove between lid and upper body
  wall: 0.003,                     // ~3 mm ABS wall (160 x 110 x 90 outside -> 154 x 104 x 84 inside, ESTIMATE)
  corner: 0.006,                   // outside vertical corners, radius (ESTIMATE from listing photos)
  // The four corner lid-screw posts: centres 146 (y) x 96 (x) mm apart,
  // 9 mm across (ESTIMATE), running up into the upper body.
  post: { dx: 0.096, dy: 0.146, r: 0.0045 },
  // Four small PCB bosses on the closed face, now the ceiling (ESTIMATE).
  boss: { dx: 0.070, dy: 0.120, r: 0.003, h: 0.005 },

  // ---- what we cut
  // Each eye's window, centred on the eye, and the 2 mm smoked acrylic glued
  // behind it. With 160 mm width the eyes sit 73 mm apart, 12.5 mm clear of
  // the front corner posts (no post filing needed).
  window: { w: 0.034, h: 0.026, r: 0.011 },
  glass: { inner: 0.019, outer: 0.019, h: 0.032, r: 0.011, t: 0.002, glue: 0.0001 },
  lens: 0.0045,                    // the camera's hole, radius (9 mm)
  // The rear wall's one opening, a notch up from the upper body's bottom edge
  // (at the lid seam) so the lid stays uncut and the upper box lifts off over
  // the cables: y from, y to, its height above the seam, corner radius.
  opening: { y: [-0.026, 0.042], h: 0.024, r: 0.004 },
  // Vents in the top over the mini PC: 6 mm holes on a 10 mm grid (5 x 7 = 35).
  vents: { x: [-0.030, -0.020, -0.010, 0, 0.010], y: [-0.030, -0.020, -0.010, 0, 0.010, 0.020, 0.030], r: 0.003 },
  // Circular 19-hole ear speaker grilles on both side walls, centred on the two
  // stripped C3Tech SP-301BK 50 mm drivers (1 centre + 6 at 8 mm + 12 at 16 mm).
  ears: { x: -0.010, z: 0.084, r: 0.002, rings: [[0, 1], [0.008, 6], [0.016, 12]] },
  // The plate inside the lid that spreads the U-bracket's four M3 bolts:
  // 2 mm aluminium, their countersunk heads flush in it, nuts under the bracket.
  plate: { x: 0.040, y: 0.056, at: [0, -0.0075], t: 0.002 },
  bolts: [[0.010, 0.010], [-0.010, 0.010], [0.010, -0.025], [-0.010, -0.025]],
  pad: 0.001,                      // foam between that plate and the mini PC
};

// The box from the URDF's head_link visual (size, origin), and the eyes'
// centres ([y, z] each) when the drawing needs the windows.
export function makeBoxHead(size, origin, eyes = []) {
  const [cx, , cz] = origin, half = size.map((s) => s / 2);
  const front = cx + half[0], back = cx - half[0], W = half[1], z0 = cz - half[2], top = cz + half[2];
  const { wall, lid, lidFloor, post, boss } = BOX;
  const at = ({ dx, dy }) => [1, -1].flatMap((sx) => [1, -1].map((sy) => [cx + sx * dx / 2, sy * dy / 2]));
  return {
    front, back, W, z0, top,
    rim: z0 + lidFloor,            // inside floor of the lid tray (bolt plate + mini PC sit here)
    seam: z0 + lid,                // where the flanged lid meets the upper body: the mouth line
    inside: { front: front - wall, back: back + wall, W: W - wall, top: top - wall },
    posts: at(post), bosses: at(boss), eyes,
    corners: [front, back].flatMap((x) => [W, -W].flatMap((y) => [z0, top].map((z) => [x, y, z]))),
  };
}
