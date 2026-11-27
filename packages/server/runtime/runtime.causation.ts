import { Context, Effect } from "effect";

/*
 * Fiber-local context, v4 style.
 *
 * Effect v4 has no `FiberRef`: a value that flows down the fiber tree with a
 * default is a `Context.Reference`, which is just a service key that does not
 * have to be provided. That makes `yield* CausationRef` the read (a Reference
 * IS an Effect) and `Effect.provideService` the scoped write, where v3 used
 * `FiberRef.get` and `Effect.locally`.
 */

export const CausationRef = Context.Reference<string | null>("CausationRef", {
  defaultValue: () => null,
});

export const withCausation = <A, E, R>(
  causationId: string | null,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, CausationRef, causationId);

export const getCausation: Effect.Effect<string | null> = CausationRef;

/**
 * Which skill+handler the current fiber is running on, if any. Set by the
 * SkillDispatcher around a handler run so every `Events.emit` performed inside
 * (by the dispatcher or the skill) records its origin in the event log — this
 * is what lets `/api/messages/:id` show *which service* produced an event in
 * the causation stack trace. `null` for events emitted outside a skill (user
 * messages, classifier intents, cron roots).
 */
export interface Origin {
  readonly skill: string;
  readonly handler: string;
}

export const OriginRef = Context.Reference<Origin | null>("OriginRef", {
  defaultValue: () => null,
});

export const withOrigin = <A, E, R>(
  origin: Origin,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.provideService(effect, OriginRef, origin);

export const getOrigin: Effect.Effect<Origin | null> = OriginRef;
