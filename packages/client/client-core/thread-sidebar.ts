/**
 * The threads drawer: the thread cards in three groups, each row with a
 * state dot and one muted line. Pure: the view (`viewChat`) draws it.
 *
 * - **Active**: running or stopping, and a live call (a call's thread
 *   runs while the call lasts).
 * - **Waiting**: started for later, until a follow-up wakes it.
 * - **Ended**: the rest.
 *
 * Each group is newest first. The view has no clock, so an ended row says
 * when its thread started (`done · Dec 21, 14:05`), not how long ago.
 */

import {
  threadCardHandle,
  type ThreadCard,
  type ThreadCardState,
} from "./thread-cards";
import { clockTime, nextFollowupAt } from "./thread-followups";

export type SidebarGroup = "active" | "waiting" | "ended";

/** The row's dot: running green, a live call orange, failed red, else grey. */
export type SidebarDot = "running" | "call" | "failed" | "idle";

export interface SidebarThreadRow {
  readonly card: ThreadCard;
  /** `#name`, or the title for a card with none. */
  readonly title: string;
  /** `running · step 6`, `call · live`, `wakes at 23:20`, `done · Dec 21, 14:05`. */
  readonly detail: string;
  readonly dot: SidebarDot;
}

export interface SidebarThreadGroup {
  readonly group: SidebarGroup;
  /** `Active`, `Waiting`, `Ended`. */
  readonly title: string;
  readonly rows: ReadonlyArray<SidebarThreadRow>;
}

const isActive = (state: ThreadCardState): boolean =>
  state === "running" || state === "cancelling";

export const sidebarGroupOf = (card: ThreadCard): SidebarGroup =>
  isActive(card.state)
    ? "active"
    : card.state === "waiting"
      ? "waiting"
      : "ended";

/** Any thread is active: the menu button shows a dot. */
export const hasActiveThread = (cards: ReadonlyArray<ThreadCard>): boolean =>
  cards.some((card) => isActive(card.state));

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/** `Dec 21, 14:05`, in the device's time zone. */
export const dayAndTime = (ms: number): string => {
  const date = new Date(ms);
  return `${MONTHS[date.getMonth()]} ${date.getDate()}, ${clockTime(ms)}`;
};

const ENDED_WORD: Record<ThreadCardState, string> = {
  waiting: "waiting",
  running: "running",
  cancelling: "stopping…",
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
  interrupted: "interrupted",
};

const stepLine = (steps: number): string =>
  steps > 0 ? `running · step ${steps}` : "running";

/** The row's muted line. */
export const sidebarDetail = (card: ThreadCard): string => {
  if (card.kind === "call") {
    return isActive(card.state)
      ? "call · live"
      : `call · ${dayAndTime(card.startedAt)}`;
  }
  switch (card.state) {
    case "running":
      return stepLine(card.steps);
    case "cancelling":
      return "stopping…";
    case "waiting": {
      const next = (card.followups ?? [])
        .map(nextFollowupAt)
        .filter((t): t is number => t !== null)
        .sort((a, b) => a - b)[0];
      return next === undefined ? "waiting" : `wakes at ${clockTime(next)}`;
    }
    default:
      return `${ENDED_WORD[card.state]} · ${dayAndTime(card.startedAt)}`;
  }
};

export const sidebarDot = (card: ThreadCard): SidebarDot =>
  isActive(card.state)
    ? card.kind === "call"
      ? "call"
      : "running"
    : card.state === "failed"
      ? "failed"
      : "idle";

const GROUPS: ReadonlyArray<{
  readonly group: SidebarGroup;
  readonly title: string;
}> = [
  { group: "active", title: "Active" },
  { group: "waiting", title: "Waiting" },
  { group: "ended", title: "Ended" },
];

/** The non-empty groups, in order, each newest first. */
export const sidebarGroups = (
  cards: ReadonlyArray<ThreadCard>,
): ReadonlyArray<SidebarThreadGroup> =>
  GROUPS.flatMap(({ group, title }) => {
    const rows = cards
      .filter((card) => sidebarGroupOf(card) === group)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((card) => ({
        card,
        title: threadCardHandle(card),
        detail: sidebarDetail(card),
        dot: sidebarDot(card),
      }));
    return rows.length > 0 ? [{ group, title, rows }] : [];
  });
