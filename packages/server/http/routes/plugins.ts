import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { SkillRegistry } from "../../plugins/plugins.registry";

/**
 * `/api/*` and `/public/*` paths no core route claimed: the routes plugins
 * declare with `registerPlugin(..., { routes })`.
 *
 * Core routes are registered as static paths, so the router always prefers
 * them over this wildcard; a plugin cannot shadow `/api/events`. The handler
 * gets a web-standard `Request` and the plugin's usual capabilities, built on
 * this request's fiber, so anything it emits starts a new causation chain.
 */
export const pluginRouteHandler = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const registry = yield* SkillRegistry;
  const pathname = new URL(req.url, "http://laika.invalid").pathname;
  const found = registry.findRoute(req.method, pathname);
  if (!found) {
    return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
  }

  const runtime = yield* Effect.context<never>();
  const ctx = registry.buildBaseContext(found.skill, runtime);
  const request = yield* HttpServerRequest.toWeb(req);
  const response = yield* Effect.tryPromise(async () =>
    found.route.handler(request, ctx),
  );
  return HttpServerResponse.fromWeb(response);
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logError("plugin route failed", cause).pipe(
      Effect.andThen(HttpServerResponse.json({ error: "internal" }, { status: 500 })),
    ),
  ),
);

/**
 * Runs the plugins' `onRequest` observers on a request's headers, then the
 * handler. Wraps every route, so an observer sees each request the server
 * gets, whichever handler serves it.
 */
export const observed = <A, E, R>(
  handler: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | HttpServerRequest.HttpServerRequest | SkillRegistry> =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const registry = yield* SkillRegistry;
    registry.observeRequest(req.headers);
    return yield* handler;
  });
