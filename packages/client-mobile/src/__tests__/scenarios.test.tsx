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
  findIosThreadSheetInputHandler,
  type IosNativeNode,
} from '@laika/client/view/chat.ios-binding';

const threadSheetOf = (root: IosNativeNode) =>
  root._tag === 'Screen' && root.threadSheet?._tag === 'ThreadSheet'
    ? root.threadSheet
    : null;
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';
import {
  SCENARIOS_BY_ID,
  scenarioId,
  scenarioTimestamp,
  wireThread,
  wireMessage,
} from '@laika/client/client-core/scenarios';
import { clockTime } from '@laika/client/client-core/thread-followups';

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
      expect(app.getScreenText()).toContain('🧵 #compare-nas-options');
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

  test('thread-running: tapping a thread card opens its conversation in a sheet', async () => {
    const app = await boot('thread-running');

    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('🧵 #compare-nas-options'),
    );
    expect(threadSheetOf(app.getRoot())).toBeNull();

    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).not.toBeNull());
    const sheet = threadSheetOf(app.getRoot())!;
    expect(sheet.isFull).toBe(false);
    expect(sheet.onCancelHandlerId).not.toBeNull();
    expect(sheet.items.map((n) => n._tag)).toEqual(['Bubble', 'ThreadStep']);
    expect(app.getScreenText()).toContain(
      'Compare the three best NAS options for a home lab',
    );
    expect(app.getScreenText()).toContain('working · find_skills');

    // A tool row opens to its args.
    expect(app.tapByLabel('find_skills ✓')).toBe(true);
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('args: {"query":"nas"}'),
    );

    // Dragged up: full screen; down: half; the composer writes to the thread.
    expect(app.tapByLabel('Expand thread')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())!.isFull).toBe(true));
    expect(app.tapByLabel('Collapse thread')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())!.isFull).toBe(false));

    const input = findIosThreadSheetInputHandler(app.getRoot())!;
    expect(app.dispatchInput(input, 'also check prices')).toBe(true);
    await vi.waitFor(() =>
      expect(threadSheetOf(app.getRoot())!.canSubmit).toBe(true),
    );
    expect(app.tapByLabel('Send to the thread')).toBe(true);
    await vi.waitFor(() =>
      expect(
        handle!.posted.find((e) => e.type === 'ThreadMessageSentEvent'),
      ).toMatchObject({
        data: { threadId: scenarioId(10), content: 'also check prices' },
      }),
    );
    expect(app.getScreenText()).toContain('also check prices');

    expect(app.tapByLabel('Close thread')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).toBeNull());
  });

  test('thread-follow-up: the follow-up sits where its run starts, a later one is queued', async () => {
    const app = await boot('thread-follow-up');
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('2 steps · web_search · 2 replies'),
    );
    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).not.toBeNull());
    const sheet = threadSheetOf(app.getRoot())!;
    expect(
      sheet.items.map((n) =>
        n._tag === 'Bubble'
          ? `${n.role}:${n.displayText}`
          : n._tag === 'ThreadNote'
            ? `note:${n.text}`
            : n._tag === 'ThreadStep'
              ? `step:${n.toolCalls.map((c) => c.label).join(',')}`
              : n._tag,
      ),
    ).toEqual([
      'user:Compare the three best NAS options for a home lab\n\nContext: Budget: 500',
      'step:web_search ✓,read_page ✗',
      'assistant:The DS224+ fits the budget.',
      'user:and the power draw?',
      'step:web_search ✓',
      'user:and noise?',
      'note:queued',
    ]);
    const step = sheet.items[1]!;
    expect(step._tag === 'ThreadStep' && step.displayText).toBe(
      'Searching for current prices.',
    );
  });

  test('thread-running: the card sits between the request and the reply', async () => {
    const app = await boot('thread-running');

    await vi.waitFor(() => {
      const text = app.getScreenText();
      const request = text.indexOf('compare the 3 best NAS options');
      const card = text.indexOf('🧵 #compare-nas-options');
      const reply = text.indexOf('On it, I');
      expect(request).toBeGreaterThanOrEqual(0);
      expect(card).toBeGreaterThan(request);
      expect(reply).toBeGreaterThan(card);
    });
  });

  test('thread-followups: the follow-up row in the sheet node, its check line, and ✕', async () => {
    const app = await boot('thread-followups');
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('⏰ every 5 min'),
    );
    expect(app.tapByLabel('🧵 #build-watch')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).not.toBeNull());
    const sheet = () => threadSheetOf(app.getRoot())!;

    const at = (n: number) => clockTime(scenarioTimestamp(n));
    const label = `⏰ every 5 min until ${at(3600)} · next ${at(600)} · 1 check`;
    const cancelLabel = `Cancel follow-up ⏰ every 5 min until ${at(3600)}`;
    expect(sheet().followups).toEqual([
      {
        id: scenarioId(11),
        label,
        cancelLabel,
        onCancelHandlerId: expect.any(Number),
      },
    ]);
    expect(sheet().followupsEnded).toBeNull();
    expect(sheet().items).toContainEqual({
      _tag: 'ThreadNote',
      text: `⏰ check 1 · ${at(300)} · late 12 min`,
      role: 'system',
      tone: null,
    });
    expect(app.getScreenText()).not.toContain('Check the build');

    expect(app.tapByLabel(cancelLabel)).toBe(true);
    await vi.waitFor(() =>
      expect(
        handle!.posted.find(
          (e) => e.type === 'ThreadFollowupCancelRequestedEvent',
        )?.data,
      ).toEqual({ followupId: scenarioId(11) }),
    );
    await vi.waitFor(() =>
      expect(sheet().followups[0]).toMatchObject({
        label: `${label} · cancelling…`,
        onCancelHandlerId: null,
      }),
    );

    handle!.push(
      wireThread(20, 'ThreadFollowupCancelledEvent', {
        followupId: scenarioId(11),
        threadId: scenarioId(10),
        by: 'user',
      }),
    );
    await vi.waitFor(() =>
      expect(sheet().followupsEnded).toBe('⏰ ended (cancelled by you)'),
    );
    expect(sheet().followups).toEqual([]);
  });

  test('thread-hashtags: a known #name in a bubble opens its thread sheet', async () => {
    const app = await boot('thread-hashtags');
    const bubbles = () => {
      const root = app.getRoot();
      return root._tag === 'Screen' && root.transcript._tag === 'Transcript'
        ? root.transcript.items.flatMap((n) => (n._tag === 'Bubble' ? [n] : []))
        : [];
    };
    await vi.waitFor(() => expect(bubbles()).toHaveLength(3));

    const [plain, mine, reply] = bubbles();
    expect(plain!.threadLinks).toEqual([]);
    expect(mine!.threadLinks.map((l) => l.name)).toEqual(['nas-options']);
    // The user's text is one paragraph, as written, with only the tag linked.
    expect(mine!.markdownBlocks).toEqual([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'ask ' },
          { type: 'thread', name: 'nas-options', value: '#NAS-Options' },
          { type: 'text', value: ' about backups, not #unknown or `#nas-options`' },
        ],
      },
    ]);
    expect(mine!.displayText).toBe(mine!.content);
    expect(JSON.stringify(reply!.markdownBlocks).match(/"type":"thread"/g)).toHaveLength(1);

    expect(app.tapByLabel('#nas-options')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).not.toBeNull());
    const sheet = threadSheetOf(app.getRoot())!;
    expect([sheet.name, sheet.title, sheet.description]).toEqual([
      'nas-options',
      'Compare NAS options',
      'Home NAS and backup options',
    ]);
    expect(
      sheet.items.flatMap((n) => (n._tag === 'Bubble' ? [[n.role, n.displayText]] : [])),
    ).toContainEqual(['assistant', 'Laika: Compare backup tools too']);
  });

  test('thread-hashtags: typing # offers the thread name in the composer', async () => {
    const app = await boot('thread-hashtags');
    const composerOf = () => {
      const root = app.getRoot();
      return root._tag === 'Screen' && root.footer._tag === 'AttributedComposer'
        ? root.footer
        : null;
    };
    await vi.waitFor(() => expect(composerOf()).not.toBeNull());
    const input = composerOf()!.onInputHandlerId;
    expect(app.dispatchInput(input, 'more on #na')).toBe(true);
    await vi.waitFor(() =>
      expect(composerOf()!.threadSuggestions.map((s) => s.name)).toEqual(['nas-options']),
    );
    expect(app.tapByLabel('Insert #nas-options')).toBe(true);
    await vi.waitFor(() => expect(composerOf()!.draft).toBe('more on #nas-options '));
    expect(composerOf()!.threadSuggestions).toEqual([]);
  });

  test('threads-parallel: every card stays in the transcript, an ended one with how it ended', async () => {
    const app = await boot('threads-parallel');

    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('✓ done · 0 steps');
      expect(app.getScreenText()).toContain('🧵 #read-my-travel-notes');
      expect(app.getScreenText()).toContain('🧵 #plan-the-robot-bom');
    });
    // Only a running thread can be stopped; an ended card still opens.
    expect(app.tapByLabel('Stop Compare NAS options')).toBe(false);
    expect(app.tapByLabel('Stop Read my travel notes')).toBe(true);
    expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true);
    await vi.waitFor(() => expect(threadSheetOf(app.getRoot())).not.toBeNull());
    expect(threadSheetOf(app.getRoot())!.onCancelHandlerId).toBeNull();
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

  test('call-invite: no calls here, so Answer says why, posts nothing, and the invitation stays open', async () => {
    const app = await boot('call-invite');
    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('📞 Weekly review');
      expect(app.getScreenText()).toContain('Shall we do the weekly review now?');
      expect(app.getScreenText()).toContain('Missed: no answer');
    });
    await vi.waitFor(() => expect(app.tapByLabel('Answer')).toBe(true));
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain(
        "Calls aren't available on this device yet.",
      ),
    );
    expect(handle!.posted).toHaveLength(0);
    // Snooze still works: the reply goes, and the card says so.
    expect(app.tapByLabel('In 10 min')).toBe(true);
    await vi.waitFor(() => expect(handle!.posted).toHaveLength(1));
    expect(handle!.posted[0]!).toMatchObject({
      type: 'MessageActionSelectedEvent',
      data: { selected: 'In 10 min', buttonId: 'snooze' },
    });
    await vi.waitFor(() => {
      expect(app.getScreenText()).toContain('⏰ In 10 min');
      expect(app.getScreenText()).not.toContain('available on this device');
    });
  });

  test('call-invite-replayed: the open one keeps its buttons, the others say how they ended', async () => {
    const app = await boot('call-invite-replayed');
    await vi.waitFor(() => {
      const text = app.getScreenText();
      expect(text).toContain('Review before lunch?');
      expect(text).toContain('📞 Answer');
      expect(text).toContain('Missed: no answer');
      expect(text).toContain('📞 Weekly review: Shall we do the weekly review now?');
    });
    expect(presence(app.isComposerVisible())).toBe('absent');
    expect(handle!.posted).toHaveLength(0);
    // No calls here: Answer explains, and the invitation stays open.
    expect(app.tapByLabel('Answer')).toBe(true);
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain(
        "Calls aren't available on this device yet.",
      ),
    );
    expect(handle!.posted).toHaveLength(0);
    expect(app.tapByLabel('Not now')).toBe(true);
    await vi.waitFor(() => expect(handle!.posted).toHaveLength(1));
    expect(handle!.posted[0]!).toMatchObject({
      type: 'MessageActionSelectedEvent',
      data: { selected: 'Not now', buttonId: 'decline' },
    });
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

  test('call-ended: a finished call is a bubble with its transcript link', async () => {
    const app = await boot('call-ended');
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('📞 demo__review · 1:05 · connection dropped'),
    );
    const root = app.getRoot();
    if (root._tag !== 'Screen' || root.transcript._tag !== 'Transcript') {
      throw new Error('no transcript');
    }
    const card = root.transcript.items.find(
      (i) => i._tag === 'Bubble' && i.displayText.includes('Weekly review'),
    );
    expect(card).toMatchObject({
      _tag: 'Bubble',
      groupedWithPrev: false,
      groupedWithNext: false,
      attachments: [
        { kind: 'url', url: '/api/assets/transcript-3.json' },
      ],
    });
    // A link to the app's own server opens in the app's sheet.
    expect(
      card?._tag === 'Bubble' ? card.attachments[0]?.onOpenHandlerId : null,
    ).toEqual(expect.any(Number));
    expect(app.getScreenText()).toContain('shipped the release');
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
