# /// script
# requires-python = ">=3.10"
# dependencies = ["manifold3d==3.2.1", "numpy"]
# ///
"""The printed parts, the arm drive's and the eyes', as STL files for a print service.

    uv run tools/print-parts.py           # rewrite print/*.stl
    uv run tools/print-parts.py --check   # fail if the files are out of date

Millimetres. Every part stands in the file the way it should print: its
axis vertical, the face that goes on the bed at z = 0. print/README.md says
what each part is, how many to print and what to measure before ordering.
"""

import hashlib
import math
import struct
import sys
from pathlib import Path

import numpy as np
from manifold3d import CrossSection, FillRule, Manifold, set_circular_segments

set_circular_segments(96)
OUT = Path(__file__).resolve().parent.parent / "print"

# ------------------------------------------------------------------ the parts we buy
TUBE = 12.7            # 1/2" aluminium tube, outer diameter
WALL = 3.0             # side walls: 3 mm acrylic
B608 = (22.0, 7.0)     # 608ZZ: outer diameter, width
PULLEY_20T = 16.0      # GT2 20T, 8 mm bore, with its hub (measure yours)
ELBOW_30T = 16.0       # GT2 30T, 8 mm bore, with its hub (measure yours)

# ------------------------------------------------------------------ fits, for PETG
CLAMP = TUBE + 0.2     # a bore that grips the tube with grub screws
TURN = TUBE + 0.3      # a bore the tube turns in
SEAT = B608[0] + 0.1   # the 608's press fit
M3 = 3.4               # M3 passes
TAP = 2.8              # M3 screws into the plastic


def cyl(d, h, z=0.0):
    return Manifold.cylinder(h, d / 2).translate((0, 0, z))


def box(x0, x1, y0, y1, z0, z1):
    return Manifold.cube((x1 - x0, y1 - y0, z1 - z0)).translate((x0, y0, z0))


def radial(z, angle, r_out, d=TAP):
    """A hole from the outside in to the axis, at height z, pointing at angle (deg)."""
    h = Manifold.cylinder(r_out + 1, d / 2, circular_segments=24).rotate((0, 90, 0))
    return h.rotate((0, 0, angle)).translate((0, 0, z))


def bolt_circle(r, angles, d, h):
    out = None
    for a in angles:
        hole = cyl(d, h + 2, -1).translate((r * math.cos(math.radians(a)), r * math.sin(math.radians(a)), 0))
        out = hole if out is None else out + hole
    return out


# ------------------------------------------------------------------ 3. tube sleeves
# The tube drops into an open slot (18 mm) at the top of each side wall. The
# sleeve's body fills the slot, its flange sits on the wall's outer face; a
# loose ring sits on the inner face, and three M3 below the axis clamp the
# three together. The body is a little shorter than the wall, so the screws
# clamp the wall and not the sleeve's end. Same screw circle as the cut files
# (sim/js/acrylic.js): 13.5 mm, at 225, 270 and 315 degrees.
SLEEVE = {"flange": 34.0, "body": 17.8, "t": 2.0, "screws": (13.5, (225, 270, 315))}


def tube_sleeve():
    s = SLEEVE
    body_len = WALL - 0.3
    part = cyl(s["flange"], s["t"]) + cyl(s["body"], body_len, s["t"])
    r, angles = s["screws"]
    return part - cyl(TURN, 20, -5) - bolt_circle(r, angles, M3, s["t"])


def tube_ring():
    s = SLEEVE
    r, angles = s["screws"]
    return cyl(s["flange"], s["t"]) - cyl(TURN, 20, -5) - bolt_circle(r, angles, M3, s["t"])


# ------------------------------------------------------------------ 4. arm hubs
# One on each end of the tube, outside the walls: it grips the tube's end
# (two grub screws), holds the 608 the elbow shaft runs in, and two straps
# reach past the shaft's 20T pulley to a plate the upper arm bolts to. In
# the hub's frame z runs outward along the axis; the arm (and its belt) run
# along +y, so the straps stand at +-x, clear of the belt's two strands.
HUB = {"d": 34.0, "socket": 10.0, "lip": 2.0, "strap_x": (11.5, 15.0), "strap_y": 7.0, "plate": 5.0}


