import { Effect, Schema } from "effect";
import { fromPromiseTool, type AgentTool, type PromiseTool } from "../core/agent.tool";
import { AgentToolError } from "../runtime/runtime.errors";
import {
  ActionGate,
  policyOf,
  ToolOrigin,
  type ActionTarget,
  type ToolPolicy,
} from "../actions/actions.gate";

/**
 * Where a plugin's tool becomes an agent tool: a tool a plugin shares
 * (./plugin-tools), a tool a handler hands to `ctx.agent.run`, its own tools
 * (`ctx.ownTools()`), and the instruction-skill tools (./plugins.toolbox,
 * `owner` unset: they are core's). It keeps who owns the tool and whether it
 * only reads.
 *
 * Every plugin tool goes through here and nowhere else, so this is where its
 * policy is enforced, when it is called:
 *
 *  - `free`: it runs.
 *  - `never`: refused (and never offered: the registry leaves it out).
 *  - `ask` under an "Always allow" rule (`gate.ruleFor`): it runs at once,
 *    like `free`, but is logged as an action, `decidedBy: "rule"`.
 *  - `ask` (no rule) and `always-ask` (a rule or not): it does NOT run. The call is parked through {@link ActionGate}
 *    (an `ActionRequestedEvent` and a card for the user), and the model gets
 *    a success at once, `{ status: "waiting_for_approval", actionId, note }`.
 *    Nothing blocks, so a parked call holds back no other message. Once
 *    approved, the actions service runs the registered tool's own `execute`
 *    (actions/actions.effects.ts), which never comes through here: no flag a
 *    caller sets can skip the gate.
 *
 * A call can only be parked when it can be run again later, after a restart
 * too: `target` says how (a registered tool's id, an MCP tool). An `ask` tool
 * without one (a handler's ad-hoc tool) is refused.
 *
 * Core's own tools (`owner` unset) name no policy and run.
 */
export const bindPluginTool = (
  owner: string | undefined,
  tool: Omit<PromiseTool, "owner">,
  target: ActionTarget | undefined = targetOf(tool),
): AgentTool => {
  const bound = fromPromiseTool({
    ...tool,
    ...(owner !== undefined ? { owner } : {}),
  });
  if (owner === undefined && tool.policy === undefined) return bound;
  return {
    ...bound,
    execute: (args) =>
      Effect.gen(function* () {
        const gate = yield* ActionGate;
        const policy = policyOf(tool, gate.defaultPolicy);
        if (policy === "free") return yield* bound.execute(args);
        if (policy === "never") {
          return yield* new AgentToolError({
            tool: tool.name,
            message: "this tool is not allowed to run",
          });
        }
        if (!target || owner === undefined) {
          return yield* new AgentToolError({
            tool: tool.name,
            message:
              "this tool needs the user's approval, and a call to it cannot be parked " +
              "(register it with registerPlugin(..., { tools }) to ask for one)",
          });
        }
        const json = encodeArgs(tool, args);
        const toolId = toolIdOf(target);
        const call = {
          tool: toolId,
          target,
          title: tool.title ?? toolId,
          owner,
          args: json,
          shownArgs: shownArgsOf(tool, args, json),
          origin: yield* ToolOrigin,
          policy,
        } as const;
        const rule = policy === "ask" ? gate.ruleFor(toolId) : undefined;
        if (rule) return yield* gate.runUnderRule(call, rule, bound.execute(args));
        return yield* gate.request(call);
      }),
  };
};

/** The id an action names its tool by. */
export const toolIdOf = (target: ActionTarget): string =>
  target.kind === "plugin" ? target.id : `mcp:${target.serverUrl}#${target.name}`;

/**
 * Args as JSON: encoded back through the tool's schema (what was decoded on
 * the way in), so the stored call decodes again to the same value.
 */
const encodeArgs = (tool: Omit<PromiseTool, "owner">, args: unknown): unknown => {
  if (!tool.parameters || tool.inputSchemaJSON) return args ?? {};
  const r = Schema.encodeUnknownResult(tool.parameters)(args);
  return r._tag === "Success" ? r.success : args;
};

/** What a card shows: `redact(args)`, as JSON; a throwing redact shows nothing. */
const shownArgsOf = (tool: Omit<PromiseTool, "owner">, args: unknown, json: unknown): unknown => {
  if (!tool.redact) return json;
  try {
    return JSON.parse(JSON.stringify(tool.redact(args) ?? null));
  } catch {
    return { redacted: true };
  }
};

/**
 * Tools core made that can be parked by how they run (an MCP server's tool,
 * from `ctx.mcp.connect`), by object identity: a plugin's own object cannot
 * claim a target this way.
 */
const targets = new WeakMap<object, ActionTarget>();

/** Mark a tool core built as parkable, run again through `target`. */
export const markActionTarget = <T extends object>(tool: T, target: ActionTarget): T => {
  targets.set(tool, target);
  return tool;
};

const targetOf = (tool: object): ActionTarget | undefined => targets.get(tool);

/**
 * The policy fields of an MCP server's tool: what the plugin says for it
 * (`ctx.mcp.connect(urls, { policy })`), else `readOnly` when the server
 * marks it so (which means `free`), else nothing: the default policy.
 */
export const mcpToolPolicy = (
  spec: { readonly name: string; readonly readOnly: boolean; readonly destructive: boolean },
  policy:
    | ((
        tool: string,
        hints: { readonly readOnly: boolean; readonly destructive: boolean },
      ) => ToolPolicy | undefined)
    | undefined,
): { readonly policy?: ToolPolicy; readonly readOnly?: true } => {
  const named = policy?.(spec.name, {
    readOnly: spec.readOnly,
    destructive: spec.destructive,
  });
  if (named !== undefined) return { policy: named };
  return spec.readOnly ? { readOnly: true } : {};
};
