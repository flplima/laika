import {
  CallEndedEvent,
  CallStartedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type MessageCreatedData,
} from "@laika/shared/events";
import { Clock, Config, Context, Deferred, Effect, Layer, Option, Semaphore, Stream } from "effect";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { withCausation } from "../runtime/runtime.causation";
import { CallInviteError } from "../runtime/runtime.errors";
import {
  blockedBy,
  foldInvite,
  foldInvites,
  inviteMessage,
  normalizeInviteOptions,
  pendingSnooze,
  snoozedAgain,
  snoozesOf,
  snoozeWhen,
  type CallInviteOptions,
  type CallInviteResult,
} from "./calls.invites";

/**
 * Invitations to a call: `ctx.call.invite` sends one, and a snoozed one
 * comes back here. A projection of the log (`calls.invites.ts`), folded at
 * boot and then kept up from the bus, local and replicated events alike.
 *
 * **Who brings a snooze back**: the server that sent the invitation (its
 * `origin`), wherever the user answered it. That server ran the plugin, so
 * it has the mode, and it is the one whose gate expires the invitation. Every
 * other server folds the same snooze and leaves it alone. The comeback
 * message names the invitation it brings back (`snoozedFrom`), which marks
 * the snooze done in every log, across restarts. A snooze that fell due while
 * its server was down comes back at boot if it is less than an hour late, and
 * is dropped otherwise.
 *
 * Answering and declining do nothing here: the client starts the call, and
 * a declined or expired invitation is over. Nothing is ever sent again on its
 * own.
 */
