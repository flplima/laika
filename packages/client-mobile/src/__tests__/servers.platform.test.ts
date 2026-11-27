// The iOS platform and several servers: the native shell's ordered list
// (`__LAIKA_API_BASES__`) becomes a server directory, the current choice is
// shared with Swift through the KV store, and the seq cursor persists. One
// server (or none) keeps today's platform: no directory.
import { afterEach, expect, test } from 'vitest';

import { InMemoryKv } from '../platform/ios.kv.js';
import {
  CURRENT_API_BASE_KEY,
  getApiBaseUrls,
  initPlatform,
} from '../state/mobile-chat.platform.js';

const A = 'https://laika-a.example.ts.net/api';
const B = 'http://localhost:3000/api';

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

test('one server: no directory, the base as today', async () => {
  const platform = await initPlatform({
    kv: new InMemoryKv(),
    apiBaseUrl: A,
    apiBaseUrls: [A],
  });
  expect(platform.directory).toBeUndefined();
  expect(platform.serverEventsDeps.apiBaseUrl).toBe(A);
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
