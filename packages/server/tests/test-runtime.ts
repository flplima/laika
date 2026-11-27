import { ConfigProvider, Layer } from "effect";

/**
 * Test-only override for `AppConfig`. Falls back to the env-based provider
 * for keys not in `overrides`, so tests don't have to enumerate every config
 * key just to override one (e.g. `EVENTS_DB_PATH`). Replaces direct
 * `process.env.X = ...` mutation, which is order-dependent and prevents
 * parallel test execution.
 *
 * Usage:
 *   const TestLayer = SomeService.Default.pipe(
 *     Layer.provideMerge(TestConfigLayer({ EVENTS_DB_PATH: tmpPath })),
 *   );
 */
export const TestConfigLayer = (
  overrides: Record<string, string>,
): Layer.Layer<never> => {
  // v4: `fromMap` is now `fromEnvRecord` (a plain record source), and a
  // provider is installed with `ConfigProvider.layerAdd` — which composes with
  // the ambient env provider instead of replacing it, so the `orElse(fromEnv)`
  // fallback is no longer spelled out here.
  return ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord(overrides), {
    asPrimary: true,
  });
};
