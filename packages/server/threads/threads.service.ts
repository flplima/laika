import { Config, Context, Deferred, Effect, Fiber, Layer, Semaphore, Stream } from "effect";
import {
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
  ThreadDescribedEvent,
  ThreadFollowupCancelRequestedEvent,
  ThreadInputRequestedEvent,
  ThreadInterruptedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  ThreadJobAwaitedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  THREAD_EVENT_TYPES,
  THREAD_FOLLOWUP_EVENT_TYPES,
  THREAD_JOB_EVENT_TYPES,
  type MessageActionSelectedData,
  type MessageCreatedData,
  type ThreadAnswerHow,
  type ThreadDescribedData,
  type ThreadMessageSentData,
  type ThreadModel,
  type ThreadResumedData,
  type ThreadStartedData,
} from "@laika/shared/events";
import {
  isThreadName,
  normalizeThreadName,
  slugifyThreadName,
  uniqueThreadName,
} from "@laika/shared/thread-names";
import { Agent } from "../core/agent.service";
import { Assets } from "../core/assets.service";
import { LanguageModels } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { toolboxNames } from "../plugins/plugins.toolbox";
import { SkillRegistry } from "../plugins/plugins.registry";
import { AppConfig } from "../runtime/runtime.config";
import { ThreadError } from "../runtime/runtime.errors";
import { makeCallThreads } from "./threads.calls";
import {
  applyThreadEvent,
  canRun,
  foldThreads,
  isIdle,
  isLiveCall,
  isTerminal,
  messageContent,
  threadNames,
  type MessageFrom,
  type QueuedMessage,
  type ThreadView,
} from "./threads.fold";
import { foldFollowups, formatDuration } from "./threads.followups";
import { withCausation } from "../runtime/runtime.causation";
import { makeFollowupTimer } from "./threads.followup-timer";
import { ThreadsHandle, type ThreadsApi } from "./threads.handle";
import { makeRunner } from "./threads.runner";
import { foldJobs, jobResultText, makeJobRunner, type JobView } from "./threads.jobs";

// The thread modules, re-exported: what other modules import from here.
export * from "./threads.fold";
export * from "./threads.conversation";
export {
  callTranscriptText,
  withCallTranscript,
  type CallThreadOutcome,
  type StartCallOptions,
} from "./threads.calls";
export type { ScheduleFollowupOptions } from "./threads.followup-timer";
export {
  runModel,
  MID_RUN_HEADER,
  workLimitQuestion,
  tokenLimitQuestion,
  threadBudgets,
} from "./threads.runner";
export { jobResultText, type JobView } from "./threads.jobs";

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
 *
 * This file holds the service: the layer, boot (fold the log, mark
 * interrupted, drain), the public API and the wiring. The parts:
 * `threads.fold.ts` (the pure fold), `threads.conversation.ts` (the
 * conversation a run reads), `threads.prompts.ts` (preambles),
 * `threads.runner.ts` (one run), `threads.calls.ts` (call threads),
 * `threads.followup-timer.ts` (firing follow-ups).
 */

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
  /**
   * `later`: the thread is created `waiting` and does not run; a follow-up's
   * fire or a message starts its first run. Default `now`.
   */
  readonly run?: "now" | "later";
}

export interface SendOptions {
  /**
   * `main`: the main conversation hands it over, and the run reports back.
   * `schedule`: a follow-up fired (the service does this itself).
   */
  readonly from?: MessageFrom;
  /** The chat message that sent it; for a follow-up, its fired event. */
  readonly messageId?: string;
  /** For `from: "schedule"`: the follow-up that fired. */
  readonly followupId?: string;
  /** It answers the thread's question (the server's own answer path). */
  readonly answer?: { readonly requestId: string; readonly how: ThreadAnswerHow };
  /** It carries how one of the thread's jobs ended (the job runner's). */
  readonly jobId?: string;
}

const makeThreads: Effect.Effect<
  ThreadsApi,
  Config.ConfigError,
  | Events
  | EventLog
  | Agent
  | LanguageModels
  | SkillRegistry
  | ThreadsHandle
  | Assets
  | import("effect/Scope").Scope
> = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;
  const agent = yield* Agent;
  const models = yield* LanguageModels;
  const registry = yield* SkillRegistry;
  const assets = yield* Assets;
  const maxThreads = yield* AppConfig.threadsMax;
  const defaultMaxSteps = yield* AppConfig.threadMaxSteps;
  const defaultTimeoutMs = yield* AppConfig.threadTimeoutMs;
  const workLimitMs = yield* AppConfig.threadWorkLimitMs;
  const tokenLimit = yield* AppConfig.threadTokenLimit;
  const jobTimeoutMs = yield* AppConfig.threadJobTimeoutMs;
  const jobsDir = yield* AppConfig.threadJobsDir;
  const jobProgressMs = yield* AppConfig.threadJobProgressMs;
  // The user's time zone: follow-up times they say ("at 23:20") are in it.
  const timeZone = yield* Config.withDefault(Config.String("TZ"), "UTC");
  const handle = yield* ThreadsHandle;
  const scope = yield* Effect.scope;

  // The toolbox the main thread has, so what a thread may get (the runner
  // builds each run's own; plugins/plugins.toolbox.ts).
  const toolNames: ReadonlyArray<string> = toolboxNames({ pluginTools: registry.pluginTools });

  // ── State: fold the log, then follow the bus. ───────────────────────────
  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there because the fold already saw it).
  const subscription = yield* events.subscribeQueue;
  // Follow-ups are folded over every server's events: a client's cancel
  // request may reach a peer, and only this server (the thread's) answers it.
  const followupSubscription = yield* events.subscribeAllQueue;
  // So are answers to a thread's question: the user may answer through a peer.
  const answerSubscription = yield* events.subscribeAllQueue;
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
  // ── Follow-ups: only this server's threads', since only it fires them. ──
  const ownsThread = (threadId: string): boolean => threads.has(threadId);
  const { followups, fires } = foldFollowups(everything, ownsThread);
  // ── Background jobs: this server's own, since only it runs them. ────────
  const jobs = foldJobs(history);
  const jobRunner = makeJobRunner({
    events,
    dir: jobsDir,
    timeoutMs: jobTimeoutMs,
    progressMs: jobProgressMs,
    jobs,
    scope,
    report: (job, data) =>
      send(job.threadId, jobResultText(job, data), { jobId: job.id }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning(`Threads: could not tell ${job.threadId} its job ended: ${String(cause)}`),
        ),
        Effect.ignore,
      ),
  });
  // A job's process does not outlive the server: at the next boot it ends `unknown`.
  yield* Effect.addFinalizer(() => jobRunner.killAll);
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

  const followupTimer = makeFollowupTimer({
    events,
    threads,
    followups,
    fires,
    ownsThread,
    timeZone,
    onEvent: (event) => onEvent(event),
    send: (threadId, content, opts) => send(threadId, content, opts),
    expireDue: (now) => expireDue(now),
    nextExpiry: () => nextExpiry(),
  });
  const { onFollowupEvent, cancelFollowupNow, nextFollowupFire } = followupTimer;

  /**
   * Messages queued for a running thread, handed to its run between two
   * steps: one `continued` ThreadResumedEvent takes them all, so neither
   * the drain nor a later run delivers them again.
   */
  const takeMidRun = (threadId: string, runNo: number) =>
    drainLock.withPermit(
      Effect.gen(function* () {
        const view = threads.get(threadId);
        if (!view || view.state !== "running" || view.run !== runNo || view.queued.length === 0) {
          return null;
        }
        const messageIds = view.queued.map((m) => m.id);
        // It went to main already, or it does now: a hand-off, a loud fire.
        const toMain = view.mainRuns.includes(runNo) || view.queued.some((m) => reportsBack(view, m));
        const resumed = yield* events
          .emit({
            type: ThreadResumedEvent.type,
            data: {
              threadId,
              run: runNo + 1,
              messageIds,
              continued: true,
              ...(toMain ? { reportsToMain: true } : {}),
            } satisfies ThreadResumedData,
            causationId: messageIds[messageIds.length - 1]!,
          })
          .pipe(Effect.option);
        if (resumed._tag === "None") return null;
        yield* onEvent(resumed.value);
        return { run: runNo + 1, messageIds };
      }),
    );

  const { run } = makeRunner({
    events,
    log,
    agent,
    models,
    registry,
    assets,
    timeZone,
    threads,
    followups,
    fires,
    fibers,
    emitTerminal,
    takeMidRun,
    jobs: {
      start: (threadId, runNo, doc, input) => jobRunner.start(threadId, runNo, doc, input),
      get: (jobId) => jobs.get(jobId),
    },
    limits: { workMs: workLimitMs, tokens: tokenLimit },
    followupTools: followupTimer,
  });

  /** A quiet follow-up's fire: its run doesn't report. */
  const isQuiet = (m: QueuedMessage) =>
    m.from === "schedule" && !!m.followupId && followups.get(m.followupId)?.quiet !== false;
  /**
   * Does this message make its run report to main: a hand-off, a loud
   * fire, or the end of a job a run that reports to main started.
   */
  const reportsBack = (view: ThreadView, m: QueuedMessage): boolean => {
    if (m.from === "main" || (m.from === "schedule" && !isQuiet(m))) return true;
    const job = m.jobId ? jobs.get(m.jobId) : undefined;
    return job !== undefined && view.mainRuns.includes(job.run);
  };

  // A live call's thread runs no agent: it takes no slot.
  const running = (): number =>
    [...threads.values()].filter((t) => t.state === "running" && !isLiveCall(t)).length;

  /**
   * Start a run for every ended thread with queued messages, oldest message
   * first, while there is room under THREADS_MAX. A thread past the cap keeps
   * its queue and is picked up when a run ends.
   */
  const drain: Effect.Effect<void> = drainLock.withPermit(
    Effect.gen(function* () {
      const ready = [...threads.values()]
        .filter(canRun)
        .sort((a, b) => (a.queued[0]!.id < b.queued[0]!.id ? -1 : 1));
      for (const view of ready) {
        if (running() >= maxThreads) {
          yield* Effect.logInfo(
            `Threads: ${maxThreads} running; "${view.title}" waits with ${view.queued.length} message(s)`,
          );
          return;
        }
        const messageIds = view.queued.map((m) => m.id);
        // A quiet follow-up's fire doesn't report; a loud one does, like a
        // hand-off. A run of quiet fires only is quiet.
        const quiet = view.queued.every(isQuiet);
        // An answer to the thread's question goes where the run that asked
        // reported: its run inherits "report to main".
        const answered = view.state === "needs_input" ? view.input : undefined;
        const toMain =
          view.queued.some((m) => reportsBack(view, m)) ||
          (answered !== undefined && view.mainRuns.includes(answered.run));
        const resumed = yield* events
          .emit({
            type: ThreadResumedEvent.type,
            data: {
              threadId: view.id,
              // A thread started for later runs for the first time: run 0.
              run: view.state === "waiting" ? 0 : view.run + 1,
              messageIds,
              ...(toMain ? { reportsToMain: true } : {}),
              ...(quiet ? { quiet: true } : {}),
              ...(answered ? { answers: answered.id } : {}),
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

  // ── Questions (docs/agent-threads.md, "Asking the user") ────────────────
  /** Close a question card for every client: the server's own answer. */
  const closeCard = (messageId: string, causationId: string, text?: string) =>
    withCausation(
      causationId,
      events.emit({
        type: MessageActionSelectedEvent.type,
        data: {
          messageId,
          selected: null,
          ...(text ? { text } : {}),
        } satisfies MessageActionSelectedData,
      }),
    ).pipe(Effect.ignore);

  /**
   * A message that answered a question without its card (typed in the
   * thread's sheet, a hand-off from the main conversation, the parked
   * call's end): close the card, with what was said, so every client shows
   * it answered. The card's own answers (button, text, dismissal) and the
   * expiry (the gate closes the card) need nothing.
   */
  const closeAnsweredCard = (view: ThreadView, event: ServerEvent) =>
    Effect.gen(function* () {
      const input = view.input;
      if (view.state !== "needs_input" || input?.kind !== "question") return;
      if (input.answeredBy !== event.id) return;
      const d = event.data as Partial<ThreadMessageSentData>;
      if (event.source !== "client" && d.answer) return;
      yield* closeCard(input.messageId, event.id, messageContent(d));
    });

  /** Selections already turned into a thread message (boot and live). */
  const answeredSelections = new Set<string>();

  // ── Next steps (docs/agent-threads.md, "Next steps") ────────────────────
  /**
   * The report cards of this server's threads that offer next steps
   * (`prompt.kind: "threadNext"`), by message id: a tap on one sends its
   * label to the thread. Folded from every server's events (the card is
   * posted here, the tap may come through a peer); answered once a
   * ThreadMessageSentEvent names the card as its `messageId`.
   */
  const nextCards = new Map<
    string,
    { threadId: string; labels: ReadonlyArray<string>; deadline: number; answered: boolean }
  >();
  const onNextCardEvent = (e: ServerEvent): void => {
    if (e.type === MessageCreatedEvent.type) {
      const d = e.data as Partial<MessageCreatedData> | null;
      const threadId = (d?.metadata as { threadId?: unknown } | null | undefined)?.threadId;
      if (d?.prompt?.kind !== "threadNext" || typeof threadId !== "string") return;
      if (!threads.has(threadId) || nextCards.has(e.id)) return;
      nextCards.set(e.id, {
        threadId,
        labels: d.prompt.buttons.map((b) => b.label),
        deadline: e.timestamp + d.prompt.timeoutMs,
        answered: false,
      });
      return;
    }
    if (e.type === ThreadMessageSentEvent.type && e.source !== "client") {
      const card = nextCards.get((e.data as Partial<ThreadMessageSentData>).messageId ?? "");
      if (card) card.answered = true;
    }
  };
  for (const e of everything) onNextCardEvent(e);

  /**
   * A tap on a report's next-step button: the label goes to the thread as
   * the main conversation's hand-off, so the run it starts reports back
   * there. The user's own first tap counts, before the card's deadline; a
   * dismissal or the gate closing it says nothing to the thread.
   */
  const onNextStep = (selection: ServerEvent<MessageActionSelectedData>): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const messageId = selection.data?.messageId;
      const card = messageId ? nextCards.get(messageId) : undefined;
      if (!card || !messageId) return false;
      if (selection.source !== "client" || card.answered) return true;
      if (selection.timestamp >= card.deadline) return true;
      const { selected, buttonId } = selection.data;
      const label =
        typeof buttonId === "string" && /^\d+$/.test(buttonId)
          ? card.labels[Number(buttonId)]
          : typeof selected === "string"
            ? card.labels.find((l) => l === selected)
            : undefined;
      if (label === undefined) return true;
      card.answered = true;
      answeredSelections.add(selection.id);
      yield* withCausation(
        selection.id,
        send(card.threadId, label, { from: "main", messageId }),
      ).pipe(Effect.ignore);
      return true;
    });

  /**
   * A press on a thread's question card (or its text field). Read from every
   * server's events: the user may answer through a peer. Only the server
   * that runs the thread has it in its table, so only it resumes it, once.
   * Only the user's own answer counts (`source: "client"`): the gate's
   * "no response" at the deadline, or any server's, does not.
   */
  const onAnswer = (selection: ServerEvent<MessageActionSelectedData>): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (yield* onNextStep(selection)) return;
      if (selection.source !== "client" || answeredSelections.has(selection.id)) return;
      const messageId = selection.data?.messageId;
      const view = [...threads.values()].find(
        (t) =>
          t.state === "needs_input" &&
          t.input?.kind === "question" &&
          t.input.messageId === messageId,
      );
      const input = view?.input;
      if (!view || !input || input.answeredBy) return;
      if (selection.timestamp >= input.expiresAt) return;
      const { selected, buttonId, text } = selection.data;
      const typed = typeof text === "string" ? text.trim() : "";
      const byId =
        typeof buttonId === "string" && /^\d+$/.test(buttonId)
          ? input.options[Number(buttonId)]
          : undefined;
      const byLabel =
        typeof selected === "string" ? input.options.find((o) => o === selected) : undefined;
      let content: string;
      let how: ThreadAnswerHow;
      if (byId !== undefined || byLabel !== undefined) {
        content = (byId ?? byLabel)!;
        how = "button";
      } else if (typed && buttonId === undefined && selected === null) {
        content = typed;
        how = "text";
      } else if (selected === null && buttonId === undefined) {
        content =
          "The user dismissed your question without answering. Go on with your " +
          `assumption (${input.assumption}) and say in your answer that you assumed it.`;
        how = "dismissed";
      } else {
        return;
      }
      answeredSelections.add(selection.id);
      yield* withCausation(
        selection.id,
        send(view.id, content, { answer: { requestId: input.id, how } }),
      ).pipe(Effect.ignore);
    });

  /**
   * A question whose wait passed with no answer: the thread goes on, told
   * to use its assumption and to say it assumed. The gate closes the card.
   */
  const expireDue = (now: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const view of [...threads.values()]) {
        const input = view.input;
        if (view.state !== "needs_input" || input?.kind !== "question") continue;
        if (input.answeredBy || input.expiresAt > now) continue;
        const waited = formatDuration(
          Math.max(60_000, input.expiresAt - (view.endedAt ?? input.expiresAt)),
        );
        yield* withCausation(
          input.id,
          send(
            view.id,
            `No answer came (the question waited ${waited}). Go on with your ` +
              `assumption (${input.assumption}) and say in your answer that you assumed it.`,
            { answer: { requestId: input.id, how: "expired" } },
          ),
        ).pipe(Effect.ignore);
      }
    });

  /** The soonest deadline of a question still waiting, or null. */
  const nextExpiry = (): number | null => {
    let soonest = Infinity;
    for (const view of threads.values()) {
      const input = view.input;
      if (view.state !== "needs_input" || input?.kind !== "question" || input.answeredBy) continue;
      soonest = Math.min(soonest, input.expiresAt);
    }
    return soonest === Infinity ? null : soonest;
  };

  const onEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      const jobEvent = THREAD_JOB_EVENT_TYPES.has(event.type);
      if (seen.has(event.id) || (!THREAD_EVENT_TYPES.has(event.type) && !jobEvent)) return;
      seen.add(event.id);
      applyThreadEvent(threads, event);
      if (jobEvent) {
        // The run ended to wait for its job: the slot is free, and the job
        // may have ended already (its result then answers the wait).
        if (event.type === ThreadJobAwaitedEvent.type) yield* drain;
        return;
      }
      // Follow-ups have their own path (onFollowupEvent, over every server's
      // events); here they only count as the thread's activity.
      if (THREAD_FOLLOWUP_EVENT_TYPES.has(event.type)) return;
      if (event.type === ThreadStartedEvent.type) {
        const started = event as ServerEvent<ThreadStartedData>;
        starts.set(event.id, started);
        if (!done.has(event.id)) done.set(event.id, yield* Deferred.make<ThreadView>());
        // Started for later: it waits for a follow-up's fire or a message.
        if (started.data.deferred === true) return;
        // A call's thread: the call is its run 0, and the call ends it.
        if (started.data.kind === "call") return;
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
        if (view.state === "running") {
          yield* Effect.logInfo(
            `Threads: "${view.title}" is running; message queued (${view.queued.length})`,
          );
          return;
        }
        yield* closeAnsweredCard(view, event);
        yield* drain;
        return;
      }
      if (event.type === ThreadInputRequestedEvent.type) {
        // Its run ended to wait: the slot is free for another, and the
        // expiry timer has a new deadline.
        yield* followupTimer.wake;
        yield* drain;
        return;
      }
      if (event.type === ThreadResumedEvent.type) {
        const resumed = event as ServerEvent<ThreadResumedData>;
        // Handed to a run that goes on: nothing to start.
        if (resumed.data.continued === true) return;
        const started = starts.get(threadId);
        if (!started || threads.get(threadId)?.run !== resumed.data.run) return;
        // A fresh waiter: the last one resolved when the previous run ended.
        // A waiting thread's first run keeps the one made at its start, which
        // someone may already wait on.
        const waiter = done.get(threadId);
        if (!waiter || Deferred.isDoneUnsafe(waiter)) {
          done.set(threadId, yield* Deferred.make<ThreadView>());
        }
        const fiber = yield* Effect.forkIn(run(started, resumed), scope);
        fibers.set(threadId, { run: resumed.data.run, fiber });
        return;
      }
      if (event.type === ThreadCancelRequestedEvent.type) {
        // A live call's thread: Calls hears the same request and hangs up,
        // and the call's end ends the thread (endCall), once.
        const current = threads.get(threadId);
        if (current && isLiveCall(current)) return;
        // Its background jobs die with it, and their end tells it nothing.
        yield* jobRunner.killThread(threadId);
        const fiber = fibers.get(threadId)?.fiber;
        if (fiber) yield* Fiber.interrupt(fiber);
        const state = threads.get(threadId)?.state;
        const pending = threads.get(threadId)?.input;
        // The fiber is gone now, so nothing else can end the thread.
        if (state === "running" || state === "waiting" || state === "needs_input") {
          yield* emitTerminal({
            type: ThreadCancelledEvent.type,
            data: { threadId },
          });
        }
        // It waited for an answer: its question card closes, unanswered.
        if (state === "needs_input" && pending?.kind === "question" && !pending.answeredBy) {
          yield* closeCard(pending.messageId, event.id);
        }
        // A thread that never ran only lives for its follow-ups: cancelling
        // it cancels them. (A running one keeps them: ✕ stops this run.)
        if (state === "waiting") {
          const by = event.source === "client" ? "user" : "main";
          for (const f of [...followups.values()]) {
            if (f.threadId === threadId && f.state === "active") {
              yield* cancelFollowupNow(f.id, by, event.id);
            }
          }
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
      const later = opts.run === "later";
      // A thread for later doesn't run now, so it takes no slot.
      if (!later && running() >= maxThreads) {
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
            ...(later ? { deferred: true } : {}),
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

  const { startCall, endCall } = makeCallThreads({
    events,
    threads,
    takenNames,
    toolNames,
    defaultMaxSteps,
    defaultTimeoutMs,
    onEvent,
    emitTerminal,
  });

  /**
   * Ask a running thread to stop (its follow-ups stay), or end a waiting one
   * (its follow-ups too). A no-op for one that already ended.
   */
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
            ...(opts.from === "main" || opts.from === "schedule" ? { from: opts.from } : {}),
            ...(opts.messageId ? { messageId: opts.messageId } : {}),
            ...(opts.from === "schedule" && opts.followupId
              ? { followupId: opts.followupId }
              : {}),
            ...(opts.answer ? { answer: { ...opts.answer } } : {}),
            ...(opts.jobId ? { jobId: opts.jobId } : {}),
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

  // ── Follow-ups (docs/agent-threads.md, "Follow-ups") ───────────────────
  // Fires the log shows due while the server was down go now, once each.
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(followupSubscription), onFollowupEvent),
  );
  // A cancel request no one answered (it came while this server was down).
  for (const e of everything) {
    if (e.type === ThreadFollowupCancelRequestedEvent.type) yield* onFollowupEvent(e);
  }
  // Jobs the log shows running were cut off by the restart: each ends
  // `unknown`, and its thread is told (never started again behind its back).
  const orphanJobs = yield* jobRunner.finishOrphans;
  if (orphanJobs.length > 0) {
    yield* Effect.logInfo(`Threads: ${orphanJobs.length} job(s) cut off by the restart`);
  }
  // Answers the log shows given to a question while this server was down
  // (or on a peer, replicated since) become the thread's message now.
  for (const e of everything) {
    if (e.type === MessageActionSelectedEvent.type) {
      yield* onAnswer(e as ServerEvent<MessageActionSelectedData>);
    }
  }
  yield* Effect.forkScoped(followupTimer.timer);
  // Answers to a thread's question, from every server (subscribed before
  // the log was read, so none is missed; one seen at boot is skipped).
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(answerSubscription), (e) =>
      e.type === MessageActionSelectedEvent.type
        ? onAnswer(e as ServerEvent<MessageActionSelectedData>)
        : Effect.sync(() => onNextCardEvent(e)),
    ),
  );

  const service: ThreadsApi = {
    spawn,
    startCall,
    endCall,
    cancel,
    send,
    describe,
    wait,
    get: (threadId: string): ThreadView | null => threads.get(threadId) ?? null,
    jobs: (threadId?: string): ReadonlyArray<JobView> =>
      [...jobs.values()].filter((j) => !threadId || j.threadId === threadId),
    workLimitMs,
    tokenLimit,
    scheduleFollowup: followupTimer.scheduleFollowup,
    cancelFollowup: (followupId, by) =>
      Effect.gen(function* () {
        if (!followups.has(followupId)) {
          return yield* Effect.fail(
            new ThreadError({ message: `No follow-up ${followupId}` }),
          );
        }
        return yield* cancelFollowupNow(followupId, by);
      }),
    followups: (threadId?: string) =>
      [...followups.values()].filter((f) => !threadId || f.threadId === threadId),
    getFollowup: (followupId) => followups.get(followupId) ?? null,
    nextFollowupFire,
    fireDueFollowups: followupTimer.fireDue,
    expireDueQuestions: expireDue,
    timeZone,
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
