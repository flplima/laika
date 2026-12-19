// The two cubes as a system rather than as a kinematic tree.
//
// The URDF says where every part is and what it weighs; it cannot say what a
// part is FOR, or that the IMU's I²C line is the reason the ESP32 can close a
// 160 ms balance loop at all. That is what this file carries: one entry per
// element, anchored to the real link names so the inspector can highlight and
// frame it, plus the typed edges between them — power, data, command, and the
// mechanical chain.
//
// Facts here are the ones from ../docs; when a number is an estimate or is
// unverified it says so, exactly as the docs do. Link and joint names must
// match the URDF — main.js asserts that at boot, so a rename fails loudly
// instead of quietly dropping a part out of the list.

export const KINDS = {
  power:      { label: 'Power',     color: 0xe0b341, css: '#e0b341' },
  data:       { label: 'Data',      color: 0x4fb6d8, css: '#4fb6d8' },
  command:    { label: 'Command',   color: 0xd2603a, css: '#d2603a' },
  mechanical: { label: 'Mechanical', color: 0x8fa6c4, css: '#8fa6c4' },
};

export const GROUPS = [
  { id: 'body',   label: 'Body' },
  { id: 'brain',  label: 'Brain & senses' },
  { id: 'motion', label: 'Drive' },
  { id: 'power',  label: 'Power' },
];

