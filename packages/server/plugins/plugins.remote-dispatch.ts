/**
 * Capabilities: a plugin that needs something only one server has.
 *
 * A plugin may declare `requires: ["mac-apps"]` (see make-plugin.ts). Every
 * server loads it and routes to it, so the classifier decides the same
 * everywhere; but when a server is about to run one of its handlers and
 * lacks a required capability, it does not run it. Instead:
 *
 *  - a connected peer has them all → it emits a
 *    {@link PluginDispatchRequestedEvent} addressed to that peer (the first
 *    by `LAIKA_SERVERS`, else `LAIKA_PEERS`, order), chained off the
 *    triggering event. The peer, on ABSORBING it, runs the handler exactly as
 *    its own dispatcher would have, with the triggering event read from its
 *    own log (it replicated first: same origin, lower id), under causation =
 *    the request. Its replies are its own events and replicate back.
 *  - a peer has them but is not connected, or none has → it tells the user,
 *    in plain words, what is missing (message and command triggers). Schedule
 *    and event triggers only log: an event handler replying would itself be
 *    an event, and a schedule has no one waiting.
 *
 * **The exception to the origin rule.** Everywhere else only an event's
 * origin reacts to it. A dispatch request is the one event a server reacts
 * to without having written it, and only when it is addressed to it. Each
 * request runs at most once: only a NEW absorb publishes it (a restart or a
 * replayed copy does not), and a request older than {@link STALE_REQUEST_MS}
 * when it arrives (a peer that was asleep) is dropped with a logged reason.
 *
 * The "thinking" status: the requesting server shows "Asking <node>…" and
 * clears it when the target's first reply (or failure) to the request
 * replicates back; if none comes, the Thinking watchdog clears it after
 * `THINKING_TIMEOUT_MS` and says so, as for a hung local handler.
 */
import { Context, Effect, Layer, Stream } from "effect";
import {
  MessageCreatedEvent,
  PluginDispatchRequestedEvent,
  SkillFailedEvent,
  type PluginDispatchRequestedData,
} from "@laika/shared/events";
import { AppConfig } from "../runtime/runtime.config";
import { withCausation } from "../runtime/runtime.causation";
import { Events, type ServerEvent } from "../events/events.service";
import { EventLog } from "../events/events.log";
import { PeerDirectory, meets, type CapablePeers } from "../events/peers.directory";
import { Thinking } from "../core/thinking.service";

/** A request this much older than now when it arrives is not run. */
export const STALE_REQUEST_MS = 5 * 60_000;

export type TriggerKind = PluginDispatchRequestedData["trigger"];

export type Placement =
  | { readonly _tag: "here" }
  | { readonly _tag: "peer"; readonly target: string }
  | {
      readonly _tag: "unreachable";
      readonly missing: ReadonlyArray<string>;
      readonly node: string;
    }
  | { readonly _tag: "nowhere"; readonly missing: ReadonlyArray<string> };

/** Pure: where a handler that needs `requires` runs. */
export const place = (
  requires: ReadonlyArray<string>,
  local: ReadonlyArray<string>,
  capable: CapablePeers,
): Placement => {
  if (meets(local, requires)) return { _tag: "here" };
  const missing = requires.filter((r) => !local.includes(r));
  if (capable.connected?.node) return { _tag: "peer", target: capable.connected.node };
  if (capable.known?.node) {
    return { _tag: "unreachable", missing, node: capable.known.node };
  }
  return { _tag: "nowhere", missing };
};

/** Pure: the plain-words reply when a handler cannot run anywhere now. */
export const unavailableText = (
  skill: string,
  placement: Extract<Placement, { _tag: "unreachable" | "nowhere" }>,
): string => {
  const what = placement.missing.join(", ");
  return placement._tag === "unreachable"
    ? `I can't run "${skill}" right now: it needs ${what}, which only server "${placement.node}" has, and I can't reach it.`
    : `I can't run "${skill}" right now: it needs ${what}, and none of the servers I can reach offers it.`;
};

export type Acceptance =
  | { readonly _tag: "run" }
  | { readonly _tag: "ignore" }
  | { readonly _tag: "stale"; readonly ageMs: number };

/** Pure: whether this server runs a dispatch request it received. */
export const acceptRequest = (
  event: Pick<ServerEvent<PluginDispatchRequestedData>, "data" | "origin" | "timestamp">,
  self: string,
  now: number,
): Acceptance => {
  if (event.data?.target !== self || event.origin === self) return { _tag: "ignore" };
  const ageMs = now - event.timestamp;
  return ageMs > STALE_REQUEST_MS ? { _tag: "stale", ageMs } : { _tag: "run" };
};

export interface RouteInput {
  readonly skill: string;
  readonly handler: string;
  readonly requires: ReadonlyArray<string> | undefined;
  readonly trigger: TriggerKind;
  /** The triggering event (see {@link PluginDispatchRequestedData.eventId}). */
  readonly eventId: string | null;
  readonly firedAt?: number;
}

/** Most outstanding requests remembered for the thinking status. */
const MAX_OUTSTANDING = 100;

