// The anatomy of v3 (two_cube_v3_robot.urdf): v2's entries, with the joined
// arms replaced by two separate ones. Nothing here has been built;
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
      ['Mass', '1.39 kg — estimate: v2\'s 1.25, less 0.17 of arm servos, tube and belts, plus 0.31 of shoulder blocks, turning servos, converter and wiring'],
      ...was.chassis.facts.filter(([k]) => k !== 'Mass' && k !== 'Houses'),
      ['Houses', 'power bank (back) · controller, two hip servos, buck, neck plate, PCA9685 (front) · second buck, PD trigger, fuse, switch (right wall) · third buck (left wall) · IMU (floor)'],
    ],
  },
  controller: {
    role: 'The reflexes: the balance loop, the step pulses, the kinematics of legs and arms. It commands 16 servos.',
    detail: `The same ESP32-S3 on the same board. Sixteen servos are too many for it: it has
eight LEDC channels. A PCA9685 takes the ten of the arms and the two of the neck,
on a second I²C bus, so writing to it never makes the IMU wait. The four leg servos
stay on the chip itself, because the balance depends on them.

The inverse kinematics of an arm is closed form: an angle, then a two-link arm and
the wrist. What costs more is the check that an arm is clear of the robot, the floor
and the other arm, at every step.`,
    facts: [
      ['Mass', '0.040 kg, board and all'],
      ['Runs', 'balance; leg IK; arm IK and keep-out; the axle under the CoM, load included'],
      ['Drives', '2 steppers via TMC2208; 4 leg servos by LEDC; 10 arm and 2 neck servos by the PCA9685'],
      ['Reads', 'MPU-6050 over I²C — no encoders, no servo feedback'],
      ['Link', 'Wi-Fi (UDP) to the mini PC · USB-C only for flashing'],
    ],
  },
  powerbank: {
    role: 'The whole energy budget — and a quarter of the robot\'s mass.',
    detail: `The same 60 000 mAh / 222 Wh station at the back of the module. Its USB-C 1 now
feeds three 6 V converters: one as before, one for the legs, one for the arms. The
port gives 100 W to all of it. One arm's servos stalled together would ask for about
8.5 A at 6 V, 50 W, so the firmware may not let that happen. Not tested.`,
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
const relations = [
  ...V2_RELATIONS.filter((r) => r.from !== 'lift' && r.to !== 'lift'),
  ...['shoulders', 'arms', 'hands'].map((to) => ({ from: 'controller', to, kind: 'command', label: 'joint angles from the arm IK · I²C → PCA9685 → servo pulses' })),
  ...['shoulders', 'arms', 'hands'].map((to) => ({ from: 'powerbank', to, kind: 'power', label: '20 V → the third XL4016 → 6 V for the ten arm servos' })),
  { from: 'chassis', to: 'shoulders', kind: 'mechanical', label: 'shoulder_yaw_left / _right · revolute, on two 6803-2RS each' },
  { from: 'shoulders', to: 'arms', kind: 'mechanical', label: 'shoulder_pitch_left / _right · revolute' },
  { from: 'arms', to: 'hands', kind: 'mechanical', label: 'wrist_left / wrist_right · revolute' },
];

export const V3_ANATOMY = anatomyOf(elements, relations);
