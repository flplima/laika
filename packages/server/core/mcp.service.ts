import { Context, Effect, Layer } from "effect";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { AppConfig } from "../runtime/runtime.config";
import { McpError } from "../runtime/runtime.errors";

/**
 * MCP (Model Context Protocol) client service — HTTP transport only.
 *
 * Skills declare remote MCP server URLs (see `makeSkill(..., { mcpServers })`);
 * this service connects to them over the **Streamable HTTP** transport, lists
 * their tools, and proxies tool calls. The Agent picks those tools up through
 * the skill handler's `mcp` capability, so an MCP server's actions become agent
 * tools with no per-tool glue.
 *
 * ── OAuth (handled by surfacing the authorize URL to the user) ───────────────
 * Most hosted MCP servers (Todoist's `https://ai.todoist.net/mcp` included)
 * require OAuth 2.1. We delegate the whole dance — RFC 9728 protected-resource
 * discovery, dynamic client registration (RFC 7591), and PKCE — to the official
 * SDK via an {@link OAuthClientProvider}. The provider persists its state to
 * `<mcpStorageDir>/<hash(serverUrl)>/` (client.json / tokens.json / verifier).
 *
 * When a server is not yet authorized, `connect` returns
 * `{ status: "auth_required", authorizeUrl }`. The skill replies to the user
 * with that link; the user approves; the server redirects to
 * `/api/mcp/callback?code=…&state=<hash>`; the route calls
 * {@link finishAuthByState}, which exchanges the code for tokens. The next
 * `connect` then succeeds transparently.
 *
 * ── A token from the environment (no OAuth) ──────────────────────────────────
 * A plugin can name an environment variable that holds a token for a server
 * (`mcpTokenEnv`, see {@link useTokenEnv}). While that variable is set, the
 * server is reached with `Authorization: Bearer <token>` and nobody is asked to
 * sign in, which is what lets several Laika servers use one MCP server from
 * the same environment. An unset variable falls back to OAuth.
 */

export interface McpToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON-Schema object straight from the MCP server's tool definition. */
  readonly inputSchemaJSON: Record<string, unknown>;
  /** The server says it only reads (`annotations.readOnlyHint`). A hint, not a proof. */
  readonly readOnly: boolean;
  /** The server says it may destroy something (`annotations.destructiveHint`). */
  readonly destructive: boolean;
}

export type McpConnectOutcome =
  | { readonly status: "ready"; readonly tools: ReadonlyArray<McpToolSpec> }
  | { readonly status: "auth_required"; readonly authorizeUrl: string };

const readJson = <T>(file: string): T | null => {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

const writeJson = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
};

const readText = (file: string): string | null => {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
};

/** Stable, filesystem-safe id for a server URL — also used as the OAuth state. */
const serverHash = (serverUrl: string): string =>
  crypto.createHash("sha256").update(serverUrl).digest("hex").slice(0, 16);

const errMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * File-backed {@link OAuthClientProvider}. All session state lives under one
 * directory so a fresh provider (e.g. in the callback route, after a restart)
 * can resume the flow purely from disk.
 */
class FileOAuthProvider implements OAuthClientProvider {
  private capturedAuthorizeUrl: string | null = null;

  constructor(
    readonly serverUrl: string,
    private readonly dir: string,
    private readonly redirect: string,
  ) {}

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Laika",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // Public client — no client secret; PKCE secures the exchange.
      token_endpoint_auth_method: "none",
    };
  }

  /** Returned in the authorize URL and echoed back to /api/mcp/callback so the
   *  route can map the redirect to this server. */
  state(): string {
    return serverHash(this.serverUrl);
  }

  clientInformation(): OAuthClientInformationFull | undefined {
    return (
      readJson<OAuthClientInformationFull>(this.file("client.json")) ??
      undefined
    );
  }

  /**
   * True when the cached registration was made for a different callback URL.
   *
   * Dynamic client registration bakes `redirect_uris` into the record the
   * remote server keeps, and the SDK re-registers only when
   * {@link clientInformation} comes back empty. So a registration created while
   * `PUBLIC_URL` pointed somewhere else outlives the change: every later
   * authorize URL carries the OLD `redirect_uri`, and the provider sends the
   * user there instead of here — the exact shape of the bug where production
   * kept redirecting to `http://localhost:3000`.
   */
  hasStaleRegistration(): boolean {
    const info = this.clientInformation();
    return !!info && !info.redirect_uris?.includes(this.redirect);
  }

  saveClientInformation(info: OAuthClientInformationFull): void {
    writeJson(this.file("client.json"), info);
  }

  tokens(): OAuthTokens | undefined {
    return readJson<OAuthTokens>(this.file("tokens.json")) ?? undefined;
  }

  saveTokens(tokens: OAuthTokens): void {
    writeJson(this.file("tokens.json"), tokens);
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    // The SDK calls this (instead of an actual browser redirect) right before
    // throwing UnauthorizedError. We capture the URL to hand back to the user.
    this.capturedAuthorizeUrl = authorizationUrl.toString();
  }

  saveCodeVerifier(codeVerifier: string): void {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.file("verifier.txt"), codeVerifier);
  }

  codeVerifier(): string {
    const v = readText(this.file("verifier.txt"));
    if (!v) throw new Error("Missing PKCE code verifier");
    return v;
  }

  invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): void {
    const remove = (name: string) => {
      try {
        fs.rmSync(this.file(name));
      } catch {
        /* best-effort */
      }
    };
    if (scope === "all" || scope === "tokens") remove("tokens.json");
    if (scope === "all" || scope === "client") remove("client.json");
    if (scope === "all" || scope === "verifier") remove("verifier.txt");
  }

  get authorizeUrl(): string | null {
    return this.capturedAuthorizeUrl;
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }
}

