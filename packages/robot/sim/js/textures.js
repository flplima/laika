// Surface detail for the boards, drawn on canvases at load: no image files.
// A board's top is its solder mask with traces, pads, vias and silkscreen; a
// perfboard is a grid of tinned pads 2.54 mm apart; a chip carries its part
// number; a module's shield can is brushed steel with its marking. Each is
// seeded from its label, so a reload draws the same board, and cached.
import * as THREE from 'three';

const PX = 10;                          // canvas pixels per millimetre
const cache = new Map();

function rng(seedText) {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 100000) / 100000; };
}
const hex = (c) => '#' + new THREE.Color(c).getHexString();
const shade = (c, k) => { const col = new THREE.Color(c); col.multiplyScalar(k); return '#' + col.getHexString(); };

function canvasFor(wmm, hmm) {
  const c = document.createElement('canvas');
  c.width = Math.max(16, Math.round(wmm * PX)); c.height = Math.max(16, Math.round(hmm * PX));
  return c;
}
function texture(canvas) {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

// A board's top: mask, traces running in straight and 45° runs, SMD pad
// pairs, vias, a header row of pads along one edge, silkscreen outlines and
// its label. size in metres; returns a texture mapped over the whole face.
export function boardTexture(color, size, label = '', { headerEdge = 'none', holes = true } = {}) {
  const key = `board:${color}:${size}:${label}:${headerEdge}`;
  if (cache.has(key)) return cache.get(key);
  const [wmm, hmm] = size.map((v) => v * 1000), c = canvasFor(wmm, hmm), g = c.getContext('2d'), r = rng(key);
  const W = c.width, H = c.height;
  g.fillStyle = hex(color); g.fillRect(0, 0, W, H);
  // traces: copper under the mask reads a shade lighter
  g.strokeStyle = shade(color, 1.45); g.lineCap = 'round'; g.lineJoin = 'round';
  const nTr = Math.round((wmm * hmm) / 18);
  for (let i = 0; i < nTr; i++) {
    g.lineWidth = PX * (0.25 + r() * 0.35);
    let x = r() * W, y = r() * H;
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0; k < 3; k++) {
      const len = PX * (2 + r() * 9), dir = Math.floor(r() * 8) * Math.PI / 4;
      x += Math.cos(dir) * len; y += Math.sin(dir) * len; g.lineTo(x, y);
    }
    g.stroke();
  }
  // vias
  for (let i = 0; i < nTr / 2; i++) {
    const x = r() * W, y = r() * H;
    g.fillStyle = '#c9b071'; g.beginPath(); g.arc(x, y, PX * 0.35, 0, 7); g.fill();
    g.fillStyle = '#20180c'; g.beginPath(); g.arc(x, y, PX * 0.15, 0, 7); g.fill();
  }
  // SMD pad pairs (0603-ish), tinned
  g.fillStyle = '#d8d8d2';
  for (let i = 0; i < nTr / 3; i++) {
    const x = r() * (W - PX * 3), y = r() * (H - PX * 2), v = r() < 0.5;
    g.fillRect(x, y, PX * (v ? 0.8 : 0.9), PX * (v ? 0.9 : 0.8));
    g.fillRect(x + (v ? 0 : PX * 1.6), y + (v ? PX * 1.6 : 0), PX * (v ? 0.8 : 0.9), PX * (v ? 0.9 : 0.8));
    g.strokeStyle = 'rgba(240,240,235,0.55)'; g.lineWidth = 1;
    g.strokeRect(x - PX * 0.4, y - PX * 0.4, PX * (v ? 1.6 : 3.3), PX * (v ? 3.3 : 1.6));
  }
  // rows of through-hole pads along edges, each with its solder joint:
  // 'top', 'bottom', 'left', 'right', or both of a pair ('topbottom', 'leftright')
  const edges = { none: [], topbottom: ['top', 'bottom'], leftright: ['left', 'right'] }[headerEdge] ?? [headerEdge];
  for (const edge of edges) {
    const along = edge === 'top' || edge === 'bottom', n = Math.floor((along ? wmm : hmm) / 2.54) - 1;
    for (let i = 0; i < n; i++) {
      const t = (i + 1) * 2.54 * PX, e = PX * 1.27;
      const x = along ? t : edge === 'left' ? e : W - e, y = along ? (edge === 'top' ? e : H - e) : t;
      g.fillStyle = '#d6c27a'; g.beginPath(); g.arc(x, y, PX * 0.85, 0, 7); g.fill();
      g.fillStyle = '#e9e9e4'; g.beginPath(); g.arc(x, y, PX * 0.55, 0, 7); g.fill();     // the solder joint, the pin's tip in it
      g.fillStyle = '#9b9b95'; g.fillRect(x - PX * 0.3, y - PX * 0.3, PX * 0.6, PX * 0.6);
    }
  }
  // mounting holes in the corners of a board big enough to have them
  if (holes && wmm > 25 && hmm > 18) {
    for (const [x, y] of [[2.5, 2.5], [wmm - 2.5, 2.5], [2.5, hmm - 2.5], [wmm - 2.5, hmm - 2.5]]) {
      g.fillStyle = '#d6c27a'; g.beginPath(); g.arc(x * PX, y * PX, PX * 1.6, 0, 7); g.fill();
      g.fillStyle = '#0d0d0d'; g.beginPath(); g.arc(x * PX, y * PX, PX * 1.1, 0, 7); g.fill();
    }
  }
  // silkscreen: a couple of part outlines and the label
  g.strokeStyle = 'rgba(245,245,240,0.8)'; g.lineWidth = Math.max(1, PX * 0.15);
  for (let i = 0; i < 2; i++) g.strokeRect(r() * W * 0.6, r() * H * 0.6, PX * (3 + r() * 5), PX * (2 + r() * 4));
  if (label) {
    g.fillStyle = 'rgba(245,245,240,0.92)';
    g.font = `bold ${Math.max(9, Math.min(PX * 2.2, W / (label.length * 0.75)))}px Helvetica, Arial, sans-serif`;
    g.textBaseline = 'bottom'; g.fillText(label, PX * 1.2, H - PX * 1.0);
  }
  const t = texture(c);
  cache.set(key, t);
  return t;
}

