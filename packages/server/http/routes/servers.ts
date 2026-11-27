import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AppConfig } from "../../runtime/runtime.config";

/**
 * GET /api/servers — the ordered list of Laika servers (origins, highest
 * priority first) from `LAIKA_SERVERS`, so a client served by this one learns
 * the others. Empty when this server runs alone.
 */
export const serversHandler = Effect.gen(function* () {
  return yield* HttpServerResponse.json({
    node: yield* AppConfig.node,
    servers: yield* AppConfig.servers,
  });
}).pipe(
  Effect.catch((e) =>
    HttpServerResponse.json(
      { error: "config", message: String(e) },
      { status: 500 },
    ),
  ),
);