export const ELEMENTS = [
  // ------------------------------------------------------------------ body
  {
    id: 'chassis', name: 'Wheel module', group: 'body', links: ['base_link', 'ballast_left_link', 'ballast_right_link'],
    role: 'The lower cube: everything heavy, and the frame every other number is measured from.',
    detail: `A 160 × 160 × 175 mm box from 17.5 to 192.5 mm off the ground, of 3 mm smoked grey
acrylic panels, laser-cut with every hole in place and every corner rounded (cut/wheel-module-panels.dxf)
and screwed together through steel L brackets: side walls full size,
front, back and floor between them; the front and back keep the open top square,
so there is no crossbar. Acrylic cannot hold a press-fit bearing, so each axle
runs in two flanged F625ZZ — one through the wall under an acrylic ring, one in
a pillow block of four acrylic layers on the floor — and the arms' tube drops into an open slot at the top of each wall.
Everything inside shows dimly through the grey. The power bank stands at the back against the
rear wall, its round lamp shining forward over the motors and straight out
through the smoked front; its top — torch, display, buttons, ports — is open to the hand. In front of it the two steppers stand on steel L brackets; above
them a shelf carries the controller board — an ESP32-S3 with two TMC2208
stepper drivers on one perfboard — and four 2200 µF capacitors (two on the 20 V bus, two on the servo rail). Under the shelf, on edge against the front wall, the
XL4016 makes the servos' 6 V; the PD trigger's lead runs along the right wall. The PD trigger, the
5 A fuse and the main rocker switch sit by the right wall, the switch through
it. The neck's pan servo hangs under an acrylic plate across the front right
of the open top, belted to the pan hub in the plate's bearing; the two arm servos sit under the
arms' axis, each driving it through a short belt. The bank puts the centre
of mass 3 mm behind the axle, on purpose: switched off from upright it always
falls backward and sits on its rear bottom edge; balancing, it stands 5°
nose-down.`,
    facts: [
      ['Mass', '0.939 kg — structure, buck, boards\' wiring, the neck plate with the pan servo, belt and bearing, the arm servos and drive; estimate'],
      ['Size', '160 × 160 × 175 mm, 17.5 mm off the ground'],
      ['Frame', 'base_link, at the box\'s centre, 0.105 m up; the axle 42.5 mm straight below'],
      ['Ballast', '2 stacks of steel washers, 0.240 kg each (66 mm), in the rear floor corners beside the bank — what lets the wheels sit at the centre'],
      ['Houses', 'power bank (back) · steppers, controller (ESP32-S3 + 2 × TMC2208), buck, capacitors, neck plate with the pan servo, arm servos (front) · PD trigger, fuse, switch (right wall) · IMU (floor)'],
      ['Rests', 'parked on its wheels and the arms\' hooks at ~−2°; without the arms, on its rear bottom edge — the CoM is 3 mm behind the axle'],
      ['Stops', 'its bottom edges: 14° each way (the sandbox touches ~2° sooner)'],
    ],
    doc: '../docs/07-no-legs.md',
  },
  {
    id: 'head', name: 'Head', group: 'body', links: ['head_link'],
    joints: ['neck_tilt'],
    role: 'The upper cube: the eyes, the camera and the brain, on the neck.',
    detail: `An off-the-shelf black ABS IP65 junction box, 110 deep × 160 wide × 90 tall,
lying flat with its flanged lid down: the 20 mm lid skirt sits at the bottom so
its perimeter seam across the lower face reads as a mouth, while the 70 mm
upper body lifts off upward for service. One 160 × 90 mm side is the face: two
windows (34 × 26 mm, 11 mm corners) and the camera's 9 mm hole between them,
centred 32 mm above the mouth seam (52 mm above the floor). Behind each window
a 2 mm piece of smoked acrylic is glued, then the baking-paper diffuser and the
taped bottle cap with its jewel: switched off the windows are two dark glass
eyes, lit they glow through them as soft discs. The eyes are 73 mm apart
(matching adult sunglasses), 12.5 mm clear of the corner posts. The lid stays
on the neck: a U-bracket from the tilt servo's horn bolts through its floor
into an aluminium plate inside that spreads the load. Four screws out and the
upper body lifts off upward. The mini PC (128 × 51 × 13 mm) lies flat inside
the lid tray, under 35 vent holes drilled in the top. Plastic all round, so the
PC's Wi-Fi is not inside metal. One notch in the upper body's rear wall, open
at the lid seam so the lid stays uncut and the box lifts over the cables, takes
the two power leads from the bank through the hollow pan hub: USB-C for the
mini PC, and a 2-wire 5 V lead from a USB-A port for the head board. No data
crosses the neck: the mini PC talks to the wheel module and to the ESP32-CAM
over Wi-Fi. The front is 50 mm ahead of the pivot, the back 60 mm behind it,
the floor 45 mm above the module's top edge: looking up 25° or down 30° its
lowest point stays ~16.5 mm above it, at every pan angle. It can wear adult
sunglasses (the sidebar's Sunglasses switch), their temples flexing slightly to
hug the 160 mm sides.`,
    facts: [
      ['Mass', '0.258 kg — box and lid (~221 g cut), plate, bolts, screws, acrylic, nose rest and C3Tech amp board, an estimate; 0.557 kg with the eyes, the ESP32-CAM, the head board, the ear speakers and the mini PC'],
      ['Size', '110 × 160 × 90 mm (deep × wide × tall), outside, with the flanged lid down (20 mm skirt)'],
      ['Box', 'Generic black ABS IP65 junction box, ~3 mm walls (estimate); flanged lid down so its perimeter seam simulates a mouth'],
      ['Eyes', 'two 34 × 26 mm windows with 11 mm corners, 73 mm apart; 2 mm smoked acrylic, 38 × 32 mm, glued behind each; the camera\'s 9 mm hole between them'],
      ['Openings', 'one notch in the upper body\'s rear wall, 68 × 24 mm above the lid seam; 35 vent holes of 6 mm in the top; two 19-hole circular ear speaker grilles (4 mm holes) in the side walls'],
      ['Sunglasses', 'adult, optional: front ~140 mm, lenses ~55 × 45 mm, centres 73 mm apart, temples ~140 mm flexing slightly round the 160 mm box'],
      ['Joints', 'neck_tilt · revolute · 30° down, 25° up, on neck_pan · ±90° — see Neck'],
      ['Load', '~0.17–0.24 N·m at worst on the tilt (a quarter of the MG996R\'s 1.0 N·m)'],
      ['Crossing the neck', 'power only: USB-C for the mini PC, and 5 V from a bank USB-A port for the ESP32-CAM and the eyes; the data goes over Wi-Fi'],
    ],
    mount: 'Pitches on the pan stage 15 mm over the pan joint — at (42, 0, 104.5) mm from base_link centred, 17 mm above the module\'s top edge; its floor 28 mm above the pivot.',
    doc: '../docs/07-no-legs.md',
  },
  {
    id: 'neck', name: 'Neck · pan and tilt', group: 'body', links: ['neck_link'],
    joints: ['neck_pan', 'neck_tilt'],
    role: 'Two servos, pan below tilt: the head looks left and right as well as up and down.',
    detail: `The pan is below the tilt: the pan stage turns the tilt servo and the head
together about a vertical axis through (42, 0) mm, so a look to the side stays
level at any tilt, gravity only loads the tilt servo, and the pan servo stays
down in the module. It cannot sit under the axis — the shoulder servo is there
— so an MG90S (the crossbar's servo) hangs 30 mm to its right by its ears from
a small acrylic servo plate under the neck plate, a 3 mm acrylic plate flush
with the top edge over the front right of the open top. It turns the axis 1:1
through a 120 mm GT2 belt between two 30T pulleys, like the arms. The hub is
printed: a hollow spool through a 6803 bearing in the plate (which takes the
head's weight and every moment, so the servo only turns it), its 30T teeth
under the plate, and the turntable on top, 2 mm over the top edge. The tilt
MG996R lies on the turntable, shaft along y, its ears screwed to two printed
lugs: lying, its shaft is only 10 mm over its base, so the pivot rose 9 mm and
the head came 6 mm down its U-bracket — 3 mm higher in all. The two power leads
to the head and the tilt servo's lead come up through the hollow hub, so a pan
twists them along the axis instead of dragging them round it, with ~80 mm of
slack below for the twist. ±90° is the MG90S's own travel: the turned head
stays 27 mm or more inside the arms (the sunglasses' tips 8 mm, looking up), the controller keeps the crossbar
off the turned head and centres it while the arms are over it, and its lowest
point stays ~20 mm above the module at every pan and tilt.`,
    facts: [
      ['Pan', 'neck_pan · revolute about z · ±90° · MG90S (0.21 N·m at 6 V) through a 1:1 GT2 belt'],
      ['Tilt', 'neck_tilt · revolute about y · 30° down, 25° up · MG996R (~1.0 N·m at 6 V)'],
      ['Pan load', 'inertia only: ~6.6e-4 kg·m² with the sunglasses — ~0.02 N·m at the controller\'s 30 rad/s², ~0.02 more leaning 14° with the head down'],
      ['Mass', '0.070 kg on the pan stage (the MG996R and the printed hub) · 0.053 kg in the module (MG90S, pulley, belt, bearing, plates)'],
      ['Bearing', '6803-2RS, 17 × 26 × 5 mm, in the neck plate'],
      ['Through the hub', 'the mini PC\'s USB-C, the head\'s 5 V lead and the tilt servo\'s lead'],
    ],
    mount: 'Pan axis vertical at (42, 0) mm, the turntable\'s underside 2 mm over the top edge; the tilt joint 15 mm above it.',
    doc: '../docs/07-no-legs.md',
  },
  {
    id: 'footprint', name: 'Ground frame', group: 'body', links: ['base_footprint'],
    role: 'The reference frame on the floor — where ride height is measured from.',
    detail: `Not a part: the point on the ground under the module's centre. The wheels
touch the floor right under it, and the module's bottom edges are 20 mm above
it — the only other things that ever touch the ground.`,
    facts: [
      ['Kind', 'frame, massless'],
      ['Ride height', '0.105 m to base_link'],
      ['Track', '236 mm, tyre centre to tyre centre'],
    ],
    doc: '../docs/02-kinematics.md',
  },
  // ----------------------------------------------------------------- brain
  {
    id: 'minipc', name: 'Mini PC', group: 'brain', links: ['mini_pc_link'],
    role: 'The brain — the machine Laika itself runs on.',
    detail: `ASAWAKA / Aitek model 8000: Intel Celeron J4105, 8 GB LPDDR4, 128 GB eMMC,
passively cooled, running Linux. It lies flat on the head's floor behind the
eyes, ports to the back: USB-C power from the bank's second port; its USB-A
ports are free. It does not balance the robot — it sends setpoints to the
ESP32-S3 in the wheel module over Wi-Fi (UDP on the robot's own network) and
reads telemetry back; it reads the camera as an MJPEG stream from the
ESP32-CAM 6 cm away, and sends it what the eyes should show, over the same
network. Its heat leaves through the vent holes
in the head's top.`,
    facts: [
      ['CPU', 'Celeron J4105 · 4C/4T · 10 W'],
      ['Memory', '8 GB LPDDR4 · 128 GB eMMC'],
      ['OS', 'Linux (replaced Windows 11)'],
      ['Size', '128 × 51 × 13 mm (Aitek AMP-8000)'],
      ['Mass', '0.200 kg — estimate, weigh it'],
      ['Ports used', 'USB-C in (bank) · P2 + 1 × USB-A → C3Tech ear speakers · Wi-Fi → ESP32-S3 and ESP32-CAM · 1 × USB-A free'],
    ],
    mount: 'Flat on foam on the head\'s floor (the box\'s lid and its plate), its centre 8 mm behind the neck pivot, long side across, under the vents; its ports 9.5 mm from the back wall, at its opening.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'controller', name: 'Controller · ESP32-S3 + TMC2208', group: 'brain', links: ['mcu_link'],
    role: 'The reflexes: the balance loop, the step pulses and the five servos run here.',
    detail: `One 80 × 60 mm perfboard on the shelf above the steppers: an ESP32-S3
DevKitC-1 N16R8 (63 × 28 mm) on headers, two TMC2208 v1.2 stepper drivers
under heatsinks, an MP1584 buck
making its 5 V from the 20 V bus, and screw terminals for the 20 V (past two
2200 µF capacitors) and the servos' 6 V. Everything with a deadline lives here —
the cascaded balance controller, the two step pulse trains, the sit-down before
the steppers are released — so a busy Linux box can never stall the loop that
keeps the robot upright. Both cores run at 240 MHz with a floating-point unit,
so a small trained policy fits beside the PID. The step pulses come from its
RMT/MCPWM hardware and the five servos' pulses from its LEDC hardware — no
timers shared, no interrupts fought over — which is why the PCA9685 is gone.
The TMC2208s run in StealthChop: near-silent and with far less vibration
reaching the IMU than the A4988s they replaced. It talks to the mini PC over
Wi-Fi, and to its IMU over I²C. The eyes are not its: since 2026-12-06 the
ESP32-CAM in the head drives them, and nothing but the head's power crosses
the neck. It replaced an Arduino UNO, a CNC Shield V3 with
two A4988s, and a PCA9685.`,
    facts: [
      ['Mass', '0.040 kg, board and all'],
      ['Runs', 'pitch PD → wheel speed, speed PI → lean around the 5° trim; the sit-down'],
      ['Drives', '2 steppers via TMC2208 (step/dir, UART config); 5 servos by LEDC PWM — neck tilt and pan, shoulder, elbow, crossbar'],
      ['Reads', 'MPU-6050 over I²C — no encoders, the step count is the odometry'],
      ['Logic', '3.3 V — servos accept it; test each before soldering'],
      ['Link', 'Wi-Fi (UDP) to the mini PC · USB-C only for flashing'],
    ],
    mount: 'On the shelf at (40, 0, −29.5) mm from base_link, long side across, the servo headers to the left.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'imu', name: 'IMU · MPU-6050', group: 'brain', links: ['imu_link'],
    role: 'The inner ear. Without it nothing here can balance at all.',
    detail: `A GY-521 (MPU-6050) on standoffs on the module's floor, between the two
steppers, 35 mm below the axle — the closest to the axle anything gets, so body
rotation adds as little tangential acceleration as possible. Six axes are
enough: gravity is an absolute pitch reference. Read at 1 kHz into the ESP32,
which fuses it into pitch itself. An ICM-42688-P was considered — a little over
half the gyro noise and steadier bias — but is only sold imported; the
TMC2208s already keep most of the motor vibration off it. The MPU-6050 is out
of production, so test each board on arrival (many are clones).`,
    facts: [
      ['Part', 'MPU-6050 on GY-521 · I²C'],
      ['Size / mass', '21 × 16 × 3 mm · 0.003 kg'],
      ['Noise', 'gyro ~5 mdps/√Hz'],
      ['Position', '(35, 0, −77.5) mm from base_link'],
      ['Axes', 'aligned with base_link — no firmware rotation'],
    ],
    mount: 'In the wheel module, never the head — the neck would inject head motion into the pitch estimate.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'eyes', name: 'Eyes · two LED jewels', group: 'brain',
    links: ['eye_left_link', 'eye_right_link'], anchor: 'eye_left_link',
    role: 'The face: two soft discs of light glowing through dark glass windows.',
    detail: `Two WS2812B "Jewel" boards (7 5050 LEDs each: one in the centre, six round
it, on a round black PCB 23 mm across), one per eye, each hot-glued inside the
closed top of a standard PET soda-bottle cap (~30 mm outside, ~26 inside,
~13 mm deep), LEDs toward its mouth, the wires out through a small hole in the
top. The cap is wrapped in black electrical tape, and its mouth is stuck to the
back of the eye's acrylic with double-sided foam tape, so the LEDs are ~12 mm behind
it. The cap keeps the light off the camera between the eyes and out of the other eye; a
disc of baking paper in its mouth (or the acrylic's back sanded) blends the
seven dots into one soft 26 mm disc. Nothing proud of the face.
The jewels are chained, so one data line drives all 14 LEDs: GPIO13 of the
ESP32-CAM, between them, lifted to 5 V by a 74AHCT125 on the head board. The
5 V is the head's own, from a USB-A port on the bank through the head board,
shared with the ESP32-CAM; the firmware caps brightness at about 50 % (the
smoked acrylic eats much of the light), ~0.45 A with every LED white, and a
1000 µF sits at the first jewel. Colour, blinks and expressions are the
ESP32-CAM firmware's to draw; the mini PC says which, over Wi-Fi, in the
shape of the sandbox's Eyes panel (__sim.eyes).
Plan B, if baking paper leaves the dots showing: a printed black cup and a
white diffuser (print/eye-cup.stl, eye-diffuser-*.stl) instead of the cap, its
tape, the foam and the paper. The Head tab's Eye holders switch shows it.`,
    facts: [
      ['Part', '2 × WS2812B Jewel (7 LEDs) · round PCB 23 mm · 1.6 mm, each in a taped PET bottle cap'],
      ['Mass', '0.0015 kg jewel + 0.003 kg taped cap and glue, each — estimates, weigh them'],
      ['Centres', '±36.5 mm either side (73 mm apart, matching adult sunglasses), 52 mm above the head\'s floor (32 mm above the mouth seam)'],
      ['Current', '~0.45 A at 5 V for all 14 white at the 50 % cap (0.84 A uncapped)'],
      ['Data', 'one wire, 800 kHz, through both jewels'],
    ],
    mount: 'The jewel hot-glued inside the cap\'s top, the cap\'s mouth stuck to the acrylic\'s back with double-sided foam tape; the sandbox\'s Eyes panel sets each LED.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'camera', name: 'ESP32-CAM · camera and eye driver', group: 'brain',
    links: ['esp32cam_link', 'ov5640_link', 'head_board_link', 'camera_link', 'camera_optical_frame'], anchor: 'esp32cam_link',
    role: 'The vision sensor between the eyes, and the board that drives them.',
    detail: `An ESP32-CAM (AI-Thinker style: an ESP32 with Wi-Fi, 4 MB PSRAM, a PCB
antenna, a micro-SD slot left empty and a white flash LED) with an OV5640 5 MP
camera on a short flex, from a ~R$ 115 kit whose ESP32-CAM-MB programmer base
stays on the bench. The board, 40.5 × 27 × 4.5 mm (an ESTIMATE, measure it),
lies on its side between the two eye caps at their height, its camera side to
the face and its antenna to the left, beside the left eye. The OV5640 is taped
to the inside of the face right in front of it, its lens barrel in the
face's one 9 mm hole, between the eyes and at their height, under the
sunglasses' bridge.
It does two jobs. It streams the camera as MJPEG over Wi-Fi to the mini PC 6 cm
behind it, and it drives the eyes: GPIO13 (free with the SD card unused, and
not a boot-strapping pin) through the 74AHCT125 on the head board to the right
jewel. The mini PC sends it what the eyes show over the same Wi-Fi, in the
shape of the sandbox's Eyes panel. The flash LED on GPIO4 is held off by the
firmware and taped over. The head board, on foam tape on the mini PC's top,
is where the head's 5 V comes in from a USB-A port on the bank: a 470 µF
against brown-outs, the level shifter and the two leads. The webcam it
replaced also gave the robot its microphone: the robot has no ears now, and
still no voice. Its pose is published twice: camera_link at the lens in the
body convention (x forward, z up) and camera_optical_frame in the ROS optical
convention (z forward, y down).`,
    facts: [
      ['Part', 'ESP32-CAM (AI-Thinker style) + OV5640 on a ~21 mm flex · 40.5 × 27 × 4.5 mm, estimate'],
      ['Mass', '0.010 kg board · 0.003 kg camera · 0.007 kg head board — estimates'],
      ['Video', 'MJPEG over Wi-Fi to the mini PC (VGA–SVGA, ~15–20 fps)'],
      ['Eyes', 'GPIO13 → 74AHCT125 → 330 Ω → right jewel; commands over Wi-Fi (UDP)'],
      ['Power', '5 V from a bank USB-A port · ~0.4 A peak with Wi-Fi and the camera, ≤ 0.85 A with the eyes'],
      ['Hearing', 'none: the webcam\'s mic left with it — a follow-up'],
      ['Height', '~0.27 m off the ground, standing'],
      ['Frames', 'camera_link · camera_optical_frame (rpy −90°, 0, −90°)'],
    ],
    mount: 'Board on its side between the eye caps, on foam tape on the face\'s inside, the 5V/GND/IO12/IO13 row on top; the camera taped behind the face\'s 9 mm hole — it turns and tilts with the head.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'speakers', name: 'Ear speakers · C3Tech SP-301BK', group: 'brain',
    links: ['speaker_left_link', 'speaker_right_link'], anchor: 'speaker_left_link',
    role: 'The robot\'s voice: two 50 mm drivers mounted inside the head\'s sides like ears.',
    detail: `Two 50 mm drivers and the tiny 5 V amplifier board stripped out of a C3Tech
SP-301BK 2.0 USB+P2 desktop cube speaker (plastic cubes discarded). Each driver
sits sealed against the inside of a side wall behind a 19-hole circular grille
(4 mm holes, 40 mm rosette, centred at x = −10, z = 84 mm), so the head's sides
read like ears and the closed ABS box acts as the acoustic enclosure. The
stripped amp board sits on foam tape on the mini PC's left top, mirroring the
head board on the right, fed by shortened leads from the mini PC's 3.5 mm P2
audio jack and one of its free USB-A 5 V ports (or the head board's 5 V if a
ground loop hums).`,
    facts: [
      ['Donor', 'C3Tech SP-301BK 2.0 · 3 W RMS total · USB 5 V + 3.5 mm P2 (plastic shells removed)'],
      ['Drivers', '2 × 50 mm × 22 mm round full-range, sealed inside both side walls behind 19-hole grilles'],
      ['Mass', '~0.035 kg per driver + ~0.008 kg amp board — estimate, weigh them'],
      ['Input', 'mini PC 3.5 mm P2 audio out + 5 V from a free USB-A port (or head board 5 V)'],
    ],
    mount: 'Foam-ring sealed inside the left and right walls at (−10, ±65, 84) mm; amp board on foam tape on the mini PC\'s left top.',
    doc: '../docs/03-hardware.md',
  },
  // ---------------------------------------------------------------- motion
  {
    id: 'motors', name: 'Drive motors', group: 'motion',
    links: ['motor_left_link', 'motor_right_link'], anchor: 'motor_left_link',
    role: 'The only actuators that can keep the robot upright.',
    detail: `Two NEMA 17 steppers (17HS4401S: 0.42 N·m at 1.5 A), lying on the module's floor in
front of the bank, each on a steel L bracket (its face bolted to the upright, the foot under it, connector up),
shafts out toward the side walls, cut to 18 mm. Each drives its stub axle through a 3:1 GT2 belt
(20T → 60T, 37.7 mm centres, 160 mm loop) in the 19.5 mm between motor and wall — the bracket,
the pulley's hub, its teeth: no backlash, which is what lets a stepper
balancer stand still. Each takes a 4-wire lead from its TMC2208 on the
controller board, in StealthChop — quiet, and gentle on the IMU. The TMC2208
gives at most 1.2 A RMS, so they hold ~0.34 N·m: 0.77 N·m at each wheel after
the belt, with a margin for the torque lost at speed. Give the drivers a
heatsink each; the open top is their airflow.
De-energised, their detent torque through the belt is a third of what a 5 mm
CoM offset applies — so the robot still sits down backward.`,
    facts: [
      ['Part', 'NEMA 17 17HS4401S, 40 mm, 0.42 N·m, 1.5 A, 5 mm shaft'],
      ['Mass', '0.290 kg each'],
      ['Reduction', 'GT2 20T → 60T, 3:1'],
      ['Driver', 'TMC2208 on the controller board, 20 V, StealthChop'],
      ['Idle draw', '~14 W for the two, held at 1.2 A'],
    ],
    mount: 'At (33.4, ±36.5, −60) mm from base_link, against the bank\'s face, 2.5 mm up on its bracket\'s foot.',
    doc: '../docs/03-hardware.md',
  },
  {
    id: 'wheels', name: 'Wheels', group: 'motion',
    links: ['wheel_left_link', 'wheel_right_link'], anchor: 'wheel_left_link',
    joints: ['wheel_left', 'wheel_right'],
    role: 'Two contact patches, no caster — the reason this thing is a pendulum.',
    detail: `125 × 67 mm 1/10 RC monster-truck wheels (a set of four: two spares), their
12 mm hex hubs driven by an aluminium hex adapter set-screwed to a 5 mm stub
axle, an M5 nylock on its end; the axle turns in two flanged F625ZZ, one in
the side wall, one in a pillow block: 236 mm apart. The axle is
42.5 mm straight below the module's centre; the bank and two washer stacks in the
rear corners keep the centre of mass 5 mm behind it.`,
    facts: [
      ['Diameter', '125 mm, 67 mm wide'],
      ['Mass', '~0.13 kg each — estimate, weigh one'],
      ['Track', '236 mm'],
      ['Friction', 'μ 1.2 / 1.0 in the URDF'],
    ],
    mount: 'Continuous joints on base_link at (0, ±118, −42.5) mm; 60T pulley inside the wall, the hex adapter and nut outside.',
    doc: '../docs/02-kinematics.md',
  },
  {
    id: 'lift', name: 'Arms · shoulder and elbow', group: 'motion',
    links: ['lift_arm_link', 'lift_forearm_link', 'lift_plate_link'], anchor: 'lift_plate_link',
    joints: ['lift', 'lift_elbow', 'lift_plate'],
    role: 'Vector-style arms with an elbow, a slim bar with hooks between them: fold, reach, wave, get up.',
    detail: `Two arms that move as one, each an upper arm and a forearm of 130 mm, outside
the head (±127 mm, on printed hubs off the side walls), joined at their ends by a
slim crossbar with two small hooks at its centre, all cut from 3/4" × 1/8"
aluminium flat bar from a hardware store. Both arm motors are DS3218MG servos (20 kg·cm,
180°, metal gears) in the wheel module:
the shoulder servo turns a 1/2" aluminium tube through both walls (printed
bushings), the arms clamped to its ends by printed hubs; the elbow servo turns
the 8 mm shaft inside the tube. Each servo sits under the axis and drives it
1:1 through a 160 mm GT2 belt between two 30T pulleys (aluminium on the
servo's 25T disc horn and on the shaft, printed on the tube) — the elbow's on
the shaft, in a gap where the tube is split and joined by a printed yoke over
the top; a 20T pulley on each end of the shaft and a GT2 belt
up each upper arm drive the
elbow — 1:1, so it sets the forearm's angle to the ground directly and both
elbows move as one. The crossbar is kept level by its own MG90S micro servo, at
the end of the left forearm, commanded to minus the forearm's angle — it
replaced four levelling belts and six pulleys. Folded, the hooks sit just in front of the module
like Vector's; between, the hooks go anywhere in reach. The shoulder's 180°
runs from 83° behind straight up to 97° forward — no 270° servo of that size
is sold locally — so the arms no longer park behind on the floor: switched
off, they fold in front and the robot sits back onto its rear edge. Balancing, nothing goes further
back than straight up, and the hooks no lower than carrying height until the
robot has settled. After a fall forward the arms reach for the floor ahead to
lever it back up — but that takes ~8 N·m at the shoulder and the elbow, and
the DS3218MGs have 2: with real servo torque it does not get up.`,
    facts: [
      ['Actuators', '2 × DS3218MG 180° in the module · MG90S on the crossbar · ESP32 PWM'],
      ['Segments', '130 mm + 130 mm; a 261 × 6 × 12 mm crossbar, the hooks 28 mm under it at the centre'],
      ['Elbow drive', '8 mm shaft inside the shoulder\'s 1/2" tube, 20T GT2 pulleys and 300 mm belts, 1:1 to each elbow'],
      ['Level by', 'an MG90S micro servo on the left forearm'],
      ['Mass', '0.105 kg upper arms · 0.045 kg forearms · 0.038 kg crossbar + MG90S · 0.10 kg servos and tube'],
      ['Off', 'arms folded in front, sitting back on the rear edge at ~−15°; wakes from there'],
    ],
    mount: 'Shoulder revolute on base_link at (22, 0, 78) mm; elbow 130 mm up the arm; angles from straight up.',
    doc: '../docs/07-no-legs.md',
  },
  // ----------------------------------------------------------------- power
  {
    id: 'powerbank', name: 'Power bank', group: 'power', links: ['powerbank_link'],
    role: 'The whole energy budget — and 36 % of the robot\'s mass.',
    detail: `A 60 000 mAh / 222 Wh station like the Powerkit PD100W, 155 × 80 × 87 mm
and 1.345 kg, standing at the back of the wheel module against the rear wall.
Where it stands decides which way the robot falls: it puts the centre of mass
~7 mm behind the axle. Its round lamp faces forward, out through the smoked
front; its torch, display, buttons and ports are open to the hand — the
module has no lid. Three of its five ports are used: USB-C 1 through a 20 V PD trigger, a
5 A fuse and the main switch to the steppers and the 6 V buck; USB-C 2 up
through the neck to the mini PC; a USB-A up through the neck to the head
board, 5 V for the ESP32-CAM and the eyes (the head is not on the main switch). No converter sits between the motors and the
computer, so a stall cannot brown out the brain.`,
    facts: [
      ['Model', '60 000 mAh station like the Powerkit PD100W'],
      ['Capacity', '222 Wh nominal · 100 W USB-C out'],
      ['Ports', '3 × USB-A, 2 × USB-C on the top; lamp on the face'],
      ['Size', '155 × 80 × 87 mm (tall × wide × deep) — the vendor\'s 98 mm includes the strap and its buttons; estimate, measure it'],
      ['Strap buttons', 'one high on each side face, ~20 mm across; the strap comes off, the buttons stay'],
      ['Mass', '1.345 kg, vendor figure'],
      ['Runtime', '~3 h balancing — the steppers burn ~18 W even standing still'],
    ],
    mount: 'Standing against the rear wall, 33.5 mm behind the module\'s centre, held by printed hooks onto its strap buttons and a bracket at its foot.',
    doc: '../docs/03-hardware.md',
  },
];

