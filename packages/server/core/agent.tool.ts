import { Effect, Schema } from "effect";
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
}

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
}

/** Bridge a Promise-based tool into the agent loop. */
export const fromPromiseTool = (tool: PromiseTool): AgentTool => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  inputSchemaJSON: tool.inputSchemaJSON,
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
  return rest;
};
