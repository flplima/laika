/**
 * The call machine's synchronous logic: pure functions of (context, event)
 * that return a context patch. ./call.machine.ts decides when each one runs.
 */

import type { CallActions, CallGuards, CallInputs } from "./call.machine";
import type { actors } from "./call.effects";
import type { CallTurn, Context } from "./call.types";

/** How many turns the client keeps; the server has the whole transcript. */
export const MAX_TURNS = 6;

const NO_CALL = {
  pickerOpen: false,
  mode: null,
  callId: null,
  remainingSec: null,
  limitSec: null,
  phase: null,
  muted: false,
  turns: [],
  tools: [],
  bookmarks: 0,
  notice: null,
  failure: null,
} as const satisfies Partial<Context>;

export const initialContext: Context = {
  ...NO_CALL,
  modes: [],
  endReason: null,
};

/**
 * A turn grows under the same speaker until its final text, and both sides
 * can be mid-turn at once: an update replaces that speaker's open turn.
 */
export const upsertTurn = (
  turns: ReadonlyArray<CallTurn>,
  turn: CallTurn,
): ReadonlyArray<CallTurn> => {
  const isOpen = (t: CallTurn) => t.speaker === turn.speaker && !t.final;
  const next = turns.some(isOpen)
    ? turns.map((t) => (isOpen(t) ? turn : t))
    : [...turns, turn];
  return next.slice(-MAX_TURNS);
};

export const actions: CallActions = {
  // A picker left open closes when there is nothing left to pick between.
  storeModes: ({ context, event }) => ({
    modes: event.data.modes,
    pickerOpen: context.pickerOpen && event.data.modes.length > 1,
  }),
  togglePicker: ({ context }) => ({ pickerOpen: !context.pickerOpen }),
  beginCall: ({ context, event }) => ({
    ...NO_CALL,
    endReason: null,
    mode: context.modes.find((m) => m.id === event.data.modeId) ?? null,
  }),
  storeStarted: ({ event }) => ({
    callId: event.data.callId,
    mode: event.data.mode,
    limitSec: event.data.limitSec,
  }),
  storeTimer: ({ event }) => ({
    remainingSec: event.data.remainingSec,
    limitSec: event.data.limitSec,
    phase: event.data.phase,
  }),
  storeTurn: ({ context, event }) => ({
    turns: upsertTurn(context.turns, event.data),
  }),
  // What the assistant had said when the user spoke over it is all it says.
  closeAssistantTurn: ({ context }) => ({
    turns: context.turns.map((t) =>
      t.speaker === "assistant" && !t.final ? { ...t, final: true } : t,
    ),
  }),
  storeTool: ({ context, event }) => {
    const { id, name, status } = event.data;
    const others = context.tools.filter((t) => t.id !== id);
    return { tools: status === "started" ? [...others, { id, name }] : others };
  },
  countBookmark: ({ context }) => ({ bookmarks: context.bookmarks + 1 }),
  storeNotice: ({ event }) => ({ notice: event.data.message }),
  toggleMuted: ({ context }) => ({ muted: !context.muted }),
  storeEnd: ({ event }) => ({ endReason: event.data.reason }),
  storeEndFailure: ({ context }) => ({
    failure: context.notice ?? "The call ended with an error.",
  }),
  storeFailure: ({ event }) => ({ failure: event.data.reason }),
  storeDropped: ({ context }) => ({
    endReason: "dropped",
    failure: context.notice ?? "The connection to the call was lost.",
  }),
  clearCall: () => NO_CALL,
};

export const guards: CallGuards = {
  modeIsKnown: ({ context, event }) =>
    context.modes.some((m) => m.id === event.data.modeId),
  endedBadly: ({ event }) =>
    event.data.reason === "error" || event.data.reason === "dropped",
};

export const inputs: CallInputs<typeof actors> = {
  sessionInput: ({ context }) => ({ modeId: context.mode?.id ?? "" }),
};
