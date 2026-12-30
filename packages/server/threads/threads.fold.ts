import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadDescribedEvent,
  ThreadFailedEvent,
  ThreadInterruptedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  THREAD_EVENT_TYPES,
  type ThreadDescribedData,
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
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;

export type ThreadState = (typeof THREAD_STATES)[number];

/** The states a thread's run ends in. */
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
}

export type MessageFrom = "user" | "main" | "schedule";

/** Ended: completed, failed, cancelled or interrupted. */
export const isTerminal = (state: ThreadState): boolean => TERMINAL_STATES.includes(state);

/**
 * Can a run start on it: ended, or `waiting` (spawned for later, never ran).
 * A queued message or a follow-up's fire starts one.
 */
export const isIdle = (state: ThreadState): boolean => state !== "running";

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
  if (!THREAD_EVENT_TYPES.has(event.type)) return;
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
  const end = (patch: Partial<ThreadView>): void => {
    // An ended run stays ended: a late cancel can't revive or relabel it.
    // Only a ThreadResumedEvent starts the thread again.
    if (isTerminal(current.state)) return;
    // The end of an earlier run (it can't come after a resume, but a log
    // is not ours to trust blindly) says nothing about this one.
    const run = (event.data as { run?: number }).run ?? current.run;
    if (run !== current.run) return;
    threads.set(current.id, { ...current, ...patch, endedAt: event.timestamp });
  };
  switch (event.type) {
    case ThreadMessageSentEvent.type: {
      const content = messageContent(event.data);
      if (!content) return;
      const from = messageFrom(event);
      const followupId = (event.data as Partial<ThreadMessageSentData>).followupId;
      threads.set(current.id, {
        ...current,
        queued: [
          ...current.queued,
          {
            id: event.id,
            content,
            from,
            ...(from === "schedule" && followupId ? { followupId } : {}),
          },
        ],
      });
      return;
    }
    case ThreadDescribedEvent.type: {
      const description = (event.data as Partial<ThreadDescribedData>).description;
      if (typeof description !== "string" || !description.trim()) return;
      threads.set(current.id, { ...current, description: description.trim() });
      return;
    }
    case ThreadResumedEvent.type: {
      if (!isIdle(current.state)) return;
      const d = event.data as ThreadResumedData;
      // A waiting thread's first run is run 0; an ended one's is the next.
      if (current.state === "waiting" ? d.run !== 0 : d.run <= current.run) return;
      const taken = new Set(d.messageIds);
      // Drop what the last run ended with: it describes that run.
      const { answer: _a, stopReason: _s, error: _e, endedAt: _t, ...rest } = current;
      threads.set(current.id, {
        ...rest,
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

