import { Effect, Schema } from "effect";
import type { AgentTool } from "../core/agent.tool";
import { AgentToolError } from "../runtime/runtime.errors";
import type { Threads, ThreadView } from "./threads.service";

/**
 * The main thread's tools for handing work off. They are the only way a
 * thread starts or is re-used from the conversation; a thread never gets
 * them itself (depth 1, v1).
 */

/** What the main thread is told about how to use them. */
export const THREADS_PROMPT = `
  Some requests need many steps: research across several sources, going
  through many files or notes, comparing options, anything that would take
  more than a few tool calls. Don't do those inline: hand them to a thread,
  then reply in one short sentence that you're on it.

  Every thread has a name, written #name, and keeps its whole conversation,
  even long after it ended. Before you spawn one, call list_threads (with a
  few words of the task as query). If a thread's description fits the task,
  re-use it with send_to_thread, whatever its state: it builds on what it
  already did. Pass a new description when the task widens what the thread
  is about. Spawn a new thread only for a new topic, with a short specific
  name (lowercase words and dashes, like trip-plan) and a one-line
  description of what it is about.

  A thread has your skills and the tools your plugins share (named
  plugin__tool), unless you pick a few with \`tools\`. It cannot see this
  conversation: put everything it needs in the goal, context or message.
  When the request names a machine, a pane, a file, a time or a person, pass
  those facts in \`context\`, word for word. When it finishes, its result
  comes back to you as a system message: then tell the user what matters in
  it. Refer to threads as #name in your replies.
`;

/** Most threads list_threads returns. */
const LIST_LIMIT = 50;

const toolError = (tool: string) => (err: { message: string }) =>
  new AgentToolError({ tool, message: err.message, cause: err });

const summary = (t: ThreadView) => ({
  name: t.name,
  threadId: t.id,
  title: t.title,
  description: t.description,
  state: t.state,
  steps: t.steps,
  ...(t.run > 0 ? { run: t.run } : {}),
  ...(t.queued.length > 0 ? { queuedMessages: t.queued.length } : {}),
  ...(t.lastProgress ? { lastProgress: t.lastProgress } : {}),
});

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/**
 * Threads newest activity first; with a query, only those matching one of
 * its words (in name, description or title), the most words matched first.
 */
