/**
 * Agent-thread cards: what a client shows of the server's agent threads
 * (packages/server/docs/agent-threads.md).
 *
 * A pure fold over the `Thread*Event`s the SSE stream carries, shared by the
 * web and iOS clients. A card is an item of the transcript, placed among the
 * messages by the time its thread started, and it stays there after the
 * thread ends, showing how it ended: the record that the thread ran.
 *
 * Each card also keeps the thread's conversation (the brief, the steps, the
 * answers, the user's messages), clipped and capped, for the sheet the
 * card opens, and its scheduled follow-ups (./thread-followups.ts); `threadSheetEntries` puts it in reading order.
 *
 * Every card has a `#name` (`@laika/shared/thread-names`): the one its
 * start event carries or, for a thread started before names existed, the one
 * `assignThreadNames` gives it in log order.
 */

import {
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInputRequestedEvent,
  ThreadInterruptedEvent,
  ThreadJobAwaitedEvent,
  ThreadJobProgressEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadCompletedData,
  ThreadDescribedEvent,
  type ThreadDescribedData,
  type ThreadFailedData,
  type ThreadInputRequestedData,
  type ThreadJobAwaitedData,
  type ThreadJobProgressData,
  type ThreadMessageSentData,
  type ThreadResumedData,
  type ThreadStartedData,
  type ThreadStepData,
} from "@laika/shared/events";
import { assignThreadNames, isThreadName } from "@laika/shared/thread-names";

import {
  FOLLOWUP_CANCEL_REQUESTED,
  FOLLOWUP_EVENT_TYPES,
  foldFollowupEvent,
  clockTime,
  followupBadge,
  followupCheckLine,
  isFollowupActive,
  nextFollowupAt,
  type ThreadFollowup,
  type ThreadFollowupFire,
} from "./thread-followups";

export type ThreadCardState =
  /** Started for later (`deferred`): it runs when a follow-up fires. */
  | "waiting"
  | "running"
  /**
   * Its run ended to ask the user (`ThreadInputRequestedEvent`): not done,
   * it waits for the answer, the user's message in its sheet, or the
   * question's deadline.
   */
  | "needs_input"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

/** One tool call of a step, clipped for the sheet. */
export interface ThreadToolCallEntry {
  readonly name: string;
  /** The arguments as JSON, clipped to {@link MAX_TOOL_TEXT_CHARS}. */
  readonly args: string;
  /** Clipped too; the server already truncates it. */
  readonly result: string | null;
  readonly error: string | null;
}

/**
 * One item of a thread's conversation, in arrival order. Each carries the id
 * of the event it came from, which is how a replayed event is dropped.
 */
export type ThreadEntry =
  /** One model↔tool round: what the model said, and its tool calls. */
  | {
      readonly kind: "step";
      readonly id: string;
      readonly index: number;
      readonly text: string | null;
      readonly toolCalls: ReadonlyArray<ThreadToolCallEntry>;
    }
  /** How a run ended with an answer, or with an error (`failed`). */
  | {
      readonly kind: "answer";
      readonly id: string;
      readonly run: number;
      readonly text: string;
      readonly failed: boolean;
    }
  /** A run stopped (✕) or cut off by a restart: a short note. */
  | { readonly kind: "ended"; readonly id: string; readonly text: string }
  /**
   * A message to the thread: the user's, from its sheet, one Laika handed
   * over from the main conversation (`from: "main"`), or one a follow-up
   * sent (`from: "schedule"`). `pending` until the server sends it back;
   * `run` once a `ThreadResumedEvent` took it (null: still queued).
   */
  | {
      readonly kind: "message";
      readonly id: string;
      readonly text: string;
      readonly pending: boolean;
      readonly run: number | null;
      readonly from?: "main" | "schedule";
      /** From a follow-up: its `ThreadFollowupFiredEvent`, and when sent. */
      readonly firedId?: string;
      readonly sentAt?: number;
    }
  /**
   * The run asked the user (`ThreadInputRequestedEvent`): a question (its
   * card is in the main chat) or a parked tool call's approval.
   */
  | {
      readonly kind: "question";
      readonly id: string;
      readonly run: number;
      readonly ask: "question" | "approval";
      readonly text: string;
      /** The buttons' labels; [] = a typed answer only. */
      readonly options: ReadonlyArray<string>;
    }
  /** A run that answers these messages starts here. */
  | {
      readonly kind: "resumed";
      readonly id: string;
      readonly run: number;
      readonly messageIds: ReadonlyArray<string>;
    };

