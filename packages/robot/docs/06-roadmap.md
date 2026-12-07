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
| **Two cubes' head shell** (2026-12-06) | a printed PETG "pebble" in two halves, 2 mm smoked acrylic in its two eye windows, a phone slot on top | `head_link`; see [`03-hardware.md`](03-hardware.md#the-two-cubes-head-a-printed-pebble) |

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
- **Thermals in the head.** A passively-cooled 10 W part in a closed PETG
  shell with the eyes' LEDs. PETG softens at ~75 °C: measure the floor under
  the mini PC and the vents' air under load, with a phone in the slot (it
  sits over the PC's back half), before the halves are final.
- **The servo rail under stall**, and the bank's behaviour when the robot
  brakes hard: a PD bank that sees reverse current trips. Two 2200 µF on each
  rail first; a Schottky in series on the 20 V line if it still resets.
- **Multi-port power sharing.** With the mini PC on port 2 the robot bus may
  get 65 W, not 100. Measure what the bank actually delivers with both in use.

## The printed head: build order

The head is printed (2026-12-06). In this order, so each step is checked
before it is closed in:

1. **Print a test strip first:** a 40 mm piece of the front's flat with one
   window, its seat and the camera's hole. Check a 2 mm acrylic piece drops
   into the seat with no play, the OV5640's barrel fits the 9 mm hole, and the
   cap's 30 mm mouth sits wholly on the acrylic.
2. **Print the halves:** front face up (~4 h), back dome up (~6 h), PETG, no
   supports (settings in [`03-hardware.md`](03-hardware.md#the-two-cubes-head-a-printed-pebble)).
   Weigh them and put the numbers in the URDF.
3. **Heat inserts:** four in the front half's tabs, four in the floor.
4. **The windows:** acrylic into the seats, diffusers, caps and jewels; the
   OV5640 and the ESP32-CAM; the head board; light the eyes on the bench.
5. **The mini PC** on its foam pad, the two leads out through the grommets,
   then the halves closed with the four M3 × 8; the nose rest.
6. **On the neck:** the U-bracket's four M3 × 6 into the floor; check the
   look up and down and the pan with the leads' loop. Then the sunglasses,
   then a phone in the slot: the balance with it (the CoM stays ~3 mm behind
   the axle centred, under 1 mm at full pan; centre the pan before
   switching off with a phone on top).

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
   the shell's 9 mm hole, the board on its side between the eye caps; check the image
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
