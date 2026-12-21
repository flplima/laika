import { Cause, Effect, Schema } from "effect";
import { toJSONSchema, type AgentTool } from "../core/agent.tool";
import type { RealtimeVoiceTool } from "../core/realtime-voice.service";
import { AgentToolError } from "../runtime/runtime.errors";
import type { ExportedPluginTool } from "../plugins/plugin-tools";
import type { HandlerContextBase } from "../plugins/plugins.context";
import { makeToolbox } from "../plugins/plugins.toolbox";
import type { CallTimerView } from "./calls.timer";

/**
 * What the voice model can call: the mode's read-only plugin tools, then the
 * two every call has.
 *
 * **The second read-only check.** Plugins were checked when they loaded
 * (`plugins/plugins.call.ts`); here nothing without `readOnly: true` gets
 * through, whatever a mode lists. The instruction-skill tools (`run_script`
 * among them) are never offered either.
 */

/** A tool that never answers would leave the model waiting on air. */
const TOOL_TIMEOUT = "30 seconds";

export interface CallToolbox {
  readonly tools: ReadonlyArray<AgentTool>;
  /** Names the mode lists that this call does not get, and why. */
  readonly left: ReadonlyArray<string>;
}

export const buildCallTools = (opts: {
  readonly wanted: ReadonlyArray<string>;
  readonly pluginTools: ReadonlyArray<ExportedPluginTool>;
  readonly ctxFor: (plugin: string) => HandlerContextBase;
  readonly timer: Effect.Effect<CallTimerView>;
  readonly bookmark: (category: string, summary: string) => Effect.Effect<void>;
}): CallToolbox => {
  const left: string[] = [];
  const allowed: ExportedPluginTool[] = [];
  for (const name of new Set(opts.wanted)) {
    const found = opts.pluginTools.find((t) => t.name === name);
    if (!found) left.push(`${name}: no such tool on this server`);
    else if (found.tool.readOnly !== true) left.push(`${name}: not readOnly`);
    else allowed.push(found);
  }

  const getCallTimer: AgentTool = {
    name: "get_call_timer",
    description: "How long this call has run and how much time is left, in seconds.",
    inputSchemaJSON: { type: "object", properties: {} },
    execute: () => opts.timer,
  };
  const Bookmark = Schema.Struct({ category: Schema.String, summary: Schema.String });
  const bookmarkInsight: AgentTool<typeof Bookmark.Type> = {
    name: "bookmark_insight",
    description:
      "Save something worth keeping from this call: a decision, an idea, a next " +
      "step. The user sees it after the call. It changes nothing else.",
    parameters: Bookmark,
    execute: ({ category, summary }) =>
      summary.trim()
        ? opts
            .bookmark(category.trim() || "note", summary.trim())
            .pipe(Effect.as({ saved: true }))
        : Effect.fail(
            new AgentToolError({ tool: "bookmark_insight", message: "summary is empty" }),
          ),
  };

  return {
    left,
    tools: [
      ...makeToolbox(
        {
          docs: [],
          search: () => Promise.resolve([]),
          pluginTools: allowed,
          ctxFor: opts.ctxFor,
        },
        allowed.map((t) => t.name),
      ),
      getCallTimer,
      bookmarkInsight as AgentTool,
    ],
  };
};

export const declareTool = (tool: AgentTool): RealtimeVoiceTool => ({
  name: tool.name,
  description: tool.description,
  parameters:
    tool.inputSchemaJSON ??
    (tool.parameters ? toJSONSchema(tool.parameters) : { type: "object", properties: {} }),
});

export type CallToolOutcome =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: false; readonly error: string };

/** Run one call from the model. Every failure is an outcome, a crash included. */
export const runCallTool = (
  tools: ReadonlyArray<AgentTool>,
  name: string,
  args: unknown,
): Effect.Effect<CallToolOutcome> =>
  Effect.gen(function* () {
    const failed = (error: string): CallToolOutcome => ({ ok: false, error });
    const tool = tools.find((t) => t.name === name);
    if (!tool) return failed(`no tool "${name}" on this call`);
    let decoded = args ?? {};
    if (tool.parameters && !tool.inputSchemaJSON) {
      const r = Schema.decodeUnknownResult(tool.parameters)(decoded);
      if (r._tag === "Failure") return failed(`invalid args: ${r.failure.message}`);
      decoded = r.success as object;
    }
    return yield* tool.execute(decoded).pipe(
      Effect.map((output): CallToolOutcome => ({ ok: true, output: output ?? null })),
      Effect.catch((e) => Effect.succeed(failed(e.message))),
      Effect.timeoutOrElse({
        duration: TOOL_TIMEOUT,
        orElse: () => Effect.succeed(failed("it took too long")),
      }),
      Effect.catchDefect((defect) =>
        Effect.logError(`Calls: tool ${name} crashed`, Cause.die(defect)).pipe(
          Effect.as(failed("it crashed")),
        ),
      ),
    );
  });
