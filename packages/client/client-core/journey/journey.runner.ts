/**
 * Model-based testing of the chat journey (`client/client-core/journey/journey.machine.ts`).
 *
 * `runJourney()` walks every simple path through the model with @xstate/test
 * and replays each one against a real client mounted on the fake-server
 * harness: the model says what should be on screen after every step, the
 * client's assertions check it. Both clients call it with their own mount and
 * UI drivers; the server side of every event is shared here, so Web and iOS
 * Native face exactly the same server.
 *
 * Test-only: imported by the clients' test files, never by app code.
 */
import * as fc from "fast-check";
import { assertTestCoverage, testPaths, type TestPathsResult } from "@xstate/test";
import { initialTransition, transition } from "xstate";
import { getPathsFromEvents } from "xstate/graph";

import { uuidv7 } from "@laika/shared/uuid-v7";
import { liveMessage, type Scenario, type WireEvent } from "../scenarios";
import {
  createChatJourneyMachine,
  type ChatJourneyEventType,
  type ChatJourneyLeafStatePath,
} from "./journey.machine";

export const journeyMachine = createChatJourneyMachine({
  context: {},
  actors: {},
  actions: {},
  guards: {},
  inputs: {},
  effects: {},
});

export const QUESTION = "Your alarm is going off. Stop it or snooze?";
export const OPTIONS = ["stop", "snooze"] as const;
/** The option the journey taps. */
export const TAPPED = "snooze";
/** The client machine's retry delay after a dropped connection (client/client-core/app/app.machine.ts). */
const RECONNECT_DELAY_MS = 5_000;

const ALL_EVENTS: readonly ChatJourneyEventType[] = [
  "ASSISTANT_ASKS",
  "USER_TAPS_OPTION",
  "USER_DISMISSES",
  "QUESTION_TIMES_OUT",
  "CONNECTION_DROPS",
  "RECONNECTS",
];

/**
 * The fake server's half of the journey: it asks, times questions out, and
 * — like the real conversation gate (packages/server/gate/gate.machine.ts) —
 * treats a user message sent while a question is open as its answer.
 */
export class JourneyServer {
  private open: { id: string; actions: readonly string[] } | null = null;

  /** The question frame to push, and the question becomes open. */
  ask(): WireEvent {
    const question = liveMessage({ content: QUESTION, role: "assistant", actions: [...OPTIONS] });
    this.open = { id: question.id, actions: OPTIONS };
    return question;
  }

  /** The "no response" answer to the open question, if there is one. */
  timeOut(): WireEvent | null {
    if (!this.open) return null;
    const frame = this.selected(this.open.id, null);
    this.open = null;
    return frame;
  }

  /** What the server streams back for something the client POSTed. */
  onPost(wire: WireEvent): WireEvent[] {
    if (wire.type === "MessageActionSelectedEvent") {
      // The client's ✕: the server records it and broadcasts it.
      const messageId = (wire.data as { messageId?: string }).messageId;
      if (this.open?.id === messageId) this.open = null;
      return [wire];
    }
    if (wire.type !== "MessageCreatedEvent") return [];
    if (!this.open) return [wire];
    const content = String((wire.data as { content?: unknown }).content ?? "");
    const selected = this.open.actions.includes(content) ? content : null;
    const frame = this.selected(this.open.id, selected, wire.id);
    this.open = null;
    return [wire, frame];
  }

  /** A scenario whose server is this one. */
  scenario(): Scenario {
    return {
      id: "journey",
      title: "Chat journey (model-based)",
      description: "Driven step by step by client/client-core/journey/journey.machine.ts.",
      seed: [{ content: "set an alarm for 7am", role: "user" }],
      onUserMessage: (wire) => this.onPost(wire),
      replyDelayMs: 20,
    };
  }

  private selected(messageId: string, selected: string | null, causationId: string | null = null): WireEvent {
    return {
      id: uuidv7(),
      type: "MessageActionSelectedEvent",
      causationId,
      timestamp: Date.now(),
      source: "server",
      data: { messageId, selected },
    };
  }
}

/** What a client's harness must let the journey do to the world. */
export interface JourneyHarness {
  push(event: WireEvent): void;
  goOffline(): void;
  goOnline(): void;
  advanceTime(ms: number): Promise<void>;
}

/** What a client's UI must let the journey do as a person. */
export interface JourneyUi {
  tapOption(label: string): Promise<void>;
  dismiss(): Promise<void>;
}

export interface MountedJourney {
  readonly harness: JourneyHarness;
  readonly ui: JourneyUi;
  /** Resolves once the app is up, connected and showing the composer. */
  ready(): Promise<void>;
  /**
   * A cheap fingerprint of everything the assertions look at (screen text,
   * which controls exist, whether a stream is open). The runner waits for it
   * to stop changing before asserting.
   */
  observe(): string;
  unmount(): void;
}

