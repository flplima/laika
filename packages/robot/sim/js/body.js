// Which body the sandbox shows: the robot being built, on two wheels, or the
// same robot on legs, a future upgrade (?body=legged). The choice is in the
// URL and switching reloads the page; anything else in `body` is the default.
import { ANATOMY } from './anatomy.js';
import { LEGGED_ANATOMY } from './anatomy-legged.js';

const BODIES = {
  // look: the height the orbit camera starts aimed at, m.
  wheels: { urdf: 'two_cube_robot.urdf', sub: 'Two cubes on two wheels', look: 0.32, anatomy: ANATOMY },
  legged: { urdf: 'two_cube_legged_robot.urdf', sub: 'Two cubes on wheeled legs, a future upgrade', look: 0.40, anatomy: LEGGED_ANATOMY },
};
const asked = new URLSearchParams(location.search).get('body');
const id = Object.hasOwn(BODIES, asked ?? '') ? asked : 'wheels';
export const BODY = { id, ...BODIES[id] };
document.body.dataset.robot = id;                  // style.css hides what the other body has

// Two links: the page's address with the body swapped and the open tab kept.
export function mountBodySwitch(root, tabs) {
  for (const a of root.querySelectorAll('a[data-body]')) {
    if (a.dataset.body === id) a.setAttribute('aria-current', 'true');
    const aim = () => { a.href = `${location.pathname}${a.dataset.body === 'wheels' ? '' : `?body=${a.dataset.body}`}#tab=${tabs.current}`; };
    aim();
    for (const ev of ['pointerenter', 'pointerdown', 'focus']) a.addEventListener(ev, aim);
    a.addEventListener('click', (e) => { aim(); if (a.dataset.body === id) e.preventDefault(); });
    // Space works as on a button, and drives nothing.
    a.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); a.click(); } if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });
  }
}

// The legged body's Build tab. Not a tutorial: nobody has built it. data-item
// is what the scene lights when the line is pointed at.
const CHANGES = [
  ['Comes off', [
    ['Both steppers from the module floor, with their L brackets. The same motors go on the shins'],
    ['The stub axles in the side walls, their rings, the four-layer pillow blocks and the 160 mm belts'],
    ['The two washer stacks (0.39 kg): the hips put the axle under the centre of mass, so nothing has to pull it back'],
  ]],
  ['Goes on', [
    ['Per leg, two pairs of 3 mm aluminium plates: thigh 120 mm, shin 130 mm between pivots', 'thigh-plates'],
    ['Four 35 kg·cm servos (DS3235 class): two lie in the module for the hips, two ride the thighs for the knees', 'ds3235'],
    ['A crank and push rod per leg: the knee servo sits up by the hip, out of the wheel\'s way', 'knee-linkage'],
    ['One extension spring per knee, about 1.65 N/mm, 75 mm free: it carries the standing load', 'knee-springs'],
    ['Aluminium hip plates inside the side walls, each with a bearing block and two 6803-2RS', 'hip-blocks'],
    ['A 280 mm GT2 belt per shin, with the 20T and 60T from now', 'belts-280'],
    ['A second XL4016 for the leg servos alone, and a small board for their leads', 'xl4016-legs'],
    ['New side walls and floor: other holes. The cut files here are the current robot\'s only'],
  ]],
  ['Stays as it is', [['Head, neck, arms, power bank, controller board, IMU and wheels']]],
  ['Not known yet', [
    ['Whether a bought servo really holds the 1.8 to 2 N·m one leg asks for: bench-test one before buying four'],
    ['Play in the hips, knees and rods. The model has none; 1° at the hip moves the axle about 4 mm'],
    ['Lost steps and the odometry while the legs move: the servos report no angle'],
    ['The ninth servo: the ESP32-S3 has 8 LEDC channels, so one has to come from MCPWM'],
    ['A stand. Switched off on its wheels, it falls'],
    ['Every mass on the legs: estimates until the parts are on a scale'],
  ]],
];
const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const changesHTML = () => `
  <h2>What changes from the current robot</h2>
  <p>A design to look at and drive, not a build guide: nobody has built it. Point at a part to light it.</p>
  ${CHANGES.map(([title, items]) => `<h3>${title}</h3><ul>${items.map(([t, item]) => `<li${item ? ` data-item="${item}"` : ''}>${esc(t)}.</li>`).join('')}</ul>`).join('')}
  <p style="margin-top:12px"><a href="../docs/07-no-legs.md" target="_blank" rel="noopener">The numbers, and what to prove first &rarr;</a></p>`;
