# 04 · Review findings

The imported URDF had eleven defects. All are fixed in
`urdf/two_wheel_leg_robot.urdf`, each marked `FIX:` at the site of the change.
The original is preserved at `urdf/two_wheel_leg_robot.imported.urdf`.

Every finding below is reproduced mechanically (14 lines for 11 findings —
four of them fire once per leg):

```bash
$ node tools/check-urdf.mjs urdf/two_wheel_leg_robot.imported.urdf
  FAIL  double hyphen inside an XML comment near offset 4068
  FAIL  double hyphen inside an XML comment near offset 6211
  FAIL  shin_left:  visual pitch -0.4636 rad, geometry needs -0.4619
  FAIL  shin_right: visual pitch -0.4636 rad, geometry needs -0.4619
  FAIL  wheel_left_link:  <surface> inside <collision> is SDF, not URDF …
  FAIL  wheel_right_link: <surface> inside <collision> is SDF, not URDF …
  FAIL  wheel radius 0.085 m but the axle sits 0.0895 m up — the robot spawns 4.5 mm off the floor
  FAIL  base_link:      inertia disagrees with its box by 26% of the largest term …
  FAIL  powerbank_link: inertia disagrees with its box by 24% …
  FAIL  head_link:      inertia disagrees with its box by 52% …
  FAIL  thigh_left / thigh_right: inertia disagrees with its box by 36% …
  FAIL  shin_left  / shin_right:  inertia disagrees with its box by 35% …
  14 problem(s)
```

Two findings (1 and 2 below) are about *intent* rather than arithmetic and
cannot be detected automatically; they came from reading the URDF's own comments
against the 3D scene.

---

## 1 · Body mass counted twice — 1.13 kg of phantom mass

**Severity: high.** `base_link` declared 2.30 kg with the comment
*"chassis + power bank + Arduino, lumped"*. But `powerbank_link` (1.10 kg) and
`arduino_link` (0.030 kg) are separate child links with their own inertials, so
that 1.13 kg was counted twice. The model weighed **5.23 kg** instead of 4.10 —
28 % heavy, all of it in the worst possible place for a balancing robot.

Fixed by making `base_link` structure-only at **1.170 kg**, so the assembly
still totals the intended 2.30 kg with the mass in the right places. The
hand-tuned inertial offset `xyz="-0.018 0 -0.005"` was dropped at the same time:
with the power bank modelled where it actually sits, the rearward centre of mass
falls out of the geometry instead of being asserted. The derived offset is
−12 mm, close to the −18 mm the author had guessed.

## 2 · Head mass counted twice — 0.33 kg

**Severity: medium.** Same shape of error: `head_link` declared 0.520 kg for a
case described as enclosing the mini PC, while `mini_pc_link` (0.130 kg) and
`phone_link` (0.199 kg) hang off it as separate links. Fixed by making
`head_link` the shell only at **0.191 kg**, preserving the author's 0.520 kg
total for the head assembly.

## 3 · Wheel radius disagrees with the kinematic chain — 4.5 mm

**Severity: high.** The collision and visual cylinders used `radius="0.085"`,
but summing the joint offsets from `base_footprint` puts the axle at exactly
**0.0895 m**. The robot therefore spawns 4.5 mm below the floor and every
simulator resolves that as an initial penetration — a jolt at t = 0, or a robot
that sinks.

0.0895 is not a typo in the chain: the 3D scene names it `RIB` and builds the
tyre as an 85 mm carcass with 28 tread ribs standing 4.5 mm proud. **0.0895 is
the rolling radius.** Fixed by using it for both visual and collision.

`check-urdf.mjs` now enforces the identity `Σ joint z-offsets == wheel radius`,
so this class of error cannot come back silently.
(The build has since moved to a 130 mm RC wheel and `base_link` to 0.3815 m —
the same identity, closed on 0.065.)

## 4 · Wheel inertia was for the old radius

**Severity: medium.** Consequence of fixing 3. The declared
`ixx = izz = 5.4e-4`, `iyy = 1.0e-3` are exactly the uniform-cylinder values for
r = 0.085. Rescaled to r = 0.0895: `ixx = izz = 5.944e-4`, `iyy = 1.1214e-3`.

