import {
  Config,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Semaphore,
  Stream,
} from "effect";
import {
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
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
  normalizeThreadName,
  slugifyThreadName,
  uniqueThreadName,
} from "@laika/shared/thread-names";
import { Agent, type AgentStep } from "../core/agent.service";
import type { AgentTool } from "../core/agent.tool";
import { LanguageModels } from "../core/language-model.service";
import type { AiMessage } from "../core/language-model.types";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { skillSystemPrompt } from "../plugins/plugin-docs";
import { makeToolbox, toolboxNames, type ToolboxSource } from "../plugins/plugins.toolbox";
import { SkillRegistry } from "../plugins/plugins.registry";
import { AppConfig } from "../runtime/runtime.config";
import { withCausation } from "../runtime/runtime.causation";
import { ThreadError } from "../runtime/runtime.errors";
import { ThreadsHandle, type ThreadsApi } from "./threads.handle";

/**
 * Agent threads: long tasks the main conversation hands off.
 *
 * A thread is `Agent.run` made durable, async and observable. The main thread
 * (the fallback responder) calls `spawn_thread`, which emits a
 * ThreadStartedEvent and returns at once; this service sees the event, runs
 * the agent loop on its own fiber, and emits a ThreadStepEvent per round and
 * one terminal event at the end. The fallback responder hears the terminal
 * event and tells the user. Spec: `docs/agent-threads.md`.
 *
 * The user can also write to a thread straight (ThreadMessageSentEvent),
 * even after it ended. Each message, or each batch that queued up while a
 * run was going, starts one more run of the same thread: a
 * ThreadResumedEvent, more steps, a terminal event. That run's model sees
 * the thread's whole conversation, rebuilt from the log
 * (`threadConversation`). The first run reports to the main thread, and so
 * does a later one the main thread started: Laika re-using the thread by its
 * name (`send_to_thread`), or a `#name` in a chat message.
 *
 * Like the conversation gate, the state is a projection of the log, folded at
 * boot; nothing else is stored, the queue of unanswered messages included. A
 * run the log shows going at boot was cut off by the restart: it is marked
 * interrupted, never picked up again; messages still queued are answered.
 */

export type ThreadState =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface ThreadView {
  readonly id: string;
  readonly parentId: string;
  /** `#name`, unique over every thread (`@laika/shared/thread-names`). */
  readonly name: string;
  /** One line on what it is about; the title in older logs. */
  readonly description: string;
  readonly title: string;
  readonly goal: string;
  readonly tools: ReadonlyArray<string>;
  readonly model: ThreadModel;
  readonly state: ThreadState;
  /** The current (or last) run: 0 = the first, N = after the N-th resume. */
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
  /** `main`: the main conversation handed it over; its run reports back. */
  readonly from: "user" | "main";
}

export const isTerminal = (state: ThreadState): boolean => state !== "running";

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
 * A message's text as the thread's model reads it: a hand-off from the main
 * conversation says where it comes from, a sheet message is as typed.
 */
export const messageTurnText = (event: ServerEvent): string => {
  const content = messageContent(event.data);
  return isFromMain(event) && content
    ? `[From Laika's main conversation, on the user's behalf]\n${content}`
    : content;
};

/** Longest tool result kept on a ThreadStepEvent; the thread saw it whole. */
const MAX_STEP_RESULT_CHARS = 2_000;

