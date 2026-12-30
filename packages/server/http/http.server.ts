import { Effect, Layer, Option } from "effect";
import * as http from "node:http";
import * as path from "node:path";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import { NodeHttpServer } from "@effect/platform-node";
import { AppConfig } from "../runtime/runtime.config";
import { healthHandler } from "./routes/health";
import { serversHandler } from "./routes/servers";
import {
  getEventHasHandler,
  getEventsPollHandler,
  getEventsSseHandler,
  postEventsHandler,
} from "./routes/events";
import { mcpCallbackHandler } from "./routes/mcp";
import { getAssetHandler, postAssetHandler } from "./routes/assets";
import { postTranscribeHandler } from "./routes/transcribe";
import { getMessageDetailHandler } from "./routes/messages";
import { getUrlMetadataHandler } from "./routes/url-metadata";
import { postClassifyHandler } from "./routes/classify";
import {
  postPushSubscribeHandler,
  postPushUnsubscribeHandler,
} from "./routes/push";
import {
  deleteScheduleHandler,
  getSchedulesHandler,
  postScheduleHandler,
  postSchedulePauseHandler,
  postScheduleRunHandler,
  putScheduleHandler,
} from "./routes/schedules";
import {
  getVizGraphHandler,
  getVizIndexHandler,
  getVizStreamHandler,
} from "./routes/viz";
import { callSocketHandler, getCallModesHandler } from "./routes/call";
import { observed, pluginRouteHandler } from "./routes/plugins";
import { getSidebarHandler } from "./routes/sidebar";
import {
  deleteActionRuleHandler,
  getActionRulesHandler,
  getActionsHandler,
} from "./routes/action-log";
import { makeStaticHandler } from "./http.static";
import { ROBOT_PREFIX, makeRobotHandler } from "./http.robot";
import { makeWebAppDevServer, makeViteHandler } from "./web-app.dev";
import { MOUNT, allowedHostsFor } from "./http.mounts";

/**
 * The composed HTTP layer — a single `http.Server` on one port serving the
 * whole stack, with the SAME path layout in dev and prod (see `mounts.ts`):
 *
 *   /        Backend Architecture Visualizer (`@xyflow/react`) + Live Event Log.
 *   /api     the `@effect/platform` router (typed routes, per-request scoped
 *            fibers, tagged-error → status mapping, Stream-based SSE).
 *   /robot   @laika/robot — the robot body's URDF, docs and physics sandbox,
 *            served as static files from the package (dev) or the staged copy
 *            in the deploy bundle (prod).
 */
export const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* AppConfig.port;
    // HOST unset keeps Node's default bind (every interface), as before.
    const host = Option.getOrUndefined(yield* AppConfig.host);
    const listen = host === undefined ? { port } : { port, host };
    const nodeEnv = yield* AppConfig.nodeEnv;
    const publicUrl = yield* AppConfig.publicUrl;
    const webRoot = yield* AppConfig.webRoot;
    const webDistDir = yield* AppConfig.webDistDir;
    const robotDir = yield* AppConfig.robotDir;

    const isDev = nodeEnv !== "production" && nodeEnv !== "test";

    const robotHandler = makeRobotHandler(
      path.resolve(process.cwd(), robotDir),
    );

    const baseRoutes = [
      // The visualizer lives under /api, with its graph and stream: the origin
      // root belongs to the web client (the catch-all below).
      HttpRouter.route("GET", "/api/viz", observed(getVizIndexHandler)),
      HttpRouter.route("GET", "/api/health", observed(healthHandler)),
      HttpRouter.route("GET", "/api/servers", observed(serversHandler)),
      HttpRouter.route("POST", "/api/events", observed(postEventsHandler)),
      HttpRouter.route("GET", "/api/events", observed(getEventsSseHandler)),
      HttpRouter.route("GET", "/api/events/poll", observed(getEventsPollHandler)),
      HttpRouter.route("GET", "/api/events/has", observed(getEventHasHandler)),
      HttpRouter.route("GET", "/public/mcp/callback", observed(mcpCallbackHandler)),
      HttpRouter.route("GET", "/api/mcp/callback", observed(mcpCallbackHandler)),
      HttpRouter.route("POST", "/api/assets", observed(postAssetHandler)),
      HttpRouter.route("POST", "/api/transcribe", observed(postTranscribeHandler)),
      HttpRouter.route("GET", "/api/assets/:filename", observed(getAssetHandler)),
      HttpRouter.route("GET", "/api/messages/:id", observed(getMessageDetailHandler)),
      HttpRouter.route("GET", "/api/url-metadata", observed(getUrlMetadataHandler)),
      HttpRouter.route("POST", "/api/classify", observed(postClassifyHandler)),
      HttpRouter.route("POST", "/api/push/subscribe", observed(postPushSubscribeHandler)),
      HttpRouter.route("POST", "/api/push/unsubscribe", observed(postPushUnsubscribeHandler)),
      HttpRouter.route("GET", "/api/sidebar", observed(getSidebarHandler)),
      HttpRouter.route("GET", "/api/actions", observed(getActionsHandler)),
      HttpRouter.route("GET", "/api/actions/rules", observed(getActionRulesHandler)),
      HttpRouter.route("DELETE", "/api/actions/rules/:ruleId", observed(deleteActionRuleHandler)),
      HttpRouter.route("GET", "/api/schedules", observed(getSchedulesHandler)),
      HttpRouter.route("POST", "/api/schedules", observed(postScheduleHandler)),
      HttpRouter.route("PUT", "/api/schedules/:id", observed(putScheduleHandler)),
      HttpRouter.route("POST", "/api/schedules/:id/pause", observed(postSchedulePauseHandler)),
      HttpRouter.route("POST", "/api/schedules/:id/run", observed(postScheduleRunHandler)),
      HttpRouter.route("DELETE", "/api/schedules/:id", observed(deleteScheduleHandler)),
      HttpRouter.route("*", `${ROBOT_PREFIX}/*`, observed(robotHandler)),
      HttpRouter.route("GET", "/api/viz/graph", observed(getVizGraphHandler)),
      HttpRouter.route("GET", "/api/viz/stream", observed(getVizStreamHandler)),
      HttpRouter.route("GET", MOUNT.call, observed(callSocketHandler)),
      HttpRouter.route("GET", `${MOUNT.call}/modes`, observed(getCallModesHandler)),
      // Whatever /api and /public paths are left belong to plugin routes.
      HttpRouter.route("*", "/api/*", observed(pluginRouteHandler)),
      HttpRouter.route("*", "/public/*", observed(pluginRouteHandler)),
    ];

    const abs = (p: string) => path.resolve(process.cwd(), p);

    if (isDev) {
      const hosts = allowedHostsFor(publicUrl);
      const webVite = yield* makeWebAppDevServer(abs(webRoot), hosts);
      const webDev = makeViteHandler(webVite);

      const devRoutes = [
        ...baseRoutes,
        HttpRouter.route("*", "*", observed(webDev)),
      ];

      return HttpRouter.serve(HttpRouter.addAll(devRoutes), {
        middleware: HttpMiddleware.cors(),
      }).pipe(
        Layer.provide(NodeHttpServer.layer(http.createServer, listen)),
      );
    }

    const webProd = makeStaticHandler(abs(webDistDir), MOUNT.web);
    const prodRoutes = [
      ...baseRoutes,
      HttpRouter.route("*", "*", observed(webProd)),
    ];

    return HttpRouter.serve(HttpRouter.addAll(prodRoutes)).pipe(
      Layer.provide(NodeHttpServer.layer(http.createServer, listen)),
    );
  }),
);
