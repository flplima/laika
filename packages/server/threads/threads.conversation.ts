import {
  ThreadCancelledEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInputRequestedEvent,
  ThreadInterruptedEvent,
  ThreadJobAwaitedEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadInputRequestedData,
  type ThreadJobAwaitedData,
  type ThreadMessageSentData,
  type ThreadResumedData,
  type ThreadStartedData,
  type ThreadStepData,
} from "@laika/shared/events";
import { writtenToolCall } from "../core/agent.written-call";
import type { ServerEvent } from "../events/events.service";
import { compactRoundLine } from "./threads.followups";
import { isFromMain, messageContent } from "./threads.fold";
import { THREAD_RUN_TOOL_NAMES } from "./threads.tools";

/**
 * A thread's conversation as its model reads it, rebuilt from the log. Pure:
 * the runner reads the events, this turns them into turns.
 */

/** One turn of a thread's conversation, as its model sees it. */
export type ThreadTurn = { readonly role: "user" | "assistant"; readonly content: string };

/**
 * A message's text as the thread's model reads it: a hand-off from the main
 * conversation says where it comes from, a sheet message is as typed.
 */
export const messageTurnText = (event: ServerEvent): string => {
  const content = messageContent(event.data);
  if (!content) return content;
  if (isFromMain(event)) return `[From Laika's main conversation, on the user's behalf]\n${content}`;
  if (event.source !== "client") {
    const d = event.data as Partial<ThreadMessageSentData>;
    const how = d.answer?.how;
    if (how === "button" || how === "text") return `[The user's answer to your question]\n${content}`;
    if (how === "dismissed" || how === "expired") return `[Your question went unanswered]\n${content}`;
    if (d.actionId) return `[The tool call you waited on]\n${content}`;
    if (d.jobId) return `[A background job of yours ended]\n${content}`;
  }
  return content;
};

/**
 * How a run that stopped to ask reads in the conversation: the question, its
 * options, what it would assume, and its own note for the next run.
 */
export const inputRequestLine = (d: ThreadInputRequestedData): string => {
  if (d.kind === "approval") {
    return [
      `[I stopped here: ${d.question} The user was asked to approve it; this run ended waiting for that.]`,
      d.handoff ? `My note for the next run: ${d.handoff}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  return [
    `[I stopped here and asked the user: ${d.question}]`,
    d.options.length > 0 ? `Options I gave: ${d.options.join(" / ")}` : "",
    d.assumption ? `If no answer came, I said I would assume: ${d.assumption}` : "",
    d.handoff ? `My note for the next run: ${d.handoff}` : "",
  ]
    .filter(Boolean)
    .join("\n");
};

/** A value as text: a string as it is, anything else as JSON. */
export const encode = (value: unknown): string => {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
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
  // The last run stopped to ask, and nothing came since.
  let asked = false;
  const closeRun = () => {
    asked = false;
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
            : asked
              ? "[the user cancelled the thread while it waited for the answer]"
              : "[this run was stopped by the user]",
        );
        waiting = false;
        closeRun();
        break;
      case ThreadInterruptedEvent.type:
        lines.push("[this run was cut off by a server restart]");
        closeRun();
        break;
      case ThreadInputRequestedEvent.type: {
        const d = event.data as ThreadInputRequestedData;
        // Not closed here: a cancel while it waits joins this turn, and
        // the resume that answers it closes it.
        lines.push(inputRequestLine(d));
        answered(`asked: ${d.question}`);
        asked = true;
        break;
      }
      case ThreadJobAwaitedEvent.type: {
        const d = event.data as ThreadJobAwaitedData;
        lines.push(
          [
            `[I stopped here to wait for my background job ${d.jobId}; this run ended waiting for it.]`,
            d.handoff ? `My note for the next run: ${d.handoff}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
        answered(`waited for job ${d.jobId}`);
        asked = true;
        break;
      }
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
