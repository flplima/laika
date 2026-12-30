import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { Effect } from "effect";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Mcp } from "./mcp.service";

/**
 * A minimal MCP server over Streamable HTTP: it answers `initialize` and
 * `tools/list` to a request that carries the right bearer token, and 401 to
 * any other.
 */
const TOKEN = "test-token";
const ENV = "MCP_TEST_TOKEN";
const seen: Array<string | undefined> = [];
let server: http.Server;
let url: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const msg = JSON.parse(body) as { id?: number; method: string };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        msg.method === "initialize"
          ? {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "stub", version: "1" },
            }
          : {
              tools: [
                {
                  name: "find-things",
                  description: "Finds things",
                  inputSchema: { type: "object" },
                  annotations: { readOnlyHint: true },
                },
              ],
            };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

afterEach(() => {
  delete process.env[ENV];
  seen.length = 0;
});

const withMcp = <A>(use: (mcp: typeof Mcp.Service) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mcp = yield* Mcp;
        return yield* use(mcp);
      }).pipe(Effect.provide(Mcp.Default)),
    ),
  );

describe("an MCP server with a token in the environment", () => {
  it("is reached with the token, and nobody is asked to sign in", async () => {
    process.env[ENV] = TOKEN;
    const outcome = await withMcp((mcp) => {
      mcp.useTokenEnv(url, ENV);
      return mcp.connect(url);
    });
    expect(outcome).toEqual({
      status: "ready",
      tools: [
        {
          name: "find-things",
          description: "Finds things",
          inputSchemaJSON: { type: "object" },
          readOnly: true,
          destructive: false,
        },
      ],
    });
    expect(seen.every((h) => h === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("fails by naming the variable when the server refuses the token", async () => {
    process.env[ENV] = "wrong";
    const error = await withMcp((mcp) => {
      mcp.useTokenEnv(url, ENV);
      return Effect.flip(mcp.connect(url));
    });
    expect(error.message).toContain(ENV);
    expect(error.message).not.toContain("wrong");
  });
});
