import { Effect, Layer, Scope, type Context } from "effect";
import { TestClock } from "effect/testing";
import type { EventStreamHandlers } from "@laika/client/client-core/server-events";
import type { CallAudio } from "@laika/client/client-core/services/call-audio.service";
import type { VoiceRecorder } from "@laika/client/client-core/services/voice-recorder.service";
import type { CallModeView } from "@laika/shared/call";
import {
  replayFrames,
  scenarioId,
  scenarioTimestamp,
  wireMessage,
  type Scenario,
  type WireEvent,
} from "@laika/client/client-core/scenarios";

import {
  MemoryDatabaseAdapter,
  setPlatformOptionsForTesting,
} from "@/chat/web-chat.platform";

/**
 * Installs a fake Laika server for one {@link Scenario} and points the web app
 * at it, through the seam `platform.ts` already exposes
 * (`setPlatformOptionsForTesting`). Nothing in `App.tsx` or `ChatPane.tsx`
 * knows this exists.
 *
 * Deliberately framework-free: it assigns `globalThis.fetch` itself rather than
 * using `vi.stubGlobal`, so the exact same code runs under vitest AND inside a
 * real browser. That's what lets a Storybook story and an integration test
 * exercise the same scenario — see `src/chat/ChatPane.stories.tsx` and
 * `src/__tests__/scenarios.test.tsx`.
 *
 * This is the web twin of `packages/mobile-app/src/storybook/mount-scenario.ts`.
 * The two differ only where the platforms differ:
 *
 *   · store   — the iOS app persists to native KV, so its harness seeds KV and
 *               a `since` cursor. The web client stores messages in memory and
 *               reports a `null` cursor on purpose (see MemoryDatabaseAdapter),
 *               so seeding here means pre-filling that in-memory store. A
 *               "seeded" web scenario is therefore a tab that has already been
 *               talking, not a reloaded one — reloading the web client really
 *               does start from nothing, which is exactly what the
 *               full-replay-on-boot assertion in the tests pins down.
 *   · SSE     — same scripted stream, injected through the same
 *               `OpenEventStream` contract from client-core.
 */

const API_BASE = "https://scenario.laika.test/api";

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
  /**
   * The voice messages `POST /api/transcribe` received: the URL, the
   * `Content-Type` and the body's size.
   */
  readonly transcribed: Array<{
    readonly url: string;
    readonly type: string;
    readonly size: number;
  }>;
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
   * Several servers: `GET /api/servers` names `origins` (in priority order)
   * and this server's `node`; each origin's `/api/health` answers with the
   * node in `nodes`, or not at all when it is in `down`.
   */
  readonly servers?: {
    readonly node: string;
    readonly origins: ReadonlyArray<string>;
    readonly nodes: Readonly<Record<string, string>>;
    readonly down?: ReadonlyArray<string>;
  };
  /**
   * Voice calls: `GET /api/call/modes` answers with `modes`, and the call
   * itself is `audio` (`makeFakeCallAudio`). Without it the server has none.
   */
  readonly call?: {
    readonly modes: ReadonlyArray<CallModeView>;
    readonly audio: CallAudio["Service"];
  };
  /**
   * Voice messages: the composer's recorder (`makeWebVoiceRecorder` over a
   * fake microphone, say), and how `POST /api/transcribe` answers each
   * upload (default: 201 with "hello from the microphone").
   */
  readonly voice?: {
    readonly recorder: VoiceRecorder["Service"];
    readonly transcribe?: (n: number) => Promise<Response> | Response;
  };
}

