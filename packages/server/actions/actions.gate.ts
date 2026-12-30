/**
 * The approval gate as every tool call sees it: two fiber-local References
 * and the pure helpers around them. A bound plugin tool
 * (`plugins/plugin-tool.binding.ts`) reads {@link ActionGate} when it is
 * called; an `ask` call is parked through it instead of run.
 *
 * {@link ActionGate} defaults to a gate that parks nothing: an `ask` call is
 * refused. The real one is provided by `ActionsLive` (./actions.service), so
 * a runtime without the actions service fails closed, never open.
 */
import { createHash } from "node:crypto";
import { Context, Effect } from "effect";
import type { ApprovalRuleWire } from "@laika/shared/approvals";
import type { ActionOrigin, ActionTarget, ToolPolicy } from "@laika/shared/events";
import { AgentToolError } from "../runtime/runtime.errors";

export type { ActionOrigin, ActionTarget, ToolPolicy };

/** The policies a tool may name. */
export const TOOL_POLICIES: ReadonlyArray<ToolPolicy> = ["free", "ask", "always-ask", "never"];

/** What `LAIKA_TOOL_POLICY_DEFAULT` may say. */
export type DefaultToolPolicy = "free" | "ask";

/**
 * A tool's policy: its own, else `free` for a `readOnly` tool, else
 * `fallback` (the default policy).
 */
export const policyOf = (
  tool: { readonly policy?: ToolPolicy; readonly readOnly?: boolean },
  fallback: DefaultToolPolicy,
): ToolPolicy => tool.policy ?? (tool.readOnly === true ? "free" : fallback);

/** One parked call, as the binding hands it to the gate. */
export interface GatedCall {
  readonly tool: string;
  readonly target: ActionTarget;
  readonly title: string;
  readonly owner: string;
  /** The args as JSON: encoded through the tool's schema. */
  readonly args: unknown;
  /** What the card and the log show (`redact(args)`), JSON. */
  readonly shownArgs: unknown;
  readonly origin: ActionOrigin;
  /** `always-ask`: no "Always allow" on its card, and no rule lets it run. */
  readonly policy: "ask" | "always-ask";
}

/** An "Always allow" rule, as the gate reads it (folded from ActionRuleSetEvent). */
export type ActionRule = ApprovalRuleWire;

/** What the model gets back from a parked call: a success, never an error. */
export interface WaitingForApproval {
  readonly status: "waiting_for_approval";
  readonly actionId: string;
  readonly note: string;
  /** The approval card (MessageCreatedEvent id). */
  readonly messageId?: string;
  /** What the card calls the call. */
  readonly title?: string;
  /** Epoch ms: it expires unanswered then. */
  readonly expiresAt?: number;
}

/** Is a tool's output a parked call (see {@link WaitingForApproval})? */
export const isWaitingForApproval = (value: unknown): value is WaitingForApproval =>
  typeof value === "object" &&
  value !== null &&
  (value as Partial<WaitingForApproval>).status === "waiting_for_approval" &&
  typeof (value as Partial<WaitingForApproval>).actionId === "string";

export interface ActionGateShape {
  /** The policy of a tool that names none and is not `readOnly`. */
  readonly defaultPolicy: DefaultToolPolicy;
  /** Park a call: log it, post the card, and answer at once. */
  readonly request: (call: GatedCall) => Effect.Effect<WaitingForApproval, AgentToolError>;
  /** The rule that lets this tool run without asking, if any. */
  readonly ruleFor: (toolId: string) => ActionRule | undefined;
  /**
   * Run a call under a rule, at once: logged as an action (requested with
   * `decidedBy: "rule"`, started, finished), with no card. Its output or
   * error is the run's own.
   */
  readonly runUnderRule: (
    call: GatedCall,
    rule: ActionRule,
    run: Effect.Effect<unknown, AgentToolError>,
  ) => Effect.Effect<unknown, AgentToolError>;
}

/** The gate when none is provided: nothing can be parked, so `ask` is refused. */
const closedGate: ActionGateShape = {
  defaultPolicy: "free",
  request: (call) =>
    Effect.fail(
      new AgentToolError({
        tool: call.tool,
        message: "this tool needs the user's approval, and approvals are not available here",
      }),
    ),
  ruleFor: () => undefined,
  runUnderRule: (call) =>
    Effect.fail(
      new AgentToolError({ tool: call.tool, message: "approvals are not available here" }),
    ),
};

export const ActionGate = Context.Reference<ActionGateShape>("ActionGate", {
  defaultValue: () => closedGate,
});

/**
 * Where the current tool call comes from. Set around an agent run by the
 * main conversation (`chat`), a thread (`thread`) and a live call (`call`);
 * anything else (a plugin handler's own agent or tools) is `handler`.
 */
export const ToolOrigin = Context.Reference<ActionOrigin>("ToolOrigin", {
  defaultValue: () => ({ kind: "handler" }),
});

export const withToolOrigin = <A, E, R>(
  origin: ActionOrigin,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, ToolOrigin, origin);

/** JSON with every object's keys sorted, so equal values hash equal. */
export const canonicalJson = (value: unknown): string => {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
};

/** SHA-256 (hex) of the canonical JSON of `args`. */
export const argsHashOf = (args: unknown): string =>
  createHash("sha256").update(canonicalJson(args)).digest("hex");

/** What a parked call tells the model, in one sentence. */
export const waitingNote = (title: string): string =>
  `The user was asked to approve ${title}; it has not run, so do not call it again ` +
  "and do not say it was done: tell the user it waits for their approval.";
