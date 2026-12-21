/**
 * The clock of a live call, pure: given how long the call has run, what the
 * client should show, which notes the model is due, and whether time is up.
 * The session (./calls.session.ts) reads the real clock and acts on it.
 */

/** How much one `extend` adds. */
export const CALL_EXTEND_SEC = 120;
/** A call still talking at the limit is cut this long after it. */
export const CALL_HARD_GRACE_SEC = 35;
/** Time left when the model is told to wrap up, then to say goodbye. */
export const CALL_WRAP_UP_SEC = 90;
export const CALL_GOODBYE_SEC = 30;

export interface CallPhase {
  readonly id: string;
  /** When it begins, as a fraction (0..1) of the limit. */
  readonly at: number;
  /** What the model is told when it begins. */
  readonly nudge: string;
}

export interface CallTimerState {
  readonly limitSec: number;
  readonly maxExtendSec: number;
  readonly extendedSec: number;
  readonly phases: ReadonlyArray<CallPhase>;
  /** Index of the phase the call is in, -1 before the first. Never goes back. */
  readonly phaseIndex: number;
  readonly wrappedUp: boolean;
  readonly saidGoodbye: boolean;
}

export interface CallTimerView {
  readonly elapsedSec: number;
  readonly remainingSec: number;
  readonly limitSec: number;
  readonly phase: string | null;
}

export interface CallTimerTick {
  readonly state: CallTimerState;
  readonly view: CallTimerView;
  /** Notes for the model, in order. */
  readonly nudges: ReadonlyArray<string>;
  /** `limit`: end once the model stops talking. `cap`: end now. */
  readonly due: "none" | "limit" | "cap";
}

export const formatClock = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

const phaseIndexAt = (
  phases: ReadonlyArray<CallPhase>,
  elapsedSec: number,
  limitSec: number,
): number => phases.findLastIndex((p) => elapsedSec >= p.at * limitSec);

/** A call that starts now, already in its opening phase if one is at 0. */
export const startTimer = (opts: {
  readonly durationSec: number;
  readonly maxExtendSec?: number;
  readonly phases?: ReadonlyArray<CallPhase>;
}): CallTimerState => {
  const phases = opts.phases ?? [];
  return {
    limitSec: opts.durationSec,
    maxExtendSec: opts.maxExtendSec ?? 0,
    extendedSec: 0,
    phases,
    phaseIndex: phaseIndexAt(phases, 0, opts.durationSec),
    // A call shorter than the warning gets no warning at its start.
    wrappedUp: opts.durationSec <= CALL_WRAP_UP_SEC,
    saidGoodbye: opts.durationSec <= CALL_GOODBYE_SEC,
  };
};

export const viewTimer = (state: CallTimerState, elapsedSec: number): CallTimerView => ({
  elapsedSec,
  remainingSec: Math.max(0, state.limitSec - elapsedSec),
  limitSec: state.limitSec,
  phase: state.phases[state.phaseIndex]?.id ?? null,
});

/** Move the clock to `elapsedSec`. A late tick skips to what matters now. */
export const tickTimer = (before: CallTimerState, elapsedSec: number): CallTimerTick => {
  const remaining = before.limitSec - elapsedSec;
  const phaseIndex = Math.max(
    before.phaseIndex,
    phaseIndexAt(before.phases, elapsedSec, before.limitSec),
  );
  const goodbye = remaining <= CALL_GOODBYE_SEC && remaining > 0 && !before.saidGoodbye;
  const wrapUp =
    remaining <= CALL_WRAP_UP_SEC && remaining > CALL_GOODBYE_SEC && !before.wrappedUp;
  const state: CallTimerState = {
    ...before,
    phaseIndex,
    wrappedUp: before.wrappedUp || wrapUp,
    saidGoodbye: before.saidGoodbye || goodbye,
  };

  const clock = `${formatClock(elapsedSec)} elapsed, ${formatClock(remaining)} left`;
  const nudges: string[] = [];
  if (phaseIndex > before.phaseIndex) {
    nudges.push(`[TIMER: ${clock}] ${before.phases[phaseIndex]!.nudge}`);
  }
  if (wrapUp) {
    nudges.push(`[TIMER: ${clock}] Start wrapping up: finish this topic, open no new one.`);
  }
  if (goodbye) {
    nudges.push(`[TIMER: ${clock}] Say goodbye now, in one or two short sentences.`);
  }

  return {
    state,
    view: viewTimer(state, elapsedSec),
    nudges,
    due: remaining <= -CALL_HARD_GRACE_SEC ? "cap" : remaining <= 0 ? "limit" : "none",
  };
};

/** Add time, up to the mode's `maxExtendSec` in total, and re-arm the warnings. */
export const extendTimer = (
  state: CallTimerState,
): { readonly state: CallTimerState; readonly grantedSec: number } => {
  const grantedSec = Math.min(CALL_EXTEND_SEC, state.maxExtendSec - state.extendedSec);
  if (grantedSec <= 0) return { state, grantedSec: 0 };
  return {
    grantedSec,
    state: {
      ...state,
      limitSec: state.limitSec + grantedSec,
      extendedSec: state.extendedSec + grantedSec,
      wrappedUp: false,
      saidGoodbye: false,
    },
  };
};
