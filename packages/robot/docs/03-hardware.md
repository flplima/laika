# 03 · Hardware

This is the build as it is actually being bought, not the imported design's
placeholders. The rule that shaped every choice: **the simplest thing that can
balance a 4.6 kg robot, with the fewest parts, all of them in stock in Brazil.**
Where a number comes from a vendor listing it says so; where it is an estimate
it says so; the ones marked **weigh it** go in the mass budget only after a
scale has seen them.

Fixed by the brief and not up for discussion: two wheels on two-segment legs,
the mini PC stick as the brain, the USB-C power bank as the battery, the phone
as the head.

That brief is the wheel-legged model's, and so is most of this page. The two
cubes, the direction now, carry no phone: their face is below.

## The two cubes' head: bent smoked acrylic + HP DHS-2111 ears

The head is a single sheet of **2 mm smoked acrylic** heat-bent into a U-shell
(**108 × 136 × 90 mm**, R10 top and chin bends; updated 2026-12-19, replacing
the ABS project box) over a 3 mm base floor, closed around the sides and back
by **2 mm matte-black infill trim plates** (acrylic, PVC or EVA foam) around
**two intact HP DHS-2111** 2.0 desktop speakers (`78 × 55 × 64 mm` lying on
their 64 mm sides, aligned straight at `0°` yaw and projecting **14.5 mm** past
each side like ears), with the **mini PC stick resting on top of both speakers**
under 25 top vent holes. The continuous smoked acrylic front needs no eye
cutouts (only one 9 mm hole for the OV5640 lens), the rear cover leaves a clean
`92 × 17 mm` window for the mini PC ports and airflow, and the speakers'
protruding outer ledges (`y = ±68..±82.5 mm, z = 98 mm`) directly support adult
sunglasses' temples. Design history and numbers in
[`07-no-legs.md`](07-no-legs.md#the-bent-acrylic-head-2026-12-19).

| Part | Qty | Mass | Role |
|---|---|---|---|
| **2 mm smoked acrylic sheet**, 136 mm wide strip heat-bent in a U (108 × 136 × 90 mm, R10 bends) | 1 | ~68 g (est.: **weigh it**) | continuous dead-front visor, R10 top/chin bends, vented top roof |
| **3 mm base floor** (acrylic or black ABS/PETG, 98 × 136 mm) | 1 | ~38 g (est.: **weigh it**) | head floor bolted to the neck; carries both ear speakers and the head board |
| **2 mm matte-black infill trim plates** (black acrylic, PVC or EVA foam) | 1 set (sides + rear) | ~15 g (est.) | closes the front cheeks, upper/lower side gaps and rear centre bay around the speakers, leaving a `92 × 17 mm` rear port window and `18 × 15 mm` bottom 5 V notch |
| Aluminium plate, 40 × 56 × 2 mm | 1 | ~12 g (est.) | on top of the base floor: spreads the U-bracket's bolts |
| M3 × 12 countersunk screws, M3 nuts | 4 | ~4 g (est.) | plate, base floor and U-bracket together |
| Foam / rubber pads (2.6 mm under speakers, 1 mm under mini PC) + matte-black inner backing strips | — | ~8 g | clear the bolt plate under the speakers, hold the mini PC on top, mask the visor around the eyes |
| **HP DHS-2111** 2.0 6 W RMS USB+P2 desktop speakers (intact enclosures) | 1 pair | ~135 g each / ~270 g pair (est.: **weigh it**) | the robot's voice and ears: straight (`0°` yaw), projecting 14.5 mm per side, carry the mini PC on top and support adult sunglasses' temples on their outer ledges; fed by mini PC P2 + USB-A 5 V |

The shell's numbers (`sim/js/box-head.js`):

| | | from |
|---|---|---|
| U-visor envelope | 108 × 136 × 90 mm (deep × wide × tall) | design (`sim/js/box-head.js`) |
| Width across ear speakers | 165 mm (`y = ±82.5 mm`, 14.5 mm ear projection per side) | HP DHS-2111 (`64 × 55 × 78 mm`) at 0° yaw |
| Bend radius / sheet | R10 mm (bent over a 20 mm pipe) / 2 mm smoked acrylic | design |
| Base floor + infill trim | 3 mm base floor (98 × 136 mm) + 2 mm matte-black side/rear trim plates | design |
| Mass | ~0.145 kg shell + floor + trim + plate + hardware + foam; **0.644 kg** whole head | **estimate, weigh it** |

- **Cuts and holes.** Front visor: only one 9 mm hole centred between the eyes
  (`z = 86.5 mm`, 58.5 mm above the bottom edge) for the OV5640 lens — no eye
  windows to cut or glue. Top roof: 25 vent holes of 6 mm on a 10 mm grid
  (`5 × 5`) directly over the mini PC. Side & rear infill trim: flush matte-black
  2 mm plates around the speakers, leaving a `92 × 17 mm` rear window for the
  mini PC's ports and exhaust and an `18 × 15 mm` bottom notch for the 5 V lead.
- **Stacking.** Both HP DHS-2111 satellites sit straight (`0°` yaw) on 2.6 mm
  pads on the base floor (clearing the 2 mm bolt plate), leaving a 55 mm
  central floor channel for the head board. The Aitek AMP-8000 mini PC stick
  (`128 × 51 × 13 mm`) rests flat on 1 mm foam strips **on top of both
  speakers** (`z = 99..112 mm`), with 4 mm air gap under the vented acrylic
  roof (`z = 116 mm`).
- **Sunglasses.** Because the visor is 136 mm wide and adult sunglasses have a
  ~140 mm hinge span, the temples pass straight back past the visor, rest
  directly on top of both 14.5 mm protruding HP DHS-2111 ear ledges
  (`z = 98 mm`), and curve down neatly behind their rear corners.
- **Mass.** Shell, base floor, infill trim plates, bolt plate, hardware,
  backing mask, nose rest and foam pads are ~0.145 kg; with the mini PC
  (0.200 kg), two HP DHS-2111 speakers (0.270 kg), eyes (0.009 kg), ESP32-CAM +
  OV5640 (0.013 kg) and head board (0.007 kg), the whole head is **~0.644 kg**
  (~0.24 N·m worst tilt torque vs 1.0 N·m MG996R).

## The two cubes' face: two LED eyes and an ESP32-CAM

| Part | Qty | Mass | Role |
|---|---|---|---|
| WS2812B "Jewel" board, 7 LEDs (5050: one in the centre, six round it), round PCB 23 mm | 2 | ~1.5 g each (est.) | the light of the eyes |
| Standard PET soda-bottle cap (~30 mm outside, ~26 mm inside, ~13 mm deep), a 3 mm hole drilled in its top for the wires, wrapped in black electrical tape | 2 | ~2 g each, ~3 g with tape and glue (est.) | the light shroud: keeps each eye's light off the camera and out of the other eye; the jewel is hot-glued inside its closed top, so the LEDs sit ~12 mm behind the face |
| Black electrical tape, hot glue | — | — | the tape round each cap so no light leaks through its plastic; the glue holds the jewel in the cap |
| Double-sided foam tape, a ring on each cap's rim | 2 | — | the gasket: sticks the cap's mouth to the back of the acrylic and seals it |
| Baking paper, a 26 mm disc in each cap's mouth (or the eye's acrylic sanded on its back) | 2 | — | the diffuser: blends the 7 dots into one soft 26 mm disc |
| **Plan B for the cap, tape, foam and paper:** a printed black cup and white diffuser ([`print/`](../print/README.md#the-eyes-plan-b)) | 2 of each | ~4 g a pair (solid, calculated) | the same light shroud and diffuser, in two pieces; only if the taped cap does not look even enough ([below](#the-eyes-plan-b-a-printed-cup-and-diffuser)) |
| **ESP32-CAM kit**, about R$ 115: an AI-Thinker-style ESP32-CAM (ESP32, Wi-Fi + BT, 4 MB PSRAM, PCB antenna, micro-SD slot, white flash LED on GPIO4, 5 V in; ~40.5 × 27 × 4.5 mm, **estimate, measure it**), an OV5640 5 MP camera on a short (~21 mm) flex, and the ESP32-CAM-MB programmer base (micro-USB, USB-serial) | 1 | ~10 g board, ~3 g camera (est.); the MB (~8 g) stays on the bench | vision (the OV5640 looks out between the eyes) and the eyes' driver (GPIO13) |
| Perfboard, ~30 × 24 mm, on foam tape (the **head board**) | 1 | ~7 g with its parts (est.) | where the head's 5 V comes in and is shared; carries the parts below |
| 2-way screw terminal | 1 | — | the head's 5 V in |
| 470 µF / 10 V capacitor | 1 | — | across the head's 5 V: the ESP32-CAM browns out on a soft supply when Wi-Fi and the camera peak |
| 74AHCT125 level shifter, a 330 Ω and a 10 kΩ resistor | 1 each | — | GPIO13's 3.3 V data to 5 V; the 330 Ω in series on the output, the 10 kΩ pulls the input low while the ESP32 boots |
| 1000 µF (≥ 6.3 V) capacitor | 1 | — | across 5 V at the first jewel |
| Head 5 V lead: a USB-A plug on 2 × 22 AWG, ~45 cm | 1 | — | from a USB-A port on the bank, up through the neck, to the head board |
| 3-core leads, ~6 cm head board → ESP32-CAM (a 4-pin Dupont housing at the camera board), ~6 cm head board → right jewel, ~12 cm between jewels | 3 | — | 5 V, GND and IO13; 5 V, GND and data |
| Hemispherical rubber bumper, 10 mm, self-adhesive | 1 | ~1 g | the nose rest: stuck to the face between the eyes, above the camera's hole, it carries the sunglasses' bridge |
| **Optional:** a pair of adult sunglasses, a typical frame (front ~140 mm, lenses ~55 × 45 mm, bridge ~18 mm so the lens centres are ~73 mm apart, temples ~140 mm, hinge span ~135–140 mm; **an estimate: measure the pair you buy**) | 1 | ~25 g | a face accessory: the head can wear them, loosely |

- **Two windows and one hole.** The eyes sit behind the 2 mm smoked acrylic in
  the face's two windows, ~12 mm back, each glued inside the top of its
  bottle cap; between them the face has one 9 mm hole, for the camera's lens. The smoked acrylic (~20 % transmission) eats about
  half of the eye's light, hence the 50 % cap below.
- **The diffuser is not settled.** Before printing, try a 25 mm disc of 2 mm
  white acrylic in the cap's mouth instead of the paper: they are sold cut, for
  board games. Hold a torch behind one first, since some whites let little
  through.
- **The ESP32-CAM** (2026-12-06; before, a bare UVC webcam board) does two
  jobs. It is the **camera**: the OV5640 streams MJPEG over Wi-Fi to the mini
  PC 6 cm behind it (VGA–SVGA at ~15–20 fps is the usual for this board). Wi-Fi
  is the only fast path: the ESP32 has no USB of its own, and the MB's
  USB-serial (≤ 2 Mbaud, ~200 kB/s) would carry a VGA stream at ~5 fps. And it
  is the **eyes' driver**: the data line that came up the neck from the
  ESP32-S3 is gone.
- **Placement.** The board lies on its side between the two eye caps, at
  their height (40.5 mm across in their 41.6 mm gap), its camera side to the
  face, its PCB antenna to the left beside the left eye's cap, and the row
  with 5V, GND, IO12 and IO13 on top, so the Dupont housing on those pins
  passes over the mini PC's front edge. The OV5640 is stuck to the
  inside of the face with a square of foam tape right in front of the board's
  centre, its lens barrel in the 9 mm hole, between the eyes and at their
  height, and its flex runs ~6 mm sideways to the
  board's connector. From the face's 2.25 mm wall back: 1 mm of tape, the camera's
  3.5 mm housing, 1.5 of air, the board's 4.5, its pins' 8.5, then 1.5 mm
  to the mini PC, its front edge taped (Kapton). **Without the MB**: on it the stack is ~19 mm
  thick (~14 more: its 8.5 mm female headers, the CAM's 2.5 mm spacer, its
  1.6 mm PCB), there is no room for that between the face and the PC, and the
  short flex cannot reach a board anywhere else. The MB flashes the board on
  the bench; updates go over Wi-Fi (OTA).
- **Eyes' pin: GPIO13.** The ESP32-CAM breaks out GPIO 0, 1, 2, 3, 4, 12, 13,
  14, 15 and 16. 0 is the camera's XCLK and a boot strap; 1 and 3 are the
  serial port (flashing, the log); 2, 12 and 15 are boot straps (12 high at
  boot selects 1.8 V flash and the board will not start); 4 is the flash LED;
  16 is the PSRAM's chip select; 14 and 15 toggle at boot. 13 is the SD
  card's D3, free with the card unused, no strap and quiet at boot: the RMT
  drives the WS2812B on it. The 10 kΩ on the 74AHCT125's input holds the line
  low until the firmware takes it.
- **The flash LED (GPIO4)** faces the box's wall, beside the camera. The firmware
  drives GPIO4 low first thing and never mounts the SD card (whose D1 it is);
  while the board boots, before that, the LED can glow faintly, so a square
  of black tape covers it, and the wall is solid there anyway.
- **Wiring.** Bank USB-A → the head 5 V lead, in through the head's
  rear opening → the head board's terminal and 470 µF → (5 V, GND, IO13) to
  the ESP32-CAM's 5V, GND and IO13 pins (a 4-pin housing, IO12 left empty);
  IO13 → 10 kΩ to GND → 74AHCT125 (on 5 V, OE low) → 330 Ω → (5 V, GND, data)
  to the right jewel's DIN; its DOUT → the left jewel.
- **Power: the head's own 5 V, from a spare USB-A port on the bank.** The bank
  has five ports and the robot used two (USB-C 1 for the 20 V bus, USB-C 2 for
  the mini PC). The head's load:

  | | typical | peak |
  |---|---|---|
  | ESP32-CAM streaming over Wi-Fi, the OV5640 included | ~0.20–0.25 A | ~0.40 A (Wi-Fi bursts) |
  | The eyes, 14 LEDs at the 50 % cap | per expression | 0.45 A all white (0.84 A uncapped) |
  | 74AHCT125 | < 1 mA | |
  | **Total at 5 V** | ~0.5 A | **≤ 0.85 A, ~4.3 W** |

  A USB-A port on a station like this gives 5 V at 2.4–3 A (an estimate:
  read the bank's label), so it has ~3× margin. On 2 × 22 AWG, ~45 cm, the lead
  drops ~0.05 V at 0.85 A (~0.1 V with its plugs); the ESP32-CAM's AMS1117 needs
  ~4.4 V to make 3.3 V, so the board sees ≥ 4.85 V. Do not use a thin USB cable:
  28 AWG cores drop ~0.2 V. The 470 µF at the head board (6 cm of wire from
  the board's pins) carries the Wi-Fi bursts; the jewels keep their 1000 µF.
  Why this and not the others:
  - **The body's 5 V (the controller's MP1584)** fed the eyes until now, with
    the ESP32-S3: 0.95 A at worst on a module good for ~1.5 A. Adding the
    ESP32-CAM's 0.4 A takes it to ~1.35 A, and puts the camera's brown-outs
    on the rail of the board that keeps the robot upright. No.
  - **The mini PC's USB, through the MB**: a USB 2 port gives 0.5 A, a
    USB 3 one 0.9 A — less than the head's 0.85 A with margin, and it brings
    the MB into the head.
  - **A second small buck** off the 20 V bus would do, for one more part; it
    is the fallback if the bank's port misbehaves (below).
  - So the head is its own domain: **one 5 V source** (the bank's USB-A),
    nothing else tied to it. The MB is not in the head and the ESP32-CAM has
    no USB, so no VBUS can back-feed. Flash on the bench with the head lead
    unplugged, never with both connected. All the grounds meet in the bank;
    no data wire crosses between the domains any more.
  - The head is **not on the main switch**, like the mini PC: the bank's own
    button is its switch. Some banks turn a USB-A port off below ~50–100 mA;
    the ESP32-CAM on Wi-Fi draws more than that, but check it with the robot
    switched off.
  - The MP1584 now feeds only the ESP32-S3: ~0.5 A at worst.
- **Control: Wi-Fi.** The mini PC sends the ESP32-CAM what the eyes show as
  UDP on the robot's own network, the same way it talks to the ESP32-S3. The
  video already needs Wi-Fi, so it adds nothing; USB serial would need the
  MB in the head (no room, and a second 5 V source to keep apart). A few
  milliseconds of jitter is nothing for an eye. The message is the sandbox's
  Eyes panel (`__sim.eyes`, see [`05-simulator.md`](05-simulator.md#the-eyes-panel)):
  LED 0–13 (left eye 0–6, right 7–13), colour, intensity (a fraction of the
  firmware's 50 % cap), and an effect, which the firmware runs itself.
- **Level.** A WS2812B on 5 V wants a data high of ~3.5 V and the ESP32 gives
  3.3 V, hence the 74AHCT125.
- **Antenna.** The head is ABS and acrylic all round; the board's PCB
  antenna is at its left end, behind the face beside the left eye, ~10 mm
  ahead of the mini PC's front edge and level with its top (17 mm in the
  Pebble: closing the gap behind the pins cost 7).
  If the stream drops frames, the board's IPEX connector takes an external
  antenna (move its 0 Ω link), stuck flat under the top.
- **Sunglasses (optional).** The head can wear a pair of real adult
  sunglasses, assumed (an ESTIMATE, check a real pair) with a ~140 mm front,
  ~55 × 45 mm lenses, an ~18 mm bridge (lens centres ~73 mm apart), ~140 mm
  temples and a ~135–140 mm hinge span: the eyes are 0.5 mm inside the lenses'
  centres, and the bridge sits on the nose rest so the frame stands ~4 mm off
  the face. **They are loose.** The box is 124 mm wide, so at a 138 mm hinge
  span each temple runs past its side with ~7 mm of air and nothing grips
  the pair: only the nose rest carries it, and a nod can shake it off. A foam
  pad ~7 mm thick on each side, or a cord behind, holds them.
  The camera's lens is between the eyes, at their height, under the bridge:
  the bridge's bottom is ~13 mm above it, the nose rest 5 mm above it
  (outside a ~±21° vertical view), and the rims' inner edges, 6.5 mm to each
  side and 4–8 mm ahead, are ~37° off its axis, just outside a ~±35°
  horizontal view (checked with 2.5 mm rims; the OV5640's stock lens is
  similar, check yours: a pair with thicker rims or a narrower bridge will
  show at the image's sides). Check your pair: if its lens centres are not
  ~73 mm apart, the eyes stay: they have ~0.5 mm to move between the
  front posts and the ESP32-CAM.
- **Lost with the webcam: the microphone.** The webcam's mic was the robot's
  only one (the phone's left with the phone). The two cubes now have **no
  microphone and no speaker**. Follow-up, not designed: a USB mini mic on the
  mini PC's free USB-A port (through the rear opening), or an I²S MEMS mic.

### The eyes, plan B: a printed cup and diffuser

Designed on 2026-12-17, not printed. It fits all three versions, which share the
head. In the sandbox: Head tab, **Eye holders**, **Printed**, or `?eyes=printed`;
**Pull apart** slides the pieces out of the face.

| Piece, one per eye | Material | Size |
|---|---|---|
| Cup | black PETG | 28.8 mm outside, 24.4 inside, 14 deep; open back with a ledge for the LED board |
| Diffuser | translucent white PETG | 26 mm disc, 0.8 mm thick (0.6 and 1.2 to compare), with a short skirt |

- **How it goes together.** The LED board drops onto the ledge, LEDs to the
  front, wires out of the open back, with a dab of hot glue. The diffuser stands
  on a step inside the mouth. The cup's rim is glued to the back of the acrylic,
  which holds the diffuser in.
- **More air.** The diffuser sits 8.8 mm in front of the LEDs (calculated), more
  than the 7.5 mm between them. Behind the same 2 mm acrylic, a disc flush in the
  cap's mouth has about 6. More air blends the dots better.
- **More room.** It is 28.8 mm across against the taped cap's 30.4, so the gaps
  beside it grow from 0.55 and 0.8 mm to about 1.35 and 1.6. It is as deep as the
  cap with its foam.
- **About 1 g more per eye** than the taped cap. The model keeps the cap's mass.
- **What is not known.** How even the light really is: the sandbox draws it, it
  does not compute it. The 23 mm of the LED board is an estimate, and its solder
  pads must clear the ledge, which covers its outer 1.5 mm. Acrylic that lets
  20 % through leaves little light after a diffuser: try both together before
  settling the 50 % cap.

## The two cubes' neck: pan and tilt

Two servos, pan below tilt (2026-12-06; before, a tilt MG996R alone, standing
on the front wall). Why and how in
[`07-no-legs.md`](07-no-legs.md#the-neck-pan-and-tilt).

| Part | Qty | Mass | Role |
|---|---|---|---|
| MG90S micro servo, metal gears, 180° | 1 | 13 g | the pan: ~0.21 N·m at 6 V, ±90° at 1:1. The same part as the crossbar's |
| MG996R servo | 1 | 55 g | the tilt (already on the list): now lying on the turntable |
| 6803-2RS bearing, 17 × 26 × 5 mm | 1 | ~7 g (est.) | in the neck plate: takes the head's weight and every moment, so the pan servo only turns it |
| GT2 30T aluminium pulley, 6.35 mm bore, 6 mm belt | 1 | ~7 g (est.) | on the MG90S's horn, the way the arm servos' are |
| GT2 closed belt, 120 mm, 6 mm wide | 1 | ~2 g | 1:1 between the MG90S and the hub, 30 mm apart |
| Pan hub, printed (print service): a hollow spool for the 6803's 17 mm bore (13 mm through it), 30T GT2 teeth under the plate, a ~60 × 53 mm turntable on top with the slot the leads leave by and two lugs | 1 | ~12 g (est.) | turns the tilt servo and the head; the leads come up through it |
| 3 mm acrylic: the neck plate (51 × 93 mm, a 26 mm hole for the bearing) with a front and a right flange, and the pan servo's plate (39 × 47 mm, the MG90S's cut-out) | 1 set | ~25 g (est.) | cut with the module's panels: `cut/wheel-module-panels.*` has the flanges' holes |
| M3 standoffs, 25 mm | 3 | ~2 g each | hang the servo plate under the neck plate |
| M3 screws and nuts, M2 for the MG90S's ears | — | — | |

- **Mass.** 0.053 kg goes into the module (MG90S, pulley, belt, bearing,
  plates), 0.070 kg turns with the pan (the MG996R and the hub). Each
  ballast stack grew 15 g for it (0.165 → 0.180 kg; 0.195 now, with the
  project-box head) to keep the centre of mass where it was (see 07).
- **Wiring.** The pan servo's lead plugs into the controller's fifth servo
  header (LEDC PWM on the ESP32-S3), beside the tilt's; both take the 6 V
  rail. The tilt servo's lead, the mini PC's USB-C and the head's 5 V lead
  come up through the hub's 13 mm bore, so a pan twists them along the axis;
  ~80 mm of slack below the hub takes the twist.

### The two cubes' servo rail: 6 V from the XL4016

Five servos share it now (shoulder, elbow, crossbar, pan, tilt). Currents at
6 V, **estimates** from listings; measure a stall on the bench:

| Servo | holding / moving | stall |
|---|---|---|
| Shoulder, DS3218MG | ~0.3–1 A | ~3 A |
| Elbow, DS3218MG | ~0.3–1 A | ~3 A |
| Neck tilt, MG996R | ~0.2–0.5 A | ~2.5 A |
| Neck pan, MG90S | ~0.1–0.3 A | ~0.7 A |
| Crossbar, MG90S | ~0.1–0.3 A | ~0.7 A |
| **Total** | **~1–3 A** | **~10 A**, all five at once |

The XL4016 is sold as an 8 A module, ~5 A continuous without a fan (an
estimate: the listing's numbers are for its peak). Gestures and the arms
together stay inside ~3 A; the worst real case, both arm servos stalled on
a load while the head moves, is ~7 A for a moment, inside the 8 A peak and
carried by the rail's two 2200 µF capacitors. All five stalled at once (~10 A)
would trip it: that is a jammed robot, and the converter's current limit is
the fuse. The pan adds 0.7 A to that worst case and ~0.1–0.3 A in use. On
the 20 V side, ~3 A at 6 V is ~1 A, against the line's 5 A fuse.

## The robot in one diagram

```
                       ┌────────────── head (neck_tilt) ──────────────┐
                       │  phone (face)        mini PC stick (Laika)   │
                       └──────────────────────────┬───────────────────┘
                                                  │ USB data + 5 V
 ┌──────────────────────── chassis ───────────────┴──────────────────────┐
 │ power bank ──C1──▶ PD trigger 20 V ─┬──▶ CNC Shield V3 (2 × A4988)    │
 │            ──C2──▶ mini PC          └──▶ 6 V / 20 A converter ──▶ PCA9685 ──▶ 5 servos
 │            ──A ──▶ phone                                                │
 │ Arduino UNO ◀── I²C ── MPU-6050                                         │
 └────────┬───────────────────────────────────────────────┬───────────────┘
      hip servo                                        hip servo
      thigh (knee servo at the bottom)                 thigh
      shin: NEMA 17 ──GT2 3:1──▶ 5 mm axle ──▶ 130 mm RC wheel      (mirrored)
```

## Bill of materials

Everything below is either **in hand** or one line on the shopping list.

### In hand

| Part | Role |
|---|---|
| Arduino UNO R3 (CH340) | low-level: balance loop, step pulses, servo setpoints |
| USB-C PD trigger, ZY12PDN / IP2721, set to 20 V | makes the bank give 20 V instead of 5 V |
| Mini PC stick, ASAWAKA/Aitek 8000 | the brain — see below |
| Power bank, Peining 1067 | the battery — see below |
| Redmi Note 9 | the wheel-legged model's face; the two cubes have LED eyes (above) |

### To buy

| # | Part | Qty | Why this and not something else |
|---|---|---|---|
| 1 | NEMA 17 stepper, 4.2 kg·cm, 1.4 A, 40 mm, with CNC Shield V3 + A4988 kit | 2 motors, 1 shield | the shield plugs straight onto the UNO: no H-bridge, no encoder, 22 fewer wires |
| 2 | GT2 3:1 reduction kit: 20T + 60T pulleys, **280 mm** belt | 2 | multiplies torque ×3 and has **no backlash** — the thing that makes a stepper balancer stand still |
| 3 | 1/10 RC monster-truck wheels, 130 mm, 12 mm hex | 1 set of 4 (2 spare) | in stock, soft and grippy, 200 g |
| 4 | 12 mm hex adapter, 5 mm bore + 5 mm steel axle + 625ZZ bearings | 2 + 1 + 4 | the wheel's dead axle; the kit's 6 mm coupler fits nothing here |
| 5 | DS3235 / RDS3235 35 kg·cm servo, 25T | 5 | one part number for hips, knees and neck; the neck one doubles as the spare |
| 6 | Servo U-bracket + rear bearing kit, 25T | 4 | the hip and knee pivots, without designing a pivot |
| 7 | PCA9685 16-channel servo board | 1 | the UNO's timers are spoken for by the step pulses |
| 8 | MPU-6050 (GY-521) | 2 | the spare costs less than a week of waiting |
| 9 | 20 V → 6 V, 20 A shielded converter | 1 | the only converter in the robot |
| 10 | 2200 µF, 35 V electrolytics | kit of 10 | two on the 20 V stepper bus, two on the servo rail — **not optional** |
| 11 | Laser-cut 3 mm aluminium plates | 13 | 5 chassis, 4 thigh, 4 shin — see *Structure*; the chassis top is a plastic plate (acrylic or printed) so the mini PC's Wi-Fi gets out |
| 12 | Hardware bag: M3/M4 bolts + nylocks, 4 servo extension leads, rocker switch, inline fuse holder + 5 A fuse, foam tape | 1 | nothing works without it, and none of it is on any other line |

Dropped from the earlier list, on purpose:

- **The 12 V / 10 A converter.** Nothing needs 12 V. The steppers run better on
  20 V and the mini PC has its own bank port.
- **The 90° NEMA 17 bracket.** The motor bolts through the shin plate on its
  own 31 mm pattern.
- **The 6 mm shaft coupler.** There is no motor shaft to couple to a wheel; the
  belt does that.
- **The 25 V capacitor kit.** 25 V on a 20 V bus with regenerating steppers is
  not a margin. The 35 V kit covers both rails.

## Structure

Fourteen plates of **3 mm aluminium** and one of plastic, laser cut from one
DXF, tab-and-slot with M3 hardware. One material and one order; the first mock-up can be the same
file cut in 6 mm MDF, but the legs should never be MDF — a pivot in MDF wallows
in a day, and 3.2 kg hangs on each knee.

| Plate | Qty | Size | Carries |
|---|---|---|---|
| Chassis floor | 1 | 85 × 96 mm | the 40 mm compartment: UNO + shield flat, PCA9685 and converter on edge |
| Chassis shelf | 1 | 79 × 90 mm | the power bank stands on it, on end; the IMU on foam tape beside the mini PC |
| Chassis top | 1 | 85 × 96 mm, **plastic** | neck servo; plastic because the mini PC's antenna is inside the box |
| Chassis sides | 2 | 85 × 210 mm | hip servo in a U-bracket **outside** each side — the cabin is only 24 mm wider than the bank |
| Chassis front / rear | 2 | 96 × 210 mm | rear vented; front vented below and a window above for the bank's flashlight and display |
| Thigh | 4 (2 per leg) | 40 × 150 mm, pivots 120.8 mm apart | hip horn at the top, knee U-bracket at the bottom |
| Shin | 4 (2 per leg) | 36 × 160 mm, pivots 130.1 mm apart, 22 mm apart | NEMA 17 on the inner plate (31 mm pattern, 22 mm boss hole), 625ZZ seat (16 mm) at the axle |

The hole patterns for the servo brackets and the hex adapter depend on the
parts in hand, which is why **the DXF is not in the repo yet**: it gets drawn
once the bracket kit and a servo are on the bench and can be measured. That is
the one gap this document leaves open — see [`06-roadmap.md`](06-roadmap.md).

Joint construction, the same at all four leg joints: the servo sits in an
aluminium U-bracket with a bearing bracket on its back, the driven plate bolts
to the horn disc, the other plate to the bearing side. No custom pivots, no
pins. The neck is the fifth servo, standing on end on the chassis top plate
with its shaft 30 mm up; the head is a hood, open at the bottom, that drops
over it and pivots around it, so the neck is 16 mm of daylight, not a stem.

## Drive

### The decision

**Two NEMA 17 steppers through a 3:1 GT2 belt, driven open loop by A4988s on a
CNC Shield V3, from the 20 V bus.** This replaces the earlier gearmotor-plus-
encoder plan.

What it buys, in order of importance:

- **No backlash.** A geared DC motor has 1–2° of lash that shows up as a
  limit-cycle twitch at rest. A toothed belt has none. Every stepper balancer
  (B-Robot, YABR) stands dead still for this reason.
- **No encoders, no H-bridge, no wiring.** The shield plugs onto the UNO; the
  motors plug into the shield. Position is the step count.
- **In stock, cheap, and the same parts every 3D printer uses.**

What it costs, and the design accepts:

- **A torque ceiling that falls with speed.** A 4.2 kg·cm motor holds 0.41 N·m
  at rest; at 20 V it keeps most of that to ~250 rpm and then loses it roughly
  as 1/speed. Through the belt that is **≈0.9 N·m usable at the wheel below
  8.7 rad/s** (0.57 m/s), then falling. The robot needs 0.42 N·m per wheel to
  hold a 16° lean — a 2× margin at low speed, and none at all at 1 m/s. **This
  is a 0.5 m/s robot.** The sandbox models the curve and refuses to ask for
  more; see [`05-simulator.md`](05-simulator.md).
- **Losing steps is silent.** A stepper asked for more than it has does not
  slow down, it loses sync, and the step count (the only odometry) is then
  wrong. The HUD's *stepper stall* readout is the share of time the sandbox
  would have been there.
- **~18 W standing still.** Two motors held at 1.4 A dissipate their I²R whether
  moving or not. Runtime is paid for position-without-feedback.
- **Vibration.** Steppers at low microstepping buzz, and the IMU sits in the
  same box. Run 1/8 microstepping, mount the GY-521 on foam tape, and if the
  accelerometer is still noisy the drop-in fix is a TMC2209 in each A4988 socket
  — quieter, cooler, 2 A, and it can report a stall. Not on the list until
  needed.

Sizing, for the record: at 16° lean and 4.25 kg the wheels must push
`m·g·tan θ = 12.0 N`; at r = 0.065 m that is 0.78 N·m total, **0.39 N·m per
wheel**. The 8° ramp needs 0.20 N·m per wheel. Impact recovery wants 2× —
which is exactly the ceiling, so shoves are where this drive runs out first.

### Geometry

The motor sits at the **knee end** of the shin, 32 mm below the knee pivot,
bolted to the inner face of the inner shin plate with its shaft through the
plate, and a 280 mm GT2 loop runs the 98 mm down the shin to the axle pulley
(centre distance 98 mm, which is what sets the belt length — the kit's 200 mm
belt is too short for it). The pulleys run between the two shin plates, 22 mm
apart. Nothing but the axle and its bearings sits beside the wheel, which is
the clean Beni silhouette; the body hangs inboard of the leg, tucked under the
hip and clear of the hip servo over the whole hip range: motor centres 148 mm
apart, 137 mm off the ground standing. The half kilo of motor rides 40 mm
higher than it did at the wheel end, which slows the pendulum a little.

| | |
|---|---|
| motor, in the shin frame | `(0.0313, ∓0.042, −0.0628)` — `motor_*_link` |
| axle, in the shin frame | `(0.058, ±0.035, −0.1165)` — the wheel joint |
| wheel centre from the robot's centreline | 175 mm, **track 350 mm** |

### Firmware notes that follow from the shield

- **Pins.** CNC Shield V3 fixes them: X step/dir on D2/D5, Y on D3/D6, enable on
  D8, I²C on A4/A5. D2 and D3 are the UNO's only external interrupts, so the
  MPU-6050's INT line is **not used**: poll the DMP FIFO at 100 Hz, read the raw
  gyro between polls. A0–A3 are free (the shield only breaks them out).
- **Microstepping 1/8** (MS1 + MS2 jumpers): 1600 steps per motor revolution.
  At the 20 rad/s wheel ceiling that is 9.5 kHz per motor, 19 kHz for both,
  which a timer ISR on a 16 MHz AVR handles — B-Robot's does exactly this.
  `AccelStepper` does not reach it; do not start there.
- **Current.** Set each A4988's Vref for 1.2–1.4 A. They will want the kit's
  heatsinks and a breath of airflow through the rear vents.
- **The controller output is acceleration, not speed.** A stepper is a stiff
  velocity source, so a loop whose output is a wheel speed bangs between the
  torque limits. Integrate the PD output into a step rate with a ceiling on how
  fast it may change. See [`05-simulator.md`](05-simulator.md).

## Wheels

1/10-scale RC monster-truck wheels: **130 mm diameter, 60 mm wide**, soft
rubber on a foam insert, 12 mm hex hub, about 200 g each (the listing's figure
— weigh them). They are in stock everywhere, and the hex is a standard that a
cheap adapter turns into a 5 mm shaft.

Each wheel sits outboard of the shin on a **5 mm steel dead axle** running in a
625ZZ bearing in each shin plate; the 60T pulley is grub-screwed to the axle
between the plates, the hex adapter outside the outer plate, the wheel on the
hex. Three parts, all catalogue.

Consequences of 130 mm instead of the design's 179 mm:

- **The whole chain closes on 0.065 m.** `base_link` is now 0.3815 m up, the
  head tops out at 0.600 m, and `check-urdf.mjs` enforces the new identity.
- **Less torque needed, more wheel speed needed**, for the same ground speed.
  With a torque-limited drive that trade is the right way round.
- **A 30 mm step is now half a wheel radius.** Step climbing gets worse; the
  obstacle course will say by how much.
- **Soft tyres squash.** Under 2.3 kg per wheel the foam compresses a few
  millimetres, so the rolling radius is a little under 65 mm and varies with
  load. Firmer inserts if odometry drifts.
- **60 mm wide tyres scrub** when turning in place. Turn slowly.

## Servos

**Five DS3235 / RDS3235-class 35 kg·cm metal-gear servos, 25T output**, one part
number for everything that bends: both hips, both knees and the neck. The neck
needs a tenth of it (0.33 N·m at full tilt), and the point is that the neck
servo is then a spare for a leg.

The rating is at 7.4 V. **On the 6 V rail they are ~30 kg·cm = 2.9 N·m**, and
that is the number in the URDF. The static knee load, measured in the sandbox
from the lever between knee and contact patch, is **1.3 N·m standing and
2.3–2.6 N·m in a crouch** — at the 0.30 m stance the knee servo would sit at
80 % of stall just holding the robot up. That is why there is a spring.

### Knee springs

Beni (Mondo Robotics' wheel-legged camera robot, whose MuJoCo model is
public) carries a passive spring across each knee so the motor pays for
motion, not for holding the crouch. The same here: **one extension spring per
knee**, between a post on the thigh plate and a post on the shin plate,
modelled in the URDF (Gazebo per-joint tags, read by the sandbox and the
training environment) as

```
tau = 0.75 N·m/rad × (1.73 rad − knee angle)
```

i.e. a preloaded spring: 1.3 N·m at the zero pose rising to 2.6 N·m fully
folded, which cancels the static load to within 0.3 N·m over the whole range.
With a 40 mm moment arm that is about 32 N of preload and 470 N/m of rate —
a 1.2 mm wire, 10 mm OD, 50–60 mm extension spring from the hardware store, two
M3 posts, and the knee servo runs cool. Tune the preload with the post
positions once the legs exist; the number in the URDF is the target.

Stall is 3–4 A each, so five of them hitting an endstop together is up to 20 A.
That sizes the converter and the capacitors, below.

**No position feedback in v1.** The hip and knee angles the firmware uses are
the ones it commanded. The legs are held at a fixed ride height almost all the
time, so the rates the odometry needs are zero almost all the time, and the
error during a height change is a transient. The pot-wiper hack (one wire from
each servo's potentiometer to A0–A3) is the upgrade if station keeping ever
needs it; it is forty minutes and four solder joints, not a part.

## Computing and sensing

| Part | Role | Mass |
|---|---|---|
| Mini PC stick | high-level computer — where Laika runs | 0.200 kg (est.) |
| Arduino UNO + CNC Shield V3 | low-level: balance loop, step pulses, servo setpoints | 0.030 kg + shield |
| MPU-6050 (GY-521) | **the IMU** — pitch and pitch rate | 0.003 kg |
| PCA9685 | 16-channel servo PWM over I²C, 6 V power terminal | — |
| Redmi Note 9 | the wheel-legged model's face: screen = eyes, front camera = vision, gyro = the head's IMU | 0.199 kg |

### Mini PC stick — in hand

ASAWAKA (Aitek) model 8000 (AMP-8000): Intel Celeron **J4105**, 4 cores, 10 W
TDP, 8 GB LPDDR4 (the maximum), 128 GB eMMC, **passively cooled**, 128 × 51 ×
13 mm. It shipped with Windows 11 Pro and **runs Linux now**.

- **Power it from the bank's second USB-C port.** Check the label on its
  adapter: if it takes 5 V, a plain cable does it; if it takes 12 V, a second
  ZY12PDN set to 12 V on that port does it. Either way nothing it draws passes
  through the motor bus.
- **In the cabin, not the head.** It stands upright, glued to the front face
  of the power bank (the two are the same kind of slab), centred, from the
  bank's bottom edge up (`mini_pc_mount` at `(0.0185, 0, −0.009)` in
  `base_link`); its top stops 11 mm under the bank's flashlight, so the
  flashlight and display stay clear. Three reasons, in order: a passively cooled 10 W part should
  not share a closed box with the phone's battery; its two cables (USB-C from
  the bank, USB to the Arduino) then never cross the tilting neck; and the
  head drops from 0.59 kg to 0.32 kg, so the neck servo swings half the
  inertia. Beni keeps every electronic part in its base for the same reasons.
  The cost is Wi-Fi inside an aluminium box: the chassis **top plate is
  plastic** (acrylic or printed) so the stick's internal antenna sees the
  room, and the front plate is vented like the rear. Test the stick inside a
  biscuit tin with a plastic lid before cutting the plates.
- **Thermals.** 10 W with no fan, now against a vented plate with the cabin's
  air around it. Measure the package temperature under a sustained load before
  the enclosure is final.
- The URDF's 0.200 kg is an estimate from the size; the listing's "1 kg" is a
  shipping weight. **Weigh it.**

### IMU — MPU-6050 on a GY-521, chassis floor

Six axes are enough: gravity is an absolute pitch reference, and this robot has
no yaw control for a magnetometer to help. The on-chip DMP does the fusion and
hands the Arduino a quaternion at up to 200 Hz, good to about ±0.5° of pitch.

- **Polled, not interrupt-driven**, because the shield owns D2 and D3. DMP
  FIFO at 100 Hz for the P term, raw gyro at ~500 Hz for the D term.
- **On the chassis, never the head**: `neck_tilt` would inject head motion
  straight into the balance estimate. The head has its own gyro anyway — the
  phone's, which Beni's policy also reads from its gimbal — and the trained
  controller in `ml/` takes both.
- **On foam tape**, because the steppers vibrate the floor it sits on.
- Axes aligned with `base_link` (`imu_link` at `(0.0185, 0.034, −0.0555)`, on the shelf beside the mini PC), so
  no rotation in firmware.

### The Arduino's job, and only its job

Everything with a deadline: the balance cascade, the two step pulse trains, the
servo setpoints over I²C. It is powered over USB from the mini PC — the same
cable carries setpoints down and telemetry up, and there is no separate 5 V
rail to build. Laika, on the mini PC, commands velocity and posture; it never
closes the balance loop.

## Power

### Power bank — in hand

Peining 1067 / WUP-1067: **60 Ah / 222 Wh** claimed, **100 W** out, **five
ports** (USB-C and USB-A), takes AC in directly. Neither its dimensions nor its
weight are published. Measured against an iPhone 14 Pro it is **148 mm tall
and 72 mm wide**; the URDF's 48 mm depth and **1.100 kg are unverified**. It
stands on end in the cabin, and its **flashlight is in the centre of the upper
half of the front face**, which is why the mini PC glued to that face stops
11 mm below it and the front plate has a window there.

⚠️ **Weigh it.** A genuine 222 Wh Li-ion pack cannot weigh much under 1.3 kg. At
600 g it is a ~100 Wh pack and the runtime halves. It is the largest unverified
number in the mass budget, though it barely moves the balance point (15 mm off
centre): 1.1 → 1.6 kg takes the static trim from 3.4° to 3.6°.

⚠️ **Shared power.** "100 W" is almost always the total across ports, split
when two are in use (typically 65 + 30). The robot bus may see 65 W with the
mini PC plugged in. Budget below assumes that.

### Architecture — three ports, one converter

```
port C1 ──▶ ZY12PDN @ 20 V ──┬──▶ CNC Shield V3 VMOT  (steppers, ~20 W idle, ~40 W driving)
                             └──▶ 20 V → 6 V / 20 A   ──▶ PCA9685 V+ (servos, ~5 W avg, 20 A stall)
port C2 ──▶ mini PC (5 V cable, or a second ZY12PDN @ 12 V — check its adapter)
port A  ──▶ phone
mini PC USB ──▶ Arduino UNO (5 V logic) ──▶ PCA9685 VCC, MPU-6050
```

The rules this layout keeps, with fewer parts than before:

- **The computer never shares a converter with an actuator.** It has its own
  bank port. A servo stall cannot reboot it; a reboot mid-balance is a fall.
- **Steppers on the raw 20 V bus.** A4988s take up to 35 V, and stepper torque
  at speed is proportional to bus voltage. A 12 V stage would have cost a third
  of the torque for the privilege of one more box.
- **The servo rail is sized for stall, not average.** 20 A, with two 2200 µF
  capacitors at the PCA9685's power terminal.
- **Bulk capacitance on the 20 V bus too.** Decelerating steppers push current
  back toward the supply, and a PD bank does not sink current — it trips. Two
  2200 µF / 35 V at the shield's VMOT terminal. If the bank still resets under
  hard braking, a Schottky diode in series on the 20 V line is the next step.
- **A switch and a fuse on the 20 V line**, before anything else. A 4.6 kg
  machine that will fall over many times during tuning needs a way to be made
  safe with one hand.
- **The 6 V converter must accept 20 V in.** The "12 V / 24 V" listings usually
  take 9–36 V; confirm before buying.

Runtime at a nominal 45 W balancing in place (steppers 18 W, mini PC 12 W,
servos 5 W, phone 5 W, losses) from 222 Wh × 0.8 usable: **≈3.5 h**, nearer 3 h
with the drive working. Halve both if the capacity turns out to be overstated.

## Mass budget

```
0.850 kg  chassis structure, hip servos, boards, converter   estimate (0.099 m² of 3 mm plate)
1.100 kg  power bank                                         ← unverified; could be 1.3–1.6
0.560 kg  drive motors (2 × 0.280)                           catalogue
0.400 kg  wheels (2 × 0.200)                                 listing
0.720 kg  legs (2 × 0.170 thigh + 2 × 0.190 shin)            estimate, incl. knee servos, belts, bearings
0.329 kg  head assembly (0.130 hood + 0.199 phone); the 0.200 kg mini PC is in the cabin
0.030 kg  Arduino
0.003 kg  IMU
────────
4.263 kg  total
```

320 g under the gearmotor design's total, all of it plate area the smaller
cabin no longer has. What moved is *where* it sits — the motors are now at the
knees, and in the sandbox's 0.30 m stance they ride **72 mm above the axle and
66 mm behind it**; the whole centre of mass is then **180 mm above the axle**
and, once the hip posture trim (≈12°) has done its job, within 3 mm of being
over it. See [`02-kinematics.md`](02-kinematics.md).

- **63 %** of the mass is above the hip — a pendulum, not a cart.
- **24 %** is the battery, the only large off-centre mass. Moving it forward is
  still the cheapest way to change the trim.
- **Legs, motors and wheels: 1.68 kg**, 37 %, all low. It costs the balance loop
  almost nothing and the knee servos nothing at all — the motor hangs below the
  knee.