export const listThreads = (
  all: ReadonlyArray<ThreadView>,
  query?: string,
  limit = LIST_LIMIT,
): ThreadView[] => {
  const wanted = words(query ?? "");
  const byActivity = [...all].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  if (wanted.length === 0) return byActivity.slice(0, limit);
  return byActivity
    .map((t) => {
      const hay = words(`${t.name} ${t.description} ${t.title}`);
      const score = wanted.filter((w) => hay.some((h) => h.startsWith(w))).length;
      return { t, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.t);
};

export interface ThreadToolsOptions {
  /** The chat message this main-thread turn answers, for hand-offs. */
  readonly messageId?: string;
}

export const makeThreadTools = (
  threads: typeof Threads.Service,
  opts: ThreadToolsOptions = {},
): AgentTool[] => {
  /** A thread by `name` or `threadId`, or the tool's error. */
  const find = (tool: string, ref: { name?: string; threadId?: string }) => {
    const view = ref.threadId
      ? threads.get(ref.threadId)
      : ref.name
        ? threads.byName(ref.name)
        : null;
    if (view) return Effect.succeed(view);
    const which = ref.threadId ?? (ref.name ? `#${ref.name.replace(/^#/, "")}` : "");
    return Effect.fail(
      new AgentToolError({
        tool,
        message: which
          ? `No thread ${which}. Call list_threads to see them.`
          : "Give a thread's name or threadId.",
      }),
    );
  };

  const spawn: AgentTool<{
    name: string;
    description: string;
    title: string;
    goal: string;
    context?: string;
    tools?: ReadonlyArray<string>;
    model?: "default" | "fast" | "smart";
  }> = {
    name: "spawn_thread",
    description:
      "Hand a long or many-step task on a NEW topic to a background thread " +
      "and return at once (check list_threads first: re-use a fitting " +
      "thread with send_to_thread). `name`: short and specific, lowercase " +
      "words and dashes (`trip-plan`), unique. `description`: one line on " +
      "what the thread is about, for choosing it again later. The thread " +
      "runs its own agent loop and cannot see this conversation, so `goal` " +
      "must stand on its own; pass the facts it needs in `context`. `tools` " +
      "picks a subset of your tools " +
      `(${threads.toolNames.join(", ") || "none"}); default all of them. ` +
      "`model`: `fast` for simple legwork, `smart` for hard reasoning, " +
      "`default` otherwise.",
    parameters: Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      title: Schema.String,
      goal: Schema.String,
      context: Schema.optional(Schema.String),
      tools: Schema.optional(Schema.Array(Schema.String)),
      model: Schema.optional(Schema.Literals(["default", "fast", "smart"])),
    }),
    execute: (args) =>
      threads.spawn(args).pipe(
        Effect.map(({ threadId }) => ({
          name: threads.get(threadId)?.name ?? args.name,
          threadId,
          status: "started",
          note: "Reply briefly that you're on it (call it #name); the result comes back to you when the thread ends.",
        })),
        Effect.mapError((err) =>
          err.code === "name_taken"
            ? new AgentToolError({
                tool: "spawn_thread",
                message:
                  `${err.message} Hand it this task with send_to_thread, or ` +
                  "spawn with another name.",
                cause: err,
              })
            : toolError("spawn_thread")(err),
        ),
      ),
  };

  const list: AgentTool<{ query?: string }> = {
    name: "list_threads",
    description:
      "Your threads, ended ones too (each keeps its whole conversation): " +
      "name, description, title, state, steps and when it was last active, " +
      `newest first, at most ${LIST_LIMIT}. \`query\`: a few words of the ` +
      "task, to find threads about it. Call this before spawn_thread.",
    parameters: Schema.Struct({ query: Schema.optional(Schema.String) }),
    execute: ({ query }) => {
      const all = threads.list();
      const found = listThreads(all, query);
      return Effect.succeed({
        threads: found.map((t) => ({
          name: t.name,
          description: t.description,
          title: t.title,
          state: t.state,
          steps: t.steps,
          lastActivity: new Date(t.lastActivityAt).toISOString(),
        })),
        ...(found.length < all.length ? { totalThreads: all.length } : {}),
      });
    },
  };

  const send: AgentTool<{ name: string; message: string; description?: string }> = {
    name: "send_to_thread",
    description:
      "Hand a task to an existing thread by its `name`, in any state: an " +
      "ended thread runs again on its whole conversation plus `message`; a " +
      "running one takes it when its current run ends. Like a spawn, its " +
      "answer comes back to you. `message` must stand on its own as the " +
      "thread's next instruction. `description`: a new one line for the " +
      "thread, when this task widens what it is about.",
    parameters: Schema.Struct({
      name: Schema.String,
      message: Schema.String,
      description: Schema.optional(Schema.String),
    }),
    execute: ({ name, message, description }) =>
      find("send_to_thread", { name }).pipe(
        Effect.flatMap((view) =>
          Effect.gen(function* () {
            if (description?.trim()) yield* threads.describe(view.id, description);
            yield* threads.send(view.id, message, {
              from: "main",
              ...(opts.messageId ? { messageId: opts.messageId } : {}),
            });
            return {
              name: view.name,
              status: view.state === "running" ? "queued" : "sent",
              note:
                view.state === "running"
                  ? "The thread is busy; it takes this when its current run ends. Reply briefly."
                  : "Reply briefly that #name is on it; its answer comes back to you.",
            };
          }).pipe(Effect.mapError(toolError("send_to_thread"))),
        ),
      ),
  };

  const status: AgentTool<{ name?: string; threadId?: string }> = {
    name: "thread_status",
    description:
      "How your threads are doing: one by `name` (or `threadId`), or every " +
      "thread still running when both are omitted.",
    parameters: Schema.Struct({
      name: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
    }),
    execute: (ref) => {
      if (!ref.threadId && !ref.name) {
        return Effect.succeed(
          threads
            .list()
            .filter((t) => t.state === "running")
            .map(summary),
        );
      }
      return find("thread_status", ref).pipe(Effect.map(summary));
    },
  };

  const cancel: AgentTool<{ name?: string; threadId?: string }> = {
    name: "cancel_thread",
    description:
      "Stop a running thread, by `name` (or `threadId`), e.g. when the user " +
      "changed their mind.",
    parameters: Schema.Struct({
      name: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
    }),
    execute: (ref) =>
      find("cancel_thread", ref).pipe(
        Effect.flatMap((view) =>
          threads.cancel(view.id).pipe(
            Effect.map((stopped) => ({ name: view.name, threadId: view.id, stopped })),
            Effect.mapError(toolError("cancel_thread")),
          ),
        ),
      ),
  };

  return [list, spawn, send, status, cancel] as AgentTool[];
};
