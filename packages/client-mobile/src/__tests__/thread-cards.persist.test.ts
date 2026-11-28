/**
 * Thread cards across a restart: the app saves them in its key-value store and
 * loads them at boot, since it only asks the server for newer events.
 */
import { afterEach, describe, expect, test } from 'vitest';
import { startAppActor } from '@laika/client/client-core/app-machine';
import { scenarioId, type WireEvent } from '@laika/client/client-core/scenarios';
import type { EventStreamHandlers } from '@laika/client/client-core/server-events';
import { InMemoryKv, type KvStore } from '../platform/ios.kv.js';
import {
  createMobileAppLayer,
  initPlatform,
} from '../state/mobile-chat.platform.js';

const CARDS_KEY = 'laika.threadCards';
const THREAD = scenarioId(10);

const wire = (
  n: number,
  type: string,
  data: WireEvent['data'],
): WireEvent => ({
  id: scenarioId(n),
  type,
  causationId: null,
  timestamp: n,
  source: 'server',
  data,
});

const started = wire(10, 'ThreadStartedEvent', { title: 'Compare NAS options' });
const step = (n: number, index: number) =>
  wire(n, 'ThreadStepEvent', { threadId: THREAD, index, toolCalls: [] });
const completed = wire(20, 'ThreadCompletedEvent', { threadId: THREAD });

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

/** One launch of the app on `kv`, connected. */
const launch = async (kv: KvStore) => {
  let handlers: EventStreamHandlers | null = null;
  const platform = await initPlatform({
    kv,
    apiBaseUrl: 'https://threads.laika.test/api',
    openStream: (_url, h) => {
      handlers = h;
      return { close: () => {} };
    },
  });
  const { actor, stop } = startAppActor(createMobileAppLayer(platform));
  stops.push(stop);
  await settle();
  handlers!.onOpen();
  await settle();
  return {
    actor,
    stop,
    threads: () => actor.getSnapshot().context.threads,
    push: async (...events: WireEvent[]) => {
      for (const e of events) handlers!.onEvent('event', JSON.stringify(e));
      await settle();
    },
  };
};

describe('thread cards across a restart', () => {
  test('a restarted app shows the same cards', async () => {
    const kv = new InMemoryKv();
    const first = await launch(kv);
    await first.push(started, step(11, 0), step(12, 1));
    const before = first.threads();
    first.stop();

    const second = await launch(kv);
    expect(second.threads()).toEqual(before);
    expect(second.threads()?.[0]).toMatchObject({ state: 'running', steps: 2 });
  });

  test('replayed events fold onto the loaded cards', async () => {
    const kv = new InMemoryKv();
    const first = await launch(kv);
    await first.push(started, step(11, 0), completed);
    first.stop();

    const second = await launch(kv);
    await second.push(
      started,
      step(11, 0),
      wire(21, 'ThreadCancelRequestedEvent', { threadId: THREAD }),
    );
    expect(second.threads()).toHaveLength(1);
    expect(second.threads()?.[0]).toMatchObject({
      state: 'completed',
      steps: 1,
    });
  });

  test('a thread\'s conversation comes back after a restart, follow-ups placed', async () => {
    const kv = new InMemoryKv();
    const first = await launch(kv);
    await first.push(
      wire(10, 'ThreadStartedEvent', {
        title: 'Compare NAS options',
        goal: 'Compare NAS options',
      }),
      step(11, 0),
      wire(12, 'ThreadCompletedEvent', { threadId: THREAD, answer: 'DS224+' }),
      wire(13, 'ThreadMessageSentEvent', { threadId: THREAD, content: 'and noise?' }),
      wire(14, 'ThreadResumedEvent', {
        threadId: THREAD,
        run: 1,
        messageIds: [scenarioId(13)],
      }),
    );
    const before = first.threads();
    first.stop();

    const second = await launch(kv);
    expect(second.threads()).toEqual(before);
    expect(second.threads()?.[0]).toMatchObject({
      state: 'running',
      run: 1,
      replies: 1,
    });
    // Another server replays the same events: nothing changes.
    await second.push(
      step(11, 0),
      wire(12, 'ThreadCompletedEvent', { threadId: THREAD, answer: 'DS224+' }),
      wire(13, 'ThreadMessageSentEvent', { threadId: THREAD, content: 'and noise?' }),
    );
    expect(second.threads()).toEqual(before);
  });

  test('a card saved before the sheet existed still loads, and can be written to', async () => {
    const kv = new InMemoryKv();
    await kv.setItem(
      CARDS_KEY,
      JSON.stringify([
        {
          id: THREAD,
          title: 'Compare NAS options',
          state: 'completed',
          steps: 2,
          progress: null,
          stepLines: ['1. find_skills ✓', '2. done'],
          startedAt: 10,
        },
      ]),
    );
    const app = await launch(kv);
    expect(app.threads()?.[0]).toMatchObject({ state: 'completed', steps: 2 });
    await app.push(
      wire(30, 'ThreadMessageSentEvent', { threadId: THREAD, content: 'again?' }),
      wire(31, 'ThreadResumedEvent', {
        threadId: THREAD,
        run: 1,
        messageIds: [scenarioId(30)],
      }),
    );
    expect(app.threads()?.[0]).toMatchObject({ state: 'running', replies: 1 });
  });

  test('a database reset clears them', async () => {
    const kv = new InMemoryKv();
    const app = await launch(kv);
    await app.push(started);
    expect(await kv.getItem(CARDS_KEY)).not.toBeNull();

    app.actor.send({ type: 'RESET_DATABASE', data: {} });
    await settle();
    expect(app.threads()).toBeUndefined();
    expect(await kv.getItem(CARDS_KEY)).toBeNull();
  });

  test.each([
    ['nothing', null],
    ['junk', 'not json'],
    ['an old shape', JSON.stringify([{ id: THREAD, title: 'old' }])],
  ])('with %s stored the app starts with no cards', async (_name, stored) => {
    const kv = new InMemoryKv();
    if (stored !== null) await kv.setItem(CARDS_KEY, stored);

    const app = await launch(kv);
    expect(app.threads()).toBeUndefined();
    await app.push(started);
    expect(app.threads()).toHaveLength(1);
  });
});
