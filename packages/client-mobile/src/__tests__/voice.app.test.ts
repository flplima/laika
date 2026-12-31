// Voice messages through the iOS runtime (iPhone and macOS): the
// microphone's taps as Swift sends them (press, release, slide away), the
// recording composer and the pending bubble in the node tree, over the
// native recorder driver (`ios.voice-recorder.ts`) on a fake `Recorder`.
import { afterEach, expect, test, vi } from 'vitest';

import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import type { IosNativeNode } from '@laika/client/view/chat.ios-binding';
import { SCENARIOS_BY_ID } from '@laika/client/client-core/scenarios';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';
import {
  makeNativeVoiceRecorder,
  type NativeRecorderModule,
} from '../platform/ios.voice-recorder.js';

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
});

/** A `NativeModules.Recorder` that records `durationMs` and answers uploads. */
const fakeModule = () => {
  const calls: string[] = [];
  const uploads: Array<{ status: number; body: string }> = [];
  let refuse: string | null = null;
  const module: NativeRecorderModule & {
    durationMs: number;
    refuse(reason: string | null): void;
  } = {
    durationMs: 4200,
    refuse: (reason) => {
      refuse = reason;
    },
    start: (id, done) => {
      calls.push(`start:${id}`);
      setTimeout(() => done(refuse), 0);
    },
    stop: (id, done) => {
      calls.push(`stop:${id}`);
      setTimeout(
        () =>
          done(
            JSON.stringify({ durationMs: module.durationMs, mimeType: 'audio/mp4' }),
          ),
        0,
      );
    },
    cancel: (id) => calls.push(`cancel:${id}`),
    discard: (id) => calls.push(`discard:${id}`),
    upload: (id, url, done) => {
      calls.push(`upload:${id} ${url}`);
      const next = uploads.shift() ?? {
        status: 201,
        body: JSON.stringify({
          transcript: 'call mom at six',
          attachment: {
            kind: 'audio',
            url: `/api/assets/${id}.m4a`,
            filename: 'voice-message.m4a',
            mimeType: 'audio/mp4',
            durationMs: module.durationMs,
          },
        }),
      };
      setTimeout(() => done(next.status, next.body), 0);
    },
  };
  return { module, calls, uploads };
};

const boot = async () => {
  const native = fakeModule();
  handle = await mountScenario(SCENARIOS_BY_ID['empty']!, {
    voiceRecorder: makeNativeVoiceRecorder(native.module),
  });
  runtime = await mountIosApp();
  await vi.waitFor(() => expect(runtime!.isConnected()).toBe(true));
  const app = runtime;
  const screen = () => {
    const root: IosNativeNode = app.getRoot();
    if (root._tag !== 'Screen') throw new Error('not a screen');
    return root;
  };
  const composer = () => {
    const footer = screen().footer;
    if (footer._tag !== 'AttributedComposer') throw new Error('no composer');
    return footer;
  };
  return { app, native, screen, composer };
};

test('press, release: the field records, then the message goes with its m4a', async () => {
  const { app, native, screen, composer } = await boot();
  await vi.waitFor(() => expect(composer().voice).not.toBeNull());
  const voice = composer().voice!;
  expect(voice.label).toBe('Record a voice message');
  expect(voice.cancelSlide).toBe(80);
  expect(voice.recording).toBeNull();

  expect(app.dispatchTap(voice.onPressHandlerId)).toBe(true);
  await vi.waitFor(() =>
    expect(composer().voice?.recording).toEqual({
      elapsed: '0:00',
      starting: false,
      cancelHint: '‹ cancel',
    }),
  );
  expect(composer().addButton).toBeNull();
  expect(screen().menuButton?._tag).toBe('MenuButton');

  expect(app.dispatchTap(composer().voice!.onReleaseHandlerId)).toBe(true);
  expect(composer().voice?.recording).toBeNull();
  await vi.waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.posted[0]!.data).toMatchObject({
    content: 'call mom at six',
    attachments: [{ kind: 'audio', mimeType: 'audio/mp4', durationMs: 4200 }],
  });
  const id = native.calls[0]!.slice('start:'.length);
  expect(native.calls).toEqual([
    `start:${id}`,
    `stop:${id}`,
    expect.stringMatching(
      new RegExp(`^upload:${id} .*/api/transcribe\\?name=voice-message\\.m4a&durationMs=4200$`),
    ),
    `discard:${id}`,
  ]);
});

test('a failed upload shows on the bubble with Retry', async () => {
  const { app, native, composer } = await boot();
  native.uploads.push({ status: 502, body: '{"message":"Whisper is down."}' });
  await vi.waitFor(() => expect(composer().voice).not.toBeNull());
  app.dispatchTap(composer().voice!.onPressHandlerId);
  await vi.waitFor(() =>
    expect(composer().voice?.recording?.starting).toBe(false),
  );
  app.dispatchTap(composer().voice!.onReleaseHandlerId);
  await vi.waitFor(() =>
    expect(app.getScreenText()).toContain('🎙 0:04 · failed to send'),
  );
  expect(handle!.posted).toHaveLength(0);
  expect(app.tapByLabel('Retry')).toBe(true);
  await vi.waitFor(() => expect(handle!.posted).toHaveLength(1));
});

test('sliding away drops it; a refused microphone leaves a note', async () => {
  const { app, native, composer } = await boot();
  await vi.waitFor(() => expect(composer().voice).not.toBeNull());
  app.dispatchTap(composer().voice!.onPressHandlerId);
  await vi.waitFor(() =>
    expect(composer().voice?.recording?.starting).toBe(false),
  );
  app.dispatchTap(composer().voice!.onCancelHandlerId);
  expect(composer().voice?.recording).toBeNull();
  await vi.waitFor(() => expect(native.calls.at(-1)).toMatch(/^cancel:/));

  native.module.refuse(
    'Microphone access is off for Laika. Turn it on in Settings › Privacy & Security › Microphone, then hold the microphone again.',
  );
  app.dispatchTap(composer().voice!.onPressHandlerId);
  await vi.waitFor(() =>
    expect(app.getScreenText()).toContain('Microphone access is off for Laika.'),
  );
  expect(handle!.posted).toHaveLength(0);
});
