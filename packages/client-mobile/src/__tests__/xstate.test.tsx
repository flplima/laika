// Runtime verification: prove the iOS Native runtime (`startIosNativeRuntime`)
// + `IosNativeNode` tree (`renderIosNativeTree`) drive native iOS state updates,
// Effect commands, and invoked SSE streams end-to-end without legacy UI wrappers.
import { expect, test, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import {
  ServerConnectionEstablishedEvent,
  ServerInitializedClientEvent,
} from '@laika/client/client-core/local-events';
import { LocalDatabase } from '@laika/client/client-core/services/local-database.service';
import { ServerEvents } from '@laika/client/client-core/services/server-events.service';
import { startIosNativeRuntime } from '@laika/client/view/chat.ios-runtime';

test('iOS Native runtime drives IosNativeNode re-renders and native tap/input dispatch', async () => {
  const posted: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(LocalDatabase, {
      load: Effect.succeed({ messages: [], maxMessageId: null }),
      loadOlder: () => Effect.succeed([]),
      save: (msg) => Effect.succeed(msg),
      loadThreads: Effect.succeed([]),
      saveThreads: () => Effect.void,
      reset: Effect.void,
    }),
    Layer.succeed(ServerEvents, {
      events: () =>
        Stream.concat(
          Stream.make(
            new ServerConnectionEstablishedEvent({}),
            new ServerInitializedClientEvent({
              serverTimestamp: 1_700_000_000_000,
            }),
          ),
          Stream.never,
        ),
      postMessage: (queued) =>
        Effect.sync(() => {
          posted.push(queued.content);
        }),
      postCancellation: () => Effect.void,
      postSelection: () => Effect.void,
      postThreadCancel: () => Effect.void,
      postFollowupCancel: () => Effect.void,
      postThreadMessage: () => Effect.void,
      fetchDocument: () => Effect.succeed(''),
      fetchSidebarPanels: () => Effect.succeed([]),
        fetchApprovals: () => Effect.succeed(null),
        removeApprovalRule: () => Effect.succeed(false),
      apiBaseUrl: () => '/api',
      classifyDraft: (text) =>
        Effect.succeed({
          available: true,
          threshold: 0.5,
          text,
          candidates: [
            {
              id: 'weather:forecast',
              skill: 'weather',
              handler: 'forecast',
              score: 0.91,
              match: { start: 10, end: 17 },
              emoji: '🌦️',
            },
          ],
        }),
    }),
  );

  const renders: string[] = [];
  const runtime = await startIosNativeRuntime({
    layer,
    onRender: (snapshot) => {
      renders.push(snapshot.toJSON());
    },
  });

  await vi.waitFor(() => {
    expect(runtime.isConnected()).toBe(true);
    expect(runtime.isComposerVisible()).toBe(true);
  });

  const root0 = runtime.getRoot();
  expect(root0._tag).toBe('Screen');
  if (root0._tag !== 'Screen' || root0.footer._tag !== 'AttributedComposer') {
    throw new Error('Expected Screen -> AttributedComposer');
  }

  // Simulate native UITextView typing via `dispatchInput(onInputHandlerId, text)`
  expect(
    runtime.dispatchInput(
      root0.footer.onInputHandlerId,
      'check the weather today',
    ),
  ).toBe(true);

  await vi.waitFor(() => {
    const r = runtime.getRoot();
    if (r._tag !== 'Screen' || r.footer._tag !== 'AttributedComposer') {
      throw new Error('Expected AttributedComposer');
    }
    expect(r.footer.highlightSpans).toHaveLength(1);
    expect(r.footer.highlightSpans[0]).toMatchObject({
      location: 10,
      length: 7,
      text: 'weather',
      emoji: '🌦️',
    });
  });

  // Tap Send via `tapByLabel('Send')`
  expect(runtime.tapByLabel('Send')).toBe(true);

  await vi.waitFor(() => {
    expect(runtime.getScreenText()).toContain('check the weather today');
    expect(posted).toContain('check the weather today');
  });

  expect(renders.length).toBeGreaterThan(2);
  runtime.dispose();
});
