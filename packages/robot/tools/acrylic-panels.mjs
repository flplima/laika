#!/usr/bin/env node
// The wheel module's acrylic panels as cut files, from the same layout the
// sandbox draws (sim/js/acrylic.js) and the URDF's numbers:
//
//   cut/wheel-module-panels.svg   red = cut; blue = labels, not to be cut
//   cut/wheel-module-panels.dxf   layer CUT; layer NOTES for the labels
//
//   node tools/acrylic-panels.mjs           write them
//   node tools/acrylic-panels.mjs --check   fail if they are out of date
//
// Millimetres throughout. The URDF is read with a few regular expressions:
// only joint origins and two box sizes are needed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { moduleLayout, WALL, PLACES, ROUND, SLOT_ROUND } from '../sim/js/acrylic.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const urdf = readFileSync(resolve(ROOT, 'urdf/two_cube_robot.urdf'), 'utf8');

const nums = (s) => s.trim().split(/\s+/).map(Number);
const jointXYZ = (name) => {
  const m = urdf.match(new RegExp(`<joint name="${name}"[\\s\\S]*?<origin xyz="([^"]+)"`));
  if (!m) throw new Error(`no joint ${name} in the URDF`);
  return nums(m[1]);
};
const boxSize = (link) => {
  const m = urdf.match(new RegExp(`<link name="${link}">[\\s\\S]*?<box size="([^"]+)"`));
  if (!m) throw new Error(`no box on ${link} in the URDF`);
  return nums(m[1]);
};

const [X, Y, Z] = boxSize('base_link');
const L = moduleLayout({
  X, Y, Z, B: boxSize('powerbank_link'), bank: jointXYZ('powerbank_mount'),
  axle: jointXYZ('wheel_left'), lift: jointXYZ('lift'), neck: jointXYZ('neck_tilt'),
  motor: jointXYZ('motor_left_mount'), imu: jointXYZ('imu_mount'),
  ballast: ['ballast_left_mount', 'ballast_right_mount'].map((j) => jointXYZ(j).slice(0, 2)),
  rocker: PLACES.rocker, buck: PLACES.buck, shelfZ: PLACES.shelfZ,
});

// Three panels over two, 10 mm apart with room for a label above each, and
// the small parts (as many of each as the robot needs) to the right of the
// lower two, so the set fits a standard 600 x 400 mm sheet. Each piece's
// centre is (cx, cy) in the sheet.
const GAP = 10, MARGIN = 10, LABEL = 9;
const small = L.parts.flatMap((p) => Array.from({ length: p.count }, (_, i) => ({ ...p, cutouts: [], slots: [], title: `${p.title} ${i + 1}/${p.count}` })));
const rows = [L.panels.slice(0, 3), L.panels.slice(3)];
const placed = [];
let top = MARGIN, W = 0;
for (const [i, row] of rows.entries()) {
  const h = Math.max(...row.map((p) => p.size[1]));
  let x = MARGIN;
  for (const p of row) { placed.push({ ...p, cx: x + p.size[0] / 2, cy: top + LABEL + h / 2 }); x += p.size[0] + GAP; }
  // The small parts beside the last row, in columns as tall as it.
  if (i === rows.length - 1) {
    let y = top, cw = 0;
    for (const p of small) {
      const [w, ph] = p.size, step = LABEL / 2 + ph + GAP / 2;
      if (y + step > top + LABEL + h) { x += cw + GAP / 2; y = top; cw = 0; }
      placed.push({ ...p, cx: x + w / 2, cy: y + LABEL / 2 + ph / 2 });
      y += step; cw = Math.max(cw, w);
    }
    x += cw + GAP;
  }
  W = Math.max(W, x - GAP + MARGIN);
  top += LABEL + h + GAP;
}
const SH = top + 22;
const f = (v) => +v.toFixed(2);

