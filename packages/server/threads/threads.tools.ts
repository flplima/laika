import { Effect, Schema } from "effect";
import { MAX_THREAD_QUESTION_TIMEOUT_MS } from "@laika/shared/message.prompt";
import type { AgentTool } from "../core/agent.tool";
import { AgentToolError } from "../runtime/runtime.errors";
import type { ThreadError } from "../runtime/runtime.errors";
import {
  formatDuration,
  formatLocal,
  MAX_THREAD_FOLLOWUPS,
  parseDuration,
  parseFollowupTimes,
  type FollowupTimeInput,
  type FollowupView,
} from "./threads.followups";
import type { ThreadsApi } from "./threads.handle";
import { tokensUsed } from "./threads.fold";
import type { StartJobInput } from "./threads.jobs";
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

  To check on something later ("check X at 23:20", "every 5 min, tell me if
  it's stuck"): spawn or re-use the thread for it, with the facts it needs in
  its goal or message, then schedule_followup on it (at a time, in a while,
  or every few minutes, until a time or for a number of runs). A job that is
  only for later ("at 23:20", "in an hour", "every 5 min") is spawned with
  run: "later": the thread waits and does nothing until its follow-up fires.
  A job for now and also later is spawned with run: "now" (the default),
  then scheduled. A repeating follow-up is quiet by default: the thread tells
  the user only when something needs them. Confirm in one line, with the
  time(s), like "OK, #build-watch checks every 5 min until 23:00".
  list_followups and cancel_followup see and stop them; cancelling a running
  thread does not cancel its follow-ups, cancelling a waiting one does.
`;

/** Most threads list_threads returns. */
const LIST_LIMIT = 50;

const toolError = (tool: string) => (err: { message: string }) =>
  new AgentToolError({ tool, message: err.message, cause: err });

/** When the thread's soonest active follow-up fires, in the user's time zone. */
const nextFollowupOf = (
  t: ThreadView,
  threads: Pick<ThreadsApi, "followups" | "nextFollowupFire" | "timeZone">,
): string | undefined => {
  let soonest = Infinity;
  for (const f of threads.followups(t.id)) {
    if (f.state !== "active") continue;
    const at = threads.nextFollowupFire(f.id);
    if (at !== null) soonest = Math.min(soonest, at);
  }
  return soonest === Infinity ? undefined : formatLocal(soonest, threads.timeZone);
};

const summary = (t: ThreadView, threads: typeof Threads.Service) => {
  const next = nextFollowupOf(t, threads);
  const jobs = threads
    .jobs(t.id)
    .filter((j) => j.state === "running")
    .map((j) => ({ jobId: j.id, title: j.title, ...(j.lastLine ? { lastLine: j.lastLine } : {}) }));
  return {
    name: t.name,
    threadId: t.id,
    title: t.title,
    description: t.description,
    state: t.state,
    steps: t.steps,
    ...(t.run > 0 ? { run: t.run } : {}),
    ...(t.queued.length > 0 ? { queuedMessages: t.queued.length } : {}),
    ...(t.lastProgress ? { lastProgress: t.lastProgress } : {}),
    ...(next ? { nextFollowup: next } : {}),
    ...(jobs.length > 0 ? { runningJobs: jobs } : {}),
    ...(tokensUsed(t) > 0 ? { tokensUsed: tokensUsed(t) } : {}),
  };
};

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

/** What {@link followupSummary} reads of the Threads service. */
export type FollowupSummarySource = Pick<
  ThreadsApi,
  "timeZone" | "get" | "nextFollowupFire"
>;

/** A follow-up as the tools show it, times in the user's time zone. */
export const followupSummary = (
  f: FollowupView,
  threads: FollowupSummarySource,
) => {
  const tz = threads.timeZone;
  const next = threads.nextFollowupFire(f.id);
  return {
    id: f.id,
    thread: `#${threads.get(f.threadId)?.name ?? f.threadId}`,
    message: f.message,
    state: f.state,
    ...(f.cancelledBy ? { endedBy: f.cancelledBy } : {}),
    ...(f.state === "active" && next !== null ? { next: formatLocal(next, tz) } : {}),
    first: formatLocal(f.at, tz),
    ...(f.everyMs !== undefined ? { every: formatDuration(f.everyMs) } : {}),
    ...(f.until !== undefined ? { until: formatLocal(f.until, tz) } : {}),
    ...(f.maxRuns !== undefined ? { maxRuns: f.maxRuns } : {}),
    fired: f.fired,
    quiet: f.quiet,
    timeZone: tz,
  };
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
    run?: "now" | "later";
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
      "`default` otherwise. `run`: `now` (default) starts it at once; " +
      "`later` creates it waiting, for a job at a later time: it does " +
      "nothing until a follow-up fires (schedule_followup right after) or " +
      "a message comes.",
    parameters: Schema.Struct({
      name: Schema.String,
      description: Schema.String,
      title: Schema.String,
      goal: Schema.String,
      context: Schema.optional(Schema.String),
      tools: Schema.optional(Schema.Array(Schema.String)),
      model: Schema.optional(Schema.Literals(["default", "fast", "smart"])),
      run: Schema.optional(Schema.Literals(["now", "later"])),
    }),
    execute: (args) =>
      threads.spawn(args).pipe(
        Effect.map(({ threadId }) =>
          args.run === "later"
            ? {
                name: threads.get(threadId)?.name ?? args.name,
                threadId,
                status: "waiting",
                note:
                  "The thread waits and does nothing yet. Now schedule_followup on it " +
                  "for when the job is due, then confirm to the user in one line, with the time.",
              }
            : {
                name: threads.get(threadId)?.name ?? args.name,
                threadId,
                status: "started",
                note: "Reply briefly that you're on it (call it #name); the result comes back to you when the thread ends.",
              },
        ),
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
      "name, description, title, state (`waiting`: started for later, not " +
      "run yet), steps, when it was last active and its next follow-up, " +
      `newest first, at most ${LIST_LIMIT}. \`query\`: a few words of the ` +
      "task, to find threads about it. Call this before spawn_thread.",
    parameters: Schema.Struct({ query: Schema.optional(Schema.String) }),
    execute: ({ query }) => {
      const all = threads.list();
      const found = listThreads(all, query);
      return Effect.succeed({
        threads: found.map((t) => {
          const next = nextFollowupOf(t, threads);
          return {
            name: t.name,
            description: t.description,
            title: t.title,
            state: t.state,
            steps: t.steps,
            lastActivity: new Date(t.lastActivityAt).toISOString(),
            ...(next ? { nextFollowup: next } : {}),
          };
        }),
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
      "thread running or waiting (started for later) when both are omitted. " +
      "Shows the next follow-up's time.",
    parameters: Schema.Struct({
      name: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
    }),
    execute: (ref) => {
      if (!ref.threadId && !ref.name) {
        return Effect.succeed(
          threads
            .list()
            .filter((t) => t.state === "running" || t.state === "waiting")
            .map((t) => summary(t, threads)),
        );
      }
      return find("thread_status", ref).pipe(Effect.map((t) => summary(t, threads)));
    },
  };

  const cancel: AgentTool<{ name?: string; threadId?: string }> = {
    name: "cancel_thread",
    description:
      "Stop a thread, by `name` (or `threadId`), e.g. when the user changed " +
      "their mind. A running thread stops its current run and keeps its " +
      "follow-ups; a waiting one (started for later) ends, and its " +
      "follow-ups are cancelled with it.",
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

  const scheduleFollowup: AgentTool<{
    thread: string;
    message: string;
    at?: string;
    in?: string;
    every?: string;
    until?: string;
    max_runs?: number;
    quiet?: boolean;
  }> = {
    name: "schedule_followup",
    description:
      "Wake a thread later by sending it `message`: once (`at` \"23:20\" or " +
      "an ISO date-time, in the user's time zone, or `in` \"10m\"), or " +
      "repeatedly (`every` \"5m\", at least 1 min; first fire `at`/`in`, " +
      "else one interval from now). `until` (a time, or a duration like " +
      "\"2h\") and `max_runs` end a repeating one; without either it stops " +
      "after 6 h. `quiet` (default true when `every` is set, false for a " +
      "one-off): the thread speaks to the user only through notify_user; " +
      "otherwise its answer comes back to you. `thread`: its #name. " +
      "`message` must stand on its own: what to check and when to speak up.",
    parameters: Schema.Struct({
      thread: Schema.String,
      message: Schema.String,
      at: Schema.optional(Schema.String),
      in: Schema.optional(Schema.String),
      every: Schema.optional(Schema.String),
      until: Schema.optional(Schema.String),
      max_runs: Schema.optional(Schema.Number),
      quiet: Schema.optional(Schema.Boolean),
    }),
    execute: (args) =>
      find("schedule_followup", { name: args.thread }).pipe(
        Effect.flatMap((view) => {
          const times = parseFollowupTimes(args, Date.now(), threads.timeZone);
          if (!times.ok) {
            return Effect.fail(
              new AgentToolError({ tool: "schedule_followup", message: times.reason }),
            );
          }
          return threads
            .scheduleFollowup({
              threadId: view.id,
              message: args.message,
              ...times.value,
              by: "main",
            })
            .pipe(
              Effect.map((f) => ({
                ...followupSummary(f, threads),
                note:
                  "Confirm to the user in one line, with the local time(s) above " +
                  "as they are, 24 h (\"checks again at 23:29\").",
              })),
              Effect.mapError(toolError("schedule_followup")),
            );
        }),
      ),
  };

  const listFollowups: AgentTool<{ thread?: string }> = {
    name: "list_followups",
    description:
      "The follow-ups still going (next fire, interval, end), of one thread " +
      "by `thread` #name or of all of them. Times in the user's time zone.",
    parameters: Schema.Struct({ thread: Schema.optional(Schema.String) }),
    execute: ({ thread }) =>
      (thread ? find("list_followups", { name: thread }) : Effect.succeed(null)).pipe(
        Effect.map((view) => ({
          followups: threads
            .followups(view?.id)
            .filter((f) => f.state === "active")
            .map((f) => followupSummary(f, threads)),
        })),
      ),
  };

  const cancelFollowup: AgentTool<{ id?: string; thread?: string }> = {
    name: "cancel_followup",
    description:
      "Stop a follow-up by its `id`, or every follow-up of a `thread` " +
      "(#name). The thread itself is not stopped.",
    parameters: Schema.Struct({
      id: Schema.optional(Schema.String),
      thread: Schema.optional(Schema.String),
    }),
    execute: ({ id, thread }) =>
      Effect.gen(function* () {
        if (id) {
          const stopped = yield* threads
            .cancelFollowup(id, "main")
            .pipe(Effect.mapError(toolError("cancel_followup")));
          return { cancelled: stopped ? [id] : [], ...(stopped ? {} : { note: "It had already ended." }) };
        }
        if (!thread) {
          return yield* Effect.fail(
            new AgentToolError({
              tool: "cancel_followup",
              message: "Give the follow-up's `id` or a `thread` #name.",
            }),
          );
        }
        const view = yield* find("cancel_followup", { name: thread });
        const cancelled: string[] = [];
        for (const f of threads.followups(view.id)) {
          if (f.state !== "active") continue;
          const stopped = yield* threads
            .cancelFollowup(f.id, "main")
            .pipe(Effect.mapError(toolError("cancel_followup")));
          if (stopped) cancelled.push(f.id);
        }
        return { thread: `#${view.name}`, cancelled };
      }),
  };

  return [
    list,
    spawn,
    send,
    status,
    cancel,
    scheduleFollowup,
    listFollowups,
    cancelFollowup,
  ] as AgentTool[];
};

/** What a thread run's `schedule_followup` takes: no `thread`, it is its own. */
export interface ThreadFollowupInput extends FollowupTimeInput {
  readonly message: string;
}

/** What `ask_user` takes, checked. */
export interface AskUserInput {
  readonly question: string;
  /** 2 to 4 short labels, or none. */
  readonly options: ReadonlyArray<string>;
  readonly assumption: string;
  readonly handoff: string;
  /** How long to wait, ms; absent = the default (12 h). */
  readonly waitMs?: number;
}

/** The longest option label `ask_user` takes. */
export const MAX_OPTION_CHARS = 40;
/** The shortest wait `ask_user` takes. */
const MIN_WAIT_MS = 60_000;

/** `ask_user`'s args, checked: the input, or why not. */
export const checkAskUser = (args: {
  question: string;
  options?: ReadonlyArray<string>;
  assumption: string;
  handoff: string;
  wait?: string;
}): { ok: true; value: AskUserInput } | { ok: false; reason: string } => {
  const question = args.question.trim();
  if (!question) return { ok: false, reason: "Give the question." };
  const options = (args.options ?? []).map((o) => o.trim()).filter(Boolean);
  if (options.length === 1 || options.length > 4) {
    return { ok: false, reason: "Give 2 to 4 options, or none for a typed answer." };
  }
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) {
    return { ok: false, reason: "The options must differ." };
  }
  const long = options.find((o) => o.length > MAX_OPTION_CHARS);
  if (long) {
    return { ok: false, reason: `Options are short labels (at most ${MAX_OPTION_CHARS} chars): "${long}".` };
  }
  const assumption = args.assumption.trim();
  if (!assumption) {
    return { ok: false, reason: "State your assumption: what you will do if no answer comes." };
  }
  let waitMs: number | undefined;
  if (args.wait?.trim()) {
    const ms = parseDuration(args.wait);
    if (ms === null) return { ok: false, reason: `"${args.wait}" is not a duration (like "2h" or "30m").` };
    if (ms < MIN_WAIT_MS) return { ok: false, reason: "Wait at least 1 minute." };
    waitMs = Math.min(ms, MAX_THREAD_QUESTION_TIMEOUT_MS);
  }
  return {
    ok: true,
    value: {
      question,
      options,
      assumption,
      handoff: args.handoff.trim(),
      ...(waitMs !== undefined ? { waitMs } : {}),
    },
  };
};

/** What a thread run's own tools do; the Threads service supplies them. */
export interface ThreadRunToolDeps {
  /**
   * Ask the user (`ask_user`): what the tool returns ends the run
   * (`endRun`); the runner posts the question when the run has ended.
   */
  readonly ask: (input: AskUserInput) => Effect.Effect<unknown, ThreadError>;
  /** Schedule a follow-up on this thread (`by: "thread"`). */
  readonly schedule: (input: ThreadFollowupInput) => Effect.Effect<unknown, ThreadError>;
  /** This thread's active follow-ups. */
  readonly list: () => Effect.Effect<unknown, ThreadError>;
  /** Cancel one of this thread's follow-ups, or (no id) all of them. */
  readonly cancel: (
    followupId: string | undefined,
  ) => Effect.Effect<{ cancelled: string[] }, ThreadError>;
  /** Post `text` in the main chat, headed by the thread's #name. */
  readonly notify: (text: string) => Effect.Effect<unknown, ThreadError>;
  /** End a follow-up of this thread; default the one that woke this run. */
  readonly stop: (
    followupId: string | undefined,
  ) => Effect.Effect<{ followupId: string; stopped: boolean }, ThreadError>;
  /** Start a skill script in the background (`start_job`). */
  readonly startJob: (input: StartJobInput) => Effect.Effect<unknown, ThreadError>;
  /**
   * Wait for a job (`wait_for_job`): what it returns ends the run (`endRun`)
   * unless the job has ended already.
   */
  readonly waitJob: (jobId: string, handoff: string) => Effect.Effect<unknown, ThreadError>;
  /** Record what the thread offers to do next, for its final report. */
  readonly offerNextSteps: (steps: ReadonlyArray<string>) => Effect.Effect<unknown, ThreadError>;
}

/** The background-job tools: only a run that has `run_script` gets them. */
export const JOB_TOOL_NAMES: ReadonlyArray<string> = ["start_job", "wait_for_job"];

/** Most next steps a thread may offer, and the longest label. */
export const MAX_NEXT_STEPS = 3;
export const MAX_NEXT_STEP_CHARS = 40;

/** `offer_next_steps`' labels, checked: the labels, or why not. */
export const checkNextSteps = (
  steps: ReadonlyArray<string>,
): { ok: true; value: string[] } | { ok: false; reason: string } => {
  const labels = steps.map((x) => x.trim()).filter(Boolean);
  if (labels.length === 0) return { ok: false, reason: "Give 1 to 3 short labels." };
  if (labels.length > MAX_NEXT_STEPS) {
    return { ok: false, reason: `At most ${MAX_NEXT_STEPS} next steps.` };
  }
  if (new Set(labels.map((l) => l.toLowerCase())).size !== labels.length) {
    return { ok: false, reason: "The next steps must differ." };
  }
  const long = labels.find((l) => l.length > MAX_NEXT_STEP_CHARS);
  if (long) {
    return {
      ok: false,
      reason: `Next steps are short labels (at most ${MAX_NEXT_STEP_CHARS} chars): "${long}".`,
    };
  }
  return { ok: true, value: labels };
};

/** The names of {@link makeThreadRunTools}' tools. */
export const THREAD_RUN_TOOL_NAMES: ReadonlyArray<string> = [
  "ask_user",
  "notify_user",
  "stop_followup",
  "schedule_followup",
  "list_followups",
  "cancel_followup",
  ...JOB_TOOL_NAMES,
  "offer_next_steps",
];

/**
 * Tools only a thread run gets (never the main agent): speaking to the user
 * (a quiet follow-up's only voice), ending its own follow-up, and
 * scheduling, listing and cancelling its own follow-ups. The last three
 * share the main agent's names but take no `thread`: they act on this
 * thread only.
 */
export const makeThreadRunTools = (deps: ThreadRunToolDeps): AgentTool[] => {
  const ask: AgentTool<{
    question: string;
    options?: ReadonlyArray<string>;
    assumption: string;
    handoff: string;
    wait?: string;
  }> = {
    name: "ask_user",
    description:
      "Ask the user one question, only when you are truly blocked: a " +
      "choice only they can make, or a fact your tools cannot find. It " +
      "ENDS this run: you run again with their answer, or with a note to go " +
      "on with your assumption if none comes in time (`wait`, a duration " +
      "like \"2h\"; default 12h, at most 24h). `options`: 2 to 4 short " +
      "labels when the choice is closed (they can always type instead); " +
      "omit for an open question. `assumption`: what you will do if no " +
      "answer comes. `handoff`: what you know so far and what you will do " +
      "with each answer; the next run reads it, since tool results are cut " +
      "short there. One question per call, one call per run.",
    parameters: Schema.Struct({
      question: Schema.String,
      options: Schema.optional(Schema.Array(Schema.String)),
      assumption: Schema.String,
      handoff: Schema.String,
      wait: Schema.optional(Schema.String),
    }),
    execute: (args) => {
      const checked = checkAskUser(args);
      if (!checked.ok) {
        return Effect.fail(new AgentToolError({ tool: "ask_user", message: checked.reason }));
      }
      return deps.ask(checked.value).pipe(Effect.mapError(toolError("ask_user")));
    },
  };
  const notify: AgentTool<{ text: string }> = {
    name: "notify_user",
    description:
      "Tell the user something now, in the main chat (it shows as coming " +
      "from this thread). For a quiet follow-up this is the only way the " +
      "user hears from you: use it only when something needs their " +
      "attention, in one or two plain sentences.",
    parameters: Schema.Struct({ text: Schema.String }),
    execute: ({ text }) =>
      deps.notify(text).pipe(
        Effect.as({ posted: true }),
        Effect.mapError(toolError("notify_user")),
      ),
  };
  const stop: AgentTool<{ id?: string }> = {
    name: "stop_followup",
    description:
      "End a follow-up of this thread when the job is done and there is " +
      "nothing left to watch. `id`: which one; default the follow-up that " +
      "woke this run.",
    parameters: Schema.Struct({ id: Schema.optional(Schema.String) }),
    execute: ({ id }) => deps.stop(id).pipe(Effect.mapError(toolError("stop_followup"))),
  };
  const schedule: AgentTool<ThreadFollowupInput> = {
    name: "schedule_followup",
    description:
      "Wake THIS thread later by sending it `message` (what to do then; " +
      "it must stand on its own). Once: `at` \"23:20\" or an ISO " +
      "date-time, in the user's time zone, or `in` \"5m\". Repeating: " +
      "`every` \"5m\" (at least 1 min), ended by `until` (a time or a " +
      "duration) or `max_runs`, else after 6 h. `quiet` (default true when " +
      "`every` is set): the run speaks only through notify_user; otherwise " +
      "its answer goes to the main conversation. At most " +
      `${MAX_THREAD_FOLLOWUPS} active at once. Use it when asked ` +
      "(\"check again in 5 min\"), then say the time in your answer.",
    parameters: Schema.Struct({
      message: Schema.String,
      at: Schema.optional(Schema.String),
      in: Schema.optional(Schema.String),
      every: Schema.optional(Schema.String),
      until: Schema.optional(Schema.String),
      max_runs: Schema.optional(Schema.Number),
      quiet: Schema.optional(Schema.Boolean),
    }),
    execute: (input) =>
      deps.schedule(input).pipe(
        Effect.map((summary) => ({
          ...(summary as object),
          note:
            "These times are the user's local time, 24 h. Say them as they are " +
            "in your answer (\"I'll check again at 23:29\").",
        })),
        Effect.mapError(toolError("schedule_followup")),
      ),
  };
  const list: AgentTool<Record<string, never>> = {
    name: "list_followups",
    description:
      "This thread's follow-ups still going: id, message, next fire, " +
      "interval, end. Times in the user's time zone.",
    parameters: Schema.Struct({}),
    execute: () => deps.list().pipe(Effect.mapError(toolError("list_followups"))),
  };
  const cancel: AgentTool<{ id?: string }> = {
    name: "cancel_followup",
    description:
      "Cancel one of this thread's follow-ups by `id` (list_followups has " +
      "them), or every one of them when `id` is omitted.",
    parameters: Schema.Struct({ id: Schema.optional(Schema.String) }),
    execute: ({ id }) => deps.cancel(id).pipe(Effect.mapError(toolError("cancel_followup"))),
  };
  const startJob: AgentTool<{
    kind: "script";
    skill: string;
    script: string;
    args?: ReadonlyArray<string>;
    title: string;
  }> = {
    name: "start_job",
    description:
      "Start a loaded skill's script in the BACKGROUND, for one that may run " +
      "long (minutes to hours): it returns a job id at once. run_script is " +
      "for short scripts (it stops them at 60 s and cuts their output). " +
      "`kind`: \"script\". `skill`, `script`: as for run_script (load the " +
      "skill first). `args`: the argument list, one string per argument; " +
      "there is no shell. `title`: a few words on what it does. Its output " +
      "goes to a file, and the script may write files to $JOB_OUTPUT_DIR. " +
      "Then call wait_for_job to stop until it ends, or keep working: its " +
      "result (exit code, the end of its output, the files it wrote) comes " +
      "to you as a message either way.",
    parameters: Schema.Struct({
      kind: Schema.Literal("script"),
      skill: Schema.String,
      script: Schema.String,
      args: Schema.optional(Schema.Array(Schema.String)),
      title: Schema.String,
    }),
    execute: (args) =>
      deps
        .startJob({
          skill: args.skill,
          script: args.script,
          args: args.args ?? [],
          title: args.title.trim() || args.script,
        })
        .pipe(Effect.mapError(toolError("start_job"))),
  };
  const waitJob: AgentTool<{ jobId: string; handoff: string }> = {
    name: "wait_for_job",
    description:
      "Wait for a background job (start_job) to end. It ENDS this run, and " +
      "the wait costs nothing: you run again with the job's result, or " +
      "with how it failed or timed out. `handoff`: what you know so far and " +
      "what you will do with the result; the next run reads it, since tool " +
      "results are cut short there. If the job has ended already, you get " +
      "its result now and go on.",
    parameters: Schema.Struct({ jobId: Schema.String, handoff: Schema.String }),
    execute: ({ jobId, handoff }) =>
      deps.waitJob(jobId.trim(), handoff).pipe(Effect.mapError(toolError("wait_for_job"))),
  };
  const offerNextSteps: AgentTool<{ steps: ReadonlyArray<string> }> = {
    name: "offer_next_steps",
    description:
      "Offer the user up to 3 things you could do next, as short labels " +
      `(at most ${MAX_NEXT_STEP_CHARS} chars, like "Compare prices" or ` +
      "\"Draft the email\"). Call it once, right before your final answer, " +
      "only when a follow-up is likely useful. They show as buttons under " +
      "your report; a tap sends you that label as your next task.",
    parameters: Schema.Struct({ steps: Schema.Array(Schema.String) }),
    execute: ({ steps }) => {
      const checked = checkNextSteps(steps);
      if (!checked.ok) {
        return Effect.fail(new AgentToolError({ tool: "offer_next_steps", message: checked.reason }));
      }
      return deps.offerNextSteps(checked.value).pipe(Effect.mapError(toolError("offer_next_steps")));
    },
  };
  return [ask, notify, stop, schedule, list, cancel, startJob, waitJob, offerNextSteps] as AgentTool[];
};
