/**
 * The Approvals sheet in the app machine: opening it asks the server for
 * the rules and the history, an action or rule event on the stream asks
 * again only while it is open, a failure keeps the last data, and Remove
 * sends the DELETE once and takes the row off.
 */
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";
import { Effect } from "effect";

import { Message } from "../../../view/chat.model";
import type { Scenario } from "../../scenarios";
import type { ApprovalsValue } from "../../services/chat-data.schema";
import { frame, goneLive, msg, startDriver, type Driver, type Step } from "./app.golden.harness";

const NOW = Date.UTC(2026, 6, 2, 12, 0, 0);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

const EMPTY: Scenario = { id: "approvals", title: "", description: "" };

const approvals: ApprovalsValue = {
  rules: [
    { ruleId: "r1", toolId: "notes__delete_note", title: "Delete a note", owner: "notes", setAt: NOW },
  ],
  history: [
    { id: "a1", title: "Delete a note", owner: "notes", outcome: "rule", at: NOW, args: [] },
  ],
};

const run = async (driver: Driver, steps: ReadonlyArray<Step>) => {
  for (const step of steps) await driver.apply(step);
};

const settle: Step = { kind: "faults", faults: {} };

const wire = (type: string) =>
  frame({
    id: `0190a000-0000-7000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`,
    type,
    causationId: null,
    timestamp: NOW,
    source: "server",
    data: { actionId: "a1", tool: "notes__delete_note" },
  } as never);

/** A driver whose server counts the fetches and the DELETEs, and answers `answer()`. */
const counting = async (answer: () => ApprovalsValue | null, removed = true) => {
  const calls = { fetches: 0, deletes: [] as string[] };
  const driver = await startDriver(EMPTY, {
    server: () => ({
      fetchApprovals: () =>
        Effect.sync(() => {
          calls.fetches++;
          return answer();
        }),
      removeApprovalRule: (ruleId: string) =>
        Effect.sync(() => {
          calls.deletes.push(ruleId);
          return removed;
        }),
    }),
  });
  await run(driver, [{ kind: "open" }, goneLive]);
  return { driver, calls };
};

test("opening the drawer or the sheet asks for the data; the drawer closes behind the sheet", async () => {
  const { driver, calls } = await counting(() => approvals);
  try {
    await run(driver, [msg(Message.OpenedSidebar()), settle]);
    assert.equal(calls.fetches, 1);
    assert.deepEqual(driver.model().approvals, approvals);
    await run(driver, [msg(Message.OpenedApprovalsSheet()), settle]);
    assert.equal(calls.fetches, 2);
    assert.equal(driver.model().sidebarOpen, false);
    assert.deepEqual(driver.model().approvalsSheet, { detent: "half", status: "loaded", removing: [] });
    await run(driver, [msg(Message.ResizedApprovalsSheet({ detent: "full" }))]);
    assert.equal(driver.model().approvalsSheet?.detent, "full");
    await run(driver, [msg(Message.ClosedApprovalsSheet())]);
    assert.equal(driver.model().approvalsSheet, null);
  } finally {
    await driver.dispose();
  }
});

test("an action or rule event on the stream refreshes an open sheet, and only an open one", async () => {
  const { driver, calls } = await counting(() => approvals);
  try {
    await run(driver, [wire("ActionFinishedEvent"), settle]);
    assert.equal(calls.fetches, 0);
    await run(driver, [msg(Message.OpenedApprovalsSheet()), settle]);
    assert.equal(calls.fetches, 1);
    await run(driver, [wire("ActionFinishedEvent"), settle, wire("ActionRuleSetEvent"), settle]);
    assert.equal(calls.fetches, 3);
    // Not an approvals event: nothing.
    await run(driver, [wire("ThreadStepEvent"), settle]);
    assert.equal(calls.fetches, 3);
  } finally {
    await driver.dispose();
  }
});

test("a failed fetch keeps the last data and the sheet says it failed", async () => {
  let answer: ApprovalsValue | null = approvals;
  const { driver } = await counting(() => answer);
  try {
    await run(driver, [msg(Message.OpenedApprovalsSheet()), settle]);
    assert.equal(driver.model().approvalsSheet?.status, "loaded");
    answer = null;
    await run(driver, [wire("ActionExpiredEvent"), settle]);
    assert.equal(driver.model().approvalsSheet?.status, "error");
    assert.deepEqual(driver.model().approvals, approvals);
  } finally {
    await driver.dispose();
  }
});

test("Remove sends the DELETE once, and the rule's row goes", async () => {
  let answer: ApprovalsValue = approvals;
  const { driver, calls } = await counting(() => answer);
  try {
    await run(driver, [msg(Message.OpenedApprovalsSheet()), settle]);
    answer = { ...approvals, rules: [] };
    await run(driver, [
      msg(Message.PressedRemoveApprovalRule({ ruleId: "r1" })),
      msg(Message.PressedRemoveApprovalRule({ ruleId: "r1" })),
      settle,
    ]);
    assert.deepEqual(calls.deletes, ["r1"]);
    assert.deepEqual(driver.model().approvals?.rules, []);
    assert.deepEqual(driver.model().approvalsSheet?.removing, []);
    // A rule not on screen: nothing goes.
    await run(driver, [msg(Message.PressedRemoveApprovalRule({ ruleId: "nope" })), settle]);
    assert.deepEqual(calls.deletes, ["r1"]);
  } finally {
    await driver.dispose();
  }
});

test("a failed Remove keeps the rule", async () => {
  const { driver, calls } = await counting(() => approvals, false);
  try {
    await run(driver, [msg(Message.OpenedApprovalsSheet()), settle]);
    await run(driver, [msg(Message.PressedRemoveApprovalRule({ ruleId: "r1" })), settle]);
    assert.deepEqual(calls.deletes, ["r1"]);
    assert.equal(driver.model().approvals?.rules.length, 1);
    assert.deepEqual(driver.model().approvalsSheet?.removing, []);
  } finally {
    await driver.dispose();
  }
});