const make = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;
  const directory = yield* PeerDirectory;
  const thinking = yield* Thinking;
  const self = yield* AppConfig.node;
  const local = yield* AppConfig.capabilities;

  /** Request ids whose target's reply should clear the thinking status. */
  const outstanding = new Set<string>();

  /**
   * Decide where a handler runs. `"here"`: run it now. `"elsewhere"`: it was
   * sent to a peer (the caller must NOT clear the thinking status: the reply
   * clears it). `"refused"`: the user was told (or it was logged); nothing
   * more to do.
   */
  const route = (
    input: RouteInput,
  ): Effect.Effect<"here" | "elsewhere" | "refused"> =>
    Effect.gen(function* () {
      const requires = input.requires ?? [];
      if (requires.length === 0) return "here" as const;
      const placement = place(requires, local, yield* directory.capable(requires));
      const id = `${input.skill}.${input.handler}`;
      if (placement._tag === "here") return "here" as const;
      const toUser = input.trigger === "message" || input.trigger === "command";
      if (placement._tag === "peer") {
        const request = yield* events.emit({
          type: PluginDispatchRequestedEvent.type,
          data: {
            target: placement.target,
            skill: input.skill,
            handler: input.handler,
            trigger: input.trigger,
            eventId: input.eventId,
            ...(input.firedAt !== undefined ? { firedAt: input.firedAt } : {}),
          } satisfies PluginDispatchRequestedData,
        });
        yield* Effect.logInfo(
          `RemoteDispatch: ${id} needs ${requires.join(", ")}; asked ${placement.target} (${request.id})`,
        );
        if (toUser) {
          if (outstanding.size >= MAX_OUTSTANDING) outstanding.clear();
          outstanding.add(request.id);
          yield* withCausation(request.id, thinking.set(`Asking ${placement.target}…`));
        }
        return "elsewhere" as const;
      }
      const text = unavailableText(input.skill, placement);
      if (toUser) {
        yield* events.emit({
          type: MessageCreatedEvent.type,
          data: { content: text, role: "assistant", type: "text", metadata: null },
        });
      } else {
        yield* Effect.logWarning(`RemoteDispatch: ${input.trigger} ${id} not run. ${text}`);
      }
      return "refused" as const;
    }).pipe(
      Effect.catch((e) =>
        Effect.as(
          Effect.logError(`RemoteDispatch: could not route ${input.skill}.${input.handler}: ${e.message}`),
          "refused" as const,
        ),
      ),
    );

  /**
   * Run `handle` for every request addressed to this server whose trigger is
   * one of `kinds`, under causation = the request. The subscription is taken
   * before this returns, so call it while building a layer. Needs a Scope.
   */
  const onRequest = <E, R>(
    kinds: ReadonlyArray<TriggerKind>,
    handle: (request: ServerEvent<PluginDispatchRequestedData>) => Effect.Effect<void, E, R>,
  ) =>
    Effect.gen(function* () {
      const queue = yield* events.subscribeAllQueue;
      const ran = new Set<string>();
      yield* Effect.forkScoped(
        Stream.runForEach(
          Stream.fromSubscription(queue).pipe(
            Stream.filter(
              (e): e is ServerEvent<PluginDispatchRequestedData> =>
                e.type === PluginDispatchRequestedEvent.type &&
                kinds.includes((e.data as PluginDispatchRequestedData)?.trigger),
            ),
          ),
          (request) =>
            Effect.gen(function* () {
              const verdict = acceptRequest(request, self, Date.now());
              if (verdict._tag === "ignore") return;
              const id = `${request.data.skill}.${request.data.handler}`;
              if (verdict._tag === "stale") {
                yield* Effect.logWarning(
                  `RemoteDispatch: dropped ${request.id} (${id}) from ${request.origin}: ${Math.round(verdict.ageMs / 1000)} s old, past the ${STALE_REQUEST_MS / 1000} s limit`,
                );
                return;
              }
              if (ran.has(request.id)) return;
              ran.add(request.id);
              yield* Effect.logInfo(`RemoteDispatch: running ${id} for ${request.origin} (${request.id})`);
              yield* withCausation(request.id, handle(request));
            }).pipe(
              Effect.catch((err) =>
                Effect.logError(`RemoteDispatch: request ${request.id} failed: ${String(err)}`),
              ),
              Effect.catchDefect((d) =>
                Effect.logError(`RemoteDispatch: request ${request.id} died: ${String(d)}`),
              ),
            ),
        ),
      );
    });

  /**
   * The event a request names, from this log. It replicates before the
   * request (same origin, lower id, readers published first), but give a
   * reordered stream a few seconds before giving up. Null when absent.
   */
  const triggeringEvent = (
    request: ServerEvent<PluginDispatchRequestedData>,
  ): Effect.Effect<ServerEvent | null> =>
    Effect.gen(function* () {
      const id = request.data.eventId;
      if (!id) return null;
      for (let i = 0; i < 20; i++) {
        const found = yield* log.getById(id);
        if (found) return found as ServerEvent;
        yield* Effect.sleep("250 millis");
      }
      return null;
    }).pipe(Effect.catch(() => Effect.succeed(null)));

  // The target's reply (or failure) to one of our requests replicated back:
  // the status this server lit for it can go.
  const replies = yield* events.subscribeAllQueue;
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(replies), (e) =>
      e.origin !== self &&
      e.causationId &&
      outstanding.has(e.causationId) &&
      (e.type === MessageCreatedEvent.type || e.type === SkillFailedEvent.type)
        ? Effect.gen(function* () {
            outstanding.delete(e.causationId as string);
            yield* thinking.clear();
          })
        : Effect.void,
    ),
  );

  return { self, capabilities: local, route, onRequest, triggeringEvent };
});

export class RemoteDispatch extends Context.Service<
  RemoteDispatch,
  Effect.Success<typeof make>
>()("RemoteDispatch") {
  static readonly Default = Layer.effect(RemoteDispatch)(make);
}
