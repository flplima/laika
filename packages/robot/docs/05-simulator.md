# 05 · The simulator

`packages/robot/sim/` is a browser sandbox that loads the URDF at runtime, builds a rigid
body model from it, drops it into an obstacle course and lets you drive it.

```bash
packages/robot/bin/sim        # standalone, → http://localhost:8099/sim/
npm start                     # in the stack, → https://laika.dev.local/robot/sim/
```

No build step. The page fetches `../urdf/two_cube_robot.urdf` — the two cubes,
the only body it loads since 2026-10-24 (see *One body* below) — so editing
the URDF and reloading is the whole iteration loop. Both servers send
`no-store`/`no-cache` for the same reason: nothing here is content-hashed, and a
cached ES module is very hard to tell apart from a physics bug.

`bin/sim` exists for working on the sandbox alone, without booting the rest of
the stack. It is the same files either way — core serves this directory
verbatim at `/robot`.

three.js for rendering, [Rapier](https://rapier.rs) for physics, both from CDN.
Nothing is installed.

## What it does

| Module | Responsibility |
|---|---|
| `js/urdf.js` | XML → `{links, joints, materials}`; forward kinematics |
| `js/inertia.js` | tensor algebra — rotate, parallel-axis, combine, diagonalise |
| `js/physics.js` | URDF → Rapier bodies, colliders, joints, motors |
| `js/viz.js` | URDF → three.js meshes, synced from physics each frame |
| `js/world.js` | the obstacle course |
| `js/control.js` | leg IK, balance cascade, drive |
| `js/anatomy.js` | what each part is FOR, and the edges between the parts |
| `js/inspector.js` | the anatomy panel: selection, highlight, the wiring overlay |
| `js/tabs.js` | the sidebar's tabs |
| `js/head.js`, `js/head-panel.js` | the head's moves: presets, speed, gestures |
| `js/main.js` | wiring, camera, UI, the fixed-timestep loop |

Physics runs at a fixed **120 Hz** with an accumulator, capped at 8 substeps per
frame so a slow tab degrades instead of spiralling.

### Fixed joints are lumped, not constrained

Six of the thirteen joints are fixed. Rather than create six rigid constraints —
expensive and numerically soft — each fixed subtree is folded into its nearest
movable ancestor, which is what URDF consumers normally do. Eight rigid bodies
come out of eighteen links:

```
base_footprint  ← base_link, powerbank, arduino, imu   2.303 kg
head_link       ← phone, camera + optical              0.329 kg
thigh_left / thigh_right                               0.170 kg each
shin_left  / shin_right   ← the stepper                0.470 kg each
wheel_left_link / wheel_right_link                     0.200 kg each
                                                      ───────
                                                       4.573 kg
```

Lumping means the mass properties have to be combined properly: each child's
tensor is rotated into the parent frame, parallel-axis shifted to the combined
centre of mass, summed, then diagonalised (Jacobi) into the principal moments
and frame Rapier wants. The Jacobi step is not decoration — the leg segments
carry a real `ixz` cross term because they are drawn at an angle, so their
tensors are genuinely non-diagonal.

`js/inertia.js` does this; the totals above are read
back out of Rapier, not asserted.

Self-collision is disabled via collision groups rather than per-pair filters —
the robot's links see the world, never each other.

### Two Rapier gotchas worth writing down

Both cost real debugging time, and both fail *silently*:

1. **`RigidBodyDesc.setAdditionalMassProperties` does not take effect until you
   call `body.recomputeMassPropertiesFromColliders()`.** With density-0
   colliders (which is what you want when the URDF supplies the tensors), the
   body simulates as **massless** until you do. `body.mass()` reads 0 and
   nothing else complains.

2. **`JointData.revolute()` ignores `limitsEnabled` / `limits`.** Those fields
   are properties of the *joint*, not of the joint descriptor. Assigning them to
   the descriptor looks correct, type-checks, and does nothing — the knees drove
   to −2.78 rad against a −1.75 limit. Use `joint.setLimits(lo, hi)` after
   `world.createImpulseJoint`.

### Solid like the real thing

Every part of the robot is solid to every other, joined or not, and to the
world (2026-10-25):

- **Joined bodies collide too.** The URDF convention lets a joint's two
  bodies pass through each other; here they only do if their colliders
  already overlap at rest, and `RobotPhysics` warns when they do. Two did —
  the arm's shaft collider ran through the module, and the crossbar's reached
  into the forearms — so the shaft is not a collider (it runs in holes in the
  walls) and the crossbar's collider stops 4 mm short of each end. Now the
  head cannot sink into the module, nor an arm into its forearm.
- **A servo has a stall torque.** Rapier's position motor has none: its
  force is stiffness × error, unbounded, and an arm servo stalled against the
  head pushed the crossbar 15 mm into it. `setPosition` now keeps the target
  within `effort / stiffness` of the joint's angle, so a servo pushes with at
  most its URDF `effort` — 2 N·m for the arms' DS3218MG, 1 N·m for the neck's
  MG996R, 0.2 N·m for the MG90S.
- **Contacts as stiff as the joints.** At Rapier's defaults a contact
  between a light part and two motor-driven ones settles 5–6 mm deep.
  `contact_natural_frequency` 480 Hz with two internal PGS iterations hold
  it at 1.1–1.5 mm, Rapier's own slop, for ~0.1 ms a step.
- **The drawing is checked too.** Every drawn part was tested against every
  other with exact triangle intersection (three-mesh-bvh), at rest and in six
  arm and neck poses; what is left is only what goes through a hole on
  purpose — axles, the tube, pins, bolts, the rocker through its wall.

- **Cables too.** Every cable and plug was routed around the parts, not
  through them: tested the same way, in 14 arm and neck poses (a cable's
  last 8 mm, where it plugs in, excepted), and since the pan in
  `__sim.audit.NECK_POSES` too: 9 arm poses × pan −90°, 0, +90° × the
  tilt's two ends, with the sunglasses on and off. Getting there moved parts, not
  just wires: the PD trigger's port faced the back wall, the fuse sat in the
  rocker switch, the motor leads had a 1 mm gap to drop through, the phone's
  port had 4 mm to the head's wall (it moved 3.5 mm; slim right-angle
  plugs), the mini PC's plugs ran into the head's back wall (right-angle
  too), and the crossbar servo's lead crosses the arm's plane 24 mm below
  the shoulder pivot — the one place the arm never sweeps.
