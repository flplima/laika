import { Effect, Schema } from "effect";
import type { AgentTool } from "../core/agent.tool";
import { AgentToolError } from "../runtime/runtime.errors";
import type { Threads, ThreadView } from "./threads.service";

/**
 * The main thread's tools for handing work off. They are the only way a
 * thread starts from the conversation; a thread never gets them itself
 * (depth 1, v1).
 */

/** What the main thread is told about how to use them. */
export const THREADS_PROMPT = `
  Some requests need many steps: research across several sources, going
  through many files or notes, comparing options, anything that would take
  more than a few tool calls. Don't do those inline. Call spawn_thread with a
  self-contained goal, then reply in one short sentence that you're on it.
  The thread cannot see this conversation: put everything it needs in goal
  and context. When it finishes, its result comes back to you as a system
  message: then tell the user what matters in it.
`;

const toolError = (tool: string) => (err: { message: string }) =>
  new AgentToolError({ tool, message: err.message, cause: err });

const summary = (t: ThreadView) => ({
  threadId: t.id,
  title: t.title,
  state: t.state,
  steps: t.steps,
  ...(t.run > 0 ? { run: t.run } : {}),
  ...(t.queued.length > 0 ? { queuedMessages: t.queued.length } : {}),
  ...(t.lastProgress ? { lastProgress: t.lastProgress } : {}),
});

export const makeThreadTools = (
  threads: typeof Threads.Service,
): AgentTool[] => {
  const spawn: AgentTool<{
    title: string;
    goal: string;
    context?: string;
    tools?: ReadonlyArray<string>;
    model?: "default" | "fast" | "smart";
  }> = {
    name: "spawn_thread",
    description:
      "Hand a long or many-step task to a background thread and return at " +
      "once. The thread runs its own agent loop and cannot see this " +
      "conversation, so `goal` must stand on its own; pass the facts it needs " +
      "in `context`. `tools` picks a subset of your tools " +
      `(${threads.toolNames.join(", ") || "none"}); default all of them. ` +
      "`model`: `fast` for simple legwork, `smart` for hard reasoning, " +
      "`default` otherwise.",
    parameters: Schema.Struct({
      title: Schema.String,
      goal: Schema.String,
      context: Schema.optional(Schema.String),
      tools: Schema.optional(Schema.Array(Schema.String)),
      model: Schema.optional(Schema.Literals(["default", "fast", "smart"])),
    }),
    execute: (args) =>
      threads.spawn(args).pipe(
        Effect.map(({ threadId }) => ({
          threadId,
          status: "started",
          note: "Reply briefly that you're on it; the result comes back to you when the thread ends.",
        })),
        Effect.mapError(toolError("spawn_thread")),
      ),
  };

  const status: AgentTool<{ threadId?: string }> = {
    name: "thread_status",
    description:
      "How your threads are doing: one by `threadId`, or every thread still " +
      "running when it is omitted.",
    parameters: Schema.Struct({ threadId: Schema.optional(Schema.String) }),
    execute: ({ threadId }) => {
      if (!threadId) {
        return Effect.succeed(
          threads
            .list()
            .filter((t) => t.state === "running")
            .map(summary),
        );
      }
      const view = threads.get(threadId);
      return view
        ? Effect.succeed(summary(view))
        : Effect.fail(
            new AgentToolError({
              tool: "thread_status",
              message: `No thread ${threadId}`,
            }),
          );
    },
  };

  const cancel: AgentTool<{ threadId: string }> = {
    name: "cancel_thread",
    description: "Stop a running thread, e.g. when the user changed their mind.",
    parameters: Schema.Struct({ threadId: Schema.String }),
    execute: ({ threadId }) =>
      threads.cancel(threadId).pipe(
        Effect.map((stopped) => ({ threadId, stopped })),
        Effect.mapError(toolError("cancel_thread")),
      ),
  };

  return [spawn, status, cancel] as AgentTool[];
};
