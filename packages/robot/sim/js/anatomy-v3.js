// The anatomy of v3 (two_cube_v3_robot.urdf): v2's entries, with the joined
// arms replaced by two separate ones, and feet it can stand on one at a time. Nothing here has been built;
// docs/07-no-legs.md has the numbers.
import { V2_ANATOMY, V2_RELATIONS } from './anatomy-v2.js';
import { anatomyOf } from './anatomy.js';

const DOC = '../docs/07-no-legs.md';
const sides = (n) => [`${n}_left`, `${n}_right`];
const was = V2_ANATOMY.byId;
const fact = (el, name, value) => el.facts.map(([k, v]) => [k, k === name ? value : v]);

const changed = {
  chassis: {
    detail: `The 160 × 160 × 175 mm smoked acrylic box of v2, on the same two hips. The arm
servos, their belts and the tube across the top are gone from inside it. What it
gains is outside: on each wall, up at the front, a shoulder turntable.

An acrylic wall cannot carry an arm either, so an aluminium plate backs each wall
there, as at the hips, and the bearing block and the turning servo bolt through to
it. Inside, a third XL4016 for the arm servos goes flat on the left wall, and a
PCA9685 on the front one makes their signals.

There is no ballast: the legs move the axle to wherever the centre of mass is, and
an arm stretched out, or a load, moves it.`,
    facts: [
      ['Mass', '1.41 kg — estimate: v2\'s 1.25, less 0.17 of arm servos, tube and belts, plus 0.31 of shoulder blocks, turning servos, converter and wiring, and 0.02 of heavier hip servos'],
      ...was.chassis.facts.filter(([k]) => k !== 'Mass' && k !== 'Houses'),
      ['Houses', 'power bank (back) · controller, two hip servos, buck, neck plate, PCA9685 (front) · second buck, PD trigger, fuse, switch (right wall) · third buck (left wall) · IMU (floor)'],
    ],
  },
  controller: {
    role: 'The reflexes: the balance loop, the step pulses, the kinematics of legs and arms. It commands 16 servos.',
    detail: `The same ESP32-S3 on the same board. Sixteen servos are too many for it: it has
eight LEDC channels. A PCA9685 takes the ten of the arms and the two of the neck,
on a second I²C bus, so writing to it never makes the IMU wait. The four leg servos
are on a serial bus of their own, because the balance depends on them. They report
their position, which v2's do not.

The inverse kinematics of an arm is closed form: an angle, then a two-link arm and
the wrist. What costs more is the check that an arm is clear of the robot, the floor
and the other arm, at every step.`,
    facts: [
      ['Mass', '0.040 kg, board and all'],
      ['Runs', 'balance; leg IK; arm IK and keep-out; the axle under the CoM, load included'],
      ['Drives', '2 steppers via TMC2208; 4 leg servos on a serial bus; 10 arm and 2 neck servos by the PCA9685'],
      ['Reads', 'MPU-6050 over I²C · the leg servos\' positions (the sandbox does not use them) — no encoders, nothing from the arms'],
      ['Link', 'Wi-Fi (UDP) to the mini PC · USB-C only for flashing'],
    ],
  },
  powerbank: {
    role: 'The whole energy budget — and a quarter of the robot\'s mass.',
    detail: `The same 60 000 mAh / 222 Wh station at the back of the module. Its USB-C 1 now
feeds three converters: 6 V as before, 12 V for the legs, 6 V for the arms. The
port gives 100 W to all of it. One arm's servos stalled together would ask for about
8.5 A at 6 V, 50 W, so the firmware may not let that happen. Not tested.`,
  },
  wheels: {
    name: 'Wheels and outriggers', links: ['wheel_left_link', 'wheel_right_link', 'outrigger_left_link', 'outrigger_right_link'],
    role: 'Two discs on each leg: it drives on the inner one, and stands on both when it is on one leg.',
    detail: `Each axle goes through the shin and carries two firm polyurethane discs. The driven
wheel, 125 mm, is inside, under the module. Outside is a smaller one, 84 mm, the
outrigger: standing on two legs it is 20 mm off the floor.

Leaning 16°, both discs of one leg touch, 73 mm apart, with the centre of mass between
them. So sideways it just stands there, and no joint turns sideways at all. The price
is on two wheels: they are 104 mm apart instead of v2's 294, so a push from the side
tips it onto an outrigger much sooner.

On one leg the two discs roll like a cone, round a point 225 mm away. It can go
round in that circle and nowhere else.`,
    facts: [
      ['Driven wheel', '125 × 24 mm, 0.20 kg with its hub — estimate'],
      ['Outrigger', '84 × 24 mm, 0.11 kg with its hub — estimate'],
      ['Axle', '8 mm steel, in two flanged F688ZZ'],
      ['Track', '104 mm between the wheels, 250 between the outriggers'],
      ['One leg', '16° of lean; the centre of mass can move 23 mm inward or 50 outward before it tips — calculated'],
      ['Friction', 'μ 0.9 in the URDF, less than v2\'s tyres'],
    ],
    mount: 'On the axles at the ends of the shins: the wheels 52 mm from the centre, the outriggers 125.', doc: DOC,
  },
  thighs: {
    detail: `The plates and the linkage of v2, with a stronger servo. It bends the knee 1:1 through
a crank and a push rod, from up by the hip.

On two legs the spring carries the robot to within 0.15 N·m. On one leg the servo gives
about half: 1.2 N·m standing tall, which its makers say it can do for long, and up to
2.6 crouched, which it can do only while it comes back. That is why it stands on one leg
tall. The lifted foot trails 60 mm behind: that takes load off both knees.`,
    facts: [
      ['Servos', 'STS3250 class, 12 V: 4.9 N·m stall, 1.57 rated, by the sellers. Held to 4.0 here'],
      ['Knee, both legs', '2.20 N·m crouched, 1.89 at the stance, 1.21 tall; the servo 0.11 at most'],
      ['Knee, on one leg', '2.36 N·m tall, half of it the servo\'s: 1.18 — calculated. Crouched 4.87, the servo 2.61'],
      ['Hip', '0.18 N·m on both legs, 1.1 on one — calculated'],
      ['Spring', '0.85 N·m/rad at the knee, for v2\'s 0.70 — calculated'],
      ['Mass', '0.185 kg each — estimate'],
    ],
  },
  shins: {
    facts: was.shins.facts.map(([k, v]) => [k, k === 'Mass' ? '0.192 kg each, plus the 0.290 kg motor and the two discs — estimate' : v]),
  },
};

