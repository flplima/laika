/**
 * The Approvals screen's data, as the server and the apps exchange it
 * (`GET /api/actions`, `GET /api/actions/rules`,
 * `DELETE /api/actions/rules/:ruleId`; server:
 * packages/server/http/routes/action-log.ts).
 *
 * The screen has two parts: the "Always allow" rules in force, each with a
 * Remove, and the history, the action log newest first. The log's rows
 * carry the arguments as the approval card showed them (`shownArgs`, after
 * the tool's `redact`), never the real ones; they come over HTTP only, never
 * in an event a client gets.
 *
 * Pure: no I/O, runs on the server and in every client.
 */

/** A rule in force, as `GET /api/actions/rules` lists it. */
export interface ApprovalRuleWire {
  readonly ruleId: string;
  /** The tool it allows (`<plugin>__<tool>`, or `mcp:<server>#<tool>`). */
  readonly toolId: string;
  /** What the card called the tool. */
  readonly title: string;
  /** The plugin the tool belongs to. */
  readonly owner: string;
  /** The action whose "Always allow" press set it. */
  readonly setBy: string;
  /** Epoch ms it was set. */
  readonly setAt: number;
}

/** How a call in the history ended, in one word the screen shows. */
export type ApprovalOutcome =
  | "waiting"
  | "approved"
  | "denied"
  | "expired"
  | "rule"
  | "failed"
  | "unknown";

/** What the screen calls each outcome. */
export const APPROVAL_OUTCOME_LABELS: Readonly<Record<ApprovalOutcome, string>> = {
  waiting: "waiting",
  approved: "approved",
  denied: "denied",
  expired: "expired",
  rule: "ran under a rule",
  failed: "failed",
  unknown: "unknown",
};

/** The fields of a `GET /api/actions` row the screen reads. */
export interface ApprovalLogRowWire {
  readonly id: string;
  readonly title: string;
  readonly owner: string;
  readonly status: string;
  readonly outcome?: string;
  readonly decidedBy?: string;
  readonly shownArgs?: unknown;
  readonly requestedAt: number;
  readonly finishedAt?: number;
  readonly decision?: { readonly at?: number };
  /** The approval card's message; none for a call a rule let through. */
  readonly messageId?: string;
}

/** A log row's outcome, from its status, its outcome and who decided it. */
export const approvalOutcomeOf = (
  row: Pick<ApprovalLogRowWire, "status" | "outcome" | "decidedBy">,
): ApprovalOutcome => {
  if (row.status === "unknown") return "unknown";
  if (row.status === "rejected") return "denied";
  if (row.status === "expired") return "expired";
  if (row.status === "requested") return "waiting";
  if (row.outcome === "error") return "failed";
  return row.decidedBy === "rule" ? "rule" : "approved";
};

/** When a log row last moved: its end, else its decision, else its request. */
export const approvalAtOf = (row: ApprovalLogRowWire): number =>
  row.finishedAt ?? row.decision?.at ?? row.requestedAt;

/** A value as a card shows it: a string as it is, anything else as JSON. */
const shown = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "null");

/** One row per top-level arg, as the approval card draws them; a non-object is one `args` row. */
export const argRowsOf = (args: unknown): Array<{ key: string; value: string }> =>
  args !== null && typeof args === "object" && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([key, value]) => ({ key, value: shown(value) }))
    : args === undefined || args === null
      ? []
      : [{ key: "args", value: shown(args) }];

/** Longest arg value the history shows, and how many args. */
export const HISTORY_ARG_MAX = 80;
export const HISTORY_ARGS_MAX = 6;

/** The args of a history row: as the card, clipped. */
export const clippedArgRowsOf = (args: unknown): Array<{ key: string; value: string }> =>
  argRowsOf(args)
    .slice(0, HISTORY_ARGS_MAX)
    .map(({ key, value }) => ({
      key,
      value: value.length > HISTORY_ARG_MAX ? `${value.slice(0, HISTORY_ARG_MAX - 1)}…` : value,
    }));

/** How many log rows the screen asks for. */
export const APPROVALS_HISTORY_LIMIT = 50;

/** The wire event types that move the screen: a call's own events and the rules'. */
export const APPROVAL_STREAM_EVENT_TYPES: ReadonlySet<string> = new Set([
  "ActionDecidedEvent",
  "ActionStartedEvent",
  "ActionFinishedEvent",
  "ActionExpiredEvent",
  "ActionRuleSetEvent",
  "ActionRuleRemovedEvent",
]);
