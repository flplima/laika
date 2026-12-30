/**
 * The approvals' pure logic: how the log moves one parked call
 * (./actions.machine decides when each runs), which button press is a
 * decision, and what the card asking the user says. Nothing here does I/O.
 */
import {
  ACTION_RESULT_MAX,
  type ActionRequestedData,
  type MessageActionSelectedData,
} from "@laika/shared/events";
import type { MessageCard, MessageCardPart } from "@laika/shared/message.card";
import type { MessagePrompt } from "@laika/shared/message.prompt";
import { APPROVAL_CATEGORY } from "@laika/shared/push.categories";
import type { ServerEvent } from "../events/events.service";
import type { ActionActions, ActionGuards, ActionInputs } from "./actions.machine";
import type { actors } from "./actions.effects";
import type { ActionRecord } from "./actions.types";

type Actors = typeof actors;

/** How long a parked call waits for the user: the card's prompt timeout too. */
export const ACTION_TIMEOUT_MS = 3_600_000;

/** The record a request starts, before anything else happened to it. */
export const recordOf = (event: ServerEvent<ActionRequestedData>): ActionRecord => ({
  ...event.data,
  id: event.id,
  requestedAt: event.timestamp,
  causationId: event.causationId,
  status: "requested",
});

export const guards: ActionGuards<Actors> = {
  isRequested: ({ context }) => context.action.status === "requested",
  isApproved: ({ context }) => context.action.status === "approved",
  isStarted: ({ context }) => context.action.status === "started",
  isFinished: ({ context }) => context.action.status === "finished",
  isRejected: ({ context }) => context.action.status === "rejected",
  isExpired: ({ context }) => context.action.status === "expired",
  // A decision counts only for these exact args and before the deadline: one
  // that lost a race with the expiry is ignored, and the expiry lands.
  approves: ({ context, event }) =>
    event.data.decision === "approve" &&
    event.data.argsHash === context.action.argsHash &&
    event.timestamp < context.action.expiresAt,
  rejects: ({ context, event }) =>
    event.data.decision === "reject" && event.data.argsHash === context.action.argsHash,
  isUnknownOutcome: ({ event }) => event.data.outcome === "unknown",
};

export const actions: ActionActions<Actors> = {
  recordDecision: ({ context, event }) => ({
    action: {
      ...context.action,
      status: event.data.decision === "approve" ? "approved" : "rejected",
      decision: {
        decision: event.data.decision,
        buttonId: event.data.buttonId,
        selectionId: event.data.selectionId,
        at: event.timestamp,
      },
    },
  }),
  markStarted: ({ context, event }) => ({
    action: { ...context.action, status: "started", startedAt: event.timestamp },
  }),
  markFinished: ({ context, event }) => ({
    action: {
      ...context.action,
      status: event.data.outcome === "unknown" ? "unknown" : "finished",
      finishedAt: event.timestamp,
      outcome: event.data.outcome,
      ...(event.data.result !== undefined ? { result: event.data.result } : {}),
      ...(event.data.error !== undefined ? { error: event.data.error } : {}),
    },
  }),
  markExpired: ({ context, event }) => ({
    action: { ...context.action, status: "expired", finishedAt: event.timestamp },
  }),
};

export const inputs: ActionInputs<Actors> = {
  deadline: ({ context }) => ({ expiresAt: context.action.expiresAt, node: context.action.node }),
};

// ── Decisions ──────────────────────────────────────────────────────────────

/** The card's buttons: the only ids a decision may name. */
export const APPROVE_BUTTON = "approve";
export const DENY_BUTTON = "deny";

export type DecisionVerdict =
  | { readonly decide: true; readonly decision: "approve" | "reject"; readonly buttonId: string }
  | {
      readonly decide: false;
      readonly reason:
        | "not_a_client"
        | "no_button"
        | "not_decided_here"
        | "not_open"
        | "late";
    };

/**
 * Whether a button press decides a parked call, and how. Only the user's own
 * press counts: an event a client posted (`source: "client"`, which ingest
 * sets on everything it lets in) naming the card's `approve` or `deny`
 * button. Whatever the server or a plugin emits is `source: "server"` (the
 * classifier matching a typed "approve", a plugin's `ctx.emit`, the gate's
 * timeout), so none of it decides. Only the server that parked the call
 * decides it, while it is still open and before its deadline; the first
 * decision wins because the call is no longer open after it.
 */
