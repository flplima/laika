// The head's shell: an off-the-shelf ABS project box, the Patola PB-112TE,
// lying flat with its lid down: the lid is the head's floor and stays on the
// neck, the box lifts off it upward. Its long side runs across (y), and one
// 124 x 53 mm side wall is the face. In the head's frame (x forward, y left,
// z up, origin on the tilt pivot), from the URDF's head box (its outside) and
// the numbers below. Pure maths, no three.js: the drawing (details.js) and
// the arms' keep-out (control.js) both read the shape from here.
//
// DRAWING marks a number from the manufacturer's drawing; every other one
// about the box is an ESTIMATE to measure on the real one. The cuts are ours.

export const BOX = {
  lid: 0.003,                      // DRAWING: 56 mm tall with the lid, 53 without
  wall: 0.00225,                   // ~2 mm nominal; 2.25 fits the drawing's outside (124 x 84.5) less its inside (119-120 x 80), and leaves 50.75 of its 49-51 mm of depth
  corner: 0.003,                   // outside vertical corners, radius (ESTIMATE)
  // The four lid-screw posts: DRAWING centres 111 (y) x 71.5 (x) mm apart,
  // 6-7 mm across (the worst, 7, here), the full depth.
  post: { dx: 0.0715, dy: 0.111, r: 0.0035 },
  // The four bosses on the closed face, now the ceiling: DRAWING, 6 x 4 mm,
  // 55 x 44.5 mm apart (that 55 runs along the long side is an ESTIMATE).
  boss: { dx: 0.0445, dy: 0.055, r: 0.003, h: 0.004 },

  // ---- what we cut
  // Each eye's window, centred on the eye, and the 2 mm smoked acrylic glued
  // behind it: its inner edge 2 mm past the window, its outer edge 1.5,
  // because the front post stands there; each front post loses a nick to it.
  window: { w: 0.034, h: 0.026, r: 0.011 },
  glass: { inner: 0.019, outer: 0.0185, h: 0.032, r: 0.011, t: 0.002, glue: 0.0001 },
  lens: 0.0045,                    // the camera's hole, radius (9 mm)
  // The rear wall's one opening, a notch up from the wall's free edge so the
  // box lifts off over the cables: y from, y to, its height, corner radius.
  opening: { y: [-0.026, 0.042], h: 0.024, r: 0.004 },
  // Vents in the top over the mini PC: 6 mm holes on a 10 mm grid.
  vents: { x: [-0.028, -0.018, -0.008, 0.002, 0.012], y: [-0.020, -0.010, 0, 0.010, 0.020], r: 0.003 },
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
  const { wall, lid, post, boss } = BOX;
  const at = ({ dx, dy }) => [1, -1].flatMap((sx) => [1, -1].map((sy) => [cx + sx * dx / 2, sy * dy / 2]));
  return {
    front, back, W, z0, top,
    rim: z0 + lid,                 // where the box meets its lid: the inside's floor
    inside: { front: front - wall, back: back + wall, W: W - wall, top: top - wall },
    posts: at(post), bosses: at(boss), eyes,
    corners: [front, back].flatMap((x) => [W, -W].flatMap((y) => [z0, top].map((z) => [x, y, z]))),
  };
}
