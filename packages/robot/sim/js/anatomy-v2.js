// The anatomy of the two cubes on legs (two_cube_v2_robot.urdf): the
// current body's entries where the parts are the same, its own where the legs
// change them. Nothing here has been built; docs/07-no-legs.md has the numbers.
import { ELEMENTS, RELATIONS, anatomyOf } from './anatomy.js';

const DOC = '../docs/07-no-legs.md';
const was = Object.fromEntries(ELEMENTS.map((e) => [e.id, e]));
const fact = (el, name, value) => el.facts.map(([k, v]) => [k, k === name ? value : v]);

const changed = {
  chassis: {
    links: ['base_link'],
    role: 'The lower cube, now carried by two hips instead of two axles.',
    detail: `The same 160 × 160 × 175 mm smoked acrylic box, with the bank at the back, the
controller on its shelf and the arm servos in the top. The steppers, stub
axles, pillow blocks and both washer stacks are gone from it.

Where the steppers lay are two hip servos, shafts out. An acrylic wall cannot
carry a leg, so a 3 mm aluminium plate backs each side wall, with a 12 mm
bearing block and two 6803-2RS on it: they take the leg's weight and moments,
and the servo only turns the hub. The XL4016 on the front wall moves to the
middle; a second one, for the four leg servos alone, stands on the right wall
beside the bank.

There is no ballast and no trim: the hips and knees move the axle to wherever
the centre of mass is, so the module stands level.`,
    facts: [
      ['Mass', '1.25 kg — estimate: the current 0.939, less ~0.15 of axles and brackets, plus ~0.46 of hips, second converter and wiring'],
      ['Size', '160 × 160 × 175 mm; its floor 137 to 252 mm off the ground'],
      ['Frame', 'base_link, at the box\'s centre, 225 to 340 mm up'],
      ['Hip axis', '(23.4, −60) mm from the centre, in the steppers\' old place'],
      ['Houses', 'power bank (back) · controller, two hip servos, buck, neck plate, arm servos (front) · second buck, PD trigger, fuse, switch (right wall) · IMU (floor)'],
      ['Off', 'it falls: there is no edge near enough to the floor to sit on'],
    ],
    doc: DOC,
  },
  footprint: {
    detail: `Not a part: the point on the ground under the module's centre. The wheels
touch the floor about 13 mm behind it, under the centre of mass, and they are
the only things that should ever touch the ground.`,
    facts: [['Kind', 'frame, massless'], ['Ride height', '0.225 to 0.340 m to base_link, 0.285 at the stance'], ['Track', '294 mm, tyre centre to tyre centre']],
    doc: DOC,
  },
  controller: {
    role: 'The reflexes: the balance loop, the step pulses, the legs\' kinematics and nine servos run here.',
    detail: `The current robot's board: an ESP32-S3 and two TMC2208 on one perfboard over
the shelf. It gains work: the legs' inverse kinematics at every step (two
square roots and a few arccosines), the slow loop that walks the axle under
the centre of mass, and four more servos, whose signals leave on one 4-wire
lead to the board on the right wall.

Nine servos are one more than the ESP32-S3's eight LEDC channels, so one has
to come from its MCPWM. The step count is still the only odometry, and here
it also has to subtract the hip's and knee's commanded rates, because the
motor turns with the shin.`,
    facts: [
      ['Mass', '0.040 kg, board and all'],
      ['Runs', 'pitch PD → wheel speed, speed PI → lean; leg IK; the axle under the CoM'],
      ['Drives', '2 steppers via TMC2208; 9 servos: 4 in the legs, 2 in the neck, 3 in the arms'],
      ['Reads', 'MPU-6050 over I²C — no encoders, no servo feedback'],
      ['Link', 'Wi-Fi (UDP) to the mini PC · USB-C only for flashing'],
    ],
  },
  imu: {
    detail: `The same GY-521 (MPU-6050) on standoffs on the module's floor. On legs it is
further from the axle: 85 to 200 mm above it, where the current robot's is 35 mm
below, so body rotation adds more acceleration to what it reads. The gyro
does not care; the accelerometer's share of the pitch estimate has to be kept
small. Not simulated: the sandbox reads the true attitude.`,
  },
  camera: { facts: fact(was.camera, 'Height', '~0.38 to 0.50 m off the ground, 0.44 at the stance') },
  motors: {
    detail: `The current robot's two NEMA 17 steppers, moved out to the shins: each hangs
on the outer face of its shin 32 mm below the knee, shaft inward, between the
wheel and the thigh's servo, and drives the wheel through a 280 mm belt (20T →
60T, 98 mm centres) running between the shin's plates.

A motor on the moving shin is 0.29 kg the knee has to swing. The other place,
at the hip with a second belt stage, would be lighter on the leg and heavier
on parts; the torque at the wheel is the same either way.`,
    facts: [
      ['Part', 'NEMA 17 17HS4401S, 40 mm, 0.42 N·m, 1.5 A, 5 mm shaft — reused'],
      ['Mass', '0.290 kg each'],
      ['Reduction', 'GT2 20T → 60T, 3:1, 280 mm belt'],
      ['At the wheel', '0.77 N·m at 1.2 A RMS, as now'],
      ['Cable', 'four wires down the thigh and round the knee, with slack for its whole range'],
    ],
    mount: 'On the shin, 32 mm from the knee, outboard of the outer plate.',
    doc: DOC,
  },
  wheels: {
    detail: `The same 125 × 67 mm monster-truck wheels on 5 mm stub axles, each axle in two
flanged F625ZZ, one in each plate of the shin. The track grows from 236 to
294 mm, because the leg stands between the wall and the wheel.`,
    facts: [['Diameter', '125 mm, 67 mm wide'], ['Mass', '~0.13 kg each — estimate, weigh one'], ['Track', '294 mm'], ['Friction', 'μ 1.2 / 1.0 in the URDF']],
    mount: 'Continuous joints at the ends of the shins, 147 mm out from the centre.',
    doc: DOC,
  },
  lift: {
    role: 'The current arms, unchanged: fold, reach, wave. They no longer reach the floor.',
    detail: `The same two arms, hubs, belts and servos in the same holes. What changes is
where they are: the shoulder is now 303 to 418 mm off the floor and the arms
are 260 mm long, so the hooks stop about 12 cm above it at the lowest crouch.
Picking something off the floor is the current robot's job.

They still move the centre of mass, and the legs answer by moving the axle.
Switched off, they hold still: there is nothing for them to park on.`,
    facts: [...was.lift.facts.filter(([k]) => k !== 'Off'), ['Lowest hooks', '~12 cm off the floor, crouched']],
    doc: DOC,
  },
  powerbank: {
    role: 'The whole energy budget — and 28 % of the robot\'s mass.',
    detail: `The current robot's 60 000 mAh / 222 Wh station, in the same place at the back
of the module. There it used to decide which way the robot falls; here the
legs put the axle under the centre of mass instead. Its USB-C 1 also feeds
the second 6 V converter, for the leg servos. If they stall together they ask
for more than the port's 100 W, so the firmware has to keep them from it. Not
tested.`,
    facts: fact(was.powerbank, 'Runtime', 'under 3 h — the steppers as now (~18 W), plus the leg servos holding; an estimate'),
    doc: DOC,
  },
};