/** What the thread's sheet shows: the brief, then everything after it. */
export interface ThreadConversation {
  /** The goal, and the context the main thread passed. */
  readonly brief: string;
  /** The newest {@link MAX_CONVERSATION_ENTRIES}, oldest first. */
  readonly entries: ReadonlyArray<ThreadEntry>;
}

export interface ThreadCard {
  readonly id: string;
  readonly title: string;
  /**
   * What `#name` refers to it by. Absent only on a stored card that has not
   * been through {@link nameThreadCards} yet.
   */
  readonly name?: string;
  /** `name` was made from the title: the thread's start carried none. */
  readonly derivedName?: boolean;
  /** One line on what the thread is about; absent in old logs (the title). */
  readonly description?: string;
  /**
   * `"call"`: the thread is a voice call (`callId`) while it lasts. Its card
   * is not in the transcript: the call bar shows it live and the call's card
   * afterwards. Absent = an agent thread.
   */
  readonly kind?: "call";
  readonly callId?: string;
  /** When the `ThreadDescribedEvent` that set `description` was sent. */
  readonly describedAt?: number;
  readonly state: ThreadCardState;
  readonly steps: number;
  /** The latest step, as a short line: tool names, or what the model said. */
  readonly progress: string | null;
  readonly startedAt: number;
  /** The run going or last ended: 0 until a follow-up resumes the thread. */
  readonly run?: number;
  /** How many messages the user wrote to the thread (Laika's don't count). */
  readonly replies?: number;
  /** Its follow-ups, in the order scheduled; see ./thread-followups.ts. */
  readonly followups?: ReadonlyArray<ThreadFollowup>;
  /** Their newest fires, to head the messages they sent. */
  readonly fires?: ReadonlyArray<ThreadFollowupFire>;
  /**
   * What it waits on while `needs_input`: the request's id, the message the
   * user answers (the question's card, or the approval's) and the question.
   * Gone once a run resumes it or it is cancelled.
   */
  readonly question?: ThreadQuestion;
  /**
   * The background job its run ended to wait for (`ThreadJobAwaitedEvent`):
   * the card stays `running` (the user has nothing to do, so it is not in
   * "Needs you"), says `⏳ <title> · <its last line>`, and ✕ still stops it
   * (and the job). Gone once a run resumes it or it ends.
   */
  readonly job?: ThreadJob;
  /**
   * For the sheet. Absent on cards saved before it existed, and dropped
   * from all but the newest {@link MAX_CONVERSATIONS} cards.
   */
  readonly conversation?: ThreadConversation;
}

/** What a `needs_input` card waits on; see {@link ThreadCard.question}. */
export interface ThreadQuestion {
  /** The `ThreadInputRequestedEvent`'s id. */
  readonly requestId: string;
  /** The card the user answers, in the main chat. */
  readonly messageId: string;
  readonly ask: "question" | "approval";
  readonly text: string;
  /** Epoch ms: the answer is no longer waited for after this. */
  readonly expiresAt: number;
}

/** The job a `running` card waits on; see {@link ThreadCard.job}. */
export interface ThreadJob {
  /** The job's id (its ThreadJobStartedEvent, which the apps never get). */
  readonly id: string;
  readonly title: string;
  /** The last line it printed, one line, clipped; null until it prints. */
  readonly line: string | null;
}

/** A sheet keeps this many entries of a thread; older ones scroll off. */
export const MAX_CONVERSATION_ENTRIES = 60;
/**
 * Only the newest cards keep their conversation, to bound what is stored:
 * the iOS and macOS apps save every card in one key of their key-value
 * store (one UserDefaults plist), on every thread event.
 */
export const MAX_CONVERSATIONS = 20;
/** Tool args and results, as the sheet shows them. */
export const MAX_TOOL_TEXT_CHARS = 500;
/** What the model said in a step. */
const MAX_STEP_TEXT_CHARS = 1500;
/** The brief, answers and messages: what the user reads. */
const MAX_TEXT_CHARS = 4000;

