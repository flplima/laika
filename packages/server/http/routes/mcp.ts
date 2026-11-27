import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Mcp } from "../../core/mcp.service";
import { Events } from "../../events/events.service";
import { McpServerConnectedEvent } from "@laika/shared/events";

const page = (title: string, body: string): string => `
  <!doctype html>
  <html><head><meta charset="utf-8"><title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; background:#121212; color:#fff;
           display:flex; align-items:center; justify-content:center; height:100vh; margin:0; }
    .card { text-align:center; max-width:420px; padding:2rem; }
    h1 { color:#4c9aff; }
    a { color:#4c9aff; }
  </style></head>
  <body><div class="card">${body}</div></body></html>
`;

/** `HttpServerResponse.html` is tagged-template-only; build dynamic HTML here. */
const htmlPage = (title: string, body: string, status = 200) =>
  HttpServerResponse.text(page(title, body), {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });

/**
 * GET /api/mcp/callback?code=…&state=… — a remote MCP server redirects here
 * after the user grants OAuth access. `state` is the server-URL hash the
 * `Mcp` service stamped into the authorize URL; we use it to resolve which
 * server to finish auth for, exchange the code for tokens, and drop a
 * confirmation into the chat.
 */
export const mcpCallbackHandler = Effect.gen(function* () {
  const params = yield* HttpServerRequest.ParsedSearchParams;
  const pick = (
    v: string | ReadonlyArray<string> | undefined,
  ): string | null => (typeof v === "string" ? v : (v?.[0] ?? null));

  const error = pick(params.error);
  if (error) {
    return htmlPage(
      "MCP",
      `<h1>Couldn't connect</h1><p>The server returned: ${error}</p>`,
      400,
    );
  }

  const code = pick(params.code);
  const state = pick(params.state);
  if (!code || !state) {
    return htmlPage(
      "MCP",
      "<h1>Missing parameters</h1><p>No authorization code or state provided.</p>",
      400,
    );
  }

  const serverUrl = yield* Mcp.use((m) => m.finishAuthByState(state, code));

  // Announce the connection as a domain event. The skill that declared this
  // server (onEvent(McpServerConnectedEvent)) owns the user-facing follow-up —
  // confirming in chat and resuming any request parked behind the OAuth wall.
  const events = yield* Events;
  yield* events
    .emit({
      type: McpServerConnectedEvent.type,
      data: { serverUrl },
      causationId: null,
    })
    .pipe(Effect.ignore);

  return htmlPage(
    "Connected",
    "<h1>✅ Connected!</h1><p>You can close this tab and head back to Laika.</p>",
  );
}).pipe(
  Effect.catchTag("McpError", (e) =>
    Effect.succeed(
      htmlPage("MCP", `<h1>Connection failed</h1><p>${e.message}</p>`, 502),
    ),
  ),
  Effect.withSpan("http.get./api/mcp/callback"),
);
