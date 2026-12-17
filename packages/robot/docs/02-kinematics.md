# 02 · Kinematics

Frames follow ROS: **x forward, y left, z up**; metres and radians. Joint zero is
the pose the 3D model was drawn in — standing, knees bent rearward.

## Link tree

```
base_footprint                        on the ground
└── base_link            +0.3815 z    chassis centre
    ├── powerbank_link   −0.026 x     fixed
    ├── arduino_link     +0.018 x, +0.030 y, −0.090 z   fixed
    ├── imu_link         +0.018 x, −0.045 y, −0.096 z   fixed
    ├── head_link        +0.135 z     neck_tilt  (revolute, y) — the pivot is inside the hood
    │   └── phone_link   +0.0205 x, +0.035 z           fixed
    │       └── camera_link  +0.005 x, +0.068 y        fixed
    │           └── camera_optical_frame   rpy −90° 0 −90°   fixed
    ├── thigh_left       ±0.118 y, −0.094 z   hip_left   (revolute, y)
    │   └── shin_left    −0.058 x, −0.106 z   knee_left  (revolute, y)
    │       ├── motor_left_link  +0.0313 x, −0.042 y, −0.0628 z   fixed — the stepper, 60 mm up the shin
    │       └── wheel_left_link  +0.058 x, +0.035 y, −0.1165 z  wheel_left (continuous, y)
    └── thigh_right / shin_right / wheel_right_link — mirrored in y
```

18 links, 17 joints, 7 of them actuated. Every axis is `(0, 1, 0)`: this is a
purely sagittal machine, with no roll or yaw degree of freedom anywhere. That is
a design fact with consequences — see *Failure modes* below.

## Joint table

| Joint | Type | Limits (rad) | Limits (deg) | Effort | Velocity |
|---|---|---|---|---|---|
| `neck_tilt` | revolute | −0.52 … 0.52 | ±29.8° | 2.9 N·m | 4.0 rad/s |
| `hip_left` / `hip_right` | revolute | −1.05 … 1.05 | ±60.2° | 2.9 N·m | 4.0 rad/s |
| `knee_left` / `knee_right` | revolute | −1.75 … 0.35 | −100.3° … 20.1° | 2.9 N·m | 4.0 rad/s |
| `wheel_left` / `wheel_right` | continuous | — | — | 0.9 N·m | 20 rad/s |

The servo figure is one 35 kg·cm servo at 6 V, used at all five joints. The
wheel `effort` is the stepper's usable torque at the wheel at low speed; it
falls as 1/speed above 8.7 rad/s, which the sandbox models and the URDF cannot
express. The `velocity` is the step-rate ceiling, 1.3 m/s, which the robot
never reaches — see [`03-hardware.md`](03-hardware.md).

## Leg geometry

The leg is a two-link chain with a fixed-length thigh and shin. Both segment
lengths are implied by the joint offsets, and both agree with the drawn box
lengths — verified, not assumed:

| Segment | Offset (x, z) | Length | Pitch from vertical |
|---|---|---|---|
| hip → knee (thigh) | (−0.058, −0.106) | `hypot` = **0.120830 m** | `atan2(0.058, 0.106)` = **0.500668 rad** (28.68°) |
| knee → axle (shin) | (+0.058, −0.1165) | `hypot` = **0.130139 m** | `−atan2(0.058, 0.1165)` = **−0.461929 rad** (−26.47°) |

The leg folds into a shallow Z: the knee is 58 mm *behind* the hip and the axle
58 mm *in front of* the knee, so at joint zero the axle sits directly below the
hip and the two horizontal offsets cancel exactly.

`tools/check-urdf.mjs` re-derives all four numbers from the joint origins and
compares them to the geometry, which is how the original's 0.0017 rad shin-pitch
error was caught.

## Standing height, and why 0.3815 is not arbitrary

Summing the chain at joint zero:

```
base_link            z = 0.3815
hip                  z = 0.3815 − 0.094             = 0.2875
knee                 z = 0.2875 − 0.106             = 0.1815
axle                 z = 0.1815 − 0.1165            = 0.0650
```

