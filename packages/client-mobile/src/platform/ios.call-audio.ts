/**
 * A voice call in the native apps: the driver of the shared call session
 * (`@laika/client/client-core/services/call-session.ts`) over the native
 * `CallModule` (`ios/LaikaIOS/CallModule.swift`, compiled into the iOS and
 * the macOS app), which the JS runtime sees as `NativeModules.Call`.
 *
 * Swift owns the WebSocket, the microphone and the speaker. Audio never
 * crosses into JavaScript: microphone audio goes straight up the newest
 * socket while sending is on, and the binary frames that come down play
 * there. JS sees only the text frames, and tells Swift what to do.
 *
 * Swift also says when Laika's audio starts and stops playing (`playback`).
 * The levels of both sides stay in Swift: the call screen's figure is drawn
 * there and reads them itself, so this driver has no `levels`.
 */

import { Effect } from 'effect';
import {
  CallAudioError,
  unavailableCallAudio,
  type CallAudio,
} from '@laika/client/client-core/services/call-audio.service';
import {
  callAudioOver,
  type CallDriver,
  type CallDriverSignals,
} from '@laika/client/client-core/services/call-session';

/** What the native module says. `socketId` is empty for the call-wide kinds. */
export type NativeCallEventKind =
  /** The socket is open. */
  | 'open'
  /** A text frame, as received. */
  | 'text'
  /** The socket closed or never opened. Once per socket. */
  | 'close'
  /** The audio broke and cannot go on; the payload says why. */
  | 'audio-failed'
  /** The network is back after being gone. */
  | 'network-back'
  /** Laika's audio started (`on`) or nothing is left to play (`off`). */
  | 'playback';

export type NativeCallListener = (
  socketId: string,
  kind: NativeCallEventKind,
  payload: string,
) => void;

/** `NativeModules.Call`, as `NativeViewBridge.swift` installs it. */
export interface NativeCallModule {
  /**
   * Open a socket to `url` (ws/wss), signed as native `fetch` is. It becomes
   * the newest socket: microphone audio goes up it, and only its audio plays.
   */
  open(socketId: string, url: string): void;
  send(socketId: string, text: string): void;
  close(socketId: string): void;
  /**
   * Ask for the microphone, set the audio session up and start the engine.
   * `done(null)` once it runs, or `done(reason)`: a sentence the user can act
   * on (permission denied, no microphone).
   */
  startAudio(done: (problem: string | null) => void): void;
  /** Microphone off; playback goes on (the last words drain). */
  stopAudio(): void;
  setSending(on: boolean): void;
  setPlaying(on: boolean): void;
  /** Drop every sound not played yet. */
  flush(): void;
  /** `then()` once nothing is left to play. */
  whenIdle(then: () => void): void;
  /** Close every socket, stop the engine, give the audio session back. */
  release(): void;
  addListener(fn: NativeCallListener): void;
  removeListener(fn: NativeCallListener): void;
}

declare const NativeModules: { Call?: NativeCallModule } | undefined;

/** The native module, where this runtime has one (not in tests or the web). */
export const nativeCallModule = (): NativeCallModule | null =>
  typeof NativeModules !== 'undefined' && NativeModules?.Call
    ? NativeModules.Call
    : null;

/** `https://host/api` → `wss://host/api/call`. */
export const nativeCallSocketUrl = (baseUrl: string): string =>
  `${baseUrl.replace(/\/+$/, '')}/call`.replace(/^http(s?):/i, 'ws$1:');

let socketSeq = 0;

const nativeDriver = (
  native: NativeCallModule,
  baseUrl: string,
  signals: CallDriverSignals,
): CallDriver => {
  const sockets = new Map<
    string,
    {
      readonly open: () => void;
      readonly text: (raw: string) => void;
      readonly close: () => void;
    }
  >();
  let released = false;

  const listener: NativeCallListener = (socketId, kind, payload) => {
    if (released) return;
    if (kind === 'audio-failed') return signals.fail(payload);
    if (kind === 'network-back') return signals.networkBack();
    if (kind === 'playback') return signals.playback(payload === 'on');
    const socket = sockets.get(socketId);
    if (!socket) return;
    if (kind === 'open') socket.open();
    else if (kind === 'text') socket.text(payload);
    else if (kind === 'close') socket.close();
  };
  native.addListener(listener);

  return {
    startMicrophone: Effect.callback<void, CallAudioError>((resume) => {
      native.startAudio((problem) => {
        resume(
          problem === null || problem === undefined
            ? Effect.void
            : Effect.fail(new CallAudioError({ reason: String(problem) })),
        );
      });
    }),
    stopMicrophone: () => native.stopAudio(),
    openSocket: (handlers) => {
      const socketId = `call-${++socketSeq}`;
      let state: 'connecting' | 'open' | 'closed' = 'connecting';
      sockets.set(socketId, {
        open: () => {
          if (state !== 'connecting') return;
          state = 'open';
          handlers.onOpen();
        },
        text: (raw) => {
          if (state === 'open') handlers.onText(raw);
        },
        close: () => {
          if (state === 'closed') return;
          state = 'closed';
          sockets.delete(socketId);
          handlers.onClose();
        },
      });
      native.open(socketId, nativeCallSocketUrl(baseUrl));
      return {
        isOpen: () => state === 'open',
        send: (text) => {
          if (state === 'open') native.send(socketId, text);
        },
        close: () => {
          // Closed from here: the session has already let go of it.
          state = 'closed';
          sockets.delete(socketId);
          native.close(socketId);
        },
      };
    },
    setSending: (on) => native.setSending(on),
    setPlaying: (on) => native.setPlaying(on),
    flushPlayback: () => native.flush(),
    whenPlaybackIdle: (then) => native.whenIdle(then),
    release: () => {
      if (released) return;
      released = true;
      native.removeListener(listener);
      sockets.clear();
      native.release();
    },
  };
};

/**
 * The native apps' `CallAudio`: calls where the native module exists;
 * elsewhere (tests, a host without it) `available` is false, as before.
 */
export const makeNativeCallAudio = (
  native: NativeCallModule | null = nativeCallModule(),
): CallAudio['Service'] =>
  native
    ? callAudioOver({
        available: true,
        // Native audio needs no user gesture to start.
        unlock: () => {},
        driver: (baseUrl, signals) => nativeDriver(native, baseUrl, signals),
      })
    : unavailableCallAudio;
