/**
 * Model-based test: every transition of statecharts/chat-journey.machine.json,
 * replayed against the iOS Native client (`IosNativeNode` tree) on the
 * fake-server harness — going offline and back, being asked a question,
 * tapping an option, dismissing it, the question timing out, in every order
 * the model allows.
 */
import { expect, test, vi } from 'vitest';

import {
  OPTIONS,
  QUESTION,
  assertTestCoverage,
  runJourney,
} from '@laika/client/client-core/journey/journey.runner';
import type { ChatJourneyLeafStatePath } from '@laika/client/client-core/journey/journey.machine';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';

let current: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

const text = () => runtime?.getScreenText() ?? '';
const isOffline = (): boolean => {
  const root = runtime?.getRoot();
  return root?._tag === 'Screen' && root.connectionStatus === 'offline';
};

const composerShown = () =>
  expect(runtime?.isComposerVisible() ?? false, 'composer').toBe(true);

const optionsShown = () => {
  expect(
    runtime?.isComposerVisible() ?? false,
    'composer replaced by the options',
  ).toBe(false);
  for (const label of OPTIONS) expect(text()).toContain(label);
  expect(text()).toContain(QUESTION);
};

const dot = (state: 'on' | 'off') =>
  expect(isOffline(), `connection ${state === 'on' ? 'live' : 'offline'}`).toBe(
    state === 'off',
  );

const streamOpen = (open: boolean) =>
  expect(current!.isStreamOpen(), open ? 'stream open' : 'stream closed').toBe(
    open,
  );

test(
  'chat journey: the iOS Native client takes every transition of the model',
  async () => {
    const { results, coverage } = await runJourney({
      mount: async (scenario) => {
        const handle = await mountScenario(scenario, { testClock: true });
        current = handle;
        const app = await mountIosApp();
        runtime = app;

        const tap = async (label: string) => {
          await vi.waitFor(() => {
            expect(app.tapByLabel(label)).toBe(true);
          });
        };

        return {
          harness: handle,
          ui: {
            tapOption: (label) => tap(label),
            dismiss: () => tap('✕'),
          },
          ready: () =>
            vi.waitFor(() => {
              expect(handle.isStreamOpen()).toBe(true);
              composerShown();
            }),
          observe: () =>
            `${handle.isStreamOpen()}|${app.isComposerVisible()}|${isOffline()}|${text()}`,
          unmount: () => {
            app.dispose();
            runtime = null;
            handle.restore();
            current = null;
          },
        };
      },
      assertions: {
        composerOnline: async () => {
          composerShown();
          dot('on');
        },
        composerOffline: async () => {
          composerShown();
          dot('off');
        },
        questionOnline: async () => {
          optionsShown();
          streamOpen(true);
        },
        questionOffline: async () => {
          optionsShown();
          streamOpen(false);
        },
        answerQueued: async () => {
          optionsShown();
          streamOpen(false);
        },
      } satisfies Record<ChatJourneyLeafStatePath, () => Promise<void>>,
    });
    expect(results.every((r) => r.passed)).toBe(true);
    assertTestCoverage(coverage, { transitions: 1, stateNodes: 1 });
  },
  180_000,
);
