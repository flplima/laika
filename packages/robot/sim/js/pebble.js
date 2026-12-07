// The head's shell: the "Pebble", a 3D-printed PETG shell in two halves. One
// smooth river-stone shape, in the head's frame (x forward, y left, z up,
// origin on the tilt pivot), from the URDF's head box (its bounding box) and
// the numbers below. Pure maths, no three.js: the drawing (details.js), the
// arms' keep-out (control.js) and the checks all read the shape from here.
//
// The shape is a superellipsoid about the widest line (x = XC, z = ZC):
//
//   (|X|^n + |Y|^n)^(m/n) + |Z|^m = 1
//
// X = (x - XC) / (front or back half-depth), Y = y / half-width, Z = (z - ZC)
// / (the height above or below). n sets the plan's corners, m the front and
// side views'. Below, it is cut flat at the head's floor. In front view it
// reads as a rounded rectangle with ~36 mm corners; in side view the front
// bulges 12 mm past the old acrylic face (x = 40 mm) at its fullest, the top
// and back are a dome. Between the eyes the front is pressed flat into a
// gentle recess (FACE): the two eye windows and the camera's hole are cut in
// that flat, so the acrylic behind each window is flat too.

export const SHELL = {
  n: 3.2, m: 3,                    // plan and elevation exponents
  xc: 0.006,                       // the widest line, where the two halves split
  zc: 0.066,                       // the fullest height, a hair above the eyes'
  under: 0.050,                    // the virtual bottom, below ZC; the floor cuts it
  wall: 0.0016,                    // 4 perimeters of a 0.4 mm nozzle
  floor: 0.002,
  // The face's recess: a flat at x = FACE.x over a rounded rectangle (y, z),
  // its edge a 3 mm slope back up to the curve.
  face: { x: 0.047, y: 0.060, z: [0.040, 0.090], r: 0.016, soft: 0.003 },
  // Each eye's window (centred on the eye), and the 2 mm smoked acrylic
  // behind it in a printed seat: the seat is a 1 mm rim round the piece,
  // 38 x 32 so the bottle cap's 30 mm mouth sits wholly on it.
  window: { w: 0.034, h: 0.026, r: 0.011 },
  glass: { w: 0.038, h: 0.032, r: 0.013, t: 0.002, seat: 0.001, rim: 0.0012 },
  lens: 0.0045,                    // the camera's hole, radius (9 mm)
  // The phone slot: a channel across the top, open at both ends, its inner
  // faces 13 mm apart, its floor 25 mm under the top there; TPU pads at its
  // ends lift the phone 3 mm so no button on its lower edge is pressed.
  slot: { x: -0.036, w: 0.013, floor: 0.081, wall: 0.0016, pad: 0.003, padLen: 0.014 },
  // Vents over the mini PC: slots across the top, 3 mm wide, 64 long.
  vents: { x: [-0.022, -0.015, -0.008, -0.001, 0.006, 0.013], w: 0.003, y: 0.032 },
  // The two cable exits, grommeted, in the back: (y, z).
  exits: [[0.032, 0.041], [-0.020, 0.044]], exitR: 0.0055,
  // The halves are held by four M3 screws through the back half's sides into
  // heat inserts in tabs of the front half, at (x, z) on each side.
  screws: [[0.001, 0.046], [0.001, 0.092]],
};

// The phone that rides in the slot (optional): a generic slab, landscape,
// standing on its long edge, its rear camera forward, the camera's corner up.
// 160 x 76 x 8.3 mm and 0.21 kg — the middle of the iPhones it has to take
// (147-163 x 71-78 x 7.8-8.3 mm, 170-230 g). The sandbox adds it to the head.
export const PHONE = { size: [0.0083, 0.160, 0.076], mass: 0.210, r: 0.010,
  // the camera module, on its back at the top corner toward +y: a square
  // bump and three lenses, 12 to 30 mm under the top edge
  bump: { s: 0.036, t: 0.003, inset: 0.004 }, lenses: [[0.012, 0.012], [0.030, 0.012], [0.021, 0.028]], lensR: 0.0065 };

const sgnPow = (v, p) => Math.sign(v) * Math.abs(v) ** p;

