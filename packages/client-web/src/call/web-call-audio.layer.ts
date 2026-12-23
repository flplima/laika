/**
 * A voice call in the browser: the microphone, the speaker and the call's
 * WebSocket, as the driver of the shared call session
 * (`@laika/client/client-core/services/call-session.ts`), which owns the
 * protocol and the reconnects. Audio samples stay in this file and its
 * worklet.
 */

/// <reference types="vite/client" />
import { Effect } from "effect";
import {
  CALL_INPUT_SAMPLE_RATE,
  CALL_OUTPUT_SAMPLE_RATE,
} from "@laika/shared/call";
import {
  CallAudioError,
  type CallAudio,
} from "@laika/client/client-core/services/call-audio.service";
import {
  callAudioOver,
  type CallDriver,
  type CallDriverSignals,
} from "@laika/client/client-core/services/call-session";
// `no-inline`: small assets become data: URLs, which a CSP may refuse here.
import workletUrl from "./pcm-capture.worklet.js?url&no-inline";

/** How far ahead the first sound after a silence is scheduled. */
const PLAYBACK_LEAD_SEC = 0.03;

/** `/api` or `https://host/api` → the call's `ws(s)://…/api/call`. */
export const callSocketUrl = (baseUrl: string, pageUrl: string): string => {
  const url = new URL(`${baseUrl.replace(/\/+$/, "")}/call`, pageUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

const microphoneProblem = (error: unknown): string => {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError")
    return "Microphone access was denied. Allow it in the browser and try again.";
  if (name === "NotFoundError") return "No microphone was found.";
  return `The microphone could not be used${error instanceof Error ? `: ${error.message}` : "."}`;
};

/** RMS of PCM16 samples, as 0..1 with speech near the top. */
export const pcmLevel = (samples: Int16Array): number => {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]! / 32768;
    sum += v * v;
  }
  // Speech sits around 0.05..0.3 RMS: stretch it to fill the range.
  return Math.min(1, Math.sqrt(sum / samples.length) * 4);
};

/**
 * Raw PCM16 as sound, each chunk starting exactly where the last one ends.
 * `onPlaying` hears when the first sound after a silence is queued and when
 * nothing is left.
 */
const makePlayer = (
  context: AudioContext,
  onPlaying: (playing: boolean) => void,
) => {
  const sources = new Set<AudioBufferSourceNode>();
  let nextStart = 0;
  let onIdle: (() => void) | null = null;
  // What is playing passes through it, so the figure can read its level.
  const analyser =
    typeof context.createAnalyser === "function"
      ? context.createAnalyser()
      : null;
  analyser?.connect(context.destination);
  const wave = analyser ? new Float32Array(analyser.fftSize) : null;
  const idle = () => {
    onPlaying(false);
    onIdle?.();
  };
  return {
    /** How loud what is playing now is, 0..1. */
    level: (): number => {
      if (!analyser || !wave || sources.size === 0) return 0;
      analyser.getFloatTimeDomainData(wave);
      let sum = 0;
      for (let i = 0; i < wave.length; i++) sum += wave[i]! * wave[i]!;
      return Math.min(1, Math.sqrt(sum / wave.length) * 4);
    },
    play: (pcm: ArrayBuffer) => {
      const samples = new Int16Array(pcm, 0, pcm.byteLength >> 1);
      if (samples.length === 0) return;
      const buffer = context.createBuffer(
        1,
        samples.length,
        CALL_OUTPUT_SAMPLE_RATE,
      );
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(analyser ?? context.destination);
      const startAt =
        nextStart > context.currentTime
          ? nextStart
          : context.currentTime + PLAYBACK_LEAD_SEC;
      nextStart = startAt + buffer.duration;
      if (sources.size === 0) onPlaying(true);
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        if (sources.size === 0) idle();
      };
      source.start(startAt);
    },
    /** Drop everything not played yet. */
    clear: () => {
      for (const source of sources) {
        source.onended = null;
        source.stop();
      }
      sources.clear();
      nextStart = 0;
      idle();
    },
    whenIdle: (then: () => void) => {
      if (sources.size === 0) then();
      else onIdle = then;
    },
  };
};

/**
 * The browser's half of one call: the playback context it was handed (opened
 * in the tap), its own capture context and worklet, the call's WebSockets and
 * the screen's wake lock. The session (`call-session.ts`) decides the rest.
 */
