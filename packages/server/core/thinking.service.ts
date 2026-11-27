import { Context, Duration, Effect, Fiber, Layer, Ref } from "effect";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { MessageCreatedEvent } from "@laika/shared/events";
import { AppConfig } from "../runtime/runtime.config";
import { CausationRef, getCausation, withCausation } from "../runtime/runtime.causation";
import { Events, type ServerEvent } from "../events/events.service";

/**
 * The wire event type the web client already knows how to fold into its
 * `thinking` UI state (see web/server-events/server-events.class.ts — `case
 * "ThinkingEvent"`). Its `data` is the bare status string, or `null` to clear.
 */
export const THINKING_EVENT_TYPE = "ThinkingEvent";

const TIMEOUT_MESSAGE =
  "⏱️ This is taking longer than expected, so I stopped waiting. Please try again.";

/**
 * Drives the transient "what is Laika doing right now" status shown under the
 * last message. It is **broadcast-only** — `Events.publish` pushes it onto the
 * SSE bus WITHOUT appending to the append-only log, so a high-frequency,
 * throwaway status never pollutes the log or replays on reconnect.
 *
 * Lifecycle: `begin()` shows the default "Thinking..." when an AI op starts
 * (only if nothing is set, so it never clobbers a skill's custom text); skills
 * call `set("…")` for relevant text; the dispatcher/responder `clear()` it back
 * to null when the handler completes.
 *
 * **Idle watchdog.** The dispatcher clears the status via `Effect.ensuring` when
 * a handler settles — but a handler whose Promise never settles (a genuinely
 * stuck skill; JS can't cancel a hung Promise) would leave the status lit
 * forever and the UI stuck "Thinking…". So every non-null update (re)arms a
 * daemon that, after `THINKING_TIMEOUT_MS` of silence, force-clears the status
 * and posts a timeout message. Any further update resets the clock, so a skill
 * doing long work that keeps reporting progress is never cut off.
 *
 * A single process-wide `Ref` is enough — Laika is a single-user assistant, so
 * overlapping reply chains are rare and a coarse status is acceptable.
 */
const makeThinking = Effect.gen(function* () {
    const events = yield* Events;
    const timeoutMs = yield* AppConfig.thinkingTimeoutMs;
    const current = yield* Ref.make<string | null>(null);
    const watchdog = yield* Ref.make<Fiber.Fiber<void, never> | null>(
      null,
    );

    const broadcast = (text: string | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        const causationId = yield* getCausation;
        const event: ServerEvent<string | null> = {
          id: uuidv7(),
          type: THINKING_EVENT_TYPE,
          causationId,
          timestamp: Date.now(),
          source: "server",
          data: text,
        };
        yield* events.publish(event);
      });

    const cancelWatchdog: Effect.Effect<void> = Effect.gen(function* () {
      const fiber = yield* Ref.getAndSet(watchdog, null);
      if (fiber) yield* Fiber.interrupt(fiber);
    });

    // Force-clear a stuck status and tell the user — but only if we're still
    // "thinking" (no update or clear landed in the meantime). Chained to the
    // same cause as the work that stalled.
    const fireTimeout = (causationId: string | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        const now = yield* Ref.get(current);
        if (now === null) return;
        yield* Ref.set(current, null);
        yield* Effect.logWarning(
          `Thinking watchdog: no status update for ${timeoutMs}ms — clearing and reporting a timeout`,
        );
        yield* withCausation(
          causationId,
          Effect.gen(function* () {
            yield* broadcast(null);
            yield* events
              .emit({
                type: MessageCreatedEvent.type,
                data: {
                  content: TIMEOUT_MESSAGE,
                  role: "assistant" as const,
                  type: "text" as const,
                  metadata: null,
                },
              })
              .pipe(
                Effect.asVoid,
                Effect.orElseSucceed(() => undefined),
              );
          }),
        );
      });

    // (Re)arm the idle watchdog: interrupt any pending one, then fork a daemon
    // that fires the timeout after `timeoutMs` of no further updates. `forkDaemon`
    // detaches it from the calling fiber so it outlives the `set` call.
    const armWatchdog: Effect.Effect<void> = Effect.gen(function* () {
      yield* cancelWatchdog;
      const causationId = yield* getCausation;
      const fiber = yield* Effect.forkDetach(
        Effect.sleep(Duration.millis(timeoutMs)).pipe(
          Effect.andThen(fireTimeout(causationId)),
        ),
      );
      yield* Ref.set(watchdog, fiber);
    });

    /** Set the status text (or null) and broadcast it. Used for custom text. */
    const set = (text: string | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Ref.set(current, text);
        yield* broadcast(text);
        // A non-null status (re)starts the idle clock; clearing stops it.
        yield* text === null ? cancelWatchdog : armWatchdog;
      });

    /** Show the default status, but only when nothing is currently shown. */
    const begin = (): Effect.Effect<void> =>
      Effect.gen(function* () {
        const now = yield* Ref.get(current);
        if (now === null) yield* set("Thinking...");
      });

    /** Reset back to idle (null). */
    const clear = (): Effect.Effect<void> => set(null);

    return { set, begin, clear };
  });

export class Thinking extends Context.Service<
  Thinking,
  Effect.Success<typeof makeThinking>
>()("Thinking") {
  static readonly Default = Layer.effect(Thinking)(makeThinking);
}