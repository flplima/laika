// The eyes' state: 14 LEDs (two WS2812B jewels of 7), each with a colour and
// an intensity, and one effect running on top of them. No rendering here and
// no allocation per frame: update() recomputes what each LED shows into
// preallocated arrays and hands it to `paint`, which writes material colours
// in place (RobotView.paintEyeLed).
//
// The shape mirrors the message Laika will send the ESP32-CAM in the head,
// which drives the real LEDs (over Wi-Fi, UDP; docs/03-hardware.md): an index 0-13 (left eye 0-6, right eye 7-13, 0 = the centre of
// each, 1-6 the ring) with a colour and an intensity, and an effect name.
// `intensity` is a fraction of the firmware's cap: 1 is the brightest the
// firmware allows (EYE_CAP of full duty, because the smoked face eats about
// half the light), not full duty.
export const LED_COUNT = 14;
export const EYE_CAP = 0.5;                  // firmware brightness cap, of full duty
export const LED_MA = 60;                    // one WS2812B, all three channels full
export const DEFAULT_COLOR = '#4fc3ff';
export const EFFECTS = ['blink', 'breathe', 'spin', 'look-left', 'look-right', 'rainbow', 'sleep'];

// The jewel's layout, in metres, in the eye's own frame as seen from the
// front (y: to the robot's left, z: up) — what the 3D parts and the panel
// both draw. Index 0 is the centre; 1-6 go round at 60° steps from +y.
export const JEWEL_SPACING = 0.0075;
export const LED_SPOT = Array.from({ length: 7 }, (_, i) => (i === 0
  ? [0, 0]
  : [JEWEL_SPACING * Math.cos((i - 1) * Math.PI / 3), JEWEL_SPACING * Math.sin((i - 1) * Math.PI / 3)]));