def arm_hub():
    h = HUB
    z_seat = h["socket"] + h["lip"]
    z_body = z_seat + B608[1]                       # the 608's outer face
    z_pulley = z_body + 1.0                         # an M8 washer between the 608 and the pulley
    z_plate = z_pulley + PULLEY_20T + 1.0
    z_top = z_plate + h["plate"]
    x0, x1 = h["strap_x"]
    sy = h["strap_y"]
    part = cyl(h["d"], z_body)
    part += box(x0, x1, -sy, sy, z_body - 0.5, z_top) + box(-x1, -x0, -sy, sy, z_body - 0.5, z_top)
    part += box(-x1, x1, -sy, sy, z_plate, z_top)
    part -= cyl(CLAMP, h["socket"] + 0.01, -0.01)                    # the tube's end
    part -= cyl(10.5, 10, h["socket"] - 1)                           # the lip: the tube stops on it, the shaft passes
    part -= cyl(18.0, 0.5, z_seat - 0.5)                             # ...and only the 608's outer race touches it
    part -= cyl(SEAT, B608[1] + 1, z_seat)                           # the 608
    for a in (0, 90):                                                # grub screws into the tube
        part -= radial(h["socket"] / 2, a, h["d"] / 2)
    for x in (-5.5, 5.5):                                            # the upper arm, 4 x M3 into the plate
        for y in (-3.5, 3.5):
            part -= cyl(TAP, h["plate"] + 2, z_plate - 1).translate((x, y, 0))
    return part, {"z_body": z_body, "z_plate": z_plate, "z_top": z_top}


# ------------------------------------------------------------------ 5. yoke
# Inside the module the tube is in two pieces, with a gap where the elbow's
# aluminium 30T pulley turns the shaft. The yoke grips both pieces (two grub
# screws each) and bridges the gap on the arms' side, over the pulley, so
# the shoulder turns both pieces as one. z runs along the tube from the
# long piece's collar; the bridge is on +x, the arms' side.
YOKE = {"d": 24.0, "collar_long": 10.0, "collar_short": 7.5, "bridge": (12.5, 19.0), "bridge_w": 10.0}


def yoke():
    y = YOKE
    gap = ELBOW_30T + 1.0
    z0, z1 = y["collar_long"], y["collar_long"] + gap
    z_top = z1 + y["collar_short"]
    b0, b1 = y["bridge"]
    w = y["bridge_w"] / 2
    part = cyl(y["d"], z0) + cyl(y["d"], y["collar_short"], z1)
    part += box(b0, b1, -w, w, 0, z_top)                              # the bridge
    part += box(y["d"] / 2 - 4, b0 + 0.5, -w, w, 0, z0) + box(y["d"] / 2 - 4, b0 + 0.5, -w, w, z1, z_top)
    part -= cyl(CLAMP, z_top + 2, -1)
    for a in (180, 90):                                               # grub screws, away from the bridge
        part -= radial(z0 / 2, a, y["d"] / 2)
        part -= radial(z1 + y["collar_short"] / 2, a, y["d"] / 2)
    return part, {"gap": gap, "z_top": z_top}


# ------------------------------------------------------------------ 6. shoulder pulley
# GT2 30T on the tube: none is sold with a 12.7 mm bore. Tooth profile from
# droftarts' parametric pulley (CC BY-SA), the standard one for printed GT2
# pulleys. Flange on the bed, teeth, a flange with a chamfered underside (it
# prints without support), the hub with two grub screws on top.
GT2_TOOTH = [
    (0.747183, -0.5), (0.747183, 0), (0.647876, 0.037218), (0.598311, 0.130528), (0.578556, 0.238423),
    (0.547158, 0.343077), (0.504649, 0.443762), (0.451556, 0.53975), (0.358229, 0.636924), (0.2484, 0.707276),
    (0.127259, 0.750044), (0, 0.76447), (-0.127259, 0.750044), (-0.2484, 0.707276), (-0.358229, 0.636924),
    (-0.451556, 0.53975), (-0.504649, 0.443762), (-0.547158, 0.343077), (-0.578556, 0.238423),
    (-0.598311, 0.130528), (-0.647876, 0.037218), (-0.747183, 0), (-0.747183, -0.5),
]
PULLEY = {"teeth": 30, "belt": 7.0, "flange": 23.0, "flange_t": 1.5, "hub_d": 22.0, "hub_h": 7.0}


def gt2_profile(n):
    od = 2 * (n * 2 / math.pi / 2 - 0.254)
    width, depth, extra = 1.494, 0.764, 0.2
    dist = math.sqrt((od / 2) ** 2 - ((width + extra) / 2) ** 2)
    sx = (width + extra) / width
    tooth = CrossSection([[(x * sx, y - dist) for x, y in GT2_TOOTH]], FillRule.NonZero)
    teeth = [tooth.rotate(i * 360 / n) for i in range(n)]
    disc = CrossSection.circle(od / 2, 180)
    for t in teeth:
        disc -= t
    return disc, od


