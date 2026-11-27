/**
 * Ask the connected peers whether they already have an event.
 *
 * A client that lost its server mid-send posts the same message (same id) to
 * the next one. If the first server did store it but has not replicated it
 * yet, the second must not take it as its own, or both would answer. Ingest
 * asks here before owning a client event that looks like such a retry (see
 * {@link mayBeRetry}); `GET /api/events/has` is the peer's side.
 *
 * Best effort by design: a peer that is down, slow or answers garbage counts
 * as "does not have it", and the lookup never fails.
 */
import { Clock, Context, Effect, Layer, Option, Redacted } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { PeerDirectory } from "./peers.directory";

/**
 * How old (by the time in its UUIDv7) a client event must be before ingest
 * asks the peers about it. A message sent now is minted milliseconds before
 * its POST lands, so it never waits on the network; a retry after a failover
 * comes at least a failed request later. Clocks further apart than this
 * between a client and its server turn the check off (or on) for that client.
 */
export const RETRY_AGE_MS = 2_000;

/** How long one peer may take to answer `/api/events/has`. */
export const HAS_TIMEOUT_MS = 700;

/** Milliseconds since the epoch embedded in a UUIDv7, or null. */
export const uuidV7Ms = (id: string): number | null => {
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Number.isFinite(ms) ? ms : null;
};

/** Whether an id minted at its UUIDv7 time is old enough to be a retry. */
export const mayBeRetry = (id: string, nowMs: number): boolean => {
  const ms = uuidV7Ms(id);
  return ms !== null && nowMs - ms > RETRY_AGE_MS;
};

class PeerLookupFailed {
  readonly _tag = "PeerLookupFailed";
  constructor(readonly message: string) {}
}

const make = Effect.gen(function* () {
  const directory = yield* PeerDirectory;
  const token = Option.map(yield* AppConfig.peerToken, Redacted.value);
  /** `Authorization: Bearer <LAIKA_PEER_TOKEN>`, as peers.service.ts sends it. */
  const authHeaders: Record<string, string> = Option.isSome(token)
    ? { authorization: `Bearer ${token.value}` }
    : {};

  const askOne = (url: string, id: string): Effect.Effect<boolean> =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(
          `${url}/api/events/has?id=${encodeURIComponent(id)}`,
          {
            headers: authHeaders,
            signal: AbortSignal.any([signal, AbortSignal.timeout(HAS_TIMEOUT_MS)]),
          },
        );
        if (!res.ok) return Promise.reject(new Error(`has ${res.status}`));
        const body = (await res.json()) as { has?: unknown };
        return body.has === true;
      },
      catch: (e) => new PeerLookupFailed(`${url}: ${String(e)}`),
    }).pipe(
      Effect.catch((e) =>
        Effect.logDebug(`Peers: could not ask about ${id}: ${e.message}`).pipe(
          Effect.as(false),
        ),
      ),
    );

  /** Whether any connected peer has `id` in its log. False with no peers. */
  const anyPeerHas = (id: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const peers = (yield* directory.status).filter((p) => p.connected);
      if (peers.length === 0) return false;
      const answers = yield* Effect.forEach(peers, (p) => askOne(p.url, id), {
        concurrency: "unbounded",
      });
      return answers.some(Boolean);
    });

  /**
   * Whether a client event this server does not have should be left to a
   * peer: it is old enough to be a retry and a connected peer has it.
   */
  const ownedElsewhere = (id: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (!mayBeRetry(id, yield* Clock.currentTimeMillis)) return false;
      return yield* anyPeerHas(id);
    });

  return { anyPeerHas, ownedElsewhere };
});

export class PeerLookup extends Context.Service<
  PeerLookup,
  Effect.Success<typeof make>
>()("PeerLookup") {
  static readonly Default = Layer.effect(PeerLookup)(make);
}
