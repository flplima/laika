"""The robot for MuJoCo, built from the URDF — the same file the sandbox drives.

MuJoCo reads URDF natively; what it cannot read is added here: a floor, a free
joint on the base, the collision policy (only the tyres touch the floor; a
fall is detected by attitude, not by contact), and the knee springs, which
the URDF carries in Gazebo per-joint tags that MuJoCo ignores. Joint limits,
masses, inertias and link geometry come straight from the URDF.
"""

from __future__ import annotations

import copy
from pathlib import Path
import xml.etree.ElementTree as ET

import mujoco
import numpy as np

HERE = Path(__file__).resolve().parent
URDF_DIR = HERE.parent / "urdf"
URDF = URDF_DIR / "two_wheel_leg_robot.urdf"

# The policy's four leg slots, in action order shared with sim/js/control.js
# (ACTION_DIM there). A body without knees fills fewer of them: the hip-only
# body its two hips, the no-legs and two-cube bodies none — see
# leg_joints_for().
LEG_JOINTS = ("hip_left", "hip_right", "knee_left", "knee_right")
WHEEL_JOINTS = ("wheel_left", "wheel_right")
NECK_JOINT = "neck_tilt"
ACTION_JOINTS = (*LEG_JOINTS, *WHEEL_JOINTS, NECK_JOINT)


def urdf_path(urdf: str | Path | None = None) -> Path:
    """A URDF by path, by file name in ../urdf, or the project's model."""
    if not urdf:
        return URDF
    p = Path(urdf)
    return p if p.is_absolute() or p.exists() else URDF_DIR / p.name


def leg_joints_for(extras: dict) -> dict[str, str]:
    """Which real joint fills each leg slot of the policy for this body."""
    o = extras["origins"]
    if "knee_left" in o:
        return {n: n for n in LEG_JOINTS}
    if "hip_left" in o:
        return {"hip_left": "hip_left", "hip_right": "hip_right"}
    return {}
# The sandbox's stance: see RobotController.stanceDrop.
STANCE_RIDE = 0.30


def read_urdf_extras(path: Path = URDF) -> dict:
    """Joint efforts, velocity limits and the Gazebo spring/friction tags."""
    root = ET.parse(path).getroot()
    limits, springs, friction, origins = {}, {}, {}, {}
    for j in root.findall("joint"):
        o = j.find("origin")
        origins[j.get("name")] = np.array([float(v) for v in (o.get("xyz", "0 0 0") if o is not None else "0 0 0").split()])
        lim = j.find("limit")
        if lim is not None:
            limits[j.get("name")] = {
                "lower": float(lim.get("lower", -np.pi)),
                "upper": float(lim.get("upper", np.pi)),
                "effort": float(lim.get("effort", 10)),
                "velocity": float(lim.get("velocity", 10)),
            }
    for g in root.findall("gazebo"):
        ref = g.get("reference")
        k = g.find("springStiffness")
        if k is not None:
            springs[ref] = {"k": float(k.text), "ref": float(g.find("springReference").text)}
        mu = g.find("mu1")
        if mu is not None:
            friction[ref] = float(mu.text)
    return {"limits": limits, "springs": springs, "friction": friction, "origins": origins}


