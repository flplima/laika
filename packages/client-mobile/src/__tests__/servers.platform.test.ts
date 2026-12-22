// The iOS platform and several servers: the native shell's ordered list
// (`__LAIKA_API_BASES__`) becomes a server directory, the current choice is
// shared with Swift through the KV store, and the seq cursor persists. Like
// the web, it asks the servers for the others (`GET /api/servers`), with the
// build-time list as the start and the fallback.
import { afterEach, expect, test } from 'vitest';
import { Effect, Fiber, Stream } from 'effect';

import { InMemoryKv } from '../platform/ios.kv.js';
import {
  CURRENT_API_BASE_KEY,
  KNOWN_API_BASES_KEY,
  getApiBaseUrls,
  initPlatform,
  type MobilePlatform,
} from '../state/mobile-chat.platform.js';

const A = 'https://laika-a.example.ts.net/api';
const B = 'http://localhost:3000/api';
const P = 'https://p.example.test';
const Q = 'https://q.example.test:8450';

/** A network where only the given URLs answer, with the given JSON. */
const fakeNetwork =
  (asked: string[], answers: Record<string, unknown>) =>
  async (url: string) => {
    asked.push(url);
    const body = answers[url];
    return body === undefined
      ? { ok: false, status: 503, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => body };
  };

/** Runs the directory (discovery, the first choice) as the app machine does. */
const runDirectory = async (platform: MobilePlatform) => {
  const fiber = Effect.runFork(Stream.runDrain(platform.directory!.watch));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await Effect.runPromise(Fiber.interrupt(fiber));
};

afterEach(() => {
  delete (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__;
});

test('reads the native list: an array or a comma-separated string, at most three', () => {
  (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__ = [
    A,
    B,
  ];
  expect(getApiBaseUrls()).toEqual([A, B]);
  (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__ =
    `${A}, ${B},${A},${B}`;
  expect(getApiBaseUrls()).toEqual([A, B, A]);
  delete (globalThis as { __LAIKA_API_BASES__?: unknown }).__LAIKA_API_BASES__;
  expect(getApiBaseUrls()).toEqual([]);
});

test('one server: the base as today, and it probes nothing while nobody answers /servers', async () => {
  const asked: string[] = [];
  const kv = new InMemoryKv();
  const platform = await initPlatform({
    kv,
    apiBaseUrl: A,
    apiBaseUrls: [A],
    fetch: fakeNetwork(asked, {}),
  });
  expect(platform.serverEventsDeps.apiBaseUrl).toBe(A);
  await runDirectory(platform);
  expect(asked).toEqual([`${A}/servers`]);
  expect(platform.serverEventsDeps.apiBaseUrl).toBe(A);
  expect(platform.directory!.servers()).toEqual([A]);
  expect(await kv.getItem(CURRENT_API_BASE_KEY)).toBe(A);
});

test('discovery: one build-time server learns the others from /api/servers, keeping itself as the fallback', async () => {
  const asked: string[] = [];
  const kv = new InMemoryKv();
  const platform = await initPlatform({
    kv,
    apiBaseUrl: B,
    apiBaseUrls: [B],
    fetch: fakeNetwork(asked, {
      [`${B}/servers`]: { node: 'b', servers: [P, Q] },
      [`${P}/api/health`]: { node: 'p' },
    }),
  });
  await runDirectory(platform);
  expect(platform.directory!.servers()).toEqual([`${P}/api`, `${Q}/api`, B]);
  expect(JSON.parse((await kv.getItem(KNOWN_API_BASES_KEY))!)).toEqual([
    `${P}/api`,
    `${Q}/api`,
    B,
  ]);
  // The best that answers is chosen, and Swift is told.
  expect(platform.serverEventsDeps.apiBaseUrl).toBe(`${P}/api`);
  expect(await kv.getItem(CURRENT_API_BASE_KEY)).toBe(`${P}/api`);
});

test('discovery asks the build-time servers in turn when the first does not answer', async () => {
  const asked: string[] = [];
  const platform = await initPlatform({
    kv: new InMemoryKv(),
    apiBaseUrls: [A, B],
    fetch: fakeNetwork(asked, {
      [`${B}/servers`]: { node: 'b', servers: [P, Q] },
    }),
  });
  await runDirectory(platform);
  expect(asked.slice(0, 2)).toEqual([`${A}/servers`, `${B}/servers`]);
  expect(platform.directory!.servers()).toEqual([`${P}/api`, `${Q}/api`, A]);
});

test('two servers: the directory decides, Swift sees the choice, the seq cursor persists', async () => {
  const kv = new InMemoryKv();
  const platform = await initPlatform({ kv, apiBaseUrls: [A, B] });
  expect(platform.directory).toBeDefined();
  expect(platform.serverEventsDeps.apiBaseUrl).toBe(A);
  expect(await kv.getItem(CURRENT_API_BASE_KEY)).toBe(A);

  platform.serverEventsDeps.seqCursor!.set('node-a', 12);
  expect(JSON.parse((await kv.getItem('laika.serverSeqs'))!)).toEqual({
    'node-a': 12,
  });
  const again = await initPlatform({ kv, apiBaseUrls: [A, B] });
  expect(again.serverEventsDeps.seqCursor!.get('node-a')).toBe(12);
});
