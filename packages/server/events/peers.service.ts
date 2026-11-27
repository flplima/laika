/**
 * Peer replication: this server keeps a copy of every event the other Laika
 * servers write.
 *
 * For each origin in `LAIKA_PEERS` a fiber learns the peer's node name from
 * its `/api/health`, then holds an SSE connection to
 * `/api/events?origin=<its node>&since=<cursor>&peer=1` and `absorb`s each
 * event. A peer serves only the events it wrote itself, so there are no
 * forwarding loops, and `absorb` is insert-if-absent, so a replay that
 * overlaps what is already here is harmless.
 *
 * A peer being down is normal (a laptop asleep): failures are logged at debug
 * level and retried with a capped backoff, and never touch local service.
 * With no peers configured this service does nothing.
 */
import { Context, Duration, Effect, Layer, Option, Redacted, Stream } from "effect";
import { isUuidV7 } from "@laika/shared/uuid-v7";
import { AppConfig } from "../runtime/runtime.config";
import { EventLog } from "./events.log";
import { Events, type ServerEvent } from "./events.service";
import { PeerDirectory } from "./peers.directory";

export type { PeerStatus } from "./peers.directory";

/** First retry after this; doubles per failure up to {@link BACKOFF_MAX}. */
const BACKOFF_MIN = Duration.seconds(1);
const BACKOFF_MAX = Duration.seconds(30);
/** How long `/api/health` may take before the peer counts as down. */
const HEALTH_TIMEOUT_MS = 5_000;
/**
 * A peer sends a `: ping` comment every 30 s on a replication stream; this
 * much silence means the connection is dead even if TCP has not noticed.
 */
const IDLE_TIMEOUT = Duration.seconds(90);
/**
 * How far behind its newest event a peer's cursor starts. The peer streams
 * in id order, but an event a client POSTed there can carry an id a little
 * older than the peer's head (the client stamped it before the peer's last
 * event landed). Re-reading a window behind the head picks such events up
 * after a reconnect; `absorb` ignores the ones already here.
 */
const CURSOR_SLACK_MS = 10 * 60 * 1000;

/** A UUIDv7 that sorts before every id minted `slackMs` before `id`. */
export const cursorBefore = (id: string | null, slackMs: number): string | null => {
  if (!id || !isUuidV7(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16) - slackMs;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const hex = ms.toString(16).padStart(12, "0").slice(-12);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
};

/**
 * Split an SSE byte stream (already decoded to text) into its `event: event`
 * payloads. Comments, `replay`/`live` markers and malformed frames are
 * skipped.
 */
export const sseEvents = <E, R>(
  text: Stream.Stream<string, E, R>,
): Stream.Stream<ServerEvent, E, R> =>
  text.pipe(
    Stream.mapAccum(
      () => "",
      (buf: string, chunk: string): readonly [string, ReadonlyArray<string>] => {
        const parts = (buf + chunk).replace(/\r\n/g, "\n").split("\n\n");
        const rest = parts.pop() ?? "";
        return [rest, parts];
      },
    ),
    Stream.map((frame: string): ServerEvent | null => {
      let name = "message";
      let data = "";
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trimStart();
      }
      if (name !== "event" || !data) return null;
      try {
        const parsed = JSON.parse(data) as ServerEvent;
        return parsed && typeof parsed.id === "string" && typeof parsed.type === "string"
          ? parsed
          : null;
      } catch {
        return null;
      }
    }),
    Stream.filter((e): e is ServerEvent => e !== null),
  );

class PeerUnavailable {
  readonly _tag = "PeerUnavailable";
  constructor(readonly message: string) {}
}

