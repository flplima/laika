// The head's moves: tilt and pan the neck to an angle, or run a short scripted
// gesture. No DOM and no physics in here. The head has two joints, `neck_pan`
// (yaw, positive looks left) below `neck_tilt` (pitch, positive looks down),
// so every gesture is a timeline of three channels:
//
//   tilt  the tilt's angle, rad, written to the tilt command
//   pan   the pan's angle, rad, written to the pan command
//   yaw   an offset heading, rad, for the WHOLE robot: it is turned on its
//         wheels, through the balance controller's own turn command (its
//         heading hold and slew limit stay in charge). Only where the pan's
//         range runs out: a pan key past the limit is played as the pan at
//         its limit plus the rest as yaw, so where the face points is the
//         same. Sitting (balance off) the wheels are unpowered, so the yaw is
//         skipped and the head stops at its limit.
//
// Between keys a channel eases (smoothstep: it starts and ends at rest), so
// the neck never takes a step and the turn rate is continuous. Both
// commands are shaped again by the controller (rate and acceleration caps);
// the tilt is cut back to the angle the body can balance with, the pan to
// one clear of the arms.
//
// Gestures may start an eye effect through the eyes API (eyes.js); the Eyes
// panel stays the owner of the LEDs, so a gesture only restores the effect it
// found when it ends early or finishes.

export const SPEEDS = { slow: 0.5, normal: 1, quick: 1.8 };
const MAX_SPEED = 2;
const MAX_TURN = 1.2;                    // rad/s a gesture may ask of the turn command
// Where the presets go, rad (the tilt spans -0.44 look up .. +0.52 look down;
// the pan -1.57 .. +1.57, positive to the robot's left).
export const TILTS = { up: -0.35, level: 0, down: 0.4 };
export const PANS = { left: 1.2, centre: 0, right: -1.2 };
const PAN_RATE = 1.5;                    // rad/s of a pan move at normal speed (tilt moves: 1)

const smooth = (x) => x * x * (3 - 2 * x);
function sample(ch, t) {
  if (!ch?.length) return 0;
  if (t <= ch[0][0]) return ch[0][1];
  for (let i = 1; i < ch.length; i++) {
    if (t <= ch[i][0]) {
      const [t0, v0] = ch[i - 1], [t1, v1] = ch[i];
      return v0 + (v1 - v0) * smooth((t - t0) / (t1 - t0));
    }
  }
  return ch[ch.length - 1][1];
}

// Each gesture is built from the tilt `b` and the pan `p` it starts at. Times
// are seconds at normal speed. `eyes`: [t, effect|null] events; `restoreEyes`:
// put the effect that was running back at the end.
export const GESTURES = {
  nod: (b) => ({ tilt: [[0, b], [0.35, b + 0.28], [0.75, b - 0.06], [1.1, b]] }),
  'double-nod': (b) => ({ tilt: [[0, b], [0.3, b + 0.26], [0.6, b - 0.04], [0.9, b + 0.26], [1.2, b - 0.04], [1.6, b]] }),
  // a "no": the pan wiggled about where it is, ±20°
  shake: (b, p) => ({ pan: [[0, p], [0.25, p + 0.35], [0.75, p - 0.35], [1.25, p + 0.35], [1.75, p - 0.35], [2.0, p]] }),
  'look-around': (b, p) => ({
    tilt: [[0, b], [0.8, -0.12], [6.4, -0.12], [7.4, b]],
    pan: [[0, p], [0.4, p], [2.0, 1.1], [3.4, 1.1], [5.2, -1.1], [6.0, -1.1], [7.2, p]],
    eyes: [[0.6, 'look-left'], [3.6, 'look-right'], [5.8, null]], restoreEyes: true,
  }),
  curious: (b, p) => ({
    tilt: [[0, b], [0.22, -0.32], [1.6, -0.32], [1.9, -0.26], [2.2, -0.34], [2.9, b]],
    pan: [[0, p], [0.3, p], [1.1, p + 0.25], [1.9, p + 0.25], [2.9, p]],
  }),
  sleep: (b) => ({ tilt: [[0, b], [3.0, 0.42]], eyes: [[1.2, 'sleep']] }),
  wake: (b) => ({ tilt: [[0, b], [1.4, 0]], eyes: [[0, 'wake']] }),
};

