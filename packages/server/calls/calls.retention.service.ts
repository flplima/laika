import { Clock, Context, Effect, Layer } from "effect";
import { Assets } from "../core/assets.service";
import { EventLog } from "../events/events.log";
import { AppConfig } from "../runtime/runtime.config";
import { DAY_MS, expiredTranscripts, parseRetentionDays } from "./calls.retention";

/**
 * Deletes this server's own copy of each call transcript once the call ended
 * more than `CALL_TRANSCRIPT_DAYS` ago. Housekeeping, not a reaction: every
 * server does it for its own disk, nothing is emitted, and nothing is fetched
 * from a peer. Off unless the variable is a positive integer. Runs shortly
 * after boot, then daily; a missing file is fine.
 */
const FIRST_SWEEP_DELAY = "30 seconds";

const make = Effect.gen(function* () {
  const assets = yield* Assets;
  const log = yield* EventLog;
  const days = parseRetentionDays(yield* AppConfig.callTranscriptDays);

  /** One pass: how many transcripts it removed. */
  const sweep = Effect.gen(function* () {
    if (days === null) return 0;
    const events = yield* Effect.orDie(log.all());
    const names = expiredTranscripts(events, yield* Clock.currentTimeMillis, days);
    let removed = 0;
    for (const name of names) if (yield* assets.expire(name)) removed++;
    if (removed > 0) {
      yield* Effect.logInfo(`CallRetention: removed ${removed} transcript(s) older than ${days} day(s)`);
    }
    return removed;
  }).pipe(
    Effect.catchCause((cause) => Effect.logError(`CallRetention: sweep failed: ${String(cause)}`).pipe(Effect.as(0))),
  );

  if (days !== null) {
    yield* Effect.forkScoped(
      Effect.sleep(FIRST_SWEEP_DELAY).pipe(
        Effect.andThen(Effect.forever(sweep.pipe(Effect.andThen(Effect.sleep(`${DAY_MS} millis`))))),
      ),
    );
  }

  return { sweep, days };
});

export class CallRetention extends Context.Service<CallRetention, Effect.Success<typeof make>>()(
  "CallRetention",
) {
  static readonly Default = Layer.effect(CallRetention)(make);
}
