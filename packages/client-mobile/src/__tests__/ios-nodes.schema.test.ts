// Every tree the iOS binding sends to Swift matches the schema the Swift
// types are generated from (`@laika/client/view/chat.ios-nodes.schema`), across
// the shared scenarios and the taps that open what they hide (a sheet, the
// thread steps, the intent rail).
//
// `SWIFT_GEN_DUMP_DIR=<dir>` also writes every distinct tree there as JSON, to
// decode with the generated Swift (see packages/client-mobile/AGENTS.md).
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest';
import { Effect, Layer, Schema, Stream } from 'effect';
import {
  ServerConnectionEstablishedEvent,
  ServerInitializedClientEvent,
} from '@laika/client/client-core/local-events';
import { LocalDatabase } from '@laika/client/client-core/services/local-database.service';
import { ServerEvents } from '@laika/client/client-core/services/server-events.service';
import {
  SCENARIO_IDS,
  SCENARIOS_BY_ID,
  liveMessage,
} from '@laika/client/client-core/scenarios';
import { questionPrompt } from '@laika/shared/message.prompt';
import {
  startIosNativeRuntime,
  type IosNativeRuntimeHandle,
} from '@laika/client/view/chat.ios-runtime';
import { IosNativeNode } from '@laika/client/view/chat.ios-nodes.schema';
import { mountIosApp } from '../mobile.app.js';
import {
  mountScenario,
  type ScenarioHandle,
} from '../testing/mount-scenario.js';

const decodeNode = Schema.decodeUnknownSync(IosNativeNode);

/** Every distinct tree JSON, by the run that rendered it first. */
const trees = new Map<string, string>();
const nodeTags = new Set<string>();
const markdownTypes = new Set<string>();

const visit = (value: unknown): void => {
  if (Array.isArray(value)) {
    value.forEach(visit);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record['_tag'] === 'string') nodeTags.add(record['_tag']);
  if (typeof record['type'] === 'string') markdownTypes.add(record['type']);
  Object.values(record).forEach(visit);
};

let handle: ScenarioHandle | null = null;
let runtime: IosNativeRuntimeHandle | null = null;
let poller: ReturnType<typeof setInterval> | null = null;

const record = (run: string, json: string) => {
  if (!trees.has(json)) trees.set(json, run);
};

/**
 * Collect what the runtime hands the native bridge, as Swift receives it,
 * and the tree itself every few ms: a read of it renders without calling
 * the bridge, so the hook alone misses states.
 */
const collect = (run: string) => {
  (globalThis as { __laikaOnRender?: (json: string) => void }).__laikaOnRender =
    (json) => record(run, json);
  poller = setInterval(() => {
    if (runtime) record(run, runtime.getSnapshot().toJSON());
  }, 5);
};

/** Connected (or given up, when the stream is down), and the tree still for 60 ms. */
const settle = async (app: IosNativeRuntimeHandle, streamDown = false) => {
  await vi.waitFor(
    () =>
      expect(
        streamDown ? handle!.openedUrls.length > 0 : app.isConnected(),
      ).toBe(true),
    { timeout: 6000 },
  );
  let last = '';
  let since = Date.now();
  await vi.waitFor(
    () => {
      const json = app.getSnapshot().toJSON();
      if (json !== last) {
        last = json;
        since = Date.now();
      }
      expect(Date.now() - since).toBeGreaterThanOrEqual(60);
    },
    { timeout: 6000, interval: 10 },
  );
};

afterEach(() => {
  if (poller !== null) clearInterval(poller);
  poller = null;
  if (runtime) record('final', runtime.getSnapshot().toJSON());
  runtime?.dispose();
  runtime = null;
  handle?.restore();
  handle = null;
  delete (globalThis as { __laikaOnRender?: unknown }).__laikaOnRender;
});

/** What to tap in a scenario once it has settled. */
const INTERACTIONS: Record<
  string,
  (app: IosNativeRuntimeHandle) => Promise<void>
