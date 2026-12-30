// A prompt that leaves the message field alone, through the iOS binding:
// the real app over the fake server. It is a `Card` node in the transcript;
// a tap on its button posts the answer by name, and the card then says it.
import { afterEach, expect, test, vi } from 'vitest';

import { questionPrompt } from '@laika/shared/message.prompt';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import type { IosNativeNode } from '@laika/client/view/chat.ios-binding';
import {
  SCENARIOS_BY_ID,
  liveMessage,
  type WireEvent,
} from '@laika/client/client-core/scenarios';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
});

const approval = {
  ...questionPrompt(['Approve', 'Decline']),
  kind: 'approval',
  match: 'exact' as const,
  capturesComposer: false,
  buttons: [
    { id: 'ok', label: 'Approve' },
    { id: 'no', label: 'Decline', role: 'decline' },
  ],
};

const cardOf = (root: IosNativeNode) => {
  if (root._tag !== 'Screen' || root.transcript._tag !== 'Transcript') return null;
  const card = root.transcript.items.find((n) => n._tag === 'Card');
  return card?._tag === 'Card' ? card : null;
};

test('a prompt that leaves the message field alone is a Card; its button answers it', async () => {
  // Minted when the fake server pushes it, after its live marker: a prompt
  // asked before the session's first catch-up would be closed already.
  let asked: WireEvent | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    push: () => {
      const m = liveMessage({
        content: 'Deploy **web** now?',
        role: 'assistant',
        actions: ['Approve', 'Decline'],
      });
      asked = { ...m, data: { ...(m.data as object), prompt: approval } } as WireEvent;
      return [asked];
    },
  });
  const app = (runtime = await mountIosApp());

  await vi.waitFor(() => expect(cardOf(app.getRoot())?.buttons.length).toBe(2));
  const card = cardOf(app.getRoot())!;
  expect(card).toMatchObject({
    id: asked!.id,
    tone: 'info',
    title: 'Approval',
    status: null,
    input: null,
    busy: false,
  });
  expect(card.parts).toMatchObject([{ kind: 'text', displayText: 'Deploy web now?' }]);
  expect(card.buttons.map((b) => [b.id, b.label, b.style])).toEqual([
    ['ok', 'Approve', 'primary'],
    ['no', 'Decline', 'secondary'],
  ]);
  // The message field stays.
  expect(app.isComposerVisible()).toBe(true);
  expect(app.getScreenText()).toContain('❓ Approval');

  expect(app.tapByLabel('Approve')).toBe(true);
  await vi.waitFor(() =>
    expect(
      handle!.posted.filter((e) => e.type === 'MessageActionSelectedEvent'),
    ).toHaveLength(1),
  );
  const [selection] = handle.posted.filter(
    (e) => e.type === 'MessageActionSelectedEvent',
  );
  expect(selection!.data).toMatchObject({
    messageId: asked!.id,
    selected: 'Approve',
    buttonId: 'ok',
  });

  await vi.waitFor(() => {
    const after = cardOf(app.getRoot())!;
    expect(after.buttons).toEqual([]);
    expect(after.status).toBe('Answered: Approve');
  });
  expect(app.tapByLabel('Decline')).toBe(false);
});

test('an approval message is a Card as described; Approve posts its button id', async () => {
  let asked: WireEvent | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    push: () => {
      const m = liveMessage({
        content: 'Approve bash?',
        role: 'assistant',
        actions: ['Approve', 'Deny'],
      });
      asked = {
        ...m,
        data: {
          ...(m.data as object),
          metadata: JSON.stringify({
            prompt: {
              ...approval,
              answerableAfterReload: true,
              buttons: [
                { id: 'approve', label: 'Approve', role: 'approve' },
                { id: 'deny', label: 'Deny', role: 'deny' },
              ],
            },
            card: {
              title: 'Run a tool?',
              icon: '🔐',
              subtitle: 'bash wants to run',
              tone: 'warning',
              body: [{ kind: 'keyValue', rows: [{ key: 'command', value: 'ls -la' }] }],
            },
          }),
        },
      } as WireEvent;
      return [asked];
    },
  });
  const app = (runtime = await mountIosApp());

  await vi.waitFor(() => expect(cardOf(app.getRoot())?.buttons.length).toBe(2));
  const card = cardOf(app.getRoot())!;
  expect(card).toMatchObject({ title: 'Run a tool?', tone: 'warning', subtitle: 'bash wants to run' });
  expect(card.parts).toMatchObject([{ kind: 'keyValue' }]);
  expect(card.buttons.map((b) => [b.id, b.style])).toEqual([
    ['approve', 'primary'],
    ['deny', 'secondary'],
  ]);

  expect(app.tapByLabel('Approve')).toBe(true);
  await vi.waitFor(() =>
    expect(
      handle!.posted.filter((e) => e.type === 'MessageActionSelectedEvent'),
    ).toHaveLength(1),
  );
  const [selection] = handle.posted.filter(
    (e) => e.type === 'MessageActionSelectedEvent',
  );
  expect(selection!.data).toMatchObject({ messageId: asked!.id, buttonId: 'approve' });
  await vi.waitFor(() => expect(cardOf(app.getRoot())!.status).toBe('Approved'));
});
