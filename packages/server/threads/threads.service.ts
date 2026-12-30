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
  CallEndedEvent,
  type CallEndedData,
  MessageCreatedEvent,
  ThreadFollowupCancelledEvent,
  ThreadFollowupCancelRequestedEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupScheduledEvent,
  THREAD_FOLLOWUP_EVENT_TYPES,
  type ThreadFollowupBy,
  type ThreadFollowupCancelledData,
  type ThreadFollowupFiredData,
  type ThreadFollowupScheduledData,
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
  type ThreadCompletedData,
  type ThreadDescribedData,
  type ThreadFailedData,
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
import { Assets } from "../core/assets.service";
import { writtenToolCall } from "../core/agent.written-call";
import type { AgentTool } from "../core/agent.tool";
import { LanguageModels } from "../core/language-model.service";
import type { AiMessage } from "../core/language-model.types";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { skillSystemPrompt } from "../plugins/plugin-docs";
import { makeToolbox, toolboxNames, type ToolboxSource } from "../plugins/plugins.toolbox";
import { withToolOrigin } from "../actions/actions.gate";
import { SkillRegistry } from "../plugins/plugins.registry";
import { AppConfig } from "../runtime/runtime.config";
import { withCausation } from "../runtime/runtime.causation";
import { ThreadError } from "../runtime/runtime.errors";
import { ThreadsHandle, type ThreadsApi } from "./threads.handle";
import {
  applyFollowupEvent,
  compactRoundLine,
  foldFollowups,
  followupEnd,
  followupHeader,
  FOLLOWUP_LATE_MS,
  FOLLOWUP_ROUNDS_KEPT,
  MAX_THREAD_FOLLOWUPS,
  nextFire,
  nowLine,
  parseFollowupTimes,
  validateFollowup,
  type FollowupView,
} from "./threads.followups";
import {
  followupSummary,
  makeThreadRunTools,
  THREAD_RUN_TOOL_NAMES,
  type FollowupSummarySource,
  type ThreadFollowupInput,
} from "./threads.tools";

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
  | "waiting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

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
export const isTerminal = (state: ThreadState): boolean =>
  state !== "running" && state !== "waiting";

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

/** One turn of a thread's conversation, as its model sees it. */
export type ThreadTurn = { readonly role: "user" | "assistant"; readonly content: string };

/**
 * A call's thread while the call is on: its run 0 is the call itself, so no
 * agent fiber, no slot under THREADS_MAX, and a cancel is the call's to end.
 */
export const isLiveCall = (view: ThreadView): boolean =>
  view.kind === "call" && view.run === 0 && view.state === "running";

/** How much of a call's transcript a later run reads: the end of it. */
const MAX_CALL_TRANSCRIPT_CHARS = 40_000;

/**
 * A call's transcript asset (`EndedCall` as JSON) as lines a thread's model
 * reads, `[m:ss] User: …`. Null when it holds no turns. The end is kept
 * when it is too long.
 */
export const callTranscriptText = (raw: unknown): string | null => {
  const turns = (raw as { transcript?: unknown } | null)?.transcript;
  if (!Array.isArray(turns)) return null;
  const lines: string[] = [];
  for (const t of turns as Array<{ speaker?: unknown; text?: unknown; atSec?: unknown }>) {
    if (typeof t?.text !== "string" || !t.text.trim()) continue;
    const sec = typeof t.atSec === "number" ? Math.max(0, Math.floor(t.atSec)) : 0;
    const at = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    lines.push(`[${at}] ${t.speaker === "assistant" ? "You" : "User"}: ${t.text.trim()}`);
  }
  if (lines.length === 0) return null;
  const text = lines.join("\n");
  return text.length <= MAX_CALL_TRANSCRIPT_CHARS
    ? text
    : `[the start of the call is cut]\n${text.slice(-MAX_CALL_TRANSCRIPT_CHARS)}`;
};

/**
 * A call thread's conversation with the call's transcript in its first turn
 * (the call's own), for one run. The turns as they are without one.
 */
