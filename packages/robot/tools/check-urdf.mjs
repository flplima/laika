#!/usr/bin/env node
// Static checks for the robot URDF — the ones that catch the mistakes this file
// actually had: geometry that disagrees with the joint tree, inertia tensors
// that disagree with the geometry, and a wheel radius that disagrees with the
// ground plane. Runs anywhere Node does; no dependencies, no ROS.
//
//   node tools/check-urdf.mjs [path] [--same-as other.urdf]
//
// --same-as: every link and joint the two files share must be identical, save
// the ones BODY_OWN names. It keeps the legged two cubes' head, arms and bank
// from drifting away from the robot being built.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2), sameAt = args.indexOf('--same-as');
const SAME_AS = sameAt >= 0 ? args.splice(sameAt, 2)[1] : null;
const FILE = args[0] ?? resolve(HERE, '../urdf/two_wheel_leg_robot.urdf');
const TOL = 0.02;          // 2 % on lengths
const INERTIA_TOL = 0.12;  // vs the uniform-solid equivalent, as a fraction of the largest term

// ---------------------------------------------------------------- tiny XML
// Enough of XML for URDF: elements, attributes, comments, self-closing tags.
// Deliberately strict about `--` inside comments, which is illegal and which
// the source file got wrong.
const xmlProblems = [];
function parseXML(src) {
  let i = 0;
  const root = { tag: '#root', attrs: {}, kids: [] };
  const stack = [root];
  const fail = (msg) => { throw new Error(`${msg} at offset ${i}`); };
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    i = lt;
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      if (end < 0) fail('unterminated comment');
      const body = src.slice(i + 4, end);
      // Illegal per the XML spec. Recorded rather than thrown so one bad
      // comment doesn't hide every other finding in the file.
      if (body.includes('--')) xmlProblems.push(`double hyphen inside an XML comment near offset ${i}`);
      i = end + 3; continue;
    }
    if (src.startsWith('<?', i) || src.startsWith('<!', i)) {
      const end = src.indexOf('>', i); if (end < 0) fail('unterminated declaration');
      i = end + 1; continue;
    }
    if (src.startsWith('</', i)) {
      const end = src.indexOf('>', i); if (end < 0) fail('unterminated close tag');
      const name = src.slice(i + 2, end).trim();
      const top = stack.pop();
      if (!top || top.tag !== name) fail(`close </${name}> does not match <${top?.tag}>`);
      i = end + 1; continue;
    }
    const end = src.indexOf('>', i); if (end < 0) fail('unterminated tag');
    let body = src.slice(i + 1, end);
    const selfClose = body.endsWith('/');
    if (selfClose) body = body.slice(0, -1);
    const m = body.match(/^([\w:.-]+)/); if (!m) fail('bad tag name');
    const node = { tag: m[1], attrs: {}, kids: [], text: '' };
    for (const a of body.slice(m[1].length).matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) node.attrs[a[1]] = a[2];
    stack[stack.length - 1].kids.push(node);
    if (!selfClose) stack.push(node);
    i = end + 1;
  }
  if (stack.length !== 1) throw new Error(`unclosed <${stack[stack.length - 1].tag}>`);
  return root.kids.find((k) => k.tag === 'robot') ?? fail('no <robot> element');
}

const kids = (n, tag) => n.kids.filter((k) => k.tag === tag);
const kid = (n, tag) => kids(n, tag)[0];
const nums = (s, d = [0, 0, 0]) => (s ? s.trim().split(/\s+/).map(Number) : d.slice());
const num = (s, d = 0) => (s === undefined ? d : parseFloat(s));

// ---------------------------------------------------------------- report
const problems = [], notes = [];
const ok = [];
const bad = (m) => problems.push(m);
const note = (m) => notes.push(m);
const pass = (m) => ok.push(m);

let robot;
try {
  robot = parseXML(readFileSync(FILE, 'utf8'));
  if (xmlProblems.length) for (const m of xmlProblems) bad(m);
  else pass('XML is well-formed');
} catch (e) {
  console.error(`\x1b[31mFAIL\x1b[0m  ${FILE}\n      ${e.message}`);
  process.exit(1);
}

const links = Object.fromEntries(kids(robot, 'link').map((l) => [l.attrs.name, l]));
const joints = kids(robot, 'joint');