// Typed edges between elements: what powers, informs, commands or carries what.
export const RELATIONS = [
  // power ---------------------------------------------------------------
  { from: 'powerbank', to: 'motors',  kind: 'power', label: 'USB-C 1 → PD trigger 20 V → 5 A fuse → switch → controller 20 V → TMC2208s (2 × 2200 µF) · ~20–40 W' },
  { from: 'powerbank', to: 'neck',    kind: 'power', label: '20 V → 6 V buck (2 × 2200 µF) → controller 6 V → the pan MG90S and the tilt MG996R' },
  { from: 'powerbank', to: 'minipc',  kind: 'power', label: 'USB-C 2, up through the neck · ~15 W, nothing shared with the motors' },
  { from: 'powerbank', to: 'controller', kind: 'power', label: '20 V → a mini buck on the board → 5 V for the ESP32' },
  { from: 'powerbank', to: 'camera',  kind: 'power', label: 'a USB-A port, 5 V up through the neck → head board (470 µF) · ≤ 0.85 A with the eyes' },
  { from: 'camera',    to: 'eyes',    kind: 'power', label: '5 V and GND from the head board · ≤ 0.45 A at the 50 % cap' },

  // data ----------------------------------------------------------------
  { from: 'imu',     to: 'controller', kind: 'data', label: 'I²C · gyro and accel at 1 kHz, fused on the ESP32' },
  { from: 'controller', to: 'minipc', kind: 'data', bidir: true, label: 'Wi-Fi (UDP) · setpoints down, telemetry up — nothing through the neck' },
  { from: 'camera',     to: 'minipc', kind: 'data', label: 'Wi-Fi · the OV5640 as an MJPEG stream' },
  { from: 'minipc',     to: 'camera', kind: 'command', label: 'Wi-Fi (UDP) · what the eyes show: LED 0–13, colour, intensity, effect' },
  { from: 'minipc',     to: 'speakers', kind: 'power', label: 'USB-A 5 V (shortened lead) → stripped C3Tech amp board' },
  { from: 'minipc',     to: 'speakers', kind: 'data', label: '3.5 mm P2 analog audio → C3Tech amp → left & right ear speakers' },

  // command -------------------------------------------------------------
  { from: 'controller', to: 'motors', kind: 'command', label: 'step + dir pulses from RMT hardware · wheel speed from the balance loop; the step count is the only odometry' },
  { from: 'controller', to: 'neck', kind: 'command', label: 'pan and tilt angles, LEDC PWM — the tilt\'s lead up through the pan hub' },
  { from: 'controller', to: 'lift', kind: 'command', label: 'shoulder, elbow and crossbar angles, LEDC PWM' },
  { from: 'camera', to: 'eyes', kind: 'command', label: 'one WS2812B data line: GPIO13 → 74AHCT125 → 330 Ω, jewel to jewel' },
  { from: 'powerbank', to: 'lift', kind: 'power', label: '6 V servo rail' },
  { from: 'chassis', to: 'lift',   kind: 'mechanical', label: 'shoulder on a shaft through both side walls, elbow by a concentric tube and belts; a micro servo keeps the crossbar level' },

  // mechanical ----------------------------------------------------------
  { from: 'chassis', to: 'neck',      kind: 'mechanical', label: 'neck_pan · revolute about z, ±90°, on a 6803 in the neck plate, belt-driven 1:1' },
  { from: 'neck',    to: 'head',      kind: 'mechanical', label: 'neck_tilt · revolute, 30° down, 25° up' },
  { from: 'chassis', to: 'wheels',    kind: 'mechanical', label: 'wheel_left / wheel_right · continuous, stub axles through the side walls' },
  { from: 'motors',  to: 'wheels',    kind: 'mechanical', label: 'GT2 belt, 20T → 60T · 3:1, no backlash' },
  { from: 'wheels',  to: 'footprint', kind: 'mechanical', label: 'the two contact patches — the whole support polygon' },
];

// A body's anatomy, as the inspector takes it: the elements, the edges, and
// their lookups (relationsOf: every edge touching an element, from either end,
// with the other end resolved).
export const anatomyOf = (elements, relations) => ({
  elements, relations,
  byId: Object.fromEntries(elements.map((e) => [e.id, e])),
  relationsOf: (id) => relations.flatMap((r) => {
    if (r.from === id) return [{ ...r, other: r.to, out: true }];
    if (r.to === id) return [{ ...r, other: r.from, out: false }];
    return [];
  }),
});
export const ANATOMY = anatomyOf(ELEMENTS, RELATIONS);