export const withCallTranscript = (
  turns: ThreadTurn[],
  transcript: string | null,
): ThreadTurn[] => {
  const first = turns[0];
  if (!transcript || first?.role !== "user") return turns;
  return [
    {
      role: "user",
      content: `${first.content}\n\nThe call's transcript (\"You\" is you, on the call):\n${transcript}`,
    },
    ...turns.slice(1),
  ];
};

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
 * Past tool calls are not replayed as calls. Structured ones would be
 * refused without their provider's continuation token (Gemini's thought
 * signature), and calls written as text get imitated: a model wrote
 * `[called schedule_followup{…}]` as its answer and nothing ran. So an
 * assistant turn holds only what the model said, and the earlier runs' tool
 * activity goes, in prose, in one labelled block at the head of the last
 * user turn ({@link toolActivityBlock}). A step whose text was itself a
 * written call is replayed as a note that nothing ran.
 */
export interface ConversationOptions {
  /**
   * The context cap for follow-ups: a run all of whose messages are in
   * `scheduled` (follow-up fires) is a round. The newest `keep` rounds stay
   * whole; each older one becomes one line (its time and answer, clipped),
   * gathered onto the turn before them. The last run always stays whole.
   */
  readonly rounds?: {
    readonly scheduled: ReadonlySet<string>;
    readonly keep: number;
    readonly timeZone: string;
  };
}

/** One run's turns, for the follow-up context cap. */
interface RunSpan {
  readonly first: number;
  readonly scheduled: boolean;
  readonly at: number;
  answer: string;
  /** Its tool calls, one prose line each ({@link toolActivityLine}). */
  readonly tools: string[];
}

