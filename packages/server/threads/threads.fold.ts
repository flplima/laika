import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadDescribedEvent,
  ThreadFailedEvent,
  ThreadInputRequestedEvent,
  ThreadInterruptedEvent,
  ThreadJobAwaitedEvent,
  ThreadJobProgressEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  THREAD_EVENT_TYPES,
  THREAD_JOB_EVENT_TYPES,
  type ThreadDescribedData,
  type ThreadJobAwaitedData,
  type ThreadJobProgressData,
  type ThreadInputKind,
  type ThreadInputRequestedData,
  type ThreadLimit,
  type ThreadRunTokens,
  type ThreadMessageSentData,
  type ThreadModel,
  type ThreadResumedData,
  type ThreadStartedData,
  type ThreadStepData,
  type ThreadStopReason,
} from "@laika/shared/events";
import {
  assignThreadNames,
  isThreadName,
  slugifyThreadName,
  uniqueThreadName,
} from "@laika/shared/thread-names";
import type { ServerEvent } from "../events/events.service";

/**
 * The fold of the event log into thread state. Pure: no Effect services, no
 * I/O. The boot fold and the live stream share {@link applyThreadEvent}, so a
 * thread looks the same whether it was seen live or replayed.
 */

/** Every state a thread can be in. */
export const THREAD_STATES = [
  "waiting",
  "running",
  "needs_input",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type ThreadState = (typeof THREAD_STATES)[number];

/**
 * The states a thread's run ends in. `needs_input` is not one: its run
 * ended, but the thread waits for the user and goes on when they answer.
 */
export const TERMINAL_STATES: ReadonlyArray<ThreadState> = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];
export interface ThreadView {
  readonly id: string;
  readonly parentId: string;
  /**
   * `"call"`: the thread is a voice call (`callId`) while it lasts, then a
   * text thread a message can run. Absent = an agent thread.
   */
  readonly kind?: "call";
  readonly callId?: string;
  /** `#name`, unique over every thread (`@laika/shared/thread-names`). */
  readonly name: string;
  /** One line on what it is about; the title in older logs. */
  readonly description: string;
  readonly title: string;
  readonly goal: string;
  readonly tools: ReadonlyArray<string>;
  readonly model: ThreadModel;
  readonly state: ThreadState;
  /**
   * The current (or last) run: 0 = the first, N = after the N-th resume. A
   * `waiting` thread (spawned for later) has not run yet: its first run is
   * run 0 too, started by a resume.
   */
  readonly run: number;
  /** Steps over every run. */
  readonly steps: number;
  /** User messages no run has taken yet, oldest first. */
  readonly queued: ReadonlyArray<QueuedMessage>;
  /** The runs whose end goes back to the main conversation as a turn. */
  readonly mainRuns: ReadonlyArray<number>;
  /** The last thing the thread said or did, for a status line. */
  readonly lastProgress?: string;
  readonly answer?: string;
  readonly stopReason?: ThreadStopReason;
  readonly error?: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  /** When the thread last did or got anything: its newest event. */
  readonly lastActivityAt: number;
  /** While `needs_input`: what it waits for. */
  readonly input?: PendingInput;
  /**
   * Work time over every ended run, ms: from a run's start (the thread's
   * start, or a resume that is not `continued`) to its end (a terminal
   * event, or the run stopping to wait). Waiting is not work. A run cut off
   * by a restart counts up to its last event.
   */
  readonly workMs: number;
  /** While a run goes: when it started. */
  readonly runStartedAt?: number;
  /** How often the user said Continue at the work limit. */
  readonly workGrants: number;
  /**
   * Tokens over every ended run: the sum of the `tokens` on the events that
   * end runs (ThreadRunTokens). Older events carry none and count as zero.
   */
  readonly tokens: ThreadRunTokens;
  /** How often the user said Continue at the token limit. */
  readonly tokenGrants: number;
  /**
   * The run answering a limit question, and how the user answered:
   * `continue` (a grant) or `stop` (a last answer, no tools).
   */
  readonly limitAnswer?: "continue" | "stop";
  /** With `limitAnswer`: which budget the question was about. */
  readonly limitHit?: ThreadLimit;
}

/** What a `needs_input` thread waits for: the wire's kinds, or its own job. */
export type PendingInputKind = ThreadInputKind | "job";

