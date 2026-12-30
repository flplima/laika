/**
 * The approval machine as a fold of the log: every transition of one parked
 * call, its expiry, a decision that comes too late or for other args, and a
 * restart in each state.
 */
import { describe, expect, it } from "vitest";
import type { ActionRequestedData } from "@laika/shared/events";
import type { ServerEvent } from "../events/events.service";
import {
  approvalCard,
  approvalPrompt,
  cardContent,
  decisionOf,
  outcomeLine,
  recordOf,
  resultText,
} from "./actions.actions";
import { argsHashOf, canonicalJson } from "./actions.gate";
import { foldActions, startAction, stepAction } from "./actions.service";

const T0 = 1_700_000_000_000;
const REQ = "0190a000-0000-7000-8000-000000000001";

const requestData = (over: Partial<ActionRequestedData> = {}): ActionRequestedData => ({
  tool: "notes__delete_note",
  target: { kind: "plugin", id: "notes__delete_note" },
  title: "delete_note",
  owner: "notes",
  args: { id: "42", title: "Buy milk" },
  shownArgs: { id: "42", title: "Buy milk" },
  argsHash: argsHashOf({ id: "42", title: "Buy milk" }),
  policy: "ask",
  origin: { kind: "chat" },
  expiresAt: T0 + 3_600_000,
  node: "node-a",
  ...over,
});

let n = 0;
const ev = <D>(type: string, data: D, timestamp = T0 + 1_000, source: "server" | "client" = "server"): ServerEvent<D> => ({
  id: `0190a000-0000-7000-8000-${String(++n).padStart(12, "0")}`,
  type,
  causationId: REQ,
  timestamp,
  source,
  data,
  origin: "node-a",
});

const request = (over: Partial<ActionRequestedData> = {}): ServerEvent<ActionRequestedData> => ({
  id: REQ,
  type: "ActionRequestedEvent",
  causationId: "cause-1",
  timestamp: T0,
  source: "server",
  data: requestData(over),
  origin: "node-a",
});

const decided = (decision: "approve" | "reject", over: Record<string, unknown> = {}, at = T0 + 1_000) =>
  ev(
    "ActionDecidedEvent",
    {
      actionId: REQ,
      decision,
      argsHash: requestData().argsHash,
      messageId: "card-1",
      buttonId: decision === "approve" ? "approve" : "deny",
      selectionId: "sel-1",
      ...over,
    },
    at,
  );
const started = () => ev("ActionStartedEvent", { actionId: REQ, tool: "notes__delete_note" });
const finished = (outcome: "ok" | "error" | "unknown", extra: Record<string, unknown> = {}) =>
  ev("ActionFinishedEvent", { actionId: REQ, tool: "notes__delete_note", outcome, ...extra });
const expired = () => ev("ActionExpiredEvent", { actionId: REQ, tool: "notes__delete_note" }, T0 + 3_600_000);

const statusAfter = (events: ServerEvent[]) => {
  const { snapshots } = foldActions([request(), ...events]);
  const s = snapshots.get(REQ)!;
  return { status: s.context.action.status, value: s.value, action: s.context.action };
};

