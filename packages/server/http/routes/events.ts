import { createHash, timingSafeEqual } from "node:crypto";
import { Chunk, Effect, Option, Redacted, Stream } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { BaseEventJSON } from "@laika/shared/base-event.class";
import { MessageCreatedEvent, globalEventRegistry } from "@laika/shared/events";
import { isUuidV7 } from "@laika/shared/uuid-v7";
import { EventIngest } from "../../events/events.ingest";
import { EventLog } from "../../events/events.log";
import { Presence } from "../../core/presence.service";
import { Events, type ServerEvent } from "../../events/events.service";
import { isSensitiveEvent } from "../../events/events.sensitive";
import { AppConfig } from "../../runtime/runtime.config";

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

const clientVisible = (type: string): boolean => {
  const cls = globalEventRegistry.get(type);
  return !cls || (cls as { clientVisible?: boolean }).clientVisible !== false;
};

// Broadcast-only events: published to the bus but never written to the log (see
// Thinking service / Events.publish). They can't be replayed on reconnect, so
// they MUST bypass the id-based catch-up dedup below — a thinking pulse is
// published just before the reply but carries a lower id, so the dedup's
// high-water mark would otherwise swallow it.
const EPHEMERAL_TYPES = new Set<string>(["ThinkingEvent", "MessageStreamEvent"]);

type Params = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

const param = (params: Params, name: string): string | null => {
  const raw = params[name];
  return typeof raw === "string" ? raw : (raw?.[0] ?? null);
};

/** A non-negative integer cursor, or null. */
const seqParam = (params: Params, name: string): number | null => {
  const raw = param(params, name);
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
};

/**
 * Whether an `Authorization` header carries the configured peer token.
 * Compared as SHA-256 digests in constant time, so neither the length nor a
 * prefix of the token leaks through timing. False when no token is set.
 */
export const peerTokenMatches = (
  configured: Option.Option<string>,
  authorization: string | undefined,
): boolean => {
  if (Option.isNone(configured) || !configured.value) return false;
  const m = /^Bearer\s+(.+)$/i.exec(authorization?.trim() ?? "");
  if (!m) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(m[1]!.trim()), digest(configured.value));
};

/**
 * Who may receive an event on this request, the sensitive-event rule
 * included: a sensitive event (`events/events.sensitive.ts`) goes only to a
 * peer stream that proved itself with `LAIKA_PEER_TOKEN`, never to a client.
 */
export const mayReceive = (
  type: string,
  who: { readonly peer: boolean; readonly authorized: boolean },
): boolean => {
  if (isSensitiveEvent(type)) return who.peer && who.authorized;
  return who.peer || clientVisible(type);
};

/** How often a peer replication stream carries a keep-alive comment. */
const PEER_PING_INTERVAL = "30 seconds";

const encodeSse = (event: BaseEventJSON): Uint8Array =>
  new TextEncoder().encode(`event: event\ndata: ${JSON.stringify(event)}\n\n`);

const encodeNamed = (name: string, data: unknown): Uint8Array =>
  new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

/**
 * A frame in the SSE body: either a log event, or the one-shot marker that
 * separates the historical replay from the live tail.
 *
 * The marker has to travel through the same pipeline as the events so it lands
 * in the right *place* — after the last replayed event, before the first live
 * one — rather than racing them.
 */
type Frame =
  | { readonly _tag: "event"; readonly event: ServerEvent }
  | { readonly _tag: "live" };

/**
 * POST /api/events — ingest a single event or batch. Returns 202 with the
 * per-item accept/reject summary. Tagged errors map to status codes.
 */
export const postEventsHandler = Effect.gen(function* () {
  const ingest = yield* EventIngest;
  const req = yield* HttpServerRequest.HttpServerRequest;

  const body: unknown = yield* req.json;
  const result = yield* ingest.ingest(body);
  return yield* HttpServerResponse.json(result, { status: 202 });
}).pipe(
  Effect.catchTag("EventLogError", (e) =>
    HttpServerResponse.json(
      { error: "event_log_failure", message: e.message },
      { status: 500 },
    ),
  ),
  // v4 renamed the request-side failure: a malformed body now surfaces as
  // `HttpServerError` rather than `RequestError`.
  Effect.catchTag("HttpServerError", (e) =>
    HttpServerResponse.json(
      { error: "invalid_request", message: e.message },
      { status: 400 },
    ),
  ),
  Effect.withSpan("http.post./api/events"),
);

/**
 * GET /api/events/poll?since=<id>&limit=<n> — one-shot JSON catch-up: the
 * events after `since`, no live tail, connection closes. Exists for pollers
 * that can't hold an SSE stream open — the iOS shell's BGAppRefreshTask has
 * ~30s of wall time and fires local notifications from whatever this returns.
 * `since` is required and must be a UUIDv7 (a poller with no cursor has
 * nothing to diff against — it should skip the poll, not replay the log).
 * `cursor` in the response is the id to poll from next time.
 */
