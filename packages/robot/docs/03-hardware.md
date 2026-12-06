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

## The two cubes' face: two LED eyes and a webcam

| Part | Qty | Mass | Role |
|---|---|---|---|
| WS2812B "Jewel" board, 7 LEDs (5050: one in the centre, six round it), round PCB 23 mm | 2 | ~1.5 g each (est.) | the light of the eyes |
| Standard PET soda-bottle cap (~30 mm outside, ~26 mm inside, ~13 mm deep), a 3 mm hole drilled in its top for the wires, wrapped in black electrical tape | 2 | ~2 g each, ~3 g with tape and glue (est.) | the light shroud: keeps each eye's light off the webcam and out of the other eye; the jewel is hot-glued inside its closed top, so the LEDs sit ~12 mm behind the face |
| Black electrical tape, hot glue | — | — | the tape round each cap so no light leaks through its plastic; the glue holds the jewel in the cap |
| Double-sided foam tape, a ring on each cap's rim | 2 | — | the gasket: sticks the cap's mouth to the back of the acrylic and seals it |
| Baking paper, a 26 mm disc in each cap's mouth (or the face's acrylic sanded on its back there) | 2 | — | the diffuser: blends the 7 dots into one soft 26 mm disc |
| A cheap 1080p UVC webcam with a mic, case removed: its bare board (~55 × 25 × 15 mm with the lens; **estimate, measure the board**), with 2 standoffs; about R$ 36 | 1 | ~12 g (est.) | vision and hearing; its lens below the eyes |
| 74AHCT125 level shifter | 1 | — | the ESP32's 3.3 V data at 5 V |
| 330 Ω resistor, 1000 µF (≥ 6.3 V) capacitor | 1 each | — | in series on the data line; across 5 V at the first jewel |
| 3-core cable, ~45 cm to the head, ~12 cm between jewels | — | — | 5 V, GND, data |
| Hemispherical rubber bumper, 10 mm, self-adhesive (or a printed bump) | 1 | ~1 g | the nose rest: glued between the eyes, it carries the sunglasses' bridge |
| 3 × 3 mm acrylic strips, ~80 mm long (offcuts of the head's sheet) | 4 | ~1 g each | two along each side wall, 6 mm apart: the grooves the sunglasses' temples lie in |
| **Optional:** a pair of children's sunglasses, typical kids' size (front ~120 mm, lenses ~46 × 38 mm, bridge ~15 mm, temples ~120 mm, hinge span ~115–120 mm; **an estimate: measure the pair you buy**) | 1 | ~20 g | a face accessory: the head is shaped to wear them |

- **No hole in the face.** The eyes sit behind the 2 mm smoked acrylic, ~12 mm
  back, each glued inside the top of its bottle cap; the face has holes only for the
  webcam's lens and mic. The smoked acrylic (~20 % transmission) eats about
  half of the eye's light, hence the 50 % cap below.
- **Wiring.** One ESP32-S3 GPIO → 74AHCT125 (on the controller's perfboard)
  → 330 Ω → up through the neck with 5 V and GND, in through the head's
  second back grommet → the right jewel's DIN; its DOUT → the left jewel.
- **Power.** The 5 V comes from the controller's MP1584, which already makes
  the ESP32's 5 V from the 20 V bus; no new converter. The firmware caps
  brightness at ~50 %: 14 LEDs × 60 mA × 0.5 ≈ 0.42 A, budgeted as **0.45 A**
  at worst (0.84 A uncapped). With the ESP32's Wi-Fi peaks (~0.5 A) that is
  ~0.95 A. The small module should hold ~1.5 A continuously — an estimate, so
  check its temperature with every LED white. The servos' 6 V rail is too high for a
  WS2812B.
- **Level.** A WS2812B on 5 V wants a data high of ~3.5 V and the ESP32 gives
  3.3 V, hence the 74AHCT125.
- **Webcam.** Any cheap 1080p UVC webcam with a built-in mic: take off its
  plastic case and keep only the bare board, with its cable shortened (or a
  short USB lead). USB to the mini PC, which powers it; no driver, it is UVC.
  The board sits behind the face, centred below the eyes, its lens through an
  ~8 mm hole and its mic under a ~2 mm one 20 mm to the right. The size is an
  ESTIMATE (55 × 25 × 15 mm, ~12 g): measure the board you get and move the
  holes. Nothing stands in its view: the face is flat and the eyes glow
  through it, 30 mm to each side and 28 mm above its axis, with the taped caps
  keeping their light out of its board.
- **Sunglasses (optional).** The head is shaped to wear a pair of real kids'
  sunglasses: the eyes are at the lenses' centres (61 mm apart), the bridge
  sits on the nose rest so the frame stands ~4 mm off the face, the temples
  lie in the side grooves and their tips hook down behind the back wall. The
  webcam's lens is 28 mm below the eyes, in the open gap under the bridge:
  right above the lens there is nothing but that gap, and the frame's lower
  rims, ~5 mm higher and 12 mm or more to the side where they come lowest,
  stay outside a cheap webcam's ~±21° × ±35° view (~7 mm clear at its
  corners). Kids' size because it fits a 118 mm head; an
  adult pair (~140 mm front, ~70 mm between lens centres) would need the head
  ~20 mm wider and the eyes 10 mm further apart, for no gain inside. Check your pair: if its lens
  centres are not ~61 mm apart, move the eyes (two numbers in the URDF).
- **Microphone.** The webcam's mic is the robot's microphone; the phone's
  mics left with the phone.
- **Still missing:** the phone's speaker. The two cubes have no voice until a
  part is chosen for it.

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

ASAWAKA (Aitek) model 8000: Intel Celeron **J4105**, 4 cores, 10 W TDP, 8 GB
LPDDR4 (the maximum), 128 GB eMMC, **passively cooled**, 100 × 50 × 20 mm. It
shipped with Windows 11 Pro and **runs Linux now**.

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
