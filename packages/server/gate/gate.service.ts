/**
 * ConversationGate — the server's answer to "what is the next user message?":
 * an ordinary message, the answer to a question with buttons, or a secret
 * reply a skill asked for. The rules are statecharts/conversation-gate.machine.json;
 * this file hosts them.
 *
 * ── A projection, not stored state ──────────────────────────────────────────
 * The event log stays the only source of truth. At boot the whole log is
 * folded through the machine with XState's pure `transition()` (no effects,
 * no timers), and the live actor is then restored into that state. Nothing is
 * snapshotted, so nothing can drift from the log, and a restart resumes every
 * open question with its original deadline — the old ask-timeout subscriber
 * lost its timers on every deploy.
 *
 * ── Two copies of one machine, on purpose ───────────────────────────────────
 *  - the live Effect actor owns time and side effects (the deadline, the
 *    "no response" answer), and its transitions are recorded as spans;
 *  - a synchronous mirror folds the same events with `transition()` and
 *    answers queries, so a reader can wait for one specific event to have been
 *    applied. The actor processes its mailbox asynchronously and cannot say
 *    when it has seen a given event.
 * Both are the same deterministic machine fed the same events, so they agree.
 */
import { Context, Duration, Effect, Exit, Layer, Scope, Stream, SubscriptionRef } from "effect";
import { createEffectActor } from "@xstate/effect";
import { initialTransition, transition } from "xstate";
import { recordTransitions } from "@laika/shared/statecharts/statechart.recording";

import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { transitionSpan } from "../runtime/runtime.transition-spans";
import { actions, emptyContext, guards, inputs } from "./gate.actions";
import { actors, effects } from "./gate.effects";
import {
  conversationGateMachineId,
  conversationGateMachineVersion,
  createConversationGateMachine,
} from "./gate.machine";
import type { Context as GateContext, OpenQuestion, OpenSecret } from "./gate.types";

export const gateMachine = createConversationGateMachine({
  context: (input) => input,
  actors,
  actions,
  guards,
  inputs,
  effects,
});

/** The only events the gate reacts to; everything else passes it by. */
const RELEVANT = new Set(["MessageCreatedEvent", "MessageActionSelectedEvent"]);

/** Fold events into the gate's context: the boot-time projection. Pure. */
export const foldGate = (events: Iterable<ServerEvent>): GateContext => {
  let [snapshot] = initialTransition(gateMachine, emptyContext);
  for (const event of events) {
    if (RELEVANT.has(event.type)) [snapshot] = transition(gateMachine, snapshot, event as never);
  }
  return snapshot.context;
};

/** How long a reader waits for the gate to see an event before reading anyway. */
const CATCH_UP_TIMEOUT = Duration.seconds(5);
/** Processed ids remembered for catch-up checks; far more than ever in flight. */
const PROCESSED_WINDOW = 1000;

/** The newest id among the gate's events, so a late arrival can be spotted. */
const newestRelevantId = (events: Iterable<ServerEvent>): string => {
  let max = "";
  for (const e of events) if (RELEVANT.has(e.type) && e.id > max) max = e.id;
  return max;
};

