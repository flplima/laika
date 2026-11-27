import * as fs from "node:fs";
import * as path from "node:path";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { AppConfig } from "../../runtime/runtime.config";
import { Peers } from "../../events/peers.service";

/**
 * Laika's version: the deploy bundle's `VERSION` file (written by bin/build),
 * else the repo root's package.json (dev, where cwd is packages/server).
 */
const readVersion = (): string => {
  const cwd = process.cwd();
  try {
    const v = fs.readFileSync(path.join(cwd, "VERSION"), "utf8").trim();
    if (v) return v;
  } catch {
    /* not a deploy bundle */
  }
  for (const rel of ["../../package.json", "package.json"]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, rel), "utf8")) as {
        version?: unknown;
      };
      if (typeof pkg.version === "string") return pkg.version;
    } catch {
      /* try the next one */
    }
  }
  return "unknown";
};

let cachedVersion: string | null = null;
const version = Effect.sync(() => (cachedVersion ??= readVersion()));

/**
 * GET /api/health — liveness probe, and who this server is: its node name,
 * version, capabilities, whether it fires schedules, and its peers.
 */
export const healthHandler = Effect.gen(function* () {
  const peers = yield* Peers;
  return yield* HttpServerResponse.json({
    status: "ok",
    node: yield* AppConfig.node,
    version: yield* version,
    nodeVersion: process.version,
    capabilities: yield* AppConfig.capabilities,
    runsSchedules: yield* AppConfig.runsSchedules,
    peers: yield* peers.status,
  });
}).pipe(
  Effect.catch(() =>
    Effect.succeed(HttpServerResponse.text("ok", { status: 200 })),
  ),
);