/** A tool call's args as prose: `machine: box-1, pane: %3`. */
const proseArgs = (args: unknown): string => {
  if (args === null || args === undefined) return "";
  if (typeof args !== "object" || Array.isArray(args)) return encode(args);
  return Object.entries(args as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${encode(v)}`)
    .join(", ");
};

/**
 * One earlier tool call, in prose, never in a call syntax a model could
 * copy: "`search` (q: nas) returned: 3 hits".
 */
export const toolActivityLine = (call: ThreadStepData["toolCalls"][number]): string => {
  const args = proseArgs(call.args);
  const head = `\`${call.name}\`${args ? ` (${args})` : ""}`;
  return call.error !== undefined
    ? `- ${head} failed: ${call.error}`
    : `- ${head} returned: ${call.result ?? ""}`;
};

/** The label of the earlier runs' tool activity in the last user turn. */
export const TOOL_ACTIVITY_LABEL =
  "What earlier runs found (these tool calls already ran; results may be cut " +
  "short; to run one again, call the tool):";

/** The labelled block of earlier tool activity, by run; "" when none. */
const toolActivityBlock = (runs: ReadonlyArray<{ run: number; tools: string[] }>): string => {
  const withTools = runs.filter((r) => r.tools.length > 0);
  if (withTools.length === 0) return "";
  return [
    TOOL_ACTIVITY_LABEL,
    ...withTools.map((r) => `Run ${r.run + 1}:\n${r.tools.join("\n")}`),
  ].join("\n");
};

/** How a step that wrote a call as text is replayed: no call to copy. */
const WRITTEN_CALL_REPLAY = "(Here I wrote a tool call as text instead of making it; nothing ran.)";

export const threadConversation = (
  events: ReadonlyArray<ServerEvent>,
  messages: ReadonlyMap<string, string>,
  opts: ConversationOptions = {},
): ThreadTurn[] => {
  const turns: ThreadTurn[] = [];
  const spans: RunSpan[] = [];
  let lines: string[] = [];
  let lastText: string | undefined;
  // What counts as a written call: the thread's tools and its own.
  let toolNames: ReadonlyArray<string> = THREAD_RUN_TOOL_NAMES;
  // Spawned for later and not run yet: its first run's messages join the
  // brief (one user turn), and a cancel then is no stopped run.
  let waiting = false;
  const closeRun = () => {
    const ran = spans[spans.length - 1]?.tools.length ?? 0;
    if (lines.length === 0 && ran > 0 && turns[turns.length - 1]?.role === "user") {
      lines.push("(I used tools; what they returned is listed with the last message.)");
    }
    if (lines.length > 0) turns.push({ role: "assistant", content: lines.join("\n\n") });
    const span = spans[spans.length - 1];
    if (span && !span.answer) span.answer = lastText ?? "";
    lines = [];
    lastText = undefined;
  };
  const answered = (text: string) => {
    const span = spans[spans.length - 1];
    if (span) span.answer = text;
  };
  for (const event of events) {
    switch (event.type) {
      case ThreadStartedEvent.type: {
        const d = event.data as ThreadStartedData;
        waiting = d.deferred === true;
        toolNames = [...(d.tools ?? []), ...THREAD_RUN_TOOL_NAMES];
        spans.push({
          first: turns.length,
          scheduled: false,
          at: event.timestamp,
          answer: "",
          tools: [],
        });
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
        const prev = turns[turns.length - 1];
        if (waiting && prev?.role === "user") {
          // A thread started for later: run 0 reads the brief and what woke
          // it as one turn, and that run belongs with the brief (never cut).
          waiting = false;
          if (said.length > 0) {
            turns[turns.length - 1] = {
              role: "user",
              content: `${prev.content}\n\n${said.join("\n\n")}`,
            };
          }
          break;
        }
        waiting = false;
        const scheduled = opts.rounds?.scheduled;
        spans.push({
          first: turns.length,
          scheduled:
            !!scheduled &&
            d.messageIds.length > 0 &&
            d.messageIds.every((id) => scheduled.has(id)),
          at: event.timestamp,
          answer: "",
          tools: [],
        });
        turns.push({ role: "user", content: said.join("\n\n") || "(empty message)" });
        break;
      }
      case ThreadStepEvent.type: {
        const d = event.data as ThreadStepData;
        if (d.assistantText) {
          if (d.toolCalls.length === 0 && writtenToolCall(d.assistantText, toolNames)) {
            lines.push(WRITTEN_CALL_REPLAY);
          } else {
            lines.push(d.assistantText);
            lastText = d.assistantText;
          }
        }
        const span = spans[spans.length - 1];
        for (const c of d.toolCalls) span?.tools.push(toolActivityLine(c));
        break;
      }
      case ThreadCompletedEvent.type: {
        const answer = (event.data as { answer: string }).answer;
        if (answer && answer !== lastText) lines.push(answer);
        if (answer) answered(answer);
        closeRun();
        break;
      }
      case ThreadFailedEvent.type:
        lines.push(`[this run failed: ${(event.data as { error: string }).error}]`);
        answered(`failed: ${(event.data as { error: string }).error}`);
        closeRun();
        break;
      case ThreadCancelledEvent.type:
        lines.push(
          waiting
            ? "[cancelled before it ever ran]"
            : "[this run was stopped by the user]",
        );
        waiting = false;
        closeRun();
        break;
      case ThreadInterruptedEvent.type:
        lines.push("[this run was cut off by a server restart]");
        closeRun();
        break;
    }
  }
  closeRun();
  const kept = opts.rounds ? capRounds(turns, spans, opts.rounds) : { turns, cut: new Set<RunSpan>() };
  return withToolActivity(
    kept.turns,
    spans.map((s, run) => ({ run, tools: kept.cut.has(s) ? [] : s.tools })),
  );
};

/**
 * The earlier runs' tool activity, as one labelled block at the head of the
 * last user turn (the message being answered). With no user turn last (a run
 * still going), the turns are as they are.
 */
const withToolActivity = (
  turns: ThreadTurn[],
  runs: ReadonlyArray<{ run: number; tools: string[] }>,
): ThreadTurn[] => {
  const last = turns[turns.length - 1];
  if (last?.role !== "user") return turns;
  // The last run is the one being answered: it has not called anything yet.
  const block = toolActivityBlock(runs.slice(0, -1));
  if (!block) return turns;
  return [
    ...turns.slice(0, -1),
    { role: "user", content: `${block}\n\nThe new message:\n${last.content}` },
  ];
};

/** The follow-up context cap (see {@link ConversationOptions.rounds}). */
const capRounds = (
  turns: ThreadTurn[],
  spans: ReadonlyArray<RunSpan>,
  rounds: NonNullable<ConversationOptions["rounds"]>,
): { turns: ThreadTurn[]; cut: ReadonlySet<RunSpan> } => {
  // The last run is the one being answered: never cut.
  const candidates = spans.slice(0, -1).filter((s) => s.scheduled);
  const cut = new Set(candidates.slice(0, Math.max(0, candidates.length - rounds.keep)));
  if (cut.size === 0) return { turns, cut };
  const out: ThreadTurn[] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    const block = `[Earlier follow-up rounds, one line each (when: your answer):\n${pending.join("\n")}]`;
    const prev = out[out.length - 1];
    if (prev) out[out.length - 1] = { ...prev, content: `${prev.content}\n\n${block}` };
    else out.push({ role: "user", content: block });
    pending = [];
  };
  spans.forEach((span, i) => {
    const end = i + 1 < spans.length ? spans[i + 1]!.first : turns.length;
    if (cut.has(span)) {
      pending.push(compactRoundLine(span.at, span.answer, rounds.timeZone));
      return;
    }
    flush();
    out.push(...turns.slice(span.first, end));
  });
  flush();
  return { turns: out, cut };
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
  /**
   * `later`: the thread is created `waiting` and does not run; a follow-up's
   * fire or a message starts its first run. Default `now`.
   */
  readonly run?: "now" | "later";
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
  so far. What your tools returned in earlier runs is listed, in prose, at
  the head of the last message (results may be cut short). Now the user is
  writing to you straight, in this thread, and your answer is shown to them
  here, not to the main conversation.

  Answer their last message. Call your tools again when you need fresh or
  complete results. Be complete and specific, no preamble.
`;

const MAIN_FOLLOW_UP_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. The conversation
  above is your earlier work in this thread. What your tools returned in
  earlier runs is listed, in prose, at the head of the last message (results
  may be cut short). Now Laika's main conversation hands you more: the last
  message. Your answer goes back to the main conversation, which decides
  what to tell the user.

  Do what the last message asks, building on what you already did. Call your
  tools again when you need fresh or complete results. Then answer with what
  you found: complete and specific, no preamble.
`;

const FIRST_SCHEDULED_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. Laika's main
  conversation set you up earlier with the task above, for a later time, and
  you have not run yet. Now a follow-up woke you: the last part says which
  one and what to do. Do the task with your tools. Keep the answer short and
  specific. When the job is done and there is nothing left to watch, call
  stop_followup.
`;

const SCHEDULED_PREAMBLE = `
  You are a worker thread of Laika, a personal assistant. The conversation
  above is your earlier work in this thread. What your tools returned in
  earlier runs is listed, in prose, at the head of the last message (results
  may be cut short). Now a follow-up you were given woke you: the last
  message says which one and what to do. Do it with your tools. Keep the
  answer short: a line or two on what you found. When the job is done and
  there is nothing left to watch, call stop_followup.
`;

/** A follow-up run's line on who reads its answer (§13). */
const QUIET_RUN_NOTE = `
  This run is quiet: nobody reads your answer. To tell the user something,
  call notify_user; otherwise say nothing to them.
`;
const LOUD_RUN_NOTE = `
  Your answer reaches the user anyway, through the main conversation: put
  what they should know in it, and do not call notify_user (that is for
  quiet runs; calling it here makes your answer go unsent).
`;

/** Every run's system prompt ends with this: its own follow-up tools. */
const OWN_FOLLOWUPS_NOTE = `
  You can schedule your own later checks: schedule_followup (at a time, in a
  while, or every few minutes; at most ${MAX_THREAD_FOLLOWUPS} active at once),
  list_followups and cancel_followup act on this thread's follow-ups only.
  Schedule one only when the message asks for it ("check again in 5 min") or
  your task says to, and say the time(s) in your answer as local times on a
  24 h clock, like "I'll check again at 23:25"; work them out from the
  current time above. Always make a tool call through the tool-calling
  interface: a call written out in your text does nothing.
`;

/**
 * The model a run uses: a run woken only by follow-ups takes `fast` (it is
 * cheap, and it may run every few minutes), unless the thread was given a
 * model of its own (`fast` or `smart`, not `default`).
 */
export const runModel = (model: ThreadModel, scheduledRun: boolean): ThreadModel =>
  scheduledRun && model === "default" ? "fast" : model;

/** Options for writing to a thread (`ThreadsApi.send`). */
export interface StartCallOptions {
  readonly callId: string;
  /** The call mode's id, `<plugin>__<mode>`: the thread's parent is `call:<it>`. */
  readonly mode: string;
  /** The mode's title: the thread's title and, made into one, its `#name`. */
  readonly title: string;
}