0.065 m is exactly the RC wheel's rolling radius, so the wheel touches the
ground and `base_footprint` lands on z = 0. The checker enforces the identity
`Σ joint z-offsets == wheel radius`; the imported design's 179 mm wheel put
`base_link` at 0.406, and when the wheel changed, this number had to.

Top of the head: `0.3815 + 0.135 + 0.035 + 0.098/2 = 0.600 m`. The hood's
bottom edge is 14 mm below the pivot, 16 mm above the chassis top plate.

## Ride-height workspace

With the axle held directly below the hip, the leg has one free parameter. Let
`k = (−0.058, −0.106)` (knee in thigh frame) and `a = (+0.058, −0.1165)` (axle in
shin frame). For a knee angle `q₂`:

```
v(q₂) = k + R_y(q₂)·a          drop  d = |v|          hip  q₁ = atan2(vₓ, −v_z)
```

`d²` expands to `|k|² + |a|² + 2·A·cos(q₂ − φ)` with `A = 0.015725` and
`φ = 0.9631 rad`, so `d` is **monotonically increasing** across the whole legal
knee range — which is why the simulator's IK can just bisect on `q₂`.

| | knee `q₂` | drop `d` | body height |
|---|---|---|---|
| fully folded | −1.75 rad | 0.0542 m | **0.213 m** |
| joint zero | 0 | 0.2225 m | **0.3815 m** |
| fully extended | +0.35 rad | 0.2381 m | **0.397 m** |

