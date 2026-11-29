import { Context, Duration, Effect, Layer, Schema } from "effect";
import { AgentError } from "../runtime/runtime.errors";
import { LanguageModel, type LanguageModelShape } from "./language-model.service";
import type {
  AiChatResponse,
  AiMessage,
  AiToolCall,
  AiToolSpec,
} from "./language-model.types";
import type { AgentTool } from "./agent.tool";
import { BRIEF_REPLY } from "./reply-style";
import { toJSONSchema } from "./agent.tool";
import {
  WRITTEN_CALL_FAILURE,
  WRITTEN_CALL_NUDGE,
  writtenToolCall,
} from "./agent.written-call";

export interface AgentStepToolCall {
  readonly name: string;
  readonly args: unknown;
  readonly result?: unknown;
  readonly error?: string;
}

export interface AgentStep {
  readonly index: number;
  readonly assistantText?: string;
  readonly toolCalls?: ReadonlyArray<AgentStepToolCall>;
  readonly final?: string;
}

export type AgentStopReason =
  | "completed"
  | "max_steps"
  | "timeout"
  | "tool_error";

export interface AgentResult {
  readonly answer: string;
  readonly steps: ReadonlyArray<AgentStep>;
  readonly stopReason: AgentStopReason;
}

export interface AgentRunOptions {
  readonly goal: string;
  readonly tools: ReadonlyArray<AgentTool>;
  readonly system?: string;
  /** Optional seed transcript (e.g. recent chat history). */
  readonly history?: ReadonlyArray<AiMessage>;
  /** Max LLM turns. Default 10. */
  readonly maxSteps?: number;
  /** Wall-clock budget. Default 60 000 ms. */
  readonly timeoutMs?: number;
  readonly model?: string;
  /**
   * The LanguageModel to run on, e.g. `LanguageModels.get("smart")` for an
   * agent thread. Default: the default LanguageModel.
   */
  readonly languageModel?: LanguageModelShape;
  /**
   * Hold the final answer to BRIEF_REPLY (under 25 words unless the user asks
   * for more). Default true: every agent answer is a chat message. Pass false
   * only when code consumes the answer.
   */
  readonly brief?: boolean;
  readonly onStep?: (step: AgentStep) => Effect.Effect<void>;
}

const MAX_CONSECUTIVE_TOOL_ERRORS = 3;
const DEFAULT_MAX_STEPS = 10;
const DEFAULT_TIMEOUT_MS = 60_000;

/** Stringify a tool result for the wire. Strings pass through unchanged so the
 *  model doesn't see surplus quotes; everything else is JSON-encoded. */
const encodeToolResult = (value: unknown): string => {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
};

const encodeToolError = (message: string): string =>
  JSON.stringify({ error: message });

