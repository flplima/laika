/**
 * The composer's recorder in the native apps: the `VoiceRecorder` service
 * over `NativeModules.Recorder` (`ios/LaikaIOS/RecorderModule.swift`,
 * compiled into the iOS and the macOS app). Swift records with
 * `AVAudioRecorder` to an m4a (AAC) temp file, keeps it until it is sent or
 * dropped, and uploads it itself, signed as native `fetch` is: the audio
 * never crosses into JavaScript. The level stays in Swift too: the
 * recording waveform is drawn there, so this driver's `level` is 0.
 */

import { Effect } from 'effect';
import {
  parseTranscribeReply,
  transcribeUrl,
  VoiceRecorderError,
  type VoiceClip,
  type VoiceRecorder,
  type VoiceTranscription,
} from '@laika/client/client-core/services/voice-recorder.service';

/** `NativeModules.Recorder`, as `NativeViewBridge.swift` installs it. */
export interface NativeRecorderModule {
  /**
   * Ask for the microphone and start recording `id`. `done(null)` once it
   * records, or `done(reason)`: a sentence the user can act on.
   */
  start(id: string, done: (problem: string | null) => void): void;
  /**
   * Stop recording `id` and keep the file. `done(json)` with
   * `{ durationMs, mimeType }`, or `done(null)` when nothing was recorded.
   */
  stop(id: string, done: (clip: string | null) => void): void;
  /** Stop recording `id`, if it does, and delete it. */
  cancel(id: string): void;
  /**
   * POST the kept file of `id` to `url` (the body is the audio).
   * `done(status, body)`; status 0 when the request did not go out.
   */
  upload(
    id: string,
    url: string,
    done: (status: number, body: string) => void,
  ): void;
  /** Delete the kept file of `id`. */
  discard(id: string): void;
}

declare const NativeModules: { Recorder?: NativeRecorderModule } | undefined;

const nativeRecorder = (): NativeRecorderModule | undefined =>
  typeof NativeModules !== 'undefined' ? NativeModules?.Recorder : undefined;

/** The recorder over the native module; unavailable where it is missing. */
export function makeNativeVoiceRecorder(
  module: NativeRecorderModule | undefined = nativeRecorder(),
): VoiceRecorder['Service'] | undefined {
  if (!module) return undefined;
  const clips = new Map<string, VoiceClip>();
  return {
    available: true,
    start: (id) =>
      Effect.callback<void, VoiceRecorderError>((resume) => {
        module.start(id, (problem) =>
          resume(
            problem
              ? Effect.fail(new VoiceRecorderError({ reason: problem }))
              : Effect.void,
          ),
        );
      }),
    stop: (id) =>
      Effect.callback<VoiceClip | null>((resume) => {
        module.stop(id, (json) => {
          if (!json) return resume(Effect.succeed(null));
          try {
            const raw = JSON.parse(json) as {
              durationMs?: number;
              mimeType?: string;
            };
            const clip: VoiceClip = {
              id,
              durationMs: Number(raw.durationMs) || 0,
              mimeType: raw.mimeType || 'audio/mp4',
            };
            clips.set(id, clip);
            resume(Effect.succeed(clip));
          } catch {
            resume(Effect.succeed(null));
          }
        });
      }),
    cancel: (id) =>
      Effect.sync(() => {
        clips.delete(id);
        module.cancel(id);
      }),
    upload: (id, apiBaseUrl) =>
      Effect.callback<VoiceTranscription, VoiceRecorderError>((resume) => {
        const clip = clips.get(id);
        if (!clip) {
          return resume(
            Effect.fail(
              new VoiceRecorderError({
                reason: 'The recording is gone. Record it again.',
              }),
            ),
          );
        }
        module.upload(id, transcribeUrl(apiBaseUrl, clip), (status, body) => {
          if (status === 0) {
            return resume(
              Effect.fail(
                new VoiceRecorderError({
                  reason: body
                    ? `Could not reach the server: ${body}`
                    : 'Could not reach the server.',
                }),
              ),
            );
          }
          const reply = parseTranscribeReply(status, body);
          resume(
            reply instanceof VoiceRecorderError
              ? Effect.fail(reply)
              : Effect.succeed(reply),
          );
        });
      }),
    discard: (id) =>
      Effect.sync(() => {
        clips.delete(id);
        module.discard(id);
      }),
    level: () => 0,
  };
}