describe("one parked call, folded from the log", () => {
  it("starts requested, waiting for a decision", () => {
    const s = startAction(recordOf(request()));
    expect(s.value).toEqual({ requested: "waitingForDecision" });
    expect(s.context.action).toMatchObject({ id: REQ, status: "requested", requestedAt: T0 });
  });

  it("requested → approved → started → finished", () => {
    expect(statusAfter([decided("approve")]).value).toBe("approved");
    expect(statusAfter([decided("approve"), started()]).value).toBe("started");
    const done = statusAfter([decided("approve"), started(), finished("ok", { result: "deleted 42" })]);
    expect(done.value).toBe("finished");
    expect(done.action).toMatchObject({ status: "finished", outcome: "ok", result: "deleted 42" });
    expect(done.action.decision).toMatchObject({ decision: "approve", buttonId: "approve" });
  });

  it("finished with an error is finished, outcome error", () => {
    const done = statusAfter([decided("approve"), started(), finished("error", { error: "boom" })]);
    expect(done.action).toMatchObject({ status: "finished", outcome: "error", error: "boom" });
  });

  it("requested → rejected", () => {
    const r = statusAfter([decided("reject")]);
    expect(r.value).toBe("rejected");
    expect(r.action.decision).toMatchObject({ decision: "reject", buttonId: "deny" });
  });

  it("requested → expired; a decision after that is ignored", () => {
    expect(statusAfter([expired()]).value).toBe("expired");
    expect(statusAfter([expired(), decided("approve")]).value).toBe("expired");
  });

  it("approved, then expired at run time", () => {
    expect(statusAfter([decided("approve"), expired()]).value).toBe("expired");
  });

  it("started, then unknown (the restart's own finish)", () => {
    const r = statusAfter([decided("approve"), started(), finished("unknown")]);
    expect(r.value).toBe("unknown");
    expect(r.action.outcome).toBe("unknown");
  });

  it("the first decision wins: a second one is ignored", () => {
    expect(statusAfter([decided("reject"), decided("approve")]).value).toBe("rejected");
    expect(statusAfter([decided("approve"), decided("reject")]).value).toBe("approved");
  });

  it("a decision for other args, or past the deadline, does not approve", () => {
    expect(statusAfter([decided("approve", { argsHash: "other" })]).value).toEqual({
      requested: "waitingForDecision",
    });
    expect(statusAfter([decided("approve", {}, T0 + 3_600_000)]).value).toEqual({
      requested: "waitingForDecision",
    });
  });

  it("the expiry timer moves it to expiring, and its event to expired", () => {
    const s0 = startAction(recordOf(request()));
    const s1 = stepAction(s0, { type: "xstate.done.actor", actorId: "expiry", output: undefined } as never);
    expect(s1.value).toEqual({ requested: "expiring" });
    expect(stepAction(s1, expired()).value).toBe("expired");
  });

  it("restores each status into its own state (a restart)", () => {
    for (const status of ["requested", "approved", "started", "finished", "rejected", "expired", "unknown"] as const) {
      const s = startAction({ ...recordOf(request()), status });
      const value = typeof s.value === "string" ? s.value : Object.keys(s.value)[0];
      expect(value).toBe(status);
    }
  });

  it("ignores events of calls it does not know (a peer without the request)", () => {
    const { snapshots } = foldActions([decided("approve")]);
    expect(snapshots.size).toBe(0);
  });

  it("links the card: the server's message caused by the request, naming it", () => {
    const card: ServerEvent = {
      ...ev("MessageCreatedEvent", { content: "x", role: "assistant", metadata: { actionId: REQ } }),
      causationId: REQ,
    };
    const fake: ServerEvent = {
      ...ev("MessageCreatedEvent", { content: "x", role: "assistant", metadata: { actionId: REQ } }),
      causationId: "something-else",
    };
    const { cards } = foldActions([request(), card, fake]);
    expect([...cards]).toEqual([[card.id, REQ]]);
  });
});