const makeAgent = Effect.gen(function* () {
    const defaultModel = yield* LanguageModel;

    const run = (
      opts: AgentRunOptions,
    ): Effect.Effect<AgentResult, AgentError> => {
      const ai = opts.languageModel ?? defaultModel;
      const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
      const system =
        opts.brief === false
          ? opts.system
          : [opts.system, BRIEF_REPLY].filter(Boolean).join("\n\n");
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

      const toolMap = new Map<string, AgentTool>(
        opts.tools.map((t) => [t.name, t]),
      );
      const aiTools: ReadonlyArray<AiToolSpec> = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchemaJSON:
          t.inputSchemaJSON ??
          (t.parameters
            ? toJSONSchema(t.parameters)
            : { type: "object", properties: {} }),
      }));

      // Shared state captured by both the main program and the timeout fallback
      // so a partial transcript survives the wall-clock cutoff.
      const steps: AgentStep[] = [];
      let lastAssistantText = "";

      const pushStep = (step: AgentStep): Effect.Effect<void> =>
        Effect.gen(function* () {
          steps.push(step);
          if (opts.onStep) yield* opts.onStep(step);
        });

      const executeCall = (
        tc: AiToolCall,
      ): Effect.Effect<{ message: AiMessage; record: AgentStepToolCall }> =>
        Effect.gen(function* () {
          const tool = toolMap.get(tc.name);
          if (!tool) {
            const err = `unknown tool "${tc.name}"`;
            return {
              message: {
                role: "tool",
                toolCallId: tc.id,
                content: encodeToolError(err),
              },
              record: { name: tc.name, args: tc.args, error: err },
            };
          }
          // Tools carrying a raw `inputSchemaJSON` (e.g. MCP) skip effect/Schema
          // decoding — args pass through and the upstream validates them.
          let decodedArgs: unknown = tc.args ?? {};
          if (tool.parameters && !tool.inputSchemaJSON) {
            const decoded = Schema.decodeUnknownResult(tool.parameters)(
              tc.args,
            );
            if (decoded._tag === "Failure") {
              const err = `invalid args: ${decoded.failure.message}`;
              return {
                message: {
                  role: "tool",
                  toolCallId: tc.id,
                  content: encodeToolError(err),
                },
                record: { name: tc.name, args: tc.args, error: err },
              };
            }
            decodedArgs = decoded.success;
          }
          const ran = yield* Effect.result(tool.execute(decodedArgs));
          if (ran._tag === "Failure") {
            return {
              message: {
                role: "tool",
                toolCallId: tc.id,
                content: encodeToolError(ran.failure.message),
              },
              record: {
                name: tc.name,
                args: tc.args,
                error: ran.failure.message,
              },
            };
          }
          return {
            message: {
              role: "tool",
              toolCallId: tc.id,
              content: encodeToolResult(ran.success),
            },
            record: { name: tc.name, args: tc.args, result: ran.success },
          };
        });

      const loop = Effect.gen(function* () {
        const messages: AiMessage[] = [...(opts.history ?? [])];
        messages.push({ role: "user", content: opts.goal });
        let consecutiveErrors = 0;
        // A turn that wrote a tool call as text gets one nudge; a second one
        // ends the run (see agent.written-call.ts).
        let nudged = false;
        const toolNames = opts.tools.map((t) => t.name);

        for (let i = 0; i < maxSteps; i++) {
          const resp: AiChatResponse = yield* ai.chat({
            messages,
            system,
            tools: aiTools,
            toolChoice: "auto",
            model: opts.model,
          });

          // Always record the assistant turn so subsequent tool messages have
          // a parent (Anthropic requires the tool_use blocks to be present).
          messages.push({
            role: "assistant",
            content: resp.text,
            toolCalls: resp.toolCalls.length > 0 ? resp.toolCalls : undefined,
          });
          const done =
            resp.stopReason !== "tool_use" || resp.toolCalls.length === 0;
          if (
            done &&
            resp.toolCalls.length === 0 &&
            writtenToolCall(resp.text, toolNames)
          ) {
            // Recorded, but never the answer: what it confirms never ran.
            yield* pushStep({ index: i, assistantText: resp.text });
            if (nudged) {
              return {
                answer: WRITTEN_CALL_FAILURE,
                steps,
                stopReason: "tool_error" as const,
              };
            }
            nudged = true;
            messages.push({ role: "user", content: WRITTEN_CALL_NUDGE });
            continue;
          }
          if (resp.text) lastAssistantText = resp.text;

          if (done) {
            yield* pushStep({
              index: i,
              assistantText: resp.text,
              final: resp.text,
            });
            return {
              answer: resp.text,
              steps,
              stopReason: "completed" as const,
            };
          }

          const callRecords: AgentStepToolCall[] = [];
          let anySuccess = false;
          for (const tc of resp.toolCalls) {
            const { message, record } = yield* executeCall(tc);
            messages.push(message);
            callRecords.push(record);
            if (record.error === undefined) anySuccess = true;
          }

          yield* pushStep({
            index: i,
            assistantText: resp.text,
            toolCalls: callRecords,
          });

          if (!anySuccess) {
            consecutiveErrors++;
            if (consecutiveErrors >= MAX_CONSECUTIVE_TOOL_ERRORS) {
              return {
                answer:
                  lastAssistantText ||
                  "I couldn't complete this task — every tool call is failing.",
                steps,
                stopReason: "tool_error" as const,
              };
            }
          } else {
            consecutiveErrors = 0;
          }
        }

        // Max steps exhausted — force a tool-less wrap-up so the user still
        // gets some answer.
        const wrap: AiChatResponse = yield* ai.chat({
          messages: [
            ...messages,
            {
              role: "user",
              content:
                "You have reached the step budget. Reply now with the best final answer you can give based on what you have learned. Do not call any tools.",
            },
          ],
          system,
          toolChoice: "none",
          model: opts.model,
        });
        return {
          answer: wrap.text || lastAssistantText,
          steps,
          stopReason: "max_steps" as const,
        };
      });

      return loop.pipe(
        // v4 folds v3's `timeoutTo` into `timeoutOrElse`: there is no
        // `onSuccess` leg any more (the success value passes through
        // untouched), only the fallback effect for the timeout.
        Effect.timeoutOrElse({
          duration: Duration.millis(timeoutMs),
          orElse: (): Effect.Effect<AgentResult> =>
            Effect.succeed({
              answer:
                lastAssistantText ||
                "The agent ran out of time before producing a final answer.",
              steps,
              stopReason: "timeout" as const,
            }),
        }),
        Effect.catch((cause) =>
          Effect.fail(
            new AgentError({
              message: cause.message ?? "Agent loop failed",
              cause,
            }),
          ),
        ),
        Effect.withSpan("Agent.run", {
          attributes: {
            goal: opts.goal,
            tools: opts.tools.map((t) => t.name).join(","),
          },
        }),
      );
    };

    const description =
      "Autonomous tool-using agent. Given a goal and a set of tools it runs a " +
      "bounded model↔tool loop (LLM picks tools, we execute them, feed results " +
      "back) until it produces a final answer. Skills drive it via " +
      "`ctx.agent.run`.";

    return { run, description };
  });

export class Agent extends Context.Service<
  Agent,
  Effect.Success<typeof makeAgent>
>()("Agent") {
  static readonly Default = Layer.effect(Agent)(makeAgent).pipe(Layer.provide(LanguageModel.Default));
}