# 07 · What if the knees went? Three variants: no legs, hip only, two cubes

The question came up on 2026-10-22: drop the knees. The answers were drawn
as URDFs, and measured in the sandbox while it could load each of them; since
2026-10-24 it loads only the two cubes:

- [`urdf/two_wheel_robot.urdf`](../urdf/two_wheel_robot.urdf) — **no legs**,
  the wheels bolted straight to the cabin.
- [`urdf/two_wheel_hip_robot.urdf`](../urdf/two_wheel_hip_robot.urdf) —
  **hip only**, a single-segment leg hanging from each hip servo.
- [`urdf/two_cube_robot.urdf`](../urdf/two_cube_robot.urdf) — **two cubes**,
  no body at all: the bank goes down into the wheel module, the mini PC up
  into the head, and the neck is the only joint between them. The sandbox's
  body.
- [`urdf/two_cube_v2_robot.urdf`](../urdf/two_cube_v2_robot.urdf) —
  **v2, the two cubes on legs** (2026-12-17), a future upgrade of the robot being
  built, behind a switch in the sandbox:
  [below](#v2-legs-under-the-two-cubes-2026-12-17).
- [`urdf/two_cube_v3_robot.urdf`](../urdf/two_cube_v3_robot.urdf) —
  **v3, v2 with two separate arms**, a pincer gripper on each, and wheels it can
  stand on one leg with
  (2026-12-17), a design for after v2, behind the same switch:
  [below](#v3-two-separate-arms-2026-12-17).

The first two keep the cabin, the head, the motors and the wheels; the two
cubes drop the cabin. **The two cubes are the direction now** (2026-10-24)
and the body the sandbox opens on; the wheel-legged model stays as ML's
default and the others as the comparison. A fourth variant — a wheel module under the cabin, the body on a
waist servo — was drawn, trained on Modal and dropped for the two cubes; it is
in the git history (`urdf/two_wheel_base_robot.urdf` before 2026-10-24).

## The body

| | wheel-legs (the project) | hip only | wheels on the body | two cubes |
|---|---|---|---|---|
| Cabin | 85 × 96 × 210 mm | same | 85 × 96 × **255** mm — a 45 mm motor bay under the floor | **none** — a 160 × 160 × 175 wheel module, a 85 × 124 × 56 head, an ABS project box |
| Links / joints | 18 / 17, 7 actuated | 16 / 15, 5 actuated | 14 / 13, **3** actuated | 24 / 23, 7 actuated (wheels, neck pan and tilt, shoulder, elbow, crossbar) |
| Servos | 5 (hips, knees, neck) | 3 (hips, neck) | **1** (neck) | 5 (neck pan and tilt, shoulder, elbow, crossbar) |
| Mass | 4.19 kg | 3.91 kg | **3.32 kg** | 4.19 kg (the 1.345 kg bank, the arms, 0.39 kg ballast) |
| Ride height | 0.213 – 0.397 m, 0.30 m stance | **0.332 m, fixed** (see below) | **0.232 m, fixed** | 0.1075 m, fixed (the module's centre) |
| Posture trim (body level) | yes | **yes** — 1° of hip standing | no | no — stands 5° nose-down on purpose (it sits backward); the neck can level the face |
| Track | 306 mm | 306 mm | **206 mm** | 236 mm |
| CoM above the axle (sandbox) | 180 mm | 210 mm | 139 mm | **41 mm** (arms at rest; 48 with them up) |
| Fore-aft shove survived | 2.5 N·s | 2 N·s | **4 N·s** | **4.5 N·s** both ways, 5 marginal (through the module's centre of mass) |
| Top of head | 0.600 m | 0.551 m | 0.450 m | **0.294 m** |
| Belt | 280 mm GT2, 98 mm centres | 280 mm, 98 mm centres | 160 mm GT2, 38 mm centres | 160 mm, 37 mm centres |
| Plates to cut | 14 (5 chassis + 8 leg + top) | 10 (5 chassis + 4 leg + top) | **6** (5 chassis + top) | **3** (floor + 2 side walls) — five acrylic panels now, no lid; the head is a bought box |
| Modules | one | one | one | **two**, two power leads through the neck's hollow hub |

## Hip only: one segment per side

Each leg is one pair of 3 mm plates, 173 mm from the hip pivot straight down
to the axle — the shin, lengthened, hung on the hip servo. The stepper sits
75 mm down the leg (22 mm clear of the hip bracket at any angle) and the
same 280 mm belt runs the 98 mm down to the 60T on the axle. Hip range
±46°; at full swing the wheel's top is still 44 mm under the cabin floor.
Four plates, two servos and two knee springs fewer than the project's leg;
the hip servos, brackets and plates are the ones already on the list.

**What it keeps: the posture trim.** The hip puts the axle under the centre
of mass, so the cabin rides level and the flashlight points forward. In the
sandbox it stands with 1° of hip and 1.6° of pitch, creeping 3 mm/s.

**What it does not keep: any ride height.** A one-segment leg cannot choose
height and fore-aft position separately: swing it back and the axle moves
behind the hip as it rises, and the body must lean forward to keep its mass
over the wheels. Measured: a 40° swing (41 mm of height) demanded 42° of
pitch, the posture loop swung the leg straight back, the steppers stalled and
it fell. Anything smaller the trim simply undoes. So the slider is disabled
for this body: the stance is the leg straight down, 0.332 m, and that is the
only height it has.

**And it is the tallest pendulum of the three.** 210 mm from axle to centre
of mass against 180 for the stance the legged robot actually uses, because the
leg hangs at full length instead of folding. It falls at 3 N·s where the
legged body takes 2.5 and the no-legs body 4.

So the middle option saves two servos and four plates and loses the thing
the legs were for. If the knees go, go all the way; if the ride height
matters, keep both.

Each NEMA 17 stands in the bay with its shaft out through the side plate; a
5 mm dead axle sits in a bracket 17 mm below the plate, 38 mm under the motor
shaft, and the 20T → 60T belt joins them outside the plate. Nothing else
changes: the bank still stands on end on the shelf, the mini PC is still glued
to its face, the controller board is still in the floor compartment above the
bay, the head is the same hood on the same neck.

`base_link` keeps the legged model's frame — every fixed child and every
cable anchor is identical — and the taller cabin box is simply drawn 22.5 mm
below it. That is why the two files can share one chassis builder and one
cable table in the sandbox.

## Two cubes: no body at all

The cabin was mostly a box around the bank. So it goes: the **bank moves down
into the wheel module** and the **mini PC moves up into the head**, which grows
from a 56 mm hood into a box of its own. Two modules, one joint between them —
the neck — and Vector-style arms with elbows across the front (see *The arms*).

The bank here is the one the build will use: a 60 000 mAh / 222 Wh station
like the [Powerkit PD100W](https://outdoortid.dk/products/power-station-60-000-mah-lynladning-indbygget-display),
**155 × 80 × 87 mm and 1.345 kg** — the vendor lists 98 mm wide, but that
includes the leather carry strap and the two round buttons it hangs from,
high on each side face; the strap comes off, the buttons stay, and 80 mm is
the body estimated from the product photos (measure it) — with a round lamp on its
face and a torch, a display with buttons and five ports (3 USB-A, 2 USB-C) on
its top. The other bodies in this file still carry the older 148 × 72 × 48 mm,
1.10 kg estimate.

### The layout

- **The wheel module is 160 × 160 × 175 mm**, 20 to 195 mm off the ground:
  175 is the bank plus the floor and right-angle plugs, 160 deep is the bank
  (87) plus a stepper (42) and walls, 160 wide was the bank with its strap (98) plus a belt
  each side.
  - The bank **stands at the back**, against the rear wall, lamp face
    forward: the lamp shines over the motors and straight out through the
    module's smoked acrylic front (2026-10-25; before, a window in a printed
    wall). Its
    button, display and ports are open to the hand (there is no lid): the lamp
    is switched there, by hand — the sandbox's Lamp switch stands for it. The
    carry strap comes off.
  - In front of it, the two steppers lie on the floor, shafts out toward the
    side walls, each 20T → 60T belt (37 mm centres, a 160 mm GT2 loop) on a
    stub axle through its wall. Above them the controller board on a shelf, low enough
    to stay under the lamp's beam; the converter and PD trigger stand on edge
    against the front wall under the window; the IMU is on the floor between
    the motors; the **neck's pan stage sits at the front right of the open
    top**, on an acrylic plate flush with the top edge, the pan MG90S hanging
    under it and the tilt MG996R lying on its turntable (see *The neck: pan
    and tilt*). There is no crossbar: the front and back walls keep the box
    square, and up there the neck, the arm drive and the tube's bushings turn.
  - The electronics, from `03-hardware.md` with four servos instead of five:
    the PD trigger, a 5 A fuse and a rocker switch through the right wall on
    the 20 V line; the 20 A servo converter shrinks to a 6 V / 10 A buck with
    its own two capacitors. The sandbox draws all of it, wire by wire.
  - **The controller is one perfboard: an ESP32-S3 DevKitC-1, two TMC2208
    stepper drivers, a mini buck for its 5 V, and the MPU-6050 IMU on the
    floor** (2026-10-25). It replaced an Arduino UNO, a CNC Shield V3 with two
    A4988s and a PCA9685. Why:
    - The UNO (16 MHz, 8-bit, no FPU, three timers) balanced, with little
      margin; its timers were the reason for the PCA9685 — a servo library
      sharing them with the step pulses jitters one or the other. The S3 makes
      the step pulses in its RMT/MCPWM hardware (FastAccelStepper) and the
      servo pulses in its LEDC hardware, so nothing is shared and the PCA9685
      goes. Two 240 MHz cores with an FPU leave room for a trained policy.
    - TMC2208s in StealthChop are near-silent and shake the module far less
      than A4988s, so the IMU reads the body, not the motors; UART lets the
      firmware set current and microstepping.
    - The IMU stays an MPU-6050 (GY-521, sold locally). An
      ICM-42688-P was weighed: a little over half the gyro noise (2.8 against
      5 mdps/√Hz) and steadier bias, but only sold imported, at four times the
      price with import tax. The MPU-6050 is out of production, so test each
      board on arrival. The TMC2208s were chosen over TMC2209s for price —
      the same StealthChop, without the stall detection the robot does not
      use.
    - Wi-Fi to the mini PC removes the USB data cable from the neck.
    Costs: 3.3 V logic (servos and TMC2208s accept it — test each before
    soldering), hand wiring on perfboard instead of a plug-in shield, and new
    firmware.
  - **The cart** (2026-10-25): a first pass cost about 40% more than the
    final one, part of it import tax — imported servos and rims, oversized kits, and
    small hardware at several times its hardware-store price. The final one
    is 26 items, all sold locally, plus
    screws, washers, perfboard and terminals from local shops. The model
    follows it part for part: 125 × 67 mm monster-truck wheels with a 5 mm
    bore (on 12 mm hex adapters since 26/10 — see below; the module 17.5 mm off the floor, its edges at
    12°), 17HS4401S steppers on TMC2208s (1.2 A RMS: 0.77 N·m at each wheel),
    180° DS3218MG arm servos, an MG996R neck, the XL4016 (66 × 47 ×
    25 mm) on edge under the shelf against the front wall, an 80 × 60 mm
    controller perfboard for the 63 × 28 mm ESP32-S3, and black PETG. 4.54 kg.
  - **The module in smoked grey acrylic** (2026-10-25), not printed: five
    panels of 4 mm grey semi-transparent ("fumê") acrylic — the inside shows
    through, dimmed — laser-cut to order with every hole in place, from
    `cut/wheel-module-panels.dxf` / `.svg` (`node tools/acrylic-panels.mjs`
    writes them from `sim/js/acrylic.js`, the same layout the sandbox draws;
    `npm test` fails if they fall behind). The side walls are full size,
    the front, back and floor fit between them, joined by printed L brackets
    with M3 screws wherever the inside leaves room. Acrylic cannot hold a
    press-fit bearing, so each stub axle runs in a printed flanged sleeve
    through the wall and a printed pillow block on the floor beside the bank;
    the arms' tube drops into an open slot at the top of each wall — its axis
    is only 9.5 mm under the edge, too close for a hole. No lamp window: the
    lamp shines through the front. The walls weigh 0.63 kg, ~0.14 kg more
    than printed; they raise the centre of mass, and the trim went from ~5°
    to 6.9° (the CoM ~7 mm behind the axle) — it still sits down backward,
    balances, takes 4 N·s both ways, and now stays up after a 7 N·s knock.
    Every part was re-checked for overlaps (none but the deliberate ones),
    and the thinnest acrylic left between two openings is 2.3 mm.
- **The head is a bought ABS project box, 85 × 124 × 56 mm** (deep × wide ×
  tall; a Patola PB-112TE, [2026-12-17](#the-project-box-head-2026-12-17)),
  lying flat with its lid down. Before: 120 × 176 × 120 while a phone lay
  across its face, then 88 × 118 × 76
  ([the smaller head](#the-smaller-head-and-its-sunglasses-2026-12-06)), an
  88 × 138 × 54 acrylic box
  ([the wider, shorter head](#the-wider-shorter-head-and-adult-sunglasses-2026-12-06))
  and a 110 × 168 × 82 print
  ([the Pebble](#the-pebble-a-printed-head-2026-12-06)). The eyes and the
  ESP32-CAM's camera are its front, the mini PC lies on its floor behind them
  under vents drilled in the top. Two cables cross the neck and enter through
  one opening in the back, both power from the bank: USB-C up to the PC, and
  5 V from a USB-A port for the ESP32-CAM and the eyes. The PC talks to the
  ESP32-S3 and to the ESP32-CAM over Wi-Fi. Its front is 40 mm ahead of the
  pivot, its back 44.5 mm behind, its floor 45 mm above the module's top edge:
  looking up 25° its lowest point stays 23 mm above it, looking down 30° 21 mm.

**Solid, and kept out of itself.** In the sandbox every part of the robot
collides with every other — the arm bars with the wheels, the crossbar with
the head, the module and the floor — except two parts joined by a joint (the
URDF convention; the arm's shaft runs through the module's walls). And the
controller never asks for a collision: every step of the arms is checked
first against the head (at the neck's current angle), the module, the
wheels and, while balancing, the floor at the body's real pitch, with a 6 mm
margin. If the straight step would hit, it tries straightening the elbow (a
straight arm clears the head), then each joint alone, and otherwise holds.
Asked to drive the crossbar into the module, it stopped short — before the
floor check, the hooks went into the floor and threw the robot over
backward. Every named pose reaches every other with the head level, tilted
down or up.

**No lid on the wheel module.** It is open above its walls (2026-10-24), and its back wall is plain — the heat rises
out of the open top, and the bank stands against that wall anyway; the head is a closed box with vent
holes in its top, and its two cables leave through the opening in its back wall,
with a service loop for the neck's travel. For the open module: Everything is reachable — the bank's buttons and
ports, the boards, the plugs, the belts — and cools freely; in exchange, dust,
crumbs and a dropped screw fall straight onto the 20 V terminals and into the
belts, fingers reach the pulleys, the boxes are less stiff without the lids
tying their walls, and a sideways fall lands the open top on the floor. A
mesh, a clear lid or a magnetic lid keeps most of the access and closes most
of that.

### The simplified build (2026-10-25)

Seven changes cut the bill by about a fifth (an eighth, dropping the PCA9685, was undone) without losing
anything the sandbox tests: the module **printed in PETG panels** (no laser
cutting); the **arms from hardware-store flat bar**; **steel washers** for the
ballast; **loose GT2 pulleys and belts** instead of the 3:1 kits (whose
200 mm belt did not fit); an **MG996R** at the neck (~1 N·m for a head that
needs 0.5; the shoulder and elbow get 20 kg·cm servos, ~2 N·m); an
**MG90S levelling the crossbar** instead of four belts and six pulleys; and the lamp window **printed** and the face's mask in **vinyl**.
Measured after it: 4.64 kg, the CoM 4–8 mm behind the axle across the arm
poses, 4 N·s both ways, parks at −2°, gets up from falls forward (that last
with unlimited servo torque — see below).

### Without a 3D printer (2026-10-26)

There is no printer, so the printed parts were redistributed and the model
follows: steel L brackets from a furniture kit (20 × 20 mm, M4 — the holes
in the cut files are a guess until the kit is measured) join the panels; the
axles run in flanged **F625ZZ**, the outer one through a 16 mm hole in the
wall under an acrylic ring, the inner one in a pillow block of glued
acrylic layers — rings and layers come off the same sheet as the panels;
the head, the shelf and the neck servo's bracket are 3 mm smoked acrylic,
laser-cut; the arm servos' 30T pulleys are aluminium (6.35 mm bore, so the
horn's screw passes) on 25T disc horns, the elbow's aluminium on the 8 mm
shaft. Only the tube's sleeves and pulley, the arm hubs, the yoke, the
crossbar and the bank's hooks and foot go to a print service.

Two things the old drawing hid. **The motors moved 7.5 mm inward:** a real
20T pulley is 16 mm long with its hub, and each motor's face now bolts to a
2.5 mm steel L bracket, so bracket, hub and teeth need 19.5 mm between motor
and wall, not 12; the bracket's foot lifts the motor 2.5 mm and it sits 1.4 mm
further forward to keep the belt's 37.7 mm centres. Its **shaft is cut from
24 to 18 mm**, or it would touch the wall, and the motor is turned connector
up, clear of the IMU. **The wheels need a hex adapter:** the axle turns with
its 60T pulley, so each wheel is driven through an aluminium 12 mm hex
adapter set-screwed to the axle's flat and held by an M5 nylock on a
die-cut thread. Measured after it: 4.67 kg, the trim 6.7°.

**The module in 3 mm, not 4** (2026-10-26). One sheet thickness for
everything the laser cuts, the head and shelf already being 3 mm. The outside
stays 160 × 160 × 175, so nothing outside the box moves (the arms, the 8 mm
shaft, the wheels); the inside gains 1 mm a side. The floor, held only by its
brackets, sits 1 mm up between the walls, so its top — and everything standing
on it — is where it was; the 60T pulleys stay on their belt plane, 1 mm off the
wall bearings, which now stand 1 mm proud of the 3 mm wall. Each pillow block is
four layers (still 12 mm), its two M3 tapped into the glued joint between the
middle two. Every corner of every cut piece is rounded 1 mm, the tube slot's
mouth 1.5 mm: acrylic cracks from a sharp corner. The panels drop from 0.63 to
0.48 kg: the robot weighs 4.52 kg, the CoM rises 0.4 mm and the sandbox's trim
moves by 0.05°. Statically the wall is far from its limit (~1 MPa where a wheel's
bearing presses it, against ~70 MPa); the cost is stiffness (~42 % of 4 mm) and
toughness, so the module's bottom edges get a rubber U-channel against knocks.

### The face

The head's front is **one piece of 2 mm smoked acrylic**, flat where the eyes
are, bent through a 10 mm radius into the top of the head, corners rounded,
black-masked on the inside. It is whole over the eyes (the mask is open over a
26 mm circle, centred 36.5 mm either side, where each eye's bottle cap meets it) and open in one place only: centred between them, at their
height, an 8 mm hole for the camera's lens (28 mm below them until the head
got wider; until 2026-12-06 also a 2 mm one for the webcam's mic).

**The eyes** (2026-12-05; before, a phone behind a window in the mask) are two
WS2812B "Jewel" boards, each of 7 LEDs (one in the centre, six round it, a
round PCB 23 mm across; first drawn as 16-LED rings, 68 mm). Each sits ~12 mm
*behind* the acrylic, hot-glued to the inside of the closed top of a standard
PET soda-bottle cap (~30 mm outside, ~26 mm inside, ~13 mm deep, ~2 g), LEDs
toward its mouth, its 3 wires out through a small hole in the top. The cap is
wrapped in black electrical tape, its mouth stuck to the back of the acrylic
with double-sided foam tape (the gasket), and a disc of baking paper in the
mouth (or the acrylic's back sanded) is the diffuser: no light leaks sideways
to the camera or between the eyes, and each eye is one soft 26 mm disc.
(2026-12-06: the cap replaced a 3D-printed PETG shroud, 36 mm across: a
bottle cap needs no printer.)
The smoked acrylic eats about half the light, so the firmware cap is 50 %
(2026-12-06; first domes proud of the face in 42 mm holes). Between them,
behind the face, stands an **ESP32-CAM** (2026-12-06; before, the bare board
of a cheap UVC webcam below the eyes): its OV5640 camera, taped behind the
face's one hole, is the robot's eye, and its GPIO13 drives the jewels. Parts,
wiring, the pin, the head's own 5 V and its budget (~0.85 A at worst, the
eyes' 0.45 A capped included) are in
[`03-hardware.md`](03-hardware.md#the-two-cubes-face-two-led-eyes-and-an-esp32-cam).
Moving the eyes behind the face (domes out, printed shrouds in) took 2 g off
the head, and the bottle caps (~3 g each taped and glued, plus the jewel's
1.5 g, against the shroud's 4 g) another 2 g: 0.446 kg, its centre of mass
~0.5 mm further back, the robot 4.07 kg, so the neck load, the trim and the
ballast stand as below.

The phone also gave the robot its microphones and its speaker. The webcam's
mic was the microphone after it; with the ESP32-CAM the robot has **no
microphone and no speaker**, both follow-ups.

What the change moved, against the phone:

- The head went from 0.62 to **0.45 kg**, its centre of mass 77 mm from the
  neck pivot (79 before) and 24 mm behind it (8 before): ~**0.34 N·m** at
  worst on the neck, from 0.49.
- The phone's weight sat well forward, so without it, and with the old
  ballast, the standing trim went to 10.7° nose-down — 1.6° short of the
  front edge. The ballast went from 0.265 to **0.125 kg** a side (35 mm
  stacks), which puts the trim at 6.8°, the CoM ~6 mm behind the axle.
- The robot went from 4.53 to **4.07 kg**.
- In the sandbox it takes 4.5 N·s shoves both ways (5 N·s is now marginal:
  it held in the 4.53 kg robot) and sits down backward, every arm pose
  still clears the head (nothing sticks out of the face now, so the arms keep out of the head's box only), and the neck
  can look up ~20° while balancing, from ~14°.

What is easy to buy (an online store, searched 2026-10-24; only two
searches got through, so the others were not checked):

| Material | Found |
|---|---|
| **Smoked acrylic, 2 mm** | plenty: 50 × 30 cm, 50 × 40 cm and 2 × 1 m plates, also "Night & Day" (the dead-front grade) |
| Smoked PETG, 1 mm | **not found**: only clear PETG in large sheets (1 × 0.5 m to 2 × 1 m), and filament |

So the face is smoked acrylic, which is also why its curve is a single bend
along one line: acrylic bends cleanly at ~160 °C with a heat gun over a
20 mm pipe or rod (the 10 mm radius, five times the sheet: heat a narrow
band well and bend slowly; R16 over a 32 mm PVC pipe and R20 over a 40 mm
one while the head was taller) but does not form in two directions. It
cracks rather than dents; the robot sits down backward, which keeps the face
off the floor. The mask is black vinyl (or black electrical tape) on the
inside with the holes cut out — cheaper and neater than spray; one
50 × 30 cm plate makes three faces.

### The smaller head, and its sunglasses (2026-12-06)

(Since grown wider and shorter, for adult sunglasses: see
[the wider, shorter head](#the-wider-shorter-head-and-adult-sunglasses-2026-12-06).)

The head was 120 × 176 × 120 mm only because a phone lay across its face.
With the phone gone it shrank to **88 × 118 × 76 mm**, as small as what is
inside allows, and it is shaped to wear a pair of real **children's
sunglasses**:

- **Depth, 88 mm:** the face (2), the camera and the ESP32-CAM with its
  pins (20; the webcam board and its USB lead before), the mini PC (50) lying
  flat with its long side across, 13 mm behind it for the plugs, the back
  wall (3).
- **Width, 118 mm:** the sunglasses' hinge span, so the temples grip the side
  walls; it also holds the mini PC's 100 mm with 6 mm a side.
- **Height, 76 mm** (88 at first): a stack, bottom to top — the floor (3),
  1 mm of air, the webcam board (25, an estimate), the eye caps (30) right
  above it, then the face's bend, which may only start above the caps' top
  edges (the caps stand flat against the face). With the first R20 bend that
  came to 80 mm, so the bend is R16 (a 32 mm PVC pipe): 76 mm. The board and
  the caps cannot overlap (both stand against the face), so what is left to
  win is the bend: R10 would give 70 mm, a square top edge ~66, at the cost
  of a tighter bend in 2 mm acrylic and the glasses' top rim (22.5 mm above
  the eyes) almost at the head's top. (The ESP32-CAM that replaced the webcam
  stands between the caps, but the housing on its pins must pass over the
  mini PC, which keeps everything where it was: still 76.)
- **The sunglasses**, an ESTIMATE of a typical kids' frame, to check against
  a real pair: front ~120 mm, lenses ~46 × 38 mm, a ~15 mm bridge (lens
  centres ~61 mm apart), temples ~120 mm, hinge span ~115–120 mm. Kids' size
  because it fits: an adult pair (~140 mm, lens centres ~70 mm) would make
  the head ~20 mm wider for nothing inside.
- **The eyes** moved to the lens centres: ±30 mm (from ±45), 78.5 mm above the
  neck pivot (44.5 mm above the head's bottom); the caps (30 mm) leave 30 mm
  between them.
- **The nose rest**, a 10 mm rubber bumper glued between the eyes with its top
  5 mm above their centres, carries the bridge: the frame sits level, ~4 mm
  off the face, and cannot slide down.
- **The temples** lie in a groove on each side wall (two 3 × 3 mm acrylic
  strips, 6 mm apart, 12 mm above the eyes), and their tips hook down behind
  the back wall.
- **The camera's lens** is 28 mm below the eyes (16.5 mm above the head's
  bottom), in the open gap under the bridge: the frame's lower rims come
  ~5 mm above it, 12 mm or more to the side, ~4 mm ahead, outside its view.

What it moved:

- The head went from 0.45 to **0.33 kg** (shell 0.107 kg, an estimate scaled
  from the old one by panel area), its centre of mass 56 mm from the pivot
  and 3.5 mm behind it (76 and 25): ~**0.18 N·m** at worst on the neck, from
  0.34; the glasses (~20 g, ~0.1 m out) add ~0.02. The sandbox leaves them
  out of the physics.
- Its mass now sits over the pivot instead of behind it, which brought the
  robot's centre of mass ~1.2 mm forward: 0.4 mm behind the axle with the
  arms reaching, too close to falling forward. The ballast went from 0.125 to
  **0.165 kg** a side (46 mm stacks), which puts it back where it was
  (3.4 mm behind at rest, 1.8–8.5 across the arm poses; shortening the
  head from 88 to 76 mm moved it 0.1 mm and needed no change).
- The robot went from 4.07 to **4.03 kg**; the top of the head from 0.349 to
  0.311 m, the camera from 0.26 to 0.25 m.
- Looking up 25° the head's back corner stays 18 mm above the module (4 mm
  before); the neck's limit while balancing stays ~20° up.
- The arms run outside at ±127 mm, 68 mm clear of the side walls now, and
  over a head 46 mm lower: every arm pose still clears it, with the
  sunglasses on too.
- The cost is shoves: lighter and lower on top, it takes 4.5 N·s forward no
  longer (see below).


### The ESP32-CAM in the head (2026-12-06)

An ESP32-CAM kit (an AI-Thinker-style board, an OV5640 on a short flex, the
ESP32-CAM-MB programmer; ~R$ 115) replaced the bare webcam and took over the
eyes from the ESP32-S3. The details are in
[`03-hardware.md`](03-hardware.md#the-two-cubes-face-two-led-eyes-and-an-esp32-cam);
the plan in [`06-roadmap.md`](06-roadmap.md#the-heads-esp32-cam-firmware-and-build-order).

- **Where:** the board stood upright between the eye caps (27 mm in their
  29.6 mm gap), camera side forward, antenna up between the eyes, the OV5640
  taped behind the face's hole where the webcam's lens was (it lies on its
  side now, see [the wider, shorter head](#the-wider-shorter-head-and-adult-sunglasses-2026-12-06)); the MB stays
  on the bench (on it the stack is ~14 mm thicker than the 20 mm there is).
  A small head board on the mini PC's top takes the 5 V in and carries the
  470 µF and the 74AHCT125. The head stayed **88 × 118 × 76 mm**.
- **What crosses the neck:** power only. The eye data wire from the
  ESP32-S3 is gone; the head's 5 V comes from a spare USB-A port on the bank
  (≤ 0.85 A against the port's ~2.4 A), the mini PC's USB-C as before. Video
  (MJPEG) and the eyes' commands (UDP) go over Wi-Fi.
- **What it moved:** the head went from 0.328 to **0.336 kg** (the webcam's
  12 g out; the board 10, the camera 3 and the head board 7 in, all
  estimates), its centre of mass 3.4 mm behind the pivot and 56.8 mm above it
  (3.6 and 56.2); the robot 4.032 → **4.040 kg**, its CoM 3.3 mm behind the
  axle at rest (3.4), trim 4.8° (5.0°): measured in the sandbox, inside the
  band, so the ballast stays at 0.165 kg a side.
- **What it lost:** the webcam's microphone. The robot has no ears now.

### The wider, shorter head, and adult sunglasses (2026-12-06)

The head now wears a pair of **adult** sunglasses instead of kids', and it is
shorter: **88 × 138 × 54 mm** (from 88 × 118 × 76).

- **The sunglasses**, an ESTIMATE of a typical adult frame, to check against
  a real pair: front ~140 mm, lenses ~55 × 45 mm, an ~18 mm bridge (lens
  centres ~73 mm apart), temples ~140 mm, hinge span ~135–140 mm, ~25 g.
- **Width, 138 mm:** the hinge span, so the temples lie in the side grooves;
  the mini PC's 100 mm now has 16 mm a side.
- **The eyes** moved to the lens centres: ±36.5 mm (from ±30), 27 mm above
  the head's bottom (61 above the neck pivot); the caps leave 43 mm between
  them.
- **The camera moved between the eyes.** With the eyes 73 mm apart, the
  OV5640 looks out between the lenses, under the bridge, at the eyes' height:
  the bridge's bottom is ~13 mm above it, and the rims' inner edges (2.5 mm
  rims, 6.5 mm to each side, 4–8 mm ahead) ~37° off its axis, just outside a
  ~±35° horizontal view. Below it is the open gap a nose would fill.
- **The nose rest** moved up: the 10 mm bumper's centre is 10 mm above the
  eyes, just above the lens hole and clear of the camera's view (~±21°
  vertical); the bridge rests on it, the frame ~4 mm off the face.
- **The ESP32-CAM lies on its side** between the eye caps, at their height
  (40.5 mm in their 43 mm gap, 27 tall), antenna to the left, the row with
  5V, GND, IO12 and IO13 on top so its Dupont housing passes 14 mm over the
  mini PC. Its OV5640 is right in front of its centre. The antenna is ~10 mm
  ahead of the PC and level with its top now (24 mm above it before): if the
  stream drops frames, an external antenna on the board's IPEX connector.
- **The temples' grooves** are 14 mm above the eyes (from 12); the temples'
  tips hook down behind the back wall and hang ~1 mm below the head's floor.
- **Height, 54 mm: the lenses.** A 45 mm lens in a ~51 mm frame, centred on
  the eyes, with ~1.5 mm of face above and below it. What is inside needs
  less: the floor, the mini PC, the head board on it and the lid come to
  38 mm; the eye caps (30) and the ESP32-CAM (27) sit side by side at the
  eyes' height, the caps' top 2 mm under the face's bend, now R10 (a 20 mm
  pipe; R16 before). The 76 mm head was tall for the camera under the eyes;
  with it between them, the lenses are the limit. Shorter would need shorter
  lenses (a pair with ~40 mm lenses would allow ~49 mm, where the caps' top
  starts to meet the bend).
- **The head board** stays on the mini PC's top: at 12 mm it has 14 mm under
  the lid, and the wider head did not need it moved.

What it moved:

- The head went from 0.336 to **0.329 kg** (shell 0.100 kg from 0.107, scaled
  by panel area), its centre of mass 3.4 mm behind the pivot and 52.6 mm
  above it (56.8): ~**0.17 N·m** at worst on the neck (0.18), ~0.19 with the
  glasses.
- The robot is **4.033 kg** (4.040), its CoM 3.3 mm behind the axle at rest
  (1.8 reaching, 8.5 with the arms back), 38.6 mm above it (39.2), trim
  4.9°; switched off it sits down backward (−13.5°). Inside the band: the
  ballast stays at 0.165 kg a side.
- The top of the head went from 0.311 to **0.289 m**; the camera from 0.25
  to 0.26 m (it is 10.5 mm higher in the head).
- Looking up 25° the head's back corner stays 18 mm above the module (its
  floor did not move) and the sunglasses' temple tips 13 mm; looking down
  30° is free, the glasses' lower rim 15 mm above the module's top edge and
  ahead of its front.
- The arms run outside at ±127 mm, ~55 mm clear of the side walls and the
  temples (68 before); every arm pose, the wave and the reach over the head
  clear the head and the glasses by ≥ ~40 mm. Every part and cable was
  re-checked in all the audit's poses, sunglasses on and off: nothing new.
- Shoves not re-run for the 7 g and the lower head.
### The neck: pan and tilt

**2026-12-06.** The head turns left and right on a second servo, under the
tilt. Before, it only tilted, and looking to the side meant turning the
whole robot on its wheels: slow, a scrub of both tyres, a heading the
open-loop yaw does not hold, and the camera's base moving under it. A pan
looks in a fraction of a second with the body still.

- **Pan below tilt**, the usual order. The pan stage turns the tilt servo
  and the head together about a vertical axis through (42, 0) mm, so a
  look to the side stays level at any tilt, gravity only loads the tilt
  servo, and the pan servo stays down in the module, its 13 g low. Tilt
  over pan would have put a servo and its bracket 50 mm higher and tilted
  the pan axis with the head.
- **The servo: an MG90S**, the crossbar's part number. The pan needs
  inertia and friction, not gravity: the head, the tilt servo and the
  sunglasses are ~8.6e-4 kg·m² about the axis, so the controller's 30 rad/s²
  asks 0.026 N·m, and the robot leaning 14° with the head down adds ~0.02.
  The MG90S gives ~0.21 N·m at 6 V, about five times that, and weighs 13 g
  against a second MG996R's 55 g.
- **The mount.** The shoulder servo is under the pan axis, so the MG90S
  hangs 30 mm to its right by its ears, through a small acrylic plate held
  on three standoffs under the **neck plate**: 3 mm acrylic flush with the
  top edge over the front right of the open top, on flanges screwed to the
  front and right walls (the cut files have their holes). It turns the axis
  1:1 through a 120 mm GT2 belt between two 30T pulleys, aluminium on its
  horn and printed on the hub, like the arms. The hub turns in a 6803-2RS
  (17 × 26 × 5 mm) in the plate, which takes the head's weight and every
  moment; the servo only turns it.
- **Height.** The hub's top is a printed turntable 2 mm over the top edge,
  and the tilt MG996R lies on it, shaft along y, horn to the left, its ears
  screwed to two printed lugs. Lying, its shaft is 10 mm over its base
  instead of 30, so the tilt pivot rose only 9 mm (95.5 → 104.5 mm above
  the module's centre; 1 mm of that leaves the leads a 5 mm channel under
  the servo), and the head came 6 mm down its U-bracket (its floor 28 mm
  over the pivot, from 34): **the head is 3 mm higher**, the visible gap
  under it 45 mm (42), the top of the head 0.290 m (0.289; the trim is
  lower).
- **Range: ±90°**, the MG90S's own travel at 1:1, and nothing on the robot
  cuts it shorter. The turned head and the sunglasses stay inside an 86 mm
  radius of the axis, 39 mm inside the arms (±125 mm inner face) in every
  arm pose; the crossbar, which spans the width, is kept off the turned
  head by the controller's keep-out, and the pan centres while an arm is
  over the head. Looking up 25° or down 30°, the head's lowest corner stays
  ~21 mm over the module's top edge at every pan, the sunglasses' temples
  with it, and the tilt servo's ears 3.5 mm under the head's floor.
- **Cables.** The tilt servo's lead, the mini PC's USB-C and the head's 5 V
  lead come up through the hub's hollow spool (a 13 mm bore), along a slot
  in the turntable under the MG996R and up beside its top face, cable-tied
  there, so a pan twists them along the axis instead of dragging them round
  it. Below the hub ~80 mm of slack takes the twist. The two power leads
  cross the arms' tube low, under the plane the turntable sweeps. The pan
  servo's lead runs up the front right from the controller's fifth header;
  both neck servos take the 6 V rail (its budget is in
  [`03-hardware.md`](03-hardware.md#the-two-cubes-servo-rail-6-v-from-the-xl4016)).

What it moved:

- The robot is **4.125 kg** (4.033): 53 g in the module (the MG90S, its
  pulley and belt, the bearing, the plates), the 70 g pan stage (the MG996R
  and the hub; the front-wall bracket it stood on is gone), and the ballast.
- **The ballast went from 0.165 to 0.180 kg a side** (46 → 50 mm of
  washers). The tilt servo now rides ~32 mm ahead of the module's centre,
  and the centre of mass came 0.5 mm forward, to 2.9 mm behind the axle at
  rest and 1.0 reaching: too close to the edge of the band. 15 g a side
  put it back: **3.3 mm behind at rest** (3.3 before), 1.45 reaching (1.44),
  6.5 with the arms up (6.6), 40.4 mm above the axle (38.6), trim 4.7°
  (4.9°).
- **At full pan** the head's centre of mass swings 0.6 mm sideways and up
  to 0.8 mm forward: 2.5 mm behind the axle panned left, 3.0 panned right,
  trim 3.5–4.3°; panned left and looking down, 2.5 mm behind and 1.4 mm to
  the side. The robot holds still there: over 20 s at ±90° it keeps its
  heading exactly as it does centred (the sandbox's slow yaw creep, ~4.6°
  in 20 s, is the same at 0 and ±90°, and was there before the pan).
- **Gestures use the pan now.** *Shake* wiggles it ±20°, *Look around*
  sweeps it to ±63° (with a tilt up), *Curious* turns it 14°. None turns
  the wheels; they only do for what is past ±90° (a shake started at full
  pan). Measured while balancing, at normal and quick speed, no gesture
  took the pitch past **8.3°** (9.2 before, when the shake and the look
  around yawed the robot).
- Every part and cable was re-checked across 9 arm poses × pan −90°, 0,
  +90° × the tilt's two ends, sunglasses on and off
  (`__sim.audit.NECK_POSES`): nothing new; the two known findings (the
  axles through the motor mounts, the lift plate in the fold pose) are
  from before.
- Shoves not re-run for the 92 g.

### The Pebble: a printed head (2026-12-06)

*Replaced on 2026-12-17 by [the project-box head](#the-project-box-head-2026-12-17),
the phone slot with it. What follows is the record of that version.*

The head is no longer a box. It is a **3D-printed PETG shell**, 1.6 mm walls,
shaped like a river stone: **110 deep × 168 wide × 82 tall** (from
88 × 138 × 54). From the front it is a rounded rectangle with ~36 mm
corners; from the side the front bulges forward, 12 mm past the old acrylic
face, and the top and back are one dome over a flat floor. The shape is one
formula (a superellipsoid, `sim/js/pebble.js`, now in the git history), which the drawing, the arms'
keep-out and the checks all read.

Why: the acrylic box could only be bent along one line (acrylic does not form
in two directions), so it read as a box wearing glasses. A print can be any
shape, and it puts acrylic only where it is needed:

- **Dark glass eyes.** Between the eyes the front is pressed 5 mm in to a
  flat, and two windows are cut in it, 34 × 26 mm with 11 mm corners. Behind
  each, flat 2 mm smoked acrylic, **38 × 32 mm** (the brief said 38 × 30: the
  bottle cap's 30 mm mouth needs 1 mm of acrylic round it), sits in a 1 mm
  printed seat; then the baking-paper diffuser and the taped cap with its
  jewel, as before. Off, two dark windows; lit, the eyes glow through them.
  The camera looks out through a 9 mm hole between them, at their height.
- **The eyes rose 10 mm**, to 37 mm above the floor (65 above the pivot),
  still 73 mm apart; the ESP32-CAM and its camera rose with them, and the
  head's floor, the neck and its brackets did not move.
- **Two halves**, split at the widest line, 6 mm ahead of the pivot: the
  front (46 mm deep, ~55 g, ~4 h) prints standing on its rim, face up, the
  back (64 mm, ~90 g, ~6 h) on its rim, dome up. The brief had the front
  face-down; face up is what keeps the windows' seats and the recess free of
  supports. Four M3 screws through the back half's sides go into heat
  inserts in tabs of the front half; the U-bracket screws up into four
  inserts in the floor. Settings in
  [`03-hardware.md`](03-hardware.md#the-two-cubes-head-an-abs-project-box).
- **Everything still fits inside:** the mini PC on its floor (its plugs
  ~22 mm from the back, 13 needed), the ESP32-CAM and the OV5640's flex, the
  head board, the eye caps, the two grommets in the back, six vent slots in
  the top over the PC. The flash LED is taped over behind solid shell.
- **The sunglasses** sit on a nose rest on the shell, above the camera's
  hole. The 168 mm head is wider than their ~140 mm hinge span, so the
  temples open ~28° past square (~13 mm a side at the head's widest line),
  lie there between two printed ledges, then flex in round the curved side,
  as on a real head, their tips bent down beside the back. A frame with stiff
  hinges that do not open that far will press on the head: an ESTIMATE,
  check a real pair.
- **The collision shape** is two boxes inside the shell, one wide and low
  (84 × 132 × 34), one narrower and taller (64 × 114 × 70); the drawing and
  the keep-out use the real curve.

**A phone slot on top (optional).** A channel across the top, open at both
ends, 13 mm between its inner faces, its floor 25 mm under the top, takes a
phone landscape on its long edge, rear camera forward and its camera end up,
to record the drive with its own camera app. Printed flex tongues grip 8–12
mm (a thin case included) and TPU pads at its ends lift it 3 mm off any
button. It sits **36 mm behind the pivot**, over the axle, behind the vents
and over the mini PC's back half (~27 mm above it): that is where its 0.21 kg
moves the balance least, and the phone's lowest lens sees the head's top 21–25°
below its axis, so the 1× video (±~21° vertical) just clears it (the 0.5×
ultra-wide shows the top of the head). It takes 14 mm of the head's depth
above the mini PC and nothing from the eyes, the camera or the vents.

What it moved (sandbox, arms at rest unless said; the phone a 160 × 76 ×
8.3 mm, 0.21 kg slab):

| | no phone | phone in the slot |
|---|---|---|
| Robot | **4.24 kg** | 4.45 kg |
| CoM behind the axle: rest / reaching / arms up | 3.35 / 1.9 / 6.45 mm | 3.35 / 2.0 / 6.3 mm |
| CoM above the axle | 43.0 mm | 53.6 mm |
| Trim | 4.45° | 3.6° |
| Panned left / right | 2.5 / 3.0 mm behind | 0.4 / 0.9 mm behind |
| Shoves (impulse at the module's centre) | holds 5 N·s both ways, falls at 5.5 | holds 5.5 N·s both ways |
| Tilt servo, worst | ~0.21 N·m (0.394 kg, 54 mm from the pivot) | ~0.47 N·m (0.60 kg, 78 mm) |
| Pan inertia | ~8.7e-4 kg·m², 0.026 N·m at 30 rad/s² | ~1.6e-3 kg·m², 0.048 N·m |

- **The ballast went from 0.180 to 0.205 kg a side** (50 → 57 mm of
  washers, the stack's bottom where it was): the shell's 65 g, high and
  ahead of the axle, had taken the CoM to 2.6 mm behind it. 25 g a side put
  it back at 3.35 mm, in the band; switched off it sits down backward.
- **One ballast covers both.** The phone sits almost over the axle, so it
  barely moves the CoM fore and aft; it raises it 11 mm, which makes the
  robot a little slower to fall and took the shoves up half a step. What
  changes is the margin at full pan: with the phone the CoM is only
  0.4–0.9 mm behind the axle, so a power cut at full pan with a phone on top
  could fall either way. Rather than a second ballast, **the firmware
  centres the pan before it parks or powers down** (it already centres it
  while the arms are over the head).
- Both neck servos keep their margin: the MG996R carries under half its
  ~1 N·m with the phone; the MG90S, at 0.048 N·m, a quarter of its 0.21.
- **Clearances.** Nothing is more than 55 mm ahead of the tilt pivot (the
  shell 52, the sunglasses' frame 55; the brief's limit was ~60). The turned
  head stays inside an 86 mm radius of the pan axis, 39 mm inside the arms
  (±125 mm inner face) at every pan. A phone's ends are 88 mm out when the
  head is level; looking up 25°, its top back corner swings out to ~128 mm,
  but 160 mm over the pivot, above every arm pose: the audits find nothing
  across the arm poses, the wave, pan −90° to +90° in 0.4 rad steps and both
  tilt ends. Looking up 25°
  the lowest point of the shell stays 23 mm above the module's top edge,
  looking down 30° 20 mm, at every pan; the tilt servo's ears 3.5 mm under
  the floor, as before. The top of the head is 0.32 m off the ground
  (0.37 m to the top of a phone), the camera 0.27 m.
- **Gestures while balancing**, at normal and quick speed: no gesture takes
  the pitch past **8.3°** without the phone (as before) or **9.8°** with it
  (*Curious*, both), against the 14° edges.
- **Audits.** Every part and cable was re-checked across 9 arm poses × pan
  −90°, 0, +90° × the tilt's two ends, sunglasses on and off, phone on and
  off, and with both on across 11 arm poses (the wave's two ends included) ×
  pan ±23°, ±46°, ±69° × both tilt ends: nothing new. The two known findings
  stand (the axles through the motor mounts, the lift plate in the fold
  pose), and so does one from the pan's change that the ±90° set did not
  sample: at pan −69° the mini PC's USB-C rubs the tilt servo 78 mm along
  its route, in every arm pose (the acrylic head's leads also touched its
  back there; the Pebble's do not). Getting there moved the temples' ledges
  off the front corners, drew the slot's tongues just short of the phone
  and bent the temples round the shell.

### The project-box head (2026-12-17)

The head is now an off-the-shelf black ABS project box, the **Patola
PB-112TE**: 124 × 84.5–85 × 56 mm outside with its lid. The Pebble
was two prints, ~145 g and ~10 hours; this needs no printer.
The box needs holes, a file and glue. It is also smaller and 32 g lighter.
What goes: the round shape, the phone slot, and the sunglasses' good fit.

The box's dimensions come from the manufacturer's drawing. The wall
thickness, corner radius, mass and the lid's tabs are **estimates**, listed
in [`03-hardware.md`](03-hardware.md#the-two-cubes-head-an-abs-project-box).
All the numbers below are the sandbox's or calculated, none measured on a
real box.

- **Flat, lid down.** The long side goes across and a long side wall is the
  face. The lid is the head's floor: the U-bracket bolts through it into a
  40 × 56 × 2 mm aluminium plate inside, and it stays on the neck. Four screws
  out and the box lifts off upward, the electronics staying on the lid (the
  eyes and the camera are on the face, so their leads unplug first).
- **The face.** Two 34 × 26 mm windows with 11 mm corners, 2 mm smoked acrylic
  glued behind each, then the diffuser and the taped cap with its jewel, as
  before. A 9 mm hole between them for the camera.
- **The eyes moved 0.5 mm in, to ±36 mm** (72 apart, from 73), and 8 mm down,
  to 29 mm above the floor. A 30.4 mm taped cap sits between the ESP32-CAM's
  edge and a lid-screw post with 0.55 mm on one side and 0.8 mm on the other.
- **One opening in the back**, 68 × 24 mm, for the mini PC's plugs and the two
  leads. It is a notch open at the bottom, so the box lifts over the cables.
- **25 vent holes** of 6 mm in the top over the mini PC, 2.3 mm or more from
  the bosses inside.
- **The air gap behind the ESP32-CAM's pins closed** to 1.5 mm. The pins are
  bare, so the mini PC's front edge gets Kapton tape.

**What does not fit, or only just:**

- **Each eye's acrylic hits a front lid-screw post**, by up to 1.8 mm. The post
  needs a nick, 1.7 × 2.8 mm and 33 mm long. By the estimated screw hole that
  leaves ~0.6 mm of plastic beside it: look at the real post before filing.
- The caps' 0.55 and 0.8 mm are less than the error in an estimated ESP32-CAM
  and a hand-wrapped cap. Dry-fit them before gluing.
- Behind the mini PC there are 9.5 mm to the wall: a right-angle USB-C plug
  (8 mm) fits inside, a straight one sticks out through the opening.
- The mini PC's HDMI can only be reached with the box off.
- The 1000 µF capacitor clears the mini PC's top by 2 mm.
- **The sunglasses are loose.** The box is 124 mm wide and an adult pair's
  hinges are ~138 mm apart, so each temple passes ~7 mm off the side and only
  the nose rest holds the pair. It needs pads or a cord. They stay a switch in
  the sandbox.

What it moved (arms at rest unless said, no sunglasses):

| | the Pebble | the project box |
|---|---|---|
| Shell, as built | 0.165 kg | 0.133 kg (estimate) |
| Whole head | 0.394 kg, 54 mm from the pivot | **0.362 kg, 48 mm** |
| Robot | 4.24 kg | **4.19 kg** |
| Ballast, a side | 0.205 kg, 57 mm | **0.195 kg, 54 mm** |
| CoM behind the axle: rest / reaching / arms up | 3.35 / 1.90 / 6.45 mm | 3.31 / 1.85 / 6.46 mm |
| Panned left / right | 2.5 / 3.0 mm | 2.5 / 3.1 mm |
| CoM above the axle: rest / arms up | 43.0 / 49.8 mm | 41.4 / 48.3 mm |
| Trim | 4.45° | 4.57° |
| Tilt servo, worst | 0.21 N·m | 0.17 (~0.19 with the sunglasses) |
| Pan inertia | 8.7e-4 kg·m² | 5.5e-4 (6.6e-4 with the sunglasses: 0.020 N·m at 30 rad/s²) |
| Radius swept about the pan axis: level / any tilt | 86 / 104 mm | 76 / 98 mm |
| Lowest point over the module: up 25° / down 30° | 22.6 / 19.7 mm | 23.4 / 21.4 mm |
| Top of the head | 0.320 m | 0.294 m |
| Worst pitch in a gesture (*Curious*) | 9.0° | 9.1° |
| Shoves through the module's centre of mass, held of 4 (forward, back) | 4.5 N·s: 4, 4 · 5: 2, 3 · 5.5: 1, 0 | 4.5 N·s: 4, 4 · 5: 2, 1 · 5.5: 0, 0 |

- **The ballast lost 10 g a side.** With the old stacks the lighter head left
  the CoM further back; 0.195 kg puts it back at 3.3 mm. Switched off, it
  sits down backward at −12.7°, as before.
- **Shoves: the same up to 4.5 N·s, slightly worse past it.** Each was tried at
  four moments of the sway. The Pebble's section says it held 5 N·s both
  ways; repeated this way, it did so only some of the time.
- **Clearances.** The turned head stays 27 mm or more inside the arms at any
  tilt. The sunglasses' tips reach out to 117 mm from the axis looking up:
  8 mm inside the arms, the tightest spot.
- **Audits.** Every part and cable across the arm poses × pan −90°, 0, +90° ×
  both tilt ends, sunglasses on and off: only the two known findings (the axles
  through the motor mounts, the lift plate in the fold pose). Between those
  pans, the one from the Pebble stands too: at −69° the mini PC's USB-C
  rubs the tilt servo. One sweep, run right after the gestures, also reported
  the whole robot out of place in one pose; it did not come back in four
  repeats and is not explained.
- **Not checked:** how hot a closed ABS box with 25 holes gets over a 10 W
  mini PC, and how the ESP32-CAM's Wi-Fi does with its antenna now ~10 mm from
  it (17 before).

### The arms: shoulder and elbow

Vector's forks (two arms that move as one, a plate with hooks across the
front — see the [teardown](https://www.fictiv.com/teardowns/anki-vector-robot-teardown)),
given an elbow so they can fold close in front, reach, wave, go over the head
to park, and push the robot back up after a fall forward.

- **Geometry.** Each arm is an upper arm and a forearm of 130 mm, outside the
  head (±127 mm on printed hubs off the side walls — the head is 124 mm wide, and each hub holds a 608 and straddles a 16 mm 20T pulley; see `print/README.md`),
  joined at their ends by a slim crossbar (261 × 6 × 12 mm) with two small
  hooks at its centre, 28 mm below its pivot — subtle, where the first lift
  had a 200 × 70 mm plate. Straight, 260 mm, the arms clear the head's top.
- **Cut from flat bar.** The four arm bars are 3/4" × 1/8" (19 × 3.2 mm)
  aluminium flat bar from a hardware store, sawn and drilled by hand.
- **Both arm motors in the module.** Two DS3218MG, 20 kg·cm and **180°** (the 180° version: it also comes in 270°; it replaced the Rcxaz D2200GU, sold out on 2026-10-26, at the same standard size, 60 g and torque),
  metal gears (no 270° servo of that size is sold locally). The elbow's
  range needs ~171° (wave to fold) and fits; the shoulder's park behind and
  reach over the head needed ~213°, so those went: the shoulder runs from 83°
  behind to 97° forward, and switched off the arms fold in front while the
  robot sits back onto its rear edge, at ~−15° (measured), and wakes from
  there. The 270° park below is kept for a servo that allows it. The shoulder
  servo turns a 1/2" aluminium tube (12.7 × 1.6 mm, 9.5 mm bore) through both
  side walls in printed bushings; a printed hub clamps each upper arm to the
  tube's end. The elbow servo turns the 8 mm shaft inside the tube: the tube
  is in two pieces, joined by a printed yoke that arches over the gap
  between them on the arms' side, and each end of the shaft runs on a 608 in
  the arm's hub, out to a 20T pulley (8 mm bore) that the hub straddles.
  **Both servos sit under the axis**, 50 mm down and 8 mm ahead, each
  driving its joint 1:1 through a 160 mm GT2 belt between two printed 30T
  pulleys — one on the tube, one on the shaft in the tube's gap. Drawn on
  the axis itself they had the tube running through their bodies; 1:1 gears
  would have had to be 40 mm across and met the bank, 12 mm behind the axis.
  The yoke sweeps only the upper half, so it never crosses the belts. A
  300 mm GT2 belt up each upper arm drives a 20T pulley on the 8 mm elbow
  pin, 1:1 — so the elbow servo sets the forearm's angle to the ground
  directly, both elbows move as one, and no motor rides on the arm. (The
  first design had the tube on the elbow, but a 20T pulley cannot take a
  12 mm bore.)
- **The crossbar stays level by a micro servo**: an MG90S (13 g) at
  the end of the left forearm turns the bar to minus the forearm's angle. It
  replaced two levelling belts per arm and six pulleys, and their tensioning
  (a parallelogram would lock with the arm vertical). It keeps the bar level
  with the *module*, not the world; its lead runs up the left arm.
- **Joint ranges and the ±180° read-back.** All angles are zeroed straight up,
  positive forward and down (zeroed in front, the shoulder stuck at −150°).
  Relative to the forearm the bar turns ~300° over every pose, so its
  geometry is drawn turned −0.58 rad in its link and the joint spans ±3.0;
  that is also why the park pose angles the forearms 41° below horizontal
  instead of pointing them straight down (straight down, the bar's joint hit
  its limit and the bar sat 38° off level).
- **Poses** (IK on the hooks, elbow up): *fold* — hooks 75 mm up just in
  front of the module, the arms framing the face like Vector's; *carry* — 62 mm;
  *pick up* — hooks ~8 mm off the floor at the standing lean; *reach* — forward
  and up; *over the head* — straight up; *wave* — upper arm forward, forearm
  swinging; *park* — straight behind, plate on the floor.
- **Balance.** CoM behind the axle, measured: ~6 mm at carry, 5–7 mm across
  the front poses (the folded forearm keeps the mass in), 9 mm straight up;
  the axle sits at the module's centre, with 0.33 kg of ballast in the rear
  corners holding the CoM back there (see below). The controller
  recomputes the trim from the CoM every step. Balancing, nothing goes further
  back than straight up (behind, the trim passes the front edge), and the hooks
  go no lower than carrying height until the robot has settled — standing
  still at its trim, with hysteresis — and descend slowly.
- **Parking.** Switching balance off keeps it balancing while the arms come
  over the head; past 19° behind vertical it leans back and lets go, lands on
  the rear edge, and the arms press the hooks into the floor 0.19 m behind
  the axle and lever it up to ~−2°: it stands on its wheels and the hooks,
  unpowered, and takes 1 N·s nudges. (The sandbox's arm servos needed
  25 N·m/rad of stiffness for that; at 12 the shoulder stayed short and
  levered it up over half a minute.) Waking swings the arms up first and
  balances from the rear edge.
- **Getting up after a fall forward — not with the servos bought.** With the
  servos held to their real stall torque (2026-10-25), it fails: it needs
  ~8 N·m at both the shoulder and the elbow, four times the DS3218MG's. What
  follows was measured while the sandbox's servos had unlimited torque.
  The wheels hold, and the arms reach for
  a point fixed in the world 0.26 m ahead of the axle with the hooks 30 mm
  into the floor, so they keep pressing as the body turns; at ~45° they run
  out of reach and the balance loop, wheels driving under it, finishes.
  Measured: knocked over with 7–14 N·s from carry or fold (landing at 73–75°),
  upright in ~1–2 s, every time. **Not** from lying flat (90°) with the arms
  raised when it fell: the arms have no leverage there. 0.16 m of reach did
  not lift it at all; 0.22 m and 0.28 m did.
- **Measured otherwise.** At carry, fold or straight up: 4 N·s shoves both
  ways (5 at carry), 2 m in reverse, parks and wakes.
- **What it costs over the straight lift.** A second 270° servo, the
  concentric tube and its bearings, more pulleys and belts,
  four arm segments: roughly a tenth more on the bill, 4.12 kg in all (4.65 with the ballast the centred wheels need). Two degrees of freedom
  to plan (IK, keeping clear of the head, the wheels and the floor), three
  belts per side to tension, and some play at the elbow.

### It sits down backward

The bank is 36 % of the robot, so where it stands decides which way the robot
falls. At the back, with the arms and motors in front, it was not enough on
its own: the axle had to sit 10.6 mm ahead of the module's centre to keep the
**centre of mass 5 mm behind it**. To put the wheels at the centre of the
module's sides, the motors moved back 9 mm (to the bank's face, the belt
still on 37 mm centres) and two **stacks of steel washers (or M10 nuts on an
M6 bolt), 24 mm across, 46 mm tall and 0.165 kg each** (54 mm and 0.195 kg now, 75 mm and 0.265 kg
while the head carried a phone, 35 mm and 0.125 kg with the first LED-eyed
head), went into the rear
corners of the floor beside the bank — the only room left (steel
needs 1.45× the volume of lead, and those corners have the height). The CoM
is back at 4.4–8 mm behind the axle across the arm poses, the edges are
14° each way, and the robot weighed 4.65 kg (4.19 now). Motors behind the axle did not
fit (beside the bank there is 37 mm to the wall, the belt takes 12 and a
NEMA 17 is 40 long); motors on top of the bank would have covered its
buttons and ports. With the ballast, getting up after a fall needed the arms
to carry the robot further (to 23°, their foot coming in as it rises): handed
to the balance loop at 45°, it swung on over the rear edge one time in two. From upright
with nothing driving the wheels, gravity's 0.18 N·m about the axle is three
times the ~0.06 N·m a de-energised NEMA 17's detent torque puts on the wheel
through the 3:1 belt, so it tips backward every time and sits on the module's
rear bottom edge, 14° back. 5 mm rather than 1 or 2 is that margin, and room
for the CoM to be a few millimetres off the drawing.

The price is the **trim**: balancing means holding the CoM over the axle, so
it stands about 5° nose-down. The controller now computes that angle from the
model and leans around it (legged bodies trim with their hips instead), and
the neck can take it out of the face.

**But balancing, the CoM is over the axle by definition**, so a power cut
while it stands falls either way — in the sandbox, 5 of 10 forward. Switching
balance off therefore goes through a **sit**: the controller leans it back past
its trim first and only then lets the wheels go — 10 of 10 backward in the
sandbox. The firmware's standby, low-battery and fault paths should do the
same before they de-energise the steppers.

### Moving the head and arms while it balances

Turning the head moves the balance point. With the 0.6 kg head it carried
then, looking up 25° asks for ~10° of nose-down lean with the front edge at 12°
(125 mm wheels). Measured in the sandbox before the fix, a nodding head
(±25°, 0.5–2 Hz) never knocked the robot over, but it rocked the body 9°
and walked it off up to 2 m in 20 s. Three changes, each from a trace:

- **The neck stays where the body can still balance.** The controller
  predicts the trim each neck angle would need (the head's centre of mass
  swung about the pivot — it matches the measured trim to a tenth of a
  degree) and cuts the command back to the angle whose trim keeps 5° from
  either edge (`neckMargin`). Looking down is free; looking up stops at ~9°.
- **The neck's command is shaped** (2.5 rad/s, 12 rad/s²), so a step in
  it arrives as a smooth move instead of a kick into the body.
- **Station keeping survives the rocking.** Rest is judged on the ground
  speed averaged over 1 s, not the instant one, and the speed integrator may
  not argue against the station once the robot is off it — the edge bound
  had let it ratchet backward a few centimetres a nod.

After them, 20 s of random arm poses every 0.25–0.5 s, nodding at 1–2 Hz,
and both together: no falls, no edge contact, drift ≤ 8 cm. Driving back and
forth while doing all of it also holds; the robot still covers more ground
backward than forward, as it does with nothing moving — the trim leaves less
room to lean forward.

### The edges are the stops

The module's bottom edges, 20 mm off the ground, are the stops: the robot
cannot lean more than they allow. Two things this taught the controller:

- **Bound the pitch, not the setpoint.** The inner loop commands wheel speed
  kp·(pitch − lean), so at speed v the actual pitch sits v/(R·kp) off the
  setpoint (6° at 0.45 m/s). A fixed cap on the setpoint either let it
  overshoot onto the front edge while accelerating (and limit-cycle there) or
  stopped it leaning far enough to brake out of a backward roll. The bounds now
  apply to the predicted pitch, at half the room between the trim and each
  edge, with no integrator windup against them.
- **The edge is a little closer than the geometry says.** By the box it is
  atan(20/80) = 14° each way; in the sandbox the
  box already touches at ~11° forward (tyre sink, contact skin).

Falling onto an edge is a question of energy, not statics: the robot arrives
there from upright, and the energy released, `m·g·H·(1 − cos θ)`, has to be
well under what rolling the CoM over the edge would take. The low CoM makes
that easy here: 0.12 J falling onto the rear edge against 0.5 J to roll over it.

### Measured in the sandbox

The current numbers (4.19 kg, CoM 3.3 mm behind the axle and 41 mm above it,
trim 4.6°, 4.5 N·s shoves both ways, 0.294 m tall) are in
[the project-box head](#the-project-box-head-2026-12-17); the list below is
from two heads before it.

Re-measured with the smaller head (2026-12-06; arms at rest unless said; mass,
CoM and trim again with the ESP32-CAM and with the wider, shorter head, the
shoves not re-run for either):

- 4.03 kg with the arms and ballast, CoM 39 mm above the axle (46 with the
  arms up), 0.289 m to the top of the head (54 mm head), the camera at 0.26 m.
- CoM 3.3 mm behind the axle (1.8 reaching, 8.5 with the arms back), trim
  4.9° nose-down; switched off it sits down backward onto the rear edge
  (−13.5°).
- Drives 2.6 m in 5 s at −0.5 m/s, and forward until the test world's crate
  0.75 m ahead (measured with the 120 mm head).
- Takes 4 N·s shoves both ways and 4.5 N·s backward; a 4.5 N·s shove
  forward now knocks it over (it held with the heavier, taller head), and
  5 N·s is past the edge either way (applied at the module's centre, so not
  directly comparable with the cabin bodies' figures). A stiffer pitch-rate
  gain (k_d 6 against the default 4) gets 4.5 N·s back both ways; the
  defaults are unchanged until that is tried on the real robot.
- Nodding the head through its full range at 1 Hz while balancing: up, the
  body rocking ≤ 9°.

### What it costs

- **It is small.** 0.29 m to the top of the head, the camera at 0.27 m: a
  floor-level viewpoint, and a robot that reads as a toy rather than a
  companion.
- **It stands nose-down** by 5°, the price of falling backward.
- **A power cut while balancing is a coin toss.** Only the sit guarantees the
  backward fall; nothing passive can, because a balanced robot is balanced.
- **The brain moves when the robot looks.** Every pan twists the three leads
  in the neck's hub and every tilt flexes them, and the head is 0.36 kg on the servo — ~0.17 N·m at worst
  (~0.19 with the sunglasses), a fifth of the MG996R's ~1 N·m.
- **20 mm of clearance**: a 15 mm door sill, not a thick rug; 236 mm of track.

## v2: legs under the two cubes (2026-12-17)

The two cubes cannot change height. This is the same robot standing on two
wheel-legs, a hip and a knee each side, so that it can. It is a **later
upgrade**: the wheeled robot comes first, and nothing here is bought, cut or
built. Open it with the **Body** switch over the sandbox's tabs, or
`?body=v2`.

Where a number comes from: **E** estimate, **C** calculated from the model,
**S** measured in the sandbox.

| | v1, now | v2, on legs |
|---|---|---|
| Mass (E) | 4.19 kg | 4.79 kg |
| `base_link` off the floor (S) | 0.105 m, fixed | 0.225 to 0.340 m; stance 0.285 |
| Top of the head (C) | 0.294 m | 0.414 to 0.529 m; stance 0.474 |
| Camera (C) | 0.26 m | 0.38 to 0.50 m; stance 0.44 |
| Under the module (C) | 17.5 mm | 137 to 252 mm |
| CoM above the axle (S) | 41 mm | 139 crouched, 184 stance, 226 tall |
| Trim (S) | 4.6° nose-down | 0°: the legs move the axle instead |
| Ballast | 0.39 kg of washers | none |
| Track | 236 mm | 294 mm |
| Shoves held, 4 moments × 2 directions (S) | 4.5 N·s: 8 of 8 | 3 N·s: 8 of 8 at all three heights. 3.5: 8 of 8 crouched, 0 at the stance and tall |
| Rocking while it stands still (S) | 2 to 4° | ±0.6° crouched, ±0.7° stance, ±1° tall |
| Speed, turn (S) | 0.55 m/s, 2.5 rad/s | limited to 0.45 m/s, 1 rad/s |
| Sill rolled over at 0.4 m/s (S) | 10 mm; 15 stops it, upright | 20 mm; 30 fells it |
| Hooks on the floor | yes | no: ~12 cm short, crouched |
| Switched off | sits back on its edge | falls; needs a stand |
| Servos | 5 | 9 |

### What each knee has to hold

Statics, upright, weight over the axle (C). N·m at each knee; "servo" is what
is left after the spring.

| Ride height | Both legs: knee / spring / servo | 1.5 × the load: servo | All on one leg: knee / servo | Hip, both / one |
|---|---|---|---|---|
| 0.225 (crouch) | 1.72 / 1.84 / −0.12 | 0.86 | 3.69 / 1.85 | 0.35 / 1.20 |
| 0.255 | 1.65 / 1.66 / −0.01 | 0.94 | 3.54 / 1.88 | 0.35 / 1.19 |
| 0.285 (stance) | 1.49 / 1.45 / 0.04 | 0.89 | 3.20 / 1.75 | 0.35 / 1.14 |
| 0.315 | 1.24 / 1.22 / 0.02 | 0.73 | 2.66 / 1.44 | 0.34 / 1.07 |
| 0.340 (tall) | 0.92 / 0.97 / −0.05 | 0.48 | 1.98 / 1.01 | 0.33 / 0.98 |

The servo is the 35 kg·cm class the first legged model already used (DS3235):
**2.9 N·m of stall torque at 6 V, by its datasheet**, and the model gives it no
more than that.

- **Without springs it is too weak.** One leg crouched needs 3.69 N·m, and both
  legs would hold 1.72 each, 60 % of stall, for as long as it stands.
- **With them it is enough, with a condition.** Standing costs the servos
  almost nothing. One leg asks for 1.9 N·m, 65 % of stall: a second or two, not
  a pose to hold. Holding it continuously, at the usual third of stall, would take
  a ~5.6 N·m (57 kg·cm) servo.
- So the 35 kg·cm servos stay, and the first thing to prove is that a bought
  one really gives 1.9 N·m ([roadmap](06-roadmap.md#later-v2-legs-under-the-two-cubes)).

The spring: one extension spring per knee, ~1.65 N/mm, 75 mm free, worked
between 97 and 128 mm (37 to 88 N), 10 mm outside, 1.4 mm wire, ~36 coils (C).
It follows the load to within 0.15 N·m over the whole range.

### The design

- **Segments: thigh 120 mm, shin 130 mm**, the first legged model's, rounded.
  The shin cannot get much shorter: the motor has to clear the tyre and still
  reach the 60T with a belt that is sold (280 mm, 98 mm of centres).
- **The motor moved outside the leg.** On the first legged model it hung inside,
  under a 96 mm cabin. This module is 160 mm wide, so it sits over the wheel,
  in the wheel's own lane.
- **The knee servo is at the hip end of the thigh.** At the knee it met the
  wheel or the motor when the leg folded. It turns the knee 1:1 with a 24 mm crank
  and a push rod parallel to the thigh: 121 N in the rod at full torque, 170 N at
  the ends of the range (C).
- **The hips are aluminium.** 3 mm acrylic cannot carry a leg: a plate inside each
  side wall, a 12 mm bearing block and two 6803-2RS (the pan hub's bearing) take
  the weight. The hip servos lie where the steppers were.
- **No ballast.** The washers were there to put the centre of mass behind a fixed
  axle. The legs put the axle under the centre of mass, whatever the arms do.
- **A second XL4016.** Four of these servos stalled would take the first one
  far past its 8 A. The two converters together can still ask for more than the
  bank's 100 W: the firmware has to keep the legs from stalling all at once.

### What it added

Four 35 kg·cm servos, two knee springs, eight leg plates and two hip plates,
two hubs and bearing blocks with four 6803-2RS, two cranks and push rods with
ball ends, two 280 mm belts, a second XL4016, a small board for the leads, new
side walls and floor. The steppers, pulleys, F625ZZ, wheels, controller, head,
neck, arms and bank are the same ones.

### Limits found in the sandbox

- **It takes weaker shoves than the wheeled robot**: 3 N·s against 4.5. The
  mass sits three to five times higher over the same wheels and motors.
- **0.55 m/s fells it** in the crouch, so it is held to 0.45 m/s, and to a third
  of the acceleration its lean would allow. Accelerating and braking it leans
  ~11°.
- **Turning while tall it creeps**, ~0.1 m/s at 1 rad/s and 0.3 at 1.5. Hence
  the 1 rad/s.
- **Height changes are slow on purpose**: 60 mm/s with soft ends, about 2.5 s
  from crouch to tall, rocking 2°. At 120 mm/s with hard ends it rocked 19°.
- **Arms and neck are free at every height**: fold, reach, over the head, the
  pick-up pose and the straight arm, each with the neck at both of its corners,
  rock it less than 6°.
- **Nothing holds it sideways.** Every leg axis is `y`, as on the wheeled robot,
  and the mass is now 2.3 times higher over 1.25 times the track.

### What the sandbox does not know

Play in the joints and rods, flex in the plates, servo speed under load, servo
heat, friction in the linkage, steps lost while the shin swings, and the IMU
being up to 200 mm from the axle. Masses on the legs are estimates. The knees
in the solver settle ~2 mm low. The roadmap has
[what to prove first](06-roadmap.md#later-v2-legs-under-the-two-cubes).

## v3: two separate arms (2026-12-17)

v2's arms are one part: a crossbar and a plate join the two hands, and they hook
things. v3 is v2 with those taken off and an arm on each side wall, with its own
servos and a pincer on its end. The arms share nothing and nothing joins the
hands. Its legs are v2's with other servos, stiffer springs and other wheels, so that it can
[stand on one leg](#standing-on-one-leg). It is a design for **after v2**: nothing is bought, cut
or built. Open it with the **Body** switch, or `?body=v3`.

**E** estimate, **C** calculated from the model, **S** measured in the sandbox.

| | v2, on legs | v3, legs and two arms |
|---|---|---|
| Mass (E) | 4.79 kg | 5.77 kg |
| CoM above the axle: crouch, stance, tall (S) | 139, 184, 226 mm | 136, 180, 221 mm |
| Track | 294 mm | 104 mm |
| Wheels, per side | one, 125 × 67 mm | one, 125 × 24 mm under the module, and an 84 × 24 mm disc outside on the same axle |
| Stands on one leg (S) | no | yes, on either |
| Arms | one pair, joined by a crossbar; 2 joints | two, independent; 4 joints each and a gripper |
| Servos | 9 | 16: 4 in the legs, 2 in the neck, 10 in the arms |
| Reach, shoulder to pads (C) | to the hooks, both at once | 348 mm per arm |
| On the floor (C) | no, ~12 cm short | yes, one hand: 100 to 256 mm ahead of the module's centre at 225 mm of ride height, 100 to 214 at 255, 100 to 120 at the stance |
| Both hands at one spot | always joined | either one reaches it, 0.29 m ahead on the centre line; not both at the same time |
| Payload per hand (C) | hooks, not compared | 100 g is the design figure |
| Gripper opening (C) | none | 89 mm at the pads |
| Shoves forward and back held at the stance, 4 moments × 2 directions (S) | 3 N·s: 8 of 8; 3.5: 0 of 8 | 3 N·s: 8 of 8; 3.5: 8 of 8; 4: 0 of 8 |
| The same, crouched (S) | 3: 8 of 8; 3.5: 7 of 8; 4: 0 of 8 | 3, 3.5 and 4: 8 of 8 |
| Rocking while it stands still (S) | ±0.6 to ±1° | ±0.6° crouched and at the stance, ±0.7° tall |
| Speed, turn (S) | limited to 0.45 m/s, 1 rad/s | the same |

v2's own section above has an earlier run, with 8 of 8 crouched at 3.5 N·s. Sideways,
v3 is now **worse** than it was on wide wheels:
[what the new feet cost](#what-it-costs-on-two-wheels).

### The joints: turn, pitch, elbow, wrist

The first joint turns the arm about the vertical instead of rolling it outward. With
the arm straight out to the side and 100 g in the hand, a roll servo would hold
0.68 N·m all the time. A turning one holds nothing while the robot is upright, and
0.13 N·m when it leans 11° (C). It also keeps the arm in one vertical plane, so the jaws
always close level, and the IK has a closed form. The price: the hand cannot turn about
its own axis. It meets an object from the direction its shoulder is in.

### What each servo has to hold

The arm straight out and level, the worst case. N·m at the joint (C), against the
part's stall torque at 6 V, which is also the effort limit in the URDF.

| Joint | Servo | Stall | Empty | 100 g | 150 g | 200 g |
|---|---|---|---|---|---|---|
| Shoulder turn | MG996R | 1.0 | 0 | 0 (0.13 leaning 11°) | | |
| Shoulder pitch | DS3218MG | 2.0 | 0.34 | 0.68, 34 % | 0.85 | 1.02, 51 % |
| Elbow | DS3218MG | 2.0 | 0.13 | 0.34, 17 % | 0.45 | 0.55 |
| Wrist | MG92B | 0.34 | 0.03 | 0.12, 36 % | 0.17 | 0.22, 64 % |
| Gripper | MG92B | 0.34, 0.17 per jaw | | | | |

- **100 g per hand works**, with the shoulder and the wrist at about a third of stall,
  which is what a hobby servo holds for long.
- **More is for a moment only.** At 200 g the wrist is at 64 %. Nothing over 100 g
  was tried in the sandbox.
- **Grip.** The jaws push 1.8 N each at 60 % of the servo's torque. With a friction of
  0.8 that holds 2.9 N, three times the weight of 100 g (C).

The stall torques are the sellers' figures.

### The hand

Two jaws on a pair of gear sectors, one MG92B turning one of them, so they always
mirror each other. The fingers bend outward and back in: they are parallel at 50 mm
apart, in the middle of the sizes it picks up. A first version was parallel at 38 mm;
on a 53 mm can the pads touched at one edge and the can swung. Pads: ribbed silicone.

### The parts and the power

- **PWM:** the ESP32-S3 has 8 LEDC channels and this needs 16. A **PCA9685** on a second
  I²C bus drives the ten arm servos and the two in the neck. The four leg servos are on a
  serial bus, which also reports their position.
- **Supply:** a **third XL4016** (8 A, about 5 A for long) for the arms only. An arm moving
  a load takes about 2.7 A. One arm stalled takes about 8.5 A and both 17 (E): the
  firmware must never let them all stall at once. The leg servos run at 12 V, so their
  converter is set to 12 V, not 6.
- **The bank's 100 W port is still the limit** for legs, wheels and arms together.
- **Stiffer knee springs**, 0.85 N·m/rad for 0.70, for the extra kilo.
- The shoulder sits 121 mm from the centre. At 118 the ear of the pitch servo touched
  the wall.

### What each knee has to hold now

Upright, weight over the axle (C).

| Ride height | Both legs: knee / spring / servo | All on one leg: knee / servo |
|---|---|---|
| 0.225 (crouch) | 2.20 / 2.26 / −0.06 | 4.87 / **2.61** |
| 0.285 (stance) | 1.89 / 1.78 / 0.11 | 4.18 / 2.39 |
| 0.340 (tall) | 1.21 / 1.19 / 0.01 | 2.67 / 1.48 |

The servos are the Feetech STS3250 class at 12 V: 4.9 N·m at stall, limited to 4.0 here, and
**1.57 rated**, which is what one can hold for long (the sellers' figures). On two legs the springs
do the holding. **All on one leg in the crouch is 2.61**, past the rating: a moment,
not a pose. That is why it stands on one leg tall, and with the other foot behind it.

### Picking things up

Friction between the pads and the object does all the holding. No joint, no magnet, no
constraint. For v3 only, and in the open: the pads have a friction of 1.0 and the
objects 0.6, which Rapier averages to 0.8. The two jaws are coupled like their gears. The
solver runs the same 8 internal iterations as v2.

**Pick up** drives to the nearest object, lowers the body, opens, reaches down, closes and lifts. Each
try below moved the object by up to 20 mm, turned the blocks by up to 34°, and turned
the robot first. A try counts when the hand still holds the object after the lift, after
10 s, after a short drive with turns, and when it is standing where it was put (S).

| Object | Left: pick / hold / drive / put | Right: pick / hold / drive / put |
|---|---|---|
| 40 mm block, 45 g, floor | 10 / 10 / 10 / 10 | 10 / 10 / 10 / 10 |
| 30 mm block, 20 g, floor | 10 / 10 / 9 / 9 | 10 / 10 / 10 / 10 |
| 50 mm block, 100 g, floor | 10 / 10 / 10 / 10 | 7 / 7 / 7 / 7 |
| Slim can, 80 g, floor | 10 / 10 / 10 / 10 | 10 / 10 / 10 / 10 |
| 40 mm block, 180 mm stand | 10 / 10 / 10 / 10 | 10 / 10 / 10 / 10 |
| Slim can, 100 mm stand | 10 / 10 / 10 / 10 | 10 / 10 / 10 / 10 |

**116 of 120.** v3 on its earlier wide wheels does 118 in the same script. The four failures:

- Three with the 50 mm block and the right hand. The robot squeezes past a pillar or another object
  and touches it: two falls, and one stop out of reach. The wide wheels touch the same pillar, and fell once.
- One 30 mm block was lost on the drive.

What it took to get there:

- **Stopping for real.** With the one-leg feet the first count was 105. The robot stopped on a lean that
  was slightly wrong, up to 12 cm short of its target, and the next move was added to that and overshot. It now
  waits until it is still, then takes the place where it stands as the start of the next move.
- **Square to a face.** Gripped on two corners, a 50 mm block stayed for a few
  seconds and then fell out: 8 of 10. The robot now chooses where to stand so that
  the jaws meet two faces, going round if it has to. That takes 15 to 60 s.
- **Round the other things.** It plans its way past the pillars, the stands and the other
  objects, in straight lines. If everything is blocked it takes the least bad way.
- **A knock can take the object out.** On an earlier test route a held block hit a pillar
  in three tries of ten and was dropped in all three. The table's drives were chosen to keep clear of the pillars; the hands can
  still hit one if you drive them into it.
- **Stand taken:** with something already on the stand, **Put down** uses the floor
  beside it (20 of 20).

The program is told where each object is and how it is turned. The robot would have to
see both.

### Keeping clear

Every step, the controller measures each arm against the head, the module, the legs, the
wheels, the floor and the other arm, and stops the target 4 mm short. For the head it uses all the space
it can sweep, so the neck is free in any arm pose. Measured: the least clearance over 24
pairs of neck and arm extremes was 4 mm, and the neck always got to its target. With
one arm moving, the other's joints moved 0.01° at most. Sent to the same spot
together, one hand gets there and the other stops short.

### Limits found in the sandbox

- **The floor needs the crouch.** At the stance there is 20 mm of floor in reach, and
  when tall none.
- **No object wider than about 80 mm**, none over 100 g, none lying where the robot cannot
  stand in front of it.
- **The hand does not turn about its own axis**, so the robot turns instead.
- **It creeps** a little standing still, as v2 does: 26 mm in 60 s. While a hand
  works at a place, the sequence corrects for it.

### What the sandbox does not know

Everything on v2's list, and: play in the arm (1° at the shoulder is 6 mm at the pads
with the arm out), how much a silicone pad really grips, servos that heat up while they hold, and how
the robot would see an object or feel one. "Holding" here means the jaws were told to shut and stopped short,
read from the jaw's angle. These servos do not report it: a real hand needs a
wire from the servo's potentiometer, or a current sensor. The roadmap has
[what to prove first](06-roadmap.md#later-v3-two-separate-arms).

### Standing on one leg

**On left leg** and **On right leg**, in the Drive tab. It leans over, lifts the other wheel 37 mm and
holds until told to come back. Only the leg joints and the wheels do it: no new joint, no
new servo, nothing hidden.

**How.** A leg on one wheel has nothing to hold it sideways: no joint here turns about x. A hip that
did would hold about 3.2 N·m, twice what the servo can for long. So the foot does it:

- The driven wheel moved **inboard**, under the module. A smaller disc, the **outrigger**,
  sits outside the shin on the **same axle**, fixed to it.
- On two wheels the outriggers are 20 mm off the floor. Leaning 16.1° both discs of one leg
  touch, 73 mm apart, and the centre of mass is between them, with 23 mm to spare inward and 50
  outward (C).
- Forward and back, that one wheel motor balances it, with the same torque limit as before.

The sequence: crouch to 0.25 m and make the *other* leg 30 mm longer, which tips it over. Rise to
0.34 m, lift the other foot and trail it 60 mm behind. To come back: foot down, crouch to 0.225 m, and the
weight crosses back by itself.

**Parts** (no data sheet found for any of them): a 125 × 24 mm scooter wheel and an 84 × 24 mm
one, polyurethane; an 8 mm steel axle in F688ZZ bearings, the same size outside as v2's F625ZZ. Both discs
need a hub that fixes them to the axle.

| On one leg (S) | |
|---|---|
| Up, hold 30 s, come back | **left 10 of 10, right 10 of 10** |
| Time up, time back | 11 s, 11 s |
| Wander in 30 s | 63 mm and 21° at most |
| Shove toward the lifted foot | 0.6 N·s: 10 of 10 stay on one leg. 0.8 and 1.0: 4 of 20, the rest put the foot down and stay up |
| Shove toward the standing leg | 1.0: 10 of 10 stay. 1.2 to 1.6: 2 of 30, the rest put the foot down and stay up. 1.8: falls, 10 of 10 |
| Shove forward or back | up to 1.25: 16 of 16 stay. 1.5: 6 of 8, two fall. 1.75: 5 of 8, two fall |
| Drive or turn | it rolls round a point 225 mm away. It cannot go straight |

Each try had its own sensor noise, up to 0.3° of sensor error, 3 mm of centre of mass error, 10 ms of
delay and half a degree of play in every leg servo. One try per leg with each of these also
held: 1° of play, 1° of free sideways play in the leg, 30 ms of delay, the centre of mass
10 mm off in each of four directions, 100 g in either hand.

### The knee: 1.65 or 1.12

The sandbox shows the standing knee's servo holding **1.65 N·m** (1.57 to 1.75 over the 20 tries),
over its 1.57 rating. Worked out from the weight, the pose and the spring, it needs **1.12**. The gap is real in the reading and not in the load:

| Solver iterations per step | 16 | **32, the page** | 48 | 64 | 128 | 256 |
|---|---|---|---|---|---|---|
| The servo's reading, N·m | 2.75 | **1.65** | 1.36 | 1.25 | 1.14 | 1.12 |
| What the pose needs, N·m | 1.12 | 1.12 | 1.12 | 1.12 | 1.12 | 1.12 |

The physics engine works out the joints and the contacts by rounds of corrections. With all of the
robot on one long chain, 32 rounds do not finish, and the servo's share of the correction is counted
as torque. The pose hardly changes. More rounds give the calculated value. The page keeps 32: more costs time, and
the arms were checked with 32.

So the number to design with is **1.12 to 1.2 N·m, 71 to 76 % of the rating**. With the
centre of mass 10 mm further forward it is 1.49, **95 %**. It fits, with little to spare, and only a
bench test settles whether the servo stays cool.
Coming back asks for 2.5 to 3.3 N·m for a few seconds, as the sandbox reads it.

### What it costs on two wheels

The same script on v3 with v2's wide wheels, and with these feet (S). Shoves are at four moments of the rocking.

| | Wide wheels, 5.31 kg | One-leg feet, 5.77 kg |
|---|---|---|
| Stand 60 s | drifts 69 mm | drifts 26 mm |
| Drive 0.45 m/s, turn 1 rad/s, ride height | ok | the same; turning 6 s moves it 69 mm, was 40 |
| Forward and back, 3 N·s at 0.225, 0.285, 0.34 m | 24 of 24 | 24 of 24 |
| **Sideways**, 0.225 m | 4 N·s: 8 of 8 | 4 N·s: 8 of 8 |
| **Sideways**, 0.285 m | 4 N·s: 8 of 8 | 3: 8 of 8; **3.5: 0 of 8** |
| **Sideways**, 0.34 m | 2.5: 8 of 8; 3: 3 of 8 | 2.5: 8 of 8; **3: 0 of 8** |
| Pick, hold, drive, put | 118 of 120 | 116 of 120 |

- **Sideways is the price.** It leans onto an outrigger at 0.24 g and goes over at 0.53; on wide
  wheels it went over at 0.70 (C). Keep it low near people and pets.
- Tall, it was weak sideways before, too.
- After a shove lands it on one leg's two discs, it comes back to two by itself.

### What one leg does not know

- **The servo's heat**, above.
- **The tyres.** Each must be stiffer than about 5.9 kN/m (C) or the lean grows by itself. Foam will
  not do. Their real drag and wear, with two sizes on one axle, are unknown.
- **The floor.** Flat and hard only: no ramp, carpet or sill on one leg.
- **The masses** are estimates, and the plates do not flex here.
- With 30 ms of delay the wheel motor is at its limit a third of the time.

## What it buys

- **Parts and money.** Four servos, two U-bracket kits, eight leg plates and
  two knee springs come off the list: roughly 30% of the bill,
  and the DXF shrinks to a box.
- **Mass and the pendulum.** 0.87 kg lighter, and the centre of mass sits
  **139 mm above the axle** (sandbox figure) against 180 mm for the legged
  robot in its 0.30 m stance: a shorter, lighter pendulum that falls more
  slowly. In the sandbox the cascade recovers from a 4 N·s fore-aft shove
  that pitched it 30°, where the legged body falls at 3 N·s. Standing still it needs gentler gains (kp 60, kd 3
  against 90 / 4): the stiffer legged tuning parks the steppers in their
  stall band a third of the time.
- **Firmware.** No leg IK, no posture trim, no servo rail at 20 A: the
  balance loop is the whole controller. This is the textbook two-wheeled
  balancer; every tutorial applies.

## What it costs

- **No ride height.** It cannot crouch to get under something, stand up to
  see over something, or lower itself to be picked up. The body is a
  0.45 m tower, always.
- **No posture trim — the body carries the balance lean.** With legs, a slow
  integrator rotates the hips until the axle sits under the centre of mass and
  the cabin rides level. Here the only way to put the contact patch under the
  mass is to tilt the whole body, so any mass offset or payload becomes a
  permanent pitch, and the camera looks at the floor or the ceiling by the
  same angle. The neck can hide it for the camera, not for the bank's
  flashlight or the mini PC's display.
- **No shock absorption, no step-down.** The legs are the suspension: a knee
  that gives when a wheel drops off a threshold is what keeps the pitch
  estimate honest. A rigid body on a 65 mm wheel reads every bump straight
  into the IMU.
- **A narrower base.** 206 mm of track instead of 306: the roll stiffness
  against the sideways pushes nothing here can actuate is two thirds of what
  it was. It also turns on a smaller circle, which is a plus.
- **It is not Beni.** The thing that made this project a wheel-legged robot
  rather than a Segway was the leg: the crouch-and-stand, the look. That goes.
- **The trained policy does not apply.** Its observation and action spaces
  include the hips and knees; the no-legs body runs the cascade only. A new
  policy would need its own training run (smaller problem, though — 3 actions
  instead of 7).

## Where the variants stop

- The checker passes on all of them (`tools/check-urdf.mjs urdf/<file>`): chain,
  segment geometry, inertias, friction tags.
- The sandbox balances, drives, stops and takes shoves on all of them, with the
  anatomy inspector describing the parts each actually has.
- There is no MJX model, no training run and no DXF for any. If one
  becomes the body, `ml/robot_model.py` needs a branch for it and
  `docs/03-hardware.md` becomes the source of truth again.