/** A `needs_input` thread's question (its ThreadInputRequestedEvent). */
export interface PendingInput {
  /** The ThreadInputRequestedEvent's id. */
  readonly id: string;
  readonly run: number;
  readonly kind: PendingInputKind;
  readonly question: string;
  readonly options: ReadonlyArray<string>;
  readonly assumption: string;
  readonly handoff: string;
  readonly expiresAt: number;
  /** The card the user answers. */
  readonly messageId: string;
  readonly actionId?: string;
  /** For `kind: "job"`: the job it waits on. */
  readonly jobId?: string;
  /** It asks whether to go on past a limit (ThreadInputRequestedData.limit). */
  readonly limit?: ThreadLimit;
  /**
   * The ThreadMessageSentEvent that answered it (a button, text, a sheet
   * message, the expiry, the parked call's end). Once set, a second answer
   * is ignored, and the thread runs as soon as a slot is free.
   */
  readonly answeredBy?: string;
}

export interface QueuedMessage {
  /** The ThreadMessageSentEvent's id. */
  readonly id: string;
  readonly content: string;
  /**
   * `main`: the main conversation handed it over; its run reports back.
   * `schedule`: a follow-up fired (`followupId`).
   */
  readonly from: MessageFrom;
  readonly followupId?: string;
  /** It answers the thread's question (ThreadInputRequestedEvent id). */
  readonly answers?: string;
  /** It carries how one of the thread's jobs ended (server-only). */
  readonly jobId?: string;
}

export type MessageFrom = "user" | "main" | "schedule";

/** Ended: completed, failed, cancelled or interrupted. */
export const isTerminal = (state: ThreadState): boolean => TERMINAL_STATES.includes(state);

/**
 * Can a run start on it: ended, `waiting` (spawned for later, never ran) or
 * `needs_input`. A queued message or a follow-up's fire starts one; a
 * `needs_input` thread only an answer ({@link canRun}).
 */
export const isIdle = (state: ThreadState): boolean => state !== "running";

/**
 * Can the drain start a run on it now: idle with messages queued, and, while
 * it waits for the user, one of them answers it. A follow-up's fire does not
 * wake a thread that waits for an answer.
 */
export const canRun = (view: ThreadView): boolean =>
  isIdle(view.state) &&
  view.queued.length > 0 &&
  (view.state !== "needs_input" || view.input?.answeredBy !== undefined);

/**
 * The ThreadMessageSentEvent's answer to a thread's question, as the server
 * said it (a client can't claim to be one).
 */
const answerOf = (event: ServerEvent): ThreadMessageSentData["answer"] | undefined =>
  event.source === "client"
    ? undefined
    : (event.data as Partial<ThreadMessageSentData> | null)?.answer;

/** The job whose end this ThreadMessageSentEvent carries (server-only). */
const jobOf = (event: ServerEvent): string | undefined => {
  if (event.source === "client") return undefined;
  const jobId = (event.data as Partial<ThreadMessageSentData> | null)?.jobId;
  return typeof jobId === "string" && jobId ? jobId : undefined;
};

/** Is this answer to a limit question a "go on"? The Continue button, or the word. */
export const isContinue = (content: string): boolean =>
  /^(continue|go on|yes|keep going)\b/i.test(content.trim());

/** A thread's total tokens, in and out. */
export const tokensUsed = (view: Pick<ThreadView, "tokens">): number =>
  view.tokens.input + view.tokens.output;

/** `tokens` from an event's data: counts ≥ 0, anything else zero. */
const tokensOf = (data: unknown): ThreadRunTokens => {
  const t = (data as { tokens?: Partial<ThreadRunTokens> } | null)?.tokens;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return { input: n(t?.input), output: n(t?.output) };
};

/** A ThreadMessageSentEvent's content, trimmed; "" when blank or not text. */
export const messageContent = (data: unknown): string => {
  const content = (data as Partial<ThreadMessageSentData> | null)?.content;
  return typeof content === "string" ? content.trim() : "";
};

/**
 * Did the main conversation send this ThreadMessageSentEvent? Only the
 * server can say so: a client posting `from: "main"` is the user.
 */
export const isFromMain = (event: ServerEvent): boolean =>
  (event.data as Partial<ThreadMessageSentData> | null)?.from === "main" &&
  event.source !== "client";

/**
 * Who sent this ThreadMessageSentEvent. `main` and `schedule` only the
 * server can say: a client posting either is the user.
 */
export const messageFrom = (event: ServerEvent): MessageFrom => {
  if (event.source === "client") return "user";
  const from = (event.data as Partial<ThreadMessageSentData> | null)?.from;
  return from === "main" || from === "schedule" ? from : "user";
};