export interface ThreadWireEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly timestamp: number;
  readonly data: unknown;
}

const MAX_PROGRESS_CHARS = 80;

const progressOf = (data: ThreadStepData): string | null => {
  const calls = (data.toolCalls ?? []).map((c) =>
    c.error ? `${c.name} failed` : c.name,
  );
  if (calls.length > 0) return calls.join(", ");
  const text = data.assistantText?.trim();
  if (!text) return null;
  return text.length > MAX_PROGRESS_CHARS
    ? `${text.slice(0, MAX_PROGRESS_CHARS)}…`
    : text;
};

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/** A job's title, as the card shows it. */
const MAX_JOB_TITLE_CHARS = 80;
/** A job's progress line, as the server clips it. */
const MAX_JOB_LINE_CHARS = 200;

/** A progress line made one line and clipped; null when blank or not text. */
const jobLineOf = (line: unknown): string | null => {
  if (typeof line !== "string") return null;
  const one = line.replace(/\s+/g, " ").trim();
  return one ? clip(one, MAX_JOB_LINE_CHARS) : null;
};

const jsonOf = (value: unknown): string => {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
};

const toolCallEntry = (
  call: ThreadStepData["toolCalls"][number],
): ThreadToolCallEntry => ({
  name: String(call?.name ?? "tool"),
  args: clip(jsonOf(call?.args), MAX_TOOL_TEXT_CHARS),
  result:
    typeof call?.result === "string"
      ? clip(call.result, MAX_TOOL_TEXT_CHARS)
      : null,
  error:
    typeof call?.error === "string" && call.error
      ? clip(call.error, MAX_TOOL_TEXT_CHARS)
      : null,
});

const briefOf = (data: ThreadStartedData | null): string => {
  const goal = data?.goal?.trim() ?? "";
  const context = data?.context?.trim();
  return clip(
    context ? `${goal}\n\nContext: ${context}` : goal,
    MAX_TEXT_CHARS,
  );
};

const isOpen = (state: ThreadCardState): boolean =>
  state === "running" || state === "cancelling";

/** The card with no question and no job: it waits on nothing any more. */
const withoutQuestion = (card: ThreadCard): ThreadCard => {
  if (card.question === undefined && card.job === undefined) return card;
  const { question: _answered, job: _done, ...rest } = card;
  return rest;
};

const hasEntry = (card: ThreadCard, id: string): boolean =>
  card.conversation?.entries.some((e) => e.id === id) ?? false;

/** The card's conversation with `entry` appended, capped. */
const withEntry = (
  card: ThreadCard,
  entry: ThreadEntry,
): ThreadConversation => {
  const conversation = card.conversation ?? { brief: "", entries: [] };
  return {
    ...conversation,
    entries: [...conversation.entries, entry].slice(-MAX_CONVERSATION_ENTRIES),
  };
};

const STOP_NOTES: Record<string, string> = {
  max_steps: "stopped: out of steps",
  timeout: "stopped: out of time",
  tool_error: "stopped: a tool failed",
};

/** The title of a card whose start carried none. */
const UNTITLED = "Working on it";

/**
 * `cards` (in log order) with every one named. A name already there is kept,
 * so pruning older cards never renames the rest; only a made-up name that a
 * start event later claims is made again, as the server reserves those first.
 * Cards that don't change keep their identity.
 */
export const nameThreadCards = (
  cards: ReadonlyArray<ThreadCard>,
): ReadonlyArray<ThreadCard> => {
  const given = new Set(
    cards.flatMap((c) => (c.name && !c.derivedName ? [c.name] : [])),
  );
  const keeps = (c: ThreadCard): boolean =>
    Boolean(c.name) && !(c.derivedName && given.has(c.name!));
  if (cards.every(keeps)) return cards;
  const names = assignThreadNames(
    cards.map((c) => ({
      id: c.id,
      name: keeps(c) ? c.name : undefined,
      title: c.title === UNTITLED ? "" : c.title,
    })),
  );
  return cards.map((c) =>
    keeps(c) ? c : { ...c, name: names.get(c.id)!, derivedName: true },
  );
};

