// The head's shell: a single sheet of 2 mm smoked acrylic bent in a U
// (top roof -> R10 bend -> continuous dead-front front visor -> R10 chin bend
// -> bottom lip) over a 3 mm base floor, closed around the sides and back by
// matte-black 2 mm infill trim plates around two straight HP DHS-2111 desktop
// speakers (78 x 55 x 64 mm lying on their side, projecting 14.5 mm outward on
// each side like ears), with the mini PC stick resting on top of both speakers.
// Pure maths, no three.js: the drawing (details.js) and the arms' keep-out
// (control.js) both read the shape from here.

export const BOX = {
  sheet: 0.002,                    // 2 mm smoked acrylic sheet (bent in a U)
  bend: 0.010,                     // R10 mm bend radius over a 20 mm pipe (top and chin)
  lidFloor: 0.003,                 // 3 mm base floor under the mini PC (bolted to U-bracket)
  wall: 0.002,                     // front visor thickness (2 mm smoked acrylic)
  corner: 0.004,
  lens: 0.0045,                    // the camera's hole, radius (9 mm)
  // Top vents directly over the top-mounted mini PC stick: 25 x 6 mm holes (5 x 5).
  vents: { x: [-0.034, -0.024, -0.014, -0.004, 0.006], y: [-0.020, -0.010, 0, 0.010, 0.020], r: 0.003 },
  // The plate inside the base floor that spreads the U-bracket's four M3 bolts.
  plate: { x: 0.040, y: 0.056, at: [0, -0.0075], t: 0.002 },
  bolts: [[0.010, 0.010], [-0.010, 0.010], [0.010, -0.025], [-0.010, -0.025]],
  pad: 0.001,                      // foam between that plate and the mini PC
};

// The head's envelope from the URDF's head_link visual (size, origin), and the
// eyes' centres ([y, z] each).
export function makeBoxHead(size, origin, eyes = []) {
  const [cx, , cz] = origin, half = size.map((s) => s / 2);
  const front = cx + half[0], back = cx - half[0], W = half[1], z0 = cz - half[2], top = cz + half[2];
  const { wall, lidFloor } = BOX;
  return {
    front, back, W, z0, top,
    rim: z0 + lidFloor,            // inside floor (bolt plate + mini PC sit here)
    inside: { front: front - wall, back: back + wall, W: W - wall, top: top - wall },
    eyes,
    corners: [front, back].flatMap((x) => [W, -W].flatMap((y) => [z0, top].map((z) => [x, y, z]))),
  };
}
