/**
 * One live call's session rules, written once for every platform: what goes
 * on the socket and when, the drop → `reconnecting` → `resume` dance with its
 * backoff and the `CALL_RESUME_GRACE_SEC` limit, hanging up, and the drain of
 * the last audio before the call is over.
 *
 * A platform supplies a `CallDriver`: its sockets, its microphone and its
 * speaker. Audio samples never pass through here; the session only says
 * whether captured audio goes up now (`setSending`), whether received audio
 * plays (`setPlaying`), and when to drop what is queued (`flushPlayback`).
 * The browser's driver is `client-web/src/call/web-call-audio.layer.ts`; the
 * native apps' is `client-mobile/src/platform/ios.call-audio.ts`.
 *
 * The driver also says when Laika's audio starts and stops playing
 * (`signals.playback`), which the session passes on as a `playback` frame,
 * and may give the levels of both sides (`levels`), read by the call
 * screen's figure at its own pace and never sent as frames.
 *
 * `callAudioOver` wraps sessions into the shared `CallAudio` service.
 */

import { Cause, Effect, Option, Queue, Stream } from "effect";
import {
  CALL_RESUME_GRACE_SEC,
  type CallClientFrame,
  type CallServerFrame,
} from "@laika/shared/call";
import {
  CallAudioError,
  SILENT,
  type CallAudio,
  type CallLevels,
  type CallSessionFrame,
} from "./call-audio.service";

/** After `ended`, let what the assistant already said play for this long. */
export const DRAIN_LIMIT_MS = 10_000;
/** How long after each failed try to take a dropped call back comes the next. */
export const RESUME_BACKOFF_MS = [500, 1000, 2000] as const;
/** A try with no answer by then is given up: a dead network can hang it. */
export const RESUME_ATTEMPT_MS = 5000;
/**
 * Playback that stops for less than this is still Laika speaking: a gap
 * between two chunks must not flip the figure to listening and back.
 */
export const PLAYBACK_OFF_DELAY_MS = 300;

/** What a socket tells the session. Text frames only: audio is the driver's. */
export interface CallSocketHandlers {
  readonly onOpen: () => void;
  readonly onText: (raw: string) => void;
  /** Closed, by either side or by the network. Called at most once. */
  readonly onClose: () => void;
}

export interface CallSocket {
  readonly isOpen: () => boolean;
  /** A text frame; dropped when the socket is not open. */
  readonly send: (text: string) => void;
  readonly close: () => void;
}

/**
 * A platform's half of one call. Its newest socket is the call's: captured
 * audio goes up that one, and only audio from that one plays.
 */
export interface CallDriver {
  /**
   * Turn the microphone on. Fails with a reason a person can act on
   * (permission denied, no microphone).
   */
  readonly startMicrophone: Effect.Effect<void, CallAudioError>;
  readonly stopMicrophone: () => void;
  /** A new socket to `<api base>/call`. */
  readonly openSocket: (handlers: CallSocketHandlers) => CallSocket;
  /** Whether captured audio goes up the newest socket now. */
  readonly setSending: (on: boolean) => void;
  /** Whether received audio plays; when off it is dropped. */
  readonly setPlaying: (on: boolean) => void;
  /** Drop every sound not played yet. */
  readonly flushPlayback: () => void;
  /** `then` once nothing is left to play (at once if nothing is). */
  readonly whenPlaybackIdle: (then: () => void) => void;
  /** Free everything. The session calls it once, last. */
  readonly release: () => void;
  /**
   * How loud the microphone and Laika's audio are now, 0..1, read at a
   * figure's frame rate. Absent: the platform shows its levels itself.
   */
  readonly levels?: () => CallLevels;
}

/** What the platform may tell the session while a call lasts. */
export interface CallDriverSignals {
  /** The app or page is going away: the call is over. */
  readonly leave: () => void;
  /** The network came back: try to take a dropped call back at once. */
  readonly networkBack: () => void;
  /** The audio broke and cannot go on (`reason` is shown as is). */
  readonly fail: (reason: string) => void;
  /**
   * Laika's audio started (`true`: the first sound after a silence) or
   * stopped (`false`: nothing left queued, or a flush).
   */
  readonly playback: (playing: boolean) => void;
}

interface SessionHandlers {
  readonly onFrame: (frame: CallSessionFrame) => void;
  readonly onDone: () => void;
  readonly onFail: (reason: string) => void;
}

