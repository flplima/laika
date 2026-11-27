/**
 * The messages projection with replicated events: a late event (older id,
 * arriving after newer ones) and a selection that lands before its message
 * both leave the table as a fold in id order would.
 */
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { MessageProjectionLive } from "./messages.projection";
import { MessagesRead } from "./messages.read";

const files = () => {
  const stamp = `${Date.now()}-${Math.random()}`;
  return {
    events: path.join(os.tmpdir(), `laika-proj-ev-${stamp}.sqlite`),
    messages: path.join(os.tmpdir(), `laika-proj-msg-${stamp}.sqlite`),
  };
};

const layerFor = (f: { events: string; messages: string }) =>
  MessageProjectionLive.pipe(
    Layer.provideMerge(MessagesRead.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provide(
      TestConfigLayer({ EVENTS_DB_PATH: f.events, DB_PATH: f.messages, LAIKA_NODE: "node-a" }),
    ),
  );

const run = <A, E>(
  f: { events: string; messages: string },
  effect: Effect.Effect<A, E, Events | EventLog | MessagesRead>,
) => Effect.runPromise(effect.pipe(Effect.provide(layerFor(f))));

const remote = (id: string, type: string, data: unknown): ServerEvent & { origin: string } => ({
  id,
  type,
  causationId: null,
  timestamp: Date.now(),
  source: "server",
  data,
  origin: "node-b",
});

describe("MessageProjection with replicated events", () => {
  it("applies a late message, and a selection that arrived before it", async () => {
    const f = files();
    const question = uuidv7();
    const answer = uuidv7();
    const out = await run(
      f,
      Effect.gen(function* () {
        const events = yield* Events;
        const reads = yield* MessagesRead;
        // A newer local message is already here.
        yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "newer", role: "user", type: "text" },
        });
        // Replicated late and backwards: the answer, then its question.
        yield* events.absorb(
          remote(answer, MessageActionSelectedEvent.type, { messageId: question, selected: "Yes" }),
        );
        yield* events.absorb(
          remote(question, MessageCreatedEvent.type, {
            content: "Sure?",
            role: "assistant",
            type: "text",
            actions: ["Yes", "No"],
          }),
        );
        yield* Effect.sleep("30 millis");
        return { all: yield* reads.all, q: yield* reads.getById(question) };
      }),
    );
    expect(out.all.map((m) => m.content).sort()).toEqual(["Sure?", "newer"]);
    expect(out.q).toMatchObject({ answered: true, selectedAction: "Yes" });

    // A restart catches up by seq, so an event absorbed while the projection
    // was down is applied even though its id is older than every message.
    const older = uuidv7().replace(/^.{8}/, "00000001");
    await Effect.runPromise(
      Effect.gen(function* () {
        const log = yield* EventLog;
        yield* log.appendReplicated(
          remote(older, MessageCreatedEvent.type, { content: "old", role: "user", type: "text" }),
        );
      }).pipe(
        Effect.provide(
          EventLog.Default.pipe(
            Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: f.events, LAIKA_NODE: "node-a" })),
          ),
        ),
      ),
    );
    const after = await run(
      f,
      Effect.gen(function* () {
        const reads = yield* MessagesRead;
        return yield* reads.getById(older);
      }),
    );
    expect(after).toMatchObject({ content: "old" });
    fs.rmSync(f.events, { force: true });
    fs.rmSync(f.messages, { force: true });
  });
});