Note `iyy` is the spin axis — the visual is rolled 90° about x, so the cylinder
axis is **y**, and `iyy = ½mr²`. Getting that assignment wrong is an easy and
invisible mistake; it makes the wheels twice as hard to spin up as they should
be.

## 5 · Power bank `izz` wrong by 73 %

**Severity: medium.** Declared `izz = 0.0025`. A uniform 48 × 116 mm
cross-section at 1.10 kg gives `(m/12)(0.048² + 0.116²) = 0.001445`. The other
two axes were correct to three figures, so this is a slip in one term rather
than a different modelling assumption. Corrected, along with `ixx`/`iyy` to full
precision.

## 6 · Head inertia inconsistent with its own geometry

**Severity: low.** Off by up to 52 % against a uniform box. It had to be
recomputed anyway once the mass changed (finding 2), so it is now derived
exactly for a 0.062 × 0.176 × 0.098 box at 0.191 kg, about the shell centre.

## 7 · `base_link` inertia inconsistent — 26 %

**Severity: low.** Same story; recomputed for the corrected 1.170 kg.

## 8 · Tyre friction written in SDF, silently ignored

**Severity: medium.** Both wheels carried

```xml
<collision>
  <geometry><cylinder radius="0.085" length="0.038"/></geometry>
  <surface><friction><ode mu="1.2" mu2="1.0"/></friction></surface>
</collision>
```

`<surface>` is **SDF, not URDF**. URDF parsers drop unknown children without
complaint, so the tyres would silently take the simulator's default friction —
and a balancing robot's behaviour is dominated by tyre grip. This is the worst
kind of defect: the file looks like it specifies friction, and it does not.

Moved to the URDF-legal form:

```xml
<gazebo reference="wheel_left_link"><mu1>1.2</mu1><mu2>1.0</mu2></gazebo>
```

## 9 · Shin visual pitch off by 0.0017 rad

**Severity: cosmetic.** `rpy="0 -0.4636 0"` is `−atan(0.5)` — a 1:2
approximation. The real offset is 58 : 116.5, giving **−0.461929**. The drawn
shin missed its own axle by about 0.1°. Corrected on both legs; the thigh's
`0.501` was likewise tightened to `0.5007`.

## 10 · Leg inertia written for an upright segment

**Severity: medium.** Both thigh and shin declared `ixx = iyy` with a small
`izz` and no off-diagonal terms — the tensor of a rod lying along **z**. But the
segments are drawn at 0.5007 and −0.4619 rad. Rotating a uniform box into the
link frame changes the picture substantially:

| | declared | correct |
|---|---|---|
| thigh `ixx` | 2.400e-4 | 1.812e-4 |
| thigh `izz` | 4.000e-5 | 7.861e-5 |
| thigh `ixz` | **0** | **−8.017e-5** |
| shin `izz` | 4.500e-5 | 8.841e-5 |
| shin `ixz` | **0** | **9.961e-5** |

The missing `ixz` cross term is the largest error — `izz` being 2× off is the
second. Found only after `check-urdf.mjs` was taught to rotate the expected
tensor by the visual's own `rpy` before comparing; the earlier axis-aligned
comparison waved it through because `ixx ≈ iyy` for a near-rod either way.

## 11 · Not well-formed XML

**Severity: high (portability).** Two section headers were written as

```xml
<!-- ---- left leg ---- -->
```

`--` is illegal inside an XML comment. `xmllint` refuses the file outright, and
so does any spec-conforming parser — including the browser `DOMParser` the
simulator uses. It happens to survive the lenient TinyXML parser that most ROS
tooling uses, which is exactly why it went unnoticed.

---

## Deliberately not changed

Three things were left alone at review time because they were design decisions
rather than corrections. All three have since been decided:

- **No IMU link** → added as `imu_link`, MPU-6050 on the chassis floor. The
  reasoning is in [`03-hardware.md`](03-hardware.md#imu--decided-was-the-designs-biggest-hole).
- **`camera_link` is not a ROS optical frame** → `camera_optical_frame` added as
  a child with `rpy="-1.5708 0 -1.5708"`. Both frames are published: body
  convention for everything here, optical convention for vision tooling.
- **Thigh and shin have no `<collision>`** → added, matching the visuals. This
  does make self-collision expressible, and the knee limits still permit poses
  that fold the leg into itself; that remains
  [open](06-roadmap.md) and needs checking against the physical linkage.
