import { Effect, Layer, Stream } from "effect";
import type { BaseEventJSON } from "@laika/shared/base-event.class";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import {
  MessagesRead,
  isActionSelectedEvent,
  isMessageEvent,
} from "./messages.read";

/**
 * Folds MessageCreatedEvent (and MessageActionSelectedEvent) into the messages
 * table. Catches up from the MessagesRead high-water-mark on startup, then
 * live-tails. All persistence is delegated to {@link MessagesRead}.
 */
export const MessageProjectionLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const reads = yield* MessagesRead;
    const log = yield* EventLog;
    const events = yield* Events;

    // Readers see local AND replicated events. Subscribe before catching up,
    // so an event appended in between is applied (twice is harmless: both
    // writes are idempotent).
    const live = yield* events.subscribeAllQueue;

    // Catch up by the log's arrival order. A projection built before `seq`
    // existed resumes from the seq of its newest message instead (the
    // migration numbered the log in id order, so that is the same point).
    const recorded = yield* reads.lastSeq;
    const fromSeq =
      recorded ??
      (yield* reads.maxId.pipe(
        Effect.flatMap((id) => (id ? log.getById(id) : Effect.succeed(null))),
        Effect.map((e) => e?.seq ?? 0),
        Effect.orDie,
      ));
    let last: BaseEventJSON | null = null;
    yield* Stream.runForEach(log.streamAfterSeq(fromSeq), (event) => {
      last = event;
      return isMessageEvent(event)
        ? reads.apply(event)
        : isActionSelectedEvent(event)
          ? reads.applySelection(event)
          : Effect.void;
    });
    // Other event types move the cursor too, once, at the end.
    if (last) yield* reads.markSeen(last);

    yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromSubscription(live), (event) =>
        isMessageEvent(event)
          ? reads.apply(event)
          : isActionSelectedEvent(event)
            ? reads.applySelection(event)
            : Effect.void,
      ),
    );

    yield* Effect.log("MessageProjection: ready");
  }),
);