const make = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;
  const timeZone = Option.getOrNull(
    Option.filter(yield* Config.option(Config.String("TZ")), (tz) => tz.trim() !== ""),
  );
  const node = events.node;

  // Subscribe before reading the log; the fold is idempotent, so an event
  // seen twice changes nothing.
  const subscription = yield* events.subscribeAllQueue;
  const history = yield* Effect.orDie(log.all());
  const fold = foldInvites(history);

  /** Calls on the line on THIS server, by id. None at boot. */
  const liveCalls = new Set<string>();
  /** Snoozes dropped for being too late, so the log says so once. */
  const dropped = new Set<string>();
  /** One sender at a time: the check and the emit must not interleave. */
  const lock = Semaphore.makeUnsafe(1);
  let wakeUp = Deferred.makeUnsafe<void>();
  const wake = Effect.suspend(() => Deferred.succeed(wakeUp, undefined));

  const now = Clock.currentTimeMillis;

  const send = (data: MessageCreatedData) =>
    Effect.gen(function* () {
      const event = yield* events.emit({ type: MessageCreatedEvent.type, data });
      // Folded at once, so the next check sees it without waiting for the bus.
      foldInvite(fold, event);
      return event;
    });

  const invite = (
    mode: { readonly id: string; readonly title: string },
    options?: CallInviteOptions,
  ): Effect.Effect<CallInviteResult, CallInviteError> =>
    lock.withPermit(
      Effect.gen(function* () {
        const normal = normalizeInviteOptions(mode.title, options);
        if (!normal.ok) {
          return yield* Effect.fail(
            new CallInviteError({ message: `call.invite(${mode.id}): ${normal.error}` }),
          );
        }
        if (liveCalls.size > 0) return { sent: false, reason: "call_live" } as const;
        const blocked = blockedBy(fold, mode.id, yield* now);
        if (blocked) return { sent: false, reason: blocked } as const;
        const message = inviteMessage(
          { mode: mode.id, title: mode.title, answer: normal.answer, decline: normal.decline },
          normal.state,
        );
        const event = yield* Effect.orDie(send(message));
        yield* Effect.logInfo(`CallInvites: invited to ${mode.id} (${event.id})`);
        return { sent: true, messageId: event.id } as const;
      }),
    );

  /** Bring back what is due; drop what is too late. */
  const fireDue = lock.withPermit(
    Effect.gen(function* () {
      const at = yield* now;
      for (const snooze of snoozesOf(fold, node, at)) {
        const id = snooze.record.id;
        if (snooze.when === "late") {
          if (dropped.has(id)) continue;
          dropped.add(id);
          yield* Effect.logInfo(
            `CallInvites: snooze of ${id} dropped, ${Math.round((at - snooze.dueAt) / 60_000)} min late`,
          );
          continue;
        }
        // A call on the line: it comes back once the call ends.
        if (snooze.when !== "due" || liveCalls.size > 0) continue;
        yield* withCausation(snooze.answer.id, send(snoozedAgain(snooze.record))).pipe(
          Effect.tap((e) => Effect.logInfo(`CallInvites: ${id} snoozed, back as ${e.id}`)),
          Effect.catch((e) => Effect.logError(`CallInvites: bringing back ${id} failed: ${String(e)}`)),
        );
      }
    }),
  );

  /** The next time something falls due here, or null. */
  const nextDue = (at: number): number | null => {
    let soonest: number | null = null;
    for (const s of snoozesOf(fold, node, at)) {
      if (s.when === "wait") soonest = soonest === null ? s.dueAt : Math.min(soonest, s.dueAt);
    }
    return soonest;
  };

  const timer = Effect.gen(function* () {
    for (;;) {
      wakeUp = Deferred.makeUnsafe<void>();
      const signal = wakeUp;
      yield* fireDue;
      const at = yield* now;
      const next = nextDue(at);
      const waitMs = next === null ? 60 * 60_000 : Math.max(0, next - at);
      yield* Effect.raceFirst(Effect.sleep(`${waitMs} millis`), Deferred.await(signal));
    }
  });

  /** "OK, I'll ask again at 18:45": said by the server that brings it back. */
  const acknowledge = (selection: ServerEvent) =>
    Effect.gen(function* () {
      const { messageId } = selection.data as { messageId: string };
      const record = fold.invites.get(messageId);
      if (!record || (record.origin ?? node) !== node) return;
      const snooze = pendingSnooze(fold, record);
      if (!snooze || snooze.answer.id !== selection.id || record.state.snoozeReply === null) return;
      if ((yield* now) >= snooze.dueAt) return;
      const when = snoozeWhen(snooze.dueAt, record.state.snoozeMinutes, timeZone);
      yield* withCausation(
        selection.id,
        events.emit({
          type: MessageCreatedEvent.type,
          data: {
            content: record.state.snoozeReply.replaceAll("{when}", when),
            role: "assistant",
            type: "text",
            metadata: null,
          } satisfies MessageCreatedData,
        }),
      ).pipe(Effect.catch((e) => Effect.logError(`CallInvites: snooze reply failed: ${String(e)}`)));
    });

  const onEvent = (event: ServerEvent) =>
    Effect.gen(function* () {
      if (event.origin === node || event.origin === undefined) {
        const { callId } = (event.data ?? {}) as { callId?: string };
        if (event.type === CallStartedEvent.type && callId) liveCalls.add(callId);
        if (event.type === CallEndedEvent.type && callId) {
          liveCalls.delete(callId);
          yield* wake;
        }
      }
      if (!foldInvite(fold, event)) return;
      if (event.type === MessageActionSelectedEvent.type) yield* acknowledge(event);
      yield* wake;
    });

  yield* Effect.forkScoped(Stream.runForEach(Stream.fromSubscription(subscription), onEvent));
  yield* Effect.forkScoped(timer);

  yield* Effect.log(
    `CallInvites: restored ${fold.invites.size} invitation(s) from ${history.length} events`,
  );

  return {
    /** Send an invitation to `mode`, unless one is open or a call is on. */
    invite,
    /** Bring back the due snoozes now (the timer does this by itself). */
    fireDue,
  };
});

export class CallInvites extends Context.Service<CallInvites, Effect.Success<typeof make>>()(
  "CallInvites",
) {
  static readonly Default = Layer.effect(CallInvites)(make);
}