const legs = [
  {
    id: 'thighs', name: 'Thighs · hip and knee servos', group: 'motion', links: ['thigh_left', 'thigh_right'], anchor: 'thigh_left',
    joints: ['hip_left', 'hip_right'],
    role: 'The upper half of each leg, and the servo that bends the knee.',
    detail: `Two 3 mm aluminium plates, 120 mm between pivots. The inner one bolts to the hub
the hip servo turns. The knee servo is not at the knee: there it would meet the
wheel or the motor when the leg folds. It sits outside the thigh, up by the
hip, and turns the knee 1:1 through a 24 mm crank and a push rod parallel to
the thigh.

An extension spring from the shin's lever to a post near the hip pulls the
knee straight. Standing on both legs the knee needs 0.9 to 1.7 N·m and the
spring gives that to within 0.15 over the whole range, so the servo is left
with moving the leg, and with the moments when one leg carries more than half.`,
    facts: [
      ['Servos', 'DS3235 class, 35 kg·cm: 2.9 N·m stall at 6 V, by its datasheet'],
      ['Knee, both legs', '1.72 N·m crouched, 1.49 at the stance, 0.92 tall — calculated'],
      ['Knee, one leg', '3.69 N·m crouched: too much for the servo alone, 1.85 with the spring'],
      ['Hip', '0.35 N·m on both legs, 1.2 on one — calculated'],
      ['Spring', '~1.65 N/mm, 75 mm free, 97 to 128 mm stretched — calculated'],
      ['Mass', '0.175 kg each — estimate'],
    ],
    mount: 'Hip revolute at (23.4, ±97, −60) mm, on two 6803-2RS in the module\'s wall.',
    doc: DOC,
  },
  {
    id: 'shins', name: 'Shins', group: 'motion', links: ['shin_left', 'shin_right'], anchor: 'shin_left',
    joints: ['knee_left', 'knee_right'],
    role: 'The lower half of each leg: it carries the motor, the belt and the wheel.',
    detail: `Two 3 mm aluminium plates, 130 mm from knee to axle, with the thigh folding
between them. Past the knee they run on 24 mm: that stub is the lever the push
rod and the spring pull on. The 60T and the belt run between the plates, the
motor bolts to the outside of the outer one.

130 mm is close to the shortest that works: the motor has to clear the tyre and
still reach the 60T with a belt that is sold.`,
    facts: [
      ['Knee range', '38° folded, 52° stretched from the stance — limited by the plates, the belt and the motor'],
      ['Mass', '0.165 kg each, plus the 0.290 kg motor and the wheel — estimate'],
      ['Knee pin', '6 mm, through both plate pairs'],
    ],
    mount: 'Knee revolute at the thigh\'s end, behind the hip.',
    doc: DOC,
  },
];

const elements = ELEMENTS.flatMap((e) => {
  const el = changed[e.id] ? { ...e, ...changed[e.id] } : e;
  return e.id === 'motors' ? [...legs, el] : [el];
});

// The edges that no longer hold, and the ones the legs add.
const gone = (r) => r.from === 'chassis' && r.to === 'wheels';
const relations = [
  ...RELATIONS.filter((r) => !gone(r)),
  { from: 'powerbank', to: 'thighs', kind: 'power', label: '20 V → its own XL4016 → 6 V for the four leg servos' },
  { from: 'controller', to: 'thighs', kind: 'command', label: 'hip and knee angles from the leg IK · LEDC, and one MCPWM channel' },
  { from: 'chassis', to: 'thighs', kind: 'mechanical', label: 'hip_left / hip_right · revolute, on two 6803-2RS each' },
  { from: 'thighs', to: 'shins', kind: 'mechanical', label: 'knee_left / knee_right · revolute, by crank and push rod, spring-assisted' },
  { from: 'shins', to: 'motors', kind: 'mechanical', label: 'carry the motors, bolted to the outer plates' },
  { from: 'shins', to: 'wheels', kind: 'mechanical', label: 'wheel_left / wheel_right · continuous, stub axles in two F625ZZ' },
];

export const V2_RELATIONS = relations;            // anatomy-v3.js starts from them
export const V2_ANATOMY = anatomyOf(elements, relations);