const arms = [
  {
    id: 'shoulders', name: 'Shoulders', group: 'motion', links: sides('shoulder'), anchor: 'shoulder_left',
    joints: sides('shoulder_yaw'),
    role: 'A turntable on each side wall: it points the arm, outward or across the front.',
    detail: `The whole arm turns about a vertical shaft in two 6803-2RS, in a block on the
outside of the wall. The bearings carry the weight and the servo only turns it, so
upright it holds nothing. That is why the second joint turns instead of opening
sideways: opened to the side, a roll servo would hold the whole arm, 0.68 N·m with a
load, all the time.

It also keeps the arm in one vertical plane, so the jaws always close level. Inward it
goes 46°, enough for either hand to reach the middle in front. Each shoulder has its own
servo; nothing crosses the module.`,
    facts: [
      ['Servo', 'MG996R, 1.0 N·m stall at 6 V by its datasheet'],
      ['Holds', '0 upright, 0.13 N·m leaning 11° with the arm out — calculated'],
      ['Range', '46° inward, 90° outward'],
      ['Mass', '0.090 kg each, with the pitch servo — estimate'],
    ],
    mount: 'At (60, ±121, 75) mm from the module\'s centre, on the wall\'s aluminium plate.', doc: DOC,
  },
  {
    id: 'arms', name: 'Arms', group: 'motion', links: [...sides('upper_arm'), ...sides('forearm')], anchor: 'upper_arm_left',
    joints: [...sides('shoulder_pitch'), ...sides('elbow')],
    role: 'Two separate arms, each its own chain of joints. They can hold different poses.',
    detail: `Upper arm 130 mm, forearm 120. The elbow servo sits at the elbow, its body to the
back, and is most of what the shoulder has to lift. With the arm straight out and 100 g
in the hand the shoulder holds 0.68 N·m, a third of its stall torque: 150 g would be
0.85, and a hobby servo held above half its stall does not last.

The arms keep out of everything the head can sweep, so the head is free to look anywhere,
and out of the module, the legs, the wheels, the floor and each other. A target that would
touch stops short.`,
    facts: [
      ['Servos', 'DS3218MG, 20 kg·cm: 2.0 N·m stall at 6 V by its datasheet'],
      ['Shoulder', '0.34 N·m empty, 0.68 with 100 g, arm straight out — calculated'],
      ['Elbow', '0.13 N·m empty, 0.34 with 100 g — calculated'],
      ['Payload', '100 g a hand'],
      ['Reach', '348 mm from the shoulder to the pads'],
      ['Mass', '0.290 kg an arm, shoulder to jaws — estimate'],
    ],
    mount: 'Pitch on the shoulder\'s turntable, elbow at the upper arm\'s end.', doc: DOC,
  },
  {
    id: 'hands', name: 'Hands · grippers', group: 'motion',
    links: [...sides('hand'), ...sides('jaw_a_link'), ...sides('jaw_b_link')], anchor: 'hand_left',
    joints: [...sides('wrist'), ...sides('jaw_a'), ...sides('jaw_b')],
    role: 'A pincer on each wrist: two jaws, one servo, padded tips.',
    detail: `The servo turns one jaw and a pair of equal gear sectors turns the other the
opposite way, so they always close on the middle. The pads are parallel 50 mm apart.
Further from that they meet a surface at an angle: fine for a block, but a can hangs
from an edge and swings, so the jaws are cranked for the can.

In the sandbox friction alone holds an object: nothing is glued to the hand. It is told
to shut, and if it stops short it is holding something. The sandbox reads the jaw's angle
for that. A real MG92B does not report it: that needs a wire from its pot, or a current
sensor.`,
    facts: [
      ['Servos', 'two MG92B, 3.5 kg·cm: 0.34 N·m stall at 6 V by the datasheet'],
      ['Wrist', '0.12 N·m with 100 g, level — calculated'],
      ['Grip', '1.8 N a jaw at 60 % of stall; friction holds 2.9 N, 100 g weighs 1.0 — calculated'],
      ['Opening', '89 mm between the pads'],
      ['Pads', 'silicone, 16 × 32 mm, friction about 1.0 — assumed'],
      ['Mass', '0.056 kg each — estimate'],
    ],
    mount: 'Wrist pitch at the forearm\'s end.', doc: DOC,
  },
];

