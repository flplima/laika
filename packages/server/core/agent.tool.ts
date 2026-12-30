import { Effect, Schema } from "effect";
import type { ToolPolicy } from "@laika/shared/events";
import { AgentToolError } from "../runtime/runtime.errors";

/**
 * Effect-side tool description. The agent loop converts `parameters` to a
 * JSON-Schema object once at the start of a run and hands it to the provider
 * tool-calling API; per-call args are decoded with the same Schema so the
 * model can't smuggle through fields the tool doesn't expect.
 */
export interface AgentTool<A = unknown> {
  readonly name: string;
  readonly description: string;
  /**
   * effect/Schema for the tool's parameters. The loop derives a JSON Schema for
   * the provider and decodes per-call args against it. Optional when
   * {@link inputSchemaJSON} is supplied instead (e.g. MCP tools, whose schema
   * arrives as raw JSON Schema rather than an effect/Schema).
   */
  readonly parameters?: Schema.Codec<A>;
  /**
   * Pre-built JSON Schema for the tool's parameters. When present it is sent to
   * the provider verbatim and per-call args are passed through without
   * effect/Schema decoding (the upstream — e.g. the MCP server — validates).
   */
  readonly inputSchemaJSON?: Record<string, unknown>;
  readonly execute: (args: A) => Effect.Effect<unknown, AgentToolError>;
  /** The plugin the tool belongs to, when it is a plugin's. */
  readonly owner?: string;
  /** True when the tool only reads: a promise its author makes. */
  readonly readOnly?: boolean;
  /**
   * What it may do without asking (see `actions/actions.gate.ts`): `free`
   * runs, `ask` is parked for the user's yes, `never` is not offered and is
   * refused. Unset: `free` when `readOnly`, else the default policy.
   */
  readonly policy?: ToolPolicy;
}

const END_RUN = Symbol.for("laika.agent.endRun");

/**
 * What a tool returns to end the agent's run after this round: the model
 * gets `result` as the call's result, the round is recorded, and `Agent.run`
 * returns with stopReason `needs_input` instead of asking the model again.
 * A typed outcome, never an exception: the call itself succeeded.
 */
export interface EndRun {
  readonly [END_RUN]: true;
  readonly reason: "needs_input";
  readonly result: unknown;
}

export const endRun = (result: unknown): EndRun => ({
  [END_RUN]: true,
  reason: "needs_input",
  result,
});

export const isEndRun = (value: unknown): value is EndRun =>
  typeof value === "object" && value !== null && (value as Partial<EndRun>)[END_RUN] === true;

/**
 * A Promise-based tool, as plugins write them (`SkillTool`). Structural, so
 * core does not import the plugin context.
 */
export interface PromiseTool<A = any> {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Schema.Codec<A>;
  readonly inputSchemaJSON?: Record<string, unknown>;
  readonly execute: (args: A) => Promise<unknown>;
  readonly owner?: string;
  readonly readOnly?: boolean;
  readonly policy?: ToolPolicy;
  /** What an approval card calls it. */
  readonly title?: string;
  /** What an approval card and the log show of its args. */
  readonly redact?: (args: A) => unknown;
}

/**
 * Bridge a Promise-based tool into the agent loop. A plugin's tool goes
 * through `plugins/plugin-tool.binding.ts` instead, which calls this.
 */
export const fromPromiseTool = (tool: PromiseTool): AgentTool => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  inputSchemaJSON: tool.inputSchemaJSON,
  ...(tool.owner !== undefined ? { owner: tool.owner } : {}),
  ...(tool.readOnly !== undefined ? { readOnly: tool.readOnly } : {}),
  ...(tool.policy !== undefined ? { policy: tool.policy } : {}),
  execute: (args) =>
    Effect.tryPromise({
      try: () => tool.execute(args),
      catch: (cause) =>
        new AgentToolError({
          tool: tool.name,
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    }),
});

/**
 * How one tool call went. Never a failure: each caller words the outcome
 * its own way (the agent loop, a live call, `use_tool`).
 */
export type ToolCallOutcome =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: false; readonly kind: "unknown"; readonly message: string }
  | { readonly ok: false; readonly kind: "invalid_args"; readonly message: string }
  | {
      readonly ok: false;
      readonly kind: "failed";
      readonly message: string;
      readonly error: AgentToolError;
    };

/**
 * Run one tool call: find the tool by `name`, decode `args` against its
 * `parameters`, execute it. The one place every tool call goes through.
 *
 * A tool with `inputSchemaJSON` (MCP, for one) is not decoded: its args pass
 * through and the upstream validates them. Args that are not decoded default
 * to `{}`. A defect in the tool is not caught here.
 */
export const runToolCall = (
  find: (name: string) => AgentTool | undefined,
  name: string,
  args: unknown,
): Effect.Effect<ToolCallOutcome> =>
  Effect.gen(function* () {
    const tool = find(name);
    if (!tool) return { ok: false, kind: "unknown", message: `unknown tool "${name}"` } as const;
    let decoded: unknown = args ?? {};
    if (tool.parameters && !tool.inputSchemaJSON) {
      const r = Schema.decodeUnknownResult(tool.parameters)(args);
      if (r._tag === "Failure") {
        return {
          ok: false,
          kind: "invalid_args",
          message: `invalid args: ${r.failure.message}`,
        } as const;
      }
      decoded = r.success;
    }
    const ran = yield* Effect.result(tool.execute(decoded));
    return ran._tag === "Success"
      ? ({ ok: true, output: ran.success } as const)
      : ({ ok: false, kind: "failed", message: ran.failure.message, error: ran.failure } as const);
  });

const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Define an agent tool. `name` must match `[a-z][a-z0-9_]*` to satisfy every
 * provider's identifier rules (Anthropic, OpenAI, Gemini all converge on this
 * shape).
 */
export const defineTool = <A>(spec: {
  name: string;
  description: string;
  parameters: Schema.Codec<A>;
  execute: (args: A) => Effect.Effect<unknown, AgentToolError>;
}): AgentTool<A> => {
  if (!NAME_RE.test(spec.name)) {
    throw new Error(
      `Agent tool name "${spec.name}" must match /^[a-z][a-z0-9_]*$/`,
    );
  }
  return spec;
};

/**
 * Convert an effect/Schema to a JSON-Schema object suitable for the provider
 * `tool` payloads. Effect's JSONSchema module already emits draft-7-compatible
 * output; we strip its `$schema`/`$defs` keys when present, since some
 * providers reject unknown top-level fields.
 */
export const toJSONSchema = <A>(
  schema: Schema.Codec<A>,
): Record<string, unknown> => {
  // v4 moved Schema -> JSON Schema onto Schema itself (the JsonSchema module
  // now only parses raw JSON Schema *into* documents). The document wraps the
  // schema alongside its `$defs`, so we unwrap it to the bare object the
  // provider tool payloads expect.
  const doc = Schema.toJsonSchemaDocument(schema);
  const json = doc.schema as unknown as Record<string, unknown>;
  // Providers are strict about extra top-level keys.
  const { $schema, ...rest } = json;
  void $schema;
  // A tool's input is an object, and providers require the schema to say so.
  // A struct with no fields comes out as `{ not: { type: "null" } }` (any
  // non-null value), which Anthropic refuses: say what it means for a tool.
  const shaped = "type" in rest || "properties" in rest || "anyOf" in rest || "oneOf" in rest;
  if (!shaped) return { type: "object", properties: {} };
  return rest;
};
