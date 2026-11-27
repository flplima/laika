/**
 * State machine transitions as trace spans.
 *
 * Each recorded transition (see @laika/shared/statecharts/statechart.recording) becomes one
 * zero-length `xstate.transition` span, with the full structural record under
 * `xstate.record` and its session under `xstate.session`. Laika exports no
 * traces itself: the spans go wherever the tracer you provide sends them, and
 * a record read back from there replays against the current machine
 * (`replay` in the same shared module).
 */
import { Effect } from "effect";
import type { TransitionRecord } from "@laika/shared/statecharts/statechart.recording";

/** Span name every server-side transition is recorded under. */
export const TRANSITION_SPAN = "xstate.transition";

const stateLabel = (value: unknown): string =>
  typeof value === "string" ? value : JSON.stringify(value);

export const transitionSpan = (record: TransitionRecord): Effect.Effect<void> =>
  Effect.void.pipe(
    Effect.withSpan(TRANSITION_SPAN, {
      attributes: {
        "xstate.machine": record.machine,
        "xstate.version": record.version,
        "xstate.session": record.session,
        "xstate.seq": record.seq,
        "xstate.kind": record.kind,
        "xstate.event.type":
          (record.event as { type?: string } | undefined)?.type ?? "(start)",
        "xstate.from": record.from === null ? "" : stateLabel(record.from),
        "xstate.to": stateLabel(record.to),
        "xstate.record": JSON.stringify(record),
      },
    }),
  );
