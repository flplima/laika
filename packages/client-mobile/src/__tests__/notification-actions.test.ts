// The buttons on a prompt's notification: an invitation's Answer, Later and
// Not now, an approval's Approve and Deny, with the app running, headless and
// on a cold start. The pure decisions first, then the real iOS runtime over
// the `call-invite` scenario and a scripted call.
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
import { APPROVAL_CATEGORY, PUSH_CATEGORIES } from '@laika/shared/push.categories';
import {
  NOTIFICATION_ACTIONS,
  answerRequest,
  answerServer,
  answeredPromptIds,
  inviteActionFrom,
  notificationRequestJson,
  promptActionFrom,
  withdrawAnswered,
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

/** The APNs payload a new server sends for an approval (`data.buttons`). */
const approvalPush = (messageId: string, node: string | null = 'node-b') => ({
  aps: {
    alert: { title: 'Laika', body: 'Run calendar.create_event?' },
    category: APPROVAL_CATEGORY,
  },
  data: {
    messageId,
    ...(node ? { node } : {}),
    buttons: [
      { actionId: 'LAIKA_APPROVE', buttonId: 'approve', label: 'Approve', role: 'approve' },
      { actionId: 'LAIKA_DENY', buttonId: 'deny', label: 'Deny', role: 'deny' },
    ],
  },
});

/** An invitation from a new server: its buttons, and the old labels too. */
const newInvitePush = (messageId: string) => ({
  ...pushFor(messageId),
  data: {
    ...pushFor(messageId).data,
    buttons: [
      { actionId: NOTIFICATION_ACTIONS.answer, buttonId: 'answer', label: 'Answer', role: 'answer' },
      { actionId: NOTIFICATION_ACTIONS.snooze, buttonId: 'snooze', label: 'In 15 min', role: 'snooze' },
      { actionId: NOTIFICATION_ACTIONS.decline, buttonId: 'decline', label: 'Not now', role: 'decline' },
    ],
  },
});

describe('the table', () => {
  test("the invitation's action ids are the table's", () => {
    const invite = PUSH_CATEGORIES.find((c) => c.id === 'LAIKA_CALL_INVITE')!;
    expect(invite.actions.map((a) => a.actionId)).toEqual([
      NOTIFICATION_ACTIONS.answer,
      NOTIFICATION_ACTIONS.snooze,
      NOTIFICATION_ACTIONS.decline,
    ]);
  });

  test('an approval answers in the background, both ways', () => {
    const approval = PUSH_CATEGORIES.find((c) => c.id === APPROVAL_CATEGORY)!;
    expect(approval.actions.map((a) => [a.actionId, a.foreground])).toEqual([
      ['LAIKA_APPROVE', false],
      ['LAIKA_DENY', false],
    ]);
  });
});

describe('any prompt', () => {
  test("Approve and Deny are the prompt's buttons, from data.buttons", () => {
    expect(promptActionFrom(approvalPush('a1'), 'LAIKA_APPROVE')).toEqual({
      actionId: 'LAIKA_APPROVE',
      role: 'approve',
      foreground: false,
      messageId: 'a1',
      buttonId: 'approve',
      option: 'Approve',
      node: 'node-b',
    });
    const deny = promptActionFrom(JSON.stringify(approvalPush('a1')), 'LAIKA_DENY')!;
    expect(answerRequest(deny, CTX, { id: 'e2', now: 7 })).toEqual({
      url: `${B}/events`,
      body: JSON.stringify({
        id: 'e2',
        type: 'MessageActionSelectedEvent',
        causationId: 'a1',
        timestamp: 7,
        source: 'client',
        data: { messageId: 'a1', selected: 'Deny', buttonId: 'deny' },
      }),
    });
  });

  test('headless: Approve and Deny each give their request', () => {
    const info = JSON.stringify(approvalPush('a2', null));
    for (const [actionId, selected] of [
      ['LAIKA_APPROVE', 'Approve'],
      ['LAIKA_DENY', 'Deny'],
    ] as const) {
      const req = JSON.parse(notificationRequestJson(info, actionId, CTX)!);
      expect(req.url).toBe(`${A}/events`);
      expect(JSON.parse(req.body).data).toEqual({
        messageId: 'a2',
        selected,
        buttonId: selected.toLowerCase(),
      });
    }
  });

  test('an unknown action, or one the notification has no button for: nothing', () => {
    expect(promptActionFrom(approvalPush('a3'), 'LAIKA_SOMETHING_NEW')).toBeNull();
    expect(notificationRequestJson(approvalPush('a3'), 'LAIKA_SOMETHING_NEW', CTX)).toBeNull();
    // An approval's push without its buttons (and it is no invitation).
    const bare = { aps: { category: APPROVAL_CATEGORY }, data: { messageId: 'a3' } };
    expect(promptActionFrom(bare, 'LAIKA_APPROVE')).toBeNull();
    // A button of another category than the one it names.
    expect(promptActionFrom(approvalPush('a3'), NOTIFICATION_ACTIONS.decline)).toBeNull();
  });

  test("a new server's invitation posts its buttons' labels; an old one's, its callInvite labels", () => {
    const fresh = promptActionFrom(newInvitePush('m5'), NOTIFICATION_ACTIONS.snooze)!;
    expect([fresh.buttonId, fresh.option]).toEqual(['snooze', 'In 15 min']);
    const old = promptActionFrom(pushFor('m5'), NOTIFICATION_ACTIONS.snooze)!;
    expect([old.buttonId, old.option, old.foreground]).toEqual(['snooze', 'In 10 min', false]);
    expect(promptActionFrom(pushFor('m5'), NOTIFICATION_ACTIONS.answer)?.foreground).toBe(true);
    expect(inviteActionFrom(newInvitePush('m5'), NOTIFICATION_ACTIONS.snooze)?.option).toBe(
      'In 15 min',
    );
  });

  test('answered prompts are handed over once each, to take their notifications away', () => {
    const answered = (id: string) => ({
      id,
      type: 'text',
      role: 'assistant',
      content: '?',
      timestamp: 1,
      metadata: JSON.stringify({ actions: ['Yes', 'No'], answered: true, selected: 'Yes' }),
    });
    const open = { ...answered('q2'), metadata: JSON.stringify({ actions: ['Yes', 'No'] }) };
    const plain = { id: 'p', type: 'text', role: 'user', content: 'hi', timestamp: 1 };
    const model = { messages: [answered('q1'), open, plain] } as never;
    expect(answeredPromptIds(model)).toEqual(['q1']);
    const calls: string[][] = [];
    const track = withdrawAnswered((ids) => calls.push([...ids]));
    track(model);
    track(model);
    track({ messages: [answered('q1'), answered('q2'), plain] } as never);
    expect(calls).toEqual([['q1'], ['q2']]);
  });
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
      const approve = g.__laikaNotificationRequest!(
        JSON.stringify(approvalPush('a9')),
        'LAIKA_APPROVE',
        JSON.stringify(CTX),
      );
      expect(JSON.parse(approve!).url).toBe(`${B}/events`);
      expect(JSON.parse(JSON.parse(approve!).body).data).toEqual({
        messageId: 'a9',
        selected: 'Approve',
        buttonId: 'approve',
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
  __laikaWithdrawNotifications?: (json: string) => void;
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
  delete g.__laikaWithdrawNotifications;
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

  test('Approve and Deny post the selection, and open nothing', async () => {
    const { scenario } = inviteScenario();
    const { audio } = await mount(scenario);
    expect(await press(approvalPush('a1'), 'LAIKA_APPROVE')).toBe('posted');
    expect(await press(approvalPush('a2'), 'LAIKA_DENY')).toBe('posted');
    expect(selections().map((e) => [e.causationId, e.data])).toEqual([
      ['a1', { messageId: 'a1', selected: 'Approve', buttonId: 'approve' }],
      ['a2', { messageId: 'a2', selected: 'Deny', buttonId: 'deny' }],
    ]);
    expect(audio.log).toEqual([]);
  });

  test('a failed post says so (Swift shows "Couldn\'t send your answer")', async () => {
    const { scenario } = inviteScenario();
    await mount(scenario);
    handle!.goOffline();
    expect(await press(approvalPush('a1'), 'LAIKA_DENY')).toBe('post-failed');
  });

  test('an unknown action is ignored, and nothing is posted', async () => {
    const { scenario } = inviteScenario();
    await mount(scenario);
    expect(await press(approvalPush('a1'), 'LAIKA_SOMETHING_NEW')).toBe('ignored');
    expect(selections()).toEqual([]);
  });

  test('an invitation from an old server (only callInvite) still posts its label', async () => {
    const { scenario, inviteId } = inviteScenario();
    await mount(scenario);
    // `pushFor` is the old payload: no data.buttons.
    expect(pushFor(inviteId).data).not.toHaveProperty('buttons');
    expect(await press(pushFor(inviteId), NOTIFICATION_ACTIONS.decline)).toBe('posted');
    expect(selections().map((e) => e.data)).toEqual([
      { messageId: inviteId, selected: 'Not now', buttonId: 'decline' },
    ]);
  });

  test('the answered prompts the app has go to Swift, to take their notifications away', async () => {
    const withdrawn: string[] = [];
    g.__laikaWithdrawNotifications = (json) => withdrawn.push(...(JSON.parse(json) as string[]));
    const { scenario } = inviteScenario();
    await mount(scenario);
    const seeded = app!.getModel().messages.find((m) =>
      (m.metadata ?? '').includes('"answered":true'),
    )!;
    await vi.waitFor(() => expect(withdrawn).toContain(seeded.id));
    expect(new Set(withdrawn).size).toBe(withdrawn.length);
  });

  test('off screen, the stream closes and stays closed until the app is back', async () => {
    const { scenario } = inviteScenario();
    await mount(scenario);
    const background = (globalThis as { __laikaAppBackground?: () => void }).__laikaAppBackground!;
    const foreground = (globalThis as { __laikaAppForeground?: () => void }).__laikaAppForeground!;
    background();
    await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(false));
    const opened = handle!.openedUrls.length;
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(handle!.openedUrls.length).toBe(opened);
    foreground();
    await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  }, 10_000);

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
