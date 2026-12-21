/**
 * Everything the call machine does to the outside world, over `CallAudio`
 * (the call itself) and `CallServer` (which server, which modes). None fails:
 * a call that breaks becomes a `SESSION_FAILED` event.
 */

import { Effect, Stream } from "effect";
import { createEffectEventStreamLogic } from "@xstate/effect";

import { CallAudio } from "../services/call-audio.service";
import { CallServer } from "../services/call-server.service";
import { frameToCallEvent } from "./call.events";
import type { CallEffects, CallEvent } from "./call.machine";

export const actors = {
  /**
   * The call, from the tap to the last sound. The server is the one the app
   * is on when it starts; a later move does not touch it.
   */
  session: createEffectEventStreamLogic(
    ({ input }: { input: { modeId: string } }) =>
      Stream.unwrap(
        CallServer.use((server) =>
          CallAudio.use((audio) =>
            Effect.succeed(audio.start(server.apiBaseUrl(), input.modeId)),
          ),
        ),
      ).pipe(
        Stream.map(frameToCallEvent),
        Stream.filter((e): e is CallEvent => e !== null),
        Stream.concat(
          Stream.succeed<CallEvent>({ type: "SESSION_CLOSED", data: {} }),
        ),
        Stream.catch((e) =>
          Stream.succeed<CallEvent>({
            type: "SESSION_FAILED",
            data: { reason: e.reason },
          }),
        ),
      ),
  ),
};

export const effects = {
  loadModes: ({ self }) =>
    CallServer.use((server) => {
      const asked = server.apiBaseUrl();
      return server.modes.pipe(
        Effect.flatMap((modes) =>
          Effect.sync(() => {
            // Moved to another server meanwhile: its own answer is coming.
            if (server.apiBaseUrl() !== asked) return;
            self.send({ type: "MODES_LOADED", data: { modes } });
          }),
        ),
      );
    }),
  // Runs after `toggleMuted`, so the context already says what to send.
  sendMute: ({ context }) =>
    CallAudio.use((audio) => audio.mute(context.muted)),
  sendExtend: () => CallAudio.use((audio) => audio.extend),
  sendEnd: () => CallAudio.use((audio) => audio.end),
} satisfies CallEffects;