- **Re-checking.** `sim/js/audit.js` keeps both tests: in the browser
  console, `await __sim.audit.parts()` and `await __sim.audit.cables()` — an
  empty list is clean — and `{ poses: __sim.audit.NECK_POSES }` for the
  neck's sweep. Run them after moving a part or a cable. Two findings are
  known and stay: the axles through the motor mounts at rest, and the lift
  plate grazing the module in the fold pose.

The stall torque has a cost, and it is a real one: **the get-up after a fall
forward no longer works.** It needs about 8 N·m at both the shoulder and the
elbow (measured: 6 N·m on each fails, 8 succeeds); the DS3218MG has 2. The
sandbox had been granting the servos unlimited torque.

### The stepper drive model

The URDF can say `effort="0.9"` and `velocity="20"`; it cannot say that a
stepper's torque falls as 1/speed above a corner, or that the firmware ramps
the step rate rather than jumping it. Both live in the sandbox:

- **The ceiling.** `RobotPhysics.driveWheel` caps the torque at the URDF's
  effort below `motorCorner` (8.7 rad/s at the wheel) and at
  `effort · corner / |ω|` above it. Rapier's velocity motor has a gain and no
  limit, so the cap is enforced by clamping the velocity error the motor may
  see — scaled for the fact that the motor is implicit and delivers
  `gain·err / (1 + gain·dt/I)`, not `gain·err`. Without that scaling a 0.9 N·m
  ceiling behaved like 0.2 and the robot fell on the spot.
- **The chase.** The "Step-rate chase" gain is the firmware's, not the motor's:
  a stepper is a stiff velocity source, and a loop whose output is a wheel speed
  handed straight to one bangs between the torque limits — at a chase of 8 the
  robot stood but fell off a 2 N·s shove. At 1.0 N·m per rad/s the step rate
  follows the command with a ~10 ms time constant and the same robot absorbs
  4 N·s. **That is a firmware requirement**: integrate toward the commanded
  speed at a bounded rate; never jump the step rate.
- **Stall.** When the request exceeds the ceiling the sandbox pushes at the cap
  and counts the time; the HUD shows it as *stepper stall*. The hardware is
  harsher — a real stepper loses sync and the step count, which is the only
  odometry, is then wrong.

## One body, and its future one

Since 2026-10-24 the sandbox loads the two cubes
(`urdf/two_cube_robot.urdf`): the wheel module with the bank, the steppers and
the electronics, the head with the eyes, the ESP32-CAM and the mini PC, the neck between
them. The
controller reads its leg type from the URDF, so the wheel-legged,
hip-only and no-legs URDFs in `urdf/` would still balance if pointed at, but
nothing in the page does; the sections below that measure crouches, knee
springs and hip trims are about the wheel-legged body and stay as its record.

**Body: v1 | v2 (legs) | v3 (legs + arms)**, over the tabs, swaps it for
`urdf/two_cube_v2_robot.urdf`, the same robot on wheeled legs (2026-12-17), or
`urdf/two_cube_v3_robot.urdf`, that one with two separate arms (below).
The choice is in the URL: `?body=v2` or `?body=v3`; with no parameter, or any other
value, the page shows the robot being built. They are links, so switching
reloads the page and keeps the open tab (`sim/js/body.js`). On legs:

- The Drive tab gains the **ride height** (225 to 340 mm, with Crouch, Stance
  and Tall), the **knee springs** (turn them down to see what they carry), and
  one line of statics: what each knee needs, what its spring gives, and what is
  left for the servo, on two legs and on one.
- **Park** becomes **Motors off**: there is no edge to sit on, so it falls.
- Get up, the Pick up pose (the hooks do not reach the floor) and the trained
  policy are not offered.
- The Build tab is a list of what changes from the current robot, not a
  tutorial. Pointing at a part lights it.
- Inspect has its own texts (`sim/js/anatomy-v2.js`), the parts are drawn
  by `sim/js/legs.js`, and the solver runs 8 internal iterations instead of 2:
  at 2, a knee under half the robot sagged 2° against a spring that should have
  held it. The wheeled body's steps are unchanged, bit for bit.

**v3** has everything the legs bring, and these:

- **The Arms tab is another one.** Choose the hand: Left, Right, or Both, mirrored. Then
  **Pick up**, **Put down**, open and close, three poses, and buttons that move the
  hand itself: forward, up, in, and the tip. The joint sliders are under them. The state
  of each hand (open, closed, holding and how wide) is there and in the HUD.
- **Pick up** takes the nearest object within 1 m: it drives to it, lowers the body,
  reaches, closes and lifts. If it cannot, it says why. **Stop**, or any drive key,
  takes over.
- **Things to pick up**: three sizes of block and a slim can on the floor, and a block and a can
  on two low stands. **Objects back**, or Reset, returns them.
