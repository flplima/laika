import assert from "node:assert/strict";
import { test } from "node:test";

import {
  HISTORY_ARG_MAX,
  approvalAtOf,
  approvalOutcomeOf,
  clippedArgRowsOf,
} from "./approvals";

test("a log row's outcome: denied, expired, waiting, unknown, failed, approved, under a rule", () => {
  const of = (status: string, extra: Record<string, string> = {}) =>
    approvalOutcomeOf({ status, ...extra });
  assert.equal(of("rejected"), "denied");
  assert.equal(of("expired"), "expired");
  assert.equal(of("requested"), "waiting");
  assert.equal(of("unknown", { decidedBy: "rule" }), "unknown");
  assert.equal(of("finished", { outcome: "error" }), "failed");
  assert.equal(of("finished", { outcome: "error", decidedBy: "rule" }), "failed");
  assert.equal(of("finished", { outcome: "ok" }), "approved");
  assert.equal(of("started"), "approved");
  assert.equal(of("finished", { outcome: "ok", decidedBy: "rule" }), "rule");
});

test("when a row moved: its end, else its decision, else its request", () => {
  const row = { id: "a", title: "t", owner: "o", status: "x", requestedAt: 1 };
  assert.equal(approvalAtOf(row), 1);
  assert.equal(approvalAtOf({ ...row, decision: { at: 2 } }), 2);
  assert.equal(approvalAtOf({ ...row, decision: { at: 2 }, finishedAt: 3 }), 3);
});

test("args as the card shows them, clipped", () => {
  const rows = clippedArgRowsOf({ id: 42, note: "y".repeat(200), gone: undefined });
  assert.deepEqual(rows.map((r) => r.key), ["id", "note"]);
  assert.equal(rows[0]!.value, "42");
  assert.equal(rows[1]!.value.length, HISTORY_ARG_MAX);
  assert.ok(rows[1]!.value.endsWith("…"));
  assert.deepEqual(clippedArgRowsOf("plain"), [{ key: "args", value: "plain" }]);
  assert.deepEqual(clippedArgRowsOf(null), []);
  assert.equal(clippedArgRowsOf(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i]))).length, 6);
});