// ------------------------------------------------------------- outlines
// Every outline as a closed loop in its piece's own millimetres (u right, v
// up, origin at its centre): a start point, then lines ({ to }) and arcs
// ({ to, c, ccw }), counter-clockwise round the material. Every corner is
// rounded, the tube slot's mouth too: acrylic cracks from a sharp corner.
const R = ROUND * 1000, RS = SLOT_ROUND * 1000;
const arc = (to, c, ccw = true) => ({ to, c, ccw });
// A rectangle with rounded corners; `top` replaces its top edge, which runs
// from the top-right corner leftward (the slots go in there).
function roundRect(cu, cv, w, h, r = R, top = []) {
  const [l, b, rt, t] = [cu - w / 2, cv - h / 2, cu + w / 2, cv + h / 2];
  return {
    start: [l + r, b],
    segs: [
      { to: [rt - r, b] }, arc([rt, b + r], [rt - r, b + r]),
      { to: [rt, t - r] }, arc([rt - r, t], [rt - r, t - r]),
      ...top,
      { to: [l + r, t] }, arc([l, t - r], [l + r, t - r]),
      { to: [l, b + r] }, arc([l + r, b], [l + r, b + r]),
    ],
  };
}
// A slot open from the top edge (at v = t), as part of that edge: in along a
// rounded mouth, down its right side, round its bottom, up and out.
const slotEdge = ({ u, v, d }, t) => {
  const r = d / 2;
  return [
    { to: [u + r + RS, t] }, arc([u + r, t - RS], [u + r + RS, t - RS]),
    { to: [u + r, v] }, arc([u - r, v], [u, v], false),
    { to: [u - r, t - RS] }, arc([u - r - RS, t], [u - r - RS, t - RS]),
  ];
};
const outline = (p) => p.circle ? null
  : roundRect(0, 0, p.size[0], p.size[1], R, [...p.slots].sort((a, b) => b.u - a.u).flatMap((c) => slotEdge(c, p.size[1] / 2)));
const loops = (p) => [outline(p), ...p.cutouts.map((c) => roundRect(c.u, c.v, c.w, c.h))].filter(Boolean);

// ------------------------------------------------------------------- SVG
// Sheet y grows down; a panel's v grows up.
const svg = [];
svg.push(`<?xml version="1.0" encoding="UTF-8"?>`);
svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${f(W)}mm" height="${f(SH)}mm" viewBox="0 0 ${f(W)} ${f(SH)}">`);
svg.push(`<!-- Laika wheel module: ${L.panels.length} panels and ${small.length} small parts of ${WALL * 1000} mm smoked grey acrylic. Red: cut. Blue: labels only. Made by tools/acrylic-panels.mjs -->`);
svg.push(`<g fill="none" stroke="#ff0000" stroke-width="0.1">`);
for (const p of placed) {
  if (p.circle) svg.push(`  <circle cx="${f(p.cx)}" cy="${f(p.cy)}" r="${f(p.size[0] / 2)}"/>`);
  for (const o of p.holes) svg.push(`  <circle cx="${f(p.cx + o.u)}" cy="${f(p.cy - o.v)}" r="${f(o.d / 2)}"/>`);
  // The sheet's y grows down, so a counter-clockwise arc is SVG's sweep 0.
  const pt = ([u, v]) => `${f(p.cx + u)} ${f(p.cy - v)}`;
  for (const lp of loops(p)) {
    const d = [`M ${pt(lp.start)}`, ...lp.segs.map((s) => s.c ? `A ${f(Math.hypot(s.to[0] - s.c[0], s.to[1] - s.c[1]))} ${f(Math.hypot(s.to[0] - s.c[0], s.to[1] - s.c[1]))} 0 0 ${s.ccw ? 0 : 1} ${pt(s.to)}` : `L ${pt(s.to)}`), 'Z'];
    svg.push(`  <path d="${d.join(' ')}"/>`);
  }
}
svg.push(`</g>`);
svg.push(`<g fill="#0055ff" font-family="Helvetica, Arial, sans-serif" font-size="5">`);
for (const p of placed) {
  const [w, h] = p.size;
  if (p.count) { svg.push(`  <text x="${f(p.cx)}" y="${f(p.cy - h / 2 - 4)}" font-size="3" text-anchor="middle">${p.title}</text>`); continue; }
  svg.push(`  <text x="${f(p.cx)}" y="${f(p.cy - h / 2 - 4)}" text-anchor="middle">${p.title} — ${w} × ${h} mm, ${p.holes.length} holes${p.cutouts.length ? ` + ${p.cutouts.length} cut-out` : ''}${p.slots.length ? ` + ${p.slots.length} slot` : ''} (seen from outside)</text>`);
}
svg.push(`  <text x="${MARGIN}" y="${f(SH - 12)}">${WALL * 1000} mm smoked grey acrylic, "fumê" (cast cuts cleanest). M3 holes 3.4 mm, M4 4.5 mm (the L brackets': measure yours first), bearings 16 mm, the tube's an 18 mm open slot from the top, ballast bolts 6.5 mm, rocker 19 × 13.5 mm. Blue text is reference only: do not cut.</text>`);
svg.push(`  <text x="${MARGIN}" y="${f(SH - 5)}">Corners rounded ${R} mm, the slot's mouth ${RS} mm. Side walls full size; front, back and floor between them, the floor 1 mm up from their bottom edges. Any panel may be flipped.</text>`);
svg.push(`</g>`);
svg.push(`</svg>`);
const svgText = svg.join('\n') + '\n';

