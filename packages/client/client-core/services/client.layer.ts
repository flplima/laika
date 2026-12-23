/**
 * Every Effect service a client runs on, as one Layer. A client plugs in its
 * storage adapter and its server transport; every runtime (the XState app
 * actor, the web and iOS runtimes) takes the same Layer.
 */

import { Layer } from "effect";

import type { ILocalDatabaseAdapter } from "../message";
import type { ServerEventsDeps } from "../server-events";
import { LocalDatabase } from "./local-database.service";
import { ServerDirectory } from "./server-directory.service";
import { ServerEvents } from "./server-events.service";
import { VoiceRecorder } from "./voice-recorder.service";

export type ClientServices = LocalDatabase | ServerEvents;

/**
 * `directory` is optional: without one (a test's fakes, say) the app
 * machine talks to `serverEvents.apiBaseUrl` alone and never probes.
 */
export const clientLayer = (options: {
  readonly database: ILocalDatabaseAdapter;
  readonly serverEvents: ServerEventsDeps;
  readonly directory?: ServerDirectory["Service"];
  /** Optional too: without one, the composer has no microphone. */
  readonly recorder?: VoiceRecorder["Service"];
}): Layer.Layer<ClientServices> => {
  const base = Layer.mergeAll(
    LocalDatabase.layer(options.database),
    ServerEvents.layer(options.serverEvents),
  );
  const withDirectory = options.directory
    ? Layer.merge(base, ServerDirectory.layer(options.directory))
    : base;
  return options.recorder
    ? Layer.merge(withDirectory, VoiceRecorder.layer(options.recorder))
    : withDirectory;
};
