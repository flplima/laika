// Side-effect import, and it has to come first: it loads `.envrc` into
// process.env, and the modules below resolve config at load time.
import "./env";

import { Effect, Exit, Layer, References, Runtime } from "effect";
import { NodeRuntime } from "@effect/platform-node";
import { MainLive } from "./runtime/runtime.layer";
import { AppConfig } from "./runtime/runtime.config";
import {
  RESTART_EXIT_CODE,
  splitPluginDirs,
  waitForPluginChange,
} from "./plugins/plugins.watcher";

const RESTART = "restart" as const;

// Laika serves until something changes in a plugin or skill folder; then this
// returns, every layer shuts down, and the process exits asking to be started
// again (see plugins/plugins.watcher.ts). With PLUGIN_RELOAD off, it serves
// until it is stopped.
const program = Effect.gen(function* () {
  if (!(yield* AppConfig.pluginReload)) return yield* Effect.never;
  const changed = yield* waitForPluginChange(
    splitPluginDirs(yield* AppConfig.userPluginDir),
  );
  yield* Effect.logInfo(`Plugins: ${changed} changed, restarting to load it`);
  return RESTART;
});

const RuntimeLayer = MainLive.pipe(
  Layer.provide(Layer.succeed(References.MinimumLogLevel)("Info")),
);

const main = Effect.scoped(program.pipe(Effect.provide(RuntimeLayer)));

NodeRuntime.runMain(main, {
  teardown: (exit, onExit) =>
    Exit.isSuccess(exit) && exit.value === RESTART
      ? onExit(RESTART_EXIT_CODE)
      : Runtime.defaultTeardown(exit, onExit),
});