// ------------------------------------------------------------------- DXF
// R12, the one every laser shop's software reads. y grows up, so a panel's
// v adds directly.
const dxf = [];
const put = (...pairs) => { for (let i = 0; i < pairs.length; i += 2) dxf.push(String(pairs[i]), String(pairs[i + 1])); };
put(0, 'SECTION', 2, 'HEADER', 9, '$INSUNITS', 70, 4, 0, 'ENDSEC');
put(0, 'SECTION', 2, 'TABLES', 0, 'TABLE', 2, 'LAYER', 70, 2);
put(0, 'LAYER', 2, 'CUT', 70, 0, 62, 1, 6, 'CONTINUOUS');
put(0, 'LAYER', 2, 'NOTES', 70, 0, 62, 5, 6, 'CONTINUOUS');
put(0, 'ENDTAB', 0, 'ENDSEC', 0, 'SECTION', 2, 'ENTITIES');
const line = (x1, y1, x2, y2) => put(0, 'LINE', 8, 'CUT', 10, f(x1), 20, f(y1), 30, 0, 11, f(x2), 21, f(y2), 31, 0);
// A DXF ARC always runs counter-clockwise, from its start angle to its end.
const deg = (c, q) => +((((Math.atan2(q[1] - c[1], q[0] - c[0]) * 180) / Math.PI) + 360) % 360).toFixed(3);
for (const p of placed) {
  const cy = SH - p.cy;
  if (p.circle) put(0, 'CIRCLE', 8, 'CUT', 10, f(p.cx), 20, f(cy), 30, 0, 40, f(p.size[0] / 2));
  for (const o of p.holes) put(0, 'CIRCLE', 8, 'CUT', 10, f(p.cx + o.u), 20, f(cy + o.v), 30, 0, 40, f(o.d / 2));
  for (const lp of loops(p)) {
    let at = lp.start;
    for (const s of lp.segs) {
      if (s.c) {
        const [a0, a1] = s.ccw ? [deg(s.c, at), deg(s.c, s.to)] : [deg(s.c, s.to), deg(s.c, at)];
        put(0, 'ARC', 8, 'CUT', 10, f(p.cx + s.c[0]), 20, f(cy + s.c[1]), 30, 0, 40, f(Math.hypot(s.to[0] - s.c[0], s.to[1] - s.c[1])), 50, a0, 51, a1);
      } else line(p.cx + at[0], cy + at[1], p.cx + s.to[0], cy + s.to[1]);
      at = s.to;
    }
  }
  put(0, 'TEXT', 8, 'NOTES', 10, f(p.cx - p.size[0] / 2), 20, f(cy + p.size[1] / 2 + 3), 30, 0, 40, p.count ? 2 : 4, 1, p.count ? p.title : `${p.title} ${p.size[0]} x ${p.size[1]} mm`);
}
put(0, 'ENDSEC', 0, 'EOF');
const dxfText = dxf.join('\n') + '\n';

// ------------------------------------------------------------------- out
const outDir = resolve(ROOT, 'cut');
const files = { 'wheel-module-panels.svg': svgText, 'wheel-module-panels.dxf': dxfText };
if (process.argv.includes('--check')) {
  const stale = Object.entries(files).filter(([n, t]) => {
    try { return readFileSync(resolve(outDir, n), 'utf8') !== t; } catch { return true; }
  }).map(([n]) => n);
  if (stale.length) {
    console.error(`cut files out of date (${stale.join(', ')}): run node tools/acrylic-panels.mjs`);
    process.exit(1);
  }
  console.log('cut files up to date');
} else {
  mkdirSync(outDir, { recursive: true });
  for (const [n, t] of Object.entries(files)) writeFileSync(resolve(outDir, n), t);
  for (const p of L.panels) console.log(`${p.title.padEnd(12)} ${p.size[0]} x ${p.size[1]} mm  ${p.holes.length} holes${p.cutouts.length ? `, ${p.cutouts.length} cut-out` : ''}`);
  for (const p of L.parts) console.log(`${p.title.padEnd(12)} ${p.size[0]} x ${p.size[1]} mm  ${p.holes.length} holes, × ${p.count}`);
  console.log(`wrote cut/${Object.keys(files).join(', cut/')}`);
}