// The same LED on the other eye, across the face's midline: y flips, so the
// ring's angle θ becomes 180° − θ.
const RING_MIRROR = [0, 4, 3, 2, 1, 6, 5];
export const mirrorOf = (i) => (i < 7 ? 7 + RING_MIRROR[i] : RING_MIRROR[i - 7]);

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const hex2 = (v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0');

export function parseColor(css) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(css).trim());
  if (!m) throw new Error(`eyes: colour must be "#rrggbb", got ${css}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function createEyes() {
  const base = new Float32Array(LED_COUNT * 3);       // each LED's colour, 0-1
  const level = new Float32Array(LED_COUNT).fill(1);  // each LED's intensity, 0-1
  const out = new Float32Array(LED_COUNT * 3);        // what each LED shows now (colour x intensity x effect)
  const [dr, dg, db] = parseColor(DEFAULT_COLOR);
  for (let i = 0; i < LED_COUNT; i++) { base[i * 3] = dr; base[i * 3 + 1] = dg; base[i * 3 + 2] = db; }

  let effect = null, t0 = 0, now = 0, version = 0, paint = null;
  const listeners = new Set();
  const tmp = [0, 0, 0];

  function hsv(h, out3) {                              // saturation and value 1
    const k = (h - Math.floor(h)) * 6, f = k - Math.floor(k), s = Math.floor(k);
    const q = 1 - f;
    out3[0] = s === 0 || s === 5 ? 1 : s === 1 ? q : s === 2 || s === 3 ? 0 : f;
    out3[1] = s === 1 || s === 2 ? 1 : s === 0 ? f : s === 3 ? q : 0;
    out3[2] = s === 3 || s === 4 ? 1 : s === 2 ? f : s === 5 ? q : 0;
  }

  // The factor an effect puts on LED `j` (0-6) of an eye, at `t` seconds in.
  function factor(j, t) {
    switch (effect) {
      case 'blink': {                                  // a quick close every 3.2 s, the first soon
        const u = ((t + 2.8) % 3.2) - 2.95;
        return u > 0 && u < 0.25 ? Math.abs(u - 0.125) / 0.125 : 1;
      }
      case 'breathe': return 0.12 + 0.88 * (0.5 - 0.5 * Math.cos(t * Math.PI / 2));
      case 'spin': {                                   // a dot chasing round the ring, a trail behind it
        if (j === 0) return 0.3;
        const head = (t * 1.2 * 6) % 6, d = (head - (j - 1) + 6) % 6;
        return Math.max(0.06, Math.exp(-d * 0.75));
      }
      case 'look-left': case 'look-right': {           // the light slides toward one side
        const dir = effect === 'look-left' ? 1 : -1;   // the robot's left is +y
        const a = Math.min(1, t / 0.18);
        const s = dir * LED_SPOT[j][0] / JEWEL_SPACING;
        return 1 + a * (0.12 + 0.88 * (0.5 + 0.5 * s) - 1);
      }
      case 'sleep': return Math.max(0, 1 - t / 1.5);
      default: return 1;
    }
  }

  function update(seconds) {
    now = seconds;
    const t = now - t0;
    for (let i = 0; i < LED_COUNT; i++) {
      const j = i % 7, f = effect ? factor(j, t) : 1, k = level[i] * f;
      let r = base[i * 3], g = base[i * 3 + 1], b = base[i * 3 + 2];
      if (effect === 'rainbow') {
        hsv(t * 0.25 + (j === 0 ? 0 : (j - 1) / 6), tmp);
        r = tmp[0]; g = tmp[1]; b = tmp[2];
      }
      const o = i * 3;
      if (out[o] !== r * k || out[o + 1] !== g * k || out[o + 2] !== b * k) {
        out[o] = r * k; out[o + 1] = g * k; out[o + 2] = b * k;
        version++;
        paint?.(i, out[o], out[o + 1], out[o + 2]);
      }
    }
  }

  function changed() { for (const fn of listeners) fn(); }
  const need = (i) => {
    if (!Number.isInteger(i) || i < 0 || i >= LED_COUNT) throw new Error(`eyes: LED index must be 0-${LED_COUNT - 1}, got ${i}`);
    return i;
  };

  return {
    // The paint callback: (index, r, g, b), colour x intensity x effect, 0-1.
    set paint(fn) { paint = fn; this.repaint(); },
    // Paint every LED again (its sink changed).
    repaint() { if (paint) for (let i = 0; i < LED_COUNT; i++) paint(i, out[i * 3], out[i * 3 + 1], out[i * 3 + 2]); },
    update,
    get version() { return version; },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    // set(3, {color: "#ff0000", intensity: 0.5}); set([0, 7], {...}). Either field may be left out.
    set(index, { color, intensity } = {}) {
      for (const i of Array.isArray(index) ? index : [index]) {
        need(i);
        if (color !== undefined) { const c = parseColor(color); base.set(c, i * 3); }
        if (intensity !== undefined) level[i] = clamp01(+intensity);
      }
      update(now); changed();
    },
    // One colour and/or intensity on all fourteen.
    setAll(v) { this.set(Array.from({ length: LED_COUNT }, (_, i) => i), v); },
    // An LED's own colour and intensity (before the effect).
    get(i) { need(i); return { color: `#${hex2(base[i * 3])}${hex2(base[i * 3 + 1])}${hex2(base[i * 3 + 2])}`, intensity: level[i] }; },
    // What an LED shows now, effect included, as "#rrggbb" (its colour at its intensity).
    shown(i) { need(i); return `#${hex2(out[i * 3])}${hex2(out[i * 3 + 1])}${hex2(out[i * 3 + 2])}`; },
    showRGB(i) { need(i); return [out[i * 3], out[i * 3 + 1], out[i * 3 + 2]]; },

    // effect("blink") starts it, effect("blink") again stops it; effect(null) stops whatever runs.
    effect(name) {
      if (name !== null && !EFFECTS.includes(name)) throw new Error(`eyes: effect must be one of ${EFFECTS.join(', ')}, got ${name}`);
      effect = name === effect ? null : name;
      t0 = now;
      update(now); changed();
      return effect;
    },
    get running() { return effect; },
    // The default colour, full intensity, no effect.
    reset() {
      effect = null;
      for (let i = 0; i < LED_COUNT; i++) { base[i * 3] = dr; base[i * 3 + 1] = dg; base[i * 3 + 2] = db; level[i] = 1; }
      update(now); changed();
    },
    // The 5 V draw now, in amps: every channel at 20 mA full, at the firmware's cap.
    amps() {
      let s = 0;
      for (let i = 0; i < LED_COUNT * 3; i++) s += out[i];
      return s * (LED_MA / 3) * EYE_CAP / 1000;
    },
    maxAmps: LED_COUNT * LED_MA * EYE_CAP / 1000,
    // Everything, as plain data: what Laika would send.
    state() {
      return {
        effect,
        leds: Array.from({ length: LED_COUNT }, (_, i) => ({ ...this.get(i), shown: this.shown(i) })),
      };
    },
  };
}
