/**
 * A scripted recorder for tests: no microphone, no network. A test says
 * how long each recording lasts (`durationMs`), whether the microphone
 * opens (`refuse`), and how each upload ends (`uploads`, in order), and
 * reads back what the machine asked of it (`calls`).
 */

import { Effect } from "effect";
import {
  VoiceRecorderError,
  type VoiceRecorder,
  type VoiceTranscription,
} from "./voice-recorder.service";

export interface FakeVoiceRecorder {
  readonly recorder: VoiceRecorder["Service"];
  /** Every call, in order: `start:<id>`, `stop:<id>`, `upload:<id>`, … */
  readonly calls: string[];
  /** How long the next stopped recording lasts. */
  durationMs: number;
  /** Set: the microphone refuses with this sentence. */
  refuse: string | null;
  /**
   * How the next uploads end: a transcript, an Error for a failure, or
   * null for one that never answers.
   */
  readonly uploads: Array<string | Error | null>;
  /** The ids whose recording is still kept. */
  readonly kept: Set<string>;
  /** Where the uploads went. */
  readonly uploadedTo: string[];
}

export const makeFakeVoiceRecorder = (
  options: { readonly available?: boolean } = {},
): FakeVoiceRecorder => {
  const recording = new Set<string>();
  const fake: FakeVoiceRecorder = {
    calls: [],
    durationMs: 3000,
    refuse: null,
    uploads: [],
    kept: new Set(),
    uploadedTo: [],
    recorder: {
      available: options.available ?? true,
      start: (id) =>
        Effect.suspend(() => {
          fake.calls.push(`start:${id}`);
          if (fake.refuse) {
            return Effect.fail(new VoiceRecorderError({ reason: fake.refuse }));
          }
          recording.add(id);
          return Effect.void;
        }),
      stop: (id) =>
        Effect.sync(() => {
          fake.calls.push(`stop:${id}`);
          if (!recording.delete(id)) return null;
          fake.kept.add(id);
          return { id, durationMs: fake.durationMs, mimeType: "audio/webm" };
        }),
      cancel: (id) =>
        Effect.sync(() => {
          fake.calls.push(`cancel:${id}`);
          recording.delete(id);
          fake.kept.delete(id);
        }),
      upload: (id, apiBaseUrl) =>
        Effect.suspend(() => {
          fake.calls.push(`upload:${id}`);
          fake.uploadedTo.push(apiBaseUrl);
          const next =
            fake.uploads.length > 0
              ? (fake.uploads.shift() as string | Error | null)
              : "hello from a voice message";
          if (next === null) return Effect.never;
          if (next instanceof Error) {
            return Effect.fail(new VoiceRecorderError({ reason: next.message }));
          }
          const reply: VoiceTranscription = {
            transcript: next,
            attachment: {
              kind: "audio",
              url: `/api/assets/${id}.webm`,
              filename: "voice-message.webm",
              mimeType: "audio/webm",
              durationMs: fake.durationMs,
              transcript: next,
            },
          };
          return Effect.succeed(reply);
        }),
      discard: (id) =>
        Effect.sync(() => {
          fake.calls.push(`discard:${id}`);
          fake.kept.delete(id);
        }),
      level: () => 0.5,
    },
  };
  return fake;
};
