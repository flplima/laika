/**
 * Tests for the app machine's pure logic (./app.actions.ts) and for the
 * statechart runtime's execution order — run without an actor, a renderer or Effect.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { Step } from "@laika/shared/statecharts/statechart.runtime";
import type { ChatMessage, QueuedMessage } from "../services/chat-data.schema";
import {
  actions,
  guards,
  initialContext,
  SECRET_MASK,
  updateMetadata,
} from "./app.actions";
import type { Context } from "./app.types";

const submitted = { type: "DRAFT_SUBMITTED", data: {} } as const;

const message = (id: string, metadata?: string): ChatMessage => ({
  id,
  type: "text",
  content: id,
  role: "assistant",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...(metadata !== undefined ? { metadata } : {}),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("submitting a draft resolves the id up front, so the bubble and the post share it", () => {
  const patch = actions.postDraftOnline({
    context: { ...initialContext, draft: "hi" },
    event: submitted,
  }) as Partial<Context>;
  assert.equal(patch.outbox!._tag, "InFlight");
  const posted = (patch.outbox as { message: QueuedMessage }).message;
  assert.match(posted.messageId, UUID);
  assert.equal(patch.pendingMessages![0]!.id, posted.messageId);
  const kept = actions.queueDraftOffline({
    context: { ...initialContext, draft: "hi", nextDraftId: "m1" },
    event: submitted,
  }) as Partial<Context>;
  assert.equal(kept.queuedMessage!.messageId, "m1");
  assert.match(kept.queuedMessage!.causationId, UUID);
  // A secret reply is caused by the request that asked for it.
  const secret = actions.queueDraftOffline({
    context: {
      ...initialContext,
      draft: "hunter2",
      composerMode: { _tag: "AwaitingSecret", messageId: "ask", prompt: "?" },
    },
    event: submitted,
  }) as Partial<Context>;
  assert.equal(secret.queuedMessage!.causationId, "ask");
  assert.equal(secret.queuedMessage!.secret, true);
});

test("flushQueuedMessage shows only the mask for a secret", () => {
  const context: Context = {
    ...initialContext,
    queuedMessage: {
      messageId: "m1",
      content: "hunter2",
      role: "user",
      causationId: "c",
      secret: true,
    },
  };
  const patch = actions.flushQueuedMessage({
    context,
    event: { type: "SERVER_CONNECTION_ESTABLISHED", data: {} },
  }) as Partial<Context>;
  assert.equal(patch.queuedMessage, null);
  assert.equal(patch.pendingMessages![0]!.content, SECRET_MASK);
  assert.equal(patch.pendingMessages![0]!.type, "secret");
  assert.equal(
    actions.flushQueuedMessage({
      context: initialContext,
      event: { type: "SERVER_CONNECTION_ESTABLISHED", data: {} },
    }),
    undefined,
  );
});

test("addSavedMessage folds a save once and clears its pending twin", () => {
  const context: Context = {
    ...initialContext,
    pendingMessages: [message("b")],
    lastMessageId: "c",
  };
  const event = {
    type: "MESSAGE_SAVED_ON_DATABASE",
    data: { message: message("b") },
  } as const;
  const patch = actions.addSavedMessage({ context, event }) as Partial<Context>;
  assert.deepEqual(
    patch.messages!.map((m) => m.id),
    ["b"],
  );
  assert.deepEqual(patch.pendingMessages, []);
  assert.equal(patch.lastMessageId, "c"); // never moves the cursor backwards
  // Saved again (a touched question): replaced in place, never duplicated.
  const touched = { ...message("b"), metadata: '{"answered":true}' };
  const again = actions.addSavedMessage({
    context: { ...context, messages: [message("a"), message("b")] },
    event: { ...event, data: { message: touched } },
  }) as Partial<Context>;
  assert.deepEqual(
    again.messages!.map((m) => m.id),
    ["a", "b"],
  );
  assert.equal(again.messages![1]!.metadata, '{"answered":true}');
});

test("updateMetadata leaves the list untouched when there is nothing to update", () => {
  const list = [message("a", "{not json"), message("b")];
  assert.equal(
    updateMetadata(list, "a", () => {}),
    list,
  );
  assert.equal(
    updateMetadata(list, "b", () => {}),
    list,
  );
  assert.equal(
    updateMetadata(list, "zz", () => {}),
    list,
  );
  const updated = updateMetadata([message("a", "{}")], "a", (m) => (m.answered = true));
  assert.equal(updated[0]!.metadata, '{"answered":true}');
});

test("markQuestionAnswered records the choice, or null for a cancel", () => {
  const context: Context = {
    ...initialContext,
    messages: [message("q", "{}")],
  };
  const chosen = actions.markQuestionAnswered({
    context,
    event: {
      type: "MESSAGE_ACTION_SELECTED",
      data: { messageId: "q", selected: "Snooze" },
    } as any,
  }) as Partial<Context>;
  assert.deepEqual(JSON.parse(chosen.messages![0]!.metadata!), {
    answered: true,
    selected: "Snooze",
  });
  const cancelled = actions.markQuestionAnswered({
    context,
    event: {
      type: "CANCEL_PENDING_QUESTION",
      data: { messageId: "q" },
    } as any,
  }) as Partial<Context>;
  assert.deepEqual(JSON.parse(cancelled.messages![0]!.metadata!), {
    answered: true,
    selected: null,
  });
});

test("markLive keeps the session's first catch-up, so a reconnect doesn't age questions into history", () => {
  const live = (serverTimestamp: number) =>
    ({ type: "SERVER_INITIALIZED_CLIENT", data: { serverTimestamp } }) as any;
  const first = actions.markLive({
    context: initialContext,
    event: live(100),
  }) as Partial<Context>;
  assert.equal(first.serverInitializedAt, 100);
  const again = actions.markLive({
    context: {
      ...initialContext,
      serverInitializedAt: 100,
      replay: { total: 20, loaded: 3 },
    },
    event: live(500),
  }) as Partial<Context>;
  assert.equal(again.serverInitializedAt, 100);
  assert.equal(again.replay, null);
});

test("canSubmitDraft only blocks a draft id that is already pending, or an empty draft", () => {
  const context: Context = {
    ...initialContext,
    draft: "hi",
    pendingMessages: [message("m1")],
  };
  const can = (c: Context) => guards.canSubmitDraft({ context: c, event: submitted });
  assert.equal(can({ ...context, nextDraftId: "m1" }), false);
  assert.equal(can({ ...context, nextDraftId: "m2" }), true);
  assert.equal(can({ ...context, nextDraftId: null }), true);
  assert.equal(can({ ...context, draft: "   " }), false);
});

test("Step threads context through executable content in document order", () => {
  const enqueued: { args: { context: Context } }[] = [];
  const enq = Object.assign(
    (_fn: unknown, args: { context: Context }) => enqueued.push({ args }),
    {
      raise() {},
      cancel() {},
      log() {},
    },
  );
  const queued: QueuedMessage = {
    messageId: "m1",
    content: "hi",
    role: "user",
    causationId: "c",
  };
  const s = new Step(
    {
      context: { ...initialContext, queuedMessage: queued },
      event: { type: "SERVER_CONNECTION_ESTABLISHED", data: {} },
      actions: { postQueuedMessage: () => {} },
    },
    enq,
  );
  s.effect("postQueuedMessage");
  s.action(actions.enterConnected as any);
  s.action(actions.flushQueuedMessage as any);
  const result = s.transition();
  assert.equal(enqueued[0]!.args.context.queuedMessage!.messageId, "m1");
  assert.equal(result.context.queuedMessage, null);
  assert.deepEqual(result.context.outbox, { _tag: "InFlight", message: queued });
  assert.equal(result.context.connectionPhase._tag, "CatchingUp");
  assert.equal(result.context.pendingMessages[0].id, "m1");
});

test("recoverOutbox restores the in-flight message to the outbox and clears replay and thinking on disconnect", () => {
  const inFlight: QueuedMessage = {
    messageId: "m-flight",
    content: "retry me",
    role: "user",
    causationId: "c-1",
  };
  const context: Context = {
    ...initialContext,
    replay: { total: 50, loaded: 10 },
    thinking: "Thinking…",
    pendingMessages: [message("m-flight"), message("m-other")],
    outbox: { _tag: "InFlight", message: inFlight },
  };
  const patch = actions.recoverOutbox({
    context,
    event: { type: "SERVER_CONNECTION_LOST", data: { reason: "drop" } },
  }) as Partial<Context>;
  assert.equal(patch.replay, null);
  assert.equal(patch.thinking, null);
  assert.deepEqual(patch.queuedMessage, inFlight);
  assert.deepEqual(patch.outbox, { _tag: "QueuedOffline", message: inFlight });
  assert.deepEqual(
    patch.pendingMessages!.map((m) => m.id),
    ["m-other"],
  );
});

const panels = [
  {
    plugin: "builds",
    title: "Builds",
    rows: [{ id: "web", title: "web", detail: "running", dot: "running" as const }],
  },
];

test("the drawer's panels: stored as answered, cleared by a move to another server and by a reset", () => {
  const stored = actions.storeSidebarPanels({
    context: initialContext,
    event: { type: "SIDEBAR_PANELS_LOADED", data: { panels } },
  }) as Partial<Context>;
  assert.deepEqual(stored.sidebarPanels, panels);
  const context = { ...initialContext, sidebarPanels: panels };
  const change = (moved: boolean) =>
    actions.storeServer({
      context,
      event: {
        type: "SERVER_CHANGED",
        data: { baseUrl: "https://b.example/api", node: "b", multiple: true, moved },
      },
    }) as Partial<Context>;
  assert.ok("sidebarPanels" in change(true));
  assert.equal(change(true).sidebarPanels, undefined);
  assert.ok(!("sidebarPanels" in change(false)));
  const reset = actions.resetChat({
    context,
    event: { type: "DATABASE_RESET_COMPLETED", data: {} },
  }) as Partial<Context>;
  assert.ok("sidebarPanels" in reset);
  assert.equal(reset.sidebarPanels, undefined);
});

test("a panel row's text goes as the user's message, and the draft on screen stays", () => {
  const tapped = {
    type: "SIDEBAR_PANEL_ROW_TAPPED",
    data: { text: " show web " },
  } as const;
  const context = { ...initialContext, draft: "half typed" };
  const patch = actions.postPanelRowOnline({ context, event: tapped }) as Partial<Context>;
  const posted = (patch.outbox as { message: QueuedMessage }).message;
  assert.equal(posted.content, "show web");
  assert.equal(posted.intent, undefined);
  assert.equal(patch.pendingMessages![0]!.content, "show web");
  assert.equal(patch.draft, undefined);
  const offline = actions.queuePanelRowOffline({ context, event: tapped }) as Partial<Context>;
  assert.equal(offline.outbox!._tag, "QueuedOffline");
  assert.equal(guards.canSendPanelRow({ context, event: tapped }), true);
  assert.equal(
    guards.canSendPanelRow({
      context: {
        ...context,
        composerMode: { _tag: "AwaitingSecret", messageId: "s" },
      } as Context,
      event: tapped,
    }),
    false,
  );
  assert.equal(
    guards.canSendPanelRow({
      context,
      event: { type: "SIDEBAR_PANEL_ROW_TAPPED", data: { text: "  " } },
    }),
    false,
  );
});
