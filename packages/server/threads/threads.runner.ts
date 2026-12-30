import { Context, Effect, type Fiber, Stream } from "effect";
import {
  CallEndedEvent,
  MessageCreatedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInputRequestedEvent,
  ThreadJobAwaitedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStepEvent,
  THREAD_EVENT_TYPES,
  type CallEndedData,
  type ThreadCompletedData,
  type MessageCreatedData,
  type ThreadFailedData,
  type ThreadInputRequestedData,
  type ThreadJobAwaitedData,
  type ThreadLimit,
  type ThreadRunTokens,
  type ThreadMessageSentData,
  type ThreadModel,
  type ThreadResumedData,
  type ThreadStartedData,
  type ThreadStepData,
} from "@laika/shared/events";
import type { Agent, AgentStep } from "../core/agent.service";
import type { Assets } from "../core/assets.service";
import { endRun, type AgentTool } from "../core/agent.tool";
import {
  DEFAULT_THREAD_QUESTION_TIMEOUT_MS,
  threadQuestionPrompt,
} from "@laika/shared/message.prompt";
import type { MessageCard } from "@laika/shared/message.card";
import { uuidv7 } from "@laika/shared/uuid-v7";
import type { LanguageModels } from "../core/language-model.service";
import type { AiMessage, AiUsage } from "../core/language-model.types";
import type { EventLog } from "../events/events.log";
import type { Events, ServerEvent } from "../events/events.service";
import { skillSystemPrompt } from "../plugins/plugin-docs";
import { makeToolbox, type ToolboxSource } from "../plugins/plugins.toolbox";
import { isWaitingForApproval, withToolOrigin, type WaitingForApproval } from "../actions/actions.gate";
import type { SkillRegistry } from "../plugins/plugins.registry";
import { withCausation } from "../runtime/runtime.causation";
import { ThreadError } from "../runtime/runtime.errors";
import { readCallTranscript, withCallTranscript } from "./threads.calls";
import { encode, messageTurnText, threadConversation, type ThreadTurn } from "./threads.conversation";
import {
  messageContent,
  messageFrom,
  tokensUsed,
  truncate,
  type ThreadView,
} from "./threads.fold";
import { jobResultText, type JobView, type StartJobInput } from "./threads.jobs";
import type { SkillDoc } from "../plugins/plugin-docs";
import {
  followupHeader,
  FOLLOWUP_ROUNDS_KEPT,
  formatDuration,
  nowLine,
  type FollowupFires,
  type FollowupView,
} from "./threads.followups";
import type { makeFollowupTimer } from "./threads.followup-timer";
import { runSystemPrompt } from "./threads.prompts";
import { JOB_TOOL_NAMES, makeThreadRunTools, type AskUserInput } from "./threads.tools";

/**
 * The runner: one run of a thread. It rebuilds the thread's conversation from
 * the log, builds the toolbox on the run's own context, runs `Agent.run`, logs
 * a ThreadStepEvent per round and the terminal event at the end.
 */

/** Longest tool result kept on a ThreadStepEvent; the thread saw it whole. */
const MAX_STEP_RESULT_CHARS = 2_000;

/** How many skills the thread sees up front; find_skills has the rest. */
const SKILL_INDEX_SIZE = 5;

/** How long the last, tool-less answer of a thread stopped at its limit may take. */
const WRAP_UP_TIMEOUT_MS = 2 * 60_000;

/** How a message handed to a run between two steps is headed. */
export const MID_RUN_HEADER = "[A message that came while you were working]";

/** "4 hours", or the duration as the follow-ups write it when not whole hours. */
const hoursText = (ms: number): string => {
  const hours = ms / 3_600_000;
  return Number.isInteger(hours) ? `${hours} hour${hours === 1 ? "" : "s"}` : formatDuration(ms);
};

/** The question a thread asks at its work limit. */
export const workLimitQuestion = (allowedMs: number): string =>
  `I have used my ${hoursText(allowedMs)}; continue?`;

/** The question a thread asks at its token limit. */
export const tokenLimitQuestion = (allowed: number): string =>
  `I have used my token budget (${allowed.toLocaleString("en-US")} tokens); continue?`;

