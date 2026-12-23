/**
 * The call screen's figure, as maths (`view/call-figure.shapes.ts`): the
 * shapes' targets, which shape each state holds and when, the easing, and
 * what a status and a voice show. The Swift copy in `CallScreenView.swift`
 * mirrors these numbers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DOT_COUNT,
  dotPoint,
  easeFor,
  figureModeOf,
  figureScale,
  initialDots,
  noise,
  shapeAt,
  shapeTarget,
  smoothLevel,
  stepDots,
  type FigureShape,
} from "../../view/call-figure.shapes";

const SHAPES: ReadonlyArray<FigureShape> = [
  "ring",
  "wide",
  "small",
  "triangle",
  "square",
  "spiral",
  "cloud",
  "two",
];
const radius = ([x, y]: readonly [number, number]) => Math.hypot(x, y);
const close = (a: number, b: number, eps = 1e-9) =>
  assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test("every shape keeps every dot inside the unit figure", () => {
  for (const shape of SHAPES) {
    for (let i = 0; i < DOT_COUNT; i++) {
      const r = radius(shapeTarget(shape, i));
      assert.ok(r <= 1, `${shape} dot ${i} at ${r}`);
    }
  }
});

test("rings are circles; two rings alternate; the spiral is small and grows outward", () => {
  for (let i = 0; i < DOT_COUNT; i++) {
    close(radius(shapeTarget("ring", i)), 0.78);
    close(radius(shapeTarget("small", i)), 0.42);
    close(radius(shapeTarget("two", i)), i % 2 ? 0.8 : 0.4);
    const wide = radius(shapeTarget("wide", i));
    assert.ok(wide >= 0.62 && wide <= 0.96);
  }
  const spiral = Array.from({ length: DOT_COUNT }, (_, i) =>
    radius(shapeTarget("spiral", i)),
  );
  assert.ok(spiral.every((r, i) => i === 0 || r > spiral[i - 1]!));
  assert.ok(spiral.at(-1)! < 0.45, "tight");
});

test("a polygon's dots start on its vertices: the triangle points up", () => {
  const [x, y] = shapeTarget("triangle", 0);
  close(x, 0);
  close(y, -0.82);
  const square = shapeTarget("square", 0);
  close(square[0], Math.cos(Math.PI / 4) * 0.82);
});

test("each state holds its shapes for its own time, in turn", () => {
  assert.equal(shapeAt("listen", 0), "wide");
  assert.equal(shapeAt("listen", 2600), "ring");
  assert.equal(shapeAt("listen", 5200), "wide");
  assert.deepEqual(
    [0, 620, 1240, 1860, 2480, 3100].map((t) => shapeAt("speak", t)),
    ["ring", "triangle", "small", "square", "two", "ring"],
  );
  assert.equal(shapeAt("think", 123456), "spiral");
  assert.equal(shapeAt("cloud", 50), "cloud");
});

test("what a status and a voice show", () => {
  assert.equal(figureModeOf("live", "listening"), "listen");
  assert.equal(figureModeOf("live", "speaking"), "speak");
  assert.equal(figureModeOf("live", "thinking"), "think");
  for (const status of ["connecting", "reconnecting", "ending", "failed"] as const) {
    assert.equal(figureModeOf(status, "speaking"), "cloud");
  }
});

test("easing does not depend on the frame rate", () => {
  close(easeFor(0.1, 1000 / 60), 0.1);
  // Two 60 Hz frames are one 30 Hz frame.
  close(1 - (1 - easeFor(0.1, 1000 / 60)) ** 2, easeFor(0.1, 2000 / 60));
  assert.equal(easeFor(0.1, 0), 0);
  close(easeFor(0.1, Number.POSITIVE_INFINITY), 1);
});

test("dots gather into the shape they are given", () => {
  const dots = initialDots("cloud");
  for (let n = 0; n < 400; n++) stepDots(dots, "speak", "square", 1000 / 60);
  dots.forEach((dot, i) => {
    const [tx, ty] = shapeTarget("square", i);
    close(dot.x, tx, 1e-6);
    close(dot.y, ty, 1e-6);
  });
  const still = initialDots("cloud");
  stepDots(still, "think", "spiral", Number.POSITIVE_INFINITY);
  close(still[5]!.x, shapeTarget("spiral", 5)[0]);
});

test("dots differ in size and opacity, the same on every run", () => {
  const dots = initialDots("ring");
  assert.equal(dots.length, DOT_COUNT);
  assert.ok(new Set(dots.map((d) => d.size.toFixed(4))).size > 20);
  assert.ok(dots.every((d) => d.alpha >= 0.25 && d.alpha <= 0.95));
  assert.equal(noise(3, 4), noise(3, 4));
});

test("the level swells the figure; it rises fast and falls slowly", () => {
  assert.ok(figureScale("speak", 1) > figureScale("speak", 0));
  assert.equal(figureScale("think", 1), figureScale("think", 0));
  const up = smoothLevel(0, 1, 1000 / 60);
  const down = 1 - smoothLevel(1, 0, 1000 / 60);
  assert.ok(up > down * 3);
  assert.equal(smoothLevel(0, 5, 1e9), 1, "clamped");
});

test("a still dot is drawn where it is; a moving one turns with the set", () => {
  const [dot] = initialDots("ring");
  const [x, y] = dotPoint(dot!, 999, 0, 1, true);
  close(x, dot!.x);
  close(y, dot!.y);
  const [tx, ty] = dotPoint(dot!, 0, Math.PI / 2, 1, true);
  close(tx, -dot!.y);
  close(ty, dot!.x);
});