describe("which press decides", () => {
  const open = { status: "requested" as const, node: "node-a", expiresAt: T0 + 3_600_000 };
  const press = (data: Record<string, unknown>, source: "client" | "server" = "client", timestamp = T0 + 1_000) => ({
    source,
    timestamp,
    data: { messageId: "card-1", selected: "Approve", ...data },
  });

  it("the user's own Approve or Deny button, on the server that parked it", () => {
    expect(decisionOf(press({ buttonId: "approve" }), open, "node-a")).toEqual({
      decide: true,
      decision: "approve",
      buttonId: "approve",
    });
    expect(decisionOf(press({ buttonId: "deny", selected: "Deny" }), open, "node-a")).toMatchObject({
      decide: true,
      decision: "reject",
    });
  });

  it("Always allow approves, except for an always-ask tool; never from a server", () => {
    expect(decisionOf(press({ buttonId: "always" }), open, "node-a")).toEqual({
      decide: true,
      decision: "approve",
      buttonId: "always",
    });
    expect(decisionOf(press({ buttonId: "always" }), { ...open, policy: "always-ask" }, "node-a")).toEqual({
      decide: false,
      reason: "no_button",
    });
    expect(decisionOf(press({ buttonId: "always" }, "server"), open, "node-a")).toMatchObject({ decide: false });
  });

  it("not a server's selection: a typed 'approve' or 'sure' matched by the classifier, a plugin's emit", () => {
    expect(decisionOf(press({ buttonId: "approve" }, "server"), open, "node-a")).toEqual({
      decide: false,
      reason: "not_a_client",
    });
    expect(decisionOf(press({ selected: "sure" }, "server"), open, "node-a")).toMatchObject({ decide: false });
  });

  it("not a press without a button id, or naming another button", () => {
    expect(decisionOf(press({}), open, "node-a")).toEqual({ decide: false, reason: "no_button" });
    expect(decisionOf(press({ buttonId: "0" }), open, "node-a")).toEqual({ decide: false, reason: "no_button" });
    expect(decisionOf(press({ selected: null }), open, "node-a")).toEqual({ decide: false, reason: "no_button" });
  });

  it("not on another server, not twice, not late", () => {
    expect(decisionOf(press({ buttonId: "approve" }), open, "node-b")).toMatchObject({
      reason: "not_decided_here",
    });
    expect(decisionOf(press({ buttonId: "approve" }), { ...open, status: "approved" }, "node-a")).toMatchObject({
      reason: "not_open",
    });
    expect(decisionOf(press({ buttonId: "approve" }, "client", T0 + 3_600_000), open, "node-a")).toMatchObject({
      reason: "late",
    });
  });
});

describe("the card", () => {
  it("says what it asks in its content, and draws the args as rows, nested ones as JSON", () => {
    expect(cardContent("delete_task", { id: 42, title: "Buy milk" })).toBe(
      "Approve delete_task? id: 42 · title: Buy milk",
    );
    expect(approvalCard({ title: "delete_task", owner: "tasks", shownArgs: { id: 42, tags: ["a"], when: { d: 1 } } })).toEqual({
      title: "delete_task",
      icon: "🔐",
      subtitle: "tasks",
      tone: "warning",
      body: [
        {
          kind: "keyValue",
          rows: [
            { key: "id", value: "42" },
            { key: "tags", value: '["a"]' },
            { key: "when", value: '{"d":1}' },
          ],
        },
      ],
    });
  });

  it("has the approval prompt: three buttons (two for always-ask), exact, first answer, never typed", () => {
    expect(approvalPrompt(3_600_000, false).buttons.map((b) => b.id)).toEqual(["approve", "deny"]);
    expect(approvalPrompt()).toEqual({
      kind: "approval",
      buttons: [
        { id: "approve", label: "Approve", role: "approve" },
        { id: "deny", label: "Deny", role: "deny" },
        { id: "always", label: "Always allow", role: "always" },
      ],
      match: "exact",
      closedByOtherMessages: false,
      firstAnswerWins: true,
      lateAnswersIgnored: true,
      cancelledByHandlerFailure: false,
      capturesComposer: false,
      answerableAfterReload: true,
      timeoutMs: 3_600_000,
      pushCategory: "LAIKA_APPROVAL",
    });
  });

  it("cuts a result to 2,000 characters, and words each end in one line", () => {
    expect(resultText("x".repeat(5000))).toHaveLength(2000);
    expect(resultText({ ok: 1 })).toBe('{"ok":1}');
    const base = { title: "delete_task", outcome: undefined, result: undefined, error: undefined };
    expect(outcomeLine({ ...base, status: "rejected" })).toBe("Denied: delete_task was not done.");
    expect(outcomeLine({ ...base, status: "expired" })).toContain("was not done");
    expect(outcomeLine({ ...base, status: "unknown" })).toContain("won't run it again");
  });

  it("hashes args by their canonical JSON: key order does not matter", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
    expect(argsHashOf({ b: 1, a: 2 })).toBe(argsHashOf({ a: 2, b: 1 }));
    expect(argsHashOf({ a: 1 })).not.toBe(argsHashOf({ a: 2 }));
  });
});
