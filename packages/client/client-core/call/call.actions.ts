/**
 * The call machine's synchronous logic: pure functions of (context, event)
 * that return a context patch. ./call.machine.ts decides when each one runs.
 */

import type { CallEndReason } from "@laika/shared/call";
import type { CallActions, CallGuards, CallInputs } from "./call.machine";
import type { actors } from "./call.effects";
import type { CallLine, CallTurn, Context } from "./call.types";

/** How many turns the client keeps; the server has the whole transcript. */
export const MAX_TURNS = 6;
/** How many lines the call screen keeps; older ones have risen out of sight. */
export const MAX_LINES = 6;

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
  lines: [],
  lineSeq: 0,
  assistantSpeaking: false,
  minimized: false,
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

/**
 * Laika's turn on the call screen: the open `said` line grows in place, and a
 * new turn (after a final one, or after a tool line) gets a line of its own.
 */
export const upsertSaidLine = (
  context: Pick<Context, "lines" | "lineSeq">,
  turn: CallTurn,
): Pick<Context, "lines" | "lineSeq"> => {
  const last = context.lines.at(-1);
  if (last?.kind === "said" && !last.final) {
    return {
      lines: [
        ...context.lines.slice(0, -1),
        { ...last, text: turn.text, final: turn.final },
      ],
      lineSeq: context.lineSeq,
    };
  }
  const line: CallLine = {
    kind: "said",
    key: `said-${context.lineSeq}`,
    text: turn.text,
    final: turn.final,
  };
  return {
    lines: [...context.lines, line].slice(-MAX_LINES),
    lineSeq: context.lineSeq + 1,
  };
};

/** A tool on the call screen: a line when it starts, its outcome when it ends. */
export const upsertToolLine = (
  lines: ReadonlyArray<CallLine>,
  tool: {
    readonly id: string;
    readonly name: string;
    readonly status: "started" | "done" | "failed";
  },
): ReadonlyArray<CallLine> => {
  const key = `tool-${tool.id}`;
  const status: "running" | "done" | "failed" =
    tool.status === "started" ? "running" : tool.status;
  if (lines.some((l) => l.key === key)) {
    return lines.map((l) =>
      l.key === key && l.kind === "tool" ? { ...l, status } : l,
    );
  }
  return [...lines, { kind: "tool" as const, key, name: tool.name, status }]
    .slice(-MAX_LINES);
};

/** Every open line as closed: what was said stops, a running tool is lost. */
const closeLines = (lines: ReadonlyArray<CallLine>): ReadonlyArray<CallLine> =>
  lines.map((l) =>
    l.kind === "said"
      ? l.final
        ? l
        : { ...l, final: true }
      : l.status === "running"
        ? { ...l, status: "unknown" as const }
        : l,
  );

/** What a call that ended badly says when the server gave no words for it. */
const endedInWords = (reason: CallEndReason): string => {
  switch (reason) {
    case "error":
      return "The call ended with an error.";
    case "dropped":
      return "The connection dropped.";
    default:
      return "The call ended while the connection was down.";
  }
};

/** Every turn as final: what was being said stops there. */
const closeTurns = (
  turns: ReadonlyArray<CallTurn>,
): ReadonlyArray<CallTurn> =>
  turns.map((t) => (t.final ? t : { ...t, final: true }));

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
  // The server's `started` frame brings the full mode; until then the
  // invitation's title stands in for one this server did not list.
  beginInvitedCall: ({ context, event }) => ({
    ...NO_CALL,
    endReason: null,
    mode: context.modes.find((m) => m.id === event.data.modeId) ?? {
      id: event.data.modeId,
      plugin: event.data.modeId.split("__")[0] ?? "",
      title: event.data.title,
      language: "",
      durationSec: 0,
      maxExtendSec: 0,
    },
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
  // The frames that would close these may be lost with the socket. The clock
  // stays at the last known time.
  // Nothing plays while the socket is down.
  storeDrop: ({ context }) => ({
    tools: [],
    turns: closeTurns(context.turns),
    lines: closeLines(context.lines),
    assistantSpeaking: false,
  }),
  storeTurn: ({ context, event }) => ({
    turns: upsertTurn(context.turns, event.data),
    ...(event.data.speaker === "assistant"
      ? upsertSaidLine(context, event.data)
      : {}),
  }),
  // What the assistant had said when the user spoke over it is all it says.
  closeAssistantTurn: ({ context }) => ({
    turns: context.turns.map((t) =>
      t.speaker === "assistant" && !t.final ? { ...t, final: true } : t,
    ),
    lines: context.lines.map((l) =>
      l.kind === "said" && !l.final ? { ...l, final: true } : l,
    ),
  }),
  storeTool: ({ context, event }) => {
    const { id, name, status } = event.data;
    const others = context.tools.filter((t) => t.id !== id);
    return {
      tools: status === "started" ? [...others, { id, name }] : others,
      lines: upsertToolLine(context.lines, event.data),
    };
  },
  storePlayback: ({ event }) => ({ assistantSpeaking: event.data.playing }),
  minimize: () => ({ minimized: true }),
  restore: () => ({ minimized: false }),
  countBookmark: ({ context }) => ({ bookmarks: context.bookmarks + 1 }),
  storeNotice: ({ event }) => ({ notice: event.data.message }),
  toggleMuted: ({ context }) => ({ muted: !context.muted }),
  storeEnd: ({ event }) => ({
    endReason: event.data.reason,
    ...(event.data.message ? { notice: event.data.message } : {}),
  }),
  storeEndFailure: ({ context, event }) => ({
    failure:
      event.data.message ??
      (event.data.reason === "error" ? context.notice : null) ??
      endedInWords(event.data.reason),
  }),
  storeFailure: ({ event }) => ({ failure: event.data.reason }),
  storeDropped: ({ context }) => ({
    endReason: "dropped",
    failure: context.notice ?? "The connection dropped.",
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
