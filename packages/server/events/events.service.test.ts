import { Chunk, Effect, Fiber, Layer, Scope, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventLog } from "./events.log";
import { Events, subscribeWithCausation } from "./events.service";
import { MessageCreatedEvent } from "@laika/shared/events";

import { TestConfigLayer } from "../tests/test-runtime";

const run = <A, E>(
  effect: Effect.Effect<A, E, Events | EventLog | Scope.Scope>,
): Promise<A> => {
  const tmp = path.join(
    os.tmpdir(),
    `laika-events-svc-${Date.now()}-${Math.random()}.sqlite`,
  );
  const TestLayer = Events.Default.pipe(
    Layer.provideMerge(EventLog.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: tmp })),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(TestLayer),
      Effect.ensuring(
        Effect.sync(() => {
          try {
            fs.unlinkSync(tmp);
          } catch {
            /* noop */
          }
        }),
      ),
    ),
  );
};

describe("EventsService", () => {
  it("emit appends to log AND publishes to subscribers", async () => {
    const result = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;

        // Start a collector fiber on MessageCreatedEvent.
        const fiber = yield* Effect.forkChild(
          Stream.runCollect(
            events.subscribe(MessageCreatedEvent).pipe(Stream.take(1)),
          ),
        );
        // Tiny delay to ensure subscription is wired.
        yield* Effect.sleep("50 millis");

        yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "hello", role: "assistant", type: "text" },
        });

        const collected = yield* Fiber.join(fiber);
        const arr = collected;
        const totalInLog = yield* log.count();
        return { arr, totalInLog };
      }),
    );
    expect(result.arr).toHaveLength(1);
    expect(result.arr[0].type).toBe(MessageCreatedEvent.type);
    expect(result.arr[0].source).toBe("server");
    expect(result.totalInLog).toBe(1);
  });

  it("subscribeWithCausation propagates event.id as FiberRef causation to nested emits", async () => {
    const result = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;

        // Subscriber that, on receiving the first MessageCreated, emits a follow-up.
        const subFiber = yield* Effect.forkChild(
          subscribeWithCausation(MessageCreatedEvent, (received) =>
            received.data.role === "user"
              ? events
                  .emit({
                    type: MessageCreatedEvent.type,
                    data: {
                      content: "reply",
                      role: "assistant",
                      type: "text",
                    },
                  })
                  .pipe(Effect.asVoid)
              : Effect.void,
          ),
        );
        yield* Effect.sleep("50 millis");

        const root = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "hello", role: "user", type: "text" },
        });

        // Wait for the reply to be appended.
        yield* Effect.sleep("100 millis");
        yield* Fiber.interrupt(subFiber);

        const all = yield* log.all();
        return { rootId: root.id, all };
      }),
    );
    expect(result.all).toHaveLength(2);
    const reply = result.all.find((e) => e.id !== result.rootId);
    expect(reply?.causationId).toBe(result.rootId);
  });
});
