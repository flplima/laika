/**
 * The recording composer's live level on the web: a few bars on a
 * `<canvas>`, the newest at the right, each one the microphone's level when
 * it was sampled. It reads `level()` (the recorder's) itself, a sample every
 * 70 ms, drawn each animation frame: the level never goes through the app
 * machine or a React render.
 */

import { createElement, useEffect, useRef } from "react";

/** How many bars the waveform holds. */
const BARS = 24;
/** A new bar this often. */
const SAMPLE_MS = 70;

export interface VoiceWaveformProps {
  readonly level: () => number;
}

export function VoiceWaveform({ level }: VoiceWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const levelRef = useRef(level);
  levelRef.current = level;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d") ?? null;
    if (!canvas || !ctx || typeof requestAnimationFrame !== "function") return;
    const bars: number[] = Array.from({ length: BARS }, () => 0);
    let lastSample = 0;
    let frame = 0;
    const draw = (now: number) => {
      if (now - lastSample >= SAMPLE_MS) {
        lastSample = now;
        bars.shift();
        bars.push(Math.max(0, Math.min(1, levelRef.current())));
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
      ctx.fillStyle = getComputedStyle(canvas).color;
      const step = w / BARS;
      const width = Math.max(1.5, step * 0.5);
      bars.forEach((value, i) => {
        const bar = Math.max(2, value * h);
        ctx.fillRect(i * step + (step - width) / 2, (h - bar) / 2, width, bar);
      });
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, []);

  return createElement("canvas", {
    ref: canvasRef,
    className: "composer__rec-wave",
    "aria-hidden": true,
  });
}