export const decisionOf = (
  selection: Pick<ServerEvent<MessageActionSelectedData>, "source" | "timestamp" | "data">,
  action: Pick<ActionRecord, "status" | "node" | "expiresAt">,
  node: string,
): DecisionVerdict => {
  if (selection.source !== "client") return { decide: false, reason: "not_a_client" };
  const buttonId = selection.data.buttonId;
  if (buttonId !== APPROVE_BUTTON && buttonId !== DENY_BUTTON) {
    return { decide: false, reason: "no_button" };
  }
  if (action.node !== node) return { decide: false, reason: "not_decided_here" };
  if (action.status !== "requested") return { decide: false, reason: "not_open" };
  if (selection.timestamp >= action.expiresAt) return { decide: false, reason: "late" };
  return {
    decide: true,
    decision: buttonId === APPROVE_BUTTON ? "approve" : "reject",
    buttonId,
  };
};

// ── The card ───────────────────────────────────────────────────────────────

/** The approval prompt: two buttons, the first answer only, never typed. */
export const approvalPrompt = (timeoutMs: number = ACTION_TIMEOUT_MS): MessagePrompt => ({
  kind: "approval",
  buttons: [
    { id: APPROVE_BUTTON, label: "Approve", role: "approve" },
    { id: DENY_BUTTON, label: "Deny", role: "deny" },
  ],
  match: "exact",
  closedByOtherMessages: false,
  firstAnswerWins: true,
  lateAnswersIgnored: true,
  cancelledByHandlerFailure: false,
  capturesComposer: false,
  answerableAfterReload: true,
  timeoutMs,
  pushCategory: APPROVAL_CATEGORY,
});

/** A value as a card shows it: a string as it is, anything else as JSON. */
const shown = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "null");

/** One row per top-level arg; a non-object is one `args` row. */
export const argRows = (args: unknown): Array<{ key: string; value: string }> =>
  args !== null && typeof args === "object" && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([key, value]) => ({ key, value: shown(value) }))
    : args === undefined || args === null
      ? []
      : [{ key: "args", value: shown(args) }];

/** The readable fallback: `Approve delete_task? id: 42 · title: Buy milk`. */
export const cardContent = (title: string, args: unknown): string => {
  const rows = argRows(args);
  return rows.length > 0
    ? `Approve ${title}? ${rows.map((r) => `${r.key}: ${r.value}`).join(" · ")}`
    : `Approve ${title}?`;
};

/** The card's description (`metadata.card`): args as rows, never markdown. */
export const approvalCard = (
  request: Pick<ActionRequestedData, "title" | "owner" | "shownArgs">,
): MessageCard => {
  const body: MessageCardPart[] = [{ kind: "keyValue", rows: argRows(request.shownArgs) }];
  return {
    title: request.title,
    icon: "🔐",
    subtitle: request.owner,
    tone: "warning",
    body,
  };
};

/** A tool's result as text, cut to {@link ACTION_RESULT_MAX}. */
export const resultText = (output: unknown): string => {
  const text =
    output === undefined
      ? ""
      : typeof output === "string"
        ? output
        : (JSON.stringify(output) ?? String(output));
  return text.length > ACTION_RESULT_MAX ? `${text.slice(0, ACTION_RESULT_MAX - 1)}…` : text;
};

/** The short line that tells the user (and the model, reading the chat) how it went. */
export const outcomeLine = (
  action: Pick<ActionRecord, "title" | "status" | "outcome" | "result" | "error">,
): string => {
  switch (action.status) {
    case "rejected":
      return `Denied: ${action.title} was not done.`;
    case "expired":
      return `No answer in time: ${action.title} was not done.`;
    case "unknown":
      return `I restarted while ${action.title} was running, so I don't know whether it finished. I won't run it again.`;
    default:
      return action.outcome === "ok"
        ? `Done: ${action.title}.${action.result ? ` ${action.result}` : ""}`
        : `${action.title} failed: ${action.error ?? "unknown error"}.`;
  }
};

/**
 * How a call a thread made ended, as the thread's next message: the thread
 * waited on it (`needs_input`), and this resumes it. Says plainly whether it
 * ran, so the thread neither claims it nor runs it again.
 */
export const threadOutcomeMessage = (
  action: Pick<ActionRecord, "title" | "status" | "outcome" | "result" | "error">,
): string => {
  switch (action.status) {
    case "rejected":
      return `The user denied ${action.title}: it was NOT done. Do not call it again; go on without it and say so in your answer.`;
    case "expired":
      return `No one approved ${action.title} in time: it was NOT done. Do not call it again; go on without it and say so in your answer.`;
    case "unknown":
      return `The server restarted while ${action.title} was running: it may or may not have finished, and it will not run again. Check, if you can, and say so in your answer.`;
    default:
      return action.outcome === "ok"
        ? `The user approved ${action.title}, and it ran. Its result:\n${action.result || "(nothing)"}`
        : `The user approved ${action.title}, but it failed: ${action.error ?? "unknown error"}.`;
  }
};