> = {
  attachments: async (app) => {
    await vi.waitFor(() =>
      expect(app.tapByLabel('review-tmuxy.md')).toBe(true),
    );
    await vi.waitFor(() => {
      const root = app.getRoot();
      expect(root._tag === 'Screen' && root.modalSheet?._tag).toBe(
        'ModalSheet',
      );
      expect(app.getScreenText()).toContain('What the agent said it did');
    });
  },
  'thread-running': async (app) => {
    await vi.waitFor(() =>
      expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true),
    );
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('working · find_skills'),
    );
    expect(app.tapByLabel('find_skills ✓')).toBe(true);
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('args: {"query":"nas"}'),
    );
    expect(app.tapByLabel('Expand thread')).toBe(true);
    expect(app.tapByLabel('Close thread')).toBe(true);
    expect(app.tapByLabel('Stop Compare NAS options')).toBe(true);
    await vi.waitFor(() => expect(app.getScreenText()).toContain('stopping…'));
  },
  'thread-follow-up': async (app) => {
    await vi.waitFor(() =>
      expect(app.tapByLabel('🧵 Compare NAS options')).toBe(true),
    );
    await vi.waitFor(() => expect(app.getScreenText()).toContain('queued'));
    expect(app.tapByLabel('read_page ✗')).toBe(true);
    await vi.waitFor(() => expect(app.getScreenText()).toContain('HTTP 404'));
  },
  'thread-hashtags': async (app) => {
    await vi.waitFor(() =>
      expect(app.tapByLabel('#nas-options')).toBe(true),
    );
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Home NAS and backup options'),
    );
    expect(app.tapByLabel('Close thread')).toBe(true);
  },
  'threads-parallel': async (app) => {
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('✓ done · 0 steps'),
    );
  },
  'round-trip': async (app) => {
    app.submitText('what is the weather in rio?');
    await vi.waitFor(() => expect(app.getScreenText()).toContain('28°C'), {
      timeout: 6000,
    });
  },
};

