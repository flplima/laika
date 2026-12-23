/**
 * The audio half of a live voice call, as one Effect service: it owns the
 * call's WebSocket (`<api base>/call`), the microphone and the speaker.
 *
 * Samples never leave it. The call machine and the view only see the text
 * frames (`CallServerFrame`) that `start` streams, and tell it what the user
 * pressed (`mute`, `extend`, `end`). A socket that drops mid-call is its job
 * too: it says `reconnecting`, then takes the call back with the resume token,
 * which never leaves it. Each platform supplies its own layer
 * through its platform seam; one without calls yet uses
 * {@link unavailableCallAudio}.
 */

import { Context, Data, Effect, Layer, Stream } from "effect";
import type { CallServerFrame } from "@laika/shared/call";
import { CALLS_UNAVAILABLE } from "../call-invite";

/** Why a call could not start or went on no longer; `reason` is shown as is. */
export class CallAudioError extends Data.TaggedError("CallAudioError")<{
  readonly reason: string;
}> {}

/** What `start` streams: the server's frames, and the drops between them. */
export type CallSessionFrame =
  | CallServerFrame
  /**
   * The socket went away and the session is taking the call back. Next comes
   * `resumed`, or `ended` when the call is gone, or the stream fails once
   * `CALL_RESUME_GRACE_SEC` is over.
   */
  | { readonly type: "reconnecting" }
  /** Laika's audio started or stopped playing on this device. */
  | { readonly type: "playback"; readonly playing: boolean };

/**
 * How loud each side is now, 0..1: the user's microphone and Laika's audio.
 * Read by the call screen's figure at its own frame rate, never through the
 * call machine: it changes far too often to be state.
 */
export interface CallLevels {
  readonly mic: number;
  readonly laika: number;
}

export const SILENT: CallLevels = { mic: 0, laika: 0 };

export class CallAudio extends Context.Service<
  CallAudio,
  {
    /** False where this platform cannot make calls: no Call button. */
    readonly available: boolean;
    /**
     * Called synchronously inside the tap that starts a call: browsers only
     * let audio play from a context opened during a user gesture.
     */
    readonly unlock: () => void;
    /**
     * Start a call of `modeId` on the server at `baseUrl` (an API base) and
     * stay on it. The stream ends once the call is over and its last audio
     * has played; closing it early ends the call and releases everything.
     */
    readonly start: (
      baseUrl: string,
      modeId: string,
    ) => Stream.Stream<CallSessionFrame, CallAudioError>;
    readonly mute: (muted: boolean) => Effect.Effect<void>;
    /** Ask for more time; the next `timer` frame has the answer. */
    readonly extend: Effect.Effect<void>;
    /** Hang up: playback stops at once, the server answers with `ended`. */
    readonly end: Effect.Effect<void>;
    /**
     * The levels of the call in progress (`SILENT` with none, or where the
     * platform reads them itself, as the native apps do in Swift).
     */
    readonly levels: () => CallLevels;
  }
>()("@laika/client/CallAudio") {
  static layer(audio: CallAudio["Service"]): Layer.Layer<CallAudio> {
    return Layer.succeed(CallAudio, audio);
  }
}


/** For a platform with no call audio yet. */
export const unavailableCallAudio: CallAudio["Service"] = {
  available: false,
  unlock: () => {},
  start: () => Stream.fail(new CallAudioError({ reason: CALLS_UNAVAILABLE })),
  mute: () => Effect.void,
  extend: Effect.void,
  end: Effect.void,
  levels: () => SILENT,
};
