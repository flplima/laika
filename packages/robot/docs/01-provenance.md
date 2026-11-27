# 01 · Provenance

## Where the design came from

The body was designed in a **Claude Design** project — a 3D model authored as a
three.js scene, with a URDF exported alongside it.

| | |
|---|---|
| Project | *DIY Two-Wheeled Robot* |
| Project ID | `1a760dee-9b3c-4cf8-9d44-8af1280b5fb9` |
| Type | `PROJECT_TYPE_PROJECT` (a design project, not a design system) |
| Imported | 2026-09-01 |

Imported over the `claude_design` MCP (`https://api.anthropic.com/v1/design/mcp`,
authorised with `/design-login`), read-only. Nothing was written back.

## Files in the source project

| Path | What it is | Imported? |
|---|---|---|
| `two_wheel_leg_robot.urdf` | the kinematic + inertial model | **yes** — `urdf/` |
| `DIY Two-Wheel-Leg Robot.html` | three.js scene: the detailed visual model | read, not copied |
| `three-d-stage.js` | the design tool's viewer web component | no |
| `shots/08.png` | render of the assembled robot | no |
| `uploads/draw-*.png` (×5) | sketches the design was worked up from | no |

Only the URDF was brought across. The HTML scene is a *rendering* — it builds
~200 meshes including cable runs, vent slots, servo horns and tyre treads, and
it has no physics, no joint tree and no masses. It was read carefully because it
is the authority on the numbers (the URDF's comments say "dimensions taken from
the 3D model"), and cross-checking the two is what surfaced most of
[the defects](04-review-findings.md).

### What the scene told us that the URDF does not

The URDF lumps; the scene itemises. Facts recovered only from the scene:

- The **wheel is 179 mm across, not 170**: an 85 mm tyre with 28 tread ribs
  standing 4.5 mm proud (`WR + 0.002` with a 8 mm rib). The scene names its
  rolling radius `RIB = 0.0895` and places the axle there. The URDF's collision
  cylinder used the bare tyre. That is [finding 3](04-review-findings.md).
- The chassis is **six aluminium plates plus four corner posts**, not a solid
  box — which is why the structure-only mass had to be separated out of the
  lumped 2.30 kg.
- There is a **servo driver board** (6 servo headers) and a **USB-PD splitter**
  in the chassis. Neither appears in the URDF at all; they are inside the
  `base_link` mass.
- The power bank sits **against the rear plate** with its face forward, which is
  what pulls the centre of mass behind the axle — the single most important
  dynamic fact about this robot. See [`02-kinematics.md`](02-kinematics.md).
- The head contains a **mini PC stick** and mounts the phone on four clamps.

## Reproducing the import

```
DesignSync list_files  projectId=1a760dee-9b3c-4cf8-9d44-8af1280b5fb9
DesignSync get_file    projectId=…  path=two_wheel_leg_robot.urdf
```

The unmodified file is kept at `urdf/two_wheel_leg_robot.imported.urdf`. It is
**not** the file to use — it does not parse as strict XML and it has physics
defects — but keeping it makes the review auditable:

```bash
node tools/check-urdf.mjs urdf/two_wheel_leg_robot.imported.urdf   # 10 problems
node tools/check-urdf.mjs                                          # all checks passed
```
