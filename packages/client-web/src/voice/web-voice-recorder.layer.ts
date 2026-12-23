/**
 * The composer's recorder in the browser: `MediaRecorder` over the
 * microphone, webm/opus where the browser has it (Chrome, Firefox) and mp4
 * elsewhere (Safari). A finished recording stays in memory as a `Blob`
 * until it is sent or dropped; nothing goes to disk. The level comes from
 * an `AnalyserNode` on the same stream, read by the waveform each frame.
 *
 * The microphone is released as soon as a recording stops or is dropped.
 */

import { Effect } from "effect";
import {
  parseTranscribeReply,
  transcribeUrl,
  VoiceRecorderError,
  type VoiceClip,
  type VoiceRecorder,
} from "@laika/client/client-core/services/voice-recorder.service";

/** The types to try, in order; the first the browser records wins. */
const MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

const BLOCKED =
  "Laika can't use the microphone: it is blocked for this site. Allow it in the site's settings (the icon left of the address), then try again.";
const NO_MICROPHONE = "No microphone was found. Connect one, then try again.";
const INSECURE =
  "The microphone works only over HTTPS. Open Laika at its https:// address to record.";

/** What the browser gives; a test passes fakes. */
export interface WebVoiceDeps {
  readonly getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  readonly MediaRecorder?: typeof MediaRecorder;
  readonly AudioContext?: typeof AudioContext;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface Live {
  readonly id: string;
  readonly stream: MediaStream;
  readonly recorder: MediaRecorder;
  readonly chunks: Blob[];
  readonly mimeType: string;
  readonly startedAt: number;
  readonly context: AudioContext | null;
  readonly analyser: AnalyserNode | null;
}

interface Kept {
  readonly blob: Blob;
  readonly clip: VoiceClip;
}

const errorReason = (error: unknown): string => {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError") return BLOCKED;
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return NO_MICROPHONE;
  }
  return `The microphone could not be used: ${
    error instanceof Error ? error.message : String(error)
  }`;
};

export function makeWebVoiceRecorder(
  deps: WebVoiceDeps = {},
): VoiceRecorder["Service"] {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const getUserMedia =
    deps.getUserMedia ??
    (nav?.mediaDevices?.getUserMedia
      ? (c: MediaStreamConstraints) => nav.mediaDevices.getUserMedia(c)
      : undefined);
  const Recorder =
    deps.MediaRecorder ??
    (typeof MediaRecorder !== "undefined" ? MediaRecorder : undefined);
  const Context =
    deps.AudioContext ??
    (typeof AudioContext !== "undefined" ? AudioContext : undefined);
  const doFetch =
    deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const now = deps.now ?? (() => performance.now());

  /** The id being started: a cancel or stop before the microphone opens clears it. */
  let starting: string | null = null;
  let live: Live | null = null;
  const kept = new Map<string, Kept>();
  const levelBuffer = new Uint8Array(512);

  const release = (rec: Live) => {
    for (const track of rec.stream.getTracks()) track.stop();
    void rec.context?.close().catch(() => {});
  };

  const pickMime = (): string => {
    if (!Recorder || typeof Recorder.isTypeSupported !== "function") return "";
    return MIME_TYPES.find((t) => Recorder.isTypeSupported(t)) ?? "";
  };

  const open = async (id: string): Promise<void> => {
    if (!getUserMedia || !Recorder) {
      throw new VoiceRecorderError({
        reason:
          typeof isSecureContext !== "undefined" && !isSecureContext
            ? INSECURE
            : NO_MICROPHONE,
      });
    }
    let stream: MediaStream;
    try {
      stream = await getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (error) {
      throw new VoiceRecorderError({ reason: errorReason(error) });
    }
    if (starting !== id) {
      // Let go (or slid away) before the microphone opened.
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    starting = null;
    const mime = pickMime();
    const recorder = mime
      ? new Recorder(stream, { mimeType: mime })
      : new Recorder(stream);
    let context: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    try {
      if (Context) {
        context = new Context();
        analyser = context.createAnalyser();
        analyser.fftSize = 512;
        context.createMediaStreamSource(stream).connect(analyser);
      }
    } catch {
      analyser = null;
    }
    const chunks: Blob[] = [];
    recorder.addEventListener("dataavailable", (e: BlobEvent) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    });
    recorder.start(250);
    live = {
      id,
      stream,
      recorder,
      chunks,
      mimeType: (recorder.mimeType || mime || "audio/webm").split(";")[0]!,
      startedAt: now(),
      context,
      analyser,
    };
  };

  const close = (id: string): Promise<VoiceClip | null> => {
    if (starting === id) starting = null;
    const rec = live;
    if (!rec || rec.id !== id) return Promise.resolve(null);
    live = null;
    const durationMs = Math.max(0, now() - rec.startedAt);
    return new Promise((resolve) => {
      const done = () => {
        release(rec);
        const blob = new Blob(rec.chunks, { type: rec.mimeType });
        const clip = { id, durationMs, mimeType: rec.mimeType };
        kept.set(id, { blob, clip });
        resolve(clip);
      };
      if (rec.recorder.state === "inactive") return done();
      rec.recorder.addEventListener("stop", done, { once: true });
      rec.recorder.stop();
    });
  };

  return {
    available: Boolean(getUserMedia && Recorder),

    start: (id) => {
      starting = id;
      return Effect.tryPromise({
        try: () => open(id),
        catch: (e) =>
          e instanceof VoiceRecorderError
            ? e
            : new VoiceRecorderError({ reason: errorReason(e) }),
      });
    },

    stop: (id) => Effect.promise(() => close(id)),

    cancel: (id) =>
      Effect.promise(() => close(id)).pipe(
        Effect.map(() => {
          kept.delete(id);
        }),
      ),

    upload: (id, apiBaseUrl) =>
      Effect.tryPromise({
        try: async () => {
          const item = kept.get(id);
          if (!item) {
            throw new VoiceRecorderError({
              reason: "The recording is gone. Record it again.",
            });
          }
          const res = await doFetch(transcribeUrl(apiBaseUrl, item.clip), {
            method: "POST",
            headers: { "Content-Type": item.clip.mimeType },
            body: item.blob,
          });
          const reply = parseTranscribeReply(res.status, await res.text());
          if (reply instanceof VoiceRecorderError) throw reply;
          return reply;
        },
        catch: (e) =>
          e instanceof VoiceRecorderError
            ? e
            : new VoiceRecorderError({
                reason: `Could not reach the server: ${
                  e instanceof Error ? e.message : String(e)
                }`,
              }),
      }),

    discard: (id) =>
      Effect.sync(() => {
        kept.delete(id);
      }),

    level: () => {
      const analyser = live?.analyser;
      if (!analyser) return 0;
      const buffer = levelBuffer.subarray(0, analyser.fftSize);
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (const v of buffer) {
        const x = (v - 128) / 128;
        sum += x * x;
      }
      // Speech sits around 0.05-0.2 RMS; spread it over the bar's height.
      return Math.min(1, Math.sqrt(sum / buffer.length) * 4);
    },
  };
}
