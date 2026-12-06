// The Eyes section of the sidebar: a diagram of the two jewels (a button per
// LED, laid out like the board), a colour, an intensity, the effects. It only
// draws and edits `eyes` (eyes.js); the 3D eyes follow that state on their
// own. Everything here is a real <button> or <input>, so it works from the
// keyboard: Tab to a dot, Space or Enter selects it (with Shift or ⌘ held for
// "add").
import { LED_COUNT, LED_SPOT, JEWEL_SPACING, EYE_CAP, mirrorOf } from './eyes.js';

const CELL = 30;                       // px between a ring dot and the centre one

export function mountEyePanel(root, eyes) {
  const $ = (sel) => root.querySelector(sel);
  const jewels = $('#eye-jewels'), color = $('#eye-color'), level = $('#eye-level'), levelV = $('#eye-level-v');
  const mirror = $('#eye-mirror'), draw = $('#eye-draw'), hint = $('#eye-sel-hint');
  const fxButtons = [...root.querySelectorAll('[data-fx]')];
  const selected = new Array(LED_COUNT).fill(false);
  const dots = [];

  // One diagram per eye. Seen from the front, as the 3D face is: the robot's
  // left eye is on the viewer's right, and the dot for LED (y, z) sits at (+y, -z).
  for (const [first, name, label] of [[7, 'right', 'Right eye'], [0, 'left', 'Left eye']]) {
    const j = document.createElement('div');
    j.className = 'jewel';
    for (let k = 0; k < 7; k++) {
      const [y, z] = LED_SPOT[k], b = document.createElement('button');
      b.type = 'button'; b.className = 'dot';
      b.style.left = `${48 + (y / JEWEL_SPACING) * CELL}px`;
      b.style.top = `${48 - (z / JEWEL_SPACING) * CELL}px`;
      b.dataset.led = String(first + k);
      b.setAttribute('aria-label', `${label}, LED ${first + k}${k === 0 ? ' (centre)' : ''}`);
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', (e) => pick(first + k, e.shiftKey || e.metaKey || e.ctrlKey));
      j.appendChild(b); dots[first + k] = b;
    }
    const n = document.createElement('span'); n.className = 'jewel-name'; n.textContent = label;
    j.appendChild(n); jewels.appendChild(j);
  }

  function pick(i, add) {
    if (add) selected[i] = !selected[i];
    else { selected.fill(false); selected[i] = true; }
    syncSelection();
  }
  function select(which) {
    for (let i = 0; i < LED_COUNT; i++) selected[i] = which === 'all' || (which === 'left' && i < 7) || (which === 'right' && i >= 7);
    syncSelection();
  }
  const targets = () => {
    const t = [];
    for (let i = 0; i < LED_COUNT; i++) if (selected[i]) t.push(i);
    return t;
  };
  // Edit the selection, and, mirrored, each LED's counterpart on the other eye.
  function apply(patch) {
    const t = targets();
    if (mirror.checked) for (const i of [...t]) { const m = mirrorOf(i); if (!t.includes(m)) t.push(m); }
    if (t.length) eyes.set(t, patch);
  }

  function syncSelection() {
    const t = targets();
    for (let i = 0; i < LED_COUNT; i++) dots[i].setAttribute('aria-pressed', String(selected[i]));
    const none = t.length === 0;
    for (const r of [color, level]) { r.disabled = none; r.closest('.row').classList.toggle('off', none); }
    hint.textContent = none ? 'Click a dot to select it; shift- or ⌘-click adds.' : `${t.length} LED${t.length > 1 ? 's' : ''} selected.`;
    if (!none) {                                    // show the first one's values
      const v = eyes.get(t[0]);
      color.value = v.color; level.value = String(Math.round(v.intensity * 100)); levelV.textContent = `${level.value} %`;
    }
  }

  color.addEventListener('input', () => apply({ color: color.value }));
  level.addEventListener('input', () => { levelV.textContent = `${level.value} %`; apply({ intensity: +level.value / 100 }); });
  for (const b of root.querySelectorAll('[data-sel]')) b.addEventListener('click', () => select(b.dataset.sel));
  for (const b of fxButtons) b.addEventListener('click', () => eyes.effect(b.dataset.fx));
  $('#eye-reset').addEventListener('click', () => { eyes.reset(); syncSelection(); });

  // The dots follow what each LED shows, at most 20 times a second.
  let shownVersion = -1, lastDraw = 0;
  function paint() {
    for (let i = 0; i < LED_COUNT; i++) {
      const c = eyes.showRGB(i), m = Math.max(c[0], c[1], c[2]);
      // the colour as it looks lit: its brightest channel at full, glow by brightness
      dots[i].style.setProperty('--c', `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`);
      dots[i].style.setProperty('--g', m.toFixed(2));
    }
    draw.textContent = `Drawing ${eyes.amps().toFixed(2)} A of 5 V, at most ${eyes.maxAmps.toFixed(2)} A (cap ${Math.round(EYE_CAP * 100)} %).`;
    for (const b of fxButtons) b.setAttribute('aria-pressed', String(eyes.running === b.dataset.fx));
    shownVersion = eyes.version;
  }
  function loop(now) {
    requestAnimationFrame(loop);
    if (eyes.version !== shownVersion && now - lastDraw > 50) { lastDraw = now; paint(); }
  }
  eyes.onChange(() => { shownVersion = -1; });
  syncSelection(); paint();
  requestAnimationFrame(loop);
}