// ---------------------------------------------------------------- tree
{
  const childOf = new Map();
  for (const j of joints) {
    const p = kid(j, 'parent')?.attrs.link, c = kid(j, 'child')?.attrs.link;
    if (!links[p]) bad(`joint ${j.attrs.name}: parent link "${p}" does not exist`);
    if (!links[c]) bad(`joint ${j.attrs.name}: child link "${c}" does not exist`);
    if (childOf.has(c)) bad(`link ${c} is the child of two joints (${childOf.get(c)}, ${j.attrs.name})`);
    childOf.set(c, j.attrs.name);
  }
  const roots = Object.keys(links).filter((n) => !childOf.has(n));
  if (roots.length !== 1) bad(`expected one root link, found ${roots.length}: ${roots.join(', ')}`);
  else pass(`single root link: ${roots[0]}`);
  // reachability catches a detached cycle
  const seen = new Set([roots[0]]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const j of joints) {
      const p = kid(j, 'parent').attrs.link, c = kid(j, 'child').attrs.link;
      if (seen.has(p) && !seen.has(c)) { seen.add(c); grew = true; }
    }
  }
  const orphans = Object.keys(links).filter((n) => !seen.has(n));
  if (orphans.length) bad(`links unreachable from the root: ${orphans.join(', ')}`);
  else pass(`all ${Object.keys(links).length} links reachable from the root`);
}

// ---------------------------------------------------------------- helpers
const jointByName = Object.fromEntries(joints.map((j) => [j.attrs.name, j]));
const originOf = (el) => {
  const o = kid(el, 'origin');
  return { xyz: nums(o?.attrs.xyz), rpy: nums(o?.attrs.rpy) };
};
const soleBox = (link) => {
  const v = kids(link, 'visual')[0] ?? kids(link, 'collision')[0];
  const g = v && kid(v, 'geometry');
  const b = g && kid(g, 'box');
  return b ? { size: nums(b.attrs.size), origin: originOf(v) } : null;
};
const soleCyl = (link) => {
  const v = kids(link, 'visual')[0] ?? kids(link, 'collision')[0];
  const g = v && kid(v, 'geometry');
  const c = g && kid(g, 'cylinder');
  return c ? { r: num(c.attrs.radius), l: num(c.attrs.length), origin: originOf(v) } : null;
};
const rel = (a, b) => (b === 0 ? (a === 0 ? 0 : 1) : Math.abs(a - b) / Math.abs(b));

// ---------------------------------------------------------------- segments
// A limb segment's drawn length must equal the distance to the next joint, and
// its drawn pitch must equal the direction of that offset.
const SEGMENTS = [
  { link: 'thigh_left', next: 'knee_left' }, { link: 'thigh_right', next: 'knee_right' },
  { link: 'shin_left', next: 'wheel_left' }, { link: 'shin_right', next: 'wheel_right' },
  { link: 'leg_left', next: 'wheel_left' }, { link: 'leg_right', next: 'wheel_right' },   // the hip-only variant
];
for (const { link, next } of SEGMENTS) {
  if (!links[link]) continue;                            // the no-legs variant has no segments
  const box = soleBox(links[link]);
  const j = jointByName[next];
  if (!box || !j) { bad(`cannot check segment ${link}`); continue; }
  const [dx, , dz] = originOf(j).xyz;
  const want = Math.hypot(dx, dz);
  if (rel(box.size[2], want) > TOL) bad(`${link}: drawn ${box.size[2]} m but ${next} is ${want.toFixed(4)} m away`);
  else pass(`${link}: length ${box.size[2]} m matches the offset to ${next}`);

  const wantPitch = Math.atan2(-dx, -dz);
  const gotPitch = box.origin.rpy[1];
  if (Math.abs(gotPitch - wantPitch) > 0.001) bad(`${link}: visual pitch ${gotPitch} rad, geometry needs ${wantPitch.toFixed(4)}`);
  else pass(`${link}: visual pitch matches the segment direction`);

  const mid = [dx / 2, 0, dz / 2];
  if (mid.some((v, k) => Math.abs(v - box.origin.xyz[k]) > 1e-4))
    bad(`${link}: visual origin ${box.origin.xyz} is not the segment midpoint ${mid}`);
}

// ---------------------------------------------------------------- SDF leakage
// <surface>/<friction> is SDF, not URDF. Parsers drop it silently, so tyre
// friction written this way simply never reaches the simulator.
{
  let found = 0;
  for (const [name, link] of Object.entries(links))
    for (const c of kids(link, 'collision'))
      if (kid(c, 'surface')) { bad(`${name}: <surface> inside <collision> is SDF, not URDF — it is silently ignored. Use a <gazebo reference="${name}"> block.`); found++; }
  if (!found) pass('no SDF-only elements smuggled into <collision>');
}

