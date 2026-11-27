// Push registration runs as part of the app's Effect services: once per
// Layer build, in the background, and it never fails the app.
import { Effect, Layer } from 'effect';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { pushRegistrationLayer, registerPush } from '../platform/ios.push.js';

const deps = { apiBaseUrl: 'https://laika.test/api', getClientId: () => 'client-1' };

const withNativePush = (result: { granted: boolean; deviceToken?: string }) => {
  const registerForPush = vi.fn((cb: (r: typeof result) => void) => cb(result));
  (globalThis as { NativeModules?: unknown }).NativeModules = { Push: { registerForPush } };
  return registerForPush;
};

afterEach(() => {
  delete (globalThis as { NativeModules?: unknown }).NativeModules;
  vi.unstubAllGlobals();
});

describe('push registration', () => {
  test('without the native module it reports unsupported', async () => {
    const result = await Effect.runPromise(registerPush(deps));
    expect(result).toEqual({ granted: false, error: 'unsupported' });
  });

  test('a granted token is posted to the server once per Layer build', async () => {
    const registerForPush = withNativePush({ granted: true, deviceToken: 'abc' });
    const fetch = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal('fetch', fetch);

    await Effect.runPromise(
      Effect.scoped(Layer.build(pushRegistrationLayer(deps)).pipe(Effect.andThen(Effect.yieldNow))),
    );

    expect(registerForPush).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://laika.test/api/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'client-1', platform: 'apns', deviceToken: 'abc' }),
    });
  });

  test('a network failure or HTTP error is reported, not thrown', async () => {
    withNativePush({ granted: true, deviceToken: 'abc' });
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
    const offline = await Effect.runPromise(registerPush(deps));
    expect(offline.error).toContain('offline');

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 }) as Response));
    const down = await Effect.runPromise(registerPush(deps));
    expect(down.error).toBe('subscribe http 503');
  });

  test('a denied permission posts nothing', async () => {
    withNativePush({ granted: false });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await Effect.runPromise(registerPush(deps));
    expect(result.granted).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
