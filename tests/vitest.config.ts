import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The end-to-end suite (`npm run test:e2e`): the real server and the real web
 * client, driven from a real browser. One file at a time, in one process: each
 * file boots its own stack, and two stacks at once fight over the machine.
 * Timeouts are set per file (`vi.setConfig`), scaled by `E2E_TIMEOUT_SCALE`.
 */
export default defineConfig({
  root: here,
  resolve: {
    alias: [
      {
        find: /^@laika\/shared\/(.*)$/,
        replacement: path.resolve(here, "../packages/shared/$1"),
      },
    ],
  },
  test: {
    include: ["**/*.e2e.test.ts"],
    environment: "node",
    globals: true,
    fileParallelism: false,
    pool: "forks",
  },
});
