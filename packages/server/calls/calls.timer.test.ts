import {
  CALL_HARD_GRACE_SEC,
  extendTimer,
  startTimer,
  tickTimer,
  type CallPhase,
  type CallTimerState,
} from "./calls.timer";

const PHASES: CallPhase[] = [
  { id: "open", at: 0, nudge: "Open." },
  { id: "middle", at: 0.25, nudge: "Middle." },
  { id: "close", at: 0.75, nudge: "Close." },
];

/** Tick every second from 1 to `until`; what was said, and when. */
const runTo = (start: CallTimerState, until: number, from = 1) => {
  let state = start;
  const said: Array<[number, string]> = [];
  for (let sec = from; sec <= until; sec++) {
    const tick = tickTimer(state, sec);
    state = tick.state;
    for (const n of tick.nudges) said.push([sec, n.replace(/^\[.*?\] /, "")]);
  }
  return { state, said };
};

describe("calls.timer", () => {
  it.each([4, 8, 10, 12])("crosses phases by fraction in a %i minute call", (min) => {
    const limit = min * 60;
    const start = startTimer({ durationSec: limit, phases: PHASES });
    expect(tickTimer(start, 0).view.phase).toBe("open");
    const { said } = runTo(start, limit);
    expect(said.filter(([, t]) => t === "Middle." || t === "Close.")).toEqual([
      [limit * 0.25, "Middle."],
      [limit * 0.75, "Close."],
    ]);
    // Each warning once, on time.
    expect(said.filter(([, t]) => t.startsWith("Start wrapping")).map(([s]) => s)).toEqual([limit - 90]);
    expect(said.filter(([, t]) => t.startsWith("Say goodbye")).map(([s]) => s)).toEqual([limit - 30]);
  });

  it("reports the phase, and null with none", () => {
    const start = startTimer({ durationSec: 400, phases: PHASES });
    expect(tickTimer(start, 99).view.phase).toBe("open");
    expect(tickTimer(start, 100).view.phase).toBe("middle");
    expect(tickTimer(startTimer({ durationSec: 400 }), 100).view.phase).toBeNull();
  });

  it("a late tick skips to the current phase and warning", () => {
    const tick = tickTimer(startTimer({ durationSec: 400, phases: PHASES }), 380);
    expect(tick.nudges.map((n) => n.replace(/^\[.*?\] /, "").slice(0, 7))).toEqual(["Close.", "Say goo"]);
  });

  it("is due at zero and past it, and capped after the grace", () => {
    const start = startTimer({ durationSec: 240 });
    expect(tickTimer(start, 239).due).toBe("none");
    expect(tickTimer(start, 240).due).toBe("limit");
    expect(tickTimer(start, 241)).toMatchObject({ due: "limit", view: { remainingSec: 0 } });
    expect(tickTimer(start, 240 + CALL_HARD_GRACE_SEC - 1).due).toBe("limit");
    expect(tickTimer(start, 240 + CALL_HARD_GRACE_SEC).due).toBe("cap");
  });

  it("extends by 120 s up to the maximum, and warns again", () => {
    const { state } = runTo(startTimer({ durationSec: 240, maxExtendSec: 180, phases: PHASES }), 235);
    const first = extendTimer(state);
    expect(first.grantedSec).toBe(120);
    expect(first.state.limitSec).toBe(360);
    // The phase does not go back though 235 s is now before 0.75 of the limit.
    const { state: later, said } = runTo(first.state, 340, 236);
    expect(tickTimer(first.state, 236).view.phase).toBe("close");
    expect(said.map(([s, t]) => [s, t.slice(0, 7)])).toEqual([[270, "Start w"], [330, "Say goo"]]);
    const second = extendTimer(later);
    expect(second.grantedSec).toBe(60);
    expect(extendTimer(second.state)).toEqual({ state: second.state, grantedSec: 0 });
    expect(extendTimer(startTimer({ durationSec: 60 })).grantedSec).toBe(0);
  });

  it("does not open a short call with a warning", () => {
    expect(runTo(startTimer({ durationSec: 20 }), 20).said).toEqual([]);
    expect(runTo(startTimer({ durationSec: 60 }), 60).said.map(([s]) => s)).toEqual([30]);
  });
});
