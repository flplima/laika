import { Effect, Layer, Scope, type Context } from 'effect';
import { TestClock } from 'effect/testing';
import type { EventStreamHandlers } from '@laika/client/client-core/server-events';
import { InMemoryKv } from '../platform/ios.kv.js';
import { setPlatformOptionsForTesting } from '../state/mobile-chat.platform.js';
import type { VoiceRecorder } from '@laika/client/client-core/services/voice-recorder.service';
import type { CallAudio } from '@laika/client/client-core/services/call-audio.service';
import type { CallModeView } from '@laika/shared/call';
import {
  replayFrames,
  scenarioId,
  scenarioTimestamp,
  wireMessage,
  type Scenario,
  type WireEvent,
} from '@laika/client/client-core/scenarios';

/**
 * Installs a fake Laika server for one {@link Scenario} and points the app at
 * it, by way of the seam `initPlatform()` already exposes for tests
 * (`setPlatformOptionsForTesting`).
 *
 * Three seams are faked:
 *   · KV       — in-memory, pre-seeded so cold-start history renders with no
 *                network at all (the client is offline-first).
 *   · SSE      — a scripted stream we can push frames into on demand.
 *   · fetch    — POST /api/events is recorded, and the scenario decides what
 *                the server pushes back.
 */

const API_BASE = 'https://scenario.laika.test/api';
const CURSOR_KEY = 'laika.lastSeenEventId';

export interface ScenarioHandle {
  /** Wire events the app POSTed, in order. */
  readonly posted: WireEvent[];
  /** URLs the app opened an SSE stream against. */
  readonly openedUrls: string[];
  /** Rule ids the app DELETEd (`/api/actions/rules/:ruleId`), in order. */
  readonly removedRules: string[];
  /** Push a frame down the open stream (no-op if nothing is listening). */
  push(event: WireEvent): void;
  /** True once the app has an open stream. */
  isStreamOpen(): boolean;
  /**
   * Take the network away: the open stream errors, reopening it fails and
   * POSTs answer 503 — until {@link goOnline}.
   */
  goOffline(): void;
  /** Give the network back. The app reconnects on its own retry timer. */
  goOnline(): void;
  /**
   * Move the app's clock forward (its state machine's timers: the reconnect
   * delay, the connect timeout). Needs `{ testClock: true }` at mount;
   * without it the app runs on real time and this throws.
   */
  advanceTime(ms: number): Promise<void>;
  /** Undo everything — restores `fetch` and clears the platform override. */
  restore(): void;
}

export interface MountOptions {
  /**
   * Run the app's state machine on an Effect TestClock, so time only moves
   * through {@link ScenarioHandle.advanceTime}. Model-based tests use this to
   * reach timers (a reconnect) without waiting for them.
   */
  readonly testClock?: boolean;
  /**
   * Voice calls: `GET /api/call/modes` answers with `modes`, and the call
   * itself is `audio` (`makeFakeCallAudio`). Without it the app has no call
   * audio, as where the native module is missing.
   */
  readonly call?: {
    readonly modes: ReadonlyArray<CallModeView>;
    readonly audio: CallAudio['Service'];
  };
  /** The composer's recorder (`makeNativeVoiceRecorder` over a fake module). */
  readonly voiceRecorder?: VoiceRecorder['Service'];
}

