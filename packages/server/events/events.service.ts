import { Context, Effect, Layer, PubSub, Stream } from "effect";
import type { BaseEventJSON, EventClass } from "@laika/shared/base-event.class";
import { getCausation, getOrigin, withCausation } from "../runtime/runtime.causation";
import { EventLog } from "./events.log";
import { EventLogError } from "../runtime/runtime.errors";
import { uuidv7 } from "@laika/shared/uuid-v7";

/**
 * Lightweight server-side event reference. Kept as plain JSON because
 * everything flowing through the bus is wire-shaped (we never need a class
 * instance on the server — handlers receive `data`).
 */
export type ServerEvent<D = unknown> = BaseEventJSON<D>;

export interface EmitInput<D> {
  type: string;
  data: D;
  /** When provided, overrides the inherited causation. Pass `null` to break the chain explicitly. */
  causationId?: string | null;
  /**
   * A UUIDv7 made beforehand (`uuidv7()`), for an event another one must
   * name before it is logged. Make it just before the emit, so ids still
   * sort in the order they are logged. Default: a fresh one.
   */
  id?: string;
}

/**
 * Two channels, one rule. With several servers, every server stores every
 * event, but only the one that first wrote an event (its `origin`) reacts to
 * it:
 *
 *  - **local** (`stream`, `subscribe`, `subscribeQueue`,
 *    {@link subscribeWithCausation}): events this server wrote (`emit`, or a
 *    client POST via `publish`). Everything that produces new events or side
 *    effects subscribes here: classifier, dispatchers, memory, push, threads.
 *  - **all** (`streamAll`, `subscribeAll`, `subscribeAllQueue`): local events
 *    AND events replicated from a peer (`absorb`). Readers subscribe here: the
 *    SSE route, the messages projection, the gate, the schedule projection.
 *
 * With no peers the two carry the same events.
 */
