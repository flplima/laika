/**
 * What this server knows about its peers: each one's node name, its
 * capabilities (from its `/api/health`) and whether its replication stream is
 * up right now.
 *
 * `Peers` (peers.service.ts) writes it as it connects and drops; the plugin
 * dispatchers read it to decide where a handler with `requires` runs (see
 * plugins/plugins.remote-dispatch.ts). It is a separate service because the
 * dispatchers are built before replication starts.
 */
import { Context, Effect, Layer, Ref } from "effect";
import { AppConfig } from "../runtime/runtime.config";

export interface PeerStatus {
  readonly node: string | null;
  readonly url: string;
  readonly connected: boolean;
  /** As the peer last reported them; empty until it has answered once. */
  readonly capabilities: ReadonlyArray<string>;
}

/** Every name in `requires` is in `have`. */
export const meets = (
  have: ReadonlyArray<string>,
  requires: ReadonlyArray<string>,
): boolean => requires.every((r) => have.includes(r));

/**
 * Peers in priority order: the order of `LAIKA_SERVERS`, then the rest in
 * `LAIKA_PEERS` order.
 */
export const byPriority = <P extends { url: string }>(
  peers: ReadonlyArray<P>,
  servers: ReadonlyArray<string>,
): P[] => {
  const rank = (p: P, i: number) => {
    const s = servers.indexOf(p.url);
    return s >= 0 ? s : servers.length + i;
  };
  return peers
    .map((p, i) => ({ p, r: rank(p, i) }))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.p);
};

export interface CapablePeers {
  /** The highest-priority connected peer that meets them. */
  readonly connected: PeerStatus | null;
  /** The highest-priority peer that meets them, connected or not. */
  readonly known: PeerStatus | null;
}

/** Pure: which peers meet `requires`. A peer whose node is unknown never does. */
export const findCapable = (
  peers: ReadonlyArray<PeerStatus>,
  servers: ReadonlyArray<string>,
  requires: ReadonlyArray<string>,
): CapablePeers => {
  const able = byPriority(peers, servers).filter(
    (p) => p.node !== null && meets(p.capabilities, requires),
  );
  return {
    connected: able.find((p) => p.connected) ?? null,
    known: able[0] ?? null,
  };
};

const make = Effect.gen(function* () {
  const urls = yield* AppConfig.peers;
  const servers = yield* AppConfig.servers;
  const states = yield* Ref.make<ReadonlyArray<PeerStatus>>(
    urls.map((url) => ({ node: null, url, connected: false, capabilities: [] })),
  );
  return {
    urls,
    /** Per-peer state, in `LAIKA_PEERS` order (for /api/health). */
    status: Ref.get(states),
    update: (url: string, patch: Partial<Omit<PeerStatus, "url">>) =>
      Ref.update(states, (all) =>
        all.map((s) => (s.url === url ? { ...s, ...patch } : s)),
      ),
    /** See {@link findCapable}. */
    capable: (requires: ReadonlyArray<string>): Effect.Effect<CapablePeers> =>
      Effect.map(Ref.get(states), (all) => findCapable(all, servers, requires)),
  };
});

export class PeerDirectory extends Context.Service<
  PeerDirectory,
  Effect.Success<typeof make>
>()("PeerDirectory") {
  static readonly Default = Layer.effect(PeerDirectory)(make);
}
