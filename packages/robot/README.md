# Laika's robot body

This directory documents the physical body Laika is being built into. It
started as a **two-wheel-leg balancing robot** — a wheeled inverted pendulum on
articulated legs — and the direction now (2026-10-24) is the **two cubes**: a
wheel module with the bank, the motors and the electronics, and a head with two
LED-jewel eyes behind dark glass windows, an ESP32-CAM that sees (an OV5640 camera) and drives the eyes, and the mini PC as its brain, on a two-servo neck that turns it left and right and tilts it up and down.
The head is an off-the-shelf black ABS IP65 junction box (160 × 110 × 90 mm, flanged lid down so its seam reads as a mouth), and it can wear a pair of real adult sunglasses. The sandbox
loads the two cubes; see [`docs/07-no-legs.md`](docs/07-no-legs.md). A switch
at the top of its sidebar shows the same robot **on wheeled legs**, a design for
a later upgrade: 225 to 340 mm of ride height, calculated and simulated, not
built ([the numbers](docs/07-no-legs.md#v2-legs-under-the-two-cubes-2026-12-17)).
A third position adds **two separate arms with pincer grippers** that pick things
up, a design for after that one
([the numbers](docs/07-no-legs.md#v3-two-separate-arms-2026-12-17)).

Laika (the software in `packages/`) is the mind. This is the chassis it runs on.

```
packages/robot/
├── urdf/
│   ├── two_cube_robot.urdf                 the two cubes — the direction, and the sandbox's body
│   ├── two_cube_v2_robot.urdf              v2: the same robot on wheeled legs: a future upgrade (?body=v2)
│   ├── two_cube_v3_robot.urdf              v3: v2 with two separate arms and grippers: after v2 (?body=v3)
│   ├── two_wheel_leg_robot.urdf            the wheel-legged model (ML's default)
│   ├── two_wheel_hip_robot.urdf            variant: hip only
│   ├── two_wheel_robot.urdf                variant: no legs
│   └── two_wheel_leg_robot.imported.urdf   the unreviewed import, kept for provenance
├── index.html                              landing page served at /robot/
├── sim/                                    3D physics sandbox (three.js + Rapier)
│                                           — drive it, and browse its anatomy
├── tools/check-urdf.mjs                    static checks; no ROS, no deps
├── tools/acrylic-panels.mjs                the wheel module's acrylic cut files, from sim/js/acrylic.js
├── cut/                                    those files (DXF + SVG) — see cut/README.md
├── tools/print-parts.py                    every printed part, eyes included, as STL (uv run)
├── print/                                  their STL files — see print/README.md
├── bin/sim                                 serve the sandbox standalone
└── docs/
    ├── 01-provenance.md      where the design came from and what was imported
    ├── 02-kinematics.md      frames, link lengths, workspace, the verified numbers
    ├── 03-hardware.md        bill of materials, electronics, power
    ├── 04-review-findings.md the ten defects found in the imported URDF
    ├── 05-simulator.md       how the sandbox works and what it proved
    ├── 06-roadmap.md         what has to happen before this thing moves
    └── 07-no-legs.md         variants without knees — no legs, hip only, and the two cubes (the direction now) — and what each costs
├── ml/                                     train a balance policy: URDF → MuJoCo MJX → PPO
│                                           on Modal → sim/policy/ for the sandbox
└── tools/check-policy.mjs                  the exported policy runs the same in JS
```

## Quick start

```bash
node packages/robot/tools/check-urdf.mjs  # validate — prints "all checks passed"
packages/robot/bin/sim                    # sandbox on its own at :8099
```

Or through the unified origin, which is where it is deployed:

| | |
|---|---|
| dev | `https://laika.dev.local/robot/` (`npm start`) |
| prod | `<PUBLIC_URL>/robot/` (`npm run build`, then `bash dist/start.sh`) |

The sandbox loads `urdf/two_cube_robot.urdf` at runtime, or
`urdf/two_cube_v2_robot.urdf` with `?body=v2` and `urdf/two_cube_v3_robot.urdf`
with `?body=v3`. Edit the URDF,
reload the page, and you are driving the change — there is no build step and no
copy of the geometry anywhere else.

The sandbox draws the robot as its parts — plates, steppers, belts, the bank,
every board (the ESP32-S3 + TMC2208 controller, PD trigger, buck), the fuse, the switch,
the capacitors, and every wire with its plugs — built from the URDF's numbers,
with a **Case opacity** control to see inside the modules — and a **build
tutorial** in 17 steps in the sidebar's Build tab: each step draws only the
parts fitted so far, lights the new ones and their cables, and says what to do.

It is also how to read the robot rather than drive it: the **Anatomy** panel
lists every element, and picking one flies the camera to it, lights it against
an x-rayed body, and draws the power, data and command edges between it and the
rest of the machine. See
[`docs/05-simulator.md`](docs/05-simulator.md#the-anatomy-inspector).

Nothing in this package is compiled. `bin/build` copies it verbatim into the
deploy bundle and core serves it at `/robot` with the same internal layout in
both environments, because the sandbox's relative `../urdf/…` fetch depends on
it. The mount is in `packages/server/http/http.mounts.ts`; the handler is
`packages/server/http/http.robot.ts`, and it deliberately does **not** fall back to
`index.html` — a missing model has to 404 rather than quietly return HTML.

## The robot in one table

| | |
|---|---|
| Configuration | two driven wheels on 2-DOF legs, 1-DOF neck; the two cubes: two driven wheels, a 2-DOF neck (pan below tilt) and two arms on a crossbar |
| Actuated joints | 7 — hip ×2, knee ×2, wheel ×2, neck tilt; a passive spring across each knee. The two cubes: 7 too — wheel ×2, neck pan (MG90S, ±90°, belted 1:1) and tilt (MG996R), shoulder, elbow and crossbar servos |
| Drive | 2 × NEMA 17 stepper, 3:1 GT2 belt, open loop, from the 20 V bus |
| Mass | 4.573 kg |
| Ride height | 0.30 m at the default stance (URDF zero pose 0.3815 m), 0.213–0.397 m under leg control |
| Overall height | 0.600 m to the top of the head |
| Wheel | 130 mm RC monster-truck, 60 mm wide, 350 mm track |
| Brain | Intel Celeron J4105 mini PC stick, 8 GB / 128 GB, Linux |
| Face | two WS2812B 7-LED jewels, each hot-glued inside a PET bottle cap wrapped in black tape, ~12 mm behind a continuous dead-front 2 mm smoked acrylic U-visor (136 wide × 108 deep × 90 mm tall, R10 bends) closed on the sides and back by matte-black 2 mm infill trim plates; between them an ESP32-CAM drives them (GPIO13 through a 74AHCT125 on the head board in the central floor channel) and its OV5640 camera looks out of the visor's single 9 mm hole, streaming MJPEG over Wi-Fi to the mini PC resting on top of the speakers beneath 25 roof vents. Voice comes from two intact HP DHS-2111 2.0 6 W USB+P2 speakers (78 × 55 × 64 mm lying on their side) aligned straight and projecting 14.5 mm per side like ears; their protruding outer ledges directly support adult sunglasses' temples while the bridge rests on the nose rest between the 61 mm-spaced eyes |
| Low-level control | ESP32-S3 + 2 × TMC2208 on one perfboard — a PID cascade, or a trained policy (`ml/`); the two cubes' controller since 2026-10-25 (the legged model's BOM in `03-hardware.md` still lists the Arduino UNO it was designed with) |
| Attitude | MPU-6050 IMU on the chassis floor |
| Power | 222 Wh / 100 W USB-C PD bank: one port → 20 V bus + a 6 V/20 A servo rail; one port → mini PC; the two cubes add a USB-A port → the head's 5 V (ESP32-CAM and eyes) |

It is statically unstable by design: with two wheels and no caster it falls over
unless something actively balances it. See [`docs/05-simulator.md`](docs/05-simulator.md)
for the controller that keeps it up and the measurements taken from it.

## Conventions

ROS: **x forward, y left, z up**, metres and radians. Joint zero is the pose in
the original 3D model — standing, knees bent rearward. `base_footprint` is on
the ground; `base_link` is the chassis centre, 0.3815 m above it.

## Status

The model is verified and simulated. Nothing has been built.

The parts list is decided and the model follows it, not the other way round:
NEMA 17 steppers on belts, RC wheels, one servo part number, one converter.
[`docs/03-hardware.md`](docs/03-hardware.md) has the bill of materials and the
reasoning; the shopping list mirrors it line for line. The stepper's
torque ceiling makes this a **0.5 m/s robot**, measured in the sandbox, which
now models that ceiling.

The gap between "this URDF balances in Rapier" and "this robot balances on a
floor" is [`docs/06-roadmap.md`](docs/06-roadmap.md).

Since the review of Beni (Mondo Robotics' wheel-legged camera robot, whose
URDF and training code are public), the body carries a passive spring across
each knee, stands at 0.30 m by default with the hips trimmed so the chassis
sits level, and has a second controller: a policy trained in MuJoCo on a
Modal GPU (see [`ml/README.md`](ml/README.md)) that drops into the sandbox
beside the PID cascade.