const truncate = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}… (${text.length - max} more)` : text;

const encode = (value: unknown): string => {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
};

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
      state: "running",
      run: 0,
      steps: 0,
      queued: [],
      mainRuns: d.parentId === "main" ? [0] : [],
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
      threads.set(current.id, {
        ...current,
        queued: [
          ...current.queued,
          { id: event.id, content, from: isFromMain(event) ? "main" : "user" },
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
      if (!isTerminal(current.state)) return;
      const d = event.data as ThreadResumedData;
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

/** One turn of a thread's conversation, as its model sees it. */
export type ThreadTurn = { readonly role: "user" | "assistant"; readonly content: string };

/**
 * A thread's whole conversation, rebuilt from its events: one user turn per
 * run (the goal and context for run 0, the messages a resume took for the
 * others), each followed by one assistant turn telling what that run did:
 * what the model said, every tool call with its stored result or error, and
 * the answer or how the run ended. The last run may still be going: its user
 * turn is there, its assistant turn only once it logged something.
 *
 * Pure. `events` are the thread's own events in log order (the start
 * first); `messages` maps a ThreadMessageSentEvent id to its content, since
 * a client-made message id need not sort after the thread's.
 *
 * Past tool calls are replayed as text, not as structured tool calls: every
 * provider accepts that, where a replayed call without its provider's
 * continuation token (Gemini's thought signature) would be refused.
 */
export const threadConversation = (
  events: ReadonlyArray<ServerEvent>,
  messages: ReadonlyMap<string, string>,
): ThreadTurn[] => {
  const turns: ThreadTurn[] = [];
  let lines: string[] = [];
  let lastText: string | undefined;
  const closeRun = () => {
    if (lines.length > 0) turns.push({ role: "assistant", content: lines.join("\n\n") });
    lines = [];
    lastText = undefined;
  };
  for (const event of events) {
    switch (event.type) {
      case ThreadStartedEvent.type: {
        const d = event.data as ThreadStartedData;
        turns.push({
          role: "user",
          content: d.context
            ? `${d.goal}\n\nContext from the conversation:\n${d.context}`
            : d.goal,
        });
        break;
      }
      case ThreadResumedEvent.type: {
        closeRun();
        const d = event.data as ThreadResumedData;
        const said = d.messageIds
          .map((id) => messages.get(id))
          .filter((m): m is string => !!m);
        turns.push({ role: "user", content: said.join("\n\n") || "(empty message)" });
        break;
      }
      case ThreadStepEvent.type: {
        const d = event.data as ThreadStepData;
        if (d.assistantText) {
          lines.push(d.assistantText);
          lastText = d.assistantText;
        }
        for (const c of d.toolCalls) {
          const args = encode(c.args ?? {});
          lines.push(
            c.error !== undefined
              ? `[called ${c.name}(${args}) → error: ${c.error}]`
              : `[called ${c.name}(${args}) → ${c.result ?? ""}]`,
          );
        }
        break;
      }
      case ThreadCompletedEvent.type: {
        const answer = (event.data as { answer: string }).answer;
        if (answer && answer !== lastText) lines.push(answer);
        closeRun();
        break;
      }
      case ThreadFailedEvent.type:
        lines.push(`[this run failed: ${(event.data as { error: string }).error}]`);
        closeRun();
        break;
      case ThreadCancelledEvent.type:
        lines.push("[this run was stopped by the user]");
        closeRun();
        break;
      case ThreadInterruptedEvent.type:
        lines.push("[this run was cut off by a server restart]");
        closeRun();
        break;
    }
  }
  closeRun();
  return turns;
};

export interface SpawnOptions {
  readonly goal: string;
  readonly title: string;
  /**
   * The thread's `#name`. Free text is made into one (`Trip Plan` →
   * `trip-plan`); a name another thread has is refused. Omitted: the title
   * made into a name, with `-2`, `-3`… when that one is taken.
   */
  readonly name?: string;
  /** One line on what the thread is about; default the title. */
  readonly description?: string;
  readonly context?: string;
  /** Tool names; default every tool the parent has. */
  readonly tools?: ReadonlyArray<string>;
  readonly model?: ThreadModel;
  readonly parentId?: string;
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
}

const THREAD_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. Laika's main
  conversation handed you one task. You cannot talk to the user: your final
  answer goes back to the main conversation, which decides what to tell them.

  Work through the task with your tools. Then answer with what you found:
  complete and specific, structured with short headings or lists when that
  helps, no preamble. If you could not finish, say what is missing and what
  you did find.
`;

const FOLLOW_UP_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. Laika's main
  conversation handed you a task; the conversation above is your work on it
  so far, with your tool calls and their results (results may be cut short)
  written in brackets. Now the user is writing to you straight, in this
  thread, and your answer is shown to them here, not to the main
  conversation.

  Answer their last message. Use your tools again when you need fresh or
  complete results; call them, never write a bracketed call yourself. Be
  complete and specific, no preamble.
`;