// opts: { lo, hi }                the tilt's limits
//       read()                    the tilt now (the command's own)
//       write(rad)                set the tilt command
//       pan: { lo, hi, read(), write(rad) }  the same for the pan; without
//                                 it every pan key is played as yaw
//       eyes                      the eyes (eyes.js), optional
//       canYaw()                  is the robot balancing (may it turn on its wheels)?
//       onStart(name), onEnd(name) hooks for the panel and for the host
export function createHead({ lo, hi, read, write, pan: P = null, eyes, canYaw = () => true, onStart, onEnd }) {
  const margin = 0.01;
  const clampTilt = (r) => Math.min(hi - margin, Math.max(lo + margin, r));
  const clampPan = (r) => (P ? Math.min(P.hi - margin, Math.max(P.lo + margin, r)) : 0);
  const readPan = () => (P ? P.read() : 0);
  let speedName = 'normal', speed = SPEEDS.normal;
  let run = null;                                // the move or gesture running
  let turnRate = 0, yawOffset = 0, last = null;  // last: { t, name } of the one that ran before
  const fx = (name) => {
    if (!eyes) return;
    if (name === null) { if (eyes.running) eyes.effect(null); }
    else if (name === 'wake') { if (eyes.running === 'sleep') eyes.effect(null); }
    else if (eyes.running !== name) eyes.effect(name);
  };

  function finish(cause) {
    if (!run) return;
    const r = run; run = null; turnRate = 0;
    if (r.spec.restoreEyes && r.eyesTouched && eyes) fx(r.prevFx ?? null);
    last = { name: r.name, cause };
    onEnd?.(r.name, cause);
  }

  function begin(name, spec, mult) {
    if (run) finish('replaced');
    run = {
      name, spec, mult: Math.min(MAX_SPEED, Math.max(0.1, mult)), t: 0, yaw: 0, eyesTouched: false,
      prevFx: eyes?.running ?? null, nextEye: 0,
      end: Math.max(spec.tilt?.at(-1)?.[0] ?? 0, spec.pan?.at(-1)?.[0] ?? 0, spec.yaw?.at(-1)?.[0] ?? 0, spec.eyes?.at(-1)?.[0] ?? 0),
    };
    yawOffset = 0;
    onStart?.(name);
    return run;
  }
  const multOf = (opts) => {
    const s = opts?.speed ?? speed;
    return typeof s === 'string' ? (SPEEDS[s] ?? (() => { throw new Error(`head: speed must be ${Object.keys(SPEEDS).join(', ')} or a number, got ${s}`); })()) : +s;
  };

  const tiltOf = (rad) => {
    if (typeof rad !== 'string') return rad;
    if (!(rad in TILTS)) throw new Error(`head: tilt must be a number or one of ${Object.keys(TILTS).join(', ')}, got ${rad}`);
    return TILTS[rad];
  };
  const panOf = (rad) => {
    if (typeof rad !== 'string') return +rad;
    if (!(rad in PANS)) throw new Error(`head: pan must be a number or one of ${Object.keys(PANS).join(', ')}, got ${rad}`);
    return PANS[rad];
  };

  const api = {
    // Tilt the neck to `rad` (clamped to its range), eased, at the chosen speed.
    // Also accepts a preset name: "up", "level", "down".
    tilt(rad, opts) {
      rad = tiltOf(rad);
      const to = clampTilt(+rad), from = read(), mult = multOf(opts);
      const dur = Math.min(8, Math.max(0.25, Math.abs(to - from) / Math.min(MAX_SPEED, mult)));
      // A move is a one-segment gesture with its own time (seconds), unscaled.
      begin('tilt', { tilt: [[0, from], [dur, to]] }, 1);
      return to;
    },
    // Pan the neck to `rad` (clamped to its range; positive is the robot's
    // left), eased, at the chosen speed. Also accepts "left", "centre", "right".
    pan(rad, opts) {
      const to = clampPan(panOf(rad)), from = readPan(), mult = multOf(opts);
      const dur = Math.min(8, Math.max(0.25, Math.abs(to - from) / (PAN_RATE * Math.min(MAX_SPEED, mult))));
      begin('pan', { pan: [[0, from], [dur, to]] }, 1);
      return to;
    },
    // Pan and tilt together, one move: both arrive at once.
    look(pan, tilt, opts) {
      const p = clampPan(panOf(pan)), t = clampTilt(+(typeof tilt === 'string' ? tiltOf(tilt) : tilt ?? read()));
      const p0 = readPan(), t0 = read(), k = Math.min(MAX_SPEED, multOf(opts));
      const dur = Math.min(8, Math.max(0.25, Math.abs(p - p0) / (PAN_RATE * k), Math.abs(t - t0) / k));
      begin('look', { tilt: [[0, t0], [dur, t]], pan: [[0, p0], [dur, p]] }, 1);
      return { pan: p, tilt: t };
    },
    gesture(name, opts) {
      const g = GESTURES[name];
      if (!g) throw new Error(`head: gesture must be one of ${Object.keys(GESTURES).join(', ')}, got ${name}`);
      begin(name, g(read(), readPan()), multOf(opts));
      // keep every tilt key inside the neck's range
      run.spec.tilt = run.spec.tilt?.map(([t, v]) => [t, clampTilt(v)]);
      return name;
    },
    // End whatever runs and hold the pose it left: the neck where it is, the heading where it is.
    stop() { finish('stopped'); },

    // The speed of moves and gestures from now on: "slow" | "normal" | "quick" | a number (0.1-2).
    get speed() { return speedName; },
    set speed(v) {
      speed = multOf({ speed: v });
      speedName = typeof v === 'string' ? v : Object.keys(SPEEDS).find((k) => SPEEDS[k] === speed) ?? String(speed);
    },
    get running() { return run?.name ?? null; },

    // Advance by `dt` seconds of simulated time. Returns nothing: it writes the neck and sets `turn`.
    update(dt) {
      if (!run || dt <= 0) return;
      const r = run, spec = r.spec, before = r.t;
      r.t += dt * r.mult;
      const t = Math.min(r.t, r.end);
      if (spec.tilt) write(sample(spec.tilt, t));
      // The pan within its range; what is past it turns the robot.
      const over = (tt) => (spec.pan ? sample(spec.pan, tt) - clampPan(sample(spec.pan, tt)) : 0);
      if (spec.pan && P) P.write(clampPan(sample(spec.pan, t)));
      if (spec.yaw || spec.pan) {
        const t0 = Math.min(before, r.end);
        const y = (spec.yaw ? sample(spec.yaw, t) : 0) + over(t), y0 = (spec.yaw ? sample(spec.yaw, t0) : 0) + over(t0);
        // Only a balancing robot turns on its wheels; the offset still advances
        // so a gesture is the same length either way.
        turnRate = canYaw() ? Math.max(-MAX_TURN, Math.min(MAX_TURN, (y - y0) / dt)) : 0;
        yawOffset = y;
      } else turnRate = 0;
      for (; spec.eyes && r.nextEye < spec.eyes.length && spec.eyes[r.nextEye][0] <= t; r.nextEye++) {
        r.eyesTouched = true; fx(spec.eyes[r.nextEye][1]);
      }
      if (r.t >= r.end) finish('done');
    },
    // The yaw rate (rad/s, robot's left positive) the gesture adds to the turn command.
    get turn() { return turnRate; },

    // What Laika would see: plain data.
    state() {
      return {
        tilt: read(), pan: readPan(), limits: [lo, hi], panLimits: P ? [P.lo, P.hi] : null, speed: speedName, speedFactor: speed,
        running: run?.name ?? null, progress: run ? Math.min(1, run.t / run.end) : 0,
        turn: turnRate, yaw: yawOffset, last,
      };
    },
  };
  return api;
}
