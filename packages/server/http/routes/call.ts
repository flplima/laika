import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";
import { Calls } from "../../calls/calls.service";
import { AppConfig } from "../../runtime/runtime.config";

/**
 * Live voice calls (`@laika/shared/call` is the protocol).
 *
 *   GET /api/call         the WebSocket: audio and JSON frames, both ways
 *   GET /api/call/modes   → CallModesResponse
 */

const hostOf = (origin: string): string | null =>
  URL.canParse(origin) ? new URL(origin).host : null;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

/**
 * Whether a page may open the socket. Browsers don't apply CORS to
 * WebSockets, so without this any site the user visits could start a call
 * with their cookies and listen to it. Native apps send no Origin.
 */
export const callOriginAllowed = (
  origin: string | undefined,
  host: string | undefined,
  known: ReadonlyArray<string>,
): boolean => {
  if (origin === undefined) return true;
  const from = hostOf(origin);
  if (from === null) return false;
  return from === host || LOOPBACK.test(from) || known.some((o) => hostOf(o) === from);
};

export const getCallModesHandler = Effect.gen(function* () {
  const calls = yield* Calls;
  return yield* HttpServerResponse.json(calls.modes);
});

export const callSocketHandler = Effect.gen(function* () {
  const calls = yield* Calls;
  const req = yield* HttpServerRequest.HttpServerRequest;

  if (req.headers.upgrade?.toLowerCase() !== "websocket") {
    return yield* HttpServerResponse.json({ error: "websocket_only" }, { status: 426 });
  }
  const known = [yield* AppConfig.publicUrl, ...(yield* AppConfig.servers)];
  if (!callOriginAllowed(req.headers.origin, req.headers.host, known)) {
    yield* Effect.logWarning(`Calls: refused a socket from origin ${req.headers.origin}`);
    return yield* HttpServerResponse.json({ error: "origin_not_allowed" }, { status: 403 });
  }

  const socket = yield* req.upgrade;
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;

  // A write after the socket's scope closes would wait for it forever, and
  // the call outlives the socket: once it is gone, writes go nowhere.
  let gone = false;
  const write = (chunk: string | Uint8Array | Socket.CloseEvent) =>
    Effect.suspend(() => (gone ? Effect.void : Effect.ignore(writer.write(chunk))));

  const connection = calls.connect({
    send: (frame) => write(JSON.stringify(frame)),
    sendAudio: write,
    close: write(new Socket.CloseEvent(1000, "")),
  });

  yield* Effect.gen(function* () {
    for (;;) {
      for (const message of yield* reader.pull) {
        yield* typeof message === "string" ? connection.text(message) : connection.audio(message);
      }
    }
  }).pipe(
    // The one way out: the socket closed (a failed pull), or the request was
    // interrupted because it did.
    Effect.ignore,
    Effect.ensuring(
      Effect.suspend(() => {
        gone = true;
        return connection.gone;
      }),
    ),
  );
  return HttpServerResponse.empty();
}).pipe(
  Effect.scoped,
  Effect.catch((err) =>
    Effect.logWarning(`Calls: socket failed: ${String(err)}`).pipe(
      Effect.as(HttpServerResponse.empty({ status: 400 })),
    ),
  ),
);
