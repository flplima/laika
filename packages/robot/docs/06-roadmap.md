# 06 · Roadmap

What stands between a URDF that balances in Rapier and a robot that balances on
a floor. Ordered by what blocks what.

## Decided

The parts list is the design. Everything below is in
[`03-hardware.md`](03-hardware.md) with the reasoning; the shopping list
mirrors it line for line.

| Question | Decision | In the model as |
|---|---|---|
| **Drive** | 2 × NEMA 17, 3:1 GT2 belt, A4988 on a CNC Shield V3, 20 V, open loop | `motor_*_link` on the shin; `<limit effort="0.9" velocity="20"/>` plus the torque curve in the sandbox |
| **Wheels** | 130 mm RC monster-truck on a 5 mm dead axle, 350 mm track | r = 0.065, `base_link` at 0.3815 |
| **Servos** | five of one 35 kg·cm part, 6 V, no feedback | `effort="2.9"` everywhere |
| **IMU** | MPU-6050 on the chassis floor, polled | `imu_link` |
| **Power** | bank port 1 → 20 V → steppers + one 6 V/20 A converter; port 2 → mini PC; USB-A → phone | the anatomy inspector's power edges |
| **Structure** | 14 plates of 3 mm aluminium, laser cut; servo bracket kits for the pivots | the plate list in `03-hardware.md` |
| **Knee springs** | one preloaded extension spring per knee, carrying the static load | the Gazebo spring tags in the URDF |
| **Controller** | the PID cascade on the Arduino first; a trained policy (`ml/`) as the second controller once the body exists | both in the sandbox, switchable |
| **Brain OS** | Linux on the mini PC stick | done |
| **Two cubes' head** (2026-12-06) | an ESP32-CAM + OV5640 (a ~R$ 115 kit) is the camera and the eyes' driver; its 5 V from a spare bank USB-A port; Wi-Fi to the mini PC for both | `esp32cam_link`, `ov5640_link`, `head_board_link`; see [`03-hardware.md`](03-hardware.md#the-two-cubes-face-two-led-eyes-and-an-esp32-cam) |
| **Two cubes' head shell** (2026-12-19) | a single sheet of 2 mm smoked acrylic bent in a U (`108 × 136 × 90 mm`, R10 bends) closed by matte-black 2 mm side/rear infill trim plates around two straight HP DHS-2111 2.0 speakers projecting 14.5 mm per side like ears, with the mini PC stick resting on top of both speakers under 25 roof vents | `head_link`, `speaker_*_link`; see [`03-hardware.md`](03-hardware.md#the-two-cubes-head-bent-smoked-acrylic--hp-dhs-2111-ears) |

## Before ordering

- **Check the mini PC's adapter label.** 5 V means a plain USB-C cable from
  the bank; 12 V means a second ZY12PDN. Either is fine; one is on the list and
  the other is not.
- **Confirm the 6 V converter accepts 20 V in.** The "12 V / 24 V" listings
  usually take 9–36 V. Read the range before buying.

## Still to verify on the bench

- **Weigh the power bank.** A real 222 Wh pack is ≥ 1.3 kg. Lighter means the
  capacity is overstated and the runtime halves. Total mass drives every torque
  number, and the drive has 2× margin, not 3×.
- **Weigh the steppers, the wheels and the mini PC.** All three are catalogue
  or listing figures in the URDF.
- **Thermals in the head.** A passively-cooled 10 W part in a closed ABS
  box with the eyes' LEDs. ABS softens at ~95 °C and creeps under load well
  below that: measure the lid under the mini PC, the bolt plate and the vents' air under
  load. 25 holes of 6 mm on top (7 cm²) and the rear opening may not be enough.
- **The servo rail under stall**, and the bank's behaviour when the robot
  brakes hard: a PD bank that sees reverse current trips. Two 2200 µF on each
  rail first; a Schottky in series on the 20 V line if it still resets.
- **Multi-port power sharing.** With the mini PC on port 2 the robot bus may
  get 65 W, not 100. Measure what the bank actually delivers with both in use.

## The bent-acrylic head: build order

The head is a bent 2 mm smoked acrylic U-shell around two intact HP DHS-2111
ear speakers (2026-12-19). In this order, so each step is checked before the
next cut:

1. **Measure and weigh the speakers and mini PC:** confirm the HP DHS-2111
   satellites (`64 × 55 × 78 mm`, ~270 g/pair), Aitek AMP-8000 (`128 × 51 ×
   13 mm`), ESP32-CAM and taped bottle caps. Update `sim/js/box-head.js` and
   `two_cube_robot.urdf` if any dimension differs, then run `npm test`.
2. **Cut and heat-bend the 2 mm smoked acrylic** into a 136 mm wide U-shell
   (90 mm tall front visor, 108 mm deep roof, R10 bends over a 20 mm pipe).
   Drill the single 9 mm camera hole in the front visor and the 25 × 6 mm top
   vents over the mini PC.
3. **Prepare the 3 mm base floor:** drill the four M3 holes, bolt the
   40 × 56 × 2 mm aluminium plate and neck U-bracket, and stick the head board
   on the bolt plate in the central channel.
4. **Mount the eyes, camera, ears and infill trim:** stick the matte-black inner
   mask, OV5640, ESP32-CAM and taped eye caps behind the visor; set both
   HP DHS-2111 satellites straight (`0°` yaw) on 2.6 mm pads on the base floor
   projecting 14.5 mm per side, and close the side/rear gaps with 2 mm
   matte-black infill trim plates (leaving the `92 × 17 mm` rear port window
   and `18 × 15 mm` bottom 5 V notch).
5. **Seat the mini PC on top** of both ear speakers on 1 mm foam strips, plug
   in the shortened P2 and USB-A speaker leads and the head wiring, and light
   the eyes on the bench.
6. **Mount on the neck:** bolt the U-bracket to the tilt servo, route the
   mini PC USB-C and head 5 V leads through the pan hub, verify pan/tilt range
   and test adult sunglasses resting on the nose rest and ear speakers.

## Later: v2, legs under the two cubes

A future upgrade, drawn and simulated on 2026-12-17
([the design](07-no-legs.md#v2-legs-under-the-two-cubes-2026-12-17), the sandbox's
`?body=v2`). Nothing of it is bought or cut. It starts **after the wheeled
robot balances on a real floor**, because it reuses its motors, wheels,
controller and loop, and a fall from twice the height costs more.

To prove first, cheapest first. Any one of these can stop the project:

1. **One servo.** Buy one 35 kg·cm servo, clamp a 100 mm arm on it, run it at
   6 V and hang 1.9 kg (1.9 N·m, one leg's worth) for ten seconds, then 2.9 kg.
   Note its current, its temperature and its play. The design assumes 2.9 N·m
   at stall, which is a datasheet's word.
2. **The spring.** Pull the bought one with a luggage scale from 97 to 128 mm:
   about 37 to 88 N. If it is off, change the post's place, not the plates.
3. **One whole leg on the bench**, with the motor, belt and cables: fold it
   over its whole range by hand, then 200 times by servo with 2.4 kg on it. Look
   for play, rubbing cables and the push rod's ball ends.
4. **Play at the axle.** Hold the hip, push the wheel fore and aft, measure.
   The model has none, so any number here is news. Past ~2 mm, simulate it
   before building the second leg.
5. **The stepper's odometry on a moving shin**, on the wheeled robot's firmware,
   with the leg's commanded rates subtracted.

Then, in order:

1. Weigh every leg part, correct the URDF, rerun the sandbox.
2. Draw and cut the eight leg plates, the hip plates and the new side walls and
   floor. (The cut files in `cut/` are the wheeled robot's.)
3. Build a stand that holds the module with the wheels off the floor. It needs
   one every time it is switched off.
4. Second leg, second XL4016, the ninth servo's MCPWM channel.
5. First balance at the lowest crouch, held by a strap from above; then the
   stance; the tall end last.

## Later: v3, two separate arms

A design for after v2, drawn and simulated on 2026-12-17
([the design](07-no-legs.md#v3-two-separate-arms-2026-12-17), the sandbox's
`?body=v3`). Nothing of it is bought or cut. It needs **v2 standing and driving
first**: half a kilo more goes on the same legs, and without the crouch the hands
do not reach the floor.

To prove first, cheapest first. All of it on a bench, with no robot:

1. **One DS3218MG.** At 6 V, hold 0.7 N·m (700 g at 100 mm) for ten minutes. Note its
   temperature, its current and how far it sags. The design assumes 2.0 N·m at stall.
2. **One hand.** Cut or print the two jaws, the gears and the pads, with one MG92B. Pick up a
   30 mm and a 50 mm block and a slim can by hand. Then hang weight on the can until it
   slips: the design says about 290 g.
3. **Feeling the grip.** Open that MG92B and bring out a wire from its potentiometer,
   or put an INA219 on its supply. Without one of the two the robot cannot know that it
   holds something.
4. **One whole arm clamped to the bench**, 100 g in the hand: the play at the pads,
   the sag when it is straight out, the cables over the full range.
5. **The supply.** Both arms lifting 100 g on the third XL4016, watching its voltage, then
   with the leg servos on as well, watching the bank's 100 W.

Then, in order:

1. Weigh every arm part, correct the URDF, rerun the sandbox.
2. New side walls, the two shoulder turntables, the PCA9685 on its own I²C bus.
3. One arm on the robot, with the other side carrying the same weight. Balance, then drive.
4. The second arm, and the keep-out between the two in the firmware.
5. Finding an object with the camera, and how it is turned. This is a project of its own: the sandbox
   just tells the program.

## The one gap left open: the DXF

The plate dimensions are in [`03-hardware.md`](03-hardware.md) and the pivot
distances in the URDF, but the cut file does not exist yet, because its hole
patterns depend on parts that have to be measured in hand: the servo bracket
kit, the servo horn disc, the hex adapter. Order the brackets and one servo
first, measure, then draw the DXF (a parametric generator beside
`tools/check-urdf.mjs` that reads the URDF for the pivot distances is the
natural shape), then order the plates.

## The head's ESP32-CAM: firmware and build order

The two cubes' head has its own small computer since 2026-12-06: an ESP32-CAM
(an OV5640 on its flex) streams the camera to the mini PC and drives the eyes.
What it needs, and what changes elsewhere:

- **ESP32-CAM firmware** (Arduino core or ESP-IDF, `esp32-camera` for the
  OV5640, PSRAM on):
  - **Camera:** an MJPEG-over-HTTP stream (the `CameraWebServer` example's
    `/stream`, trimmed), VGA–SVGA, quality and frame size settable from the
    mini PC; XCLK on GPIO0 as the board wires it.
  - **Eyes:** a UDP listener on the robot's network taking the sandbox's
    message: `{ set: [{ i, color, intensity }], effect }`, LED 0–13 (left eye
    0–6, right 7–13), `#rrggbb`, intensity a fraction of the cap, and the
    effect by name (`blink`, `breathe`, `spin`, `look-left`, `look-right`,
    `rainbow`, `sleep`, or none). The firmware runs the effects itself (the
    mini PC does not stream frames of light) and caps brightness at 50 % of
    full duty, so no message can ask for more than 0.45 A. RMT on GPIO13, on
    the core Wi-Fi does not use. With no message for a few seconds (Wi-Fi
    lost) it shows its own "no link" state.
  - **Housekeeping:** GPIO4 driven low first thing (the flash LED), the SD
    card never mounted, OTA updates from the mini PC, the reset reason
    reported at boot (a brown-out shows there).
- **ESP32-S3 (body):** no eye output any more: drop the eyes' RMT channel
  and the 74AHCT125 and eye header from the perfboard. Its MP1584 feeds only
  the S3 now.
- **Mini PC (Laika):** an eyes client that sends the message above (the shape
  `__sim.eyes` already has), and a camera reader on the MJPEG stream.

Order to build and test, each step before the next:

1. **Bench, MB on, USB from a computer:** flash the camera example; check the
   OV5640's image and frame rate, then the stream from the mini PC over Wi-Fi.
2. **Add the eyes:** the 74AHCT125, the 10 kΩ, the 330 Ω, the two jewels and
   the 1000 µF on a breadboard; the UDP listener; drive them from the mini PC.
3. **Power it as the robot will:** the MB off, 5 V from a USB-A port on the
   bank through the 45 cm lead and the 470 µF. Every LED white at the cap and
   the camera streaming: ≥ 4.75 V at the board, no brown-out resets in an
   hour. Check the bank's port stays on with only the head drawing.
4. **OTA:** update the firmware over Wi-Fi once, so the MB can stay on the
   bench.
5. **Into the head:** the head board on the mini PC, the camera taped behind
   the face's 9 mm hole, the board on its side between the eye caps; check the image
   through the hole, the flash LED dark, and the sunglasses out of the view:
   the camera looks out between the lenses now, so their rims' inner edges
   sit just outside the image's sides (a pair with thick rims shows there;
   crop it in firmware or pick a thinner pair). Then the stream with the
   head closed and the mini PC loaded: the board's antenna is ~10 mm from
   the PC; if frames drop, an external antenna on its IPEX connector.
6. **Thermals:** the head closed, the mini PC loaded, the camera streaming:
   the ESP32-CAM's and the OV5640's temperature (the OV5640 runs warm).
7. **The ESP32-S3** loses its eye output last, once the head works on its own.

Not covered: the head has **no microphone** now (the webcam's left with it)
and **no speaker** yet. A USB mini mic on the mini PC's free USB-A port, or an
I²S MEMS mic, is the follow-up.

## Firmware — what the sandbox now says it must do

1. **Ramp the step rate; never jump it.** The sandbox's "step-rate chase" of
   1.0 N·m per rad/s is a ~10 ms chase toward the commanded wheel speed; the
   stiff alternative falls off a 2 N·s shove. The ISR gets a *target* rate and
   slews toward it.
2. **Timer ISR, 1/8 microstepping**, up to ~19 kHz of step pulses for both
   motors. Port B-Robot's; do not start from `AccelStepper`.
3. **Poll the DMP.** D2/D3 belong to the shield. 100 Hz FIFO reads for the P
   term, raw gyro at ~500 Hz for the D term.
4. **Odometry = step count + pitch rate + commanded leg rates**, exactly as
   `control.js` does it. There is no encoder to cross-check against; treat the
   count as wrong after any stall.
5. **Laika commands velocity and posture over USB serial. It never closes the
   balance loop.**
6. **Slew the ride-height command** at ~0.12 m/s. A step in height is a step
   in where the axle sits under the body, and the balance loop reads it as a
   shove — in the sandbox it is the difference between crouching to 0.24 m
   and falling.
7. **Let the hips carry the trim.** A slow integrator moves the axle under the
   centre of mass (0.3 rad of hip per rad·second of held lean) so the chassis
   sits level; without it the body rides 5° nose-down standing and 10°
   crouched, and the crouched robot falls to a 2 N·s shove it otherwise
   shrugs off.
8. **Keep the loop under 10 ms of latency.** With the gains above, the
   sandbox stands through 50 ms but loses a step of shove margin (4 → 3 N·s)
   from 10 ms up, and the cold start — balancing while crouching from the
   zero pose — fails past 25 ms. The IMU's 100 Hz sample interval is already
   10 ms; nothing else may be added between it and the step generator.

9. **Two neck servos, not one (the two cubes).** The ESP32-S3 drives the
   pan MG90S and the tilt MG996R from two LEDC channels (headers 4 and 0),
   as it drives the arms: Laika sends a pan and a tilt target, the firmware
   shapes them (pan 4 rad/s and 30 rad/s², tilt 2.5 rad/s and 12 rad/s², as
   `control.js`), keeps the tilt where the body can still balance, centres
   the pan while an arm is over the head and stops it short of the
   crossbar. Calibrate both
   pulse widths against a protractor: the MG90S's 180° rarely is.

## Still open — the hardest one is unchanged

**The estimator, not the controller.** The DMP retires most of this risk, not
all of it. The sandbox reads perfect, instantaneous pitch; the hardware gets a
noisy accelerometer sitting on a floor that two steppers are vibrating, a gyro
that drifts, and a fusion filter whose lag goes straight into a loop with a
160 ms fall time. Foam tape under the GY-521 and 1/8 microstepping first; a
TMC2209 in each socket if the accelerometer is still unusable. Budget more
effort here than for the balance gains.

**Lost steps are silent.** The sandbox reports where it *would* have lost them
(the 8° ramp: 46 % of the climb; the 5 N·s shove: the fall). On hardware the
first symptom is the station-keeping loop confidently holding the wrong spot.
A TMC2209's StallGuard is the cheap detector when it becomes a problem.

## Next — capability the design implies but does not yet have

### Use the legs

The legs are passive: the controller servos them to a commanded ride height and
nothing else. That is why the robot falls at a 30 mm step — half a wheel radius
now — as a rigid body. Worth trying, in order:

- **Done: the knee spring and the low stance.** The spring carries the static
  load (Beni's and Ascento's trick); the 0.30 m stance lowers the centre of
  mass and shortens the pendulum. The sandbox now rolls over the 30, 50 and
  70 mm steps at 0.3 m/s where it used to fall at 30 — not through any
  active leg control, through geometry and compliance alone.
- **Independent left/right height** for a level body on a cambered surface.
  The trained policy has the two hips and two knees as separate actions, so
  it is free to learn this; the cascade commands both legs together.
- **The trained policy.** `ml/` trains one on a Modal GPU from the same URDF
  and exports it into the sandbox. It sees only what the robot can measure,
  under 10–40 ms of randomised latency and pushes. Until it is better than
  the cascade on the sandbox's own tests it stays the second controller.

### Roll is unsolved and probably unsolvable as drawn

Every joint axis is `y`. The wider track bought lateral robustness past 5 N·s
in the sandbox, but a hard sideways push is still unrecoverable by actuation.
Third contact point, hip roll, or a designed-for fall: a design decision, not a
task.

### Self-collision

The thigh and shin carry `<collision>` now, but the knee range still allows the
fold to 0.213 m, which would put the stepper into the thigh plates. Tighten the
limit against the physical linkage, not the drawing.

## Later — integrating with Laika

The mini PC in the head is where Laika runs. The natural seam is the one the
codebase already has: the robot is a **client**, and its sensors and actuators
are events on the existing log.

- The body publishes telemetry (pitch, step-count odometry, stall share,
  battery) as events; `packages/shared/events.ts` is where their types go.
- Motion intent arrives as events the Arduino consumes over serial. The balance
  loop stays on the Arduino at 100 Hz+, deterministically.
- The face is two LED jewels on the ESP32-CAM in the head: what they show
  (colour, blinks, expressions) is state the mini PC sends over Wi-Fi, in
  the shape of the sandbox's `__sim.eyes`.
- `camera_link` is the vision sensor (the OV5640's lens, streamed by the
  ESP32-CAM as MJPEG); `camera_optical_frame` is there for anything
  ROS-shaped. There is no microphone.

None of this is designed yet.

## Not planned

- **ROS.** Nothing here needs it. The URDF is a good interchange format on its
  own, and `tools/check-urdf.mjs` validates it with no ROS installed.
- **Servo position feedback.** Forty minutes and four solder joints when
  station keeping needs it; not before.
- **A high-fidelity simulator.** The sandbox is for design review.