/** Cut `text` to `max` chars, saying how much more there was. */
export const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}… (${text.length - max} more)` : text;

const progressOf = (data: ThreadStepData): string | undefined => {
  const calls = data.toolCalls.map((c) => (c.error ? `${c.name}!` : c.name));
  if (calls.length > 0) return calls.join(", ");
  return data.assistantText ? truncate(data.assistantText, 120) : undefined;
};

/**
 * Apply one event to the thread table. Pure: the boot fold and the live
 * stream share it, so a thread looks the same whether it was seen live or
 * replayed. Unknown thread ids are ignored (a step for a thread whose start
 * was never logged has nothing to attach to).
 */
export const applyThreadEvent = (
  threads: Map<string, ThreadView>,
  event: ServerEvent,
  names?: ReadonlyMap<string, string>,
): void => {
  if (!THREAD_EVENT_TYPES.has(event.type) && !THREAD_JOB_EVENT_TYPES.has(event.type)) return;
  if (event.type === ThreadStartedEvent.type) {
    const d = event.data as ThreadStartedData;
    threads.set(event.id, {
      id: event.id,
      parentId: d.parentId,
      ...(d.kind === "call" ? { kind: "call" as const } : {}),
      ...(d.kind === "call" && d.callId ? { callId: d.callId } : {}),
      name:
        names?.get(event.id) ??
        (d.name && isThreadName(d.name)
          ? d.name
          : uniqueThreadName(
              slugifyThreadName(d.title ?? ""),
              new Set([...threads.values()].map((t) => t.name)),
            )),
      description: d.description?.trim() || d.title,
      title: d.title,
      goal: d.goal,
      tools: d.tools,
      model: d.model,
      // Started for later: no run yet. Run 0 starts with a resume, and
      // reports to main only if what it takes does (a hand-off, a loud fire).
      state: d.deferred === true ? "waiting" : "running",
      run: 0,
      steps: 0,
      queued: [],
      mainRuns: d.parentId === "main" && d.deferred !== true ? [0] : [],
      startedAt: event.timestamp,
      lastActivityAt: event.timestamp,
      workMs: 0,
      workGrants: 0,
      tokens: { input: 0, output: 0 },
      tokenGrants: 0,
      // A call is no agent's work; a thread for later has not started.
      ...(d.deferred !== true && d.kind !== "call" ? { runStartedAt: event.timestamp } : {}),
    });
    return;
  }
  const threadId = (event.data as { threadId?: string }).threadId;
  const found = threadId ? threads.get(threadId) : undefined;
  if (!found) return;
  const current: ThreadView = {
    ...found,
    lastActivityAt: Math.max(found.lastActivityAt, event.timestamp),
  };
  threads.set(current.id, current);
  /** The work time with the current run closed at `at`, and its tokens added. */
  const worked = (at: number): Pick<ThreadView, "workMs" | "tokens"> => {
    const spent = tokensOf(event.data);
    return {
      workMs:
        current.workMs +
        (current.runStartedAt !== undefined ? Math.max(0, at - current.runStartedAt) : 0),
      tokens: {
        input: current.tokens.input + spent.input,
        output: current.tokens.output + spent.output,
      },
    };
  };
  // A run cut off by a restart worked until its last event, not until boot.
  const endAt =
    event.type === ThreadInterruptedEvent.type ? found.lastActivityAt : event.timestamp;
  const end = (patch: Partial<ThreadView>): void => {
    // An ended run stays ended: a late cancel can't revive or relabel it.
    // Only a ThreadResumedEvent starts the thread again.
    if (isTerminal(current.state)) return;
    // The end of an earlier run (it can't come after a resume, but a log
    // is not ours to trust blindly) says nothing about this one.
    const run = (event.data as { run?: number }).run ?? current.run;
    if (run !== current.run) return;
    // A thread that waited for the user and is cancelled waits no more.
    const { input: _input, runStartedAt: _r, ...rest } = current;
    threads.set(current.id, { ...rest, ...worked(endAt), ...patch, endedAt: event.timestamp });
  };
  switch (event.type) {
    case ThreadMessageSentEvent.type: {
      const content = messageContent(event.data);
      if (!content) return;
      const from = messageFrom(event);
      const followupId = (event.data as Partial<ThreadMessageSentData>).followupId;
      const answer = answerOf(event);
      const jobId = jobOf(event);
      // While it waits, anything but a follow-up's fire answers it: the
      // answer to its question, a sheet message, the main conversation, the
      // parked call's end, the expiry. The first one does. A job's end
      // answers only the wait for that job.
      const input = current.input;
      const answers =
        current.state === "needs_input" &&
        input !== undefined &&
        input.answeredBy === undefined &&
        from !== "schedule" &&
        (answer === undefined || answer.requestId === input.id) &&
        (jobId === undefined || (input.kind === "job" && input.jobId === jobId));
      threads.set(current.id, {
        ...current,
        queued: [
          ...current.queued,
          {
            id: event.id,
            content,
            from,
            ...(from === "schedule" && followupId ? { followupId } : {}),
            ...(answers ? { answers: input.id } : {}),
            ...(jobId ? { jobId } : {}),
          },
        ],
        ...(answers ? { input: { ...input, answeredBy: event.id } } : {}),
      });
      return;
    }
    case ThreadInputRequestedEvent.type: {
      // Only the running run can stop to ask, and only once.
      if (current.state !== "running") return;
      const d = event.data as ThreadInputRequestedData;
      if ((d.run ?? 0) !== current.run) return;
      const { runStartedAt: _r, ...rest } = current;
      threads.set(current.id, {
        ...rest,
        ...worked(event.timestamp),
        state: "needs_input",
        endedAt: event.timestamp,
        input: {
          id: event.id,
          run: current.run,
          kind: d.kind === "approval" ? "approval" : "question",
          question: d.question,
          options: Array.isArray(d.options) ? d.options : [],
          assumption: d.assumption ?? "",
          handoff: d.handoff ?? "",
          expiresAt: d.expiresAt,
          messageId: d.messageId,
          ...(d.actionId ? { actionId: d.actionId } : {}),
          ...(d.limit === "work" || d.limit === "tokens" ? { limit: d.limit } : {}),
        },
      });
      return;
    }
    case ThreadJobAwaitedEvent.type: {
      // The run ended to wait for its job; the job's end resumes it.
      if (current.state !== "running") return;
      const d = event.data as ThreadJobAwaitedData;
      if ((d.run ?? 0) !== current.run) return;
      // The job may have ended while the run was still going: its result is
      // queued already, and answers the wait at once.
      const done = current.queued.find((m) => m.jobId === d.jobId && !m.answers);
      const { runStartedAt: _r, ...rest } = current;
      threads.set(current.id, {
        ...rest,
        ...worked(event.timestamp),
        state: "needs_input",
        endedAt: event.timestamp,
        queued: done
          ? current.queued.map((m) => (m === done ? { ...m, answers: event.id } : m))
          : current.queued,
        input: {
          id: event.id,
          run: current.run,
          kind: "job",
          question: "",
          options: [],
          assumption: "",
          handoff: d.handoff ?? "",
          expiresAt: Number.MAX_SAFE_INTEGER,
          messageId: "",
          jobId: d.jobId,
          ...(done ? { answeredBy: done.id } : {}),
        },
      });
      return;
    }
    case ThreadJobProgressEvent.type: {
      const line = (event.data as Partial<ThreadJobProgressData>).line;
      if (typeof line !== "string" || !line.trim()) return;
      threads.set(current.id, { ...current, lastProgress: truncate(line.trim(), 120) });
      return;
    }
    case ThreadDescribedEvent.type: {
      const description = (event.data as Partial<ThreadDescribedData>).description;
      if (typeof description !== "string" || !description.trim()) return;
      threads.set(current.id, { ...current, description: description.trim() });
      return;
    }
    case ThreadResumedEvent.type: {
      const d = event.data as ThreadResumedData;
      if (d.continued === true) {
        // Messages handed to a run between two of its steps: the run goes
        // on, numbered anew, and they leave the queue.
        if (current.state !== "running" || d.run !== current.run + 1) return;
        const taken = new Set(d.messageIds);
        threads.set(current.id, {
          ...current,
          run: d.run,
          queued: current.queued.filter((m) => !taken.has(m.id)),
          mainRuns: d.reportsToMain ? [...current.mainRuns, d.run] : current.mainRuns,
        });
        return;
      }
      if (!isIdle(current.state)) return;
      // A waiting thread's first run is run 0; an ended one's is the next.
      if (current.state === "waiting" ? d.run !== 0 : d.run <= current.run) return;
      const taken = new Set(d.messageIds);
      // An answer to a limit question: Continue grants as much again of
      // the budget that ran out.
      const input = current.input;
      const limitReply =
        input?.limit !== undefined && d.answers === input.id
          ? current.queued.find((m) => m.answers === input.id)
          : undefined;
      const limitAnswer = limitReply
        ? isContinue(limitReply.content)
          ? ("continue" as const)
          : ("stop" as const)
        : undefined;
      // Drop what the last run ended with: it describes that run.
      const {
        answer: _a,
        stopReason: _s,
        error: _e,
        endedAt: _t,
        input: _i,
        limitAnswer: _l,
        limitHit: _h,
        ...rest
      } = current;
      threads.set(current.id, {
        ...rest,
        ...(limitAnswer && input?.limit ? { limitAnswer, limitHit: input.limit } : {}),
        workGrants:
          current.workGrants + (limitAnswer === "continue" && input?.limit === "work" ? 1 : 0),
        tokenGrants:
          current.tokenGrants + (limitAnswer === "continue" && input?.limit === "tokens" ? 1 : 0),
        runStartedAt: event.timestamp,
        state: "running",
        run: d.run,
        queued: current.queued.filter((m) => !taken.has(m.id)),
        mainRuns: d.reportsToMain ? [...current.mainRuns, d.run] : current.mainRuns,
      });
      return;
    }
    case ThreadStepEvent.type: {
      const d = event.data as ThreadStepData;
      threads.set(current.id, {
        ...current,
        steps: current.steps + 1,
        lastProgress: progressOf(d) ?? current.lastProgress,
      });
      return;
    }
    case ThreadCompletedEvent.type: {
      const d = event.data as { answer: string; stopReason: ThreadStopReason };
      end({ state: "completed", answer: d.answer, stopReason: d.stopReason });
      return;
    }
    case ThreadFailedEvent.type:
      end({ state: "failed", error: (event.data as { error: string }).error });
      return;
    case ThreadCancelledEvent.type:
      end({ state: "cancelled" });
      return;
    case ThreadInterruptedEvent.type:
      end({ state: "interrupted" });
      return;
  }
};

/**
 * Every thread's name, from its ThreadStartedEvents in log order: the one it
 * was given, or for a thread from before names, its title made into one
 * (`assignThreadNames`, the rule the clients use too).
 */
export const threadNames = (
  events: Iterable<ServerEvent>,
): ReadonlyMap<string, string> => {
  const starts: Array<{ id: string; name?: string; title?: string }> = [];
  for (const e of events) {
    if (e.type !== ThreadStartedEvent.type) continue;
    const d = e.data as ThreadStartedData;
    starts.push({
      id: e.id,
      ...(d.name && isThreadName(d.name) ? { name: d.name } : {}),
      title: d.title,
    });
  }
  return assignThreadNames(starts);
};

/**
 * Fold events into the thread table. `names` defaults to
 * {@link threadNames} over the same events.
 */
export const foldThreads = (
  events: Iterable<ServerEvent>,
  names?: ReadonlyMap<string, string>,
): Map<string, ThreadView> => {
  const list = [...events];
  const assigned = names ?? threadNames(list);
  const threads = new Map<string, ThreadView>();
  for (const event of list) applyThreadEvent(threads, event, assigned);
  return threads;
};

/**
 * Does this terminal event go back to the main conversation as a new turn
 * (§7)? The first run of a thread the main thread spawned, and any run the
 * main thread started (`ThreadResumedData.reportsToMain`). A run that answers
 * only messages the user wrote in the thread's sheet keeps its answer there.
 * `run` is the terminal event's (absent = 0).
 */
export const reportsToMain = (
  view: ThreadView | null | undefined,
  run: number | undefined,
): view is ThreadView => !!view && view.mainRuns.includes(run ?? 0);

/**
 * Does this terminal event (its `data`) get a main-thread turn? When its run
 * reports to main ({@link reportsToMain}) and did not tell the user itself
 * with notify_user (`notified`): one message per run (§13).
 */
export const endReportsToMain = (
  view: ThreadView | null | undefined,
  data: { readonly run?: number; readonly notified?: boolean },
): view is ThreadView => data.notified !== true && reportsToMain(view, data.run);

/**
 * A call's thread while the call is on: its run 0 is the call itself, so no
 * agent fiber, no slot under THREADS_MAX, and a cancel is the call's to end.
 */
export const isLiveCall = (view: ThreadView): boolean =>
  view.kind === "call" && view.run === 0 && view.state === "running";

