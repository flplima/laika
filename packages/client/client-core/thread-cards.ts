/**
 * Agent-thread cards: what a client shows of the server's agent threads
 * (packages/server/docs/agent-threads.md).
 *
 * A pure fold over the `Thread*Event`s the SSE stream carries, shared by the
 * web and iOS clients. The card shows while a thread runs and goes away when
 * it ends: by then the main conversation is replying with the result, so the
 * message carries it and a finished card would only repeat it.
 */

import {
  ThreadCancelledEvent,
  ThreadCancelRequestedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadInterruptedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  type ThreadStartedData,
  type ThreadStepData,
} from "@laika/shared/events";

export type ThreadCardState =
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface ThreadCard {
  readonly id: string;
  readonly title: string;
  readonly state: ThreadCardState;
  readonly steps: number;
  /** The latest step, as a short line: tool names, or what the model said. */
  readonly progress: string | null;
  /** The last {@link MAX_STEP_LINES} steps, one line each, oldest first. */
  readonly stepLines: ReadonlyArray<string>;
  readonly startedAt: number;
}

/** How many steps an expanded card lists; older ones scroll off. */
export const MAX_STEP_LINES = 20;
const MAX_STEP_LINE_CHARS = 140;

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

/**
 * One step as a line for the expanded card: `3. load_skill ✓, run_script ✗ —
 * Comparing the two…`. Tool results are not shown: they're long, and the
 * thread's answer is what the user is waiting for.
 */
export const stepLine = (data: ThreadStepData): string => {
  const calls = (data.toolCalls ?? [])
    .map((c) => `${c.name} ${c.error ? "✗" : "✓"}`)
    .join(", ");
  const said = data.assistantText?.replace(/\s+/g, " ").trim() ?? "";
  const body = [calls, said].filter(Boolean).join(" — ") || "thinking";
  return `${(data.index ?? 0) + 1}. ${clip(body, MAX_STEP_LINE_CHARS)}`;
};

const isOpen = (state: ThreadCardState): boolean =>
  state === "running" || state === "cancelling";

/** Apply one thread event. Unknown threads and repeats leave the list as is. */
export const applyThreadEvent = (
  cards: ReadonlyArray<ThreadCard>,
  event: ThreadWireEvent,
): ReadonlyArray<ThreadCard> => {
  if (event.eventType === ThreadStartedEvent.type) {
    if (cards.some((c) => c.id === event.eventId)) return cards;
    const d = event.data as ThreadStartedData;
    return [
      ...cards,
      {
        id: event.eventId,
        title: d?.title || "Working on it",
        state: "running",
        steps: 0,
        progress: null,
        stepLines: [],
        startedAt: event.timestamp,
      },
    ];
  }
  const threadId = (event.data as { threadId?: string } | null)?.threadId;
  const card = threadId ? cards.find((c) => c.id === threadId) : undefined;
  if (!card) return cards;
  const patch = (next: Partial<ThreadCard>): ReadonlyArray<ThreadCard> =>
    cards.map((c) => (c.id === card.id ? { ...c, ...next } : c));
  switch (event.eventType) {
    case ThreadStepEvent.type: {
      const step = event.data as ThreadStepData;
      return patch({
        steps: card.steps + 1,
        progress: progressOf(step) ?? card.progress,
        stepLines: [...card.stepLines, stepLine(step)].slice(-MAX_STEP_LINES),
      });
    }
    case ThreadCancelRequestedEvent.type:
      return isOpen(card.state) ? patch({ state: "cancelling" }) : cards;
    case ThreadCompletedEvent.type:
      return isOpen(card.state) ? patch({ state: "completed" }) : cards;
    case ThreadFailedEvent.type:
      return isOpen(card.state) ? patch({ state: "failed" }) : cards;
    case ThreadCancelledEvent.type:
      return isOpen(card.state) ? patch({ state: "cancelled" }) : cards;
    case ThreadInterruptedEvent.type:
      return isOpen(card.state) ? patch({ state: "interrupted" }) : cards;
    default:
      return cards;
  }
};

/** The cards to show: threads still running, oldest first. */
export const visibleThreadCards = (
  cards: ReadonlyArray<ThreadCard>,
): ReadonlyArray<ThreadCard> => cards.filter((c) => isOpen(c.state));

/** Mark a card as cancelling at once, before the server confirms. */
export const markCancelling = (
  cards: ReadonlyArray<ThreadCard>,
  threadId: string,
): ReadonlyArray<ThreadCard> =>
  cards.map((c) =>
    c.id === threadId && c.state === "running"
      ? { ...c, state: "cancelling" as const }
      : c,
  );

/**
 * One line for a card, for surfaces that render text only (the iOS thinking
 * row, a screen reader): `🧵 Compare NAS options · 3 steps · find_skills`.
 */
export const threadCardLine = (card: ThreadCard): string =>
  [
    `🧵 ${card.title}`,
    card.state === "cancelling"
      ? "stopping"
      : card.steps === 1
        ? "1 step"
        : `${card.steps} steps`,
    card.progress,
  ]
    .filter(Boolean)
    .join(" · ");

/** Drop finished cards so a long session doesn't keep every thread forever. */
export const pruneThreadCards = (
  cards: ReadonlyArray<ThreadCard>,
  keepFinished = 20,
): ReadonlyArray<ThreadCard> => {
  const finished = cards.filter((c) => !isOpen(c.state));
  if (finished.length <= keepFinished) return cards;
  const drop = new Set(
    finished.slice(0, finished.length - keepFinished).map((c) => c.id),
  );
  return cards.filter((c) => !drop.has(c.id));
};
