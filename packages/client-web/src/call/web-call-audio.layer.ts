/**
 * A voice call in the browser: the microphone, the speaker and the call's
 * WebSocket behind the shared `CallAudio` service. Audio samples stay in this
 * file and its worklet.
 */

/// <reference types="vite/client" />
import { Cause, Effect, Queue, Stream } from "effect";
import {
  CALL_INPUT_SAMPLE_RATE,
  CALL_OUTPUT_SAMPLE_RATE,
  type CallClientFrame,
  type CallServerFrame,
} from "@laika/shared/call";
import {
  CallAudioError,
  type CallAudio,
} from "@laika/client/client-core/services/call-audio.service";
// `no-inline`: small assets become data: URLs, which a CSP may refuse here.
import workletUrl from "./pcm-capture.worklet.js?url&no-inline";

/** How far ahead the first sound after a silence is scheduled. */
const PLAYBACK_LEAD_SEC = 0.03;
/** After `ended`, let what the assistant already said play for this long. */
const DRAIN_LIMIT_MS = 10_000;

interface SessionHandlers {
  readonly onFrame: (frame: CallServerFrame) => void;
  readonly onDone: () => void;
  readonly onFail: (reason: string) => void;
}

interface Session {
  readonly connect: () => Promise<void>;
  readonly mute: (muted: boolean) => void;
  readonly extend: () => void;
  readonly end: () => void;
  readonly release: () => void;
}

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

/** Raw PCM16 as sound, each chunk starting exactly where the last one ends. */
const makePlayer = (context: AudioContext) => {
  const sources = new Set<AudioBufferSourceNode>();
  let nextStart = 0;
  let onIdle: (() => void) | null = null;
  return {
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
      source.connect(context.destination);
      const startAt =
        nextStart > context.currentTime
          ? nextStart
          : context.currentTime + PLAYBACK_LEAD_SEC;
      nextStart = startAt + buffer.duration;
      sources.add(source);
      source.onended = () => {
        sources.delete(source);
        if (sources.size === 0) onIdle?.();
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
      onIdle?.();
    },
    whenIdle: (then: () => void) => {
      if (sources.size === 0) then();
      else onIdle = then;
    },
  };
};

const openSession = (
  playback: AudioContext,
  baseUrl: string,
  modeId: string,
  handlers: SessionHandlers,
): Session => {
  const player = makePlayer(playback);
  let microphone: MediaStream | null = null;
  let capture: AudioContext | null = null;
  let socket: WebSocket | null = null;
  let wakeLock: WakeLockSentinel | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let muted = false;
  let ended = false;
  let hungUp = false;
  let released = false;

  const send = (frame: CallClientFrame) => {
    if (socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(frame));
  };

  const releaseMicrophone = () => {
    microphone?.getTracks().forEach((track) => track.stop());
    microphone = null;
    void capture?.close().catch(() => {});
    capture = null;
  };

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

  const release = () => {
    if (released) return;
    released = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    if (drainTimer !== null) clearTimeout(drainTimer);
    if (!ended && !hungUp) send({ type: "end" });
    socket?.close();
    releaseMicrophone();
    player.clear();
    void playback.close().catch(() => {});
    void wakeLock?.release().catch(() => {});
  };

  const finish = () => {
    if (released) return;
    release();
    handlers.onDone();
  };

  const fail = (reason: string) => {
    if (released) return;
    release();
    handlers.onFail(reason);
  };

  function onPageHide() {
    finish();
  }

  const onText = (raw: string) => {
    let frame: CallServerFrame;
    try {
      frame = JSON.parse(raw) as CallServerFrame;
    } catch {
      return;
    }
    if (typeof frame?.type !== "string") return;
    if (frame.type === "started") started = true;
    if (frame.type === "interrupted") player.clear();
    if (frame.type === "ended") {
      ended = true;
      releaseMicrophone();
    }
    handlers.onFrame(frame);
    if (ended) {
      drainTimer ??= setTimeout(finish, DRAIN_LIMIT_MS);
      player.whenIdle(finish);
    }
  };

  const openSocket = () => {
    const ws = new WebSocket(callSocketUrl(baseUrl, window.location.href));
    socket = ws;
    ws.binaryType = "arraybuffer";
    let opened = false;
    ws.onopen = () => {
      opened = true;
      send({ type: "start", mode: modeId });
    };
    ws.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (released) return;
      if (typeof event.data === "string") onText(event.data);
      else if (!hungUp) player.play(event.data);
    };
    ws.onclose = () => {
      // After `ended` the drain above finishes the call.
      if (ended) return;
      if (opened) finish();
      else fail("The call could not reach the server.");
    };
  };

  return {
    connect: async () => {
      document.addEventListener("visibilitychange", onVisibilityChange);
      window.addEventListener("pagehide", onPageHide);
      void keepAwake();
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch (error) {
        fail(microphoneProblem(error));
        return;
      }
      if (released) {
        // Hung up while the permission prompt was open.
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      microphone = stream;
      try {
        // Its own context, made once the microphone is on: opening one can
        // change the device's rate, and this one must match it.
        const context = new AudioContext();
        capture = context;
        await context.audioWorklet.addModule(workletUrl);
        if (released) return;
        const worklet = new AudioWorkletNode(context, "pcm-capture", {
          numberOfOutputs: 0,
          processorOptions: { targetSampleRate: CALL_INPUT_SAMPLE_RATE },
        });
        worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
          if (!started || muted || ended || hungUp) return;
          if (socket?.readyState === WebSocket.OPEN) socket.send(event.data);
        };
        context.createMediaStreamSource(stream).connect(worklet);
        void context.resume().catch(() => {});
      } catch (error) {
        fail(microphoneProblem(error));
        return;
      }
      openSocket();
    },
    mute: (next) => {
      muted = next;
      send({ type: "mute", muted: next });
    },
    extend: () => send({ type: "extend" }),
    end: () => {
      if (hungUp) return;
      send({ type: "end" });
      hungUp = true;
      releaseMicrophone();
      player.clear();
    },
    release,
  };
};

/** The browser's `CallAudio`: one call at a time. */
export const makeWebCallAudio = (): CallAudio["Service"] => {
  let unlocked: AudioContext | null = null;
  let session: Session | null = null;

  const unlock = () => {
    if (!unlocked || unlocked.state === "closed") unlocked = new AudioContext();
    void unlocked.resume().catch(() => {});
  };

  return {
    // Browsers hide the microphone from pages not served over HTTPS.
    available:
      typeof AudioContext === "function" &&
      typeof AudioWorkletNode === "function" &&
      typeof navigator.mediaDevices?.getUserMedia === "function",
    unlock,
    start: (baseUrl, modeId) =>
      Stream.callback<CallServerFrame, CallAudioError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            unlock();
            const opened = openSession(unlocked!, baseUrl, modeId, {
              onFrame: (frame) => Queue.offerUnsafe(queue, frame),
              onDone: () => Queue.endUnsafe(queue),
              onFail: (reason) =>
                Queue.failCauseUnsafe(
                  queue,
                  Cause.fail(new CallAudioError({ reason })),
                ),
            });
            unlocked = null;
            session = opened;
            void opened.connect();
            return opened;
          }),
          (opened) =>
            Effect.sync(() => {
              opened.release();
              if (session === opened) session = null;
            }),
        ),
      ),
    mute: (muted) => Effect.sync(() => session?.mute(muted)),
    extend: Effect.sync(() => session?.extend()),
    end: Effect.sync(() => session?.end()),
  };
};
