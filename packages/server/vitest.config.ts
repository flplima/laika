import { defineConfig } from "vitest/config";
import * as path from "node:path";

/**
 * Backend tests.
 *
 * ── Why not jest any more ───────────────────────────────────────────────────
 * Effect v4 is ESM-only. jest's CommonJS module registry cannot load it — not
 * even through Node's `require(esm)`, because jest resolves and evaluates
 * modules itself rather than deferring to Node — so `import { Effect } from
 * "effect"` inside a ts-jest-transformed test fails at resolution. Vitest runs
 * on Vite's ESM pipeline, so it loads Effect v4 as-is, and the repo already
 * used it for both clients. The e2e suite in the repo-root `tests/` stays on
 * jest: it drives the stack over HTTP with puppeteer and imports no Effect.
 *
 * The aliases mirror the `moduleNameMapper` the jest `core` project used, so
 * the same `@laika/shared/*` and `laika/skills` specifiers resolve here as at
 * build time (where they come from tsconfig `paths`).
 */
export default defineConfig({
  resolve: {
    alias: [
      // Longest-first: `laika/events` must not be swallowed by a prefix rule.
      {
        find: /^@laika\/shared\/events$/,
        replacement: path.resolve(__dirname, "../shared/events.ts"),
      },
      {
        find: /^@laika\/shared\/(.*)$/,
        replacement: path.resolve(__dirname, "../shared/$1"),
      },
      {
        find: /^@server\/(.*)$/,
        replacement: path.resolve(__dirname, "./$1"),
      },
      {
        find: /^laika\/(skills|plugins)$/,
        replacement: path.resolve(__dirname, "./plugins/index.ts"),
      },
      {
        find: /^laika\/events$/,
        replacement: path.resolve(__dirname, "../shared/events.ts"),
      },
    ],
  },
  test: {
    environment: "node",
    globals: true,
    setupFiles: ["./tests/suppress-warnings.ts"],
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // `classifier.service.test.ts` loads the real MiniLM through
    // @huggingface/transformers. Two of those in parallel OOM-SIGKILL the run, which
    // is why the jest suite was pinned to `--runInBand`; this is the same
    // constraint expressed for vitest.
    fileParallelism: false,
    // Several suites boot a real server (wire-protocol) or download/load a
    // model on first run, neither of which fits the 5s default.
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
