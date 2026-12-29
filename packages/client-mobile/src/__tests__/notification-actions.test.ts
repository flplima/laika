// The buttons on an invitation's notification: Answer, Later and Not now,
// with the app running and on a cold start. The pure decisions first, then
// the real iOS runtime over the `call-invite` scenario and a scripted call.
import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  makeFakeCallAudio,
  QUICK_MODE,
} from '@laika/client/client-core/call/call-audio.fake';
import {
  CALL_INVITE,
  SCENARIOS_BY_ID,
  type Scenario,
  type WireEvent,
} from '@laika/client/client-core/scenarios';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { mountIosApp } from '../mobile.app.js';
import {
  NOTIFICATION_ACTIONS,
  answerRequest,
  answerServer,
  inviteActionFrom,
  notificationRequestJson,
  type NotificationActionOutcome,
  type ServerContext,
} from '../platform/ios.notification-actions.js';
import { mountScenario, type ScenarioHandle } from '../testing/mount-scenario.js';

const A = 'https://a.example.test/api';
const B = 'https://b.example.test/api';
const CTX: ServerContext = { current: A, servers: [A, B], nodeBases: { 'node-b': B } };

/** The APNs payload the server sends for an invitation (`pushPayloadFor`). */
const pushFor = (
  messageId: string,
  invite: { answer: string; snooze: string | null; decline: string } = CALL_INVITE,
  node: string | null = 'node-b',
) => ({
  aps: { alert: { title: 'Laika', body: 'Weekly review?' }, category: 'LAIKA_CALL_INVITE' },
  data: {
    messageId,
    ...(node ? { node } : {}),
    callInvite: { answer: invite.answer, snooze: invite.snooze, decline: invite.decline },
  },
});

