/**
 * The call screen's figure, as pure maths: ~54 small flat dots that gather
 * into a shape, drift apart and form the next one, the whole set turning
 * slowly, each dot with a little jitter. Which shapes, how fast, and how the
 * voice level opens them, per state:
 *
 * - `listen`: a loose ring that opens and closes slowly, wider with the mic;
 * - `speak`: ring, triangle, small ring, square, two rings, changing fast,
 *   swelling with Laika's audio;
 * - `think`: a small tight spiral, spinning;
 * - `cloud`: connecting, reconnecting or ending, dim and still-ish.
 *
 * Coordinates are unit: the figure spans about -1..1 on both axes, and a
 * renderer scales them to its canvas. The web's canvas
 * (`react/call-figure.canvas.ts`) runs this module; the native apps mirror it
 * in Swift (`ios/LaikaIOS/CallScreenView.swift`). Keep the two in step.
 */

import type { CallStatus, CallVoice } from "../client-core/call/call.types";

export const DOT_COUNT = 54;
const TAU = Math.PI * 2;

/** Gruvbox, from `design/tokens.css`: orange, yellow, aqua, blue, purple, fg. */
export const DOT_COLORS = [
  "#fe8019",
  "#fabd2f",
  "#8ec07c",
  "#83a598",
  "#d3869b",
  "#ebdbb2",
] as const;

export type FigureShape =
  | "ring"
  | "wide"
  | "small"
  | "triangle"
  | "square"
  | "spiral"
  | "cloud"
  | "two";

export type FigureMode = "listen" | "speak" | "think" | "cloud";

export interface FigureMotion {
  /** The shapes, in turn. */
  readonly sequence: ReadonlyArray<FigureShape>;
  /** How long each shape holds before the next, in ms. */
  readonly holdMs: number;
  /** How far a dot moves toward its target per 60 Hz frame (0..1). */
  readonly ease: number;
  /** How fast the whole set turns, in radians per ms. */
  readonly spin: number;
  /** Every dot's opacity times this. */
  readonly dim: number;
  /** The figure's size at silence, and how much a full level adds. */
  readonly scale: number;
  readonly levelGain: number;
}

export const FIGURE_MOTIONS: Readonly<Record<FigureMode, FigureMotion>> = {
  listen: {
    sequence: ["wide", "ring"],
    holdMs: 2600,
    ease: 0.025,
    spin: 0.0001,
    dim: 1,
    scale: 0.92,
    levelGain: 0.28,
  },
  speak: {
    sequence: ["ring", "triangle", "small", "square", "two"],
    holdMs: 620,
    ease: 0.11,
    spin: 0.0003,
    dim: 1,
    scale: 0.9,
    levelGain: 0.32,
  },
  think: {
    sequence: ["spiral"],
    holdMs: 9999,
    ease: 0.06,
    spin: 0.0022,
    dim: 1,
    scale: 1,
    levelGain: 0,
  },
  cloud: {
    sequence: ["cloud"],
    holdMs: 9999,
    ease: 0.02,
    spin: 0.00006,
    dim: 0.45,
    scale: 1,
    levelGain: 0,
  },
};

/** With reduced motion: one still shape per state. */
export const STILL_SHAPES: Readonly<Record<FigureMode, FigureShape>> = {
  listen: "ring",
  speak: "triangle",
  think: "spiral",
  cloud: "cloud",
};

/** What the figure shows for a call's status and voice. */
export const figureModeOf = (
  status: CallStatus,
  voice: CallVoice,
): FigureMode => {
  if (status !== "live") return "cloud";
  switch (voice) {
    case "speaking":
      return "speak";
    case "thinking":
      return "think";
    default:
      return "listen";
  }
};

/** A stable 0..1 number per (dot, purpose): the same on every client. */
export const noise = (i: number, k: number): number => {
  const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
  return x - Math.floor(x);
};

const onCircle = (i: number, r: number): readonly [number, number] => [
  Math.cos((i / DOT_COUNT) * TAU) * r,
  Math.sin((i / DOT_COUNT) * TAU) * r,
];

/** Dots spread evenly along a regular polygon's edges. */
const onPolygon = (
  i: number,
  sides: number,
  turn: number,
): readonly [number, number] => {
  const t = (i / DOT_COUNT) * sides;
  const k = Math.floor(t);
  const f = t - k;
  const a = (j: number) => turn + (j / sides) * TAU;
  return [
    (Math.cos(a(k)) * (1 - f) + Math.cos(a(k + 1)) * f) * 0.82,
    (Math.sin(a(k)) * (1 - f) + Math.sin(a(k + 1)) * f) * 0.82,
  ];
};

