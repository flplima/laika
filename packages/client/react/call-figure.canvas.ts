/**
 * The call screen's dot figure on the web: a `<canvas>` redrawn each
 * animation frame from the shape maths in `view/call-figure.shapes.ts`.
 *
 * The figure reads the levels itself (`levels()`, the call host's), once a
 * frame: they never pass through the call machine or a React render. With
 * `prefers-reduced-motion`, it draws one still shape per state and redraws
 * only when the state changes.
 */

import { createElement, useEffect, useRef } from "react";
import type { CallLevels } from "../client-core/call-machine";
import {
  dotPoint,
  figureScale,
  FIGURE_MOTIONS,
  initialDots,
  shapeAt,
  smoothLevel,
  STILL_SHAPES,
  stepDots,
  type FigureMode,
} from "../view/call-figure.shapes";

/** How much of the canvas's half-size the figure's unit spans. */
const FIGURE_SPAN = 0.74;
/** A frame later than this (a hidden tab) moves the dots as if it were this. */
const MAX_FRAME_MS = 100;

const reducedMotion = (): boolean =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface CallFigureProps {
  readonly mode: FigureMode;
  readonly levels: () => CallLevels;
}

export function CallFigure({ mode, levels }: CallFigureProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const modeRef = useRef(mode);
  const levelsRef = useRef(levels);
  modeRef.current = mode;
  levelsRef.current = levels;
  const still = useRef(reducedMotion()).current;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d") ?? null;
    if (!canvas || !ctx) return;
    const dots = initialDots(
      still ? STILL_SHAPES[modeRef.current] : shapeAt(modeRef.current, 0),
    );
    const start = performance.now();
    let last = start;
    let level = 0;
    let turn = 0;
    let frame = 0;

    const draw = (now: number) => {
      const dt = Math.min(MAX_FRAME_MS, Math.max(0, now - last));
      last = now;
      const current = modeRef.current;
      const motion = FIGURE_MOTIONS[current];
      if (still) {
        stepDots(dots, current, STILL_SHAPES[current], Number.POSITIVE_INFINITY);
      } else {
        stepDots(dots, current, shapeAt(current, now - start), dt);
        const heard = levelsRef.current();
        const target =
          current === "listen" ? heard.mic : current === "speak" ? heard.laika : 0;
        level = smoothLevel(level, target, dt);
        turn += dt * motion.spin;
      }

      const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (canvas.width !== Math.round(w * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const half = (Math.min(w, h) / 2) * FIGURE_SPAN;
      const scale = figureScale(current, still ? 0 : level);
      for (const dot of dots) {
        const [x, y] = dotPoint(dot, now, turn, scale, still);
        ctx.globalAlpha = dot.alpha * motion.dim;
        ctx.fillStyle = dot.color;
        ctx.beginPath();
        ctx.arc(
          w / 2 + x * half,
          h / 2 + y * half,
          Math.max(1, dot.size * half * 2),
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (!still) frame = requestAnimationFrame(draw);
    };

    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
    // Still: one drawing per state. Moving: one loop that reads the mode.
  }, [still ? mode : null]);

  return createElement("canvas", {
    ref: canvasRef,
    className: "call-screen__figure",
    "data-figure": mode,
    "aria-hidden": true,
  });
}
