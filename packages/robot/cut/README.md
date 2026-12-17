# Cut files

`wheel-module-panels.dxf` / `.svg` — the wheel module's five panels (the neck plate and the pan servo's plate are cut from the same sheet, to the sizes in `docs/03-hardware.md`), to have
laser-cut from **3 mm smoked grey acrylic** ("acrílico fumê"; cast cuts cleanest), the same sheet
as the shelf. (The head is a bought ABS box; its two eye pieces are 2 mm smoked acrylic,
37.5 × 32 mm with 11 mm corners, cut from an offcut of a 2 mm sheet or by hand.) Millimetres; the set fits a 600 × 400 mm sheet. Every
corner is rounded 1 mm (the tube slot's mouth 1.5 mm): acrylic cracks from a
sharp corner. Check that the rocker switch still snaps into its rounded cut-out.

| Panel | Size | Holes |
|---|---|---|
| Left wall | 160 × 175 | axle sleeve (18 mm) + its 3 screws, the arms' tube slot (open from the top) + 3 screws, bracket and bank-hook screws |
| Right wall | 160 × 175 | the same, the rocker switch (19 × 13.5 mm), and the neck plate's right flange (2 screws) |
| Front | 154 × 175 | brackets, the shelf's rail, the neck plate's front flange (2 screws), the XL4016 |
| Back | 154 × 175 | brackets |
| Floor | 154 × 154 | ballast bolts (6.5 mm), pillow blocks, motor clamps, shelf standoffs, IMU, the bank's foot bracket, brackets |

M3 holes are 3.4 mm. In the SVG, red is cut and blue is labels only; in the
DXF, layer `CUT` is cut and `NOTES` is labels. The side walls are full size
and the front, back and floor fit between them, the floor 1 mm up from their
bottom edges so its top is where the parts on it were drawn; any panel can be flipped, so
which face is "outside" only matters for reading the labels.

Do not edit these by hand: they are generated from the same layout the
sandbox draws (`sim/js/acrylic.js`) and the URDF.

```bash
node tools/acrylic-panels.mjs           # rewrite them
node tools/acrylic-panels.mjs --check   # part of npm test
```
