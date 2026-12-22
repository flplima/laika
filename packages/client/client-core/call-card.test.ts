import { test } from "node:test";
import assert from "node:assert/strict";

import { callCardMessage, formatCallTime } from "./call-card";
import { computeComposerMode } from "./app/app.actions";
import { scenarioId, scenarioTimestamp, wireCallEnded } from "./scenarios";
import { ServerEventsConnection } from "./server-events";
import type { ChatMessage } from "./services/chat-data.schema";

test("a card has the title, the time, the bookmarks and the transcript, at the event's time", () => {
  const card = callCardMessage(
    wireCallEnded(3, {
      title: "Weekly review",
      durationSec: 512.7,
      bookmarks: [
        { category: "win", summary: "shipped\n# it", atSec: 4 },
        { category: "", summary: "", atSec: 5 },
      ],
      transcriptAssetId: "a/b.json",
    }),
  );
  assert.deepEqual(
    { ...card, metadata: JSON.parse(card.metadata!) },
    {
      id: scenarioId(3),
      type: "call",
      role: "assistant",
      createdAt: new Date(scenarioTimestamp(3)).toISOString(),
      content: "📞 **Weekly review** · 8:32\n- **win**: shipped # it",
      metadata: {
        attachments: [
          { kind: "url", url: "/api/assets/a%2Fb.json", title: "Transcript" },
        ],
      },
    },
  );
});

test("only an unusual end says why; without a title the mode names it", () => {
  const text = (reason: "user" | "timer" | "cap" | "error" | "dropped") =>
    callCardMessage(wireCallEnded(1, { reason, durationSec: 5 })).content;
  const quiet = "📞 **demo__review** · 0:05";
  assert.equal(text("user"), quiet);
  assert.equal(text("timer"), quiet);
  assert.equal(text("cap"), `${quiet} · cut off at the time limit`);
  assert.equal(text("dropped"), `${quiet} · connection dropped`);
  assert.equal(text("error"), `${quiet} · ended on an error`);
  assert.equal(callCardMessage(wireCallEnded(1)).metadata, undefined);
});

test("an event with nothing in it still makes a card", () => {
  assert.equal(
    callCardMessage({ id: "x", timestamp: 0, data: null }).content,
    "📞 **Call** · 0:00",
  );
  assert.equal(formatCallTime(-3), "0:00");
  assert.equal(formatCallTime(3725), "62:05");
});

test("the stream turns call_ended into a message, and call_started into nothing", () => {
  const seen: Array<{ type: string; data: any }> = [];
  let emit!: (name: string, data: string) => void;
  new ServerEventsConnection((e) => void seen.push(e), {
    apiBaseUrl: "https://a.test/api",
    getClientId: () => "c",
    cursor: { get: () => null, set: () => {} },
    openStream: (_url, h) => {
      emit = h.onEvent;
      return { close: () => {} };
    },
  }).connect();
  const ended = wireCallEnded(2);
  emit("event", JSON.stringify({ ...ended, id: scenarioId(1), type: "call_started" }));
  emit("event", JSON.stringify(ended));
  assert.deepEqual(
    seen.map((e) => [e.type, e.data.message.id, e.data.message.type]),
    [["MESSAGE_RECEIVED_FROM_SERVER", scenarioId(2), "call"]],
  );
});

test("a card after a request for a secret leaves the composer asking for it", () => {
  const secret: ChatMessage = {
    id: scenarioId(1),
    type: "secret_request",
    content: "the key?",
    role: "assistant",
    createdAt: new Date(scenarioTimestamp(1)).toISOString(),
  };
  const card = callCardMessage(wireCallEnded(2)) as ChatMessage;
  assert.equal(computeComposerMode([card, secret], [], 0, null)._tag, "AwaitingSecret");
});

test("the transcript link is shown until the transcript is deleted", () => {
  const ended = (until?: number) =>
    wireCallEnded(1, {
      transcriptAssetId: "t.json",
      ...(until === undefined ? {} : { transcriptKeptUntil: until }),
    });
  const link = (card: { metadata?: string }) => card.metadata !== undefined;
  // No deadline (an older event, or retention off): always there.
  assert.equal(link(callCardMessage(ended(), 9e15)), true);
  assert.equal(link(callCardMessage(ended(2000), 1999)), true);
  assert.equal(link(callCardMessage(ended(2000), 2000)), false);
  assert.equal(link(callCardMessage(ended(2000), 5000)), false);
  // The rest of the card stays.
  assert.match(callCardMessage(ended(2000), 5000).content, /📞/);
});
