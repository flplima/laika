import { Effect, Layer, Runtime, Scope } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CausationRef } from "../runtime/runtime.causation";
import { EventLog } from "./events.log";
import { Events, subscribeWithCausation } from "./events.service";
import { MessageCreatedEvent } from "@laika/shared/events";

import { TestConfigLayer } from "../tests/test-runtime";

const run = <A, E>(
  effect: Effect.Effect<A, E, Events | EventLog | Scope.Scope>,
): Promise<A> => {
  const tmp = path.join(
    os.tmpdir(),
    `laika-causation-${Date.now()}-${Math.random()}.sqlite`,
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

describe("Causation chain", () => {
  it("multi-hop chain: A → B → C all linked via causationId", async () => {
    const result = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;

        // Subscriber that, on hop, emits the next hop.
        const fiber = yield* Effect.forkChild(
          subscribeWithCausation(MessageCreatedEvent, (event) =>
            event.data.role === "user"
              ? events
                  .emit({
                    type: MessageCreatedEvent.type,
                    data: {
                      content: "B",
                      role: "assistant",
                      type: "text",
                    },
                  })
                  .pipe(Effect.asVoid)
              : event.data.content === "B"
                ? events
                    .emit({
                      type: MessageCreatedEvent.type,
                      data: {
                        content: "C",
                        role: "system",
                        type: "text",
                      },
                    })
                    .pipe(Effect.asVoid)
                : Effect.void,
          ),
        );
        yield* Effect.sleep("50 millis");

        const a = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "A", role: "user", type: "text" },
        });
        yield* Effect.sleep("150 millis");

        const all = yield* log.all();
        return { rootId: a.id, all };
      }),
    );
    const byContent = (c: string) =>
      result.all.find((e) => (e.data as { content: string }).content === c);
    const a = byContent("A")!;
    const b = byContent("B")!;
    const c = byContent("C")!;
    expect(a.causationId).toBeNull();
    expect(b.causationId).toBe(a.id);
    expect(c.causationId).toBe(b.id);
  });

  it("skill-bridge mechanism: Runtime captured under Effect.locally preserves CausationRef across runPromise", async () => {
    // This is the exact bridge used by skills/skills.registry.ts:
    //   1. Subscriber wraps handler in Effect.locally(CausationRef, event.id).
    //   2. Inside the handler, Effect.context<never>() captures a Context
    //      whose services include CausationRef = event.id.
    //   3. Skill capability does runPromise(provideContext(emit(...), ctx)).
    //   4. The new fiber inherits that context, so
    //      events.emit reads CausationRef = event.id and the emitted event
    //      is correctly chained.
    // If this test ever regresses, every skill emit loses causation.
    const result = await run(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;

        const parent = yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: "parent", role: "user", type: "text" },
        });

        const childCtx = yield* Effect.provideService(
          Effect.context<never>(),
          CausationRef,
          parent.id as string | null,
        );

        yield* Effect.promise(() =>
          Effect.runPromise(
            Effect.provideContext(
              events
                .emit({
                  type: MessageCreatedEvent.type,
                  data: { content: "child", role: "assistant", type: "text" },
                })
                .pipe(Effect.asVoid),
              childCtx,
            ),
          ),
        );

        const all = yield* log.all();
        return { parentId: parent.id, all };
      }),
    );
    const child = result.all.find(
      (e) => (e.data as { content: string }).content === "child",
    )!;
    expect(child.causationId).toBe(result.parentId);
  });
});
