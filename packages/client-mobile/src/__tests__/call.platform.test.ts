// Calls are not on this platform yet: the seam's layer says so, and a call
// started anyway fails with the reason.
import { Effect, Stream } from 'effect';
import { expect, test } from 'vitest';

import { CallAudio } from '@laika/client/client-core/services/call-audio.service';
import { InMemoryKv } from '../platform/ios.kv.js';
import { createMobileCallLayer, initPlatform } from '../state/mobile-chat.platform.js';

test('the mobile call layer is unavailable and fails start', async () => {
  const platform = await initPlatform({ kv: new InMemoryKv() });
  const [available, error] = await Effect.runPromise(
    CallAudio.use((audio) =>
      Stream.runDrain(audio.start('https://a.test/api', 'demo__review')).pipe(
        Effect.flip,
        Effect.map((e) => [audio.available, e.reason] as const),
      ),
    ).pipe(Effect.provide(createMobileCallLayer(platform))),
  );
  expect(available).toBe(false);
  expect(error).toBe('calls are not available on this device yet');
});