const webDriver = (
  playback: AudioContext,
  baseUrl: string,
  signals: CallDriverSignals,
): CallDriver => {
  const player = makePlayer(playback, signals.playback);
  /** The last microphone chunk's level, and when it came. */
  let micLevel = 0;
  let micLevelAt = 0;
  let microphone: MediaStream | null = null;
  let capture: AudioContext | null = null;
  /** The newest socket: microphone audio goes up it, its audio plays. */
  let current: WebSocket | null = null;
  let wakeLock: WakeLockSentinel | null = null;
  let sending = false;
  let playing = true;
  let released = false;

  // The lock is lost each time the page is hidden, so it is asked for again.
  const keepAwake = async () => {
    if (wakeLock && !wakeLock.released) return;
    const lock = await navigator.wakeLock
      ?.request("screen")
      .catch(() => undefined);
    if (!lock) return;
    if (released) void lock.release().catch(() => {});
    else wakeLock = lock;
  };

  const onVisibilityChange = () => {
    if (document.visibilityState !== "visible") return;
    void keepAwake();
    // iOS suspends audio in the background.
    void playback.resume().catch(() => {});
    void capture?.resume().catch(() => {});
  };
  const onPageHide = () => signals.leave();
  const onOnline = () => signals.networkBack();

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("online", onOnline);
  void keepAwake();

  const stopMicrophone = () => {
    microphone?.getTracks().forEach((track) => track.stop());
    microphone = null;
    void capture?.close().catch(() => {});
    capture = null;
  };

  return {
    startMicrophone: Effect.tryPromise({
      try: () =>
        navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        }),
      catch: (error) =>
        new CallAudioError({ reason: microphoneProblem(error) }),
    }).pipe(
      Effect.flatMap((stream) => {
        microphone = stream;
        // Hung up while the permission prompt was open: the session stops it.
        if (released) return Effect.void;
        return Effect.tryPromise({
          try: async () => {
            // Its own context, made once the microphone is on: opening one
            // can change the device's rate, and this one must match it.
            const context = new AudioContext();
            capture = context;
            await context.audioWorklet.addModule(workletUrl);
            if (released) return;
            const worklet = new AudioWorkletNode(context, "pcm-capture", {
              numberOfOutputs: 0,
              processorOptions: { targetSampleRate: CALL_INPUT_SAMPLE_RATE },
            });
            worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
              // Muted is silent on screen too.
              micLevel = sending
                ? pcmLevel(
                    new Int16Array(event.data, 0, event.data.byteLength >> 1),
                  )
                : 0;
              micLevelAt = performance.now();
              if (sending && current?.readyState === WebSocket.OPEN)
                current.send(event.data);
            };
            context.createMediaStreamSource(stream).connect(worklet);
            void context.resume().catch(() => {});
          },
          catch: (error) =>
            new CallAudioError({ reason: microphoneProblem(error) }),
        });
      }),
    ),
    stopMicrophone,
    openSocket: (handlers) => {
      const ws = new WebSocket(callSocketUrl(baseUrl, window.location.href));
      current = ws;
      ws.binaryType = "arraybuffer";
      let closed = false;
      ws.onopen = () => handlers.onOpen();
      ws.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (typeof event.data === "string") handlers.onText(event.data);
        else if (playing && !released && current === ws)
          player.play(event.data);
      };
      ws.onclose = () => {
        if (closed) return;
        closed = true;
        handlers.onClose();
      };
      return {
        isOpen: () => ws.readyState === WebSocket.OPEN,
        send: (text) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(text);
        },
        close: () => {
          if (current === ws) current = null;
          ws.close();
        },
      };
    },
    setSending: (on) => {
      sending = on;
    },
    setPlaying: (on) => {
      playing = on;
    },
    flushPlayback: () => player.clear(),
    whenPlaybackIdle: (then) => player.whenIdle(then),
    levels: () => ({
      // A chunk comes every few tens of ms; none for a while is silence.
      mic: performance.now() - micLevelAt < 250 ? micLevel : 0,
      laika: player.level(),
    }),
    release: () => {
      if (released) return;
      released = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("online", onOnline);
      current = null;
      stopMicrophone();
      player.clear();
      void playback.close().catch(() => {});
      void wakeLock?.release().catch(() => {});
    },
  };
};

/** The browser's `CallAudio`: one call at a time. */
export const makeWebCallAudio = (): CallAudio["Service"] => {
  let unlocked: AudioContext | null = null;

  const unlock = () => {
    if (!unlocked || unlocked.state === "closed") unlocked = new AudioContext();
    void unlocked.resume().catch(() => {});
  };

  return callAudioOver({
    // Browsers hide the microphone from pages not served over HTTPS.
    available:
      typeof AudioContext === "function" &&
      typeof AudioWorkletNode === "function" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
    unlock,
    driver: (baseUrl, signals) => {
      unlock();
      const playback = unlocked!;
      unlocked = null;
      return webDriver(playback, baseUrl, signals);
    },
  });
};