describe('the decisions', () => {
  test('each button is the label the invitation has for it', () => {
    const info = pushFor('m1');
    expect(inviteActionFrom(info, NOTIFICATION_ACTIONS.answer)).toEqual({
      kind: 'answer',
      messageId: 'm1',
      option: 'Answer',
      node: 'node-b',
    });
    expect(inviteActionFrom(JSON.stringify(info), NOTIFICATION_ACTIONS.snooze)?.option).toBe(
      'In 10 min',
    );
    expect(inviteActionFrom(info, NOTIFICATION_ACTIONS.decline)?.option).toBe('Not now');
  });

  test('the body of the notification, another push, or Later with no snooze left: nothing', () => {
    expect(
      inviteActionFrom(pushFor('m1'), 'com.apple.UNNotificationDefaultActionIdentifier'),
    ).toBeNull();
    expect(
      inviteActionFrom({ aps: {}, data: { messageId: 'm2' } }, NOTIFICATION_ACTIONS.decline),
    ).toBeNull();
    expect(
      inviteActionFrom(
        pushFor('m3', { ...CALL_INVITE, snooze: null }),
        NOTIFICATION_ACTIONS.snooze,
      ),
    ).toBeNull();
    expect(inviteActionFrom('not json', NOTIFICATION_ACTIONS.answer)).toBeNull();
  });

  test('the answer goes to the server the invitation came from, when the app knows it', () => {
    expect(answerServer('node-b', CTX)).toBe(B);
    expect(answerServer('node-z', CTX)).toBe(A);
    expect(answerServer(null, CTX)).toBe(A);
    // A node mapped to a server the app does not know: never somewhere new.
    expect(answerServer('node-b', { ...CTX, servers: [A] })).toBe(A);
  });

  test('Later and Not now post the selection, naming the invitation', () => {
    const action = inviteActionFrom(pushFor('m1'), NOTIFICATION_ACTIONS.snooze)!;
    const req = answerRequest(action, CTX, { id: 'e1', now: 5 });
    expect(req.url).toBe(`${B}/events`);
    expect(JSON.parse(req.body)).toEqual({
      id: 'e1',
      type: 'MessageActionSelectedEvent',
      causationId: 'm1',
      timestamp: 5,
      source: 'client',
      data: { messageId: 'm1', selected: 'In 10 min', buttonId: 'snooze' },
    });
  });

  test('headless (the app not running): a request for Later and Not now, none for Answer', () => {
    const info = JSON.stringify(pushFor('m1', CALL_INVITE, null));
    const later = JSON.parse(notificationRequestJson(info, NOTIFICATION_ACTIONS.snooze, CTX)!);
    expect(later.url).toBe(`${A}/events`);
    expect(JSON.parse(later.body).data).toEqual({
      messageId: 'm1',
      selected: 'In 10 min',
      buttonId: 'snooze',
    });
    const decline = JSON.parse(notificationRequestJson(info, NOTIFICATION_ACTIONS.decline, CTX)!);
    expect(JSON.parse(decline.body).data.selected).toBe('Not now');
    expect(JSON.parse(decline.body).data.buttonId).toBe('decline');
    expect(notificationRequestJson(info, NOTIFICATION_ACTIONS.answer, CTX)).toBeNull();
  });

  test('Swift asks the bundle headless, and the app does not mount', async () => {
    vi.resetModules();
    const g = globalThis as {
      __LAIKA_HEADLESS__?: boolean;
      __laikaNotificationRequest?: (u: string, a: string, s: string) => string | null;
      __laikaDispatchTap?: unknown;
    };
    g.__LAIKA_HEADLESS__ = true;
    try {
      await import('../mobile.main.js');
      const out = g.__laikaNotificationRequest!(
        JSON.stringify(pushFor('m9')),
        NOTIFICATION_ACTIONS.decline,
        JSON.stringify(CTX),
      );
      expect(JSON.parse(JSON.parse(out!).body).data).toEqual({
        messageId: 'm9',
        selected: 'Not now',
        buttonId: 'decline',
      });
      expect(g.__laikaNotificationRequest!('{}', NOTIFICATION_ACTIONS.decline, 'junk')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(g.__laikaDispatchTap).toBeUndefined();
    } finally {
      delete g.__LAIKA_HEADLESS__;
      delete g.__laikaNotificationRequest;
    }
  });
});

// ── The real runtime ─────────────────────────────────────────────────────────

type Globals = {
  __laikaNotificationAction?: (
    userInfo: string,
    actionId: string,
    done?: (outcome: NotificationActionOutcome) => void,
  ) => void;
  __laikaTakeNotificationAction?: () => string | null;
};
const g = globalThis as Globals;

let handle: ScenarioHandle | null = null;
let app: IosNativeRuntimeHandle | null = null;
afterEach(() => {
  app?.dispose();
  app = null;
  handle?.restore();
  handle = null;
  delete g.__laikaNotificationAction;
  delete g.__laikaTakeNotificationAction;
});

/** The `call-invite` scenario with its live invitation fixed, so its id is known. */
const inviteScenario = (): { scenario: Scenario; inviteId: string } => {
  const base = SCENARIOS_BY_ID['call-invite']!;
  const pushes = (typeof base.push === 'function' ? base.push() : base.push) ?? [];
  const invite = pushes.find(
    (e: WireEvent) => (e.data as { callInvite?: unknown } | null)?.callInvite,
  )!;
  return { scenario: { ...base, push: pushes }, inviteId: invite.id };
};

const mount = async (scenario: Scenario) => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(scenario, { call: { modes: [QUICK_MODE], audio: audio.service } });
  app = await mountIosApp();
  await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  const api = handle.openedUrls[0]!.replace(/\/events.*$/, '');
  return { app, audio, api };
};

const press = (userInfo: unknown, actionId: string): Promise<NotificationActionOutcome> =>
  new Promise((resolve) =>
    g.__laikaNotificationAction!(JSON.stringify(userInfo), actionId, resolve),
  );

const selections = () =>
  handle!.posted.filter((e) => e.type === 'MessageActionSelectedEvent');