describe('IosNativeNode schema', () => {
  test.each(SCENARIO_IDS)(
    'scenario %s renders trees the schema accepts',
    async (id) => {
      collect(id);
      handle = await mountScenario(SCENARIOS_BY_ID[id]!);
      runtime = await mountIosApp();
      await settle(runtime, SCENARIOS_BY_ID[id]!.failStream === true);
      await INTERACTIONS[id]?.(runtime);
    },
  );

  test('a classified draft with the intent rail open', async () => {
    collect('intent-rail');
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
        postMessage: () => Effect.void,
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
              {
                id: 'calendar:today',
                skill: 'calendar',
                handler: 'today',
                score: 0.42,
              },
            ],
          }),
      }),
    );
    runtime = await startIosNativeRuntime({ layer });
    const app = runtime;
    await vi.waitFor(() => expect(app.isComposerVisible()).toBe(true));
    const root = app.getRoot();
    if (root._tag !== 'Screen' || root.footer._tag !== 'AttributedComposer') {
      throw new Error('expected the composer');
    }
    app.dispatchInput(root.footer.onInputHandlerId, 'check the weather today');
    await vi.waitFor(() => {
      const r = app.getRoot();
      expect(
        r._tag === 'Screen' &&
          r.footer._tag === 'AttributedComposer' &&
          r.footer.highlightSpans.length,
      ).toBe(1);
    });
    expect(app.tapByLabel('Change intention')).toBe(true);
    await vi.waitFor(() => {
      const r = app.getRoot();
      expect(
        r._tag === 'Screen' &&
          r.footer._tag === 'AttributedComposer' &&
          r.footer.intentRail?._tag,
      ).toBe('IntentRail');
    });
    // The threads drawer, so its node is decoded too.
    expect(app.tapByLabel('Threads')).toBe(true);
    await vi.waitFor(() => {
      const r = app.getRoot();
      expect(r._tag === 'Screen' && r.sidebar?._tag).toBe('Sidebar');
    });
    await new Promise((r) => setTimeout(r, 20));
  });

  test('a card for a prompt that leaves the message field alone, open then answered', async () => {
    collect('card');
    handle = await mountScenario({
      ...SCENARIOS_BY_ID['empty']!,
      // Minted after the live marker, so it is open in this session.
      push: () => {
        const m = liveMessage({
          content: 'Deploy **web** now?',
          role: 'assistant',
          actions: ['Approve', 'Decline'],
        });
        return [
          {
            ...m,
            data: {
              ...(m.data as object),
              prompt: {
                ...questionPrompt(['Approve', 'Decline']),
                kind: 'approval',
                capturesComposer: false,
              },
            },
          },
        ];
      },
    });
    runtime = await mountIosApp();
    const app = runtime;
    await vi.waitFor(() => expect(app.tapByLabel('Approve')).toBe(true));
    await vi.waitFor(() =>
      expect(app.getScreenText()).toContain('Answered: Approve'),
    );
    await new Promise((r) => setTimeout(r, 20));
  });

  test('every card body part decodes', () => {
    const card = {
      _tag: 'Card',
      id: 'c1',
      tone: 'warning',
      icon: '⚠️',
      title: 'Run it?',
      subtitle: 'bash',
      status: null,
      parts: [
        { kind: 'text', markdownBlocks: [], displayText: 'Plain' },
        { kind: 'code', text: 'ls -la', language: 'sh', maxLines: 4 },
        { kind: 'diff', text: '@@ -1 +1 @@\n-old\n+new' },
        { kind: 'keyValue', rows: [{ key: 'cwd', value: '/tmp' }] },
      ],
      buttons: [
        { id: 'run', label: 'Run', style: 'destructive', disabled: false, onPressHandlerId: 1 },
      ],
      input: { placeholder: 'Why?', submitLabel: 'Send', disabled: true, onSubmitHandlerId: 2 },
      busy: true,
    };
    expect(decodeNode(card)).toEqual(card);
  });

  test("a thread that waits for the user's answer decodes", () => {
    const card = {
      _tag: 'ThreadCard',
      id: 't1',
      name: 'trip',
      title: 'Plan the trip',
      meta: '❓ needs your answer',
      isStopping: false,
      status: 'needs_input',
      onCancelHandlerId: 3,
      onOpenHandlerId: 4,
    };
    expect(decodeNode(card)).toEqual(card);
  });

  afterAll(() => {
    const dir = process.env['SWIFT_GEN_DUMP_DIR'];
    if (dir) mkdirSync(dir, { recursive: true });
    const perRun = new Map<string, number>();
    for (const [json, run] of trees) {
      // Throws, naming the field, on the first tree that doesn't match.
      decodeNode(JSON.parse(json));
      visit(JSON.parse(json));
      const n = (perRun.get(run) ?? 0) + 1;
      perRun.set(run, n);
      if (dir)
        writeFileSync(
          join(dir, `${run}-${String(n).padStart(3, '0')}.json`),
          json,
        );
    }
    // Every case the Swift enum has, so a Swift decode of these covers all of it.
    expect([...nodeTags].sort()).toEqual(IosNativeNodeTags.slice().sort());
    expect([...markdownTypes].sort()).toEqual(
      expect.arrayContaining([
        'code',
        'heading',
        'link',
        'paragraph',
        'strong',
        'text',
      ]),
    );
  });
});

const IosNativeNodeTags = [
  'AddButton',
  'AttributedComposer',
  'Bubble',
  'Card',
  'DateSeparator',
  'EmptyNotice',
  'IntentRail',
  'MenuButton',
  'ModalSheet',
  'QuestionOptionsBar',
  'ReplayNotice',
  'Screen',
  'Sidebar',
  'ThinkingIndicator',
  'ThreadCard',
  'ThreadNote',
  'ThreadSheet',
  'ThreadStep',
  'Transcript',
];
