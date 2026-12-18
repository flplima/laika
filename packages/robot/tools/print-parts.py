# /// script
# requires-python = ">=3.10"
# dependencies = ["manifold3d==3.2.1", "numpy"]
# ///
"""The printed parts of v1 (the arm drive, the bank's hooks and foot, the neck's
pan hub, the crossbar) and the eyes', as STL files for a print service.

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


# ------------------------------------------------------------------ 8. the bank's hooks
# A block from each side wall to the bank's side face, over the round button
# its carry strap hung from. Its inner end is cut away above the button, so
# the button stops the bank lifting out when the robot falls. Put in after
# the bank: lay it over the button, then one M3 x 16 through the wall's hole
# (sim/js/acrylic.js: 24 mm under the bank's top) into its outer end.
# Prints on its top, the cut facing up. The button's numbers are the
# sandbox's (BANK in sim/js/details.js draws it): measure yours.
BANK = {"gap": 37.0, "button_below": 12.0, "button_d": 22.0, "button_out": 6.5}   # wall to bank; the button: centre under the hole, across, how far it stands out
HOOK = {"w": 12.0, "h": 10.0}


def bank_hook():
    b, w, h = BANK, HOOK["w"], HOOK["h"]
    part = box(0.5, b["gap"], -w / 2, w / 2, -h / 2, h / 2)          # u from the bank's face to the wall, z up from the hole
    over = -b["button_below"] + b["button_d"] / 2 + 0.5              # 0.5 mm over the button's top
    part -= box(-1, b["button_out"] + 1.0, -w, w, -h, over)
    part -= Manifold.cylinder(14, TAP / 2, circular_segments=24).rotate((0, -90, 0)).translate((b["gap"] + 1, 0, 0))
    return part.rotate((180, 0, 0)).translate((0, 0, h / 2))


# ------------------------------------------------------------------ 9. the bank's foot
# An angle bracket against the bank's face at its foot, between the motors:
# it stops the bank sliding forward. One M3 down through the floor's hole,
# 8 mm in front of the bank, nut under the floor. Prints on its side.
FOOT = {"w": 30.0, "up": 20.0, "foot": 14.0, "t": 4.0, "t_foot": 3.0, "hole": 8.0, "fillet": 3.0}


def bank_foot():
    f = FOOT
    prof = CrossSection([[(0, 0), (f["foot"], 0), (f["foot"], f["t_foot"]), (f["t"] + f["fillet"], f["t_foot"]),
                          (f["t"], f["t_foot"] + f["fillet"]), (f["t"], f["up"]), (0, f["up"])]], FillRule.NonZero)
    part = prof.extrude(f["w"])                                      # x from the bank's face, y up, z across
    part -= Manifold.cylinder(f["t_foot"] + 2, M3 / 2).rotate((-90, 0, 0)).translate((f["hole"], -1, f["w"] / 2))
    return part


# ------------------------------------------------------------------ 10. the neck's pan hub
# Two pieces, because the 6803 sits between them. The hub comes up through
# the bearing from below: its 30T teeth under the neck plate in the pan
# belt's plane, a shoulder on the inner race, the spool through the bearing,
# and a key above it with two flats. The turntable drops onto the key from
# above (glue it: the flats only stop it turning) and carries the tilt MG996R
# lying on its side, its ears screwed to two lugs (M3 x 10 into the plastic);
# the key is open on the slot's side, for the leads.
# A 1 mm spacer ring between the turntable and the inner race keeps the
# turntable off the outer race. Hollow, 13 mm: the leads come up through it
# and leave by the turntable's slot. Pan frame as in the URDF: z = 0 on the
# bearing's top, the belt's middle at -10.5, the tilt axis at +15.
PAN = {"bearing": (17.0, 26.0, 5.0), "bore": 13.0, "spool": 16.9, "flats": 16.0, "key": 2.8, "belt": 8.0,
       "flange": 22.0, "flange_t": 1.0, "shoulder": 19.0, "table_t": 3.0, "spacer": 1.0, "channel": 16.0}
TILT = {"z": 15.0, "holes": (14.4, -35.1), "ear_y": -2.0, "lug": (7.0, 5.0), "hole_dz": 5.0, "top": 24.85}


def pan_hub():
    p = PAN
    profile, od = gt2_profile(30)
    z = 0.0
    part = cyl(p["flange"], p["flange_t"]); z += p["flange_t"]
    part += profile.extrude(p["belt"]).translate((0, 0, z)); z += p["belt"]
    part += Manifold.cylinder(p["flange_t"], od / 2 - 0.5, p["flange"] / 2).translate((0, 0, z)); z += p["flange_t"]
    part += cyl(p["shoulder"], 0.6, z); z += 0.6
    part += cyl(p["spool"], p["bearing"][2] + p["spacer"], z); z += p["bearing"][2] + p["spacer"]
    key = cyl(p["spool"], p["key"], z) ^ box(-p["flats"] / 2, p["flats"] / 2, -10, 10, z, z + p["key"])
    part += key; z += p["key"]
    # the key is open toward the turntable's slot (145 degrees), so the leads
    # leave the bore over the spacer ring, in the turntable's thickness
    channel = box(0, 14, -p["channel"] / 2, p["channel"] / 2, z - p["key"] - p["spacer"] + 0.001, z + 1).rotate((0, 0, 145))
    part -= channel
    return part - cyl(p["bore"], z + 2, -1), {"od": od, "belt_mid": p["flange_t"] + p["belt"] / 2, "height": z}


def pan_turntable():
    p, t = PAN, TILT
    tt = p["table_t"]
    outline = CrossSection([[(-40, -32), (20, -32), (20, 10), (-2, 10), (-2, 21), (-28, 21), (-28, 10), (-40, 10)]], FillRule.NonZero)
    key = CrossSection.circle(p["spool"] / 2 + 0.15, 96) ^ CrossSection.square((p["flats"] + 0.3, 30), center=True)
    slot = (CrossSection.circle(p["bore"] / 2, 64) + CrossSection.circle(p["bore"] / 2, 64).translate((-18, 12.5))).hull()
    part = (outline - key - slot).extrude(tt)
    lw, ld = t["lug"]
    for x in t["holes"]:
        part += box(x - lw / 2, x + lw / 2, t["ear_y"] - ld, t["ear_y"], 0, t["top"] - p["spacer"])
        for dz in (-t["hole_dz"], t["hole_dz"]):
            hole = Manifold.cylinder(ld + 2, TAP / 2, circular_segments=24).rotate((90, 0, 0))
            part -= hole.translate((x, t["ear_y"] + 1, t["z"] - p["spacer"] + dz))
    return part


def pan_spacer():
    # open on the slot's side too: glue it under the turntable, the gap under the slot
    p = PAN
    ring = cyl(p["shoulder"], p["spacer"]) - cyl(p["spool"] + 0.3, p["spacer"] + 2, -1)
    return ring - box(0, 14, -p["channel"] / 2, p["channel"] / 2, -1, p["spacer"] + 1).rotate((0, 0, 145))


# ------------------------------------------------------------------ 11. the crossbar
# The slim bar between the forearms' ends, in the sandbox's frame: the pivot
# at the origin, on the bar's back top edge, x forward, y across (+ left),
# z up; the bar 6 x 12 behind and under it (lift_plate_link in the URDF).
# The right end turns on an M4 x 20 through the right forearm, threaded into
# a boss round the pivot (3.4 mm: the screw cuts its thread; threadlocker, a
# nylon washer between). The left end is a paddle, pointing up, that the
# MG90S's single-arm horn screws to (2 x M2 self-tapping; the horn's own
# screw sits in the pocket): the servo stands on the left forearm's outside,
# its shaft through the forearm, and keeps the bar level. Prints standing on
# its bottom edge, so the bosses round the pivot need no support; 254 mm
# long, diagonal on a 220 mm bed. The two hooks are separate (below).
CROSSBAR = {"inner": 130.0, "washer": 0.5, "horn_gap": 6.0, "t": 6.0, "h": 12.0, "hook_y": 12.0, "boss_l": 8.0,
            "horn": (7.5, 4.6, 15.0), "horn_screws": (8.0, 12.5)}


def crossbar():
    c = CROSSBAR
    y_r, y_l = -(c["inner"] - c["washer"]), c["inner"] - c["horn_gap"]
    part = box(0, c["t"], y_r, y_l, -c["h"], 0)                      # the bar
    part += box(-5, c["t"], y_r, y_r + c["boss_l"], -c["h"], 5)      # the right end's boss, round the pivot
    part -= Manifold.cylinder(c["boss_l"] + 4, 1.7, circular_segments=24).rotate((-90, 0, 0)).translate((0, y_r - 1, 0))
    r0, r1, up = c["horn"][0] / 2 + 3, c["horn"][1] / 2 + 3, c["horn"][2]
    paddle = (CrossSection.circle(r0, 64) + CrossSection.circle(r1, 64).translate((0, up))).hull()
    paddle = paddle + CrossSection.square((c["t"], c["h"])).translate((0, -c["h"]))
    pad = paddle.extrude(6).rotate((90, 0, 0)).translate((0, y_l, 0))     # in x-z, 6 thick in y, its face at y_l
    recess = (CrossSection.circle(c["horn"][0] / 2 + 0.2, 64) + CrossSection.circle(c["horn"][1] / 2 + 0.2, 64).translate((0, up))).hull()
    pad -= recess.extrude(2.0).rotate((90, 0, 0)).translate((0, y_l + 0.01, 0))
    pad -= Manifold.cylinder(4.5, 2.9, circular_segments=32).rotate((90, 0, 0)).translate((0, y_l + 0.01, 0))   # the horn screw's head
    for d in c["horn_screws"]:
        pad -= Manifold.cylinder(6, 0.8, circular_segments=16).rotate((90, 0, 0)).translate((0, y_l + 0.01, d))
    part += pad
    for sy in (1, -1):                                               # the hooks' screws, into the bar's front face
        part -= Manifold.cylinder(6, TAP / 2, circular_segments=24).rotate((0, -90, 0)).translate((c["t"] + 0.01, sy * c["hook_y"], -c["h"] / 2))
    return part.translate((0, 0, c["h"]))                            # its bottom edge on the bed


# A small hook for a cube with grooves: a plate screwed to the bar's front
# face (M3 x 8), a drop, a foot forward and its tip turned up; the foot 28 mm
# under the pivot. Prints on the plate's back.
CROSS_HOOK = {"w": 6.0, "plate": 3.0, "drop": 4.0, "hang": 28.0, "reach": 16.0, "tip": (3.0, 8.0)}


def crossbar_hook():
    k, c = CROSS_HOOK, CROSSBAR
    x0, w = c["t"], k["w"]
    part = box(x0, x0 + k["plate"], -w / 2, w / 2, -c["h"], 0)
    part += box(x0, x0 + k["drop"], -w / 2, w / 2, -k["hang"], -c["h"])
    part += box(x0, k["reach"], -w / 2, w / 2, -k["hang"], -k["hang"] + 4)
    part += box(k["reach"] - k["tip"][0], k["reach"], -w / 2, w / 2, -k["hang"], -k["hang"] + k["tip"][1])
    part -= Manifold.cylinder(k["plate"] + 2, M3 / 2, circular_segments=24).rotate((0, 90, 0)).translate((x0 - 1, 0, -c["h"] / 2))
    return part.rotate((0, -90, 0)).translate((0, 0, -x0))         # x up: the plate's back on the bed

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
    ph, ph_dims = pan_hub()
    files = {
        "tube-sleeve.stl": tube_sleeve(),
        "tube-ring.stl": tube_ring(),
        "arm-hub.stl": hub,
        "yoke.stl": yk,
        "shoulder-pulley-30t.stl": pul,
        "eye-cup.stl": eye_cup(),
        "bank-hook.stl": bank_hook(),
        "bank-foot.stl": bank_foot(),
        "pan-hub.stl": ph,
        "pan-turntable.stl": pan_turntable(),
        "pan-spacer.stl": pan_spacer(),
        "crossbar.stl": crossbar(),
        "crossbar-hook.stl": crossbar_hook(),
    }
    for t in EYE_DIFFUSER["thickness"]:
        files[f"eye-diffuser-{t:.1f}mm.stl"] = eye_diffuser(t)
    return files, {"arm-hub": hub_dims, "yoke": yoke_dims, "pulley": pul_dims, "pan-hub": ph_dims}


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
