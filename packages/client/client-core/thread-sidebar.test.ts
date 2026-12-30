/** The threads drawer's groups, order, dots and lines (./thread-sidebar.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ThreadCard } from "./thread-cards";
import {
  dayAndTime,
  hasActiveThread,
  sidebarDetail,
  sidebarGroups,
} from "./thread-sidebar";

const card = (
  id: string,
  state: ThreadCard["state"],
  startedAt: number,
  extra: Partial<ThreadCard> = {},
): ThreadCard => ({
  id,
  title: `Title ${id}`,
  name: id,
  state,
  steps: 0,
  progress: null,
  startedAt,
  ...extra,
});

const T = new Date(2026, 11, 21, 14, 5).getTime();

test("three groups in order, each newest first; empty groups are left out", () => {
  const groups = sidebarGroups([
    card("old-done", "completed", T),
    card("trip", "running", T + 1, { steps: 6 }),
    card("call", "running", T + 2, { kind: "call" }),
    card("new-failed", "failed", T + 3),
    card("stop", "cancelling", T - 5),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.title, g.rows.map((r) => r.card.id)]),
    [
      ["Active", ["call", "trip", "stop"]],
      ["Ended", ["new-failed", "old-done"]],
    ],
  );
  assert.deepEqual(
    groups[0]!.rows.map((r) => [r.title, r.detail, r.dot]),
    [
      ["#call", "call · live", "call"],
      ["#trip", "running · step 6", "running"],
      ["#stop", "stopping…", "running"],
    ],
  );
  assert.deepEqual(
    groups[1]!.rows.map((r) => r.dot),
    ["failed", "idle"],
  );
});

test("a waiting thread says when it wakes; an ended one when it started", () => {
  const at = new Date(2026, 11, 21, 23, 20).getTime();
  const waiting = card("watch", "waiting", T, {
    followups: [{ id: "f", at, fired: 0 } as never],
  });
  assert.equal(sidebarDetail(waiting), "wakes at 23:20");
  assert.equal(sidebarDetail(card("w", "waiting", T)), "waiting");
  assert.equal(sidebarDetail(card("d", "completed", T)), "done · Dec 21, 14:05");
  assert.equal(sidebarDetail(card("x", "cancelled", T)), "stopped · Dec 21, 14:05");
  assert.equal(
    sidebarDetail(card("c", "completed", T, { kind: "call" })),
    "call · Dec 21, 14:05",
  );
  assert.equal(dayAndTime(T), "Dec 21, 14:05");
  assert.equal(sidebarGroups([waiting])[0]!.title, "Waiting");
});

test("a card without a name is titled by its title", () => {
  const { name: _, ...unnamed } = card("u", "running", T);
  assert.equal(sidebarGroups([unnamed])[0]!.rows[0]!.title, "Title u");
});

test("the menu's dot: only while a thread is active", () => {
  assert.equal(hasActiveThread([]), false);
  assert.equal(hasActiveThread([card("a", "waiting", T)]), false);
  assert.equal(hasActiveThread([card("a", "cancelling", T)]), true);
});

test("a thread that needs the user is first, under Needs you, with an orange dot", () => {
  const groups = sidebarGroups([
    card("trip", "running", T + 1, { steps: 2 }),
    card("ask", "needs_input", T),
    card("later", "waiting", T + 2),
  ]);
  assert.deepEqual(
    groups.map((g) => [g.group, g.title, g.rows.map((r) => r.card.id)]),
    [
      ["needsYou", "Needs you", ["ask"]],
      ["active", "Active", ["trip"]],
      ["waiting", "Waiting", ["later"]],
    ],
  );
  const row = groups[0]!.rows[0]!;
  assert.equal(row.detail, "needs your answer");
  assert.equal(row.dot, "call");
  // It does not light the menu button: nothing runs.
  assert.equal(hasActiveThread([card("ask", "needs_input", T)]), false);
});
