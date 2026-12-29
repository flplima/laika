// A voice call in the native app: the real iOS runtime (app actor, call
// actor, `IosNativeNode` tree) over a scripted `CallAudio` and
// `GET /api/call/modes`. What `bin/macos-ctl` and the tests see and tap is
// what Swift draws: the Call button and the call bar on the `Screen` node.
import { afterEach, expect, test, vi } from 'vitest';

import {
  makeFakeCallAudio,
  QUICK_MODE,
  REVIEW_MODE,
  startedFrame,
  type FakeCallAudio,
} from '@laika/client/client-core/call/call-audio.fake';
import { SCENARIOS_BY_ID, wireThread } from '@laika/client/client-core/scenarios';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import type { CallModeView } from '@laika/shared/call';
import { mountIosApp } from '../mobile.app.js';
import { mountScenario, type ScenarioHandle } from '../testing/mount-scenario.js';

let handle: ScenarioHandle | null = null;
let app: IosNativeRuntimeHandle | null = null;
afterEach(() => {
  app?.dispose();
  app = null;
  handle?.restore();
  handle = null;
});

const mount = async (
  scenario: string,
  modes: ReadonlyArray<CallModeView>,
): Promise<{ app: IosNativeRuntimeHandle; audio: FakeCallAudio }> => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(SCENARIOS_BY_ID[scenario]!, {
    call: { modes, audio: audio.service },
  });
  app = await mountIosApp();
  await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  API = handle!.openedUrls[0]!.replace(/\/events.*$/, '');
  return { app, audio };
};

/** The API base the app runs on in these tests (the scenario's). */
let API = '';

const screenOf = (runtime: IosNativeRuntimeHandle) => {
  const root = runtime.getRoot();
  if (root._tag !== 'Screen') throw new Error('no screen');
  return root;
};

test('the Call button, the call screen with its timer, Mute, minimize and End, then back to idle', async () => {
  const { app, audio } = await mount('empty', [REVIEW_MODE]);
  await vi.waitFor(() => expect(app.getScreenText()).toMatch(/^Call$/m));
  expect(screenOf(app).callButton?._tag).toBe('Fab');
  expect(screenOf(app).callBar).toEqual([]);

  expect(app.tapByLabel('Call')).toBe(true);
  await vi.waitFor(() => expect(app.getScreenText()).toContain('Weekly review · connecting…'));
  expect(audio.log).toEqual(['unlock', `start ${API} demo__review`]);
  expect(screenOf(app).callButton).toBeNull();

  audio.push(startedFrame(REVIEW_MODE));
  audio.push({ type: 'timer', elapsedSec: 1, remainingSec: 599, limitSec: 600, phase: 'opening' });
  audio.push({ type: 'transcript', speaker: 'assistant', text: 'How was your week?', final: false, atSec: 1 });
  await vi.waitFor(() => {
    const text = app.getScreenText();
    expect(text).toContain('Weekly review · 9:59 · Warm-up');
    expect(text).toContain('How was your week?');
    expect(text).toContain('More time');
  });
  audio.push({ type: 'timer', elapsedSec: 2, remainingSec: 598, limitSec: 600, phase: 'opening' });
  await vi.waitFor(() => expect(app.getScreenText()).toContain('9:58'));
  // The composer stays under the screen: a call does not take the chat away.
  expect(app.isComposerVisible()).toBe(true);
  const callScreen = () => screenOf(app).callBar.find((n) => n._tag === 'CallScreen');
  expect(callScreen()).toMatchObject({ figure: 'listen', time: '9:58' });

  // Minimized: a pill instead of the screen; the pill opens it again.
  expect(app.tapByLabel('Minimize')).toBe(true);
  await vi.waitFor(() => expect(callScreen()).toBeUndefined());
  const pill = screenOf(app).callBar.find((n) => n._tag === 'CallPill');
  expect(pill).toMatchObject({ text: '📞 Weekly review · 9:58' });
  expect(app.tapByLabel('📞 Weekly review · 9:58')).toBe(true);
  await vi.waitFor(() => expect(callScreen()).toBeDefined());

  expect(app.tapByLabel('Mute')).toBe(true);
  await vi.waitFor(() => expect(audio.log).toContain('mute true'));
  await vi.waitFor(() => expect(app.getScreenText()).toContain('Unmute'));
  expect(app.tapByLabel('More time')).toBe(true);
  await vi.waitFor(() => expect(audio.log).toContain('extend'));

  audio.push({ type: 'reconnecting' });
  await vi.waitFor(() => expect(app.getScreenText()).toContain('Reconnecting…'));
  expect(callScreen()).toMatchObject({ detailsWarning: true, figure: 'cloud' });
  audio.push({
    type: 'resumed',
    callId: 'call-1',
    elapsedSec: 5,
    remainingSec: 595,
    limitSec: 600,
    phase: 'opening',
    muted: true,
  });
  await vi.waitFor(() => expect(app.getScreenText()).not.toContain('Reconnecting…'));

  expect(app.tapByLabel('End')).toBe(true);
  await vi.waitFor(() => expect(audio.log).toContain('end'));
  await vi.waitFor(() => expect(app.getScreenText()).toContain('ending…'));
  audio.push({ type: 'ended', reason: 'user', durationSec: 5 });
  audio.close();
  await vi.waitFor(() => expect(screenOf(app).callBar).toEqual([]));
  expect(app.getScreenText()).toMatch(/^Call$/m);
  expect(app.getCallModel()?.status).toBe('idle');
});

