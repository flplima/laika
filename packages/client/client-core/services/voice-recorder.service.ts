/**
 * The composer's recorder, as one Effect service: the microphone, the
 * recording it keeps until it is sent, and its upload to
 * `POST <api>/transcribe`. Each platform supplies its own (the browser's
 * `MediaRecorder`, the native apps' `NativeModules.Recorder`); a client
 * without one has no microphone in the composer.
 *
 * The app machine starts, stops and uploads by the recording's id; audio
 * never reaches it. How loud the microphone is (`level`) is read by the
 * view's waveform at its own frame rate, never through the machine.
 */

import { Context, Data, Effect, Layer } from "effect";
import type { AudioAttachmentValue } from "./chat-data.schema";

/** Why the microphone could not record; `reason` is shown as is. */
export class VoiceRecorderError extends Data.TaggedError("VoiceRecorderError")<{
  readonly reason: string;
}> {}

/** A finished recording, kept by the recorder until `discard`. */
export interface VoiceClip {
  readonly id: string;
  readonly durationMs: number;
  readonly mimeType: string;
}

/** What `/api/transcribe` answers: the stored recording and its words. */
export interface VoiceTranscription {
  readonly attachment: AudioAttachmentValue;
  readonly transcript: string;
}

export class VoiceRecorder extends Context.Service<
  VoiceRecorder,
  {
    /** False where this platform cannot record: no microphone is drawn. */
    readonly available: boolean;
    /**
     * Ask for the microphone and start recording `id`. Succeeds once it
     * records; fails with a sentence the user can act on.
     */
    readonly start: (id: string) => Effect.Effect<void, VoiceRecorderError>;
    /**
     * Stop recording `id` and keep it. Null when nothing was recorded (it
     * was cancelled, or stopped before the microphone opened).
     */
    readonly stop: (id: string) => Effect.Effect<VoiceClip | null>;
    /** Stop recording `id`, if it does, and drop it. */
    readonly cancel: (id: string) => Effect.Effect<void>;
    /** Send the kept recording `id` to `<apiBaseUrl>/transcribe`. */
    readonly upload: (
      id: string,
      apiBaseUrl: string,
    ) => Effect.Effect<VoiceTranscription, VoiceRecorderError>;
    /** Forget the kept recording `id` (a temp file is deleted). */
    readonly discard: (id: string) => Effect.Effect<void>;
    /** How loud the microphone is now, 0..1 (0 when not recording). */
    readonly level: () => number;
  }
>()("@laika/client/VoiceRecorder") {
  static layer(recorder: VoiceRecorder["Service"]): Layer.Layer<VoiceRecorder> {
    return Layer.succeed(VoiceRecorder, recorder);
  }
}

/** The longest voice message: it is sent when it reaches this. */
export const VOICE_MAX_MS = 5 * 60 * 1000;
/** Shorter than this, a recording is dropped without a word. */
export const VOICE_MIN_MS = 1000;

/** The file name a recording is uploaded under, by its type. */
export const voiceFileName = (mimeType: string): string => {
  const type = mimeType.split(";")[0]!.trim().toLowerCase();
  const ext =
    type === "audio/mp4" || type === "audio/m4a" || type === "audio/x-m4a"
      ? "m4a"
      : type === "audio/ogg"
        ? "ogg"
        : type === "audio/mpeg"
          ? "mp3"
          : type === "audio/wav"
            ? "wav"
            : "webm";
  return `voice-message.${ext}`;
};

/** `POST` here, the raw audio as the body. */
export const transcribeUrl = (
  apiBaseUrl: string,
  clip: Pick<VoiceClip, "durationMs" | "mimeType">,
): string => {
  const base = apiBaseUrl.replace(/\/$/, "");
  const name = encodeURIComponent(voiceFileName(clip.mimeType));
  return `${base}/transcribe?name=${name}&durationMs=${Math.round(clip.durationMs)}`;
};

/** The upload's answer, or why it failed, in words for the bubble. */
export const parseTranscribeReply = (
  status: number,
  body: string,
): VoiceTranscription | VoiceRecorderError => {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (status < 200 || status >= 300) {
    const message =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : null;
    return new VoiceRecorderError({
      reason:
        status === 413
          ? "The recording is too long to send."
          : (message ?? `The server answered ${status}.`),
    });
  }
  const reply = parsed as {
    attachment?: Partial<AudioAttachmentValue>;
    transcript?: unknown;
  } | null;
  const a = reply?.attachment;
  if (!a || a.kind !== "audio" || typeof a.url !== "string") {
    return new VoiceRecorderError({ reason: "The server's answer made no sense." });
  }
  return {
    attachment: {
      kind: "audio",
      url: a.url,
      filename: typeof a.filename === "string" ? a.filename : "voice-message",
      mimeType: typeof a.mimeType === "string" ? a.mimeType : "audio/webm",
      ...(typeof a.durationMs === "number" ? { durationMs: a.durationMs } : {}),
      ...(typeof a.transcript === "string" ? { transcript: a.transcript } : {}),
    },
    transcript: typeof reply?.transcript === "string" ? reply.transcript : "",
  };
};

/** `0:07`, `1:30`: how long a recording is. */
export const formatVoiceDuration = (ms: number): string => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};
