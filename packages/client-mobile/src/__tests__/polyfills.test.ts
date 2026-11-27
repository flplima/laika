// The device's background JS engine (PrimJS) lacks TextEncoder, TextDecoder
// and Promise.allSettled, which Effect and XState v6 call; without them the
// app renders nothing on a phone while every test here passes (these engines
// have all three). This pins the polyfills' behaviour against the native ones.
import { afterEach, expect, test, vi } from 'vitest';

const native = {
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
  allSettled: Promise.allSettled,
};

afterEach(() => {
  globalThis.TextEncoder = native.TextEncoder;
  globalThis.TextDecoder = native.TextDecoder;
  Promise.allSettled = native.allSettled;
  vi.resetModules();
});

const loadOnBareEngine = async () => {
  // @ts-expect-error simulating an engine without them
  delete globalThis.TextEncoder;
  // @ts-expect-error simulating an engine without them
  delete globalThis.TextDecoder;
  // @ts-expect-error simulating an engine without it
  Promise.allSettled = undefined;
  await import('../platform/ios.polyfills.js');
};

test('installs a UTF-8 TextEncoder/TextDecoder that match the native ones', async () => {
  await loadOnBareEngine();
  expect(globalThis.TextEncoder).not.toBe(native.TextEncoder);
  for (const s of ['', 'hello', 'ção ñ', '日本語', 'emoji 👍🏽 family 👨‍👩‍👧', 'lone \uD800 surrogate']) {
    const ours = new globalThis.TextEncoder().encode(s);
    expect(Array.from(ours)).toEqual(Array.from(new native.TextEncoder().encode(s)));
    expect(new globalThis.TextDecoder().decode(ours)).toBe(new native.TextDecoder().decode(ours));
  }
});

test('installs a Promise.allSettled that matches the native one', async () => {
  await loadOnBareEngine();
  const input = () => [1, Promise.resolve(2), Promise.reject(new Error('x')), { then: (r: (v: number) => void) => r(4) }];
  const shape = (rs: PromiseSettledResult<unknown>[]) =>
    rs.map((r) => (r.status === 'fulfilled' ? ['ok', r.value] : ['err', String(r.reason)]));
  expect(shape(await Promise.allSettled(input()))).toEqual(shape(await native.allSettled.call(Promise, input())));
});

test('leaves an engine that already has them alone', async () => {
  await import('../platform/ios.polyfills.js');
  expect(globalThis.TextEncoder).toBe(native.TextEncoder);
  expect(Promise.allSettled).toBe(native.allSettled);
});