export interface CallSession {
  readonly connect: () => Promise<void>;
  readonly mute: (muted: boolean) => void;
  readonly extend: () => void;
  readonly end: () => void;
  readonly release: () => void;
  readonly levels: () => CallLevels;
}

export const openCallSession = (
  makeDriver: (signals: CallDriverSignals) => CallDriver,
  modeId: string,
  handlers: SessionHandlers,
): CallSession => {
  let socket: CallSocket | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  /** From `started`: what takes the call back. A credential; it stays here. */
  let ticket: { readonly callId: string; readonly token: string } | null = null;
  /** Set from the drop until the server answers `resumed` or `ended`. */
  let reconnect: {
    failures: number;
    retry: ReturnType<typeof setTimeout> | null;
    readonly giveUp: ReturnType<typeof setTimeout>;
  } | null = null;
  let muted = false;
  let ended = false;
  let hungUp = false;
  let released = false;
  /** What the call was last told about playback, and the stop on its way. */
  let playbackShown = false;
  let playbackOff: ReturnType<typeof setTimeout> | null = null;

  const onPlayback = (playing: boolean) => {
    if (released) return;
    if (playing) {
      if (playbackOff !== null) clearTimeout(playbackOff);
      playbackOff = null;
      if (playbackShown) return;
      playbackShown = true;
      handlers.onFrame({ type: "playback", playing: true });
      return;
    }
    if (!playbackShown || playbackOff !== null) return;
    playbackOff = setTimeout(() => {
      playbackOff = null;
      if (released || !playbackShown) return;
      playbackShown = false;
      handlers.onFrame({ type: "playback", playing: false });
    }, PLAYBACK_OFF_DELAY_MS);
  };

  const driver = makeDriver({
    leave: () => finish(),
    networkBack: () => onNetworkBack(),
    fail: (reason) => fail(reason),
    playback: (playing) => onPlayback(playing),
  });

  let sending: boolean | null = null;
  let playing: boolean | null = null;
  /** Tell the driver what the rules allow now, when that changed. */
  const sync = () => {
    if (released) return;
    const nextSending =
      ticket !== null && !reconnect && !muted && !ended && !hungUp;
    const nextPlaying = !hungUp && !reconnect;
    if (nextSending !== sending) driver.setSending((sending = nextSending));
    if (nextPlaying !== playing) driver.setPlaying((playing = nextPlaying));
  };

  const send = (frame: CallClientFrame) => {
    if (socket?.isOpen()) socket.send(JSON.stringify(frame));
  };

  const release = () => {
    if (released) return;
    stopReconnecting();
    if (drainTimer !== null) clearTimeout(drainTimer);
    if (playbackOff !== null) clearTimeout(playbackOff);
    if (!ended && !hungUp) send({ type: "end" });
    released = true;
    const last = socket;
    socket = null;
    last?.close();
    driver.setSending(false);
    driver.stopMicrophone();
    driver.flushPlayback();
    driver.release();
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

  const stopReconnecting = () => {
    if (!reconnect) return;
    clearTimeout(reconnect.giveUp);
    if (reconnect.retry !== null) clearTimeout(reconnect.retry);
    reconnect = null;
  };

  /** Try now; `retry` then waits for the answer, or for the next try. */
  const resume = () => {
    if (!reconnect) return;
    if (reconnect.retry !== null) clearTimeout(reconnect.retry);
    reconnect.retry = setTimeout(onResumeFailed, RESUME_ATTEMPT_MS);
    openSocket();
  };

  const onResumeFailed = () => {
    if (!reconnect) return;
    dropSocket();
    if (reconnect.retry !== null) clearTimeout(reconnect.retry);
    const last = RESUME_BACKOFF_MS.length - 1;
    reconnect.retry = setTimeout(
      resume,
      RESUME_BACKOFF_MS[Math.min(++reconnect.failures, last)],
    );
  };

  /** The socket went away mid-call: keep the microphone, take the call back. */
  const onDropped = () => {
    dropSocket();
    driver.flushPlayback();
    reconnect = {
      failures: 0,
      retry: setTimeout(resume, RESUME_BACKOFF_MS[0]),
      giveUp: setTimeout(
        () => fail("The connection dropped."),
        CALL_RESUME_GRACE_SEC * 1000,
      ),
    };
    sync();
    handlers.onFrame({ type: "reconnecting" });
  };

  // The network is back: no reason to wait, unless a try already got through.
  const onNetworkBack = () => {
    if (released) return;
    if (reconnect && !socket?.isOpen()) {
      reconnect.failures = 0;
      resume();
    }
  };

  const onText = (raw: string) => {
    let frame: CallServerFrame;
    try {
      frame = JSON.parse(raw) as CallServerFrame;
    } catch {
      return;
    }
    if (typeof frame?.type !== "string") return;
    if (frame.type === "started")
      ticket = { callId: frame.callId, token: frame.resumeToken };
    if (frame.type === "resumed") {
      stopReconnecting();
      if (frame.muted !== muted) send({ type: "mute", muted });
    }
    if (frame.type === "interrupted") driver.flushPlayback();
    if (frame.type === "ended") {
      ended = true;
      stopReconnecting();
      driver.stopMicrophone();
    }
    sync();
    handlers.onFrame(frame);
    if (ended) {
      drainTimer ??= setTimeout(finish, DRAIN_LIMIT_MS);
      driver.whenPlaybackIdle(finish);
    }
  };

  /** Let go of the socket: whatever it still says is about the past. */
  const dropSocket = () => {
    const last = socket;
    socket = null;
    last?.close();
  };

  /** The call's socket: a new call's, or the next try to take it back. */
  const openSocket = () => {
    dropSocket();
    let opened = false;
    let mine: CallSocket | null = null;
    const current = () => !released && mine !== null && socket === mine;
    mine = driver.openSocket({
      onOpen: () => {
        if (!current()) return;
        opened = true;
        send(
          ticket
            ? { type: "resume", ...ticket }
            : { type: "start", mode: modeId },
        );
      },
      onText: (raw) => {
        if (current()) onText(raw);
      },
      onClose: () => {
        // After `ended` the drain above finishes the call.
        if (ended || !current()) return;
        if (reconnect) onResumeFailed();
        else if (ticket && !hungUp) onDropped();
        else if (opened) finish();
        else fail("The call could not reach the server.");
      },
    });
    socket = mine;
  };

  return {
    connect: async () => {
      sync();
      const problem = await Effect.runPromise(
        driver.startMicrophone.pipe(
          Effect.as(null),
          Effect.catchCause((cause) =>
            Effect.succeed(
              Cause.findErrorOption(cause).pipe(
                Option.map((e) => e.reason),
                Option.getOrElse(() => "The microphone could not be used."),
              ),
            ),
          ),
        ),
      );
      if (problem !== null) {
        fail(problem);
        return;
      }
      // Hung up while the permission prompt was open.
      if (released) {
        driver.stopMicrophone();
        return;
      }
      openSocket();
    },
    mute: (next) => {
      muted = next;
      sync();
      send({ type: "mute", muted: next });
    },
    extend: () => send({ type: "extend" }),
    end: () => {
      if (hungUp || released) return;
      send({ type: "end" });
      hungUp = true;
      // The socket is gone and nobody will answer: that is the end of it.
      if (reconnect) return finish();
      sync();
      driver.stopMicrophone();
      driver.flushPlayback();
    },
    release,
    levels: () => (released ? SILENT : (driver.levels?.() ?? SILENT)),
  };
};

/**
 * The shared `CallAudio` over a platform's driver: one call at a time.
 * `driver` is called once per call, inside the tap that starts it.
 */
export const callAudioOver = (platform: {
  readonly available: boolean;
  readonly unlock: () => void;
  readonly driver: (
    baseUrl: string,
    signals: CallDriverSignals,
  ) => CallDriver;
}): CallAudio["Service"] => {
  let session: CallSession | null = null;
  return {
    available: platform.available,
    unlock: platform.unlock,
    start: (baseUrl, modeId) =>
      Stream.callback<CallSessionFrame, CallAudioError>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            platform.unlock();
            const opened = openCallSession(
              (signals) => platform.driver(baseUrl, signals),
              modeId,
              {
                onFrame: (frame) => Queue.offerUnsafe(queue, frame),
                onDone: () => Queue.endUnsafe(queue),
                onFail: (reason) =>
                  Queue.failCauseUnsafe(
                    queue,
                    Cause.fail(new CallAudioError({ reason })),
                  ),
              },
            );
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
    levels: () => session?.levels() ?? SILENT,
  };
};