/**
 * Apply one thread event. Unknown threads and repeats leave the list as is:
 * every entry keeps its event id, a step its index and a run its number, so
 * a replayed event (another server's, or one sent again after a restart)
 * changes nothing.
 */
export const applyThreadEvent = (
  cards: ReadonlyArray<ThreadCard>,
  event: ThreadWireEvent,
): ReadonlyArray<ThreadCard> => {
  if (event.eventType === ThreadStartedEvent.type) {
    if (cards.some((c) => c.id === event.eventId)) return cards;
    const d = event.data as ThreadStartedData | null;
    const name = d?.name && isThreadName(d.name) ? d.name : undefined;
    const description = d?.description?.trim();
    return nameThreadCards([
      ...cards,
      {
        id: event.eventId,
        title: d?.title || UNTITLED,
        ...(name ? { name } : {}),
        ...(description
          ? { description: clip(description, MAX_TEXT_CHARS) }
          : {}),
        ...(d?.kind === "call" ? { kind: "call" as const } : {}),
        ...(d?.kind === "call" && typeof d.callId === "string" ? { callId: d.callId } : {}),
        state: d?.deferred === true ? "waiting" : "running",
        steps: 0,
        progress: null,
        startedAt: event.timestamp,
        run: 0,
        replies: 0,
        conversation: { brief: briefOf(d), entries: [] },
      },
    ]);
  }
  const ids = event.data as {
    threadId?: string;
    followupId?: string;
  } | null;
  const card =
    event.eventType === FOLLOWUP_CANCEL_REQUESTED
      ? cards.find((c) =>
          c.followups?.some((f) => f.id === ids?.followupId),
        )
      : ids?.threadId
        ? cards.find((c) => c.id === ids.threadId)
        : undefined;
  if (!card) return cards;
  const patch = (next: Partial<ThreadCard>): ReadonlyArray<ThreadCard> =>
    cards.map((c) => (c.id === card.id ? { ...c, ...next } : c));
  /** {@link patch}, and the card no longer waits on a question. */
  const settle = (next: Partial<ThreadCard>): ReadonlyArray<ThreadCard> =>
    cards.map((c) =>
      c.id === card.id ? { ...withoutQuestion(c), ...next } : c,
    );
  const run = card.run ?? 0;
  if (FOLLOWUP_EVENT_TYPES.has(event.eventType)) {
    const next = foldFollowupEvent(card, event, (text) =>
      clip(text, MAX_TEXT_CHARS),
    );
    return next ? patch(next) : cards;
  }
  switch (event.eventType) {
    case ThreadDescribedEvent.type: {
      const d = event.data as Partial<ThreadDescribedData>;
      const said = typeof d.description === "string" ? d.description.trim() : "";
      // An older one, sent again, doesn't undo a newer one.
      if (!said || event.timestamp < (card.describedAt ?? 0)) return cards;
      const description = clip(said, MAX_TEXT_CHARS);
      if (
        description === card.description &&
        event.timestamp === card.describedAt
      ) {
        return cards;
      }
      return patch({ description, describedAt: event.timestamp });
    }
    case ThreadStepEvent.type: {
      const step = event.data as ThreadStepData;
      // A client that kept its cards across a restart can be sent a step
      // again (another server's replay): count each round once.
      const index = step.index ?? card.steps;
      if (index < card.steps) return cards;
      const said = step.assistantText?.trim();
      return patch({
        steps: index + 1,
        progress: progressOf(step) ?? card.progress,
        conversation: withEntry(card, {
          kind: "step",
          id: event.eventId,
          index,
          text: said ? clip(said, MAX_STEP_TEXT_CHARS) : null,
          toolCalls: (step.toolCalls ?? []).map(toolCallEntry),
        }),
      });
    }
    case ThreadCancelRequestedEvent.type:
      // ✕ still cancels a thread that waits for the user.
      return isOpen(card.state) || card.state === "needs_input"
        ? settle({ state: "cancelling" })
        : cards;
    case ThreadInputRequestedEvent.type: {
      const d = event.data as Partial<ThreadInputRequestedData>;
      // Only the running card's own run asks; a repeat changes nothing.
      if (card.state !== "running" || (d.run ?? 0) !== run) return cards;
      if (hasEntry(card, event.eventId)) return cards;
      const ask = d.kind === "approval" ? "approval" : "question";
      const text = clip(
        typeof d.question === "string" ? d.question.trim() : "",
        MAX_TEXT_CHARS,
      );
      const options = Array.isArray(d.options)
        ? d.options.filter((o): o is string => typeof o === "string")
        : [];
      return patch({
        state: "needs_input",
        question: {
          requestId: event.eventId,
          messageId: typeof d.messageId === "string" ? d.messageId : "",
          ask,
          text,
          expiresAt: typeof d.expiresAt === "number" ? d.expiresAt : 0,
        },
        conversation: withEntry(card, {
          kind: "question",
          id: event.eventId,
          run,
          ask,
          text,
          options,
        }),
      });
    }
    case ThreadJobAwaitedEvent.type: {
      const d = event.data as Partial<ThreadJobAwaitedData>;
      // Only the running run waits, once; a repeat changes nothing.
      if (card.state !== "running" || (d.run ?? 0) !== run) return cards;
      if (typeof d.jobId !== "string" || !d.jobId || card.job?.id === d.jobId) {
        return cards;
      }
      const title = typeof d.title === "string" ? d.title.trim() : "";
      return patch({
        job: {
          id: d.jobId,
          title: clip(title || "background job", MAX_JOB_TITLE_CHARS),
          line: jobLineOf(d.line),
        },
      });
    }
    case ThreadJobProgressEvent.type: {
      const d = event.data as Partial<ThreadJobProgressData>;
      // Only the line of the job the card waits on; another job's is not
      // drawn (the thread is working, its steps say so).
      const job = card.job;
      const line = jobLineOf(d.line);
      if (!job || job.id !== d.jobId || line === null || line === job.line) {
        return cards;
      }
      return patch({ job: { ...job, line } });
    }
    case ThreadCompletedEvent.type:
    case ThreadFailedEvent.type: {
      const d = event.data as Partial<ThreadCompletedData & ThreadFailedData>;
      // The end of an older run, sent again, says nothing about this one.
      if ((d.run ?? 0) < run || !isOpen(card.state)) return cards;
      if (hasEntry(card, event.eventId)) return cards;
      const failed = event.eventType === ThreadFailedEvent.type;
      const text = failed
        ? `✗ failed: ${d.error || "unknown error"}`
        : d.answer?.trim()
          ? d.answer
          : (STOP_NOTES[d.stopReason ?? ""] ?? "done, with no answer");
      return settle({
        state: failed ? "failed" : "completed",
        conversation: withEntry(card, {
          kind: "answer",
          id: event.eventId,
          run: d.run ?? 0,
          text: clip(text, MAX_TEXT_CHARS),
          failed,
        }),
      });
    }
    case ThreadCancelledEvent.type:
    case ThreadInterruptedEvent.type: {
      const cancelled = event.eventType === ThreadCancelledEvent.type;
      // A waiting thread (started for later, or waiting for the user) can
      // be cancelled, not cut off: a restart leaves it as it is.
      const waiting =
        (card.state === "waiting" || card.state === "needs_input") && cancelled;
      if ((!isOpen(card.state) && !waiting) || hasEntry(card, event.eventId)) {
        return cards;
      }
      return settle({
        state: cancelled ? "cancelled" : "interrupted",
        conversation: withEntry(card, {
          kind: "ended",
          id: event.eventId,
          text:
            card.state === "needs_input"
              ? "stopped while waiting for an answer"
              : waiting
                ? "cancelled before it ran"
                : cancelled
                  ? "stopped"
                  : "interrupted by a restart",
        }),
      });
    }
    case ThreadMessageSentEvent.type: {
      const d = event.data as Partial<ThreadMessageSentData>;
      const said = d.from;
      const from = said === "main" || said === "schedule" ? said : null;
      const content = typeof d.content === "string" ? d.content : "";
      // The server ignores blank content, so the card does too.
      if (!content.trim()) return cards;
      const entries = card.conversation?.entries ?? [];
      const mine = entries.find((e) => e.id === event.eventId);
      if (mine) {
        // Our own message, back from the server: no longer pending.
        if (mine.kind !== "message" || !mine.pending) return cards;
        return patch({
          conversation: {
            brief: card.conversation?.brief ?? "",
            entries: entries.map((e) =>
              e === mine ? { ...mine, pending: false } : e,
            ),
          },
        });
      }
      // A resume can arrive before the message it takes (another server's).
      const takenBy = entries.find(
        (e) => e.kind === "resumed" && e.messageIds.includes(event.eventId),
      );
      // How a job of the thread ended (server-only `jobId`) is no reply.
      const jobEnd = typeof d.jobId === "string" && d.jobId !== "";
      return patch({
        replies: (card.replies ?? 0) + (from || jobEnd ? 0 : 1),
        conversation: withEntry(card, {
          kind: "message",
          id: event.eventId,
          text: clip(content, MAX_TEXT_CHARS),
          pending: false,
          run: takenBy?.kind === "resumed" ? takenBy.run : null,
          ...(from ? { from } : {}),
          ...(from === "schedule"
            ? {
                sentAt: event.timestamp,
                ...(typeof d.messageId === "string"
                  ? { firedId: d.messageId }
                  : {}),
              }
            : {}),
        }),
      });
    }
    case ThreadResumedEvent.type: {
      const d = event.data as Partial<ThreadResumedData>;
      const next = Number(d.run);
      // A waiting thread's first run is run 0; any other resume is newer.
      const first = card.state === "waiting" && next === 0;
      if (!Number.isFinite(next) || (next <= run && !first)) return cards;
      if (hasEntry(card, event.eventId)) return cards;
      const ids = Array.isArray(d.messageIds) ? d.messageIds.map(String) : [];
      const taken = new Set(ids);
      const resumed = withEntry(card, {
        kind: "resumed",
        id: event.eventId,
        run: next,
        messageIds: ids,
      });
      // A thread that waited for the user runs again: the question is over.
      return settle({
        state: "running",
        run: next,
        conversation: {
          ...resumed,
          entries: resumed.entries.map((e) =>
            e.kind === "message" && taken.has(e.id) ? { ...e, run: next } : e,
          ),
        },
      });
    }
    default:
      return cards;
  }
};