/** How a call ended, for its thread: one plain line, or why it failed. */
export type CallThreadOutcome =
  | { readonly ok: true; readonly answer: string }
  | { readonly ok: false; readonly error: string };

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
}

/** What `ThreadsApi.scheduleFollowup` takes: the event's numbers. */
export interface ScheduleFollowupOptions {
  readonly threadId: string;
  readonly message: string;
  readonly at: number;
  readonly everyMs?: number;
  readonly until?: number;
  readonly maxRuns?: number;
  readonly quiet: boolean;
  readonly by: ThreadFollowupBy;
}

/** How many skills the thread sees up front; find_skills has the rest. */
const SKILL_INDEX_SIZE = 5;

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
  // The user's time zone: follow-up times they say ("at 23:20") are in it.
  const timeZone = yield* Config.withDefault(Config.String("TZ"), "UTC");
  const handle = yield* ThreadsHandle;
  const scope = yield* Effect.scope;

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
  const toolNames: ReadonlyArray<string> = toolboxNames({ pluginTools: registry.pluginTools });

  // ── State: fold the log, then follow the bus. ───────────────────────────
  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there because the fold already saw it).
  const subscription = yield* events.subscribeQueue;
  // Follow-ups are folded over every server's events: a client's cancel
  // request may reach a peer, and only this server (the thread's) answers it.
  const followupSubscription = yield* events.subscribeAllQueue;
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
        if (!THREAD_EVENT_TYPES.has(e.type)) continue;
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
   * A call's transcript as text, from its asset, for a run of the call's
   * thread after the call. Read now and never logged: transcripts are
   * assets so they can expire (`CALL_TRANSCRIPT_DAYS`). Null when there is
   * none, it expired, or it can't be read.
   */
  const callTranscript = (ended: CallEndedData | undefined): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      if (!ended?.transcriptAssetId) return null;
      if (ended.transcriptKeptUntil !== undefined && ended.transcriptKeptUntil <= Date.now()) {
        return null;
      }
      const bytes = yield* assets.read(ended.transcriptAssetId);
      if (!bytes) return null;
      try {
        return callTranscriptText(JSON.parse(bytes.toString("utf-8")));
      } catch {
        return null;
      }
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
    // A run that posted with notify_user has told the user already: its end
    // gets no main-thread turn (§13), so the news is not posted twice.
    let notified = false;
    const notifiedFlag = () => (notified ? { notified: true } : {});

    return Effect.gen(function* () {
      const tools = yield* freshTools(d.tools);
      const ranked = yield* registry.rankDocs(`${d.title}: ${d.goal}`);
      // Run 0's user turn is the goal; a resumed run's is the last user turn
      // of the rebuilt conversation, and everything before it is history.
      const rebuilt = resumed ? yield* conversationOf(started) : null;
      // A call's thread, run after the call: the call's transcript, while
      // its asset lasts, goes with the call's own turn (never into the log).
      const transcript =
        rebuilt && d.kind === "call" ? yield* callTranscript(rebuilt.callEnded) : null;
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
      const followupNote = scheduledRun
        ? resumed?.data.quiet === true
          ? QUIET_RUN_NOTE
          : LOUD_RUN_NOTE
        : "";
      const system = [
        nowLine(Date.now(), timeZone),
        (resumed
          ? firstRun
            ? scheduledRun
              ? FIRST_SCHEDULED_PREAMBLE
              : resumed.data.reportsToMain
                ? THREAD_PREAMBLE
                : FOLLOW_UP_PREAMBLE
            : scheduledRun
              ? SCHEDULED_PREAMBLE
              : resumed.data.reportsToMain
                ? MAIN_FOLLOW_UP_PREAMBLE
                : FOLLOW_UP_PREAMBLE
          : THREAD_PREAMBLE
        ).trim(),
        followupNote.trim(),
        OWN_FOLLOWUPS_NOTE.trim(),
        tools.some((t) => t.name === "load_skill")
          ? skillSystemPrompt({ index: ranked.slice(0, SKILL_INDEX_SIZE) })
          : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const model = runModel(d.model, scheduledRun && !firstRun);
      const runTools = makeThreadRunTools({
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
          tools: [...tools, ...runTools],
          system,
          maxSteps: d.budget.maxSteps,
          timeoutMs: d.budget.timeoutMs,
          brief: false,
          languageModel: models.get(model),
          onStep: emitStep,
        }),
      );
      yield* emitTerminal({
        type: ThreadCompletedEvent.type,
        data: {
          threadId,
          answer: result.answer,
          stopReason: result.stopReason,
          run: runNo,
          ...notifiedFlag(),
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
          } satisfies ThreadFailedData,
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
          "thread.quiet": resumed?.data.quiet === true,
          "thread.run": runNo,
        },
      }),
      // Run 0's events trace back to the start, a resumed run's to its resume
      // (and through it to the user's message).
      (eff) => withCausation(resumed?.id ?? threadId, eff),
    );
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
        .filter((t) => isIdle(t.state) && t.queued.length > 0)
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
        const isQuiet = (m: QueuedMessage) =>
          m.from === "schedule" &&
          !!m.followupId &&
          followups.get(m.followupId)?.quiet !== false;
        const quiet = view.queued.every(isQuiet);
        const toMain = view.queued.some(
          (m) => m.from === "main" || (m.from === "schedule" && !isQuiet(m)),
        );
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
        yield* drain;
        return;
      }
      if (event.type === ThreadResumedEvent.type) {
        const resumed = event as ServerEvent<ThreadResumedData>;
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
        const fiber = fibers.get(threadId)?.fiber;
        if (fiber) yield* Fiber.interrupt(fiber);
        const state = threads.get(threadId)?.state;
        // The fiber is gone now, so nothing else can end the thread.
        if (state === "running" || state === "waiting") {
          yield* emitTerminal({
            type: ThreadCancelledEvent.type,
            data: { threadId },
          });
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

  /**
   * A live call's thread (`kind: "call"`): logged as the call goes live. No
   * agent runs for it; {@link endCall} ends it when the call ends.
   */
  const startCall = (opts: StartCallOptions): Effect.Effect<{ threadId: string }, ThreadError> =>
    Effect.gen(function* () {
      const title = opts.title.trim() || "Voice call";
      const line = `A voice call in the "${title}" mode.`;
      const event = yield* events
        .emit({
          type: ThreadStartedEvent.type,
          data: {
            parentId: `call:${opts.mode}`,
            title,
            name: uniqueThreadName(slugifyThreadName(title), takenNames()),
            description: line,
            goal: line,
            tools: [...toolNames],
            model: "default",
            budget: { maxSteps: defaultMaxSteps, timeoutMs: defaultTimeoutMs },
            kind: "call",
            callId: opts.callId,
          } satisfies ThreadStartedData,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ThreadError({ message: "Could not log the call's thread", cause }),
          ),
        );
      yield* onEvent(event);
      return { threadId: event.id };
    });

  /**
   * The call ended: its thread's terminal event, never a main-conversation
   * turn (`notified`). A no-op for a thread that already ended.
   */
  const endCall = (
    threadId: string,
    outcome: CallThreadOutcome,
  ): Effect.Effect<void, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(threadId);
      if (!view || view.kind !== "call") {
        return yield* Effect.fail(new ThreadError({ message: `No call thread ${threadId}` }));
      }
      if (!isLiveCall(view)) return;
      yield* emitTerminal(
        outcome.ok
          ? {
              type: ThreadCompletedEvent.type,
              data: {
                threadId,
                answer: outcome.answer,
                stopReason: "completed",
                run: 0,
                notified: true,
              } satisfies ThreadCompletedData,
            }
          : {
              type: ThreadFailedEvent.type,
              data: {
                threadId,
                error: outcome.error,
                run: 0,
                notified: true,
              } satisfies ThreadFailedData,
            },
      );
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
  // One timer fiber sleeps until the next fire (at most a minute), or until a
  // change wakes it. A fire logs ThreadFollowupFiredEvent, then sends the
  // thread its message (`from: "schedule"`), which queues and drains like
  // any other. Only this server fires: the fold holds only its threads.
  let wakeUp = Deferred.makeUnsafe<void>();
  const wake = Effect.suspend(() => Deferred.succeed(wakeUp, undefined)).pipe(Effect.asVoid);
  // A slot skipped because the last fire was still queued, so the next slot
  // comes after it. In memory: after a restart the queued fire is answered.
  const skipped = new Map<string, number>();
  const fireLock = Semaphore.makeUnsafe(1);

  const onFollowupEvent = (event: ServerEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!THREAD_FOLLOWUP_EVENT_TYPES.has(event.type)) return;
      if (event.type === ThreadFollowupCancelRequestedEvent.type) {
        const id = (event.data as { followupId?: string } | null)?.followupId;
        const f = id ? followups.get(id) : undefined;
        if (!f) return;
        yield* cancelFollowupNow(f.id, "user", event.id);
        return;
      }
      applyFollowupEvent(followups, event, ownsThread, fires);
      yield* wake;
    });

  const emitFollowup = (input: { type: string; data: unknown; causationId?: string }) =>
    events.emit(input).pipe(
      Effect.tap((event) => onFollowupEvent(event)),
      Effect.tap((event) => onEvent(event)),
      Effect.mapError(
        (cause) => new ThreadError({ message: "Could not log the follow-up", cause }),
      ),
    );

  /** End a follow-up for good. False when it already ended or is not ours. */
  const cancelFollowupNow = (
    followupId: string,
    by: ThreadFollowupCancelledData["by"],
    causationId?: string,
  ): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const f = followups.get(followupId);
      if (!f || f.state !== "active") return false;
      yield* emitFollowup({
        type: ThreadFollowupCancelledEvent.type,
        data: { followupId, threadId: f.threadId, by } satisfies ThreadFollowupCancelledData,
        causationId: causationId ?? followupId,
      });
      skipped.delete(followupId);
      return true;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

  /** Fire every follow-up due at `now`; end those that are over. */
  const fireDue = (now: number): Effect.Effect<void> =>
    fireLock.withPermit(
      Effect.gen(function* () {
        for (const f of [...followups.values()]) {
          if (f.state !== "active") continue;
          const next = nextFire(f, skipped.get(f.id));
          if (next.kind === "over") {
            if (next.by) yield* cancelFollowupNow(f.id, next.by);
            continue;
          }
          if (next.at > now) continue;
          const end = followupEnd(f);
          if (end && now > end.at) {
            // Due before its end, but the server slept past it: over.
            yield* cancelFollowupNow(f.id, end.by);
            continue;
          }
          const view = threads.get(f.threadId);
          if (!view) continue;
          if (view.queued.some((m) => m.followupId === f.id)) {
            skipped.set(f.id, now);
            yield* Effect.logInfo(
              `Threads: follow-up ${f.id} for #${view.name} skipped; its last fire is still queued`,
            );
            continue;
          }
          const late = now - next.at;
          const fired = yield* emitFollowup({
            type: ThreadFollowupFiredEvent.type,
            data: {
              followupId: f.id,
              threadId: f.threadId,
              n: f.fired + 1,
              scheduledAt: next.at,
              ...(late > FOLLOWUP_LATE_MS ? { lateMs: late } : {}),
            } satisfies ThreadFollowupFiredData,
            causationId: f.id,
          }).pipe(Effect.option);
          if (fired._tag === "None") continue;
          skipped.delete(f.id);
          yield* withCausation(
            fired.value.id,
            send(f.threadId, f.message, {
              from: "schedule",
              messageId: fired.value.id,
              followupId: f.id,
            }),
          ).pipe(Effect.ignore);
          // Its last fire: say so now, not at the next slot.
          const after = followups.get(f.id);
          const then = after ? nextFire(after) : null;
          if (then?.kind === "over" && then.by) yield* cancelFollowupNow(f.id, then.by);
        }
      }),
    );

  const timer = Effect.gen(function* () {
    for (;;) {
      wakeUp = Deferred.makeUnsafe<void>();
      const signal = wakeUp;
      yield* fireDue(Date.now());
      let soonest = Date.now() + 60_000;
      for (const f of followups.values()) {
        const next = nextFire(f, skipped.get(f.id));
        if (next.kind === "due") soonest = Math.min(soonest, next.at);
      }
      const waitMs = Math.max(0, soonest - Date.now());
      yield* Effect.raceFirst(
        Effect.sleep(`${waitMs} millis`),
        Deferred.await(signal),
      );
    }
  });

  const scheduleFollowup = (
    opts: ScheduleFollowupOptions,
  ): Effect.Effect<FollowupView, ThreadError> =>
    Effect.gen(function* () {
      const view = threads.get(opts.threadId);
      if (!view) {
        return yield* Effect.fail(new ThreadError({ message: `No thread ${opts.threadId}` }));
      }
      const message = opts.message.trim();
      if (!message) {
        return yield* Effect.fail(
          new ThreadError({ message: "A follow-up needs a message for the thread." }),
        );
      }
      const invalid = validateFollowup(opts, Date.now());
      if (invalid) return yield* Effect.fail(new ThreadError({ message: invalid }));
      const event = yield* emitFollowup({
        type: ThreadFollowupScheduledEvent.type,
        data: {
          threadId: view.id,
          message,
          at: opts.at,
          ...(opts.everyMs !== undefined ? { everyMs: opts.everyMs } : {}),
          ...(opts.until !== undefined ? { until: opts.until } : {}),
          ...(opts.maxRuns !== undefined ? { maxRuns: opts.maxRuns } : {}),
          quiet: opts.quiet,
          by: opts.by,
        } satisfies ThreadFollowupScheduledData,
      });
      return followups.get(event.id)!;
    });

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

  /** `stop_followup`: the thread ends one of its own follow-ups. */
  const stopFromThread = (
    threadId: string,
    followupId: string | undefined,
  ): Effect.Effect<{ followupId: string; stopped: boolean }, ThreadError> =>
    Effect.gen(function* () {
      if (!followupId) {
        return yield* Effect.fail(
          new ThreadError({
            message: "No follow-up woke this run; give the `id` of the one to stop.",
          }),
        );
      }
      const f = followups.get(followupId);
      if (!f || f.threadId !== threadId) {
        return yield* Effect.fail(
          new ThreadError({ message: `This thread has no follow-up ${followupId}.` }),
        );
      }
      return { followupId, stopped: yield* cancelFollowupNow(followupId, "thread") };
    });

  const nextFollowupFire = (followupId: string): number | null => {
    const f = followups.get(followupId);
    const next = f ? nextFire(f, skipped.get(f.id)) : null;
    return next?.kind === "due" ? next.at : null;
  };

  /** What `followupSummary` reads, for a thread run's own tools. */
  const summarySource: FollowupSummarySource = {
    timeZone,
    get: (threadId) => threads.get(threadId) ?? null,
    nextFollowupFire,
  };

  const activeFollowups = (threadId: string): FollowupView[] =>
    [...followups.values()].filter((f) => f.threadId === threadId && f.state === "active");

  /** A thread run's `schedule_followup`: on itself, `by: "thread"`, at most 3 active. */
  const scheduleFromThread = (
    threadId: string,
    input: ThreadFollowupInput,
  ): Effect.Effect<ReturnType<typeof followupSummary>, ThreadError> =>
    Effect.gen(function* () {
      const active = activeFollowups(threadId);
      if (active.length >= MAX_THREAD_FOLLOWUPS) {
        return yield* Effect.fail(
          new ThreadError({
            message:
              `This thread already has ${active.length} follow-ups going (at most ` +
              `${MAX_THREAD_FOLLOWUPS}); cancel_followup one first.`,
          }),
        );
      }
      const times = parseFollowupTimes(input, Date.now(), timeZone);
      if (!times.ok) return yield* Effect.fail(new ThreadError({ message: times.reason }));
      const f = yield* scheduleFollowup({
        threadId,
        message: input.message,
        ...times.value,
        by: "thread",
      });
      return followupSummary(f, summarySource);
    });

  /** A thread run's `list_followups`: its own active ones. */
  const ownFollowups = (threadId: string) =>
    Effect.succeed({
      followups: activeFollowups(threadId).map((f) => followupSummary(f, summarySource)),
    });

  /** A thread run's `cancel_followup`: one of its own, or (no id) all of them. */
  const cancelFromThread = (
    threadId: string,
    followupId: string | undefined,
  ): Effect.Effect<{ cancelled: string[] }, ThreadError> =>
    Effect.gen(function* () {
      if (followupId) {
        const f = followups.get(followupId);
        if (!f || f.threadId !== threadId) {
          return yield* Effect.fail(
            new ThreadError({ message: `This thread has no follow-up ${followupId}.` }),
          );
        }
        const stopped = yield* cancelFollowupNow(followupId, "thread");
        return { cancelled: stopped ? [followupId] : [] };
      }
      const cancelled: string[] = [];
      for (const f of activeFollowups(threadId)) {
        if (yield* cancelFollowupNow(f.id, "thread")) cancelled.push(f.id);
      }
      return { cancelled };
    });

  // Fires the log shows due while the server was down go now, once each.
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(followupSubscription), onFollowupEvent),
  );
  // A cancel request no one answered (it came while this server was down).
  for (const e of everything) {
    if (e.type === ThreadFollowupCancelRequestedEvent.type) yield* onFollowupEvent(e);
  }
  yield* Effect.forkScoped(timer);

  const service: ThreadsApi = {
    spawn,
    startCall,
    endCall,
    cancel,
    send,
    describe,
    wait,
    get: (threadId: string): ThreadView | null => threads.get(threadId) ?? null,
    scheduleFollowup,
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
    fireDueFollowups: fireDue,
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