const makeEvents = Effect.gen(function* () {
    const log = yield* EventLog;
    const hub = yield* PubSub.unbounded<ServerEvent>();
    const allHub = yield* PubSub.unbounded<ServerEvent>();

    /**
     * A local event (or a broadcast-only one): both channels. Readers first:
     * a reaction can emit a child event at once, and the child must not
     * reach a reader (a peer's replication stream, above all) before its
     * cause does. A peer that runs a dispatch request reads the triggering
     * event from its own log, so it has to arrive first.
     */
    const publish = (event: ServerEvent): Effect.Effect<void> =>
      PubSub.publish(allHub, event).pipe(
        Effect.andThen(PubSub.publish(hub, event)),
        Effect.asVoid,
      );

    const emit = <D>(
      input: EmitInput<D>,
    ): Effect.Effect<ServerEvent<D>, EventLogError> =>
      Effect.gen(function* () {
        const causationFromFiber = yield* getCausation;
        const causationId =
          input.causationId !== undefined
            ? input.causationId
            : causationFromFiber;
        // Provenance: which skill+handler this fiber is running on (set by the
        // SkillDispatcher). Recorded in the log so the message-details stack
        // trace can show which service produced each event.
        const provenance = yield* getOrigin;
        const draft: ServerEvent<D> = {
          id: input.id ?? uuidv7(),
          type: input.type,
          causationId,
          timestamp: Date.now(),
          source: "server",
          data: input.data,
        };
        const { isNew, seq, origin } = yield* log.append(draft, provenance);
        const event: ServerEvent<D> = { ...draft, origin, seq };
        if (isNew) yield* publish(event);
        return event;
      });

    /**
     * Store an event replicated from a peer and, if it was new here, hand it
     * to the readers only. It keeps its id, type, timestamp, source, causation
     * and origin; `seq` is this server's own. Any type is accepted, including
     * ones this server does not know (a peer running a newer version).
     */
    const absorb = (
      event: ServerEvent & { origin: string },
    ): Effect.Effect<{ isNew: boolean }, EventLogError> =>
      Effect.gen(function* () {
        const { seq: _peerSeq, ...rest } = event;
        const { isNew, seq, origin } = yield* log.appendReplicated(rest);
        if (isNew) yield* PubSub.publish(allHub, { ...rest, origin, seq });
        return { isNew };
      });

    // v4 ships the subscribe-and-stream pair directly, so the old
    // unwrapScoped(map(subscribe, fromQueue)) dance is gone.
    const stream: Stream.Stream<ServerEvent, never> = Stream.fromPubSub(hub);
    const streamAll: Stream.Stream<ServerEvent, never> = Stream.fromPubSub(allHub);

    const byType =
      <D>(cls: EventClass<D>) =>
      (s: Stream.Stream<ServerEvent, never>): Stream.Stream<ServerEvent<D>, never> =>
        s.pipe(Stream.filter((e): e is ServerEvent<D> => e.type === cls.type));

    /** Local events of one class (reactions). */
    const subscribe = <D>(
      cls: EventClass<D>,
    ): Stream.Stream<ServerEvent<D>, never> => byType(cls)(stream);

    /** Local and replicated events of one class (readers). */
    const subscribeAll = <D>(
      cls: EventClass<D>,
    ): Stream.Stream<ServerEvent<D>, never> => byType(cls)(streamAll);

    /**
     * Acquire a PubSub subscription synchronously. The Effect registers the
     * subscription as soon as it's yielded — no events are missed once the
     * calling Effect proceeds past `yield*`. Requires Scope; the subscription
     * is released when the scope closes. Local events only.
     */
    const subscribeQueue: Effect.Effect<
      PubSub.Subscription<ServerEvent>,
      never,
      import("effect/Scope").Scope
    > = PubSub.subscribe(hub);

    /** Like {@link subscribeQueue}, for local AND replicated events. */
    const subscribeAllQueue: Effect.Effect<
      PubSub.Subscription<ServerEvent>,
      never,
      import("effect/Scope").Scope
    > = PubSub.subscribe(allHub);

    return {
      node: log.node,
      emit,
      absorb,
      publish,
      stream,
      streamAll,
      subscribe,
      subscribeAll,
      subscribeQueue,
      subscribeAllQueue,
    };
  });

export class Events extends Context.Service<
  Events,
  Effect.Success<typeof makeEvents>
>()("Events") {
  static readonly Default = Layer.effect(Events)(makeEvents);
}

/**
 * Subscribe to one event class, running the handler under
 * `withCausation(event.id)` so any downstream emit inherits
 * `event.id` as `causationId` automatically. Errors from the handler are
 * logged and swallowed so the subscriber loop never dies.
 *
 * The PubSub subscription is acquired *before* this Effect returns control —
 * so callers can fork it knowing no events are missed once the calling
 * Effect.gen yields past `yield* subscribeWithCausation`. Use it from a
 * Layer scope to start the loop as a supervised background fiber.
 */
export const subscribeWithCausation = <D, E, R>(
  cls: EventClass<D>,
  handle: (event: ServerEvent<D>) => Effect.Effect<void, E, R>,
): Effect.Effect<void, never, Events | R | import("effect/Scope").Scope> =>
  Effect.gen(function* () {
    const events = yield* Events;
    const queue = yield* events.subscribeQueue;
    // At this point the subscription is registered — any subsequent publish
    // will be delivered to `queue` even if we haven't yet started consuming.
    yield* Effect.forkScoped(
      Stream.runForEach(
        Stream.fromSubscription(queue).pipe(
          Stream.filter((e): e is ServerEvent<D> => e.type === cls.type),
        ),
        (event) =>
          withCausation(event.id as string | null, handle(event)).pipe(
            Effect.catch((err) =>
              Effect.logError(
                `subscribeWithCausation error in ${cls.type}: ${String(err)}`,
              ),
            ),
            Effect.catchDefect((defect) =>
              Effect.logError(
                `subscribeWithCausation defect in ${cls.type}: ${String(defect)}`,
              ),
            ),
          ),
      ),
    );
  });