- **Nothing holds an object but friction.** The numbers are in
  [07](07-no-legs.md#picking-things-up).
- **On left leg | On both | On right leg**, in the Drive tab under the ride height. It
  leans over, lifts the other foot and holds until you press **On both**. It refuses,
  and says why, when it has fallen, is moving, has its motors off, or an arm sequence is
  running. On one leg **Pick up** and **Put down** refuse, the ride height is locked,
  and drive or turn both roll it round a circle. Reset puts it on two legs. The numbers are in
  [07](07-no-legs.md#standing-on-one-leg); the sequence is `sim/js/one-leg.js`.
- `sim/js/arms-control.js` has the IK, the keep-out and the gripper, `pick.js` the
  sequences, `arms-panel.js` the tab, `arms-v3.js` the drawn parts and
  `anatomy-v3.js` the Inspect texts. `world.js` adds the objects for this body only.
- `await __sim.audit.parts()` and `.cables()` go through 24 poses, 18 of the legs and arms and 6 on one leg, and list
  any part that touches another. Both come back empty.

For the wheeled body the balance loop leans around the **trim** the centre of mass
needs (5° nose-down: the CoM is 5 mm behind the axle so it sits down
backward), keeps the **predicted pitch** — setpoint plus the speed lag
v/(R·kp) — inside half the room to each of the module's bottom edges, and
**sits down** onto the rear edge before letting the wheels go when balance is
switched off. See [`07-no-legs.md`](07-no-legs.md#two-cubes-no-body-at-all).

The robot's parts collide with each other (not only with the world), except
two bodies joined by a joint, and the arm controller checks every step
against the head, the module, the wheels and the floor before taking it —
see 07-no-legs.md. **Case opacity** is the first control in the Scene tab.

## The sidebar's tabs

The right-hand panel is six tabs (`sim/js/tabs.js`); nothing is hidden, only
grouped:

| Tab | What is in it |
|---|---|
| **Build** | the build tutorial and its parts lists |
| **Drive** | Stand / Park / Get up / Reset, on legs the ride height and the knee springs, on v3 standing on one leg, speed and turn, shove and knock-over, the balance loop's gains, the controller (cascade or policy) |
| **Head** | the neck (tilt and pan sliders), *keep the face level*, the lamp, the sunglasses, the head's moves (below), the Eyes |
| **Arms** | shoulder and elbow with the hooks' position read out, the named poses (fold, carry, pick up, reach, over the head, wave); on v3, the two hands (above) |
| **Inspect** | Anatomy and the Model panel (its warnings too) |
| **Scene** | Case opacity, World (crates, pause, time scale), View (camera, cables, collision shapes, frames, centre of mass) |

They are `role="tablist"` / `tab` / `tabpanel` with `aria-selected` and
`aria-controls`; <kbd>←</kbd> <kbd>→</kbd> <kbd>Home</kbd> <kbd>End</kbd> move
between tabs (on a tab the arrows do not drive the robot). The open tab is
in the URL hash and in `localStorage`: `…/sim/#tab=head` opens on Head. A hash
wins over the stored one, and `?step=n` with no hash opens on Build. Picking a
part in the 3D view switches to Inspect. While a build step is showing, the
Drive, Head and Arms tabs are dimmed: finish the build to drive it. The keys
below work in every tab. On a narrow screen the tab bar scrolls sideways.

The Drive tab starts with Stand / Park / Get up / Reset. Keys: WASD drive, Q/E shoulder, Z/X elbow, 1–6 poses, P stand/park,
G get up, F face level, R reset, Space pause.

On v3 the arm keys are: I/K the hand forward and back, U/J up and down, N/M in and out,
T/Y its tip up and down, O open or close, H the next hand, V pick up, B put down, 1 rest, 2 ready,
3 wave. Q, E, Z, X and 4 to 6 do nothing there.

The parts render draws every board, plug and wire of the two cubes' wiring
(docs/03-hardware.md, adapted): the bank's USB-C into the PD trigger, the 5 A
fuse and the rocker switch on the right wall, the 20 V pair to the controller
board (ESP32-S3 + 2 × TMC2208) and its capacitors and down to the 6 V buck,
the servo rail back to the board and the four 3-wire servo leads from it, the
4-wire stepper leads with their JSTs, the I²C to the MPU-6050, and the two
leads that cross the neck, both power from the bank: USB-C to the mini PC and
the head's 5 V from a USB-A port (the data goes over Wi-Fi). In the head, the
5 V lands on the head board on the mini PC's top, which feeds the ESP32-CAM
(lying on its side between the eyes, antenna to the left; its OV5640 taped behind the face's
9 mm hole, on its flex) and, through its 74AHCT125, the right jewel; the
second jewel chains off the first. The head is the ABS project box
(`sim/js/box-head.js`), lid down: its walls with the windows, the camera's
hole, the rear opening and the vents cut in them, its posts and bosses, the
dark acrylic behind each window, the bolt plate inside the lid. The eyes are
drawn behind it, each jewel glued inside a taped PET bottle cap (or, with **Eye
holders** set to **Printed**, in the printed cup of plan B), and glow
through the windows as soft 26 mm discs (the caps, the mini PC and the boards
show with **Case opacity** down). Its collision shape is the box.
**Eyes**, in the Head tab, sets every LED (below). **Sunglasses**, also in the
Head tab (off by default), puts a pair of adult sunglasses on the head: the frame
on the nose rest, two dark tinted lenses that dim the eyes' glow, the temples
straight past the box's sides, ~6 mm off them as drawn: a real pair sits
loose. They are an accessory, drawn on the whole robot
only (not in the build steps) and left out of the physics (~25 g); from the
console, `__sim.sunglasses(true)` / `(false)`, and `__sim.sunglasses()` reads
it. Each multi-core lead is drawn as its wires side
by side, with its plugs at the ends.

## The parts render

The sandbox no longer draws the URDF's boxes. `sim/js/details.js` builds each
link from its parts, placed in the link frame from the numbers in the URDF
and in [`03-hardware.md`](03-hardware.md): five aluminium plates and a plastic
lid with vented front and rear, the hip servos in their brackets outside the
side plates, the neck servo on the lid, the bank standing on end with its
flashlight in the front plate's window, the mini PC and the UNO with the CNC
shield and its two drivers in the floor compartment, the PCA9685,
the two converters, the GY-521; two plates per thigh with the knee servo
between them; two plates per shin with the dead axle on its bearings, the 60T
pulley, the hex adapter, the NEMA 17 at the knee with its 20T and the belt down the shin;
treaded tyres on spoked rims; the printed phone holder with the phone's screen
and camera. Nothing is loaded — every part is a few primitives — and nothing
is pretended: a servo is a block with a horn, which is what is known about it.

Cables are the one thing drawn in world space. Each is a list of anchor points
on parts in different link frames, and its tube is rebuilt every frame, so the
servo leads follow the legs and the phone's charge lead follows the neck.

Three controls in the Scene tab: **Case opacity** fades the chassis
plates, the lid and the phone holder so the interior can be read; **Show
cables**; and **URDF boxes instead of parts**, which swaps back to the
primitives the physics and the checker actually see. Picking and the anatomy
inspector's x-ray work on the parts the same as on the boxes.

## The eyes panel

**Eyes**, in the Head tab, sets what each of the 14 LEDs
shows, and the 3D eyes follow it live: every LED has its own emissive colour
and its own soft disc of light, which glows through the smoked face. With
**Case opacity** down the discs fade and the jewels inside their caps show.

- **The diagram** draws the two jewels as seen from the front, laid out like
  the board (one dot in the centre, six round it), so the robot's left eye is
  on the right. Each dot is a button showing its LED's colour and brightness.
  Click one to select it; Shift- or ⌘-click adds (or removes) one; **All**,
  **Left**, **Right** and **None** select in bulk. Tab and Space or Enter do
  the same from the keyboard.
- **Colour** and **Intensity** (0–100 %) edit the selection. 100 % is the
  firmware's cap (50 % of full duty, because the smoked face eats half the
  light), not full duty. **Mirror eyes** (on by default) applies each edit to
  the matching LED of the other eye, across the face's midline: the ring's
  angle θ becomes 180° − θ, so an outer dot stays an outer dot.
- **Effects** run on top of the per-LED colours, one at a time, and a second
  click on the running one stops it: **Blink** (a quick close every 3 s),
  **Breathe** (4 s), **Spin** (a dot chasing round each ring), **Look left** and
  **Look right** (the light slides to the robot's own side), **Rainbow**
  (replaces the colours, keeps the intensities) and **Sleep** (fades off over
  1.5 s and stays off). **Reset** is the default colour, full intensity, no
  effect.
- The line under the buttons is the 5 V draw now (each channel 20 mA at the
  cap), against the 0.42 A worst case; see `03-hardware.md`.

The state is on the debug handle, in the shape Laika will send the ESP32-CAM
in the head, the device that drives the real LEDs (over Wi-Fi, as UDP; see
[`03-hardware.md`](03-hardware.md#the-two-cubes-face-two-led-eyes-and-an-esp32-cam)): an
index 0–13 (left eye 0–6, right eye 7–13, 0 the centre of each, 1–6 the ring
from the robot's left, counter-clockwise seen from the front), a colour and an
intensity.

```js
__sim.eyes.set(3, { color: '#ff3b30', intensity: 0.5 }) // one LED; either field may be left out
__sim.eyes.set([0, 7], { color: '#ffffff' })            // several
__sim.eyes.setAll({ intensity: 0.2 })
__sim.eyes.get(3)        // { color, intensity }: what was set
__sim.eyes.shown(3)      // "#rrggbb": what it shows now, effect included
__sim.eyes.effect('blink') // blink breathe spin look-left look-right rainbow sleep; again to stop; null stops
__sim.eyes.running       // the effect's name, or null
__sim.eyes.state()       // { effect, leds: [{ color, intensity, shown } × 14] }
__sim.eyes.reset()
__sim.eyes.amps()        // the 5 V draw now, in amps
```

The state and effects live in `sim/js/eyes.js`, the panel in
`sim/js/eyes-panel.js`. Nothing is allocated per frame: each frame writes the
14 materials' colours in place (`RobotView.paintEyeLed`), and the panel's dots
are updated at most 20 times a second.

## The head's moves

The head has **two** joints: `neck_pan` (yaw, ±1.57 rad, positive to the
robot's left) under `neck_tilt` (pitch, −0.44 rad looking up to +0.52 looking
down), and the robot can still turn in place on its wheels. The Head tab's
**Move** block drives them (`sim/js/head.js`; the buttons are
`head-panel.js`):

- **Look up / Level / Look down** tilt the neck to −0.35 / 0 / +0.4 rad;
  **Look left / Centre / Look right** pan it to +1.2 / 0 / −1.2 rad. The
  **Neck tilt** and **Neck pan** sliders stay; they follow the moves and
  dragging one takes over.
- **Slow / Normal / Quick** (0.5× / 1× / 1.8×) set the speed of every move
  and gesture from then on, the pan's included. Moves are eased
  (smoothstep), never a step; the controller still shapes the neck (tilt
  2.5 rad/s, 12 rad/s²; pan 4 rad/s, 30 rad/s²) and cuts the tilt back to
  what the body can balance.
- **Gestures** are short timelines of a tilt, a pan and a yaw channel:
  **Nod** and **Double nod** (down 0.27 rad and back); **Shake** (the pan
  wiggles ±0.35 rad about where it is, four swings); **Look around** (head
  up a little, the pan sweeps to +1.1 and −1.1 rad and back, the eyes' Look
  left / Look right effect in step, then the eyes' own effect is put back);
  **Curious** (a quick up-tilt, a pause, a small pan to the left); **Sleep**
  (head down slowly to +0.42, the eyes run their Sleep effect); **Wake**
  (head up to level, the Sleep effect off).
- **Stop** ends whatever runs and holds the pose it left.

The wheels turn only for what the pan cannot reach: a pan key past ±1.57 rad
(a shake started near full pan, say) sends the overflow to the balance
controller's own turn command, added to the Turn slider, so its slew limit
(3 rad/s²), its envelope and its heading hold stay in charge. Sitting
(Park), the wheels are unpowered: that overflow is skipped. A move or
gesture turns *Keep the face level* off, since that would override the
neck. The pan centres while an arm is over the head, and stops short of
where the crossbar would touch the turned head. The arms, and the eyes apart
from what a gesture says above, are not touched. Measured while balancing
(2026-12-17), no gesture took the pitch past 9.1° (the standing trim is
about 4.6°), at normal and quick speed, and none turned the wheels. With the
head held at full pan the robot keeps its heading exactly as it does
centred (the sandbox's slow yaw creep, ~4.6° in 20 s, is the same at 0 and
±90°, and on the robot before the pan).

The debug handle mirrors what Laika will send:

```js
__sim.head.tilt(-0.2, { speed: 'slow' })   // rad, or "up" | "level" | "down"; speed "slow"|"normal"|"quick" or a number
__sim.head.pan(1.0, { speed: 'quick' })    // rad, positive to the left, or "left" | "centre" | "right"
__sim.head.look(0.8, -0.2)                 // pan and tilt in one move, both arriving at once
__sim.head.gesture('nod')                   // nod double-nod shake look-around curious sleep wake
__sim.head.stop()
__sim.head.speed = 'quick'                  // the default speed
__sim.head.state()  // { tilt, pan, limits, panLimits, speed, running, progress, turn, yaw, last }
```

## The build tutorial

(The wheeled body's. On legs the tab lists what changes instead.)

The Build tab walks through building the robot, in 17 steps from
printing the wheel module to the first power-up (`sim/js/build.js`). Each
step is what to do, with the real parts and the model's numbers, and a
warning where a mistake costs a part (the XL4016 set to 6 V before a servo
sees it; the USB-C cable the PD trigger needs). **‹ Prev / Next ›**, the step
picker, or <kbd>[</kbd> / <kbd>]</kbd> move between them; `?step=n` opens on
one.

Every step but the last freezes the robot where it spawned and draws only
the parts fitted so far: the current step's parts and cables lit, the earlier
ones as they are, the later ones absent, the case x-rayed when the work is
inside it, and the camera flown to the new parts. The inspector's arcs show
how the new parts connect to what is already built — power, data, command,
mechanical — with their names. The last step is the finished robot, live:
the page opens on it.

Each step opens with its parts: **This step** (lit orange in the scene) and
**Fitted already** (collapsed once it is long), one line per physical item —
the ESP32, the TMC2208s, each cable — and hovering a line lights exactly
that item in the scene, in blue, and shows it alone in a popup left of the
sidebar, turning about the vertical axis (`sim/js/preview.js`, a second small
renderer).

Boards are textured, drawn on canvases at load (`sim/js/textures.js`): solder
mask with traces, vias, pads and silkscreen, the perfboard's 2.54 mm grid,
chips with their markings, the WROOM's shield can. Headers are strips of gold
pins, terminals have their screws, the drivers and the XL4016 finned
heatsinks. The plugs are built in parts: a USB plug is its metal shell, its
moulded body and a strain relief; a servo or Dupont housing shows its pin
entries, contact windows and crimps, a servo's its polarising ridge; a JST its
ribs and latch. The DevKitC and the TMC2208s plug into female headers
soldered to the perfboard (8.5 mm sockets, the boards' own 2.5 mm male
strips on them), so they sit where they really would. A plug pushed onto
upright pins is set by its port, not by the cable: a cable end may be
`{ kind, dir, across }` in its link's frame (the plug's axis out of the port,
and the way its pin row runs), and its wires leave the housing as a flat
ribbon carried along the cable without twisting. Every mesh and cable carries an item tag
(`item()` in `details.js`); `PART_ITEMS` and `ITEM_NAMES` in `build.js` list
and name them. An item drawn but not listed, or listed but not drawn, shows
as a warning in the Model panel.

Each mesh in `details.js` carries a build tag (its link's name, or a
`part()` tag where one link holds several steps — the wheel module above
all), and each cable one; a step lists the tags it adds. A tag no step lists
would vanish from every step but the last, so add new parts to a step.

## The anatomy inspector

The **Anatomy** panel lists the robot's thirteen elements, grouped body / brain
and senses / legs and drive / power. Picking one — in the list, or by clicking
the part in the scene — lights that part, x-rays the rest of the robot,
flies the orbit camera to frame it, and opens a card with what the part is, the
numbers behind it, and every other part it touches. `Esc` puts the robot back.

This exists because the URDF cannot answer the question people actually ask of
this model. It says `imu_link` is a 21 × 16 × 3 mm box of 3 g at
`(0.018, −0.045, −0.096)`. It cannot say that it is the reason the thing can
balance, that it is on the chassis rather than the head on purpose, or that its
I²C line is what the controller's P term is made of.

So the parts carry a second description alongside the geometry, in
`js/anatomy.js`: a role, the sourced facts from [`03-hardware.md`](03-hardware.md)
and [`02-kinematics.md`](02-kinematics.md), and typed edges to the other parts.

| Edge | What it means |
|---|---|
| **power** | a rail: the bank's 20 V bus and the three bucks below it |
| **data** | a sensor or a link that carries measurements — I²C, encoders, USB, the network |
| **command** | a setpoint going out: servo angles and motor PWM, all of them from the controller (the ESP32-S3) |
| **mechanical** | a joint or a shaft — the kinematic chain the URDF already describes |

Those edges are drawn in the scene as arcs bowed away from the body, with a
travelling dot showing which way things flow, so a cable run between two parts
buried inside the chassis is still something you can see. Selecting a part
brings its own edges forward and mutes the others.

Two things fall out of the layout that are easier to see than to read:

- **Every command edge starts at the controller, and every data edge ends there.**
  The mini PC is not in either loop — it sends setpoints and reads telemetry
  over one Wi-Fi link, and that is the whole of its involvement in staying
  upright.
- **The power bank touches almost everything and the controller touches the rest.**
  Those are the two single points of failure, and they are visible as the two
  densest nodes in the graph.

`js/anatomy.js` names real links and joints, and the inspector checks them
against the parsed URDF at boot: a renamed link, a joint that no longer exists,
or a link that no element claims shows up as a warning in the **Model** panel
next to the physics warnings. A rename cannot silently drop a part off the list.

## The obstacle course

Fixed props: an 8° and a 16° ramp, three steps (30 / 50 / 70 mm), five slalom
pillars, a limbo bar at 395 mm, and a see-saw plank on a fulcrum. Dynamic props:
six 0.4 kg crates, a 4 kg block, and a ball. **Drop a crate** and **Shove it**
add disturbances on demand.

## Control

### Leg IK

The user commands a ride height; the controller solves for it. `d(q₂)` is
monotonic across the legal knee range (proved in
[`02-kinematics.md`](02-kinematics.md)), so a 40-iteration bisection on the knee
angle is exact enough and cannot pick the wrong branch. The hip then rotates to
put the axle directly below it: `q₁ = atan2(vₓ, −v_z)`.

Nothing in `control.js` hardcodes a link length — the thigh and shin come out of
the joint origins, the track out of the hip offsets, the wheel radius out of the
collision geometry. Change the URDF and the controller follows.

### Odometry: what the robot is allowed to know

Everything the outer loop uses is reconstructed the way the real robot would
have to reconstruct it, from a gyro, two step counters, and the leg angles it
last commanded (the servos have no feedback wire). That constraint is not
decoration — getting it wrong was the balance bug.

```
ground   = R · (pitchRate + hipRate + kneeRate + wheelRate)     per side, averaged
bodyV    = ground + h · pitchRate                               h = CoM above the axle
odom    += ground · dt
```

Two traps live in those three lines:

**A step counter does not measure ground speed.** It measures the wheel against
its own mount, and on a leg that mount is swinging. Every joint below the
chassis turns about the same `y` axis, so the wheel's true rotation is the sum of
the whole chain plus the body's pitch rate. Using the wheel term alone reports
**3 cm of a 58 cm walk** — a 20× underestimate that integrates into metres of
phantom travel and makes station keeping meaningless.

**The body does not travel at the speed the wheels do.** The mass rides a
0.248 m lever above the axle, so it lags them by `h·pitchRate`. Which of the two
signals a term is fed decides whether the loop settles or rings:

| Term | Signal | Why |
|---|---|---|
| fast (`k_v`) | `bodyV` | to move forward a wheeled pendulum drives its wheels **backward** first, to tip itself into the lean. A tight loop closed on wheel speed fights its own control action; one closed on body speed does not. Ascento's controller is built on the same fact. |
| slow (`k_x`) | `odom` | wheel displacement is the only drift-free position there is. `bodyV` integrates `h·θ` into its "position", so a station held on it moves whenever the robot leans. |

The original loop closed the fast term on `base_link`'s true linear velocity —
not a sensor that exists, and contaminated by exactly that `h·pitchRate` term.
It worked by accident: expanding the cascade, the contamination adds
`k_p·k_v·h ≈ 17.6` of pitch-rate feedback, so the robot was running with 4.5×
the damping the panel claimed. Replacing it with honest wheel odometry and
nothing else took the standing pitch swing from ±4° to ±15°, which is how the
smuggled term was found.

### Balance: a cascade with a station to keep

```
outer   vErr  = driveCmd − bodyV
        posErr = clamp(station − odom, ±0.25 m)
        trim  += k_i · vErr · dt                    (clamped to ±maxLean)
        want   = clamp(k_v·vErr + k_x·posErr + trim, ±maxLean)
        lean  += (want − lean) · dt/τ               τ = 0.10 s

inner   err    = pitch − lean
        u      = k_p · err + k_d · pitchRate

yaw     yawRef += turnCmd · dt
        rate    = turnCmd + clamp(k_yaw·(yawRef − yaw), ±1.5)
        diff    = (rate + k_yawRate·(rate − yawRate)) · (track/2)/R

        wheelL = u − diff,  wheelR = u + diff
```

**Standing still is a position problem, not a velocity one.** Velocity feedback
alone regulates speed to zero and is then indifferent to *where* zero happened;
the robot is free to wander. This is why wheeled bipeds put wheel displacement
in the state vector — DIABLO carries `x` and its integral in an 8-state LQR, and
Upkie's balancer holds station off wheel odometry as its second task, after
keeping the head straight. Adding `k_x` alone took the standing pitch swing from
±4.3° to ±0.5°: holding position turns out to steady the *pitch*, not just the
position, because the loop stops having to re-discover its equilibrium.

**The integrator stays on speed error.** Moving it onto station error is
tempting — it drives the standing offset to exactly zero — but then nothing
trims the speed loop and the robot cruises 17% fast. Speed error for the
integrator, station error for a proportional term, is the split that does both.

**There is no station while rolling.** Integrating the drive command into a
position setpoint means every metre the robot could not deliver — speed limit,
ramp, wall — is still owed when the stick comes back to centre, and it sprints
off to pay the debt. Instead the station is discarded whenever the drive command
is non-zero or the robot is still moving faster than 0.12 m/s, and re-latched
wherever it actually comes to rest.

**The outer loop is filtered, the fast term is not.** A 0.10 s lag on the lean
setpoint keeps the two loops from fighting; at 0.02 s the pitch swing triples and
at 0.4 s it falls over. But filtering the *speed* signal is fatal — 0.35 s of lag
on a loop with a 160 ms fall time constant topples it every time. Slow the
setpoint, never the state.

**Heading is held, not just commanded.** Turning slews a heading reference;
letting go holds whatever heading it was left on. Yaw drift after a turn went
from tens of degrees to under 1° in 8 seconds.

### The command envelope: what the robot may be asked for

Holding a drive key used to be a fall, and it was not a tuning problem. Wheel
speed is **one budget that balancing, travelling and turning all spend from**,
and the balance loop has to be paid first: to hold a lean the inner loop
commands wheel speed *on top of* the travelling speed, so a drive command that
pins the wheels at their ceiling leaves nothing to catch the body with. The
robot then falls over while tracking its setpoint perfectly.

With a stepper the ceiling that matters is torque, not step rate: above the
corner speed the available torque halves every time the speed doubles, so the
budget is taken as **twice the corner speed** (17.4 rad/s, where the drive has
half its torque left) rather than the 20 rad/s step-rate limit.

Three layers, all derived rather than tuned:

| Layer | Rule | Value here |
|---|---|---|
| speed | half the wheel budget is the balance loop's, half is yours | ±0.57 m/s |
| turn | a yaw rate costs `ω·(track/2)/R` of wheel speed; allow half of what travel may spend | ±1.62 rad/s |
| acceleration | accelerating *is* leaning — `atan(a/g)` of it — so spend 45% of the lean budget on it, leaving the rest for balancing and for the trim | 1.24 m/s² |

The static envelope cannot see combinations, so a **governor** sits under it: the
smoothed wheel-speed demand above 90% of the ceiling spends the envelope down —
fast, to a floor of 0.25 — and it is handed back over a couple of seconds. This
is what catches the cases arithmetic misses. Full drive and full turn together
shed the envelope to about half and the robot stays up at 0.54 m/s.

The sliders and the keyboard are bound to the live envelope, so the panel cannot
ask for a speed the robot will refuse, and the drive slider visibly retreats when
the governor sheds.

One thing that looks like it belongs here and does not: **capping the lean the
outer loop may ask for**. It is tempting — the launch overshoot comes from a
saturated lean setpoint — but that lean is the only thing that arrests speed, so
a robot that may not lean fully cannot stop. At 55% it fell off a 3 N·s shove it
had previously absorbed in 3 mm. The lean stays uncapped; the *speed* is what
gets limited.

### Two things that were not the controller at all

Half of what looked like a balance problem was underneath it:

- **The contact solver was not converging.** A seven-joint chain of stiff motors
  standing on two contact patches does not settle in the default handful of
  iterations, and what leaks is friction: the wheels slide across the floor
  without turning. At 8 iterations the robot slid **22 cm in 25 s** while its
  encoders read zero. At 16 it slides 3 mm, for about 10% more time per step.
  It reads exactly like a controller that cannot hold station, and no amount of
  tuning touches it. Set in `physics.js`, next to the joints that need it.
- **The robot fell asleep.** Rapier cannot tell "at rest" from "being actively
  held still", so once the balance loop was good enough the whole robot slept —
  and a sleeping body ignores its joint motors, so the sandbox froze and the
  controls did nothing. Tuning the loop makes this *more* likely, not less. The
  bodies are now created with `setCanSleep(false)`.

The second one is the more dangerous of the two, because it only appears once
everything else is right.

### Posture: the hips carry the trim

The centre of mass sits behind the axle, so a balancing robot leans nose-down
to hold station — 5° at the zero pose, 8–10° at the 0.30 m stance where the
leg geometry folds further. Beni's policy is given a base-pitch command and
keeps the body level; the cascade does it with one more slow integrator:
`hipTrim += k_posture · lean · dt` while at rest, applied on top of the leg
IK. The lean the balance loop holds is the angle the body needs to put the
centre of mass over the axle; the posture loop moves the axle instead, and
the balance loop's own integrator unwinds to zero. It has to be slow
(`k_posture` 0.3; at 0.6 it oscillates the pitch ±2.5°) and it only runs
when the drive command is zero, because while accelerating the lean is doing
its real job.

What it buys: a level chassis (the phone looks where the robot is going, not
at the floor), and a crouched robot that survives a 3 N·s shove instead of
falling to 2. What it costs: 12–15° of hip range at the 0.30 m stance, which
is why the crouch bottoms out near 0.26 m before the knee does — the hip hits
its 60° limit first. Part of that trim is the sandbox's own joint sag under
load (2.4° at the knee at 32 solver iterations), so the real robot will need
less.

### Springs, stance and latency

Three more things the sandbox models since the Beni review:

- **The knee springs** from the URDF's Gazebo tags, `tau = k (ref − angle)`,
  folded into each knee's position motor: two linear springs in parallel are
  one spring, `K + k` about the target that balances them. They are *not*
  applied as torques on the bodies, because Rapier reports a steady 0.15 rad/s
  of phantom pitch rate on a body held against a user torque, and the balance
  loop chased it across the floor at 4 cm/s. The **Knee springs** slider
  scales them; at 0 the servos carry everything.
- **The 0.30 m stance.** The URDF's zero pose is the standing-tall end of the
  workspace; the controller now boots to the middle of it. The ride-height
  command is slewed at 0.12 m/s because a step in it topples the robot.
- **Command latency**, a FIFO per channel between the loops and the joints.
  10 ms by default (the IMU's own sample interval). The cascade stands through
  50 ms once it is up, loses a step of fore-aft shove margin from 10 ms on,
  and fails the cold start — crouching from the zero pose while learning to
  balance — past 25 ms.

### The policy interface

`RobotController.observe()` builds the 34-value observation a learned policy
sees and `applyAction()` applies its seven outputs; the layout is the one in
`ml/env_mjx.py`, and `tools/check-policy.mjs` replays an exported fixture
through `sim/js/policy.js` to prove the browser runs the same network to
float32 precision. The observation is built only from what the real robot
can measure — chassis gyro, gravity, the command, the leg targets it last
sent (no servo feedback), the wheel rates, its last action, the pose
command, and the phone's gyro. Pick **Controller → Trained policy** on the
panel; if nothing has been exported to `sim/policy/` it says so and stays on
the cascade. See [`../ml/README.md`](../ml/README.md).

The policy shipped in `sim/policy/` is the first one that balances: 30 minutes
on a Modal L4, exported from its best iteration. In this sandbox it stands the
full 30 s test with the body level, and creeps backward at 0.25–0.6 m/s doing
it — it has learned balance, not station keeping. The cascade is still the
better controller on every row of the table above; the point of shipping the
policy is that the whole path from URDF to browser is proven.

### Defaults

| Gain | Value | Meaning |
|---|---|---|
| `k_p` | 90 | pitch error → wheel rad/s |
| `k_d` | 4 | pitch rate damping |
| `k_v` | 0.8 | body speed error → lean setpoint |
| `k_i` | 0.8 | lean trim integrator, on speed error |
| `k_x` | 0.3 | station error → lean setpoint |
| station window | 0.25 m | how far off station the position term may argue for |
| lean τ | 0.10 s | low-pass on the lean setpoint |
| `k_yaw` / `k_yawRate` | 4.0 / 0.35 | heading hold |
| balance reserve | 0.5 | share of wheel speed travel may not touch |
| accel share | 0.45 | share of the lean budget an acceleration may spend |
| governor | 0.90 / 15 / 0.4 | demand threshold, shed rate, recovery rate |
| max lean | 0.28 rad (16°) | |
| step-rate chase | 1.0 | N·m per rad/s of speed error: how hard the firmware ramps the step rate toward the command |
| motor corner | 8.7 rad/s | wheel speed above which the stepper's torque falls as 1/ω |
| servo stiffness | 40 | position motor, force-based |
| `k_posture` / max | 0.3 / 0.35 rad | hip trim per rad·s of held lean, and its ceiling |
| stance | 0.30 m | ride height at boot (URDF zero pose: 0.3815 m) |
| drop slew | 0.12 m/s | ride-height command rate limit |
| latency | 10 ms | command delay line |
| knee springs | 100 % | the URDF's `springStiffness` / `springReference`, scaled |

The first four are on the panel; the rest are properties of the machine rather
than things to tune, and live in `control.js`.

Below `k_p ≈ 50` the robot cannot catch itself at all — consistent with the
160 ms fall time constant. Below `k_v ≈ 0.55` it topples; below
`k_v = 1/(R·k_p) ≈ 0.12` the closed-loop DC gain actually inverts,

```
v = k_v · v_des / (k_v − 1/(R·k_p))
```

so commanding +0.6 m/s drives it backwards and away. `k_i` above ~2 puts the
pitch swing back up to ±9°, and `k_x` above ~1.0 starts to fight the fast term.

Drive and turn are **slew-limited** — 3 rad/s² on turn, and on drive whatever
`accelShare` of the lean budget works out to, 1.24 m/s² at the default lean. A
step change on the turn command topples the robot outright; ramping it is both
more realistic and the difference between "spins at 2.5 rad/s" and "falls over
at 2".

## Measured behaviour

Everything below was measured in-sandbox, not estimated, on clear ground away
from the obstacle course (spawned at y = 6 m: the default spawn faces a slalom
pillar 0.9 m ahead, and driving into it reads exactly like a controller that
cannot hold 16° of lean).

At the current defaults — 0.30 m stance, knee springs, posture trim, 10 ms
latency, 32 solver iterations:

| Test | Result |
|---|---|
| Stand still, 120 s | pitch **−0.05° ± 0.89°**, worst 1.4°; chassis level, hip trim 12°; drifts 0.9 m (the floor leak, below) |
| Track +0.30 / +0.45 / +0.56 m/s | 0.30 / 0.45 / 0.56 m/s, no stall while cruising |
| Stop from 0.30 / 0.45 / 0.56 m/s | **16 / 29 / 47 mm** of coast (was 155 / 245 / 311 at the tall stance), then holds the spot |
| 2 / 3 N·s shove | recovers |
| 4 N·s shove | **falls** at 10 ms latency; recovers at 0 ms. The torque ceiling, as sized, minus the delay |
| 3 / 4 / 5 N·s lateral shove | recovers; 6 falls |
| Crouch to 0.26 m and back | stable; below that the hip limit, not the knee, is the stop |
| 8° ramp at 0.15 m/s | climbs to the top |
| 8° ramp at 0.3 / 0.45 m/s | **falls at the lip** — a 30 mm box edge hit at speed, at every stance |
| 30 / 50 / 70 mm steps at 0.3 m/s | **rolls over all three** and back down (the tall stance fell at 30) |
| Latency 20 / 30 / 50 ms, warm | stands; shove margin 3 N·s; pitch wobble 1.4 / 1.7 / 2.2° |
| Latency 25 ms, cold start | falls while crouching from the zero pose |
| Balance controller off | falls immediately, as it should |

Before the Beni changes, at the 0.3815 m zero pose with no springs, no posture
loop and no latency: 5.08° ± 0.13° nose-down standing, 4 N·s fore-aft, 5 N·s
lateral, 155–311 mm stopping, fell at the 30 mm step. The gearmotor design
before that, with 179 mm wheels: 4.09° ± 0.45°, 0.88 m/s, 5 N·s, fell to a
5 N·s lateral shove.

### The limits are torque, and they are a hardware finding

Two of the rows above are the stepper's ceiling showing through:

- **The 5 N·s shove.** The drive has 0.9 N·m per wheel, 2× the static need —
  which is exactly the impact-recovery margin [`03-hardware.md`](03-hardware.md)
  asks for, so this is where it was always going to run out. More torque means
  a bigger motor or a 4:1 belt at the cost of top speed.
- **The 8° ramp's lip.** The climb itself is fine at 0.15 m/s with the stall
  share at 4 %; what falls is hitting the plate's edge at 0.3 m/s. On the real
  robot: approach ramps slowly, and treat the odometry as wrong after every
  ramp until the firmware can see a stall (TMC2209).

The steps are the opposite story: 30, 50 and 70 mm at 0.3 m/s, cleared with
the legs still passive. The difference from the tall stance that fell at
30 mm is geometry — a lower centre of mass, a shorter pendulum, and a knee
that the spring lets sag and recover instead of holding rigid. Active leg use
is still on the roadmap; it is no longer the only way up a kerb.

## What the sandbox is not

It is a design-review tool, not a validated simulation. Believing its absolute
numbers would be a mistake:

- **The floor leaks.** Standing still the robot creeps about 0.7 cm/s across
  the floor while its wheels turn a tenth of that — a Rapier constraint-solver
  artefact, halved by each doubling of solver iterations and never zero. Any
  "drift" figure here is the solver's, not the controller's.
- **The joints sag.** A loaded knee sits 2.4° below its servo target at 32
  iterations (6° at 16), independent of the servo stiffness — and the posture
  loop quietly absorbs it into the hip trim. The real robot's hobby servos
  hold to about a degree; expect less trim, not more.
- **The stepper is a curve, not a motor.** A torque ceiling that falls as 1/ω
  above a corner, and a chase rate — that is the whole model. No detent torque,
  no mid-band resonance, no microstepping ripple, and above all **no loss of
  sync**: where the real motor would skip and the odometry would be wrong, the
  sandbox pushes at the cap and counts the time. The *stepper stall* readout is
  a warning, not a simulation of what happens next.
- **The servos are ideal.** Position motors with no backlash, no deadband, no
  bandwidth limit. Real hobby servos have all three, and backlash in particular
  will change the balance behaviour.
- **The sensing is perfect and instantaneous.** Pitch and pitch rate come
  straight out of the physics engine. There is no IMU noise, no bias drift, no
  filter lag, and no control-loop latency — and on the real robot the estimator
  is likely to be harder than the controller.
- **The tyres are rigid cylinders** with Coulomb friction. No deformation, no
  slip curve, no contact patch.
- **The floor leaks.** Even at 16 solver and 4 friction iterations the standing
  robot slides 1–2 mm/s without its wheels turning, so over two minutes it ends
  up ~290 mm from where it started while its odometry insists it has held
  station — and it drives the wheels backwards trying to correct a drift it
  cannot see. That is contact-constraint drift, not a control error and not
  something the real robot does; more iterations reduce it and none remove it.
  It is also why "the robot creeps" is a claim to check against the encoders
  before blaming the controller.
