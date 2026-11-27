import { Effect, Layer } from "effect";
import { subscribeWithCausation } from "../events/events.service";
import type { EvtCtx } from "./plugins.context";
import { SkillRegistry } from "./plugins.registry";
import { Thinking } from "../core/thinking.service";
import { withOrigin } from "../runtime/runtime.causation";
import { RemoteDispatch } from "./plugins.remote-dispatch";
import type { ServerEvent } from "../events/events.service";

/**
 * Wires every `onEvent` trigger to the event bus — the event-trigger analogue
 * of {@link CronLive} (which runs `onSchedule`). For each registered event
 * entry it subscribes to the trigger's event class; each delivery runs the
 * handler under `CausationRef = event.id` (via {@link subscribeWithCausation})
 * and `OriginRef = {skill,handler}`, so any `reply`/`emit` the handler performs
 * chains off the triggering event and records its provenance.
 *
 * Handler errors are logged and swallowed so one bad handler never tears down
 * the subscriber loop.
 *
 * A handler whose plugin `requires` capabilities this server lacks is sent
 * to a peer that has them, or logged and skipped (plugins.remote-dispatch.ts).
 */
export const EventDispatcherLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* SkillRegistry;
    const remote = yield* RemoteDispatch;

    const runEntry = (
      entry: (typeof registry.eventEntries)[number],
      event: ServerEvent,
    ) =>
        withOrigin(
          { skill: entry.skill, handler: entry.handler },
          Effect.gen(function* () {
            const runtime = yield* Effect.context<never>();
            const ctx = registry.buildEvtContext(
              entry.skill,
              event as unknown as EvtCtx["event"],
              runtime,
            );
            // Only a handler that lit the status clears it. Event handlers run
            // on every matching event, and one that just watches (a relay on
            // every MessageCreatedEvent, say) must not blank the status of a
            // skill still at work.
            let lit = false;
            const lights =
              <A extends unknown[], R>(fn: (...args: A) => R) =>
              (...args: A): R => {
                lit = true;
                return fn(...args);
              };
            ctx.thinking = lights(ctx.thinking);
            ctx.ai = {
              generateText: lights(ctx.ai.generateText),
              analyzeFile: lights(ctx.ai.analyzeFile),
            };
            ctx.agent = { run: lights(ctx.agent.run) };
            ctx.browser = { open: lights(ctx.browser.open) };
            yield* Effect.tryPromise({
              try: async () => {
                await entry.trigger.handler(ctx);
              },
              catch: (cause) => cause,
            }).pipe(
              Effect.catch((cause) =>
                Effect.logError(
                  `Event handler ${entry.id} failed: ${
                    cause instanceof Error ? cause.message : String(cause)
                  }`,
                ),
              ),
              Effect.ensuring(
                Effect.suspend(() =>
                  lit ? Thinking.use((t) => t.clear()) : Effect.void,
                ),
              ),
            );
          }),
        );

    for (const entry of registry.eventEntries) {
      yield* subscribeWithCausation(entry.trigger.cls, (event) =>
        Effect.gen(function* () {
          if (entry.requires?.length) {
            const where = yield* remote.route({
              skill: entry.skill,
              handler: entry.handler,
              requires: entry.requires,
              trigger: "event",
              eventId: event.id,
            });
            if (where !== "here") return;
          }
          yield* runEntry(entry, event);
        }),
      );
    }

    // A peer asked this server to run one: the event is in this log too.
    yield* remote.onRequest(["event"], (request) =>
      Effect.gen(function* () {
        const entry = registry.eventEntries.find(
          (e) => e.skill === request.data.skill && e.handler === request.data.handler,
        );
        const event = yield* remote.triggeringEvent(request);
        if (!entry || !event) {
          yield* Effect.logWarning(
            `EventDispatcher: request ${request.id} for ${request.data.skill}.${request.data.handler}: ${entry ? "event not in this log" : "no such handler here"}; not run`,
          );
          return;
        }
        yield* runEntry(entry, event as ServerEvent);
      }),
    );

    yield* Effect.log(
      `EventDispatcher: wired ${registry.eventEntries.length} onEvent handler(s)`,
    );
  }),
);