test('two modes: the picker, Cancel, and a choice', async () => {
  const { app, audio } = await mount('empty', [REVIEW_MODE, QUICK_MODE]);
  await vi.waitFor(() => expect(app.tapByLabel('Call')).toBe(true));
  await vi.waitFor(() => expect(app.getScreenText()).toContain('Which call?'));
  const options = screenOf(app).callBar.find((n) => n._tag === 'QuestionOptionsBar');
  expect(options).toMatchObject({ dismissText: 'Cancel' });
  expect(app.tapByLabel('Cancel')).toBe(true);
  await vi.waitFor(() => expect(app.getScreenText()).not.toContain('Which call?'));
  expect(app.tapByLabel('Call')).toBe(true);
  await vi.waitFor(() => expect(app.tapByLabel(QUICK_MODE.title)).toBe(true));
  await vi.waitFor(() => expect(audio.log.at(-1)).toBe(`start ${API} ${QUICK_MODE.id}`));
});

test('a call that fails says why, and Dismiss clears it', async () => {
  const { app, audio } = await mount('empty', [REVIEW_MODE]);
  await vi.waitFor(() => expect(app.tapByLabel('Call')).toBe(true));
  await vi.waitFor(() => expect(audio.log.at(-1)).toMatch(/^start /));
  audio.fail('Microphone access is off for Laika.');
  await vi.waitFor(() =>
    expect(app.getScreenText()).toContain('Microphone access is off for Laika.'),
  );
  expect(app.tapByLabel('Dismiss')).toBe(true);
  await vi.waitFor(() => expect(screenOf(app).callBar).toEqual([]));
});

test('no modes, no Call button', async () => {
  const { app } = await mount('empty', []);
  await new Promise((r) => setTimeout(r, 50));
  expect(screenOf(app).callButton).toBeNull();
  expect(app.tapByLabel('Call')).toBe(false);
});

test("Answer on an invitation sends the reply and starts the call in the invitation's mode", async () => {
  const { app, audio } = await mount('call-invite', [QUICK_MODE]);
  await vi.waitFor(() => expect(app.tapByLabel('Answer')).toBe(true));
  await vi.waitFor(() => expect(audio.log).toEqual(['unlock', `start ${API} demo__review`]));
  await vi.waitFor(() =>
    expect(
      handle!.posted.some(
        (e) =>
          e.type === 'MessageActionSelectedEvent' &&
          (e.data as { buttonId?: string }).buttonId === 'answer',
      ),
    ).toBe(true),
  );
  await vi.waitFor(() => {
    const text = app.getScreenText();
    expect(text).toContain('📞 Answer');
    expect(text).toContain('Weekly review · connecting…');
    expect(text).not.toContain("Calls aren't available");
  });
  audio.push(startedFrame(REVIEW_MODE));
  await vi.waitFor(() => expect(app.getScreenText()).toContain('Mute'));
});

test('disposing the app ends the call', async () => {
  const { app: runtime, audio } = await mount('empty', [REVIEW_MODE]);
  await vi.waitFor(() => expect(runtime.tapByLabel('Call')).toBe(true));
  await vi.waitFor(() => expect(audio.log.at(-1)).toMatch(/^start /));
  audio.push(startedFrame(REVIEW_MODE));
  runtime.dispose();
  app = null;
  await vi.waitFor(() => expect(audio.log.at(-1)).toBe('released'));
});

test("the drawer's live call row opens the minimized call's screen in one tap", async () => {
  const { app, audio } = await mount('empty', [REVIEW_MODE]);
  await vi.waitFor(() => expect(app.tapByLabel('Call')).toBe(true));
  await vi.waitFor(() => expect(audio.log).toHaveLength(2));
  audio.push(startedFrame(REVIEW_MODE));
  handle!.push(
    wireThread(40, 'ThreadStartedEvent', {
      parentId: 'main',
      name: 'weekly-review',
      title: 'Weekly review',
      kind: 'call',
      callId: 'call-1',
    }),
  );
  const callScreen = () => screenOf(app).callBar.find((n) => n._tag === 'CallScreen');
  await vi.waitFor(() => expect(callScreen()).toBeDefined());
  expect(app.tapByLabel('Minimize')).toBe(true);
  await vi.waitFor(() => expect(callScreen()).toBeUndefined());

  expect(app.tapByLabel('Threads')).toBe(true);
  await vi.waitFor(() => expect(app.getScreenText()).toContain('call · live'));
  expect(app.tapByLabel('#weekly-review')).toBe(true);
  await vi.waitFor(() => expect(callScreen()).toBeDefined());
  expect(screenOf(app).sidebar).toBeNull();
  expect(screenOf(app).threadSheet).toBeNull();
});
