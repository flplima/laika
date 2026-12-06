// The head's moves: tilt the neck to an angle, or run a short scripted gesture.
// No DOM and no physics in here. The robot has ONE head joint, `neck_tilt`
// (pitch; positive looks down), so every gesture is a timeline of two
// channels:
//
//   tilt  the neck's angle, rad, written to the neck command
//   yaw   an offset heading, rad, for the WHOLE robot: it is turned on its
//         wheels, through the balance controller's own turn command (its
//         heading hold and slew limit stay in charge), never by anything the
//         URDF does not have. Sitting (balance off) the wheels are unpowered,
//         so a gesture's yaw is skipped and only the tilt plays.
//
// Between keys a channel eases (smoothstep: it starts and ends at rest), so
// the neck never takes a step and the turn rate is continuous. The neck's
// command is shaped again by the controller (rate and acceleration caps) and
// cut back to the angle the body can balance with.
//
// Gestures may start an eye effect through the eyes API (eyes.js); the Eyes
// panel stays the owner of the LEDs, so a gesture only restores the effect it
// found when it ends early or finishes.

export const SPEEDS = { slow: 0.5, normal: 1, quick: 1.8 };
const MAX_SPEED = 2;
const MAX_TURN = 1.2;                    // rad/s a gesture may ask of the turn command
// Where the presets go, rad (the joint spans -0.44 look up .. +0.52 look down).
export const TILTS = { up: -0.35, level: 0, down: 0.4 };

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

// Each gesture is built from the tilt it starts at, `b`. Times are seconds at
// normal speed. `eyes`: [t, effect|null] events; `restoreEyes`: put the
// effect that was running back at the end.
export const GESTURES = {
  nod: (b) => ({ tilt: [[0, b], [0.35, b + 0.28], [0.75, b - 0.06], [1.1, b]] }),
  'double-nod': (b) => ({ tilt: [[0, b], [0.3, b + 0.26], [0.6, b - 0.04], [0.9, b + 0.26], [1.2, b - 0.04], [1.6, b]] }),
  shake: () => ({ yaw: [[0, 0], [0.45, 0.22], [1.35, -0.22], [2.25, 0.22], [3.15, -0.22], [3.6, 0]] }),
  'look-around': (b) => ({
    tilt: [[0, b], [0.8, -0.12], [6.4, -0.12], [7.4, b]],
    yaw: [[0, 0], [0.4, 0], [2.0, 0.6], [3.4, 0.6], [5.2, -0.6], [6.0, -0.6], [7.2, 0]],
    eyes: [[0.6, 'look-left'], [3.6, 'look-right'], [5.8, null]], restoreEyes: true,
  }),
  curious: (b) => ({
    tilt: [[0, b], [0.22, -0.32], [1.6, -0.32], [1.9, -0.26], [2.2, -0.34], [2.9, b]],
    yaw: [[0, 0], [0.3, 0], [1.1, 0.12], [1.9, 0.12], [2.9, 0]],
  }),
  sleep: (b) => ({ tilt: [[0, b], [3.0, 0.42]], eyes: [[1.2, 'sleep']] }),
  wake: (b) => ({ tilt: [[0, b], [1.4, 0]], eyes: [[0, 'wake']] }),
};

// opts: { lo, hi }                the neck's limits
//       read()                    the neck angle now (the command's own)
//       write(rad)                set the neck command
//       eyes                      the eyes (eyes.js), optional
//       canYaw()                  is the robot balancing (may it turn on its wheels)?
//       onStart(name), onEnd(name) hooks for the panel and for the host
export function createHead({ lo, hi, read, write, eyes, canYaw = () => true, onStart, onEnd }) {
  const margin = 0.01;
  const clampTilt = (r) => Math.min(hi - margin, Math.max(lo + margin, r));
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
      end: Math.max(spec.tilt?.at(-1)?.[0] ?? 0, spec.yaw?.at(-1)?.[0] ?? 0, spec.eyes?.at(-1)?.[0] ?? 0),
    };
    yawOffset = 0;
    onStart?.(name);
    return run;
  }
  const multOf = (opts) => {
    const s = opts?.speed ?? speed;
    return typeof s === 'string' ? (SPEEDS[s] ?? (() => { throw new Error(`head: speed must be ${Object.keys(SPEEDS).join(', ')} or a number, got ${s}`); })()) : +s;
  };

  const api = {
    // Tilt the neck to `rad` (clamped to its range), eased, at the chosen speed.
    // Also accepts a preset name: "up", "level", "down".
    tilt(rad, opts) {
      if (typeof rad === 'string') {
        if (!(rad in TILTS)) throw new Error(`head: tilt must be a number or one of ${Object.keys(TILTS).join(', ')}, got ${rad}`);
        rad = TILTS[rad];
      }
      const to = clampTilt(+rad), from = read(), mult = multOf(opts);
      const dur = Math.min(8, Math.max(0.25, Math.abs(to - from) / Math.min(MAX_SPEED, mult)));
      // A move is a one-segment gesture with its own time (seconds), unscaled.
      begin('tilt', { tilt: [[0, from], [dur, to]] }, 1);
      return to;
    },
    gesture(name, opts) {
      const g = GESTURES[name];
      if (!g) throw new Error(`head: gesture must be one of ${Object.keys(GESTURES).join(', ')}, got ${name}`);
      begin(name, g(read()), multOf(opts));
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
      if (spec.yaw) {
        const y = sample(spec.yaw, t), y0 = sample(spec.yaw, Math.min(before, r.end));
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
        tilt: read(), limits: [lo, hi], speed: speedName, speedFactor: speed,
        running: run?.name ?? null, progress: run ? Math.min(1, run.t / run.end) : 0,
        turn: turnRate, yaw: yawOffset, last,
      };
    },
  };
  return api;
}