const elements = V2_ANATOMY.elements.flatMap((e) => (e.id === 'lift' ? arms : [changed[e.id] ? { ...e, ...changed[e.id] } : e]));
const legs = { 'powerbank>thighs': '20 V → its own XL4016 → 12 V for the four leg servos', 'controller>thighs': 'hip and knee angles from the leg IK · a serial bus',
  'shins>wheels': 'wheel_left / wheel_right · continuous, one 8 mm axle in two F688ZZ carries both discs' };
const relations = [
  ...V2_RELATIONS.filter((r) => r.from !== 'lift' && r.to !== 'lift').map((r) => (legs[`${r.from}>${r.to}`] ? { ...r, label: legs[`${r.from}>${r.to}`] } : r)),
  ...['shoulders', 'arms', 'hands'].map((to) => ({ from: 'controller', to, kind: 'command', label: 'joint angles from the arm IK · I²C → PCA9685 → servo pulses' })),
  ...['shoulders', 'arms', 'hands'].map((to) => ({ from: 'powerbank', to, kind: 'power', label: '20 V → the third XL4016 → 6 V for the ten arm servos' })),
  { from: 'chassis', to: 'shoulders', kind: 'mechanical', label: 'shoulder_yaw_left / _right · revolute, on two 6803-2RS each' },
  { from: 'shoulders', to: 'arms', kind: 'mechanical', label: 'shoulder_pitch_left / _right · revolute' },
  { from: 'arms', to: 'hands', kind: 'mechanical', label: 'wrist_left / wrist_right · revolute' },
];

export const V3_ANATOMY = anatomyOf(elements, relations);
