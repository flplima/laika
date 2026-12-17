// v3's Arms tab: which hand, where it goes (keys or buttons), its joints, its
// gripper, the poses and the pick-up and put-down sequences. It writes the
// controller's arm targets (arms-control.js) and starts sequences (pick.js);
// it decides nothing about what is allowed.
import { SIDES, JOINTS, JAWS } from './arms-control.js';

const SPEED = 0.10, TILT = 0.9;          // m/s and rad/s while a move key or button is held
// key: [forward, outward, up, tilt]
export const MOVE_KEYS = { i: [1, 0, 0, 0], k: [-1, 0, 0, 0], u: [0, 0, 1, 0], j: [0, 0, -1, 0], n: [0, -1, 0, 0], m: [0, 1, 0, 0], t: [0, 0, 0, -1], y: [0, 0, 0, 1] };
const deg = (r) => `${(r * 180 / Math.PI).toFixed(0)}°`;

export function mountArmsPanel(root, { controller, seq, onTake }) {
  const { arms } = controller, $ = (q) => root.querySelector(q), $$ = (q) => [...root.querySelectorAll(q)];
  let hand = 'right';
  const held = new Set();                // buttons held down
  const chosen = () => (hand === 'both' ? SIDES : [hand]);
  const first = () => (hand === 'both' ? 'left' : hand);
  const say = (t) => { $('#arm-note').textContent = t; };
  // Any command by hand takes over from a sequence.
  const take = () => { if (seq.running) seq.stop('Stopped: you took over.'); onTake?.(); };

  const sliders = Object.fromEntries(JOINTS.map((j) => [j, $(`[data-joint="${j}"]`)]));
  for (const j of JOINTS) { sliders[j].min = arms.limits[j].lower; sliders[j].max = arms.limits[j].upper; sliders[j].step = 0.01; }
  const jaw = $('#c-jaw'); jaw.min = JAWS.shut; jaw.max = JAWS.open; jaw.step = 0.01;
  for (const j of JOINTS) sliders[j].addEventListener('input', () => { take(); for (const s of chosen()) arms.set(s, { [j]: +sliders[j].value }); });
  jaw.addEventListener('input', () => { take(); for (const s of chosen()) arms.grip(s, +jaw.value); });

  const pick = (h) => { hand = h; for (const b of $$('[data-hand]')) b.setAttribute('aria-pressed', String(b.dataset.hand === h)); say(''); };
  for (const b of $$('[data-hand]')) b.onclick = () => pick(b.dataset.hand);
  const next = () => pick({ left: 'right', right: 'both', both: 'left' }[hand]);
  const toggle = () => { take(); const shut = chosen().some((s) => arms.arms[s].jawCmd > JAWS.empty); for (const s of chosen()) arms.grip(s, !shut); };
  const pose = (name) => { take(); for (const s of chosen()) if (!arms.pose(s, name)) say('That pose is out of reach.'); };
  const act = {
    grip: toggle, next,
    rest: () => pose('rest'), ready: () => pose('ready'), wave: () => seq.wave(hand),
    pick: () => seq.pickUp(hand), put: () => seq.putDown(hand), stop: () => seq.stop(),
    props: () => { take(); seq.world.resetGraspables(); for (const s of SIDES) seq.held[s] = null; },
  };
  for (const b of $$('[data-act]')) b.onclick = () => act[b.dataset.act]();
  for (const b of $$('[data-move]')) {
    const k = b.dataset.move;
    b.addEventListener('pointerdown', (e) => { b.setPointerCapture(e.pointerId); held.add(k); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) b.addEventListener(ev, () => held.delete(k));
    b.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); held.add(k); } });
    b.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { held.delete(k); e.stopPropagation(); } });
  }

  const KEYS = { o: 'grip', h: 'next', v: 'pick', b: 'put', 1: 'rest', 2: 'ready', 3: 'wave' };
  return {
    get hand() { return hand; }, choose: pick, act,
    // A key press it knows: true. The move keys are held, see step().
    key: (k) => { if (!KEYS[k]) return false; act[KEYS[k]](); return true; },
    // Every frame: the held move keys and buttons, then the readings.
    step(dt, keys) {
      const on = Object.keys(MOVE_KEYS).filter((k) => keys.has(k) || held.has(k));
      if (on.length) {
        take();
        const d = on.reduce((a, k) => a.map((v, i) => v + MOVE_KEYS[k][i]), [0, 0, 0, 0]);
        const far = chosen().filter((s) => !arms.nudge(s, d.slice(0, 3).map((v) => v * SPEED * dt), d[3] * TILT * dt));
        say(far.length ? `The ${far.join(' and ')} hand goes no further that way${far.length === 1 ? ': out of reach, or the robot or the floor is in the way' : ''}.` : '');
      }
      const a = arms.arms[first()];
      for (const j of JOINTS) { if (document.activeElement !== sliders[j] || on.length || seq.running) sliders[j].value = String(a.cmd[j]); $(j === 'elbow' ? '#v-elbow2' : `#v-${j}`).textContent = deg(a.q[j]); }
      if (document.activeElement !== jaw || seq.running) jaw.value = String(a.jawCmd);
      $('#v-jaw').textContent = `${(arms.gap(first()) * 1000).toFixed(0)} mm`;
      const text = (id, t) => { const e = $(id); if (e.textContent !== t) e.textContent = t; };
      for (const s of SIDES) {
        const st = arms.state(s);
        text(`#hand-${s}`, `${st}${st === 'holding' || st === 'part open' ? ` ${(arms.gap(s) * 1000).toFixed(0)} mm` : ''}${arms.arms[s].blocked ? ' · stopped short' : ''}`);
      }
      const { p, phi } = arms.fk(first());
      text('#hand-at', `${hand === 'both' ? 'Left' : hand[0].toUpperCase() + hand.slice(1)} hand: ${(p[0] * 1000).toFixed(0)} mm ahead of the module's centre, ${(arms.arms[first()].sy * p[1] * 1000).toFixed(0)} out, ${(arms.height(first()) * 1000).toFixed(0)} off the floor, pointing ${deg(Math.PI - phi)} from straight down.`);
      text('#seq-state', seq.text);
      for (const b of $$('[data-act="pick"],[data-act="put"],[data-act="wave"]')) b.classList.toggle('active', seq.running === b.dataset.act);
    },
  };
}