/**
 * A message the user just wrote to a thread, shown at once as pending: the
 * server sends it back under the same id (`ThreadMessageSentEvent`), and
 * then it is not pending any more.
 */
export const addPendingThreadMessage = (
  cards: ReadonlyArray<ThreadCard>,
  threadId: string,
  messageId: string,
  content: string,
): ReadonlyArray<ThreadCard> =>
  cards.map((c) =>
    c.id === threadId && !hasEntry(c, messageId)
      ? {
          ...c,
          replies: (c.replies ?? 0) + 1,
          conversation: withEntry(c, {
            kind: "message",
            id: messageId,
            text: clip(content, MAX_TEXT_CHARS),
            pending: true,
            run: null,
          }),
        }
      : c,
  );

/** The pending message {@link addPendingThreadMessage} added last, to post it. */
export const lastPendingThreadMessage = (
  cards: ReadonlyArray<ThreadCard>,
  threadId: string,
): { readonly id: string; readonly content: string } | null => {
  const entries =
    cards.find((c) => c.id === threadId)?.conversation?.entries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.kind === "message" && e.pending) return { id: e.id, content: e.text };
  }
  return null;
};

/** Mark a follow-up as cancelling at once, before the server confirms. */
export const markFollowupCancelling = (
  cards: ReadonlyArray<ThreadCard>,
  followupId: string,
): ReadonlyArray<ThreadCard> =>
  cards.map((c) =>
    c.followups?.some((f) => f.id === followupId && isFollowupActive(f))
      ? {
          ...c,
          followups: c.followups.map((f) =>
            f.id === followupId ? { ...f, cancelling: true } : f,
          ),
        }
      : c,
  );

