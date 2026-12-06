// The Head tab's Move block: tilt presets, the speed, the gestures and Stop.
// It only draws and calls `head` (head.js); the neck slider above it stays the
// owner of "where the neck is" and follows the head's moves.
const LABEL = {
  tilt: 'Tilting', nod: 'Nodding', 'double-nod': 'Nodding twice', shake: 'Shaking its head',
  'look-around': 'Looking around', curious: 'Curious', sleep: 'Going to sleep', wake: 'Waking up',
};

export function mountHeadPanel(root, head) {
  const status = root.querySelector('#head-status');
  const speeds = [...root.querySelectorAll('[data-speed]')];
  const gestures = [...root.querySelectorAll('[data-gesture]')];

  for (const b of root.querySelectorAll('[data-tilt]')) b.addEventListener('click', () => head.tilt(b.dataset.tilt));
  for (const b of gestures) b.addEventListener('click', () => head.gesture(b.dataset.gesture));
  for (const b of speeds) b.addEventListener('click', () => { head.speed = b.dataset.speed; draw(); });
  root.querySelector('#head-stop').addEventListener('click', () => head.stop());

  let shown = '';
  function draw() {
    const run = head.running;
    for (const b of speeds) b.setAttribute('aria-pressed', String(b.dataset.speed === head.speed));
    for (const b of gestures) b.classList.toggle('running', b.dataset.gesture === run);
    const text = run ? `${LABEL[run] ?? run}…` : 'Still.';
    if (text !== shown) { shown = text; status.textContent = text; }
  }
  // Cheap enough to poll: two class toggles and a text compare, 10 times a second.
  setInterval(draw, 100);
  draw();
  return { draw };
}