export async function mountScenario(
  scenario: Scenario,
  options: MountOptions = {},
): Promise<ScenarioHandle> {
  let offline = false;
  let clock: Context.Context<TestClock.TestClock> | null = null;
  if (options.testClock) {
    const scope = Effect.runSync(Scope.make());
    clock = Effect.runSync(Layer.buildWithScope(TestClock.layer(), scope));
  }
  const kv = new InMemoryKv();
  const posted: WireEvent[] = [];
  const openedUrls: string[] = [];
  const removedRules: string[] = [];
  // The Approvals screen's data, a copy a DELETE takes a rule from.
  const approvals = scenario.approvals
    ? { rules: [...scenario.approvals.rules], actions: [...scenario.approvals.actions] }
    : null;
  let handlers: EventStreamHandlers | null = null;

  // ── Seed persisted history ────────────────────────────────────────────────
  const seed = scenario.seed ?? [];
  let lastSeedId: string | null = null;
  for (let i = 0; i < seed.length; i++) {
    const m = seed[i]!;
    const id = scenarioId(i + 1);
    lastSeedId = id;
    await kv.setItem(
      `msg:${id}`,
      JSON.stringify({
        id,
        type: m.type ?? 'text',
        content: m.content,
        role: m.role,
        createdAt: new Date(scenarioTimestamp(i + 1)).toISOString(),
        ...(m.metadata ? { metadata: JSON.stringify(m.metadata) } : {}),
      }),
    );
  }
  if (lastSeedId) await kv.setItem(CURSOR_KEY, lastSeedId);

  const push = (event: WireEvent): void => {
    handlers?.onEvent('event', JSON.stringify(event));
  };

  // ── The scripted SSE transport ────────────────────────────────────────────
  setPlatformOptionsForTesting({
    ...(clock ? { services: Layer.succeedContext(clock) } : {}),
    kv,
    apiBaseUrl: API_BASE,
    ...(options.call ? { callAudio: options.call.audio } : {}),
    ...(options.voiceRecorder ? { voiceRecorder: options.voiceRecorder } : {}),
    openStream: (url, h) => {
      openedUrls.push(url);
      if (scenario.failStream || offline) {
        setTimeout(
          () => h.onError(new Error('scenario: stream unavailable')),
          0,
        );
        return { close: () => {} };
      }
      handlers = h;
      setTimeout(() => {
        h.onOpen();

        const backlog = scenario.replayBacklog ?? 0;
        const replayed = replayFrames(scenario);
        h.onEvent(
          'replay',
          JSON.stringify({ total: backlog + replayed.length }),
        );

        const goLive = () => {
          h.onEvent('live', JSON.stringify({ at: scenarioTimestamp(9999) }));
          const pushes =
            typeof scenario.push === 'function'
              ? scenario.push()
              : scenario.push;
          for (const event of pushes ?? []) push(event);
        };

        const CHUNK = 10;
        let sent = 0;
        const pump = () => {
          const end = Math.min(sent + CHUNK, backlog);
          for (; sent < end; sent++) {
            push(
              wireMessage(1000 + sent, {
                content: `backlog message ${sent + 1}`,
                role: sent % 2 === 0 ? 'user' : 'assistant',
              }),
            );
          }
          if (sent < backlog) setTimeout(pump, 8);
          else {
            for (const event of replayed) push(event);
            goLive();
          }
        };
        pump();
      }, 0);
      return {
        close: () => {
          handlers = null;
        },
      };
    },
  });

  // ── The fake API ──────────────────────────────────────────────────────────
  const makeResponse = (body: string, status = 200): Response =>
    typeof Response === 'function'
      ? new Response(body, { status })
      : ({
          ok: status >= 200 && status < 300,
          status,
          text: () => Promise.resolve(body),
          json: () => {
            try {
              return Promise.resolve(JSON.parse(body));
            } catch (e) {
              return Promise.reject(e);
            }
          },
        } as unknown as Response);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(
      typeof input === 'string' ? input : (input as { url?: string })?.url,
    );

    if (options.call && url.endsWith('/call/modes')) {
      return makeResponse(JSON.stringify({ modes: options.call.modes }));
    }

    // The Approvals screen; without it, an older server (404).
    const actions = /\/api\/actions(\/rules(\/[^?]*)?)?(\?.*)?$/.exec(url);
    if (actions) {
      if (!approvals) return makeResponse('not found', 404);
      if (actions[2] && init?.method === 'DELETE') {
        const ruleId = decodeURIComponent(actions[2].slice(1));
        removedRules.push(ruleId);
        approvals.rules = approvals.rules.filter((r) => r.ruleId !== ruleId);
        return makeResponse(JSON.stringify({ ok: true }));
      }
      return makeResponse(
        JSON.stringify(actions[1] ? { rules: approvals.rules } : { actions: approvals.actions }),
      );
    }

    // The drawer's plugin panels; without any, an older server (404).
    if (url.endsWith('/sidebar')) {
      return scenario.sidebar
        ? makeResponse(JSON.stringify(scenario.sidebar))
        : makeResponse('not found', 404);
    }

    if (url.includes('/events') && init?.method === 'POST') {
      if (offline) return makeResponse('offline', 503);
      const wire = JSON.parse(String(init.body)) as WireEvent;
      posted.push(wire);
      const step = scenario.replyDelayMs ?? 120;
      (scenario.onUserMessage?.(wire) ?? []).forEach((frame, i) => {
        if (i === 0) push(frame);
        else setTimeout(() => push(frame), i * step);
      });
      return makeResponse(
        JSON.stringify({ accepted: [{ id: wire.id, isNew: true }] }),
        202,
      );
    }

    const doc = Object.entries(scenario.documents ?? {}).find(([suffix]) =>
      url.includes(suffix),
    );
    if (doc) {
      return makeResponse(doc[1], 200);
    }

    return makeResponse('{}', 200);
  }) as typeof fetch;

  return {
    posted,
    openedUrls,
    removedRules,
    push,
    isStreamOpen: () => handlers !== null,
    goOffline: () => {
      offline = true;
      const dropped = handlers;
      handlers = null;
      dropped?.onError(new Error('scenario: connection dropped'));
    },
    goOnline: () => {
      offline = false;
    },
    advanceTime: async (ms) => {
      if (!clock) throw new Error('advanceTime needs mountScenario(…, { testClock: true })');
      await Effect.runPromise(TestClock.adjust(ms).pipe(Effect.provideContext(clock)));
    },
    restore: () => {
      setPlatformOptionsForTesting(null);
      globalThis.fetch = realFetch;
      handlers = null;
    },
  };
}
