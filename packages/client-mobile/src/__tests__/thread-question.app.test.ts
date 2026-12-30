// A thread that waits for the user, through the iOS binding: the real app
// over the fake server. Its question is a `Card` node with buttons and a
// field; Swift sends the field's text to its input handler
// (`onSubmitHandlerId`), which posts the typed answer by name. The thread's
// card says it needs an answer.
import { afterEach, expect, test, vi } from 'vitest';

import { threadQuestionPrompt } from '@laika/shared/message.prompt';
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

const threadEvent = (type: string, data: Record<string, unknown>): WireEvent =>
  ({ ...liveMessage({ content: '', role: 'assistant' }), type, data }) as WireEvent;

const asks = (options: string[]) => {
  const start = threadEvent('ThreadStartedEvent', {
    title: 'Plan the trip',
    name: 'trip',
    goal: 'Plan the trip',
  });
  const card = liveMessage({ content: '#trip asks: Which dates?', role: 'assistant' });
  const request = threadEvent('ThreadInputRequestedEvent', {
    threadId: start.id,
    run: 0,
    kind: 'question',
    question: 'Which dates?',
    options,
    assumption: 'this week',
    handoff: '',
    expiresAt: Date.now() + 3_600_000,
    messageId: card.id,
  });
  const question = {
    ...card,
    causationId: request.id,
    data: {
      ...(card.data as object),
      metadata: {
        threadId: start.id,
        threadInputId: request.id,
        card: {
          title: '#trip',
          icon: '🧵',
          subtitle: 'needs your answer',
          tone: 'info',
          body: [{ kind: 'text', markdown: 'Which dates?' }],
        },
      },
      prompt: threadQuestionPrompt(options),
    },
  } as WireEvent;
  return { start, request, question };
};

const itemsOf = (root: IosNativeNode) =>
  root._tag === 'Screen' && root.transcript._tag === 'Transcript'
    ? root.transcript.items
    : [];
const cardOf = (root: IosNativeNode) => {
  const card = itemsOf(root).find((n) => n._tag === 'Card');
  return card?._tag === 'Card' ? card : null;
};
const threadCardOf = (root: IosNativeNode) => {
  const card = itemsOf(root).find((n) => n._tag === 'ThreadCard');
  return card?._tag === 'ThreadCard' ? card : null;
};

test("a thread's question is a Card with a field; Swift's submit posts the text", async () => {
  let asked: ReturnType<typeof asks> | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    push: () => {
      asked = asks(['This week', 'Next week']);
      return [asked.start, asked.request, asked.question];
    },
  });
  const app = (runtime = await mountIosApp());

  await vi.waitFor(() => expect(cardOf(app.getRoot())?.input).toBeTruthy());
  const card = cardOf(app.getRoot())!;
  expect(card).toMatchObject({
    id: asked!.question.id,
    title: '#trip',
    icon: '🧵',
    subtitle: 'needs your answer',
    tone: 'info',
    status: null,
    input: { placeholder: 'Type an answer', submitLabel: 'Send', disabled: false },
  });
  expect(card.parts).toMatchObject([{ kind: 'text', displayText: 'Which dates?' }]);
  expect(card.buttons.map((b) => [b.id, b.label])).toEqual([
    ['0', 'This week'],
    ['1', 'Next week'],
  ]);
  await vi.waitFor(() =>
    expect(threadCardOf(app.getRoot())).toMatchObject({
      status: 'needs_input',
      meta: '❓ needs your answer',
    }),
  );
  expect(threadCardOf(app.getRoot())!.onCancelHandlerId).not.toBeNull();

  // What CardView's send does: the field's text to the input handler.
  expect(app.dispatchInput(card.input!.onSubmitHandlerId, 'May 3 to 7')).toBe(true);
  await vi.waitFor(() =>
    expect(
      handle!.posted.filter((e) => e.type === 'MessageActionSelectedEvent'),
    ).toHaveLength(1),
  );
  const [selection] = handle.posted.filter(
    (e) => e.type === 'MessageActionSelectedEvent',
  );
  expect(selection!.data).toEqual({
    messageId: asked!.question.id,
    selected: null,
    text: 'May 3 to 7',
  });
  await vi.waitFor(() => {
    const after = cardOf(app.getRoot())!;
    expect(after.status).toBe('Answered: May 3 to 7');
    expect(after.input).toBeNull();
    expect(after.buttons).toEqual([]);
  });
});

test('replayed: a question answered by text says the answer', async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['empty']!,
    replay: () => {
      const { start, request, question } = asks([]);
      return [
        start,
        request,
        question,
        threadEvent('MessageActionSelectedEvent', {
          messageId: question.id,
          selected: null,
          text: 'Friday',
        }),
      ];
    },
  });
  const app = (runtime = await mountIosApp());
  await vi.waitFor(() => expect(cardOf(app.getRoot())?.status).toBe('Answered: Friday'));
  expect(cardOf(app.getRoot())!.input).toBeNull();
});