/** One item of the sheet, in reading order. */
export type ThreadSheetEntry =
  | { readonly kind: "brief"; readonly text: string }
  | Exclude<ThreadEntry, { readonly kind: "resumed" | "message" }>
  | {
      readonly kind: "message";
      readonly id: string;
      readonly text: string;
      /** `pending` until the server has it, then `queued` until a run takes it. */
      readonly status: "pending" | "queued" | "taken";
      /** Handed over by Laika from the main conversation. */
      readonly from?: "main";
    }
  /** A follow-up's message, as the system's line: `⏰ check 3 · 23:15`. */
  | {
      readonly kind: "check";
      readonly id: string;
      readonly text: string;
      readonly status: "queued" | "taken";
    };

/**
 * A card's conversation in reading order: the brief, then each run's steps
 * and answer, each follow-up placed where the run that took it starts
 * (`ThreadResumedEvent.messageIds`, not by id: a message's id is made by
 * the client), and the messages no run took yet at the end.
 */
export const threadSheetEntries = (
  card: ThreadCard,
): ReadonlyArray<ThreadSheetEntry> => {
  const conversation = card.conversation;
  const entries = conversation?.entries ?? [];
  const out: ThreadSheetEntry[] = conversation?.brief
    ? [{ kind: "brief", text: conversation.brief }]
    : [];
  const messages = new Map<string, Extract<ThreadEntry, { kind: "message" }>>();
  const placed = new Set<string>();
  for (const e of entries) {
    if (e.kind === "message") messages.set(e.id, e);
    if (e.kind === "resumed") for (const id of e.messageIds) placed.add(id);
  }
  const tail: ThreadSheetEntry[] = [];
  const asItem = (
    m: Extract<ThreadEntry, { kind: "message" }>,
  ): ThreadSheetEntry =>
    m.from === "schedule"
      ? {
          kind: "check",
          id: m.id,
          text: followupCheckLine(
            card.fires?.find((f) => f.id === m.firedId),
            m.sentAt,
          ),
          status: m.run === null ? "queued" : "taken",
        }
      : {
          kind: "message",
          id: m.id,
          text: m.text,
          status: m.pending ? "pending" : m.run === null ? "queued" : "taken",
          ...(m.from ? { from: m.from } : {}),
        };
  for (const e of entries) {
    switch (e.kind) {
      case "resumed":
        for (const id of e.messageIds) {
          const m = messages.get(id);
          if (m) out.push(asItem(m));
        }
        break;
      case "message":
        // Placed by its resume; one whose resume scrolled off stays where
        // it arrived; one no run took yet goes last.
        if (placed.has(e.id)) break;
        if (e.run !== null && !e.pending) out.push(asItem(e));
        else tail.push(asItem(e));
        break;
      default:
        out.push(e);
    }
  }
  return [...out, ...tail];
};

