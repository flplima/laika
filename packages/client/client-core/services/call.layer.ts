/**
 * The Effect services the call machine runs on, as one Layer: the platform's
 * audio and the server the app is on.
 */

import { Layer } from "effect";

import { CallAudio } from "./call-audio.service";
import { CallServer } from "./call-server.service";

export type CallServices = CallAudio | CallServer;

export const callLayer = (options: {
  readonly audio: CallAudio["Service"];
  /** Read when the modes load and when a call starts, never cached. */
  readonly apiBaseUrl: () => string;
}): Layer.Layer<CallServices> =>
  Layer.mergeAll(
    CallAudio.layer(options.audio),
    CallServer.layer(options.apiBaseUrl),
  );