The sandbox does not stand at joint zero. Its default stance is **0.30 m**
(hip +30°, knee −57°), three and a half wheel radii up — Beni stands at
three — which shortens the pendulum, lowers the centre of mass and leaves room
to stand *up* as well as crouch. The hips are then trimmed a further 10–15° by
the posture loop so the chassis sits level instead of 5–10° nose-down; see
[`05-simulator.md`](05-simulator.md#posture-the-hips-carry-the-trim).

Two things worth noticing:

- The useful range is lopsided. Standing tall buys only **17 mm** over the rest
  pose; crouching buys **168 mm**. The rest pose is already near full extension.
- The fold at −1.75 rad is geometrically valid but almost certainly not
  mechanically valid — at that angle the shin is nearly folded back onto the
  thigh and the wheel would foul the thigh plates — and so would the stepper,
  which now sits 60 mm up the shin. The URDF has no self-collision geometry to
  prevent it. Treat 0.213 m as a number the model permits, not one the hardware
  does.

## Mass and balance

| Link | Mass | Note |
|---|---|---|
| `base_link` | 0.850 kg | chassis structure, hip and neck servos, boards, converters |
| `powerbank_link` | 1.100 kg | at x = −0.0155, standing on end; **unverified**, see [hardware](03-hardware.md) |
| `arduino_link` | 0.030 kg | |
| `imu_link` | 0.003 kg | MPU-6050 |
| `head_link` | 0.130 kg | the hood, shell only |
| `mini_pc_link` | 0.200 kg | estimated — weigh the real part |
| `phone_link` | 0.199 kg | |
| `thigh_left` / `thigh_right` | 0.170 kg each | plates, knee servo, bracket |
| `shin_left` / `shin_right` | 0.190 kg each | plates, bearings, pulleys, belt, axle |
| `motor_left_link` / `motor_right_link` | 0.280 kg each | NEMA 17, 60 mm up the shin from the axle |
| `wheel_left_link` / `wheel_right_link` | 0.200 kg each | RC wheel, listing figure |
| **Total** | **4.573 kg** | |

The mass is **top-heavy and rearward**. Roughly 2.9 kg sits in the chassis and
head, all of it above the hip; the 1.1 kg power bank sits 26 mm behind centre,
and the two steppers hang 27 mm behind the axle. The combined centre of mass
lands **15 mm behind the axle line**.

That offset is small but it dominates the control problem: **the robot's true
balance point is not "upright"**. Geometrically the static balance point is
**3.4° nose-down** — the angle that brings the centre of mass over the contact
patch. In simulation the loop settles nearer **5°**, the extra being what it
takes to overcome rolling resistance and joint damping as well.

It is also robust: sweeping the power bank from 1.1 to 1.6 kg moves the static
trim only from 3.4° to 3.6°, because the bank sits just 15 mm off centre.
Total mass is the number that actually matters, and it drives the motor and
servo sizing. A balance controller that servos pitch to zero will fight this
forever and drift backwards. The fix is structural, not a gain — see
[`05-simulator.md`](05-simulator.md).

Inverted-pendulum timescale, for sizing the control loop: the centre of mass
sits **251 mm** above the axle, so `ω = √(g/L) = 6.26 rad/s` and the robot falls
with a time constant of **160 ms**. Anything slower than that will not catch it.

Moving the motors from the axle up onto the shin lengthened the pendulum by
7 mm (the gearmotor design had 244 mm); the smaller wheel lowered everything
else by 24.5 mm, but that is a change in ground clearance, not in the lever.

## Failure modes the geometry guarantees

- **No roll authority.** Every joint axis is `y`. Nothing in the robot can
  resist or correct a sideways push; a lateral disturbance is unrecoverable by
  actuation alone. Confirmed in simulation — a 7 N·s lateral impulse tips it
  over with the balance loop running perfectly. The 350 mm track and the lower
  stance of the RC-wheel build push that beyond 5 N·s, which is as far as it
  was tested.
- **No yaw sensor, no yaw control.** Turning is open-loop differential wheel
  speed. The 60 mm tyres on a 350 mm track scrub when spinning in place, and the
  achieved yaw rate is a poor match for the commanded one — the sandbox drifts
  24° after a 1.5 rad/s turn is released.
- **Nothing prevents self-collision.** The leg segments now carry `<collision>`
  geometry, but the knee range still allows poses that fold the shin into the
  thigh and the leg into the chassis — and the stepper body now lives on the
  shin, where a deep crouch would drive it into the thigh plates. The limits
  need checking against the physical linkage, not the drawing.

## The two cubes' neck: pan below tilt

Everything above is the legged model. The two cubes (`two_cube_robot.urdf`,
the sandbox's body) have a two-joint neck, and it is the one yaw axis on the
robot:

```
base_link
└── neck_link        (0.042, 0, 0.0895)   neck_pan   (revolute, z) — the printed hub and turntable, the tilt MG996R lying on it
    └── head_link    +0.015 z             neck_tilt  (revolute, y)
```

| Joint | Type | Limits (rad) | Limits (deg) | Effort | Velocity |
|---|---|---|---|---|---|
| `neck_pan` | revolute | −1.57 … 1.57 | ±90° | 0.21 N·m | 10 rad/s |
| `neck_tilt` | revolute | −0.44 … 0.52 | 25° up, 30° down | 1.0 N·m | 6 rad/s |

Pan is below tilt, the usual order: a look to the side stays level at any
tilt, gravity loads only the tilt servo, and the pan servo stays down in the
module. Positive pan is the robot's left. The pan axis is 2 mm above the
module's top edge, 42 mm ahead of the centre; the tilt axis is 15 mm above it.
±90° is the MG90S's own travel at 1:1; nothing on the robot cuts it shorter
(the head stays 27 mm or more inside the arms in every pose, 49 mm when
level; the optional sunglasses' tips 8 mm, at their closest). The pan needs
inertia, not gravity: ~5.5e-4 kg·m² about the axis, ~6.6e-4 with the
sunglasses on, 0.02 N·m at the controller's 30 rad/s². The MG90S gives about
ten times that. See [`07-no-legs.md`](07-no-legs.md#the-neck-pan-and-tilt).

## v2: the two cubes on legs (future)

`two_cube_v2_robot.urdf` is the two cubes standing on two wheel-legs. Above
the hips nothing moves differently; below them, per side:

```
base_link
└── thigh_<side>              (0.0234, ±0.097, −0.060)    hip_<side>    (revolute, y)
    └── shin_<side>           (−0.1073, 0, −0.0538)       knee_<side>   (revolute, y)
        ├── motor_<side>_link (on the shin, 32 mm from the knee, outboard)
        └── wheel_<side>_link (0.0713, ±0.050, −0.1087)   wheel_<side>  (continuous, y)
```

| Joint | Limits (rad) | Effort | Velocity |
|---|---|---|---|
| `hip_*` | −0.70 … 0.70 | 2.9 N·m | 4 rad/s |
| `knee_*` | −0.66 … 0.90 | 2.9 N·m, plus the spring 0.70 N·m/rad × (2.07 − angle) | 4 rad/s |
| `wheel_*` | continuous | 0.77 N·m | 20 rad/s |

Thigh 120 mm, shin 130 mm. Joint zero is the stance, `base_link` 0.285 m up,
the knees behind the hips. Track 294 mm.

The IK is closed form and has **two inputs**, not one: how far the axle is below
the hip, and how far fore or aft. The legged model above only ever puts the
axle straight under the hip and trims the rest with a slow hip angle; here the
second input is the trim. The controller moves the axle under the centre of mass
(at most 50 mm/s, ±35 mm), so the module stands level in every arm pose
and at every height. It settles 13 mm behind the module's centre when
crouched, 11 mm at the stance and 4 mm when tall.

The sandbox's range is 0.225 to 0.340 m. Below it the motor nears the thigh;
above it the robot still stands, but the pendulum gets longer and it rocks
more.

## v3: two separate arms (future)

`two_cube_v3_robot.urdf` is v2 with the joined arms taken off and an arm on each
side wall. Each is a chain of its own; nothing is shared and nothing joins the
hands. Per side:

```
base_link
└── shoulder_<side>             (0.060, ±0.121, 0.075)   shoulder_yaw_<side>    (revolute, z)
    └── upper_arm_<side>        (0, 0, 0)                shoulder_pitch_<side>  (revolute, y)
        └── forearm_<side>      (0, 0, 0.130)            elbow_<side>           (revolute, y)
            └── hand_<side>     (0, 0, 0.120)            wrist_<side>           (revolute, y)
                ├── jaw_a_link_<side>  (0, +0.012, 0.042)  jaw_a_<side>         (revolute, x)
                └── jaw_b_link_<side>  (0, −0.012, 0.042)  jaw_b_<side>         (revolute, x)
```

| Joint | Limits (rad) | Effort | Velocity |
|---|---|---|---|
| `shoulder_yaw_*` | −0.80 … 1.57, positive outward on both sides | 1.0 N·m | 2 rad/s |
| `shoulder_pitch_*` | −0.40 … 2.60 | 2.0 N·m | 1.5 rad/s |
| `elbow_*` | −0.35 … 2.50 | 2.0 N·m | 2 rad/s |
| `wrist_*` | −1.55 … 1.55 | 0.34 N·m | 3 rad/s |
| `jaw_a_*`, `jaw_b_*` | −0.42 … 0.40 | 0.17 N·m each | 4 rad/s |

Zero is the arm straight up. Pitch, elbow and wrist are positive forward and down,
each from the limb before it. Jaws at zero: pads parallel, 50 mm apart; −0.36 the tips
meet; 0.38 is 89 mm. One servo drives both jaws through a pair of gears, so the
controller always gives them the same angle.

Because the first joint turns about the vertical, an arm always moves in one vertical
plane. The IK is closed form: the turn is the direction to the target, and what is
left is a two-link arm and a wrist. The hand has no roll and no turn of its own: it
meets an object from the direction its shoulder is in.

### v3's legs

The hips, knees, plates and leg IK are v2's. What differs, so that it can stand on
[one leg](07-no-legs.md#standing-on-one-leg):

| | v2 | v3 |
|---|---|---|
| `wheel_*_link`, y of the disc's middle | ±147 mm, 67 mm wide | **±52 mm**, 24 mm wide |
| Track | 294 mm | **104 mm** |
| `outrigger_*_link` | none | r 42 mm, y ±125 mm, fixed to the wheel: one axle |
| `hip_*`, `knee_*` effort | 2.9 N·m | 4.0 N·m |
| Knee spring | 0.70 N·m/rad | 0.85 N·m/rad |

Both discs of one leg touch a flat floor when the robot leans **16.1°**:
its tangent is (62.5 − 42) / (129 − 58), taken at the outer edges of the two contact
patches. They are then 73 mm apart. Two sizes on one axle roll as a cone: it
goes round a point 225 mm away (calculated).

### v3's reach

From the shoulder to the pads it is 348 mm. With the hand pointing nearly straight
down, it reaches the floor 100 to 256 mm ahead of the module's centre at a ride
height of 225 mm, 100 to 214 at 255, and only 100 to 120 at the stance (calculated).