/** Mark a card as cancelling at once, before the server confirms. */
export const markCancelling = (
  cards: ReadonlyArray<ThreadCard>,
  threadId: string,
): ReadonlyArray<ThreadCard> =>
  cards.map((c) =>
    c.id === threadId && (c.state === "running" || c.state === "needs_input")
      ? { ...withoutQuestion(c), state: "cancelling" as const }
      : c,
  );

const stepCount = (steps: number): string =>
  steps === 1 ? "1 step" : `${steps} steps`;

const repliesOf = (card: ThreadCard): string | null => {
  const n = card.replies ?? 0;
  return n === 0 ? null : n === 1 ? "1 reply" : `${n} replies`;
};

/**
 * What a card says under its title: `3 steps · find_skills` while running,
 * then how the thread ended.
 */
export const threadCardMeta = (card: ThreadCard): string =>
  [
    threadCardStatus(card),
    repliesOf(card),
    // A waiting card already says when it is due.
    card.state === "waiting" ? null : followupBadge(card),
  ]
    .filter(Boolean)
    .join(" · ");

/** `⏰ waiting · 23:20`: started for later, and when it is due. */
const waitingStatus = (card: ThreadCard): string => {
  const next = (card.followups ?? [])
    .map(nextFollowupAt)
    .filter((t): t is number => t !== null)
    .sort((a, b) => a - b)[0];
  return next === undefined ? "⏰ waiting" : `⏰ waiting · ${clockTime(next)}`;
};

/**
 * `⏳ Render the video · frame 120/300`: the job a card waits on, and its
 * last line clipped to fit one line.
 */
