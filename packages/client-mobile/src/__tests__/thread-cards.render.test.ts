/**
 * A thread card's node carries how the thread stands, so Swift colours a
 * failed one the way the web does (`.thread-card--failed`).
 */
import { afterEach, expect, test } from 'vitest';
import { startAppActor } from '@laika/client/client-core/app-machine';
import { toChatModel } from '@laika/client/client-core/app/app.selectors';
import { scenarioId, type WireEvent } from '@laika/client/client-core/scenarios';
import type { EventStreamHandlers } from '@laika/client/client-core/server-events';
import { renderIosNativeTree } from '@laika/client/view/chat.ios-binding';
import { InMemoryKv } from '../platform/ios.kv.js';
import { createMobileAppLayer, initPlatform } from '../state/mobile-chat.platform.js';

const wire = (n: number, type: string, data: WireEvent['data']): WireEvent => ({
  id: scenarioId(n),
  type,
  causationId: null,
  timestamp: n,
  source: 'server',
  data,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

const cardsOf = (root: unknown): Array<Record<string, unknown>> => {
  const out: Array<Record<string, unknown>> = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (n._tag === 'ThreadCard') out.push(n);
    Object.values(n).forEach(walk);
  };
  walk(root);
  return out;
};

test('a failed thread card says so in its node, a running one too', async () => {
  let handlers: EventStreamHandlers | null = null;
  const platform = await initPlatform({
    kv: new InMemoryKv(),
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
  const push = async (...events: WireEvent[]) => {
    for (const e of events) handlers!.onEvent('event', JSON.stringify(e));
    await settle();
  };
  await push(
    wire(10, 'ThreadStartedEvent', { title: 'Compare NAS options' }),
    wire(11, 'ThreadStartedEvent', { title: 'Find a plumber' }),
    wire(12, 'ThreadFailedEvent', { threadId: scenarioId(10), error: 'boom' }),
  );
  const cards = cardsOf(renderIosNativeTree(toChatModel(actor.getSnapshot())).root);
  expect(cards.map((c) => [c.title, c.status])).toEqual([
    ['Compare NAS options', 'failed'],
    ['Find a plumber', 'running'],
  ]);
});