/** How long the fingerprint must hold still to count as settled. */
const QUIET_MS = 60;
const SETTLE_TIMEOUT_MS = 3_000;

/**
 * Wait until `observe()` stops changing. Assertions must run on a settled
 * screen, not retry until they pass: retried, "the composer is there" passes
 * in the instant BEFORE the options bar renders, and the test proves nothing.
 */
export async function settle(observe: () => string): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  let last = observe();
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
    const now = observe();
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= QUIET_MS) {
      return;
    }
  }
  throw new Error(`the app never settled within ${SETTLE_TIMEOUT_MS}ms`);
}

/** One driver per model event: how that event happens to a real client. */
export function journeyDrivers(
  server: JourneyServer,
  { harness, ui }: MountedJourney,
): Record<ChatJourneyEventType, () => Promise<void>> {
  return {
    ASSISTANT_ASKS: async () => harness.push(server.ask()),
    QUESTION_TIMES_OUT: async () => {
      const frame = server.timeOut();
      if (frame) harness.push(frame);
    },
    CONNECTION_DROPS: async () => harness.goOffline(),
    RECONNECTS: async () => {
      harness.goOnline();
      await harness.advanceTime(RECONNECT_DELAY_MS);
    },
    USER_TAPS_OPTION: () => ui.tapOption(TAPPED),
    USER_DISMISSES: () => ui.dismiss(),
  };
}

/**
 * Event sequences that take every transition the model has (minus those
 * needing an unsupported event): for each reachable state, the shortest way
 * there, then each event it accepts. The stock generators miss most of this
 * model — "simple" paths never revisit a state, and nearly every transition
 * here (reconnect, answer, time-out) leads back to one.
 */
export function transitionSequences(
  supported: (type: ChatJourneyEventType) => boolean,
): ChatJourneyEventType[][] {
  const key = (s: { value: unknown }) => JSON.stringify(s.value);
  const [initial] = initialTransition(journeyMachine);
  const shortest = new Map<string, { snapshot: typeof initial; events: ChatJourneyEventType[] }>([
    [key(initial), { snapshot: initial, events: [] }],
  ]);
  const queue = [key(initial)];
  const sequences: ChatJourneyEventType[][] = [];
  while (queue.length > 0) {
    const { snapshot, events } = shortest.get(queue.shift()!)!;
    for (const type of ALL_EVENTS) {
      if (!supported(type) || !snapshot.can({ type } as never)) continue;
      sequences.push([...events, type]);
      const [next] = transition(journeyMachine, snapshot, { type } as never);
      if (!shortest.has(key(next))) {
        shortest.set(key(next), { snapshot: next, events: [...events, type] });
        queue.push(key(next));
      }
    }
  }
  return sequences;
}

export interface RunJourneyOptions {
  /** Mount a fresh client against `scenario` (one per path). */
  readonly mount: (scenario: Scenario) => Promise<MountedJourney>;
  /**
   * What must be on screen in each state. Runs once the screen has settled
   * (see `settle`), so it should check, not wait: a waiting assertion passes
   * on whatever transient frame happens to match.
   */
  readonly assertions: Record<ChatJourneyLeafStatePath, () => Promise<void>>;
  /**
   * Events this client cannot perform (yet). Paths needing them are not
   * generated, and the transitions they would cover are reported uncovered.
   */
  readonly unsupported?: readonly ChatJourneyEventType[];
}

/** Take every transition of the journey model against a client, one path each. */
export async function runJourney(
  options: RunJourneyOptions,
): Promise<TestPathsResult<any, any>> {
  const unsupported = new Set(options.unsupported ?? []);
  const sequences = transitionSequences((type) => !unsupported.has(type));
  return testPaths(journeyMachine, {
    pathGenerator: (logic, traversal) =>
      sequences.flatMap((events) =>
        getPathsFromEvents(logic as never, events.map((type) => ({ type })) as never, traversal as never),
      ),
    samples: 1,
    events: Object.fromEntries(
      ALL_EVENTS.map((type) => [
        type,
        {
          generate: fc.constant({}),
          when: ({ snapshot, event }: { snapshot: { can(e: unknown): boolean }; event: unknown }) =>
            !unsupported.has(type) && snapshot.can(event),
        },
      ]),
    ) as never,
    sut: {
      create: async () => {
        const server = new JourneyServer();
        const mounted = await options.mount(server.scenario());
        await mounted.ready();
        const drivers = journeyDrivers(server, mounted);
        return {
          send: (event: { type: string }) => drivers[event.type as ChatJourneyEventType](),
          settle: () => settle(mounted.observe),
          dispose: () => mounted.unmount(),
        };
      },
    },
    states: Object.fromEntries(
      Object.entries(options.assertions).map(([state, check]) => [state, () => check()]),
    ),
  });
}

export { assertTestCoverage };
