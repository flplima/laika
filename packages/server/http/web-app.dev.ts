import { Effect } from "effect";
import type * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { NodeHttpServerRequest } from "@effect/platform-node";
/*
 * The slice of vite's dev server this module actually touches.
 *
 * Not imported from "vite": that package's `exports` map has no `types`
 * condition, so under `nodenext` a CommonJS importer resolves to index.cjs and
 * loses the type surface entirely. The obvious fix — a tsconfig `paths` entry
 * pointing at vite's real .d.ts — is a trap, because tsx applies `paths` at
 * RUNTIME too and would send the `await import("vite")` below into a .d.ts
 * file. Two members is the whole contract, so we state it.
 */
interface ViteDevServer {
  readonly middlewares: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    next: (err?: unknown) => void,
  ) => void;
  readonly close: () => Promise<void>;
}

/**
 * Dev-only: run `@laika/client-web` under Vite in **middleware mode** inside this
 * process, mounted at the **origin root** — one Node server, one port, no
 * second process and no proxy. `base` is `/` because this app is not under a
 * sub-path in either environment, which is what makes a relative
 * `fetch("/api/…")` and a same-origin `EventSource` work here with no config.
 *
 * `import("vite")` stays dynamic so it never reaches the production runtime
 * or the bundled `dist/` (prod serves the built app statically). The config
 * mirrors `packages/client-web/vite.config.ts` and is passed inline (`configFile: false`)
 * rather than loaded from disk: letting Vite load the TS config makes it write
 * into `<root>/node_modules/.vite-temp/`, whose churn restarts `tsx watch` in a loop.
 *
 * No `/api` proxy here either — under the unified origin this app is served by
 * the very server it talks to.
 */
export const makeWebAppDevServer = (
  root: string,
  /** Extra Host headers to accept — see `allowedHostsFor` in ./http.mounts. */
  allowedHosts: string[] = [],
): Effect.Effect<ViteDevServer> =>
  Effect.promise(async () => {
    const { createServer } = await import("vite");
    const appPort = Number(process.env.PORT) || 3000;

    return createServer({
      configFile: false,
      root,
      base: "/",
      appType: "spa",
      plugins: [],
      // `css.postcss: {}` is deliberate, not an omission. The app writes plain
      // CSS, so there is nothing to transform — but PostCSS config discovery is
      // relative to the *cwd*, which here is packages/core, and leaving it unset
      // would send Vite hunting up the tree for a config that has nothing to do
      // with this app. An empty inline config says "none" and ends the search.
      //
      // (This used to load packages/web/tailwind.config.js and run Tailwind +
      // autoprefixer. Both went away with the move to hand-written CSS.)
      css: { postcss: {} },
      // Matches packages/web/tsconfig.json + vite.config.ts: `@` is src/.
      resolve: { alias: { "@": path.join(root, "src") } },
      cacheDir: path.join(os.tmpdir(), "laika-web-vite-cache"),
      server: {
        middlewareMode: true,
        allowedHosts,
        // HMR needs its own port: @effect/platform's Node server owns `upgrade`
        // on the app port, so Vite's HMR socket cannot share it without the two
        // corrupting each other's frames. `appPort + 2200` keeps it clear of
        // the api port-scan range and unique per parallel worktree. An app
        // port near the top of the range (an OS-picked one, say) goes below.
        hmr: { host: "0.0.0.0", port: appPort + 2200 <= 65535 ? appPort + 2200 : appPort - 2200 },
      },
    });
  });

/**
 * Catch-all handler that hands the raw Node req/res to Vite's connect
 * middleware. `@effect/platform-node` exposes the underlying objects, so the
 * `/api` routes stay fully idiomatic and only the web fall-through drops to
 * raw Node. Vite writes the response itself; we return `empty()` once it's done.
 */
export const makeViteHandler = (vite: ViteDevServer) =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const nodeReq = NodeHttpServerRequest.toIncomingMessage(req);
    const nodeRes = NodeHttpServerRequest.toServerResponse(req);

    yield* Effect.callback<void>((resume) => {
      nodeRes.on("close", () => resume(Effect.void));
      vite.middlewares(nodeReq as any, nodeRes as any, () => {
        // Reached only if Vite didn't handle it; close out with a 404.
        if (!nodeRes.writableEnded) {
          nodeRes.statusCode = 404;
          nodeRes.end("Not found");
        }
        resume(Effect.void);
      });
    });

    return HttpServerResponse.empty();
  });
