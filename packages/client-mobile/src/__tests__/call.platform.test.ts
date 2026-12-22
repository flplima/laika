// The native apps' call audio: the shared call session over a fake
// `NativeModules.Call` (what `CallModule.swift` installs). What goes to the
// native module and on the wire, the drop → reconnecting → resumed dance, the
// grace limit, and every way out releasing the module. Where the module is
// missing, calls stay unavailable.
import { Effect, Fiber, Stream } from 'effect';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { CallServerFrame } from '@laika/shared/call';
import { CallAudio } from '@laika/client/client-core/services/call-audio.service';
import {
  REVIEW_MODE,
  startedFrame,
} from '@laika/client/client-core/call/call-audio.fake';
import { InMemoryKv } from '../platform/ios.kv.js';
import {
  makeNativeCallAudio,
  nativeCallSocketUrl,
  type NativeCallListener,
  type NativeCallModule,
} from '../platform/ios.call-audio.js';
import { createMobileCallLayer, initPlatform } from '../state/mobile-chat.platform.js';

interface FakeNative {
  readonly module: NativeCallModule;
  /** Everything asked of it, in order: `open call-1 wss://…`, `send call-1 {…}`, … */
  readonly log: string[];
  /** The sockets opened, newest last. */
  readonly sockets: string[];
  readonly emit: (socketId: string, kind: Parameters<NativeCallListener>[1], payload?: string) => void;
  readonly grantMicrophone: (problem?: string | null) => void;
  readonly frame: (socketId: string, frame: CallServerFrame) => void;
  readonly listeners: Set<NativeCallListener>;
  /** Playback runs out: the `whenIdle` callbacks fire. */
  readonly drain: () => void;
}

const fakeNative = (): FakeNative => {
  const log: string[] = [];
  const sockets: string[] = [];
  const listeners = new Set<NativeCallListener>();
  let grant: ((problem: string | null) => void) | null = null;
  let idle: Array<() => void> = [];
  const emit: FakeNative['emit'] = (socketId, kind, payload = '') => {
    for (const fn of [...listeners]) fn(socketId, kind, payload);
  };
  return {
    log,
    sockets,
    listeners,
    emit,
    frame: (socketId, frame) => emit(socketId, 'text', JSON.stringify(frame)),
    grantMicrophone: (problem = null) => grant?.(problem),
    drain: () => {
      const waiting = idle;
      idle = [];
      for (const fn of waiting) fn();
    },
    module: {
      open: (socketId, url) => {
        sockets.push(socketId);
        log.push(`open ${socketId} ${url}`);
      },
      send: (socketId, text) => void log.push(`send ${socketId} ${text}`),
      close: (socketId) => void log.push(`close ${socketId}`),
      startAudio: (done) => {
        log.push('startAudio');
        grant = done;
      },
      stopAudio: () => void log.push('stopAudio'),
      setSending: (on) => void log.push(`sending ${on}`),
      setPlaying: (on) => void log.push(`playing ${on}`),
      flush: () => void log.push('flush'),
      whenIdle: (then) => {
        log.push('whenIdle');
        idle.push(then);
      },
      release: () => void log.push('release'),
      addListener: (fn) => void listeners.add(fn),
      removeListener: (fn) => void listeners.delete(fn),
    },
  };
};

