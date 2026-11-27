import {
  Config,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Stream,
} from "effect";
import {
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInterruptedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  THREAD_EVENT_TYPES,
  type ThreadModel,
  type ThreadStartedData,
  type ThreadStepData,
  type ThreadStopReason,
} from "@laika/shared/events";
import { Agent, type AgentStep } from "../core/agent.service";
import { fromPromiseTool, type AgentTool } from "../core/agent.tool";
import { LanguageModels } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { makeSkillDocTools, skillSystemPrompt } from "../plugins/plugin-docs";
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
 * Like the conversation gate, the state is a projection of the log, folded at
 * boot; nothing else is stored. A thread the log shows running at boot was
 * cut off by the restart: it is marked interrupted, never resumed (v1).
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
  readonly title: string;
  readonly goal: string;
  readonly tools: ReadonlyArray<string>;
  readonly model: ThreadModel;
  readonly state: ThreadState;
  readonly steps: number;
  /** The last thing the thread said or did, for a status line. */
  readonly lastProgress?: string;
  readonly answer?: string;
  readonly stopReason?: ThreadStopReason;
  readonly error?: string;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export const isTerminal = (state: ThreadState): boolean => state !== "running";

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
): void => {
  if (!THREAD_EVENT_TYPES.has(event.type)) return;
  if (event.type === ThreadStartedEvent.type) {
    const d = event.data as ThreadStartedData;
    threads.set(event.id, {
      id: event.id,
      parentId: d.parentId,
      title: d.title,
      goal: d.goal,
      tools: d.tools,
      model: d.model,
      state: "running",
      steps: 0,
      startedAt: event.timestamp,
    });
    return;
  }
  const threadId = (event.data as { threadId?: string }).threadId;
  const current = threadId ? threads.get(threadId) : undefined;
  if (!current) return;
  const end = (patch: Partial<ThreadView>): void => {
    // A terminal state is final: a late cancel can't revive or relabel it.
    if (isTerminal(current.state)) return;
    threads.set(current.id, { ...current, ...patch, endedAt: event.timestamp });
  };
  switch (event.type) {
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

export const foldThreads = (
  events: Iterable<ServerEvent>,
): Map<string, ThreadView> => {
  const threads = new Map<string, ThreadView>();
  for (const event of events) applyThreadEvent(threads, event);
  return threads;
};

export interface SpawnOptions {
  readonly goal: string;
  readonly title: string;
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
  // v1: the instruction-skill tools the fallback agent uses. A thread gets a
  // fresh set, so `run_script`'s "load the skill first" rule holds per run.
  const docs = registry.docs.filter((d) => d.available);
  const searchDocs = registry.searchDocs(runtime);
  const freshTools = (): ReadonlyArray<AgentTool> =>
    makeSkillDocTools(docs, { search: searchDocs }).map(fromPromiseTool);
  const toolNames: ReadonlyArray<string> = freshTools().map((t) => t.name);

  // ── State: fold the log, then follow the bus. ───────────────────────────
  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there because the fold already saw it).
  const subscription = yield* events.subscribeQueue;
  // Threads are a reaction (they run agents), so they follow LOCAL events
  // only, and the boot fold reads only the threads this server started: a
  // thread another server runs is not ours to resume or mark interrupted.
  const history = (yield* Effect.orDie(log.all())).filter(
    (e) => e.origin === undefined || e.origin === events.node,
  );
  // Every thread event applied so far. `spawn` and `cancel` apply their own
  // event at once, so a caller can `wait` right after; the bus delivers the
  // same event later and it is skipped here.
  const seen = new Set(history.map((e) => e.id));
  const threads = foldThreads(history);
  const fibers = new Map<string, Fiber.Fiber<void>>();
  const done = new Map<string, Deferred.Deferred<ThreadView>>();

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

  // ── The runner ──────────────────────────────────────────────────────────
  const run = (started: ServerEvent<ThreadStartedData>): Effect.Effect<void> => {
    const threadId = started.id;
    const d = started.data;
    const emitStep = (step: AgentStep) =>
      events
        .emit({
          type: ThreadStepEvent.type,
          data: {
            threadId,
            index: step.index,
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
      const wanted = new Set(d.tools);
      const tools = freshTools().filter((t) => wanted.has(t.name));
      const ranked = yield* registry.rankDocs(`${d.title}: ${d.goal}`);
      const system = [
        THREAD_PREAMBLE.trim(),
        tools.length > 0
          ? skillSystemPrompt({ index: ranked.slice(0, SKILL_INDEX_SIZE) })
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const goal = d.context
        ? `${d.goal}\n\nContext from the conversation:\n${d.context}`
        : d.goal;

      const result = yield* agent.run({
        goal,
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
        data: { threadId, answer: result.answer, stopReason: result.stopReason },
      });
    }).pipe(
      Effect.catch((err) =>
        emitTerminal({
          type: ThreadFailedEvent.type,
          data: { threadId, error: err.message },
        }),
      ),
      // Cancelling interrupts this fiber; the cancel path logs the
      // ThreadCancelledEvent itself, since a fiber interrupted before it
      // starts never runs a finalizer of its own.
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => fibers.delete(threadId))),
      Effect.withSpan("Thread.run", {
        attributes: { "thread.id": threadId, "thread.title": d.title, "thread.model": d.model },
      }),
      (eff) => withCausation(threadId, eff),
    );
  };

  const onEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (seen.has(event.id) || !THREAD_EVENT_TYPES.has(event.type)) return;
      seen.add(event.id);
      applyThreadEvent(threads, event);
      if (event.type === ThreadStartedEvent.type) {
        if (!done.has(event.id)) done.set(event.id, yield* Deferred.make<ThreadView>());
        const fiber = yield* Effect.forkIn(
          run(event as ServerEvent<ThreadStartedData>),
          scope,
        );
        fibers.set(event.id, fiber);
        return;
      }
      const threadId = (event.data as { threadId?: string }).threadId;
      if (!threadId) return;
      if (event.type === ThreadCancelRequestedEvent.type) {
        const fiber = fibers.get(threadId);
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
    });

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(subscription), onEvent),
  );

  // ── Boot: whatever the log shows running was cut off by the restart. ─────
  const interruptedAtBoot: ThreadView[] = [];
  for (const view of [...threads.values()]) {
    if (view.state !== "running") continue;
    yield* events
      .emit({
        type: ThreadInterruptedEvent.type,
        data: { threadId: view.id },
        causationId: view.id,
      })
      .pipe(Effect.ignore);
    interruptedAtBoot.push(view);
  }

  yield* Effect.log(
    `Threads: restored ${threads.size} from the log` +
      (interruptedAtBoot.length > 0
        ? `, ${interruptedAtBoot.length} interrupted by the restart`
        : "") +
      ` · tools [${toolNames.join(", ")}] · up to ${maxThreads} at once`,
  );

  const running = (): number =>
    [...threads.values()].filter((t) => t.state === "running").length;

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
            title: opts.title.trim() || goal.slice(0, 40),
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

  /** Resolves with the thread's final view once it has ended. */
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
    wait,
    get: (threadId: string): ThreadView | null => threads.get(threadId) ?? null,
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
