// Which body the sandbox shows: the robot being built, on two wheels; the
// same robot on legs, a future upgrade (?body=v2); or that one with two separate
// arms and grippers, a later one (?body=v3). The choice is in the
// URL and switching reloads the page; anything else in `body` is the default.
import { ANATOMY } from './anatomy.js';
import { V2_ANATOMY } from './anatomy-v2.js';
import { V3_ANATOMY } from './anatomy-v3.js';

const BODIES = {
  // look: the height the orbit camera starts aimed at, m. arms: joined by the crossbar, or two.
  v1: { urdf: 'two_cube_robot.urdf', legged: false, sub: 'v1: two cubes on two wheels', look: 0.32, arms: 'joined', anatomy: ANATOMY },
  v2: { urdf: 'two_cube_v2_robot.urdf', legged: true, sub: 'v2: two cubes on wheeled legs, a future upgrade', look: 0.40, arms: 'joined', anatomy: V2_ANATOMY },
  v3: { urdf: 'two_cube_v3_robot.urdf', legged: true, sub: 'v3: v2 with two separate arms and grippers, after v2', look: 0.40, arms: 'two', anatomy: V3_ANATOMY },
};
const asked = new URLSearchParams(location.search).get('body');
const id = Object.hasOwn(BODIES, asked ?? '') ? asked : 'v1';
export const BODY = { id, ...BODIES[id] };
document.body.dataset.arms = BODY.arms;
document.body.dataset.legs = BODY.legged ? 'yes' : 'no';  // style.css hides what the other body has

// Three links: the page's address with the body swapped and the open tab kept.
export function mountBodySwitch(root, tabs) {
  for (const a of root.querySelectorAll('a[data-body]')) {
    if (a.dataset.body === id) a.setAttribute('aria-current', 'true');
    const aim = () => {
      const q = new URLSearchParams(location.search.includes('eyes=printed') ? { eyes: 'printed' } : {});   // the printed eyes stay on
      if (a.dataset.body !== 'v1') q.set('body', a.dataset.body);
      a.href = `${location.pathname}${q.size ? `?${q}` : ''}#tab=${tabs.current}`;
    };
    aim();
    for (const ev of ['pointerenter', 'pointerdown', 'focus']) a.addEventListener(ev, aim);
    a.addEventListener('click', (e) => { aim(); if (a.dataset.body === id) e.preventDefault(); });
    // Space works as on a button, and drives nothing.
    a.addEventListener('keydown', (e) => { if (e.key === ' ') { e.preventDefault(); a.click(); } if (e.key === ' ' || e.key === 'Enter') e.stopPropagation(); });
  }
}

// The Build tab of v2 and v3. Not a tutorial: nobody has built either. data-item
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
// v3's, against v2.
const CHANGES_V3 = [
  ['Comes off', [
    ['The two 125 × 67 mm wheels and their 5 mm stub axles'],
    ['The four 35 kg·cm leg servos: they cannot hold it on one leg'],
    ['The joined arms: their tube across the module, the belts, the pulleys, the crossbar with its hooks and the plate'],
    ['The tube\'s slot and sleeves in the side walls'],
  ]],
  ['Goes on', [
    ['Per side, a shoulder turntable outside the wall: an MG996R standing up, and a bearing block with two 6803-2RS over it', 'shoulder-blocks'],
    ['Per arm, two 20 kg·cm servos (DS3218MG) for shoulder pitch and elbow: two of the four are v2\'s', 'arm-ds3218'],
    ['Per arm, an upper arm of 130 mm and a forearm of 120, aluminium beams with U brackets', 'arm-links'],
    ['Per hand, two MG92B: one for the wrist, one for both jaws', 'arm-mg92b'],
    ['Per hand, two jaws on a pair of 24 mm gear sectors, with silicone pads. They open 89 mm', 'grippers'],
    ['A PCA9685 board (16 servo channels) on its own I²C bus, for the arms and the neck', 'pca9685'],
    ['A third XL4016, for the arm servos alone', 'xl4016-arms'],
    ['Per leg, two firm discs on one 8 mm axle through the shin: a 125 × 24 mm wheel inside, under the module, and an 84 × 24 mm outrigger outside. It can stand on one leg on the two', 'wheels'],
    ['Per disc, a hub that fixes it to the axle. The axles turn in F688ZZ, which fit the F625ZZ\'s holes', 'wheels'],
    ['Four 12 V serial servos for hips and knees (STS3250 class): 4.9 N·m at stall, 1.57 for long', 'ds3235'],
    ['The legs\' XL4016 set to 12 V, and a driver for the servos\' serial bus', 'xl4016-legs'],
    ['Stiffer knee springs, 0.85 N·m/rad at the knee for 0.70: it weighs a fifth more'],
    ['New side walls: holes for the shoulders and their leads'],
  ]],
  ['Stays as it is', [['Head, neck, the legs\' plates, belts and motors, power bank, controller board and IMU']]],
  ['Not known yet', [
    ['Whether a leg servo holds 1.2 N·m for minutes without cooking. On one leg it has to. Bench-test one first'],
    ['Whether the tyres are stiff enough: on one leg each has to give less than 1 mm under 6 N. Foam will not do'],
    ['Whether 20 kg·cm servos hold the arm as their label says. Bench-test one at 0.7 N·m, hot'],
    ['Play: 1° at the shoulder is 6 mm at the pads with the arm out. The model has none'],
    ['How it would find an object. The sandbox tells it; a camera and a program are a project of their own'],
    ['How it would feel one: these servos report nothing. It needs a wire from the jaw servo\'s pot, or a current sensor'],
    ['Whether the bank\'s 100 W carries two arms, four leg servos and the wheels at a bad moment'],
    ['Every mass on the arms: estimates until the parts are on a scale'],
  ]],
];
const esc = (t) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const changesHTML = () => `
  <h2>What changes from ${id === 'v3' ? 'v2' : 'the current robot'}</h2>
  <p>A design to look at and drive, not a build guide: nobody has built it.${id === 'v3' ? ' It comes after v2, and needs v2 first.' : ''} Point at a part to light it.</p>
  ${(id === 'v3' ? CHANGES_V3 : CHANGES).map(([title, items]) => `<h3>${title}</h3><ul>${items.map(([t, item]) => `<li${item ? ` data-item="${item}"` : ''}>${esc(t)}.</li>`).join('')}</ul>`).join('')}
  <p style="margin-top:12px"><a href="../docs/07-no-legs.md" target="_blank" rel="noopener">The numbers, and what to prove first &rarr;</a></p>`;