/** The question a thread asks when `limit` ran out at `allowed`. */
export const limitQuestion = (limit: ThreadLimit, allowed: number): string =>
  limit === "work" ? workLimitQuestion(allowed) : tokenLimitQuestion(allowed);

/**
 * What a thread may spend over all its runs before it asks to go on: work
 * time (ms) and tokens. 0 turns a budget off. Each Continue grants as much
 * again of the one that ran out.
 */
export interface ThreadLimits {
  readonly workMs: number;
  readonly tokens: number;
}

/** One budget of a thread now: how much it may spend, how much is left. */
export interface ThreadBudget {
  readonly limit: ThreadLimit;
  readonly allowed: number;
  readonly left: number;
}

/** The thread's budgets that are on, work time first. */
export const threadBudgets = (
  view: ThreadView | undefined,
  limits: ThreadLimits,
): ReadonlyArray<ThreadBudget> => {
  const budget = (
    limit: ThreadLimit,
    size: number,
    grants: number,
    spent: number,
  ): ThreadBudget[] => {
    if (!(size > 0)) return [];
    const allowed = size * (1 + grants);
    return [{ limit, allowed, left: allowed - spent }];
  };
  return [
    ...budget("work", limits.workMs, view?.workGrants ?? 0, view?.workMs ?? 0),
    ...budget("tokens", limits.tokens, view?.tokenGrants ?? 0, view ? tokensUsed(view) : 0),
  ];
};

/** A run's usage as its end event carries it; absent when it spent none known. */
const runTokens = (usage: AiUsage | undefined): { tokens?: ThreadRunTokens } =>
  usage && usage.inputTokens + usage.outputTokens > 0
    ? { tokens: { input: usage.inputTokens, output: usage.outputTokens } }
    : {};

/**
 * The model a run uses: a run woken only by follow-ups takes `fast` (it is
 * cheap, and it may run every few minutes), unless the thread was given a
 * model of its own (`fast` or `smart`, not `default`).
 */
export const runModel = (model: ThreadModel, scheduledRun: boolean): ThreadModel =>
  scheduledRun && model === "default" ? "fast" : model;


type FollowupTimer = ReturnType<typeof makeFollowupTimer>;

/** What the runner needs from the Threads service. */
export interface RunnerDeps {
  readonly events: Events["Service"];
  readonly log: EventLog["Service"];
  readonly agent: Agent["Service"];
  readonly models: LanguageModels["Service"];
  readonly registry: SkillRegistry["Service"];
  readonly assets: Assets["Service"];
  readonly timeZone: string;
  readonly threads: ReadonlyMap<string, ThreadView>;
  readonly followups: ReadonlyMap<string, FollowupView>;
  readonly fires: FollowupFires;
  /** Each thread's current run fiber; a run drops its own when it ends. */
  readonly fibers: Map<string, { run: number; fiber: Fiber.Fiber<void> }>;
  /** Log a terminal event (or a ThreadInputRequestedEvent) and apply it at once. */
  readonly emitTerminal: (input: {
    type: string;
    data: unknown;
    id?: string;
  }) => Effect.Effect<void>;
  /**
   * Hand the run the messages queued since it started, between two of its
   * steps: logs a `continued` ThreadResumedEvent and returns the run's new
   * number and those messages, or null when nothing is queued.
   */
  readonly takeMidRun: (
    threadId: string,
    run: number,
  ) => Effect.Effect<{ run: number; messageIds: ReadonlyArray<string> } | null>;
  /** The thread's background jobs (threads.jobs.ts). */
  readonly jobs: {
    readonly start: (
      threadId: string,
      run: number,
      doc: SkillDoc,
      input: StartJobInput,
    ) => Effect.Effect<JobView, ThreadError>;
    readonly get: (jobId: string) => JobView | undefined;
  };
  /** What a thread may spend over all its runs before it asks to go on. */
  readonly limits: ThreadLimits;
  /** What a run's own follow-up tools call. */
  readonly followupTools: Pick<
    FollowupTimer,
    "stopFromThread" | "scheduleFromThread" | "ownFollowups" | "cancelFromThread"
  >;
}

