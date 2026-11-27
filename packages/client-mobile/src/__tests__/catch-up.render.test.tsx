// A long catch-up at startup must not render once per message.
//
// Every render rebuilds the native tree, serializes it to JSON and has Swift
// decode it on the main thread (`__laikaOnRender`), so a backlog of
// hundreds of server events used to mean thousands of bridged renders and a
// sluggish first few seconds. The runtime now renders at most once per frame
// for server traffic, and the model keeps only the visible window.
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { messageWindowSize } from '@laika/client/client-core/app/app.actions';
import { SCENARIOS_BY_ID, wireMessage } from '@laika/client/client-core/scenarios';
import { mountIosApp } from '../mobile.app.js';
import { mountScenario, type ScenarioHandle } from '../testing/mount-scenario.js';

const BACKLOG = 600;

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;
let bridged = 0;

const g = globalThis as { __laikaOnRender?: (json: string) => void };

const boot = async (backlog: number) => {
  bridged = 0;
  g.__laikaOnRender = () => {
    bridged += 1;
  };
  handle = await mountScenario({
    ...SCENARIOS_BY_ID['catching-up']!,
    id: 'long-catch-up',
    replayBacklog: backlog,
  });
  runtime = await mountIosApp();
  return runtime;
};

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
  delete g.__laikaOnRender;
});

describe('catch-up at startup (iOS and macOS runtime)', () => {
  test(`${BACKLOG} replayed messages reach Swift in a handful of renders`, async () => {
    const app = await boot(BACKLOG);

    await vi.waitFor(
      () => expect(app.getScreenText()).toContain(`backlog message ${BACKLOG}`),
      { timeout: 10_000 },
    );
    await vi.waitFor(() => expect(app.isComposerVisible()).toBe(true));

    // Two model updates per message (received, then saved): rendering each
    // one would bridge over 1,200 trees. A frame-paced render bridges one
    // per frame of traffic instead.
    console.info(`bridged renders for ${BACKLOG} messages: ${bridged}`);
    expect(bridged).toBeLessThan(BACKLOG / 4);

    // And the model holds the window, not the whole history.
    expect(app.getModel().messages.length).toBeLessThanOrEqual(
      messageWindowSize(app.getModel().visibleCount),
    );
  }, 20_000);

  test('what the user does still renders at once', async () => {
    const app = await boot(0);
    await vi.waitFor(() => expect(app.isComposerVisible()).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const before = bridged;
    app.submitText('hello from the test');
    // Synchronously: no frame wait between the tap and the new tree.
    expect(bridged).toBeGreaterThan(before);
    expect(app.getScreenText()).toContain('hello from the test');
  });

  test('a read never sees a stale tree, even before the frame', async () => {
    const app = await boot(0);
    await vi.waitFor(() => expect(app.isConnected()).toBe(true));
    await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    handle!.push(
      wireMessage(5000, { content: 'arrived between frames', role: 'assistant' }),
    );
    // The push is processed by the runtime asynchronously (stream fiber,
    // then the save command); once it is in the model, a read flushes.
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('arrived between frames'),
    );
  });
});