def build_model(path: Path = URDF, collide_links: tuple[str, ...] = ("wheel_left_link", "wheel_right_link")) -> mujoco.MjModel:
    extras = read_urdf_extras(path)
    spec = mujoco.MjSpec.from_file(str(path))
    spec.compiler.fusestatic = True          # lump fixed links, as the sandbox does
    spec.compiler.discardvisual = False
    spec.compiler.balanceinertia = True
    spec.option.timestep = 0.002
    spec.worldbody.add_geom(name="floor", type=mujoco.mjtGeom.mjGEOM_PLANE, size=[10, 10, 0.1], friction=[1.0, 0.005, 0.0001])
    spec.body("base_footprint").add_freejoint()
    # Everything else is edited on the compiled model: a spec whose geoms were
    # retyped crashes the interpreter at exit, and the spec's XML export loses
    # the lumped inertials. The model is copied out so the spec can go first.
    m = copy.deepcopy(spec.compile())
    del spec

    collide = {m.body(n).id for n in collide_links}
    for g in range(m.ngeom):
        body = int(m.geom_bodyid[g])
        if body == 0:
            continue
        if body in collide:
            # MJX has no cylinder-plane pair; a sphere of the tyre radius
            # rolls on flat ground exactly as the cylinder does.
            m.geom_type[g] = mujoco.mjtGeom.mjGEOM_SPHERE
            m.geom_size[g] = [m.geom_size[g][0], 0, 0]
            m.geom_friction[g] = [extras["friction"].get(m.body(body).name, 1.0), 0.005, 0.0001]
            m.geom_priority[g] = 1
            m.geom_rbound[g] = m.geom_size[g][0]
        else:
            m.geom_contype[g] = 0
            m.geom_conaffinity[g] = 0
    # Joint springs: tau = -stiffness * (q - qpos_spring).
    for name, sp in extras["springs"].items():
        j = m.joint(name)
        m.jnt_stiffness[j.id] = sp["k"]
        m.qpos_spring[j.qposadr[0]] = sp["ref"]
    return m


def tyre_geom(m: mujoco.MjModel, link: str = "wheel_left_link") -> int:
    body = m.body(link).id
    return next(g for g in range(m.ngeom) if m.geom_bodyid[g] == body)


class Kinematics:
    """The sandbox's leg IK, so the stance pose is the same number in both."""

    def __init__(self, m: mujoco.MjModel, extras: dict):
        o = extras["origins"]
        self.base_z = float(o["base_to_footprint"][2])   # chassis centre above the footprint
        self.wheel_radius = float(m.geom_size[tyre_geom(m)][0])
        # Only a knee gives a ride-height workspace; every other body stands
        # at its URDF height and its leg slots hold zero.
        self.kind = "knee" if "knee_left" in o else "fixed"
        if self.kind != "knee":
            self.ride_range = (self.base_z, self.base_z)
            return
        knee, axle = o["knee_left"], o["wheel_left"]    # thigh frame; shin frame
        self.k = np.array([knee[0], knee[2]])
        self.a = np.array([axle[0], axle[2]])
        self.knee_limit = extras["limits"]["knee_left"]
        self.hip_limit = extras["limits"]["hip_left"]
        self.hip_z = float(o["hip_left"][2])             # below the chassis centre
        self.ride_range = None                           # the env's COMMAND range applies

    def leg_vector(self, q2: float) -> np.ndarray:
        c, s = np.cos(q2), np.sin(q2)
        return np.array([self.k[0] + self.a[0] * c + self.a[1] * s, self.k[1] - self.a[0] * s + self.a[1] * c])

    def drop_for(self, q2: float) -> float:
        return float(np.linalg.norm(self.leg_vector(q2)))

    def solve_leg(self, drop: float) -> tuple[float, float]:
        lo, hi = self.knee_limit["lower"], self.knee_limit["upper"]
        drop = float(np.clip(drop, self.drop_for(lo), self.drop_for(hi)))
        for _ in range(40):
            mid = (lo + hi) / 2
            if self.drop_for(mid) < drop:
                lo = mid
            else:
                hi = mid
        q2 = (lo + hi) / 2
        v = self.leg_vector(q2)
        q1 = float(np.clip(np.arctan2(v[0], -v[1]), self.hip_limit["lower"], self.hip_limit["upper"]))
        return q1, q2

    def stance(self, ride: float = STANCE_RIDE) -> tuple[float, float]:
        if self.kind != "knee":
            return 0.0, 0.0
        return self.solve_leg(ride - self.wheel_radius + self.hip_z)


if __name__ == "__main__":
    import sys
    path = urdf_path(sys.argv[1] if len(sys.argv) > 1 else None)
    m = build_model(path)
    ex = read_urdf_extras(path)
    kin = Kinematics(m, ex)
    print(f"{m.nbody} bodies, {m.njnt} joints, {m.body_subtreemass[1]:.3f} kg, wheel r {kin.wheel_radius}")
    print("stance hip/knee:", kin.stance())
    print("springs:", ex["springs"])