const make = Effect.gen(function* () {
  const self = yield* AppConfig.node;
  const token = Option.map(yield* AppConfig.peerToken, Redacted.value);
  const events = yield* Events;
  const log = yield* EventLog;
  const directory = yield* PeerDirectory;
  const urls = directory.urls;
  const setState = directory.update;
  /** `Authorization: Bearer <LAIKA_PEER_TOKEN>`, when one is configured. */
  const authHeaders: Record<string, string> = Option.isSome(token)
    ? { authorization: `Bearer ${token.value}` }
    : {};

  /** The peer's node name and capabilities, from its `/api/health`. */
  const learnNode = (
    url: string,
  ): Effect.Effect<{ node: string; capabilities: string[] }, PeerUnavailable> =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(`${url}/api/health`, {
          headers: authHeaders,
          signal: AbortSignal.any([signal, AbortSignal.timeout(HEALTH_TIMEOUT_MS)]),
        });
        if (!res.ok) return Promise.reject(new Error(`health ${res.status}`));
        const body = (await res.json()) as { node?: unknown; capabilities?: unknown };
        if (typeof body.node !== "string" || !body.node) {
          return Promise.reject(new Error("health has no node name"));
        }
        const capabilities = Array.isArray(body.capabilities)
          ? body.capabilities.filter((c): c is string => typeof c === "string")
          : [];
        return { node: body.node, capabilities };
      },
      catch: (e) => new PeerUnavailable(`${url}: ${String(e)}`),
    });

  /** One connection: catch up from the cursor, then tail until it drops. */
  const connectOnce = (url: string, node: string): Effect.Effect<void, PeerUnavailable> =>
    Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (c) => Effect.sync(() => c.abort()),
        );
        const since = cursorBefore(
          yield* Effect.orDie(log.maxIdForOrigin(node)),
          CURSOR_SLACK_MS,
        );
        const qs = new URLSearchParams({ origin: node, peer: "1" });
        if (since) qs.set("since", since);
        const res = yield* Effect.tryPromise({
          try: () =>
            fetch(`${url}/api/events?${qs}`, {
              headers: { accept: "text/event-stream", ...authHeaders },
              signal: controller.signal,
            }),
          catch: (e) => new PeerUnavailable(`${url}: ${String(e)}`),
        });
        if (!res.ok || !res.body) {
          return yield* Effect.fail(new PeerUnavailable(`${url}: events ${res.status}`));
        }
        const body = res.body;
        yield* setState(url, { connected: true });
        yield* Effect.logInfo(`Peers: replicating ${node} from ${url}`);
        yield* Stream.fromReadableStream({
          evaluate: () => body,
          onError: (e) => new PeerUnavailable(`${url}: ${String(e)}`),
        }).pipe(
          Stream.decodeText,
          Stream.timeout(IDLE_TIMEOUT),
          sseEvents,
          // A peer serves its own origin only; anything else is a bug there.
          Stream.filter((e) => e.origin === node),
          Stream.runForEach((event) =>
            events
              .absorb(event as ServerEvent & { origin: string })
              .pipe(
                Effect.catch((e) =>
                  Effect.logWarning(`Peers: could not store ${event.id} from ${node}: ${e.message}`),
                ),
              ),
          ),
        );
      }),
    ).pipe(Effect.ensuring(setState(url, { connected: false })));

  /** Forever: connect, and after each drop or failure wait and retry. */
  const replicate = (url: string): Effect.Effect<never> =>
    Effect.gen(function* () {
      let delay = BACKOFF_MIN;
      while (true) {
        const result = yield* Effect.gen(function* () {
          // Re-read on every (re)connect, so a peer's new capabilities count
          // from its next connection.
          const { node, capabilities } = yield* learnNode(url);
          yield* setState(url, { node, capabilities });
          if (node === self) {
            return yield* Effect.fail(
              new PeerUnavailable(`${url} is this server (node "${self}"); not replicating from it`),
            );
          }
          yield* connectOnce(url, node);
        }).pipe(Effect.result);
        if (result._tag === "Success") {
          // The stream ended after a working connection: retry soon.
          delay = BACKOFF_MIN;
          yield* Effect.logDebug(`Peers: ${url} closed the stream; reconnecting`);
        } else {
          yield* Effect.logDebug(
            `Peers: ${result.failure.message}; retrying in ${Duration.format(delay)}`,
          );
        }
        yield* Effect.sleep(delay);
        if (result._tag === "Failure") {
          delay = Duration.min(Duration.times(delay, 2), BACKOFF_MAX);
        }
      }
    });

  for (const url of urls) yield* Effect.forkScoped(replicate(url));
  if (urls.length > 0) {
    yield* Effect.log(`Peers: node "${self}", replicating from ${urls.length} peer(s)`);
  }

  return {
    /** Per-peer state for /api/health. */
    status: directory.status,
  };
});

export class Peers extends Context.Service<
  Peers,
  Effect.Success<typeof make>
>()("Peers") {
  static readonly Default = Layer.effect(Peers)(make);
}