export const threadJobLine = (job: ThreadJob): string =>
  job.line
    ? `⏳ ${job.title} · ${clip(job.line, MAX_PROGRESS_CHARS)}`
    : `⏳ ${job.title}`;

const threadCardStatus = (card: ThreadCard): string => {
  switch (card.state) {
    case "waiting":
      return waitingStatus(card);
    case "running":
      return card.job
        ? threadJobLine(card.job)
        : [stepCount(card.steps), card.progress].filter(Boolean).join(" · ");
    case "needs_input":
      return "❓ needs your answer";
    case "cancelling":
      return "stopping…";
    case "completed":
      return `✓ done · ${stepCount(card.steps)}`;
    case "failed":
      return "✗ failed";
    case "cancelled":
      return "stopped";
    case "interrupted":
      return "interrupted";
  }
};

/**
 * What a card and its sheet are headed by: `#nas-options`, or the title for
 * a card with no name.
 */
export const threadCardHandle = (card: ThreadCard): string =>
  card.name ? `#${card.name}` : card.title;

/**
 * One line for a card, for surfaces that render text only (a screen reader):
 * `🧵 #nas-options Compare NAS options · 3 steps · find_skills`.
 */
export const threadCardLine = (card: ThreadCard): string =>
  `🧵 ${card.name ? `#${card.name} ` : ""}${card.title} · ${threadCardMeta(card)}`;

export type TranscriptEntry<M> =
  | { readonly kind: "message"; readonly message: M }
  | { readonly kind: "thread"; readonly card: ThreadCard };

/**
 * The transcript in time order: `messages` (oldest first) with each card
 * before the first message newer than its thread's start, so after the
 * message that set it off. With `hasOlder`, `messages` is only the newest
 * part of the history, and a card older than all of it waits until the user
 * scrolls up to its time rather than piling up at the top. A call's thread
 * has no card here: the call bar and the call's own card show it.
 */
export const interleaveThreadCards = <M extends { readonly createdAt: string }>(
  messages: ReadonlyArray<M>,
  cards: ReadonlyArray<ThreadCard>,
  hasOlder: boolean,
): ReadonlyArray<TranscriptEntry<M>> => {
  const first = messages[0];
  const from = hasOlder && first ? Date.parse(first.createdAt) : -Infinity;
  const queue = cards
    .filter((card) => card.kind !== "call" && card.startedAt >= from)
    .sort((a, b) => a.startedAt - b.startedAt);
  const entries: TranscriptEntry<M>[] = [];
  let next = 0;
  const placeBefore = (time: number): void => {
    while (next < queue.length && queue[next]!.startedAt < time) {
      entries.push({ kind: "thread", card: queue[next++]! });
    }
  };
  for (const message of messages) {
    placeBefore(Date.parse(message.createdAt));
    entries.push({ kind: "message", message });
  }
  placeBefore(Infinity);
  return entries;
};

/**
 * Drop finished cards so a long session doesn't keep every thread forever,
 * and the conversation of all but the newest {@link MAX_CONVERSATIONS}
 * cards, so what a client stores stays small. Unchanged cards keep their
 * identity.
 */
export const pruneThreadCards = (
  cards: ReadonlyArray<ThreadCard>,
  keepFinished = 200,
): ReadonlyArray<ThreadCard> => {
  // One a follow-up will wake again, or one waiting for the user, is not
  // finished with.
  const finished = cards.filter(
    (c) =>
      !isOpen(c.state) &&
      c.state !== "waiting" &&
      c.state !== "needs_input" &&
      !c.followups?.some(isFollowupActive),
  );
  const drop = new Set(
    finished
      .slice(0, Math.max(0, finished.length - keepFinished))
      .map((c) => c.id),
  );
  const kept = drop.size > 0 ? cards.filter((c) => !drop.has(c.id)) : cards;
  const withConversation = kept.filter((c) => c.conversation);
  if (withConversation.length <= MAX_CONVERSATIONS) return kept;
  const keep = new Set(
    [...withConversation]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, MAX_CONVERSATIONS)
      .map((c) => c.id),
  );
  return kept.map((c) => {
    if (!c.conversation || keep.has(c.id)) return c;
    const { conversation: _dropped, ...rest } = c;
    return rest;
  });
};
