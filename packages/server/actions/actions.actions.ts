/**
 * The approvals' pure logic: how the log moves one parked call
 * (./actions.machine decides when each runs), which button press is a
 * decision, and what the card asking the user says. Nothing here does I/O.
 */
import {
  ACTION_RESULT_MAX,
  ActionDecidedEvent,
  ActionRuleRemovedEvent,
  ActionRuleSetEvent,
  MessageActionSelectedEvent,
  type ActionDecidedData,
  type ActionRequestedData,
  type ActionRuleRemovedData,
  type ActionRuleSetData,
  type MessageActionSelectedData,
} from "@laika/shared/events";
import { argRowsOf } from "@laika/shared/approvals";
import type { MessageCard, MessageCardPart } from "@laika/shared/message.card";
import type { MessagePrompt } from "@laika/shared/message.prompt";
import { APPROVAL_CATEGORY } from "@laika/shared/push.categories";
import type { ServerEvent } from "../events/events.service";
import type { ActionActions, ActionGuards, ActionInputs } from "./actions.machine";
import type { actors } from "./actions.effects";
import type { ActionRule } from "./actions.gate";
import type { ActionRecord } from "./actions.types";

type Actors = typeof actors;

/** How long a parked call waits for the user: the card's prompt timeout too. */
export const ACTION_TIMEOUT_MS = 3_600_000;

/**
 * The record a request starts, before anything else happened to it. A call
 * a rule let through is approved from the start: no one decides it.
 */
export const recordOf = (event: ServerEvent<ActionRequestedData>): ActionRecord => ({
  ...event.data,
  id: event.id,
  requestedAt: event.timestamp,
  causationId: event.causationId,
  status: event.data.decidedBy === "rule" ? "approved" : "requested",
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
/** "Always allow": approves this call and sets a rule for its tool. */
export const ALWAYS_BUTTON = "always";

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
  action: Pick<ActionRecord, "status" | "node" | "expiresAt"> & { readonly policy?: string },
  node: string,
): DecisionVerdict => {
  if (selection.source !== "client") return { decide: false, reason: "not_a_client" };
  const buttonId = selection.data.buttonId;
  const always = buttonId === ALWAYS_BUTTON && action.policy !== "always-ask";
  if (buttonId !== APPROVE_BUTTON && buttonId !== DENY_BUTTON && !always) {
    return { decide: false, reason: "no_button" };
  }
  if (action.node !== node) return { decide: false, reason: "not_decided_here" };
  if (action.status !== "requested") return { decide: false, reason: "not_open" };
  if (selection.timestamp >= action.expiresAt) return { decide: false, reason: "late" };
  return {
    decide: true,
    decision: buttonId === DENY_BUTTON ? "reject" : "approve",
    buttonId,
  };
};

// ── Rules ("Always allow") ─────────────────────────────────────────────────

/**
 * What the rules are folded from. A rule counts only when it names the
 * user's own press: a client's `always` press on a card, then the decision
 * that press made, written by the same server as the rule. Whatever a plugin
 * or the model emits is `source: "server"`, so it cannot make such a press,
 * and a rule event it writes counts for nothing. Kept order-free (a rule may
 * reach a third server before the press does): {@link rulesOf} checks every
 * rule against what has arrived so far.
 */
export interface RulesState {
  /** Rule-set events by rule id, with their origin and time. */
  readonly sets: Map<string, { readonly data: ActionRuleSetData; readonly origin: string; readonly at: number }>;
  readonly removed: Set<string>;
  /** A client's `always` presses: selection id → card message id. */
  readonly presses: Map<string, string>;
  /** `always` decisions: action id → what it names and who wrote it. */
  readonly decisions: Map<string, { readonly selectionId: string; readonly messageId: string; readonly origin: string }>;
}

export const emptyRules = (): RulesState => ({
  sets: new Map(),
  removed: new Set(),
  presses: new Map(),
  decisions: new Map(),
});

type Folded = Pick<ServerEvent, "id" | "type" | "source" | "timestamp" | "data"> & { readonly origin?: string };

/** Fold one event into the rules (any other event is ignored). Mutates `state`. */
export const foldRule = (state: RulesState, event: Folded): void => {
  switch (event.type) {
    case MessageActionSelectedEvent.type: {
      const data = event.data as MessageActionSelectedData;
      if (event.source === "client" && data.buttonId === ALWAYS_BUTTON) state.presses.set(event.id, data.messageId);
      return;
    }
    case ActionDecidedEvent.type: {
      const data = event.data as ActionDecidedData;
      if (data.buttonId === ALWAYS_BUTTON && data.decision === "approve" && !state.decisions.has(data.actionId)) {
        state.decisions.set(data.actionId, {
          selectionId: data.selectionId,
          messageId: data.messageId,
          origin: event.origin ?? "",
        });
      }
      return;
    }
    case ActionRuleSetEvent.type: {
      const data = event.data as ActionRuleSetData;
      if (!state.sets.has(data.ruleId)) {
        state.sets.set(data.ruleId, { data, origin: event.origin ?? "", at: event.timestamp });
      }
      return;
    }
    case ActionRuleRemovedEvent.type:
      state.removed.add((event.data as ActionRuleRemovedData).ruleId);
      return;
    default:
      return;
  }
};

/**
 * The rules in force, oldest first: each set by the user's own `always`
 * press, not removed. `recordFor` checks the tool against the action, when
 * this server has it (a peer without `LAIKA_PEER_TOKEN` does not).
 */
export const rulesOf = (
  state: RulesState,
  recordFor: (actionId: string) => Pick<ActionRecord, "tool" | "policy"> | undefined,
): ActionRule[] => {
  const rules: ActionRule[] = [];
  const seen = new Set<string>();
  for (const [ruleId, { data, origin, at }] of state.sets) {
    if (state.removed.has(ruleId) || seen.has(data.setBy)) continue;
    const decision = state.decisions.get(data.setBy);
    if (!decision || decision.origin !== origin) continue;
    if (state.presses.get(decision.selectionId) !== decision.messageId) continue;
    const record = recordFor(data.setBy);
    if (record && (record.tool !== data.toolId || record.policy === "always-ask")) continue;
    seen.add(data.setBy);
    rules.push({ ruleId, toolId: data.toolId, title: data.title, owner: data.owner, setBy: data.setBy, setAt: at });
  }
  return rules.sort((a, b) => a.setAt - b.setAt);
};

// ── The card ───────────────────────────────────────────────────────────────

/**
 * The approval prompt: Approve, Deny and (unless the tool is `always-ask`)
 * "Always allow"; the first answer only, never typed. The notification keeps
 * Approve and Deny: its category has no `always` role.
 */
export const approvalPrompt = (
  timeoutMs: number = ACTION_TIMEOUT_MS,
  allowAlways = true,
): MessagePrompt => ({
  kind: "approval",
  buttons: [
    { id: APPROVE_BUTTON, label: "Approve", role: "approve" },
    { id: DENY_BUTTON, label: "Deny", role: "deny" },
    ...(allowAlways ? [{ id: ALWAYS_BUTTON, label: "Always allow", role: "always" }] : []),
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

/** One row per top-level arg; a non-object is one `args` row. */
export const argRows = argRowsOf;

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