export async function mountScenario(
  scenario: Scenario,
  options: MountOptions = {},
): Promise<ScenarioHandle> {
  let offline = false;
  // One TestClock for the app's whole life, built in a scope that outlives
  // every actor the app starts, so advancing it moves the timers they set.
  let clock: Context.Context<TestClock.TestClock> | null = null;
  if (options.testClock) {
    const scope = Effect.runSync(Scope.make());
    clock = Effect.runSync(Layer.buildWithScope(TestClock.layer(), scope));
  }
  const database = new MemoryDatabaseAdapter();
  const posted: WireEvent[] = [];
  const openedUrls: string[] = [];
  const removedRules: string[] = [];
  // The Approvals screen's data, a copy a DELETE takes a rule from.
  const approvals = scenario.approvals
    ? {
        rules: [...scenario.approvals.rules],
        actions: [...scenario.approvals.actions],
      }
    : null;
  const transcribed: Array<{ url: string; type: string; size: number }> = [];
  let handlers: EventStreamHandlers | null = null;

  // ── Seed the local store ──────────────────────────────────────────────────
  // Ids are the scenario's deterministic UUIDv7s, so they sort the way the real
  // ones do and the app's own ordering is what gets exercised.
  const seed = scenario.seed ?? [];
  for (let i = 0; i < seed.length; i++) {
    const m = seed[i]!;
    await database.createMessageWithId(
      scenarioId(i + 1),
      m.type ?? "text",
      m.content,
      m.role,
      new Date(scenarioTimestamp(i + 1)).toISOString(),
      m.metadata ? JSON.stringify(m.metadata) : undefined,
    );
  }

  const push = (event: WireEvent): void => {
    handlers?.onEvent("event", JSON.stringify(event));
  };

  // ── The scripted SSE transport ────────────────────────────────────────────
  setPlatformOptionsForTesting({
    ...(clock ? { services: Layer.succeedContext(clock) } : {}),
    ...(options.call ? { callAudio: options.call.audio } : {}),
    ...(options.voice ? { voiceRecorder: options.voice.recorder } : {}),
    database,
    apiBaseUrl: API_BASE,
    getClientId: () => "web_scenario_client",
    openStream: (url, h) => {
      openedUrls.push(url);
      if (scenario.failStream || offline) {
        // Report the failure asynchronously, the way a real connect error
        // arrives — synchronously would run before the caller has its handle.
        setTimeout(
          () => h.onError(new Error("scenario: stream unavailable")),
          0,
        );
        return { close: () => {} };
      }
      handlers = h;
      // The real API flushes headers immediately, so `open` fires right away.
      setTimeout(() => {
        h.onOpen();

        // Mirror the server's catch-up protocol: announce the backlog size,
        // stream it, then mark live. See packages/core/http/routes/events.ts.
        const backlog = scenario.replayBacklog ?? 0;
        const replayed = replayFrames(scenario);
        h.onEvent(
          "replay",
          JSON.stringify({ total: backlog + replayed.length }),
        );

        const goLive = () => {
          // Live marker first, THEN the pushes: they represent traffic arriving
          // on a caught-up connection, not backlog.
          h.onEvent("live", JSON.stringify({ at: scenarioTimestamp(9999) }));
          const pushes =
            typeof scenario.push === "function"
              ? scenario.push()
              : scenario.push;
          for (const event of pushes ?? []) push(event);
        };

        // Deliver the backlog in chunks across ticks. Pushing it in one
        // synchronous burst would be unlike the network AND unobservable —
        // the catch-up UI would never get a frame to render in.
        const CHUNK = 10;
        let sent = 0;
        const pump = () => {
          const end = Math.min(sent + CHUNK, backlog);
          for (; sent < end; sent++) {
            push(
              wireMessage(1000 + sent, {
                content: `backlog message ${sent + 1}`,
                role: sent % 2 === 0 ? "user" : "assistant",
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
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(
      typeof input === "string" ? input : (input as { url?: string })?.url,
    );

    if (url.includes("/events") && init?.method === "POST") {
      if (offline) return new Response("offline", { status: 503 });
      const wire = JSON.parse(String(init.body)) as WireEvent;
      posted.push(wire);
      // Frames are STAGGERED, not delivered in one burst: a real exchange is
      // echo → thinking → reply → thinking-cleared over time, and firing them
      // together would make the thinking status appear and vanish in the same
      // frame — invisible in a story and untestable.
      const step = scenario.replyDelayMs ?? 120;
      (scenario.onUserMessage?.(wire) ?? []).forEach((frame, i) => {
        if (i === 0)
          push(frame); // the echo is immediate
        else setTimeout(() => push(frame), i * step);
      });
      return new Response(
        JSON.stringify({ accepted: [{ id: wire.id, isNew: true }] }),
        { status: 202, headers: { "content-type": "application/json" } },
      );
    }

    if (options.voice && url.startsWith(`${API_BASE}/transcribe`)) {
      const body = init?.body as Blob | undefined;
      const type =
        (init?.headers as Record<string, string> | undefined)?.[
          "Content-Type"
        ] ?? "";
      transcribed.push({ url, type, size: body?.size ?? 0 });
      const answer = options.voice.transcribe?.(transcribed.length);
      if (answer) return answer;
      const durationMs = Number(new URL(url).searchParams.get("durationMs"));
      const transcript = "hello from the microphone";
      return Response.json(
        {
          transcript,
          attachment: {
            kind: "audio",
            url: `/api/assets/voice-${transcribed.length}.webm`,
            filename: "voice-message.webm",
            mimeType: type,
            durationMs,
            transcript,
          },
        },
        { status: 201 },
      );
    }

    if (options.call && url === `${API_BASE}/call/modes`) {
      return Response.json({ modes: options.call.modes });
    }

    // The Approvals screen; a scenario without it is an older server.
    if (url.startsWith(`${API_BASE}/actions`)) {
      if (!approvals) return new Response("not found", { status: 404 });
      const path = new URL(url).pathname;
      if (path === "/api/actions/rules")
        return Response.json({ rules: approvals.rules });
      if (path === "/api/actions")
        return Response.json({ actions: approvals.actions });
      if (path.startsWith("/api/actions/rules/") && init?.method === "DELETE") {
        const ruleId = decodeURIComponent(path.split("/")[4] ?? "");
        removedRules.push(ruleId);
        approvals.rules = approvals.rules.filter((r) => r.ruleId !== ruleId);
        return Response.json({ ok: true });
      }
    }

    // The drawer's plugin panels; a scenario without any is an older
    // server, which has no such route.
    if (url === `${API_BASE}/sidebar`) {
      return scenario.sidebar
        ? Response.json(scenario.sidebar)
        : new Response("not found", { status: 404 });
    }

    // Several servers: the list, and each one's health.
    const servers = options.servers;
    if (servers && url === `${API_BASE}/servers`) {
      return Response.json({ node: servers.node, servers: servers.origins });
    }
    if (servers && url.endsWith("/api/health")) {
      const origin = url.replace(/\/api\/health$/, "");
      const node =
        origin === API_BASE.replace(/\/api$/, "")
          ? servers.node
          : servers.nodes[origin];
      if (!node || servers.down?.includes(origin)) {
        return new Response("down", { status: 503 });
      }
      return Response.json({ status: "ok", node, capabilities: [] });
    }

    // An attachment's body, when the scenario declares one. Must come before
    // the catch-all: a document answered with `{}` renders as the literal text
    // "{}" in the reader, which looks like a bug in the reader.
    const doc = Object.entries(scenario.documents ?? {}).find(([suffix]) =>
      url.includes(suffix),
    );
    if (doc) {
      return new Response(doc[1], {
        status: 200,
        headers: { "content-type": "text/markdown" },
      });
    }

    // Anything else the app pokes at answers empty rather than exploding — a
    // scenario shouldn't have to enumerate endpoints it isn't exercising.
    return new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  return {
    posted,
    removedRules,
    openedUrls,
    transcribed,
    push,
    isStreamOpen: () => handlers !== null,
    goOffline: () => {
      offline = true;
      const dropped = handlers;
      handlers = null;
      dropped?.onError(new Error("scenario: connection dropped"));
    },
    goOnline: () => {
      offline = false;
    },
    advanceTime: async (ms) => {
      if (!clock)
        throw new Error(
          "advanceTime needs mountScenario(…, { testClock: true })",
        );
      await Effect.runPromise(
        TestClock.adjust(ms).pipe(Effect.provideContext(clock)),
      );
    },
    restore: () => {
      setPlatformOptionsForTesting(null);
      globalThis.fetch = realFetch;
      handlers = null;
    },
  };
}