// One 2.54 mm cell of perfboard: an FR4 square with a tinned ring and its
// hole, to repeat across the board.
export function perfTexture(color, size) {
  const key = `perf:${color}:${size}`;
  if (cache.has(key)) return cache.get(key);
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext('2d');
  g.fillStyle = hex(color); g.fillRect(0, 0, 32, 32);
  g.fillStyle = '#cfcfc8'; g.beginPath(); g.arc(16, 16, 10, 0, 7); g.fill();
  g.fillStyle = '#9a9a92'; g.beginPath(); g.arc(16, 16, 10, 0, 7); g.lineWidth = 1.2; g.strokeStyle = '#9a9a92'; g.stroke();
  g.fillStyle = '#0b0c0c'; g.beginPath(); g.arc(16, 16, 4.5, 0, 7); g.fill();
  const t = texture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(size[0] / 0.00254, size[1] / 0.00254);
  cache.set(key, t);
  return t;
}

// A female header's top: black, a square entry for each pin, n along the
// texture's u.
export function socketTexture(n) {
  const key = `socket:${n}`;
  if (cache.has(key)) return cache.get(key);
  const c = document.createElement('canvas'); c.width = n * 24; c.height = 24;
  const g = c.getContext('2d');
  g.fillStyle = '#121214'; g.fillRect(0, 0, c.width, 24);
  for (let i = 0; i < n; i++) {
    g.fillStyle = '#2a2a2e'; g.fillRect(i * 24 + 5, 5, 14, 14);                    // the funnel
    g.fillStyle = '#030303'; g.fillRect(i * 24 + 8, 8, 8, 8);                      // the entry
    if (i) { g.fillStyle = '#1d1d20'; g.fillRect(i * 24 - 1, 0, 2, 24); }          // the moulding's seam
  }
  const t = texture(c);
  cache.set(key, t);
  return t;
}

// A chip's top: black epoxy, its marking, and the pin-1 dot.
export function chipTexture(label, size) {
  const key = `chip:${label}:${size}`;
  if (cache.has(key)) return cache.get(key);
  const [wmm, hmm] = size.map((v) => v * 1000), c = canvasFor(Math.max(wmm, 6), Math.max(hmm, 6)), g = c.getContext('2d');
  const W = c.width, H = c.height;
  g.fillStyle = '#17181a'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#2a2b2e'; g.beginPath(); g.arc(W * 0.16, H * 0.18, Math.min(W, H) * 0.07, 0, 7); g.fill();
  g.fillStyle = 'rgba(200,200,196,0.85)'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const lines = label.split('\n'), fs = Math.min(H / (lines.length + 1), W / (Math.max(...lines.map((l) => l.length)) * 0.62));
  g.font = `${fs}px Helvetica, Arial, sans-serif`;
  lines.forEach((l, i) => g.fillText(l, W / 2, H / 2 + (i - (lines.length - 1) / 2) * fs * 1.1));
  const t = texture(c);
  cache.set(key, t);
  return t;
}

// A module's shield can: brushed steel, its marking pressed in.
export function shieldTexture(lines, size) {
  const key = `can:${lines}:${size}`;
  if (cache.has(key)) return cache.get(key);
  const [wmm, hmm] = size.map((v) => v * 1000), c = canvasFor(wmm, hmm), g = c.getContext('2d'), r = rng(key);
  const W = c.width, H = c.height;
  g.fillStyle = '#b9bdc2'; g.fillRect(0, 0, W, H);
  for (let y = 0; y < H; y += 1) { g.fillStyle = `rgba(255,255,255,${0.04 + r() * 0.06})`; g.fillRect(0, y, W, 1); }
  g.fillStyle = 'rgba(60,64,70,0.75)'; g.textAlign = 'center'; g.textBaseline = 'middle';
  const ls = lines.split('\n'), fs = Math.min(H / (ls.length + 2), W / (Math.max(...ls.map((l) => l.length)) * 0.6));
  g.font = `bold ${fs}px Helvetica, Arial, sans-serif`;
  ls.forEach((l, i) => g.fillText(l, W / 2, H / 2 + (i - (ls.length - 1) / 2) * fs * 1.25));
  const t = texture(c);
  cache.set(key, t);
  return t;
}

// The six materials of a box whose +z face (or the named face) shows `map`:
// BoxGeometry's group order is +x, -x, +y, -y, +z, -z.
export function faceMaterials(side, map, face = 'z', top = {}) {
  const topMat = new THREE.MeshStandardMaterial({ map, roughness: 0.55, metalness: 0.05, ...top });
  const i = { x: 0, y: 2, z: 4 }[face];
  return Array.from({ length: 6 }, (_, k) => (k === i ? topMat : side));
}