export const makeRunner = (deps: RunnerDeps) => {
  const { events, log, agent, models, registry, assets, timeZone, threads, followups, fires } =
    deps;
  const { fibers, emitTerminal, takeMidRun, jobs, limits } = deps;
  const { stopFromThread, scheduleFromThread, ownFollowups, cancelFromThread } =
    deps.followupTools;

  // ── The toolbox: what the main thread has, so what a thread may get. ─────
  // The instruction-skill tools and the tools code plugins share
  // (plugins/plugins.toolbox.ts). A thread gets a fresh set, so
  // `run_script`'s "load the skill first" rule holds per run. It is built on
  // the run's own context, not the boot one, so an event a tool emits has
  // the run as its cause.
  const toolboxOn = (context: Context.Context<never>): ToolboxSource => ({
    docs: registry.docs.filter((d) => d.available),
    search: registry.searchDocs(context),
    pluginTools: registry.pluginTools,
    ctxFor: (plugin) => registry.buildBaseContext(plugin, context),
  });
  const freshTools = (
    only: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<AgentTool>> =>
    Effect.map(Effect.context<never>(), (context) => makeToolbox(toolboxOn(context), only));

  /**
   * The thread's conversation up to and including the run `resumed` starts,
   * from the log: its events from the start on, plus any message that sorts
   * before it (a client clock behind the server's).
   */
  const conversationOf = (
    started: ServerEvent<ThreadStartedData>,
  ): Effect.Effect<{
    turns: ThreadTurn[];
    messages: Map<string, ServerEvent>;
    /** A call thread's `call_ended`, when logged. */
    callEnded?: CallEndedData;
  }> =>
    Effect.gen(function* () {
      const threadId = started.id;
      const later = yield* Stream.runCollect(log.streamFrom(threadId)).pipe(
        Effect.orDie,
      );
      const own: ServerEvent[] = [started];
      const sent = new Map<string, ServerEvent>();
      const callId = started.data.kind === "call" ? started.data.callId : undefined;
      let callEnded: CallEndedData | undefined;
      for (const e of later as Iterable<ServerEvent>) {
        if (callId && e.type === CallEndedEvent.type) {
          const d = e.data as CallEndedData;
          if (d.callId === callId) callEnded = d;
          continue;
        }
        if (!THREAD_EVENT_TYPES.has(e.type) && e.type !== ThreadJobAwaitedEvent.type) continue;
        if ((e.data as { threadId?: string } | null)?.threadId !== threadId) continue;
        if (e.type === ThreadMessageSentEvent.type) {
          sent.set(e.id, e);
        } else {
          own.push(e);
        }
      }
      for (const e of own) {
        if (e.type !== ThreadResumedEvent.type) continue;
        for (const id of (e.data as ThreadResumedData).messageIds) {
          if (sent.has(id)) continue;
          const found = yield* log.getById(id).pipe(Effect.orDie);
          if (found) sent.set(id, found);
        }
      }
      const messages = new Map<string, string>();
      const scheduled = new Set<string>();
      for (const [id, e] of sent) {
        messages.set(id, turnText(e));
        if (messageFrom(e) === "schedule") scheduled.add(id);
      }
      return {
        turns: threadConversation(own, messages, {
          rounds: { scheduled, keep: FOLLOWUP_ROUNDS_KEPT, timeZone },
        }),
        messages: sent,
        ...(callEnded ? { callEnded } : {}),
      };
    });


  /**
   * A message as the thread's model reads it: a follow-up's fire comes with
   * its header (which follow-up, fire n, interval, who reads the answer).
   */
  const turnText = (e: ServerEvent): string => {
    if (messageFrom(e) !== "schedule") return messageTurnText(e);
    const d = e.data as ThreadMessageSentData;
    const f = d.followupId ? followups.get(d.followupId) : undefined;
    const fire = d.messageId ? fires.get(d.messageId) : undefined;
    const header = f
      ? followupHeader(f, fire?.n ?? f.fired, timeZone)
      : "[A follow-up fired.]";
    return `${header}\n${messageContent(d)}`;
  };

  /** `notify_user`: an assistant line in the main chat, headed `#name`. */
  const notifyUser = (
    threadId: string,
    text: string,
    followupId: string | undefined,
  ): Effect.Effect<{ posted: true }, ThreadError> =>
    Effect.gen(function* () {
      const body = text.trim();
      if (!body) return yield* Effect.fail(new ThreadError({ message: "Nothing to say." }));
      const name = threads.get(threadId)?.name ?? "thread";
      yield* events
        .emit({
          type: MessageCreatedEvent.type,
          data: {
            content: `#${name} ${body}`,
            role: "assistant",
            type: "text",
            metadata: { threadId, ...(followupId ? { followupId } : {}) },
          },
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not post the message", cause }),
          ),
        );
      return { posted: true as const };
    });

  /**
   * The question card of `ask_user`, in the main chat: caused by the
   * request, under the id the request names. A card (`capturesComposer:
   * false`): its buttons, or the text field, answer it; typing in the chat
   * does not.
   */
  const postQuestion = (
    threadId: string,
    requestId: string,
    messageId: string,
    ask: AskUserInput,
    waitMs: number,
  ) =>
    Effect.gen(function* () {
      const name = threads.get(threadId)?.name ?? "thread";
      const card: MessageCard = {
        title: `#${name}`,
        icon: "🧵",
        subtitle: "needs your answer",
        tone: "info",
        body: [{ kind: "text", markdown: ask.question }],
      };
      yield* events.emit({
        id: messageId,
        type: MessageCreatedEvent.type,
        causationId: requestId,
        data: {
          content: `#${name} asks: ${ask.question}`,
          role: "assistant",
          type: "text",
          metadata: { card, threadId, threadInputId: requestId },
          prompt: threadQuestionPrompt(ask.options, waitMs),
        } satisfies MessageCreatedData,
      });
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(`Threads: could not post the question of ${threadId}: ${String(cause)}`),
      ),
      Effect.ignore,
    );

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
    const startRun = resumed?.data.run ?? 0;
    // Messages handed over between two steps renumber the run (a
    // `continued` resume); its steps and its end carry the new number.
    let runNo = startRun;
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
    // A run that posted with notify_user has told the user already: its end
    // gets no main-thread turn (§13), so the news is not posted twice.
    let notified = false;
    const notifiedFlag = () => (notified ? { notified: true } : {});
    // What this run stops to wait for: its ask_user, or a call parked for
    // the user's approval. The first of each counts.
    let asked: AskUserInput | null = null;
    let parked: WaitingForApproval | null = null;
    // The job this run ended to wait for (`wait_for_job`).
    let awaiting: { jobId: string; handoff: string } | null = null;
    // What the thread offers to do next (`offer_next_steps`).
    let nextSteps: ReadonlyArray<string> | null = null;
    // Skills loaded in this run: `start_job`, like `run_script`, runs only
    // their scripts.
    const loaded = new Set<string>();
    const tracksLoads = (tool: AgentTool): AgentTool =>
      tool.name !== "load_skill"
        ? tool
        : {
            ...tool,
            execute: (args) =>
              tool.execute(args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    const name = (args as { name?: unknown } | null)?.name;
                    if (typeof name === "string") loaded.add(name);
                  }),
                ),
              ),
          };
    /** Messages queued since the run started, for its next step. */
    const moreInput = (): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        const took = yield* takeMidRun(threadId, runNo);
        if (!took) return [];
        const entry = fibers.get(threadId);
        if (entry && entry.run === runNo) fibers.set(threadId, { run: took.run, fiber: entry.fiber });
        runNo = took.run;
        const texts: string[] = [];
        for (const id of took.messageIds) {
          const e = yield* log.getById(id).pipe(Effect.orElseSucceed(() => null));
          const text = e ? turnText(e) : "";
          if (text) texts.push(`${MID_RUN_HEADER}\n${text}`);
        }
        return texts;
      });
    /** A tool whose call parked for approval ends the run, waiting on it. */
    const endsWhenParked = (tool: AgentTool): AgentTool => ({
      ...tool,
      execute: (args) =>
        tool.execute(args).pipe(
          Effect.map((out) => {
            if (!isWaitingForApproval(out)) return out;
            if (!parked) parked = out;
            return endRun(out);
          }),
        ),
    });

    return Effect.gen(function* () {
      // The thread's budgets over every run: work time (THREAD_WORK_LIMIT_MS,
      // waiting not counted) and tokens (THREAD_TOKEN_LIMIT). A run past one
      // asks whether to go on; one the user told to stop gives a last answer
      // without tools.
      const view = threads.get(threadId);
      const wrapUp = view?.limitAnswer === "stop";
      const budgets = threadBudgets(view, limits);
      const spentOut = budgets.find((b) => b.left <= 0);
      if (!wrapUp && spentOut) {
        yield* requestLimit(threadId, runNo, spentOut, "", undefined);
        return;
      }
      const work = budgets.find((b) => b.limit === "work");
      const tokenBudget = budgets.find((b) => b.limit === "tokens");
      // The run's own cap, or the work time left when that is less.
      const capped = !wrapUp && work !== undefined && work.left < d.budget.timeoutMs;
      const tools = wrapUp ? [] : (yield* freshTools(d.tools)).map(tracksLoads);
      const ranked = yield* registry.rankDocs(`${d.title}: ${d.goal}`);
      // Run 0's user turn is the goal; a resumed run's is the last user turn
      // of the rebuilt conversation, and everything before it is history.
      const rebuilt = resumed ? yield* conversationOf(started) : null;
      // A call's thread, run after the call: the call's transcript, while
      // its asset lasts, goes with the call's own turn (never into the log).
      const transcript =
        rebuilt && d.kind === "call" ? yield* readCallTranscript(assets, rebuilt.callEnded) : null;
      const turns = withCallTranscript(rebuilt?.turns ?? [], transcript);
      // A run woken only by follow-ups: its own preamble, the fast model
      // unless the thread asked for one, and the follow-up for its tools.
      const taken = (resumed?.data.messageIds ?? [])
        .map((id) => rebuilt?.messages.get(id))
        .filter((e): e is ServerEvent => !!e);
      const scheduledRun =
        taken.length > 0 && taken.every((e) => messageFrom(e) === "schedule");
      const firedBy = [...taken]
        .reverse()
        .map((e) => (e.data as ThreadMessageSentData).followupId)
        .find((id): id is string => !!id);
      // Run 0 of a thread started for later: its real first run, on the
      // thread's own model, reading the brief and what woke it.
      const firstRun = runNo === 0;
      const system = runSystemPrompt({
        now: nowLine(Date.now(), timeZone),
        resumed: !!resumed,
        firstRun,
        scheduledRun,
        reportsToMain: resumed?.data.reportsToMain === true,
        quiet: resumed?.data.quiet === true,
        answered: typeof resumed?.data.answers === "string",
        wrapUp,
        ...(wrapUp && view?.limitHit ? { wrapUpLimit: view.limitHit } : {}),
        jobs: tools.some((t) => t.name === "run_script"),
        skills: tools.some((t) => t.name === "load_skill")
          ? skillSystemPrompt({ index: ranked.slice(0, SKILL_INDEX_SIZE) })
          : "",
      });
      const model = runModel(d.model, scheduledRun && !firstRun);
      const runTools = makeThreadRunTools({
        ask: (input) =>
          Effect.gen(function* () {
            if (asked) {
              return yield* Effect.fail(
                new ThreadError({ message: "You already asked in this run: one question at a time." }),
              );
            }
            asked = input;
            return endRun({
              status: "asked",
              note: "Your question is posted. This run ends now; you run again with the answer.",
            });
          }),
        notify: (text) =>
          notifyUser(threadId, text, firedBy).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                notified = true;
              }),
            ),
          ),
        stop: (id) => stopFromThread(threadId, id ?? firedBy),
        schedule: (input) => scheduleFromThread(threadId, input),
        list: () => ownFollowups(threadId),
        cancel: (id) => cancelFromThread(threadId, id),
        startJob: (input) =>
          Effect.gen(function* () {
            const doc = registry.docs.find((x) => x.name === input.skill);
            if (!doc || !doc.available) {
              return yield* Effect.fail(
                new ThreadError({ message: `No skill named "${input.skill}" here. Use find_skills.` }),
              );
            }
            if (!loaded.has(doc.name)) {
              return yield* Effect.fail(
                new ThreadError({ message: `Load ${doc.name} with load_skill first.` }),
              );
            }
            const job = yield* jobs.start(threadId, runNo, doc, input);
            return {
              jobId: job.id,
              status: "running",
              outputPath: job.outputPath,
              filesDir: job.filesDir,
              limit: formatDuration(job.timeoutMs),
              note:
                "It runs in the background. Call wait_for_job to end this run until it " +
                "ends (that costs nothing while it runs), or go on with other work: its " +
                "result comes to you as a message either way.",
            };
          }),
        waitJob: (jobId, handoff) =>
          Effect.gen(function* () {
            const job = jobs.get(jobId);
            if (!job || job.threadId !== threadId) {
              return yield* Effect.fail(new ThreadError({ message: `No job ${jobId} of this thread.` }));
            }
            if (job.state === "finished" && job.finished) {
              return {
                status: "finished",
                result: jobResultText(job, job.finished),
                note: "It had ended already; this is its result. Go on.",
              };
            }
            if (awaiting) {
              return yield* Effect.fail(
                new ThreadError({ message: "This run already waits for a job: one wait per run." }),
              );
            }
            awaiting = { jobId, handoff };
            return endRun({
              status: "waiting",
              note: "This run ends now; you run again with the job's result when it ends.",
            });
          }),
        offerNextSteps: (steps) =>
          Effect.sync(() => {
            nextSteps = steps;
            return {
              offered: steps,
              note: "They show as buttons under your report; a tap sends you that label. Now give your answer.",
            };
          }),
      });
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

      // A call it makes to an `ask` tool is parked as the thread's.
      const result = yield* withToolOrigin(
        { kind: "thread", threadId },
        agent.run({
          goal,
          ...(history.length > 0 ? { history } : {}),
          tools: wrapUp
            ? []
            : [
                ...tools.map(endsWhenParked),
                ...runTools.filter(
                  (t) =>
                    !JOB_TOOL_NAMES.includes(t.name) || tools.some((x) => x.name === "run_script"),
                ),
              ],
          system,
          maxSteps: wrapUp ? 1 : d.budget.maxSteps,
          timeoutMs: wrapUp ? WRAP_UP_TIMEOUT_MS : capped ? work.left : d.budget.timeoutMs,
          ...(wrapUp || !tokenBudget ? {} : { tokenBudget: tokenBudget.left }),
          brief: false,
          languageModel: models.get(model),
          onStep: emitStep,
          ...(wrapUp ? {} : { moreInput }),
        }),
      );
      if (result.stopReason === "needs_input" && (asked || parked || awaiting)) {
        // A question wins; then a job; a parked call's end comes as a message anyway.
        if (!asked && awaiting) {
          const wait: { jobId: string; handoff: string } = awaiting;
          // The job's title and its last line, for the apps' card: no path.
          const job = jobs.get(wait.jobId);
          yield* emitTerminal({
            type: ThreadJobAwaitedEvent.type,
            data: {
              threadId,
              run: runNo,
              jobId: wait.jobId,
              handoff: wait.handoff.trim() || result.answer.trim(),
              ...(job?.title ? { title: job.title } : {}),
              ...(job?.lastLine ? { line: job.lastLine } : {}),
              ...runTokens(result.usage),
            } satisfies ThreadJobAwaitedData,
          });
          return;
        }
        yield* requestInput(threadId, runNo, asked, parked, result.answer, result.usage);
        return;
      }
      // Its time ran out at the work limit, not at the run's own cap, or it
      // spent the tokens it had left: it asks.
      if (capped && result.stopReason === "timeout") {
        yield* requestLimit(threadId, runNo, work, result.answer, result.usage);
        return;
      }
      if (result.stopReason === "token_limit" && tokenBudget) {
        yield* requestLimit(threadId, runNo, tokenBudget, result.answer, result.usage);
        return;
      }
      const offered: ReadonlyArray<string> | null = nextSteps;
      yield* emitTerminal({
        type: ThreadCompletedEvent.type,
        data: {
          threadId,
          answer: result.answer,
          // A run cannot end waiting with nothing to wait for; if it did,
          // it simply ended.
          stopReason:
            result.stopReason === "needs_input" || result.stopReason === "token_limit"
              ? "completed"
              : result.stopReason,
          run: runNo,
          ...notifiedFlag(),
          ...runTokens(result.usage),
          ...(offered && offered.length > 0 && result.stopReason === "completed"
            ? { nextSteps: [...offered] }
            : {}),
        } satisfies ThreadCompletedData,
      });
    }).pipe(
      Effect.catch((err) =>
        emitTerminal({
          type: ThreadFailedEvent.type,
          data: {
            threadId,
            error: err.message,
            run: runNo,
            ...notifiedFlag(),
            ...runTokens("usage" in err ? err.usage : undefined),
          } satisfies ThreadFailedData,
        }),
      ),
      // Cancelling interrupts this fiber; the cancel path logs the
      // ThreadCancelledEvent itself, since a fiber interrupted before it
      // starts never runs a finalizer of its own.
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          const entry = fibers.get(threadId);
          if (entry && (entry.run === runNo || entry.run === startRun)) fibers.delete(threadId);
        }),
      ),
      Effect.withSpan("Thread.run", {
        attributes: {
          "thread.id": threadId,
          "thread.title": d.title,
          "thread.model": d.model,
          "thread.quiet": resumed?.data.quiet === true,
          "thread.run": startRun,
        },
      }),
      // Run 0's events trace back to the start, a resumed run's to its resume
      // (and through it to the user's message).
      (eff) => withCausation(resumed?.id ?? threadId, eff),
    );
  };

  /**
   * The run ended to wait for the user: log the ThreadInputRequestedEvent
   * (applied at once: the thread is `needs_input` before anything else
   * happens) and, for a question, post its card. A question wins over a
   * parked call: that call's end comes to the thread as a message anyway.
   */
  /**
   * The run stopped at one of its budgets: it asks, as `ask_user` does,
   * whether to go on (Continue / Stop), and assumes Stop if no answer comes.
   */
  const requestLimit = (
    threadId: string,
    runNo: number,
    budget: ThreadBudget,
    said: string,
    usage: AiUsage | undefined,
  ): Effect.Effect<void> =>
    requestInput(
      threadId,
      runNo,
      {
        question: limitQuestion(budget.limit, budget.allowed),
        options: ["Continue", "Stop"],
        assumption: "Stop here and report what I have",
        handoff: said.trim(),
      },
      null,
      said,
      usage,
      budget.limit,
    );

  const requestInput = (
    threadId: string,
    runNo: number,
    asked: AskUserInput | null,
    parked: WaitingForApproval | null,
    said: string,
    usage: AiUsage | undefined,
    limit?: ThreadLimit,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = Date.now();
      if (asked) {
        const waitMs = asked.waitMs ?? DEFAULT_THREAD_QUESTION_TIMEOUT_MS;
        // Both ids made now, the request's first: they sort as they are logged.
        const requestId = uuidv7();
        const messageId = uuidv7();
        yield* emitTerminal({
          id: requestId,
          type: ThreadInputRequestedEvent.type,
          data: {
            threadId,
            run: runNo,
            kind: "question",
            question: asked.question,
            options: [...asked.options],
            assumption: asked.assumption,
            handoff: asked.handoff,
            expiresAt: now + waitMs,
            messageId,
            ...(limit ? { limit } : {}),
            ...runTokens(usage),
          } satisfies ThreadInputRequestedData,
        });
        yield* postQuestion(threadId, requestId, messageId, asked, waitMs);
        return;
      }
      const call = parked!;
      yield* emitTerminal({
        type: ThreadInputRequestedEvent.type,
        data: {
          threadId,
          run: runNo,
          kind: "approval",
          question: `Approve ${call.title ?? "a tool call"}?`,
          options: [],
          assumption: "",
          handoff: said.trim(),
          expiresAt: call.expiresAt ?? now,
          messageId: call.messageId ?? "",
          actionId: call.actionId,
          ...runTokens(usage),
        } satisfies ThreadInputRequestedData,
      });
    });

  return { run };
};