/** Where dot `i` goes in `shape`, in unit coordinates. */
export const shapeTarget = (
  shape: FigureShape,
  i: number,
): readonly [number, number] => {
  switch (shape) {
    case "ring":
      return onCircle(i, 0.78);
    case "wide":
      return onCircle(i, 0.62 + noise(i, 1) * 0.34);
    case "small":
      return onCircle(i, 0.42);
    case "triangle":
      return onPolygon(i, 3, -Math.PI / 2);
    case "square":
      return onPolygon(i, 4, Math.PI / 4);
    case "spiral": {
      const r = 0.08 + 0.36 * (i / DOT_COUNT);
      const a = i * 0.55;
      return [Math.cos(a) * r, Math.sin(a) * r];
    }
    case "two":
      return onCircle(i, i % 2 ? 0.8 : 0.4);
    case "cloud": {
      const r = 0.25 + noise(i, 2) * 0.7;
      const a = noise(i, 3) * TAU;
      return [Math.cos(a) * r, Math.sin(a) * r];
    }
  }
};

/** The shape `mode` holds at `nowMs`. */
export const shapeAt = (mode: FigureMode, nowMs: number): FigureShape => {
  const { sequence, holdMs } = FIGURE_MOTIONS[mode];
  const index = Math.floor(Math.max(0, nowMs) / holdMs) % sequence.length;
  return sequence[index]!;
};

/**
 * The per-frame ease at another frame rate: moving `ease` of the way each
 * 60 Hz frame is moving this much each `dtMs`.
 */
export const easeFor = (ease: number, dtMs: number): number =>
  1 - Math.pow(1 - ease, Math.max(0, dtMs) / (1000 / 60));

/** A level that rises at once and falls slowly, so the figure breathes. */
export const smoothLevel = (
  previous: number,
  next: number,
  dtMs: number,
): number => {
  const target = Math.min(1, Math.max(0, next));
  if (target >= previous) return previous + (target - previous) * easeFor(0.5, dtMs);
  return previous + (target - previous) * easeFor(0.08, dtMs);
};

export interface FigureDot {
  x: number;
  y: number;
  /** Radius, as a fraction of the figure's half-size. */
  readonly size: number;
  readonly alpha: number;
  readonly color: string;
  /** Where in its jitter this dot starts. */
  readonly phase: number;
}

/** The dots, sitting on `shape`, each with its own size, opacity and colour. */
export const initialDots = (shape: FigureShape): FigureDot[] =>
  Array.from({ length: DOT_COUNT }, (_, i) => {
    const [x, y] = shapeTarget(shape, i);
    return {
      x,
      y,
      size: 0.012 + noise(i, 4) * 0.03,
      alpha: 0.25 + noise(i, 5) * 0.7,
      color: DOT_COLORS[i % DOT_COLORS.length]!,
      phase: noise(i, 6) * TAU,
    };
  });

/** Move every dot toward `shape`, as far as `dtMs` allows. Mutates `dots`. */
export const stepDots = (
  dots: FigureDot[],
  mode: FigureMode,
  shape: FigureShape,
  dtMs: number,
): void => {
  const k = easeFor(FIGURE_MOTIONS[mode].ease, dtMs);
  for (let i = 0; i < dots.length; i++) {
    const dot = dots[i]!;
    const [tx, ty] = shapeTarget(shape, i);
    dot.x += (tx - dot.x) * k;
    dot.y += (ty - dot.y) * k;
  }
};

/** How big the figure is at `level` (0..1) in `mode`. */
export const figureScale = (mode: FigureMode, level: number): number => {
  const { scale, levelGain } = FIGURE_MOTIONS[mode];
  return scale + levelGain * Math.min(1, Math.max(0, level));
};

/**
 * Where a dot is drawn, in unit coordinates: its place plus its jitter,
 * scaled, then turned with the whole set. `still`: no jitter, no turn.
 */
export const dotPoint = (
  dot: FigureDot,
  nowMs: number,
  turn: number,
  scale: number,
  still = false,
): readonly [number, number] => {
  const jx = still ? 0 : Math.cos(nowMs * 0.0011 + dot.phase) * 0.03;
  const jy = still ? 0 : Math.sin(nowMs * 0.0013 + dot.phase) * 0.03;
  const x = (dot.x + jx) * scale;
  const y = (dot.y + jy) * scale;
  const c = Math.cos(turn);
  const s = Math.sin(turn);
  return [x * c - y * s, x * s + y * c];
};
