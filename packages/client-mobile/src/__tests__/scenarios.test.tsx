// iOS Native integration tests over the SAME scenarios Web renders.
//
// Real `mountIosApp()`, real XState app machine + Effect services +
// subscriptions, rendering the real `IosNativeNode` tree (`ios-native-binding.ts`)
// — only the platform seams are faked (in-memory KV, scripted SSE, stubbed fetch).
//
// See @laika/client/client-core/scenarios.ts for the fixtures.
import { afterEach, describe, expect, test, vi } from 'vitest';

import { uuidv7 } from '@laika/shared/uuid-v7';
import type { IosNativeRuntimeHandle } from '@laika/client/view/chat.ios-runtime';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';
import {
  SCENARIOS_BY_ID,
  scenarioId,
  wireMessage,
} from '@laika/client/client-core/scenarios';

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;

const boot = async (id: string) => {
  handle = await mountScenario(SCENARIOS_BY_ID[id]!);
  runtime = await mountIosApp();
  return runtime;
};

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
});

const presence = (visible: boolean): 'absent' | 'present' =>
  visible ? 'present' : 'absent';

describe('full-app iOS Native scenarios', () => {
  test('conversation: cold start rehydrates persisted history with no network', async () => {
    const app = await boot('conversation');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toMatch(/what is the weather in rio/i);
      expect(app.getScreenText()).toMatch(/and tomorrow\?/i);
    });

    // Markdown is parsed into AST + plain displayText, not dumped as source:
    // the `**28°C**` in the fixture must not survive as literal asterisks.
    expect(app.getScreenText()).toContain('28°C');
    expect(app.getScreenText()).not.toContain('**28°C**');

    // Nothing was POSTed just to display history — offline-first guarantee.
    expect(handle!.posted).toHaveLength(0);
  });

  test('conversation: SSE reconnects from the persisted cursor, not from scratch', async () => {
    await boot('conversation');

    await vi.waitFor(() => expect(handle!.openedUrls.length).toBe(1));
    const url = new URL(handle!.openedUrls[0]!);
    expect(url.searchParams.get('since')).toBeTruthy();
    expect(url.searchParams.get('clientId')).toMatch(/^ios_/);
  });

  test('thinking: a ThinkingEvent surfaces the indicator', async () => {
    const app = await boot('thinking');

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Reading your calendar…'),
    );
  });

  test('thread-running: a running agent thread shows a card, and ✕ asks the server to stop it', async () => {
    const app = await boot('thread-running');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('🧵 Compare NAS options');
      expect(app.getScreenText()).toContain('1 step · find_skills');
    });

    expect(app.tapByLabel('Stop Compare NAS options')).toBe(true);
    await vi.waitFor(() =>
      expect(
        handle!.posted.some(
          (e) =>
            e.type === 'ThreadCancelRequestedEvent' &&
            (e.data as { threadId?: string }).threadId === scenarioId(10),
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('stopping…');
      // The ✕ is gone, so it can't be pressed twice.
      expect(app.tapByLabel('Stop Compare NAS options')).toBe(false);
    });
  });

  test('thread-running: tapping a thread card lists its steps', async () => {
    const app = await boot('thread-running');

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('🧵 Compare NAS options'),
    );
    expect(app.getScreenText()).not.toContain('1. find_skills ✓');

    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('1. find_skills ✓'),
    );

    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
    await vi.waitFor(() =>
      expect(app.getScreenText()).not.toContain('1. find_skills ✓'),
    );
  });

  test('thread-running: the card sits between the request and the reply', async () => {
    const app = await boot('thread-running');

    await vi.waitFor(() => {
      const text = app.getScreenText();
      const request = text.indexOf('compare the 3 best NAS options');
      const card = text.indexOf('🧵 Compare NAS options');
      const reply = text.indexOf('On it, I');
      expect(request).toBeGreaterThanOrEqual(0);
      expect(card).toBeGreaterThan(request);
      expect(reply).toBeGreaterThan(card);
    });
  });

  test('threads-parallel: every card stays in the transcript, an ended one with how it ended', async () => {
    const app = await boot('threads-parallel');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('✓ done · 0 steps');
      expect(app.getScreenText()).toContain('🧵 Read my Ágora notes');
      expect(app.getScreenText()).toContain('🧵 Plan the robot BOM');
    });
    // Only a running thread can be stopped; an ended card still opens.
    expect(app.tapByLabel('Stop Compare NAS options')).toBe(false);
    expect(app.tapByLabel('Stop Read my Ágora notes')).toBe(true);
    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
  });
  test('pending-question: action buttons render and the composer yields to them', async () => {
    const app = await boot('pending-question');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('stop');
      expect(app.getScreenText()).toContain('snooze');
    });

    // The AttributedComposer is replaced by QuestionOptionsBar while a question is pending.
    await vi.waitFor(() =>
      expect(presence(app.isComposerVisible())).toBe('absent'),
    );

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Stop it or snooze?'),
    );
  });

  test('round-trip: sending POSTs the wire event, then the reply lands over SSE', async () => {
    const app = await boot('round-trip');

    await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    const actor = (
      globalThis as unknown as {
        __laikaActor?: {
          send(e: unknown): void;
        };
      }
    ).__laikaActor;
    expect(actor).toBeTruthy();
    actor!.send({
      type: 'USER_MESSAGE_SUBMITTED',
      id: uuidv7(),
      causationId: null,
      timestamp: Date.now(),
      data: { content: 'what is the weather in rio?', role: 'user' },
    });

    await vi.waitFor(() => expect(handle!.posted.length).toBe(1));
    const posted = handle!.posted[0]!;
    expect(posted.type).toBe('MessageCreatedEvent');
    expect(posted.source).toBe('client');
    expect((posted.data as { content: string }).content).toBe(
      'what is the weather in rio?',
    );

    await vi.waitFor(() => expect(app.getScreenText()).toContain('28°C'), {
      timeout: 6000,
    });

    // On iOS inverted transcript, newest message comes first in inverted order,
    // and in chronological order the reply comes after the user message.
    const invertedText = app.getScreenText({ invertedTranscript: true });
    const userAt = invertedText.indexOf('what is the weather in rio?');
    const replyAt = invertedText.indexOf('28°C');
    expect(userAt).toBeGreaterThanOrEqual(0);
    expect(replyAt).toBeGreaterThanOrEqual(0);
    expect(replyAt).toBeLessThan(userAt);

    // And the thinking status clears once the reply lands.
    await vi.waitFor(
      () => expect(app.getScreenText()).not.toContain('Checking the forecast…'),
      { timeout: 6000 },
    );
  });

  test('stream-down: history still renders and nothing throws when SSE fails', async () => {
    const app = await boot('stream-down');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toMatch(/are you there\?/i);
      expect(app.getScreenText()).toMatch(/always/i);
    });

    await vi.waitFor(() => expect(handle!.openedUrls.length).toBe(1));
    expect(handle!.isStreamOpen()).toBe(false);
  });

  test('catching-up: holds the list back and shows progress, then the composer', async () => {
    const app = await boot('catching-up');

    // While replaying: a progress screen, and NOT the messages.
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Loading messages'),
    );
    expect(app.getScreenText()).toContain('left');
    expect(app.getScreenText()).not.toContain('backlog message');
    expect(presence(app.isComposerVisible())).toBe('absent');

    // Once the `live` marker lands the real UI takes over.
    await vi.waitFor(
      () => expect(app.getScreenText()).not.toContain('Loading messages'),
      { timeout: 6000 },
    );
    await vi.waitFor(() =>
      expect(presence(app.isComposerVisible())).toBe('present'),
    );

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('backlog message 120'),
    );
  });

  test('a question from history does NOT resurrect the options bar', async () => {
    const app = await boot('stale-question');

    await vi.waitFor(() =>
      expect(presence(app.isComposerVisible())).toBe('present'),
    );
    expect(app.getScreenText()).not.toContain('snooze');
  });

  test('empty: boots to a usable composer with no history', async () => {
    const app = await boot('empty');

    await vi.waitFor(() => {
      const root = app.getRoot();
      expect(root._tag).toBe('Screen');
      if (root._tag === 'Screen') {
        expect(root.transcript._tag).toBe('Transcript');
      }
      expect(app.isComposerVisible()).toBe(true);
    });
    expect(handle!.posted).toHaveLength(0);
  });

  test('duplicate server frames are folded, not rendered twice', async () => {
    const app = await boot('empty');
    await vi.waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    const dup = wireMessage(90, {
      content: 'exactly once please',
      role: 'assistant',
    });
    handle!.push(dup);
    handle!.push(dup);

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('exactly once please'),
    );
    const occurrences = (
      app.getScreenText().match(/exactly once please/g) ?? []
    ).length;
    expect(occurrences).toBe(1);
  });

  test('attachments: tapping a markdown attachment chip opens the modal sheet and renders markdown', async () => {
    const app = await boot('attachments');

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('📄 review-tmuxy.md'),
    );

    const tapped = app.tapByLabel('📄 review-tmuxy.md');
    expect(tapped).toBe(true);

    await vi.waitFor(() => {
      const root = app.getRoot();
      expect(root._tag).toBe('Screen');
      if (root._tag === 'Screen') {
        expect(root.modalSheet?._tag).toBe('ModalSheet');
      }
      expect(app.getScreenText()).toContain('What the agent said it did');
      expect(app.getScreenText()).toContain('use std::io::Write;');
    });

    // Closing the modal sheet dismisses it cleanly.
    expect(app.tapByLabel('Close sheet')).toBe(true);
    await vi.waitFor(() => {
      const root = app.getRoot();
      if (root._tag === 'Screen') {
        expect(root.modalSheet).toBeNull();
      }
    });
  });

  test('grouped-bubbles: consecutive messages set groupedWithPrev and groupedWithNext', async () => {
    const app = await boot('grouped-bubbles');

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Third log finished in 140ms.'),
    );

    const root = app.getRoot();
    expect(root._tag).toBe('Screen');
    if (root._tag === 'Screen' && root.transcript._tag === 'Transcript') {
      const bubbles = root.transcript.items.filter(
        (b): b is Extract<typeof b, { _tag: 'Bubble' }> => b._tag === 'Bubble',
      );
      expect(bubbles).toHaveLength(5);
      // 2 user messages followed by 3 assistant messages
      expect(bubbles[0]).toMatchObject({
        role: 'user',
        groupedWithPrev: false,
        groupedWithNext: true,
      });
      expect(bubbles[1]).toMatchObject({
        role: 'user',
        groupedWithPrev: true,
        groupedWithNext: false,
      });
      expect(bubbles[2]).toMatchObject({
        role: 'assistant',
        groupedWithPrev: false,
        groupedWithNext: true,
      });
      expect(bubbles[3]).toMatchObject({
        role: 'assistant',
        groupedWithPrev: true,
        groupedWithNext: true,
      });
      expect(bubbles[4]).toMatchObject({
        role: 'assistant',
        groupedWithPrev: true,
        groupedWithNext: false,
      });
    }
  });
});