def shoulder_pulley():
    p = PULLEY
    profile, od = gt2_profile(p["teeth"])
    t = p["flange_t"]
    z_teeth = t + p["belt"]
    part = cyl(p["flange"], t)
    part += profile.extrude(p["belt"]).translate((0, 0, t))
    part += Manifold.cylinder(t, od / 2 - 0.5, p["flange"] / 2).translate((0, 0, z_teeth))   # chamfered flange
    part += cyl(p["hub_d"], p["hub_h"], z_teeth + t)
    z_top = z_teeth + t + p["hub_h"]
    part -= cyl(CLAMP, z_top + 2, -1)
    for a in (0, 90):
        part -= radial(z_teeth + t + p["hub_h"] / 2, a, p["hub_d"] / 2)
    return part, {"od": od, "z_top": z_top}


# ------------------------------------------------------------------ 7. eyes
# Plan B for the eyes: instead of a taped bottle cap and baking paper, a black
# cup and a white diffuser per eye. The cup's rim is glued flat to the back of
# the eye's acrylic. The LED board lies on the ledge round the cup's open back,
# its wires out through the opening. The diffuser is a disc with a short skirt:
# the skirt stands on a step inside the mouth and the acrylic holds it there.
# Every thickness has the same overall height, so they swap. The sandbox draws
# it from the same numbers (EYE_CUP in sim/js/details.js).
EYE_CUP = {"outer": 28.8, "bore": 24.4, "mouth": 26.4, "length": 14.0, "back": 1.2, "opening": 20.0, "step": 1.6}
EYE_DIFFUSER = {"disc": 26.0, "height": 1.55, "thickness": (0.6, 0.8, 1.2)}


def eye_cup():
    c = EYE_CUP
    part = cyl(c["outer"], c["length"])                              # stands on its back, mouth up
    part -= cyl(c["opening"], c["length"] + 2, -1)
    part -= cyl(c["bore"], c["length"], c["back"])
    return part - cyl(c["mouth"], c["length"], c["length"] - c["step"])


def eye_diffuser(t):
    d = EYE_DIFFUSER
    return cyl(d["disc"], d["height"]) - cyl(EYE_CUP["bore"], d["height"], t)   # its face on the bed


# ------------------------------------------------------------------ out
def stl(m: Manifold) -> bytes:
    mesh = m.to_mesh()
    v = np.asarray(mesh.vert_properties)[:, :3].astype(np.float64)
    t = np.asarray(mesh.tri_verts)
    buf = bytearray(b"laika robot: tools/print-parts.py".ljust(80, b" "))
    buf += struct.pack("<I", len(t))
    for a, b, c in t:
        p0, p1, p2 = v[a], v[b], v[c]
        n = np.cross(p1 - p0, p2 - p0)
        n = n / (np.linalg.norm(n) or 1)
        buf += struct.pack("<12fH", *n, *p0, *p1, *p2, 0)
    return bytes(buf)


def parts():
    hub, hub_dims = arm_hub()
    yk, yoke_dims = yoke()
    pul, pul_dims = shoulder_pulley()
    files = {
        "tube-sleeve.stl": tube_sleeve(),
        "tube-ring.stl": tube_ring(),
        "arm-hub.stl": hub,
        "yoke.stl": yk,
        "shoulder-pulley-30t.stl": pul,
        "eye-cup.stl": eye_cup(),
    }
    for t in EYE_DIFFUSER["thickness"]:
        files[f"eye-diffuser-{t:.1f}mm.stl"] = eye_diffuser(t)
    return files, {"arm-hub": hub_dims, "yoke": yoke_dims, "pulley": pul_dims}


def main():
    check = "--check" in sys.argv
    files, dims = parts()
    stale = []
    for name, m in files.items():
        assert m.status().name == "NoError", (name, m.status())
        assert m.genus() >= 0 and not m.is_empty(), name
        data = stl(m)
        path = OUT / name
        lo, hi = m.bounding_box()[:3], m.bounding_box()[3:]
        size = " x ".join(f"{b - a:.1f}" for a, b in zip(lo, hi))
        print(f"{name:26} {size:24} mm  {m.volume() / 1000:5.1f} cm3  ~{m.volume() / 1000 * 1.27:4.1f} g solid")
        if check:
            if not path.exists() or hashlib.sha256(path.read_bytes()).digest() != hashlib.sha256(data).digest():
                stale.append(name)
        else:
            OUT.mkdir(exist_ok=True)
            path.write_bytes(data)
    print(dims)
    if stale:
        sys.exit(f"out of date: {', '.join(stale)} — run uv run tools/print-parts.py")


if __name__ == "__main__":
    main()