const MAIN_FOLLOW_UP_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. The conversation
  above is your earlier work in this thread, with your tool calls and their
  results (results may be cut short) written in brackets. Now Laika's main
  conversation hands you more: the last message. Your answer goes back to the
  main conversation, which decides what to tell the user.

  Do what the last message asks, building on what you already did. Use your
  tools again when you need fresh or complete results; call them, never write
  a bracketed call yourself. Then answer with what you found: complete and
  specific, no preamble.
`;

/** Options for writing to a thread (`ThreadsApi.send`). */
export interface SendOptions {
  /** `main`: the main conversation hands it over, and the run reports back. */
  readonly from?: "user" | "main";
  /** The chat message that sent it. */
  readonly messageId?: string;
}

/** How many skills the thread sees up front; find_skills has the rest. */
const SKILL_INDEX_SIZE = 5;

const makeThreads: Effect.Effect<
  ThreadsApi,
  Config.ConfigError,
  Events | EventLog | Agent | LanguageModels | SkillRegistry | ThreadsHandle | import("effect/Scope").Scope
> = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;
  const agent = yield* Agent;
  const models = yield* LanguageModels;
  const registry = yield* SkillRegistry;
  const maxThreads = yield* AppConfig.threadsMax;
  const defaultMaxSteps = yield* AppConfig.threadMaxSteps;
  const defaultTimeoutMs = yield* AppConfig.threadTimeoutMs;
  const handle = yield* ThreadsHandle;
  const scope = yield* Effect.scope;
  const runtime = yield* Effect.context<never>();

  // ── The toolbox: what the main thread has, so what a thread may get. ─────
  // The instruction-skill tools and the tools code plugins share
  // (plugins/plugins.toolbox.ts). A thread gets a fresh set, so
  // `run_script`'s "load the skill first" rule holds per run.
  const toolbox: ToolboxSource = {
    docs: registry.docs.filter((d) => d.available),
    search: registry.searchDocs(runtime),
    pluginTools: registry.pluginTools,
    ctxFor: (plugin) => registry.buildBaseContext(plugin, runtime),
  };
  const freshTools = (only: ReadonlyArray<string>): ReadonlyArray<AgentTool> =>
    makeToolbox(toolbox, only);
  const toolNames: ReadonlyArray<string> = toolboxNames(toolbox);

  // ── State: fold the log, then follow the bus. ───────────────────────────
  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there because the fold already saw it).
  const subscription = yield* events.subscribeQueue;
  // Threads are a reaction (they run agents), so they follow LOCAL events
  // only, and the boot fold reads only the threads this server started: a
  // thread another server runs is not ours to resume or mark interrupted.
  const isOwn = (e: ServerEvent): boolean =>
    e.origin === undefined || e.origin === events.node;
  const everything = yield* Effect.orDie(log.all());
  const history = everything.filter(isOwn);
  // Names are folded over every server's threads, in log order, as the
  // clients do: a legacy thread gets the same name everywhere, and a new name
  // is checked against threads this server doesn't run too.
  const names = threadNames(everything);
  const foreignNames = new Set<string>();
  for (const e of everything) {
    if (e.type === ThreadStartedEvent.type && !isOwn(e)) {
      const name = names.get(e.id);
      if (name) foreignNames.add(name);
    }
  }
  // Every thread event applied so far. `spawn` and `cancel` apply their own
  // event at once, so a caller can `wait` right after; the bus delivers the
  // same event later and it is skipped here.
  const seen = new Set(history.map((e) => e.id));
  const threads = foldThreads(history, names);
  // The fiber of each thread's current run, tagged with the run, so the end
  // of run N can't drop the fiber of run N+1 that its own end started.
  const fibers = new Map<string, { run: number; fiber: Fiber.Fiber<void> }>();
  const done = new Map<string, Deferred.Deferred<ThreadView>>();
  // One drain at a time, so two can't resume the same thread twice.
  const drainLock = Semaphore.makeUnsafe(1);

  const settle = (id: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const view = threads.get(id);
      const waiter = done.get(id);
      if (view && waiter && isTerminal(view.state)) {
        yield* Deferred.succeed(waiter, view);
      }
    });

  /**
   * Log a thread's terminal event and apply it at once, so the table and any
   * `wait` see it before the bus delivers it (where it is then skipped).
   */
  const emitTerminal = (input: { type: string; data: unknown }) =>
    events.emit(input).pipe(
      Effect.flatMap((event) => onEvent(event)),
      Effect.ignore,
    );

  /**
   * The thread's conversation up to and including the run `resumed` starts,
   * from the log: its events from the start on, plus any message that sorts
   * before it (a client clock behind the server's).
   */
  const conversationOf = (
    started: ServerEvent<ThreadStartedData>,
  ): Effect.Effect<ThreadTurn[]> =>
    Effect.gen(function* () {
      const threadId = started.id;
      const later = yield* Stream.runCollect(log.streamFrom(threadId)).pipe(
        Effect.orDie,
      );
      const own: ServerEvent[] = [started];
      const messages = new Map<string, string>();
      for (const e of later as Iterable<ServerEvent>) {
        if (!THREAD_EVENT_TYPES.has(e.type)) continue;
        if ((e.data as { threadId?: string } | null)?.threadId !== threadId) continue;
        if (e.type === ThreadMessageSentEvent.type) {
          messages.set(e.id, messageTurnText(e));
        } else {
          own.push(e);
        }
      }
      for (const e of own) {
        if (e.type !== ThreadResumedEvent.type) continue;
        for (const id of (e.data as ThreadResumedData).messageIds) {
          if (messages.has(id)) continue;
          const found = yield* log.getById(id).pipe(Effect.orDie);
          if (found) messages.set(id, messageTurnText(found));
        }
      }
      return threadConversation(own, messages);
    });

  // ── The runner ──────────────────────────────────────────────────────────
  /**
   * One run of a thread: run 0 on its goal, run N (`resumed`) on the
   * thread's conversation so far plus the messages it took.
   */
  const run = (
    started: ServerEvent<ThreadStartedData>,
    resumed?: ServerEvent<ThreadResumedData>,
  ): Effect.Effect<void> => {
    const threadId = started.id;
    const d = started.data;
    const runNo = resumed?.data.run ?? 0;
    // Step indexes go on across runs.
    const offset = resumed ? (threads.get(threadId)?.steps ?? 0) : 0;
    const emitStep = (step: AgentStep) =>
      events
        .emit({
          type: ThreadStepEvent.type,
          data: {
            threadId,
            index: offset + step.index,
            ...(step.assistantText ? { assistantText: step.assistantText } : {}),
            toolCalls: (step.toolCalls ?? []).map((c) => ({
              name: c.name,
              args: c.args,
              ...(c.error !== undefined
                ? { error: c.error }
                : { result: truncate(encode(c.result), MAX_STEP_RESULT_CHARS) }),
            })),
          } satisfies ThreadStepData,
        })
        .pipe(Effect.ignore);

    return Effect.gen(function* () {
      const tools = freshTools(d.tools);
      const ranked = yield* registry.rankDocs(`${d.title}: ${d.goal}`);
      const system = [
        (resumed
          ? resumed.data.reportsToMain
            ? MAIN_FOLLOW_UP_PREAMBLE
            : FOLLOW_UP_PREAMBLE
          : THREAD_PREAMBLE
        ).trim(),
        tools.some((t) => t.name === "load_skill")
          ? skillSystemPrompt({ index: ranked.slice(0, SKILL_INDEX_SIZE) })
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      // Run 0's user turn is the goal; a resumed run's is the last user turn
      // of the rebuilt conversation, and everything before it is history.
      const turns = resumed ? yield* conversationOf(started) : [];
      const last = turns.length > 0 ? turns[turns.length - 1] : undefined;
      const history: AiMessage[] =
        last?.role === "user" ? turns.slice(0, -1) : turns;
      const goal = resumed
        ? last?.role === "user"
          ? last.content
          : "(empty message)"
        : d.context
          ? `${d.goal}\n\nContext from the conversation:\n${d.context}`
          : d.goal;

      const result = yield* agent.run({
        goal,
        ...(history.length > 0 ? { history } : {}),
        tools,
        system,
        maxSteps: d.budget.maxSteps,
        timeoutMs: d.budget.timeoutMs,
        brief: false,
        languageModel: models.get(d.model),
        onStep: emitStep,
      });
      yield* emitTerminal({
        type: ThreadCompletedEvent.type,
        data: {
          threadId,
          answer: result.answer,
          stopReason: result.stopReason,
          run: runNo,
        },
      });
    }).pipe(
      Effect.catch((err) =>
        emitTerminal({
          type: ThreadFailedEvent.type,
          data: { threadId, error: err.message, run: runNo },
        }),
      ),
      // Cancelling interrupts this fiber; the cancel path logs the
      // ThreadCancelledEvent itself, since a fiber interrupted before it
      // starts never runs a finalizer of its own.
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          if (fibers.get(threadId)?.run === runNo) fibers.delete(threadId);
        }),
      ),
      Effect.withSpan("Thread.run", {
        attributes: {
          "thread.id": threadId,
          "thread.title": d.title,
          "thread.model": d.model,
          "thread.run": runNo,
        },
      }),
      // Run 0's events trace back to the start, a resumed run's to its resume
      // (and through it to the user's message).
      (eff) => withCausation(resumed?.id ?? threadId, eff),
    );
  };

  const running = (): number =>
    [...threads.values()].filter((t) => t.state === "running").length;

  /**
   * Start a run for every ended thread with queued messages, oldest message
   * first, while there is room under THREADS_MAX. A thread past the cap keeps
   * its queue and is picked up when a run ends.
   */
  const drain: Effect.Effect<void> = drainLock.withPermit(
    Effect.gen(function* () {
      const ready = [...threads.values()]
        .filter((t) => isTerminal(t.state) && t.queued.length > 0)
        .sort((a, b) => (a.queued[0]!.id < b.queued[0]!.id ? -1 : 1));
      for (const view of ready) {
        if (running() >= maxThreads) {
          yield* Effect.logInfo(
            `Threads: ${maxThreads} running; "${view.title}" waits with ${view.queued.length} message(s)`,
          );
          return;
        }
        const messageIds = view.queued.map((m) => m.id);
        const toMain = view.queued.some((m) => m.from === "main");
        const resumed = yield* events
          .emit({
            type: ThreadResumedEvent.type,
            data: {
              threadId: view.id,
              run: view.run + 1,
              messageIds,
              ...(toMain ? { reportsToMain: true } : {}),
            } satisfies ThreadResumedData,
            causationId: messageIds[messageIds.length - 1]!,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logWarning(`Threads: could not resume ${view.id}: ${String(cause)}`),
            ),
            Effect.option,
          );
        if (resumed._tag === "Some") yield* onEvent(resumed.value);
      }
    }),
  );

  /** Each thread's ThreadStartedEvent, for a resumed run to start from. */
  const starts = new Map<string, ServerEvent<ThreadStartedData>>();
  for (const e of history) {
    if (e.type === ThreadStartedEvent.type) {
      starts.set(e.id, e as ServerEvent<ThreadStartedData>);
    }
  }

  const onEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (seen.has(event.id) || !THREAD_EVENT_TYPES.has(event.type)) return;
      seen.add(event.id);
      applyThreadEvent(threads, event);
      if (event.type === ThreadStartedEvent.type) {
        const started = event as ServerEvent<ThreadStartedData>;
        starts.set(event.id, started);
        if (!done.has(event.id)) done.set(event.id, yield* Deferred.make<ThreadView>());
        const fiber = yield* Effect.forkIn(run(started), scope);
        fibers.set(event.id, { run: 0, fiber });
        return;
      }
      const threadId = (event.data as { threadId?: string }).threadId;
      if (!threadId) return;
      if (event.type === ThreadDescribedEvent.type) return;
      if (event.type === ThreadMessageSentEvent.type) {
        const view = threads.get(threadId);
        if (!view) {
          yield* Effect.logWarning(
            `Threads: ignored a message for unknown thread ${threadId}`,
          );
          return;
        }
        if (!messageContent(event.data)) {
          yield* Effect.logWarning(`Threads: ignored an empty message for ${threadId}`);
          return;
        }
        if (!isTerminal(view.state)) {
          yield* Effect.logInfo(
            `Threads: "${view.title}" is running; message queued (${view.queued.length})`,
          );
          return;
        }
        yield* drain;
        return;
      }
      if (event.type === ThreadResumedEvent.type) {
        const resumed = event as ServerEvent<ThreadResumedData>;
        const started = starts.get(threadId);
        if (!started || threads.get(threadId)?.run !== resumed.data.run) return;
        // A fresh waiter: the last one resolved when the previous run ended.
        done.set(threadId, yield* Deferred.make<ThreadView>());
        const fiber = yield* Effect.forkIn(run(started, resumed), scope);
        fibers.set(threadId, { run: resumed.data.run, fiber });
        return;
      }
      if (event.type === ThreadCancelRequestedEvent.type) {
        const fiber = fibers.get(threadId)?.fiber;
        if (fiber) yield* Fiber.interrupt(fiber);
        // The fiber is gone now, so nothing else can end the thread.
        if (threads.get(threadId)?.state === "running") {
          yield* emitTerminal({
            type: ThreadCancelledEvent.type,
            data: { threadId },
          });
        }
        return;
      }
      yield* settle(threadId);
      // A run ended: its thread's queued messages, or another's that waited
      // for a free slot, can go now.
      if (isTerminal(threads.get(threadId)?.state ?? "running")) yield* drain;
    });

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(subscription), onEvent),
  );
  // A peer's new thread takes its name here too.
  const everyEvent = yield* events.subscribeAllQueue;
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(everyEvent), (e) =>
      Effect.sync(() => {
        if (e.type !== ThreadStartedEvent.type || isOwn(e)) return;
        const d = e.data as ThreadStartedData;
        if (d.name && isThreadName(d.name)) foreignNames.add(d.name);
      }),
    ),
  );

  /** Every name a thread has, on this server or a peer. */
  const takenNames = (): Set<string> =>
    new Set([...foreignNames, ...[...threads.values()].map((t) => t.name)]);

  /** The thread called `name` (`#Trip-Plan` works), if this server has it. */
  const byName = (name: string): ThreadView | null => {
    const wanted = normalizeThreadName(name);
    for (const t of threads.values()) if (t.name === wanted) return t;
    return null;
  };

  // ── Boot: whatever the log shows running was cut off by the restart. ─────
  // Applied at once (not left to the bus), so the drain below sees them ended.
  const interruptedAtBoot: ThreadView[] = [];
  for (const view of [...threads.values()]) {
    if (view.state !== "running") continue;
    interruptedAtBoot.push(view);
    yield* events
      .emit({
        type: ThreadInterruptedEvent.type,
        data: { threadId: view.id },
        causationId: view.id,
      })
      .pipe(Effect.flatMap(onEvent), Effect.ignore);
  }
  // Messages the log shows sent and never taken by a run get answered now.
  yield* drain;

  yield* Effect.log(
    `Threads: restored ${threads.size} from the log` +
      (interruptedAtBoot.length > 0
        ? `, ${interruptedAtBoot.length} interrupted by the restart`
        : "") +
      ` · tools [${toolNames.join(", ")}] · up to ${maxThreads} at once`,
  );

  /**
   * Start a thread. Returns once the ThreadStartedEvent is logged; the run
   * goes on in the background. Refused when the tools aren't the parent's or
   * too many threads are running.
   */
  const spawn = (opts: SpawnOptions): Effect.Effect<{ threadId: string }, ThreadError> =>
    Effect.gen(function* () {
      const goal = opts.goal.trim();
      if (!goal) {
        return yield* Effect.fail(new ThreadError({ message: "A thread needs a goal." }));
      }
      const title = opts.title.trim() || goal.slice(0, 40);
      const taken = takenNames();
      let name: string;
      if (opts.name?.trim()) {
        const typed = normalizeThreadName(opts.name);
        name = isThreadName(typed) ? typed : slugifyThreadName(opts.name);
        if (taken.has(name)) {
          const holder = byName(name);
          return yield* Effect.fail(
            new ThreadError({
              code: "name_taken",
              message: holder
                ? `A thread is already called #${name} ("${holder.title}", ${holder.state}).`
                : `A thread is already called #${name}.`,
            }),
          );
        }
      } else {
        name = uniqueThreadName(slugifyThreadName(title), taken);
      }
      const tools = [...(opts.tools ?? toolNames)];
      const unknown = tools.filter((t) => !toolNames.includes(t));
      if (unknown.length > 0) {
        return yield* Effect.fail(
          new ThreadError({
            message: `Not tools of the main thread: ${unknown.join(", ")}. Available: ${toolNames.join(", ") || "none"}.`,
          }),
        );
      }
      if (running() >= maxThreads) {
        return yield* Effect.fail(
          new ThreadError({
            message: `${maxThreads} threads are already running; wait for one to finish or cancel one.`,
          }),
        );
      }
      const event = yield* events
        .emit({
          type: ThreadStartedEvent.type,
          data: {
            parentId: opts.parentId ?? "main",
            title,
            name,
            description: opts.description?.trim() || title,
            goal,
            ...(opts.context?.trim() ? { context: opts.context.trim() } : {}),
            tools,
            model: opts.model ?? "default",
            budget: {
              maxSteps: opts.maxSteps ?? defaultMaxSteps,
              timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
            },
          } satisfies ThreadStartedData,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the thread", cause }),
          ),
        );
      yield* onEvent(event);
      return { threadId: event.id };
    });

  /** Ask a running thread to stop. A no-op for one that already ended. */
  const cancel = (threadId: string): Effect.Effect<boolean, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(threadId);
      if (!view) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${threadId}` }));
      }
      if (isTerminal(view.state)) return false;
      const event = yield* events
        .emit({ type: ThreadCancelRequestedEvent.type, data: { threadId } })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the cancel", cause }),
          ),
        );
      yield* onEvent(event);
      return true;
    });

  /**
   * Write to a thread: as the user, as a client's ThreadMessageSentEvent
   * does, or (`from: "main"`) as the main conversation, whose run then
   * reports back to it. Refused for an unknown thread or a blank message.
   */
  const send = (
    threadId: string,
    content: string,
    opts: SendOptions = {},
  ): Effect.Effect<{ messageId: string }, ThreadError> =>
    Effect.gen(function* () {
      if (!threads.has(threadId)) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${threadId}` }));
      }
      if (!content.trim()) {
        return yield* Effect.fail(new ThreadError({ message: "The message is empty." }));
      }
      const event = yield* events
        .emit({
          type: ThreadMessageSentEvent.type,
          data: {
            threadId,
            content,
            ...(opts.from === "main" ? { from: "main" as const } : {}),
            ...(opts.messageId ? { messageId: opts.messageId } : {}),
          } satisfies ThreadMessageSentData,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the message", cause }),
          ),
        );
      yield* onEvent(event);
      return { messageId: event.id };
    });

  /** Give a thread a new one-line description (ThreadDescribedEvent). */
  const describe = (
    threadId: string,
    description: string,
  ): Effect.Effect<void, ThreadError> =>
    Effect.gen(function* () {
      if (!threads.has(threadId)) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${threadId}` }));
      }
      const text = description.trim();
      if (!text) return;
      const event = yield* events
        .emit({
          type: ThreadDescribedEvent.type,
          data: { threadId, description: text } satisfies ThreadDescribedData,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the description", cause }),
          ),
        );
      yield* onEvent(event);
    });

  /** Resolves with the thread's final view once its current run has ended. */
  const wait = (threadId: string): Effect.Effect<ThreadView, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(threadId);
      if (!view) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${threadId}` }));
      }
      if (isTerminal(view.state)) return view;
      let waiter = done.get(threadId);
      if (!waiter) {
        waiter = yield* Deferred.make<ThreadView>();
        done.set(threadId, waiter);
      }
      return yield* Deferred.await(waiter);
    });

  const service: ThreadsApi = {
    spawn,
    cancel,
    send,
    describe,
    wait,
    get: (threadId: string): ThreadView | null => threads.get(threadId) ?? null,
    byName,
    list: (): ReadonlyArray<ThreadView> => [...threads.values()],
    /** The tool names a thread may be given. */
    toolNames,
    /** Threads this boot found running and marked interrupted. */
    interruptedAtBoot: interruptedAtBoot as ReadonlyArray<ThreadView>,
    maxThreads,
    description:
      "Agent threads: long tasks the main conversation hands off. Each runs " +
      "the agent loop on its own fiber with its own model, tools and budget; " +
      "its lifecycle is in the event log and its answer returns to the main " +
      "conversation when it ends.",
  };
  yield* Deferred.succeed(handle.ready, service);
  return service;
});

export class Threads extends Context.Service<Threads, ThreadsApi>()(
  "Threads",
) {
  /** Needs ThreadsHandle.Default from the caller: one handle per runtime. */
  static readonly Default = Layer.effect(Threads)(makeThreads);
}