describe('the app running', () => {
  test('Answer answers as the card does and starts the call', async () => {
    const { scenario, inviteId } = inviteScenario();
    const { app, audio, api } = await mount(scenario);
    expect(await press(pushFor(inviteId), NOTIFICATION_ACTIONS.answer)).toBe('answered');
    await vi.waitFor(() => expect(audio.log).toEqual(['unlock', `start ${api} demo__review`]));
    // Answered by name, as the card's button does: no message of its own.
    await vi.waitFor(() =>
      expect(selections().map((e) => [e.causationId, e.data])).toEqual([
        [inviteId, { messageId: inviteId, selected: 'Answer', buttonId: 'answer' }],
      ]),
    );
    expect(
      handle!.posted.some((e) => (e.data as { content?: string }).content === 'Answer'),
    ).toBe(false);
    await vi.waitFor(() => expect(app.getScreenText()).toContain('Weekly review · connecting…'));
  });

  test('Later posts the selection to the server, and opens nothing', async () => {
    const { scenario, inviteId } = inviteScenario();
    const { audio } = await mount(scenario);
    expect(await press(pushFor(inviteId), NOTIFICATION_ACTIONS.snooze)).toBe('posted');
    expect(selections().map((e) => e.data)).toEqual([
      { messageId: inviteId, selected: 'In 10 min', buttonId: 'snooze' },
    ]);
    expect(audio.log).toEqual([]);
  });

  test('Not now posts the selection; a failed post loses nothing', async () => {
    const { scenario, inviteId } = inviteScenario();
    const { app } = await mount(scenario);
    expect(await press(pushFor(inviteId), NOTIFICATION_ACTIONS.decline)).toBe('posted');
    expect(selections().map((e) => (e.data as { selected: string }).selected)).toEqual([
      'Not now',
    ]);
    handle!.goOffline();
    expect(await press(pushFor(inviteId), NOTIFICATION_ACTIONS.decline)).toBe('post-failed');
    // The invitation is still there to answer in the chat.
    expect(app.getScreenText()).toContain('Shall we do the weekly review now?');
  });

  test('Answer on an invitation already answered does nothing', async () => {
    const { scenario } = inviteScenario();
    const { audio } = await mount(scenario);
    // The seeded one was answered long ago.
    const seeded = app!.getModel().messages.find((m) =>
      (m.metadata ?? '').includes('"answered":true'),
    )!;
    expect(await press(pushFor(seeded.id), NOTIFICATION_ACTIONS.answer)).toBe('not-open');
    expect(audio.log).toEqual([]);
    expect(handle!.posted.filter((e) => e.causationId === seeded.id)).toEqual([]);
  });
});

describe('a cold start', () => {
  test('Answer opened the app: once the invitation arrives, it is answered and the call starts', async () => {
    const { scenario, inviteId } = inviteScenario();
    let taken = 0;
    g.__laikaTakeNotificationAction = () => {
      taken++;
      return taken === 1
        ? JSON.stringify({
            userInfo: JSON.stringify(pushFor(inviteId)),
            actionId: NOTIFICATION_ACTIONS.answer,
          })
        : null;
    };
    const { audio, api } = await mount(scenario);
    expect(taken).toBe(1);
    await vi.waitFor(() => expect(audio.log).toEqual(['unlock', `start ${api} demo__review`]));
    await vi.waitFor(() =>
      expect(selections().map((e) => (e.data as { buttonId?: string }).buttonId)).toEqual([
        'answer',
      ]),
    );
  });

  test('nothing waiting: the app opens on the chat as usual', async () => {
    const { scenario } = inviteScenario();
    g.__laikaTakeNotificationAction = () => null;
    const { audio } = await mount(scenario);
    await vi.waitFor(() =>
      expect(app!.getScreenText()).toContain('Shall we do the weekly review now?'),
    );
    expect(audio.log).toEqual([]);
    expect(handle!.posted).toEqual([]);
  });
});