const make = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;

  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there if the fold already saw it). The gate is a
  // reader: it follows local AND replicated events, so a question asked on
  // another server is the pending one here too. Only the server that asked a
  // question auto-cancels it (see gate.effects).
  const subscription = yield* events.subscribeAllQueue;
  const history = yield* Effect.orDie(log.all());
  const folded = new Set(history.map((e) => e.id));
  const restored = foldGate(history);
  let newestId = newestRelevantId(history);

  let mirror = initialTransition(gateMachine, restored)[0];
  const processed = new Set<string>(folded);
  const tick = yield* SubscriptionRef.make(0);

  const services = yield* Effect.context<never>();
  const gateScope = yield* Effect.scope;

  /**
   * The live actor, in a scope of its own so a re-fold can replace it. Its
   * transitions are recorded as spans.
   */
  const startActor = (input: GateContext) =>
    Effect.gen(function* () {
      const scope = yield* Scope.fork(gateScope);
      const actor = yield* createEffectActor(gateMachine, { input }).pipe(
        Scope.provide(scope),
      );
      const stopRecording = recordTransitions(actor, {
        machine: conversationGateMachineId,
        version: conversationGateMachineVersion,
        input,
        onRecord: (record) => {
          Effect.runForkWith(services)(transitionSpan(record));
        },
      });
      yield* Scope.addFinalizer(scope, Effect.sync(stopRecording));
      return { actor, scope };
    });

  let live = yield* startActor(restored);

  /**
   * An event older (by id) than one already applied: it was replicated late.
   * The fold is order-sensitive (which question is on top), so rebuild both
   * the mirror and the actor from the log in id order rather than apply it
   * out of place. Rare: only a replicated event can arrive this way.
   */
  const refold = Effect.gen(function* () {
    const all = yield* Effect.orDie(log.all());
    const context = foldGate(all);
    newestId = newestRelevantId(all);
    mirror = initialTransition(gateMachine, context)[0];
    yield* Scope.close(live.scope, Exit.void);
    live = yield* startActor(context);
    yield* Effect.logInfo(
      `ConversationGate: re-folded ${all.length} events after a late replicated event`,
    );
  });

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(subscription), (event) =>
      Effect.gen(function* () {
        if (folded.has(event.id) || processed.has(event.id)) return;
        if (RELEVANT.has(event.type)) {
          if (event.id < newestId) {
            // The log already holds it (append happens before publish).
            yield* refold;
          } else {
            newestId = event.id;
            [mirror] = transition(gateMachine, mirror, event as never);
            live.actor.send(event as never);
          }
        }
        processed.add(event.id);
        if (processed.size > PROCESSED_WINDOW + folded.size) {
          // Oldest-first iteration order: drop the oldest live ids.
          for (const id of processed) {
            if (folded.has(id)) continue;
            processed.delete(id);
            if (processed.size <= PROCESSED_WINDOW + folded.size) break;
          }
        }
        yield* SubscriptionRef.update(tick, (n) => n + 1);
      }),
    ),
  );

  /** Resolves once the gate has applied `eventId` (or after a timeout). */
  const caughtUp = (eventId: string | undefined): Effect.Effect<void> =>
    !eventId || processed.has(eventId)
      ? Effect.void
      : SubscriptionRef.changes(tick).pipe(
          Stream.filter(() => processed.has(eventId)),
          Stream.take(1),
          Stream.runDrain,
          Effect.timeout(CATCH_UP_TIMEOUT),
          Effect.ignore,
        );

  yield* Effect.log(
    `ConversationGate: restored from ${history.length} events — ` +
      `${restored.openQuestions.length} open question(s), ${restored.openSecrets.length} open secret request(s)`,
  );

  return {
    /**
     * The question the next reply answers, or null. Pass the triggering
     * event's id to read the gate as of that event.
     */
    pendingQuestion: (afterEventId?: string): Effect.Effect<OpenQuestion | null> =>
      Effect.map(caughtUp(afterEventId), () => mirror.context.openQuestions.at(-1) ?? null),

    /**
     * Every open question, newest first: the first is the one
     * {@link pendingQuestion} returns. Pass the triggering event's id to read
     * the gate as of that event.
     */
    openQuestions: (afterEventId?: string): Effect.Effect<ReadonlyArray<OpenQuestion>> =>
      Effect.map(caughtUp(afterEventId), () => [...mirror.context.openQuestions].reverse()),

    /** The secret request the next reply fulfils, or null. */
    pendingSecret: (afterEventId?: string): Effect.Effect<OpenSecret | null> =>
      Effect.map(caughtUp(afterEventId), () => mirror.context.openSecrets.at(-1) ?? null),
  };
});

export class ConversationGate extends Context.Service<
  ConversationGate,
  Effect.Success<typeof make>
>()("ConversationGate") {
  static readonly Default = Layer.effect(ConversationGate)(make);
}
