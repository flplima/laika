import { defineConfig } from "vitest/config";
import * as path from "node:path";

/**
 * Test config for the browser client.
 */
export default defineConfig({
  plugins: [],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/__tests__/setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
