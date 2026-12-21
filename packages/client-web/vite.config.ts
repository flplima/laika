import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

/**
 * Dev server for the web client.
 *
 * Unlike `viz` and `legacy-web`, this app is served from the **origin root** in
 * both dev and prod, so `base` is "/" and nothing has to rewrite asset URLs.
 * Under `npm start` it doesn't use this server at all — core runs it as Vite
 * middleware in-process (`packages/core/http/web-app.dev.ts`), so the whole
 * stack stays on one port and `/api` is genuinely same-origin.
 *
 * The `/api` proxy below only matters for the standalone `npm run dev:web`,
 * where this server runs on its own port. `compress: false` semantics matter
 * for the same reason they do in viz: a buffering proxy would hold the
 * `text/event-stream` body and the chat would arrive in bursts instead of
 * token by token.
 */
/**
 * The repo-root `.envrc` (untracked), sourced in bash so whatever it EXPORTS is
 * read — the twin of `packages/core/env.ts`, kept in step with it. A dotenv
 * reader would miss it: `.envrc` is a script, not a list of pairs.
 */
const fromEnvrc = (name: string): string | undefined => {
  if (process.env[name] !== undefined) return process.env[name];
  const root = path.resolve(__dirname, "../..");
  if (!existsSync(path.join(root, ".envrc"))) return undefined;
  try {
    const out = execFileSync(
      "bash",
      ["-c", `. ./.envrc >&2; printf '%s' "$${name}"`],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    return out || undefined;
  } catch {
    return undefined;
  }
};

export default defineConfig(() => {
  const target = fromEnvrc("LAIKA_URL") || "http://localhost:3000";

  return {
    base: "/",
    plugins: [react()],
    resolve: {
      alias: { "@": path.resolve(__dirname, "./src") },
    },
    server: {
      port: Number(fromEnvrc("WEB_PORT") || 3400),
      strictPort: false,
      proxy: {
        "/api": {
          target,
          changeOrigin: true,
          // The voice call's socket, `/api/call`.
          ws: true,
          configure: (proxy) => {
            proxy.on("proxyRes", (proxyRes) => {
              if (
                String(proxyRes.headers["content-type"]).includes(
                  "text/event-stream",
                )
              ) {
                delete proxyRes.headers["content-length"];
              }
            });
          },
        },
      },
    },
    build: { outDir: "dist", sourcemap: true },
  };
});
