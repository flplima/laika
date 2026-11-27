import { Effect, Stream } from "effect";
import type { Scope } from "effect/Scope";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";

/**
 * Keep a state projection (plugin storage, memory, push subscriptions) in
 * step with the event log: catch up on every event of `types` that arrived
 * after `fromSeq`, then follow local AND replicated events live.
 *
 * The live subscription is taken before the catch-up, so an event appended in
 * between is applied twice at worst; every projection here is last-write-wins
 * by event id, which makes that harmless (and makes a replicated event that is
 * older than what is already applied a no-op).
 *
 * `markSeq` records how far the projection got, so the next boot resumes
 * there. `apply` must not fail: a projection logs and moves on.
 */
export const followEvents = <R>(opts: {
  readonly label: string;
  readonly types: ReadonlySet<string>;
  readonly fromSeq: number;
  readonly apply: (event: ServerEvent) => Effect.Effect<void, never, R>;
  readonly markSeq?: (seq: number) => Effect.Effect<void>;
}): Effect.Effect<void, never, EventLog | Events | Scope | R> =>
  Effect.gen(function* () {
    const log = yield* EventLog;
    const events = yield* Events;
    const live = yield* events.subscribeAllQueue;
    const mark = opts.markSeq ?? (() => Effect.void);

    let lastSeq = opts.fromSeq;
    yield* Stream.runForEach(log.streamAfterSeq(opts.fromSeq), (event) => {
      if (typeof event.seq === "number") lastSeq = event.seq;
      return opts.types.has(event.type) ? opts.apply(event) : Effect.void;
    }).pipe(
      Effect.catch((err) =>
        Effect.logError(`${opts.label}: catch-up failed: ${err.message}`),
      ),
    );
    if (lastSeq > opts.fromSeq) yield* mark(lastSeq);

    yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromSubscription(live), (event) =>
        opts.types.has(event.type)
          ? opts.apply(event).pipe(
              Effect.andThen(
                typeof event.seq === "number" ? mark(event.seq) : Effect.void,
              ),
            )
          : Effect.void,
      ),
    );
  });