// The shape, from the head box's size and centre (URDF: head_link's visual).
export function makePebble(size, origin) {
  const S = SHELL, n = S.n, m = S.m;
  const front = origin[0] + size[0] / 2, back = origin[0] - size[0] / 2;
  const W = size[1] / 2, z0 = origin[2] - size[2] / 2, top = origin[2] + size[2] / 2;
  const df = front - S.xc, db = S.xc - back, hu = top - S.zc, hd = S.under;
  const sx = (x) => (x >= S.xc ? df : db), sz = (z) => (z >= S.zc ? hu : hd);
  const scaled = (x, y, z) => [(x - S.xc) / sx(x), y / W, (z - S.zc) / sz(z)];
  // G is homogeneous of degree m in the scaled coordinates: 1 on the surface.
  const G = (X, Y, Z) => (Math.abs(X) ** n + Math.abs(Y) ** n) ** (m / n) + Math.abs(Z) ** m;
  const inside = (x, y, z) => z >= z0 && G(...scaled(x, y, z)) <= 1;

  // The surface along a direction in scaled space from the centre, cut by the
  // floor: a point in the head frame, before the face's recess.
  function along(X, Y, Z) {
    const k = G(X, Y, Z) ** (-1 / m);
    const p = [S.xc + X * k * (X >= 0 ? df : db), Y * k * W, S.zc + Z * k * (Z >= 0 ? hu : hd)];
    if (p[2] < z0) { const f = (z0 - S.zc) / (p[2] - S.zc); p[0] = S.xc + (p[0] - S.xc) * f; p[1] *= f; p[2] = z0; }
    return p;
  }

  // The face's recess: 1 inside its rounded rectangle, 0 past its soft edge.
  const F = S.face, fzc = (F.z[0] + F.z[1]) / 2, fh = (F.z[1] - F.z[0]) / 2;
  const rrect = (u, v, hw, hh, r) => {                     // signed distance to a rounded rectangle
    const qx = Math.abs(u) - hw + r, qy = Math.abs(v) - hh + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  };
  const faceMask = (y, z) => {
    const d = rrect(y, z - fzc, F.y, fh, F.r);
    if (d <= 0) return 1;
    if (d >= F.soft) return 0;
    const t = 1 - d / F.soft; return t * t * (3 - 2 * t);
  };
  const recess = (p) => {
    if (p[0] <= F.x) return p;
    const k = faceMask(p[1], p[2]);
    return k ? [p[0] - k * (p[0] - F.x), p[1], p[2]] : p;
  };
  const surface = (X, Y, Z) => recess(along(X, Y, Z));

  // Half-width of the outer surface at (x, z); 0 outside it.
  function halfWidth(x, z) {
    if (z < z0 - 1e-9) return 0;
    const X = (x - S.xc) / sx(x), Z = (z - S.zc) / sz(z);
    const a = 1 - Math.abs(Z) ** m; if (a <= 0) return 0;
    const b = a ** (n / m) - Math.abs(X) ** n; if (b <= 0) return 0;
    return W * b ** (1 / n);
  }
  // Height of the top surface over (x, y); NaN outside it.
  function topZ(x, y) {
    const X = (x - S.xc) / sx(x), Y = y / W;
    const a = 1 - (Math.abs(X) ** n + Math.abs(Y) ** n) ** (m / n);
    return a < 0 ? NaN : S.zc + hu * a ** (1 / m);
  }
  // x of the front (before the recess) or back surface at (y, z).
  function surfaceX(y, z, sign = 1) {
    const Y = y / W, Z = (z - S.zc) / sz(z);
    const a = 1 - Math.abs(Z) ** m; if (a <= 0) return NaN;
    const b = a ** (n / m) - Math.abs(Y) ** n; if (b < 0) return NaN;
    return S.xc + sign * (sign > 0 ? df : db) * b ** (1 / n);
  }

  // The holes cut through the shell, by where a point of it is: the eye
  // windows and the camera's hole in the face's flat, the slot's opening
  // across the top, the vents, the cable exits in the back.
  const eyes = [];                    // filled by setEyes: [y, z] of each eye
  const W_ = S.window, sl = S.slot, V = S.vents;
  function hole(p) {
    const [x, y, z] = p;
    if (x > F.x - 0.004) {
      for (const [ey, ez] of eyes) if (rrect(y - ey, z - ez, W_.w / 2, W_.h / 2, W_.r) < 0) return 'window';
      if (eyes.length && Math.hypot(y, z - eyes[0][1]) < S.lens) return 'lens';
    }
    if (z > sl.floor && Math.abs(x - sl.x) < sl.w / 2) return 'slot';
    if (z > S.zc + 0.020 && Math.abs(y) < V.y) for (const vx of V.x) if (Math.abs(x - vx) < V.w / 2) return 'vent';
    if (x < S.xc - 0.030) for (const [ey, ez] of S.exits) if (Math.hypot(y - ey, z - ez) < S.exitR) return 'exit';
    return null;
  }

  // Points on the outer surface, for the arms' keep-out (its silhouette under
  // any pan and tilt): rings round it.
  function samples(rings = 9, per = 24) {
    const pts = [];
    for (let i = 0; i <= rings; i++) {
      const el = -Math.PI / 2 + Math.PI * i / rings;
      for (let k = 0; k < per; k++) {
        const az = 2 * Math.PI * k / per;
        pts.push(along(sgnPow(Math.cos(el), 2 / m) * sgnPow(Math.cos(az), 2 / n), sgnPow(Math.cos(el), 2 / m) * sgnPow(Math.sin(az), 2 / n), sgnPow(Math.sin(el), 2 / m)));
      }
    }
    return pts;
  }

  return {
    S, eyes, front, back, W, z0, top, df, db, hu, hd, along, surface, recess, faceMask, rrect, inside, halfWidth, topZ, surfaceX, hole, samples,
    setEyes(list) { eyes.length = 0; eyes.push(...list); return this; },
  };
}

// The phone in the slot, in the head frame: its centre, and its slab's size
// along x, y, z.
export function phonePlace(shell) {
  const { slot } = shell.S, [t, L, H] = PHONE.size;
  return { center: [slot.x, 0, slot.floor + slot.pad + H / 2], size: [t, L, H] };
}

// The phone as a payload on the head (RobotPhysics.setPayload): its mass, its
// centre and its box in head_link's frame, inertia as a uniform box.
export function phonePayload(model) {
  const v = model.links.head_link.visuals[0], { center, size } = phonePlace(makePebble(v.geometry.size, v.origin.xyz));
  const [a, b, c] = size, k = PHONE.mass / 12;
  return { link: 'head_link', mass: PHONE.mass, center, size, inertia: [k * (b * b + c * c), k * (a * a + c * c), k * (a * a + b * b)] };
}
