import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_MODE, QUICK_MODE } from "./call-audio.fake";
import { actions, guards, initialContext, MAX_TURNS, upsertTurn } from "./call.actions";
import { frameToCallEvent, messageToCallEvent } from "./call.events";
import type { CallTurn, Context } from "./call.types";

const turn = (
  speaker: CallTurn["speaker"],
  text: string,
  final = false,
): CallTurn => ({ speaker, text, final, atSec: 1 });

const context = (patch: Partial<Context> = {}): Context => ({
  ...initialContext,
  ...patch,
});

test("a growing turn replaces its own draft, also while the other side talks", () => {
  let turns = upsertTurn([], turn("assistant", "Hel"));
  turns = upsertTurn(turns, turn("user", "wait"));
  turns = upsertTurn(turns, turn("assistant", "Hello", true));
  assert.deepEqual(
    turns.map((t) => [t.speaker, t.text, t.final]),
    [
      ["assistant", "Hello", true],
      ["user", "wait", false],
    ],
  );
  // The assistant's turn is final: what it says next is a new one.
  turns = upsertTurn(turns, turn("assistant", "And"));
  assert.equal(turns.length, 3);
});

test("only the newest turns are kept", () => {
  let turns: ReadonlyArray<CallTurn> = [];
  for (let i = 0; i < MAX_TURNS + 3; i++)
    turns = upsertTurn(turns, turn("user", `t${i}`, true));
  assert.equal(turns.length, MAX_TURNS);
  assert.equal(turns.at(-1)!.text, `t${MAX_TURNS + 2}`);
});

test("an interruption closes the assistant's turn and leaves the user's open", () => {
  const patch = actions.closeAssistantTurn({
    context: context({ turns: [turn("assistant", "So"), turn("user", "no")] }),
    event: { type: "INTERRUPTED", data: {} },
  });
  assert.deepEqual(
    patch!.turns!.map((t) => t.final),
    [true, false],
  );
});

test("a tool is listed only while it runs", () => {
  const change = (ctx: Context, id: string, status: "started" | "failed") =>
    context({
      ...ctx,
      ...actions.storeTool({
        context: ctx,
        event: { type: "TOOL_CHANGED", data: { id, name: `tool_${id}`, status } },
      }),
    });
  let ctx = change(context(), "a", "started");
  ctx = change(ctx, "b", "started");
  ctx = change(ctx, "a", "failed");
  assert.deepEqual(ctx.tools, [{ id: "b", name: "tool_b" }]);
});

test("a new call starts clean", () => {
  const patch = actions.beginCall({
    context: context({
      modes: [REVIEW_MODE, QUICK_MODE],
      pickerOpen: true,
      muted: true,
      bookmarks: 3,
      endReason: "timer",
    }),
    event: { type: "MODE_SELECTED", data: { modeId: QUICK_MODE.id } },
  });
  assert.deepEqual(
    { ...context(), ...patch },
    { ...initialContext, mode: QUICK_MODE },
  );
});

test("the picker closes when there is nothing left to pick between", () => {
  const patch = actions.storeModes({
    context: context({ pickerOpen: true }),
    event: { type: "MODES_LOADED", data: { modes: [REVIEW_MODE] } },
  });
  assert.equal(patch!.pickerOpen, false);
});

test("a dropped call says what the server last complained about", () => {
  const event = { type: "SESSION_CLOSED", data: {} } as const;
  assert.match(
    actions.storeDropped({ context: context(), event })!.failure!,
    /connection/,
  );
  assert.equal(
    actions.storeDropped({ context: context({ notice: "no key" }), event })!
      .failure,
    "no key",
  );
});

test("a bad end says the server's words, else its own for the reason", () => {
  const failure = (
    reason: "error" | "dropped" | "timer",
    message: string | null = null,
  ) =>
    actions.storeEndFailure({
      context: context({ notice: "a tool is slow" }),
      event: { type: "CALL_ENDED", data: { reason, message } },
    })!.failure;
  assert.equal(failure("dropped", "This call is over."), "This call is over.");
  assert.equal(failure("error"), "a tool is slow");
  assert.equal(failure("dropped"), "The connection dropped.");
  assert.match(failure("timer")!, /while the connection was down/);
});

test("a drop stops the tools and closes the turns; the clock stays", () => {
  const before = context({
    turns: [turn("user", "so"), turn("assistant", "I th")],
    tools: [{ id: "a", name: "find_tasks" }],
    remainingSec: 300,
  });
  const after = {
    ...before,
    ...actions.storeDrop({
      context: before,
      event: { type: "CALL_DROPPED", data: {} },
    }),
  };
  assert.deepEqual(after.tools, []);
  assert.ok(after.turns.every((t) => t.final));
  assert.equal(after.remainingSec, 300);
});

test("only an error or a drop is a bad end", () => {
  const bad = (["user", "timer", "cap", "error", "dropped"] as const).filter(
    (reason) =>
      guards.endedBadly({
        context: context(),
        event: { type: "CALL_ENDED", data: { reason, message: null } },
      }),
  );
  assert.deepEqual(bad, ["error", "dropped"]);
});

test("the resume token never reaches the machine; unknown frames and Msgs do nothing or throw", () => {
  const event = frameToCallEvent({
    type: "started",
    callId: "c",
    resumeToken: "secret-token",
    mode: REVIEW_MODE,
    startedAt: 0,
    limitSec: 600,
  });
  assert.ok(!JSON.stringify(event).includes("secret-token"));
  assert.equal(frameToCallEvent({ type: "later" } as never), null);
  assert.throws(() => messageToCallEvent({ _tag: "Nope" }));
});

test("the screen keeps the newest lines; a tool updates its own line", async () => {
  const { upsertSaidLine, upsertToolLine, MAX_LINES } = await import(
    "./call.actions"
  );
  let state = { lines: [] as Context["lines"], lineSeq: 0 };
  for (let i = 0; i < MAX_LINES + 2; i++) {
    state = upsertSaidLine(state, turn("assistant", `line ${i}`, true));
  }
  assert.equal(state.lines.length, MAX_LINES);
  assert.equal(state.lines.at(-1)?.key, `said-${MAX_LINES + 1}`);
  assert.equal(state.lineSeq, MAX_LINES + 2);

  let lines = upsertToolLine([], { id: "a", name: "x", status: "started" });
  lines = upsertToolLine(lines, { id: "a", name: "x", status: "failed" });
  assert.deepEqual(lines, [
    { kind: "tool", key: "tool-a", name: "x", status: "failed" },
  ]);
});

test("a drop closes what was open on the screen and stops the audio", () => {
  const patch = actions.storeDrop({
    context: context({
      assistantSpeaking: true,
      lines: [
        { kind: "said", key: "said-0", text: "Hel", final: false },
        { kind: "tool", key: "tool-a", name: "x", status: "running" },
      ],
    }),
    event: { type: "CALL_DROPPED", data: {} },
  });
  assert.deepEqual(patch && patch.lines, [
    { kind: "said", key: "said-0", text: "Hel", final: true },
    { kind: "tool", key: "tool-a", name: "x", status: "unknown" },
  ]);
  assert.equal(patch && patch.assistantSpeaking, false);
});