let native: FakeNative;
beforeEach(() => {
  native = fakeNative();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Start a call; `result` settles once its stream ends or fails. */
const run = (audio: CallAudio['Service']) => {
  const frames: string[] = [];
  const fiber = Effect.runFork(
    audio.start('https://laika.test/api', REVIEW_MODE.id).pipe(
      Stream.runForEach((f) => Effect.sync(() => void frames.push(f.type))),
      Effect.match({
        onFailure: (e) => `failed: ${e.reason}`,
        onSuccess: () => 'closed',
      }),
    ),
  );
  const result = Effect.runPromise(Fiber.join(fiber)).catch(() => 'interrupted');
  return { frames, result, interrupt: () => Effect.runPromise(Fiber.interrupt(fiber)) };
};

/** Lets the microphone grant settle under fake timers. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(0);
};

/** The call is on: microphone granted, first socket open, `started` in. */
const goLive = async (audio: CallAudio['Service']) => {
  const call = run(audio);
  await settle();
  native.grantMicrophone();
  await settle();
  const socket = native.sockets.at(-1)!;
  native.emit(socket, 'open');
  native.frame(socket, startedFrame(REVIEW_MODE));
  await settle();
  return { ...call, socket };
};

const sent = (socketId: string) =>
  native.log
    .filter((l) => l.startsWith(`send ${socketId} `))
    .map((l) => JSON.parse(l.slice(`send ${socketId} `.length)) as { type: string });

test('without the native module calls are unavailable and start fails', async () => {
  const platform = await initPlatform({ kv: new InMemoryKv() });
  const [available, error] = await Effect.runPromise(
    CallAudio.use((audio) =>
      Stream.runDrain(audio.start('https://a.test/api', 'demo__review')).pipe(
        Effect.flip,
        Effect.map((e) => [audio.available, e.reason] as const),
      ),
    ).pipe(Effect.provide(createMobileCallLayer(platform))),
  );
  expect(available).toBe(false);
  expect(error).toBe("Calls aren't available on this device yet.");
});

test("the socket's URL follows the API base", () => {
  expect(nativeCallSocketUrl('https://laika.test/api/')).toBe('wss://laika.test/api/call');
  expect(nativeCallSocketUrl('http://localhost:5795/api')).toBe('ws://localhost:5795/api/call');
});

test('start: the microphone first, then the socket; `start` goes up, audio flows once started', async () => {
  vi.useFakeTimers();
  const audio = makeNativeCallAudio(native.module);
  expect(audio.available).toBe(true);
  const call = run(audio);
  await settle();
  expect(native.log).toEqual(['sending false', 'playing true', 'startAudio']);
  native.grantMicrophone();
  await settle();
  const socket = native.sockets[0]!;
  expect(native.log.at(-1)).toBe(`open ${socket} wss://laika.test/api/call`);
  native.emit(socket, 'open');
  expect(sent(socket)).toEqual([{ type: 'start', mode: REVIEW_MODE.id }]);
  // Not sending until the server says the call started.
  expect(native.log).not.toContain('sending true');
  native.frame(socket, startedFrame(REVIEW_MODE));
  native.frame(socket, {
    type: 'timer',
    elapsedSec: 1,
    remainingSec: 599,
    limitSec: 600,
    phase: 'opening',
  });
  native.frame(socket, { type: 'transcript', speaker: 'assistant', text: 'Hi', final: true, atSec: 1 });
  await settle();
  expect(native.log).toContain('sending true');
  expect(call.frames).toEqual(['started', 'timer', 'transcript']);
  // The resume token never leaves the layer as a frame of its own.
  expect(JSON.stringify(call.frames)).not.toContain('resume-token');
  await call.interrupt();
  expect(sent(socket).at(-1)).toEqual({ type: 'end' });
  expect(native.log.slice(-5)).toEqual([
    `close ${socket}`,
    'sending false',
    'stopAudio',
    'flush',
    'release',
  ]);
  expect(native.listeners.size).toBe(0);
});

test('an interruption flushes playback', async () => {
  vi.useFakeTimers();
  const call = await goLive(makeNativeCallAudio(native.module));
  native.frame(call.socket, { type: 'interrupted' });
  expect(native.log.at(-1)).toBe('flush');
  await call.interrupt();
});

test('a drop: reconnecting, quiet and silent; a new socket resumes with the token, then audio flows again', async () => {
  vi.useFakeTimers();
  const call = await goLive(makeNativeCallAudio(native.module));
  native.log.length = 0;
  native.emit(call.socket, 'close');
  await settle();
  expect(call.frames.at(-1)).toBe('reconnecting');
  expect(native.log).toEqual([`close ${call.socket}`, 'flush', 'sending false', 'playing false']);
  // The microphone stays on.
  expect(native.log).not.toContain('stopAudio');

  await vi.advanceTimersByTimeAsync(500);
  const next = native.sockets.at(-1)!;
  expect(next).not.toBe(call.socket);
  native.emit(next, 'open');
  expect(sent(next)).toEqual([{ type: 'resume', callId: 'call-1', token: 'resume-token' }]);
  native.frame(next, {
    type: 'resumed',
    callId: 'call-1',
    elapsedSec: 40,
    remainingSec: 560,
    limitSec: 600,
    phase: 'wins',
    muted: false,
  });
  await settle();
  expect(call.frames.at(-1)).toBe('resumed');
  expect(native.log.slice(-2)).toEqual(['sending true', 'playing true']);
  // Late words from the old socket are about the past.
  native.frame(call.socket, { type: 'interrupted' });
  native.emit(call.socket, 'close');
  await settle();
  expect(call.frames.at(-1)).toBe('resumed');
  // No more tries once resumed.
  const count = native.sockets.length;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(native.sockets.length).toBe(count);
  await call.interrupt();
});

test('a resume that disagrees on mute sends mute again; network back tries at once', async () => {
  vi.useFakeTimers();
  const audio = makeNativeCallAudio(native.module);
  const call = await goLive(audio);
  await Effect.runPromise(audio.mute(true));
  expect(sent(call.socket).at(-1)).toEqual({ type: 'mute', muted: true });
  native.emit(call.socket, 'close');
  await settle();
  const tries = native.sockets.length;
  native.emit('', 'network-back');
  expect(native.sockets.length).toBe(tries + 1);
  const next = native.sockets.at(-1)!;
  native.emit(next, 'open');
  native.frame(next, {
    type: 'resumed',
    callId: 'call-1',
    elapsedSec: 40,
    remainingSec: 560,
    limitSec: 600,
    phase: null,
    muted: false,
  });
  expect(sent(next).at(-1)).toEqual({ type: 'mute', muted: true });
  // Still muted: nothing goes up.
  expect(native.log.filter((l) => l.startsWith('sending')).at(-1)).toBe('sending false');
  await call.interrupt();
});

test('tries after 0.5 s, 1 s, 2 s and every 2 s; after 30 s the call fails and everything is released', async () => {
  vi.useFakeTimers();
  const call = await goLive(makeNativeCallAudio(native.module));
  native.emit(call.socket, 'close');
  const opensAt: number[] = [];
  let t = 0;
  while (t < 31_000) {
    const before = native.sockets.length;
    await vi.advanceTimersByTimeAsync(100);
    t += 100;
    if (native.sockets.length > before) {
      opensAt.push(t);
      native.emit(native.sockets.at(-1)!, 'close');
    }
  }
  expect(opensAt.slice(0, 4)).toEqual([500, 1500, 3500, 5500]);
  expect(opensAt.at(-1)!).toBeLessThan(30_000);
  await expect(call.result).resolves.toBe('failed: The connection dropped.');
  expect(native.log.at(-1)).toBe('release');
});

test('mute, More time and End: on the wire and in the module; `ended` drains, then the call closes', async () => {
  vi.useFakeTimers();
  const audio = makeNativeCallAudio(native.module);
  const call = await goLive(audio);
  await Effect.runPromise(audio.mute(true));
  expect(native.log.at(-1)).toBe(`send ${call.socket} {"type":"mute","muted":true}`);
  expect(native.log).toContain('sending false');
  await Effect.runPromise(audio.mute(false));
  await Effect.runPromise(audio.extend);
  expect(sent(call.socket).slice(-2)).toEqual([
    { type: 'mute', muted: false },
    { type: 'extend' },
  ]);
  native.log.length = 0;
  await Effect.runPromise(audio.end);
  expect(native.log).toEqual([
    `send ${call.socket} {"type":"end"}`,
    'sending false',
    'playing false',
    'stopAudio',
    'flush',
  ]);
  // A second End asks nothing more.
  await Effect.runPromise(audio.end);
  expect(sent(call.socket).filter((f) => f.type === 'end')).toHaveLength(1);
  native.frame(call.socket, { type: 'ended', reason: 'user', durationSec: 42 });
  await settle();
  expect(native.log.at(-1)).toBe('whenIdle');
  native.drain();
  await expect(call.result).resolves.toBe('closed');
  expect(call.frames.at(-1)).toBe('ended');
  expect(native.log.at(-1)).toBe('release');
});

test('the server ends it: the drain is capped at 10 s', async () => {
  vi.useFakeTimers();
  const call = await goLive(makeNativeCallAudio(native.module));
  native.frame(call.socket, { type: 'ended', reason: 'timer', durationSec: 600 });
  expect(native.log).toContain('stopAudio');
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(call.result).resolves.toBe('closed');
});

test('microphone refused: the call fails with the sentence, and the socket never opens', async () => {
  vi.useFakeTimers();
  const call = run(makeNativeCallAudio(native.module));
  await settle();
  native.grantMicrophone('Microphone access is off for Laika.');
  await expect(call.result).resolves.toBe('failed: Microphone access is off for Laika.');
  expect(native.sockets).toEqual([]);
  expect(native.log.at(-1)).toBe('release');
});

test('no server, or the audio breaks mid-call: the call fails with the reason', async () => {
  vi.useFakeTimers();
  const first = run(makeNativeCallAudio(native.module));
  await settle();
  native.grantMicrophone();
  await settle();
  native.emit(native.sockets.at(-1)!, 'close');
  await expect(first.result).resolves.toBe('failed: The call could not reach the server.');

  const second = await goLive(makeNativeCallAudio(native.module));
  native.emit('', 'audio-failed', 'The call lost its audio.');
  await expect(second.result).resolves.toBe('failed: The call lost its audio.');
  expect(native.log.at(-1)).toBe('release');
});

test('hanging up while the permission prompt is open turns the microphone off again', async () => {
  vi.useFakeTimers();
  const call = run(makeNativeCallAudio(native.module));
  await settle();
  await call.interrupt();
  expect(native.log.at(-1)).toBe('release');
  native.grantMicrophone();
  await settle();
  expect(native.log.at(-1)).toBe('stopAudio');
  expect(native.sockets).toEqual([]);
});
