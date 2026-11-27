/**
 * The message window: the model keeps what is on screen plus one page, so a
 * long catch-up costs the same per message whether the history is 100 or
 * 10,000 messages long. Older messages stay in the local database and come
 * back through the `loadOlderMessages` effect when the user scrolls up.
 *
 * Steps run through the app machine with XState's pure `transition`
 * (`previewAppEvent`): no actor, nothing executed.
 */

import { describe, expect, it } from "vitest";
import { initialTransition, transition } from "xstate";
import {
  extractIosScreenText,
  renderIosNativeTree,
} from "../../../view/chat.ios-binding";
import { Message } from "../../../view/chat.model";
import { appMachine, type AppSnapshot } from "../../app-machine";
import type { ChatMessage, ChatModel } from "../../services/chat-data.schema";
import { INITIAL_MESSAGE_PAGE_SIZE } from "../../services/local-database.service";
import { keepRecentWindow, messageWindowSize } from "../app.actions";
import { messageToAppEvent } from "../app.events";
import { toChatModel } from "../app.selectors";

const PAGE = INITIAL_MESSAGE_PAGE_SIZE;

const msgId = (i: number) =>
  `019a0000-0000-7000-8000-${String(i).padStart(12, "0")}`;

const chatMessage = (i: number): ChatMessage => ({
  id: msgId(i),
  content: `backlog message ${i}`,
  role: i % 2 ? "user" : "assistant",
  createdAt: new Date(1_790_000_000_000 + i * 1000).toISOString(),
  type: "text",
});

/** One step of the machine: the next snapshot and the effects it would run. */
const update = (snapshot: AppSnapshot, message: Message) => {
  const [next, effects] = transition(
    appMachine,
    snapshot as never,
    messageToAppEvent(message) as never,
  );
  return { snapshot: next as AppSnapshot, effects };
};

const modelOf = (snapshot: AppSnapshot): ChatModel => toChatModel(snapshot);

/** Replay `n` messages through the machine, as a catch-up does. */
const replay = (n: number): AppSnapshot => {
  let snapshot = initialTransition(appMachine)[0] as AppSnapshot;
  const step = (m: Message) => {
    snapshot = update(snapshot, m).snapshot;
  };
  step(Message.StartedServerReplay({ total: n }));
  for (let i = 1; i <= n; i++) {
    const message = chatMessage(i);
    step(Message.ReceivedMessageFromServer({ message, causationId: "c" }));
    step(Message.SavedMessageOnDatabase({ message }));
  }
  step(Message.InitializedClientFromServer({ serverTimestamp: Date.now() }));
  return snapshot;
};

describe("message window", () => {
  it("is the visible messages plus one page", () => {
    expect(messageWindowSize(undefined)).toBe(2 * PAGE);
    expect(messageWindowSize(3 * PAGE)).toBe(4 * PAGE);
  });

  it("keeps the newest messages by time, whatever order they come in", () => {
    const shuffled = [7, 1, 9, 3, 60, 2, 55].map(chatMessage);
    const many = [
      ...shuffled,
      ...Array.from({ length: 60 }, (_, i) => chatMessage(100 + i)),
    ];
    const kept = keepRecentWindow(many, undefined);
    expect(kept).toHaveLength(2 * PAGE);
    expect(kept[0]!.id).toBe(msgId(159));
    expect(kept.at(-1)!.id).toBe(msgId(159 - 2 * PAGE + 1));
  });

  it("returns the same array when it already fits", () => {
    const few = [chatMessage(2), chatMessage(1)];
    expect(keepRecentWindow(few, undefined)).toBe(few);
  });

  it("stays bounded through a long catch-up and still shows the newest", () => {
    const model = modelOf(replay(2000));
    expect(model.messages).toHaveLength(2 * PAGE);
    expect(model.lastMessageId).toBe(msgId(2000));

    const screen = extractIosScreenText(renderIosNativeTree(model).root);
    expect(screen).toContain("backlog message 2000");
    expect(screen).toContain(`backlog message ${2000 - PAGE + 1}`);
    expect(screen).not.toContain(`backlog message ${2000 - PAGE}\n`);
  }, 60_000);

  it("scrolls up from memory first, then asks the database", () => {
    const snapshot = replay(500);

    // Page 2 is already in the window: no database round trip.
    const first = update(snapshot, Message.RequestedLoadOlderMessages());
    expect(modelOf(first.snapshot).visibleCount).toBe(2 * PAGE);
    expect(first.effects).toHaveLength(0);

    // Page 3 is not: load it from before the oldest message in memory.
    const second = update(first.snapshot, Message.RequestedLoadOlderMessages());
    expect(modelOf(second.snapshot).visibleCount).toBe(3 * PAGE);
    expect(second.effects).toHaveLength(1); // loadOlderMessages
    expect(modelOf(second.snapshot).loadingOlderMessages).toBe(true);

    // The rows come back and are kept: the window grew with visibleCount.
    const older = Array.from({ length: PAGE }, (_, i) =>
      chatMessage(500 - 2 * PAGE - i),
    );
    const loaded = update(
      second.snapshot,
      Message.SucceededLoadOlderMessages({ messages: older }),
    ).snapshot;
    expect(modelOf(loaded).messages).toHaveLength(3 * PAGE);

    // A new message arriving now is measured against the larger window, so
    // the page the user scrolled to is not dropped again.
    const next = modelOf(
      update(
        loaded,
        Message.SavedMessageOnDatabase({ message: chatMessage(501) }),
      ).snapshot,
    );
    expect(next.messages).toHaveLength(3 * PAGE + 1);
    expect(next.messages.length).toBeLessThanOrEqual(
      messageWindowSize(3 * PAGE),
    );
  });
});