// ---------------------------------------------------------------- ride height
// Forward kinematics down one leg at joint zero must put the axle exactly one
// wheel radius above the ground plane implied by base_footprint.
{
  // Walk up from the wheel joint to the footprint, whatever the chain is.
  const byChild = Object.fromEntries(joints.map((j) => [kid(j, 'child').attrs.link, j]));
  let z = 0;
  for (let j = jointByName.wheel_left; j; j = byChild[kid(j, 'parent').attrs.link]) z += originOf(j).xyz[2];
  const cyl = soleCyl(links.wheel_left_link);
  if (!cyl) bad('wheel_left_link has no cylinder geometry');
  else if (rel(cyl.r, z) > 1e-3) bad(`wheel radius ${cyl.r} m but the axle sits ${z.toFixed(4)} m up — the robot spawns ${((z - cyl.r) * 1000).toFixed(1)} mm off the floor`);
  else pass(`wheel radius ${cyl.r} m puts the axle exactly on the ground plane`);
}

// ---------------------------------------------------------------- inertia
// A link's declared tensor is compared against the uniform solid its geometry
// describes — ROTATED into the link frame by the visual's own rpy. That last
// part matters: the leg segments are drawn at ~28 deg, so a tensor written as
// though they were upright is wrong on the diagonal AND missing an off-diagonal
// term. Comparing only axis-aligned diagonals would wave that through.
const rotMat = ([r, p, y]) => {
  const [cr, sr, cp, sp, cy, sy] = [Math.cos(r), Math.sin(r), Math.cos(p), Math.sin(p), Math.cos(y), Math.sin(y)];
  return [
    [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
    [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
    [-sp, cp * sr, cp * cr],
  ];
};
const mulM = (A, B) => A.map((_, i) => B[0].map((__, j) => A[i].reduce((s, v, k) => s + A[i][k] * B[k][j], 0)));
const transp = (A) => A[0].map((_, j) => A.map((r) => r[j]));
// R · diag(d) · Rᵀ
const rotDiag = (d, rpy) => { const R = rotMat(rpy); return mulM(mulM(R, [[d[0], 0, 0], [0, d[1], 0], [0, 0, d[2]]]), transp(R)); };

const SIX = [["ixx", 0, 0], ["iyy", 1, 1], ["izz", 2, 2], ["ixy", 0, 1], ["ixz", 0, 2], ["iyz", 1, 2]];

for (const [name, link] of Object.entries(links)) {
  const inr = kid(link, "inertial");
  if (!inr) { if (kids(link, "visual").length) note(`${name}: no <inertial>`); continue; }
  const m = num(kid(inr, "mass")?.attrs.value);
  const t = kid(inr, "inertia");
  const got = Object.fromEntries(["ixx", "iyy", "izz", "ixy", "ixz", "iyz"].map((k) => [k, num(t?.attrs[k])]));
  if ([got.ixx, got.iyy, got.izz].some((v) => v <= 0)) { bad(`${name}: non-positive inertia`); continue; }
  for (const [a, b, c] of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
    const d = [got.ixx, got.iyy, got.izz];
    if (d[a] + d[b] < d[c] * (1 - 1e-9)) bad(`${name}: inertia violates the triangle inequality`);
  }

  const box = soleBox(link), cyl = soleCyl(link);
  let diag = null, rpy = null, shape = null;
  if (box) {
    const [x, y, z] = box.size;
    diag = [y * y + z * z, x * x + z * z, x * x + y * y].map((v) => (m / 12) * v);
    rpy = box.origin.rpy; shape = "box";
  } else if (cyl) {
    // URDF cylinders run along their own z: (transverse, transverse, axial).
    const trans = (m / 12) * (3 * cyl.r ** 2 + cyl.l ** 2);
    diag = [trans, trans, 0.5 * m * cyl.r ** 2];
    rpy = cyl.origin.rpy; shape = "cylinder";
  }
  if (!diag) continue;

  const want = rotDiag(diag, rpy);
  const scale = Math.max(...want.flat().map(Math.abs));
  const off = SIX.map(([k, a, b]) => Math.abs(got[k] - want[a][b]) / scale);
  const worst = Math.max(...off);
  if (worst > INERTIA_TOL) {
    const fmt = SIX.map(([k, a, b]) => `${k} ${got[k].toExponential(3)} vs ${want[a][b].toExponential(3)}`).join(", ");
    bad(`${name}: inertia disagrees with its ${shape} by ${(worst * 100).toFixed(0)}% of the largest term — ${fmt}`);
  } else {
    pass(`${name}: inertia consistent with its ${shape} geometry`);
  }
}

// ---------------------------------------------------------------- masses
{
  const parent = new Map();
  for (const j of joints) parent.set(kid(j, 'child').attrs.link, { p: kid(j, 'parent').attrs.link, type: j.attrs.type });
  const mass = (n) => num(kid(kid(links[n], 'inertial') ?? { kids: [] }, 'mass')?.attrs.value);
  let total = 0;
  const rows = [];
  for (const n of Object.keys(links)) { total += mass(n); if (mass(n)) rows.push([n, mass(n)]); }
  note(`mass budget (${rows.length} links, ${total.toFixed(3)} kg total):`);
  for (const [n, v] of rows.sort((a, b) => b[1] - a[1])) note(`    ${v.toFixed(3)} kg  ${n}`);
}

// ---------------------------------------------------------------- limits
for (const j of joints) {
  if (j.attrs.type !== 'revolute') continue;
  const l = kid(j, 'limit');
  if (!l) { bad(`revolute joint ${j.attrs.name} has no <limit>`); continue; }
  const lo = num(l.attrs.lower), hi = num(l.attrs.upper);
  if (!(lo < hi)) bad(`joint ${j.attrs.name}: lower ${lo} is not below upper ${hi}`);
  if (!(num(l.attrs.effort) > 0)) bad(`joint ${j.attrs.name}: effort must be > 0`);
  if (!(num(l.attrs.velocity) > 0)) bad(`joint ${j.attrs.name}: velocity must be > 0`);
}
if (!problems.some((p) => p.includes('<limit>'))) pass('every revolute joint has a usable limit');

// ---------------------------------------------------------------- two arms
// v3: two arms that are each other's mirror image, each a chain of its own from
// the module to its two jaws, with nothing between them.
const J = Object.fromEntries(joints.map((j) => [j.attrs.name, j]));
if (J.shoulder_yaw_left) {
  const v3 = (n, tag, attr) => (kid(n, tag)?.attrs[attr] ?? '0 0 0').trim().split(/\s+/).map(Number);
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);
  const CHAIN = ['shoulder_yaw', 'shoulder_pitch', 'elbow', 'wrist'], arms = joints.filter((j) => /^(shoulder|elbow|wrist|jaw)/.test(j.attrs.name));
  const before = problems.length;
  for (const n of [...CHAIN, 'jaw_a', 'jaw_b']) {
    const l = J[`${n}_left`], o = J[`${n}_right`];
    if (!l || !o) { bad(`${n}: both sides need one`); continue; }
    const p = v3(l, 'origin', 'xyz'), q = v3(o, 'origin', 'xyz'), jaw = n.startsWith('jaw');
    // the hands are the same part twice; the rest is mirrored in y
    if (!near(q, jaw ? p : [p[0], -p[1], p[2]])) bad(`${n}_right is not the mirror of ${n}_left`);
    for (const k of ['lower', 'upper', 'effort', 'velocity']) if (kid(l, 'limit').attrs[k] !== kid(o, 'limit').attrs[k]) bad(`${n}: ${k} differs between the sides`);
  }
  const [a, b] = ['a', 'b'].map((k) => J[`jaw_${k}_left`]);
  if (!near(v3(a, 'axis', 'xyz'), v3(b, 'axis', 'xyz').map((v) => -v))) bad('the jaws must turn opposite ways');
  for (const j of arms) {
    const up = [], side = j.attrs.name.endsWith('left') ? 'left' : 'right';
    for (let at = j; at && kid(at, 'parent').attrs.link !== 'base_link'; at = joints.find((x) => kid(x, 'child').attrs.link === kid(at, 'parent').attrs.link)) up.push(kid(at, 'parent').attrs.link);
    if (up.some((l) => !l.endsWith(side))) bad(`${j.attrs.name} hangs from the other side's arm`);
  }
  // each limb's drawn beam has to reach towards the next joint, and stop before it
  for (const [link, next] of [['upper_arm', 'elbow'], ['forearm', 'wrist']]) {
    const to = v3(J[`${next}_left`], 'origin', 'xyz');
    if (to[0] || to[1]) bad(`${next}: the limb must run along z`);
    const top = Math.max(...kids(links[`${link}_left`], 'visual').map((n) => v3(n, 'origin', 'xyz')[2] + v3(kid(n, 'geometry'), 'box', 'size')[2] / 2));
    if (top < to[2] * 0.6 || top > to[2] + 0.025) bad(`${link}: drawn to ${top} m, the next joint is at ${to[2]}`);
  }
  if (problems.length === before) pass(`two separate arms: mirrored, ${CHAIN.length} joints and two jaws each, nothing shared`);
}

// ---------------------------------------------------------------- one leg
// A body that stands on one leg leans onto two discs on one axle: the driven wheel
// and a smaller outrigger outside it. On two wheels the outriggers must clear the
// floor, and leaning, the centre of mass has to come between a leg's two discs.
const OWN_LEGS = [];
if (links.outrigger_left_link) {
  for (const s of ['left', 'right']) OWN_LEGS.push(`thigh_${s}`, `shin_${s}`, `wheel_${s}_link`, `hip_${s}`, `knee_${s}`);      // other servos, axle and tyres
  const before = problems.length, xyz = (n) => originOf(jointByName[n]).xyz, col = (n) => { const c = kid(kid(kids(links[n], 'collision')[0], 'geometry'), 'cylinder').attrs; return { r: +c.radius, l: +c.length }; };
  for (const n of ['hip', 'wheel']) if (Math.abs(xyz(`${n}_left`)[1] + xyz(`${n}_right`)[1]) > 1e-9) bad(`${n}_right is not the mirror of ${n}_left`);
  const W = col('wheel_left_link'), O = col('outrigger_left_link'), y = xyz('hip_left')[1] + xyz('wheel_left')[1], yo = y + xyz('outrigger_left_mount')[1];
  if (Math.abs(yo - y + xyz('outrigger_right_mount')[1]) > 1e-9) bad('outrigger_right is not the mirror of outrigger_left');
  if (W.r - O.r < 0.010) bad(`the outriggers clear the floor by only ${((W.r - O.r) * 1000).toFixed(1)} mm`);
  const lean = Math.atan2(W.r - O.r, yo + O.l / 2 - y - W.l / 2);
  if (!(lean > 0.1 && lean < 0.4)) bad(`leaning onto an outrigger takes ${(lean * 57.3).toFixed(1)} degrees`);
  if (problems.length === before) pass(`stands on one leg at ${(lean * 57.3).toFixed(1)} degrees of lean, on two discs ${((yo - y) * 1000).toFixed(0)} mm apart`);
}

// ---------------------------------------------------------------- shared parts
// What a body on legs has of its own: the module's mass and height, and where
// the motors and the wheels hang.
const BODY_OWN = new Set(['base_link', 'base_to_footprint', 'motor_left_mount', 'motor_right_mount', 'wheel_left', 'wheel_right', ...OWN_LEGS]);
if (SAME_AS) {
  const flat = (n) => `${n.tag}(${Object.entries(n.attrs).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v.trim().split(/\s+/).map((t) => (t !== '' && !Number.isNaN(+t) ? +t : t)).join(' ')}`)})[${n.kids.map(flat).join('')}]`;
  const other = parseXML(readFileSync(SAME_AS, 'utf8'));
  let same = 0;
  for (const tag of ['link', 'joint', 'material']) {
    const theirs = Object.fromEntries(kids(other, tag).map((n) => [n.attrs.name, n]));
    for (const n of kids(robot, tag)) {
      const o = theirs[n.attrs.name];
      if (!o || BODY_OWN.has(n.attrs.name)) continue;
      if (flat(n) === flat(o)) same++; else bad(`${tag} ${n.attrs.name} differs from ${SAME_AS}`);
    }
  }
  if (!same) bad(`nothing in common with ${SAME_AS}`);
  else pass(`${same} links, joints and materials identical to ${SAME_AS.split('/').pop()}'s`);
}

// ---------------------------------------------------------------- output
const g = (s) => `\x1b[32m${s}\x1b[0m`, r = (s) => `\x1b[31m${s}\x1b[0m`, d = (s) => `\x1b[90m${s}\x1b[0m`;
console.log(`\n${FILE}\n`);
for (const m of ok) console.log(`  ${g('ok')}    ${m}`);
for (const m of notes) console.log(`  ${d(m.startsWith('    ') ? m : 'note  ' + m)}`);
if (problems.length) {
  console.log('');
  for (const m of problems) console.log(`  ${r('FAIL')}  ${m}`);
  console.log(`\n${r(`${problems.length} problem(s)`)}\n`);
  process.exit(1);
}
console.log(`\n${g('all checks passed')}\n`);
