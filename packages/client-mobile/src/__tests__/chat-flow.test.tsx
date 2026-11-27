// Pseudo-E2E on the iOS Native runtime — the iOS counterpart of
// web/tests/chat-flow.test.tsx: real `mountIosApp()`, real shared
// XState app machine + Effect services + subscriptions, with the platform
// faked at the seams (in-memory KV, scripted SSE stream, stubbed fetch).
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { BaseEventJSON } from '@laika/shared/base-event.class';
import { uuidv7 } from '@laika/shared/uuid-v7';
import type { EventStreamHandlers } from '@laika/client/client-core/server-events';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { mountIosApp } from '../mobile.app.js';
import { InMemoryKv } from '../platform/ios.kv.js';
import { setPlatformOptionsForTesting } from '../state/mobile-chat.platform.js';

const API = 'http://laika.test/api';
const USER_TEXT = 'hello from the ios test';
const ASSISTANT_TEXT = 'All systems nominal on iOS! 🚀';

let streamHandlers: EventStreamHandlers | null = null;
let openedUrls: string[] = [];
const postedEvents: Array<BaseEventJSON<any>> = [];
let kv: InMemoryKv;
let runtime: IosNativeRuntimeHandle | null = null;

const pushWireEvent = (wire: BaseEventJSON<any>) => {
  streamHandlers?.onEvent('event', JSON.stringify(wire));
};

const wireMessage = (
  id: string,
  content: string,
  role: 'user' | 'assistant',
  causationId: string | null = null,
): BaseEventJSON<any> => ({
  id,
  type: 'MessageCreatedEvent',
  causationId,
  timestamp: Date.now(),
  source: role === 'user' ? 'client' : 'server',
  data: { content, role, type: 'text', metadata: null },
});

beforeEach(() => {
  kv = new InMemoryKv();
  openedUrls = [];
  postedEvents.length = 0;
  streamHandlers = null;

  setPlatformOptionsForTesting({
    kv,
    apiBaseUrl: API,
    openStream: (url, handlers) => {
      openedUrls.push(url);
      streamHandlers = handlers;
      queueMicrotask(() => handlers.onOpen());
      return { close: () => (streamHandlers = null) };
    },
  });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/events') && init?.method === 'POST') {
        const wire = JSON.parse(String(init.body)) as BaseEventJSON<any>;
        postedEvents.push(wire);
        pushWireEvent(wire);
        setTimeout(() => {
          pushWireEvent(
            wireMessage(uuidv7(), ASSISTANT_TEXT, 'assistant', wire.id),
          );
        }, 10);
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      }
      if (String(url).includes('/classify')) {
        return new Response(
          JSON.stringify({ available: false, candidates: [] }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    }),
  );
});

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  setPlatformOptionsForTesting(null);
  vi.unstubAllGlobals();
});

test('cold start rehydrates from KV, sends with cursor, round-trips a message on iOS', async () => {
  const oldId1 = '01900000-0000-7000-8000-000000000001';
  const oldId2 = '01900000-0000-7000-8000-000000000002';
  await kv.setItem(
    `msg:${oldId1}`,
    JSON.stringify({
      id: oldId1,
      type: 'text',
      content: 'persisted user message',
      role: 'user',
      createdAt: '2026-07-01T10:00:00.000Z',
    }),
  );
  await kv.setItem(
    `msg:${oldId2}`,
    JSON.stringify({
      id: oldId2,
      type: 'text',
      content: 'persisted assistant reply',
      role: 'assistant',
      createdAt: '2026-07-01T10:00:01.000Z',
    }),
  );

  runtime = await mountIosApp();

  // 1. Cold start: both persisted messages render without any network.
  await vi.waitFor(() => {
    expect(runtime!.getScreenText()).toContain('persisted user message');
    expect(runtime!.getScreenText()).toContain('persisted assistant reply');
  });

  // 2. The SSE connect used the persisted max UUIDv7 id as the since cursor.
  await vi.waitFor(() => expect(openedUrls.length).toBe(1));
  const url = new URL(openedUrls[0]!);
  expect(url.searchParams.get('since')).toBe(oldId2);
  expect(url.searchParams.get('clientId')).toMatch(/^ios_/);

  // 3. Send a message through the real iOS Native runtime.
  const app = (globalThis as any).__laikaActor;
  expect(app).toBeTruthy();
  app.send({
    type: 'USER_MESSAGE_SUBMITTED',
    id: uuidv7(),
    causationId: null,
    timestamp: Date.now(),
    data: { content: USER_TEXT, role: 'user' },
  });

  // 4. POST hit /api/events with the wire MessageCreatedEvent.
  await vi.waitFor(() => expect(postedEvents.length).toBe(1));
  expect(postedEvents[0]!.type).toBe('MessageCreatedEvent');
  expect(postedEvents[0]!.data.content).toBe(USER_TEXT);

  // 5. Echo + assistant reply arrive over the stream and render in IosNativeNode tree.
  await vi.waitFor(() => {
    expect(runtime!.getScreenText()).toContain(USER_TEXT);
    expect(runtime!.getScreenText()).toContain(ASSISTANT_TEXT);
  });

  // 6. Both new messages persisted to KV; cursor advanced past the seed.
  await vi.waitFor(async () => {
    const keys = await kv.getKeys('msg:');
    expect(keys.length).toBe(4);
  });
  const cursor = await kv.getItem('laika.lastSeenEventId');
  expect(cursor).toBeTruthy();
  expect(cursor! > oldId2).toBe(true);
});