const POLL_DEFAULT_LIMIT = 100;
const POLL_MAX_LIMIT = 500;

export const getEventsPollHandler = Effect.gen(function* () {
  const log = yield* EventLog;
  const params = yield* HttpServerRequest.ParsedSearchParams;

  // `node=<this server>&after=<seq>` reads by this server's arrival order,
  // which also catches events replicated from a peer after the client's last
  // poll even when their ids are older. Otherwise `since` is required.
  const nodeParam = param(params, "node");
  const afterParam = seqParam(params, "after");
  const bySeq = nodeParam === log.node && afterParam !== null;

  const sinceParam = param(params, "since");
  if (!bySeq && (!sinceParam || !isUuidV7(sinceParam))) {
    return yield* HttpServerResponse.json(
      { error: "invalid_since", message: "since must be a UUIDv7" },
      { status: 400 },
    );
  }

  const limitParam = param(params, "limit");
  const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : NaN;
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), POLL_MAX_LIMIT)
    : POLL_DEFAULT_LIMIT;

  const source = bySeq
    ? log.streamAfterSeq(afterParam)
    : log.streamFrom(sinceParam);
  const collected = yield* source.pipe(
    // Same hygiene as the SSE handler: junk non-v7 ids never reach a client.
    Stream.filter(
      (e) => isUuidV7(e.id) && mayReceive(e.type, { peer: false, authorized: false }),
    ),
    Stream.take(limit),
    Stream.runCollect,
  );
  const events = collected;
  const last = events.length > 0 ? events[events.length - 1]! : null;

  return yield* HttpServerResponse.json({
    events,
    cursor: last ? last.id : (sinceParam ?? null),
    node: log.node,
    seq: last?.seq ?? afterParam ?? null,
  });
}).pipe(
  Effect.catchTag("EventLogError", (e) =>
    HttpServerResponse.json(
      { error: "event_log_failure", message: e.message },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.get./api/events/poll"),
);

/**
 * GET /api/events/has?id=<uuidv7> → `{ has, origin }`: whether this id is in
 * THIS server's log, and which node first wrote it. A peer asks before it
 * owns a client message that may be a retry (events/peers.lookup.ts), so it
 * is one indexed lookup and nothing else.
 */
export const getEventHasHandler = Effect.gen(function* () {
  const log = yield* EventLog;
  const params = yield* HttpServerRequest.ParsedSearchParams;
  const id = param(params, "id");
  if (!id || !isUuidV7(id)) {
    return yield* HttpServerResponse.json(
      { error: "invalid_id", message: "id must be a UUIDv7" },
      { status: 400 },
    );
  }
  const event = yield* log.getById(id);
  return yield* HttpServerResponse.json({
    has: event !== null,
    origin: event?.origin ?? null,
  });
}).pipe(
  Effect.catchTag("EventLogError", (e) =>
    HttpServerResponse.json(
      { error: "event_log_failure", message: e.message },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.get./api/events/has"),
);

/**
 * GET /api/events — SSE: replay, then live-tail. Three ways to say where to
 * start (see the wire contract in the README's "Several servers"):
 *
 *  - `node=<this node>&after=<seq>`: everything that ARRIVED here after `seq`,
 *    in arrival order. The only cursor that never misses an event replicated
 *    from a peer with an id older than the client's newest.
 *  - `since=<uuidv7>`: id > since, in id order (the legacy cursor; also the
 *    fallback when `node` names another server).
 *  - neither: the whole log.
 *
 * `origin=<node>&peer=1` is a peer replicating: only events `<node>` first
 * wrote, every type (not only client-visible ones), no presence.
 *
 * Replay and tail never overlap or gap: the live subscription is taken
 * first, then the log's head `seq` is read once. Replay is bounded to rows
 * at or below that head; the tail delivers only rows above it. Since `seq` is
 * assigned at insert, this holds even for a replicated event older (by id)
 * than everything already sent.
 */
export const getEventsSseHandler = Effect.gen(function* () {
  const log = yield* EventLog;
  const events = yield* Events;
  const presence = yield* Presence;
  const params = yield* HttpServerRequest.ParsedSearchParams;
  const req = yield* HttpServerRequest.HttpServerRequest;
  const sinceParam = param(params, "since");
  // The cursor MUST be a valid UUIDv7. A client whose local high-water mark got
  // pinned to a non-v7 id (a legacy UUIDv4 message, or the stray `p1-…` event)
  // would otherwise send it here, and — because such ids sort *after* every real
  // v7 id — `WHERE id > since` returns nothing. Treat a non-v7 `since` as
  // "no cursor" (full v7 replay) so an already-poisoned client self-heals on
  // its next connect.
  const since = sinceParam && isUuidV7(sinceParam) ? sinceParam : null;
  const nodeParam = param(params, "node");
  const afterParam = seqParam(params, "after");
  const afterSeq = nodeParam === log.node ? afterParam : null;
  const peer = param(params, "peer") === "1";
  // LAIKA_PEER_TOKEN set: a peer stream must present it (401 otherwise), and
  // only one that did receives sensitive events. Unset: peers replicate as
  // before, minus sensitive events.
  const peerToken = Option.map(yield* AppConfig.peerToken, Redacted.value);
  const authorized =
    peer && peerTokenMatches(peerToken, req.headers["authorization"]);
  if (peer && Option.isSome(peerToken) && !authorized) {
    return HttpServerResponse.text("peer token required", { status: 401 });
  }
  const originParam = param(params, "origin");
  const originFilter = originParam && originParam.length > 0 ? originParam : null;

  // While this stream is open the client is watching messages arrive live, so
  // it does not also need a push notification about them. Tracked for the
  // request scope, which Effect closes on disconnect — see presence.service.
  // A peer is not a client watching.
  if (!peer) yield* presence.track(param(params, "clientId") ?? "");

  // Acquire the live subscription FIRST so nothing written during catch-up
  // is lost, THEN fix the replay/tail boundary. The scope is per-request, so
  // it's released on disconnect.
  const queue = yield* events.subscribeAllQueue;
  const boundary = yield* log.maxSeq;

  // How much history this client is about to receive. Sent up front so it can
  // show real progress while catching up — replaying hundreds of events with no
  // idea how many are coming is what makes a cold start feel broken.
  //
  // Counted as MESSAGES, not events: the log also carries CronFired,
  // IntentionMatched and friends, which the client discards. A total including
  // them would leave the bar stuck around 60% and never reach the end.
  const replayTotal = yield* (
    afterSeq !== null
      ? log.countAfterSeq(afterSeq, MessageCreatedEvent.type)
      : log.countFrom(since, MessageCreatedEvent.type)
  ).pipe(Effect.catch(() => Effect.succeed(0)));

  const replay =
    originFilter !== null
      ? log.streamOrigin(originFilter, since, boundary)
      : afterSeq !== null
        ? log.streamAfterSeq(afterSeq, boundary)
        : log.streamFrom(since, boundary);

  const tagged: Stream.Stream<Frame, unknown> = Stream.concat(
    Stream.concat(
      replay.pipe(Stream.map((event): Frame => ({ _tag: "event", event }))),
      Stream.succeed<Frame>({ _tag: "live" }),
    ),
    Stream.fromSubscription(queue).pipe(
      // Already in the replay (it arrived before the boundary).
      Stream.filter(
        (event) =>
          EPHEMERAL_TYPES.has(event.type) ||
          event.seq === undefined ||
          event.seq > boundary,
      ),
      Stream.map((event): Frame => ({ _tag: "event", event })),
    ),
  );

  const wanted = (event: ServerEvent): boolean => {
    if (originFilter !== null && event.origin !== originFilter) return false;
    if (EPHEMERAL_TYPES.has(event.type)) return !peer;
    // Drop any non-UUIDv7 event outright: such ids sort above every real v7 id
    // and would poison a client's `since` cursor.
    if (!isUuidV7(event.id)) return false;
    return mayReceive(event.type, { peer, authorized });
  };

  const merged = tagged.pipe(
    Stream.filter((f) => f._tag === "live" || wanted(f.event)),
    Stream.map((f) =>
      f._tag === "live"
        ? // Replay is done; everything after this is live. The client swaps out
          // of its catching-up UI here rather than guessing from the count,
          // which can run ahead of what actually reaches it.
          encodeNamed("live", { at: Date.now() })
        : encodeSse(f.event),
    ),
    Stream.catch((err) =>
      Stream.succeed(
        new TextEncoder().encode(
          `event: error\ndata: ${JSON.stringify({ message: String(err) })}\n\n`,
        ),
      ),
    ),
  );

  // Prepend an immediate SSE comment so the HTTP response headers flush right
  // away, before any replay. Otherwise a client whose `since` cursor is at/after
  // the latest event id produces no replay chunks and the platform never flushes
  // headers — the client's `await fetch` hangs and never reaches "connected".
  // Comment frames (lines starting with `:`) carry no `data:` and are ignored.
  const withHeartbeat = Stream.concat(
    Stream.fromIterable([
      new TextEncoder().encode(": connected\n\n"),
      // Announce the catch-up size before sending any of it.
      encodeNamed("replay", {
        total: replayTotal,
        since,
        node: log.node,
        after: afterSeq,
      }),
    ]),
    merged,
  );

  // A replicating peer can't tell a quiet stream from a dead one, so it gets
  // a comment every 30 s and reconnects after a long silence.
  const body = peer
    ? Stream.merge(
        withHeartbeat,
        Stream.tick(PEER_PING_INTERVAL).pipe(
          Stream.drop(1),
          Stream.map(() => new TextEncoder().encode(": ping\n\n")),
        ),
        { haltStrategy: "left" },
      )
    : withHeartbeat;

  return HttpServerResponse.stream(body, { headers: SSE_HEADERS });
}).pipe(Effect.withSpan("http.get./api/events"));