interface Connection {
  readonly client: Client;
  readonly transport: StreamableHTTPClientTransport;
  /** The environment token it was opened with; undefined for OAuth. */
  readonly token: string | undefined;
}

const makeMcp = Effect.gen(function* () {
    const publicUrl = yield* AppConfig.publicUrl;
    const storageRoot = path.resolve(
      process.cwd(),
      yield* AppConfig.mcpStorageDir,
    );
    // `/public/...`, not `/api/...`: in production OAuth2 Proxy fronts the whole
    // origin, and a provider redirect that lands on an authed path gets bounced
    // to a Google login — which drops the `code`/`state` and strands the flow.
    // The edge exempts everything under /public (see MOUNT.public).
    const redirectUri = `${publicUrl.replace(/\/$/, "")}/public/mcp/callback`;

    // Live connections, keyed by server URL. The transport refreshes access
    // tokens transparently via the provider, so a cached client stays usable.
    const connections = new Map<string, Connection>();

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const { transport } of connections.values()) {
          transport.close().catch(() => {});
        }
        connections.clear();
      }),
    );

    // Server URL → the environment variable that holds its token.
    const tokenEnvs = new Map<string, string>();

    /** Reach `serverUrl` with the token in `envName`, when that variable is set. */
    const useTokenEnv = (serverUrl: string, envName: string): void => {
      tokenEnvs.set(serverUrl, envName);
    };

    const tokenFor = (serverUrl: string): string | undefined => {
      const envName = tokenEnvs.get(serverUrl);
      const value = envName ? process.env[envName]?.trim() : undefined;
      return value || undefined;
    };

    const dirFor = (serverUrl: string): string =>
      path.join(storageRoot, serverHash(serverUrl));

    const mapTools = (
      tools: ReadonlyArray<{
        name: string;
        description?: string;
        inputSchema: Record<string, unknown>;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      }>,
    ): McpToolSpec[] =>
      tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchemaJSON: t.inputSchema,
        readOnly: t.annotations?.readOnlyHint === true,
        destructive: t.annotations?.destructiveHint === true,
      }));

    /**
     * Open (or reuse) a connection. On first contact with an unauthorized
     * server the SDK runs discovery + registration, captures the authorize URL,
     * and throws UnauthorizedError — we translate that into `auth_required`.
     */
    const connect = (
      serverUrl: string,
    ): Effect.Effect<McpConnectOutcome, McpError> =>
      Effect.tryPromise({
        try: async (): Promise<McpConnectOutcome> => {
          const token = tokenFor(serverUrl);
          const existing = connections.get(serverUrl);
          if (existing && existing.token === token) {
            const listed = await existing.client.listTools();
            return { status: "ready", tools: mapTools(listed.tools) };
          }
          if (existing) {
            await existing.transport.close().catch(() => {});
            connections.delete(serverUrl);
          }

          if (token) {
            // No OAuth provider: a server that refuses the token is an error
            // to report, not a reason to send the user to a sign-in page.
            const transport = new StreamableHTTPClientTransport(
              new URL(serverUrl),
              {
                requestInit: { headers: { Authorization: `Bearer ${token}` } },
              },
            );
            const client = new Client({ name: "laika", version: "1.0.0" });
            try {
              await client.connect(transport);
            } catch (err) {
              await transport.close().catch(() => {});
              const status = (err as { code?: unknown }).code;
              if (err instanceof UnauthorizedError || status === 401 || status === 403) {
                throw new Error(
                  `The server refused the token in ${tokenEnvs.get(serverUrl)}`,
                );
              }
              throw err;
            }
            connections.set(serverUrl, { client, transport, token });
            const listed = await client.listTools();
            return { status: "ready", tools: mapTools(listed.tools) };
          }

          const dir = dirFor(serverUrl);
          fs.mkdirSync(dir, { recursive: true });
          // Record the URL so the OAuth callback (which only carries the state
          // hash) can resolve which server to finish auth for.
          fs.writeFileSync(path.join(dir, "url.txt"), serverUrl);

          const provider = new FileOAuthProvider(serverUrl, dir, redirectUri);
          // Drop a registration made for a different callback URL so the SDK
          // re-registers against the current one. Its tokens go too: they were
          // issued to the client_id we're about to discard, so the refresh
          // grant would fail anyway. Only safe HERE — doing it in
          // finishAuthByState would delete the registration that issued the
          // code we're exchanging.
          if (provider.hasStaleRegistration()) {
            provider.invalidateCredentials("client");
            provider.invalidateCredentials("tokens");
          }
          const transport = new StreamableHTTPClientTransport(
            new URL(serverUrl),
            {
              authProvider: provider,
            },
          );
          const client = new Client({ name: "laika", version: "1.0.0" });

          try {
            await client.connect(transport);
          } catch (err) {
            if (err instanceof UnauthorizedError) {
              const authorizeUrl = provider.authorizeUrl;
              await transport.close().catch(() => {});
              if (!authorizeUrl) {
                throw new Error(
                  "Authorization required but no authorize URL was produced",
                );
              }
              return { status: "auth_required", authorizeUrl };
            }
            throw err;
          }

          connections.set(serverUrl, { client, transport, token: undefined });
          const listed = await client.listTools();
          return { status: "ready", tools: mapTools(listed.tools) };
        },
        catch: (cause) =>
          new McpError({ serverUrl, message: errMessage(cause), cause }),
      });

    /** Invoke a tool on an already-connected server. */
    const callTool = (
      serverUrl: string,
      name: string,
      args: unknown,
    ): Effect.Effect<unknown, McpError> =>
      Effect.tryPromise({
        try: async () => {
          const conn = connections.get(serverUrl);
          if (!conn) {
            throw new Error(`MCP server is not connected: ${serverUrl}`);
          }
          const result = await conn.client.callTool({
            name,
            arguments: (args ?? {}) as Record<string, unknown>,
          });
          const content = (result.content ?? []) as Array<{
            type: string;
            text?: string;
          }>;
          const text = content
            .filter((c) => c.type === "text" && typeof c.text === "string")
            .map((c) => c.text)
            .join("\n");
          if (result.isError) {
            throw new Error(text || `Tool "${name}" reported an error`);
          }
          // Prefer structured output when the server provides it.
          if (result.structuredContent !== undefined) {
            return result.structuredContent;
          }
          return text;
        },
        catch: (cause) =>
          new McpError({ serverUrl, message: errMessage(cause), cause }),
      });

    /**
     * Complete the OAuth code exchange. Called by /api/mcp/callback with the
     * `state` (server hash) and `code` query params. A fresh transport resumes
     * from the on-disk verifier + client registration, so this works even after
     * a restart between authorize and callback.
     */
    const finishAuthByState = (
      state: string,
      code: string,
    ): Effect.Effect<string, McpError> =>
      Effect.gen(function* () {
        // state is a hex hash; reject anything else to avoid path traversal.
        const safeState = state.replace(/[^a-f0-9]/g, "");
        const dir = path.join(storageRoot, safeState);
        const serverUrl = readText(path.join(dir, "url.txt"))?.trim();
        if (!serverUrl) {
          return yield* Effect.fail(
            new McpError({
              serverUrl: state,
              message: "Unknown MCP authorization state",
            }),
          );
        }
        yield* Effect.tryPromise({
          try: async () => {
            const provider = new FileOAuthProvider(serverUrl, dir, redirectUri);
            const transport = new StreamableHTTPClientTransport(
              new URL(serverUrl),
              {
                authProvider: provider,
              },
            );
            await transport.finishAuth(code);
            await transport.close().catch(() => {});
            // Force the next connect() to rebuild with the new tokens.
            const stale = connections.get(serverUrl);
            if (stale) {
              await stale.transport.close().catch(() => {});
              connections.delete(serverUrl);
            }
          },
          catch: (cause) =>
            new McpError({ serverUrl, message: errMessage(cause), cause }),
        });
        return serverUrl;
      });

    const description =
      "Model Context Protocol client (HTTP transport). Connects to the remote " +
      "MCP servers a skill declares, handles their OAuth, and exposes their " +
      "tools to the Agent with no per-tool glue.";

    return { connect, callTool, finishAuthByState, useTokenEnv, description } as const;
  });

export class Mcp extends Context.Service<
  Mcp,
  Effect.Success<typeof makeMcp>
>()("Mcp") {
  static readonly Default = Layer.effect(Mcp)(makeMcp);
}