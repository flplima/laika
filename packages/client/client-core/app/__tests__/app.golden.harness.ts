/**
 * Test-only: drives the XState app actor (`startAppActor`) through a list of
 * steps on fake services, for `app.golden.test.ts`. A UI step is a view
 * Message, sent as the event it maps to (`messageToAppEvent`).
 *
 * The actor gets fake services (a memory database and a scripted server
 * behind the real `ServerEventsConnection`). After each step it settles and
 * `snapshot()` reads its `Model` and what it did to its fakes (posts, opened
 * streams, stored rows).
 *
 * Time is vitest's fake `setTimeout` and `Date`: the machine's delayed sends
 * run on it, so a `tick` fires them (see `TICK_MS`).
 *
 * Generated ids differ from run to run: `canonicalIds` names each id by the
 * order it first appeared in the actor's history, which keeps identity
 * across steps (the draft id IS the pending id IS the posted id) while
 * ignoring the bits.
 */

import type { CallInvite } from "@laika/shared/call";
import { vi } from "vitest";
import { Effect, Layer } from "effect";

import { uuidv7 } from "@laika/shared/uuid-v7";
import type {
  Message as ViewMessage,
  Model,
} from "../../../view/chat.model";
import {
  previewAppEvent,
  startAppActor,
  type AppActorHandle,
} from "../../app-machine";
import type {
  ILocalDatabaseAdapter,
  Message as StoredMessage,
} from "../../message";
import {
  scenarioId,
  scenarioTimestamp,
  wireMessage,
  type Scenario,
  type WireEvent,
} from "../../scenarios";
import type { EventStreamHandlers } from "../../server-events";
import type { ClassifyResult } from "../../services/chat-data.schema";
import type { ClientServices } from "../../services/client.layer";
import { LocalDatabase } from "../../services/local-database.service";
import {
  ServerEvents,
  approvalsOf,
  type OutgoingMessage,
} from "../../services/server-events.service";
import { messageToAppEvent } from "../app.events";
import { toChatModel } from "../app.selectors";

export const API_BASE = "https://parity.laika.test/api";

/** The classifier's fixed answers: a match, a weak match, nothing. */
export const REMINDER_CANDIDATE = {
  id: "reminders.create",
  skill: "reminders",
  handler: "create",
  score: 0.92,
  emoji: "⏰",
} as const;
export const WEATHER_CANDIDATE = {
  id: "weather.now",
  skill: "weather",
  handler: "now",
  score: 0.31,
  emoji: "🌦️",
} as const;

const classify = (text: string): ClassifyResult => ({
  available: true,
  threshold: 0.5,
  text,
  candidates: /remind/i.test(text)
    ? [REMINDER_CANDIDATE, WEATHER_CANDIDATE]
    : /weather|rain/i.test(text)
      ? [WEATHER_CANDIDATE]
      : [],
});

/** Switches a step can flip on the fake services. */
export interface Faults {
  /** The stream errors as it opens, and posts fail. */
  offline: boolean;
  failLoad: boolean;
  failSave: boolean;
  failPost: boolean;
  failReset: boolean;
}

interface Connection {
  readonly url: string;
  readonly handlers: EventStreamHandlers;
  open: boolean;
}

/** One runtime's fake world. */
export class Fakes {
  readonly rows = new Map<string, StoredMessage>();
  readonly faults: Faults = {
    offline: false,
    failLoad: false,
    failSave: false,
    failPost: false,
    failReset: false,
  };
  readonly connections: Connection[] = [];
  readonly posts: unknown[] = [];
  /** Frames the server will send in reply to posts (`replies` step). */
  readonly replies: WireEvent[] = [];
  cursor: string | null = null;
  /** Bumped on every write, so `settle` sees activity. */
  version = 0;

  constructor(
    private readonly scenario: Scenario,
    /** Replaces some of the fake server's calls (a slow fake, say). */
    private readonly server: (
      fake: ServerEvents["Service"],
    ) => Partial<ServerEvents["Service"]> = () => ({}),
  ) {}

  seed(rows: ReadonlyArray<StoredMessage>, cursor: string | null): void {
    for (const r of rows) this.rows.set(r.id, r);
    this.cursor = cursor;
  }

  private sorted(): StoredMessage[] {
    return [...this.rows.values()].sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt < b.createdAt
          ? -1
          : 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
    );
  }

  readonly adapter: ILocalDatabaseAdapter = {
    initialize: async () => {},
    createMessage: async () => {
      throw new Error("unused");
    },
    createMessageWithId: async (
      id,
      type,
      content,
      role,
      createdAt,
      metadata,
    ) => {
      if (this.faults.failSave) throw new Error("save failed");
      const row: StoredMessage = {
        id,
        type,
        content,
        role,
        createdAt,
        ...(metadata !== undefined ? { metadata } : {}),
      };
      this.rows.set(id, row);
      this.version++;
      return row;
    },
    getAllMessages: async () => this.sorted(),
    getRecentMessages: async (limit = 25) => {
      if (this.faults.failLoad) throw new Error("load failed");
      return this.sorted().reverse().slice(0, limit);
    },
    getOlderMessages: async (beforeId, limit = 25) =>
      this.sorted()
        .filter((m) => m.id < beforeId)
        .reverse()
        .slice(0, limit),
    getMaxMessageId: async () => {
      if (this.faults.failLoad) throw new Error("load failed");
      return this.sorted().at(-1)?.id ?? null;
    },
    resetDatabase: async () => {
      if (this.faults.failReset) throw new Error("reset failed");
      this.rows.clear();
      this.version++;
    },
  };

  private record(entry: unknown): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      if (this.faults.offline || this.faults.failPost) {
        return Effect.fail(new Error("POST failed"));
      }
      this.posts.push(entry);
      this.version++;
      return Effect.void;
    });
  }

  layer(): Layer.Layer<ClientServices> {
    const real = Effect.runSync(
      ServerEvents.use((s) => Effect.succeed(s)).pipe(
        Effect.provide(
          ServerEvents.layer({
            apiBaseUrl: API_BASE,
            getClientId: () => "parity-client",
            cursor: {
              get: () => this.cursor,
              set: (id) => {
                this.cursor = id;
              },
            },
            openStream: (url, handlers) => {
              const connection: Connection = { url, handlers, open: true };
              this.connections.push(connection);
              this.version++;
              if (this.faults.offline || this.scenario.failStream) {
                connection.open = false;
                void Promise.resolve().then(() =>
                  handlers.onError(new Error("stream unavailable")),
                );
              }
              return {
                close: () => {
                  connection.open = false;
                  this.version++;
                },
              };
            },
          }),
        ),
      ),
    );
    const service: ServerEvents["Service"] = {
      ...real,
      postMessage: (message: OutgoingMessage) =>
        this.record({ kind: "message", ...message }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              const wire: WireEvent = {
                id: message.messageId,
                type: "MessageCreatedEvent",
                causationId: message.causationId,
                timestamp: Date.now(),
                source: "client",
                data: {
                  content: message.secret ? "******" : message.content,
                  role: "user",
                  type: message.secret ? "secret" : "text",
                },
              };
              this.replies.push(
                ...(this.scenario.onUserMessage?.(wire) ?? [wire]),
              );
            }),
          ),
        ),
      postCancellation: (messageId) =>
        this.record({ kind: "cancellation", messageId }),
      // An answer by name: the server sends it back as it stored it.
      postSelection: (answer) =>
        this.record({ kind: "selection", ...answer }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              this.replies.push({
                id: `${answer.messageId}-answer`,
                type: "MessageActionSelectedEvent",
                causationId: answer.messageId,
                timestamp: Date.now(),
                source: "client",
                data: { ...answer },
              });
            }),
          ),
        ),
      postThreadCancel: (threadId) =>
        this.record({ kind: "threadCancel", threadId }),
      postFollowupCancel: (followupId) =>
        this.record({ kind: "followupCancel", followupId }),
      // A follow-up to a thread: the server sends it back as it stored it.
      postThreadMessage: (message) =>
        this.record({ kind: "threadMessage", ...message }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              this.replies.push({
                id: message.messageId,
                type: "ThreadMessageSentEvent",
                causationId: null,
                timestamp: Date.now(),
                source: "client",
                data: { threadId: message.threadId, content: message.content },
              });
            }),
          ),
        ),
      classifyDraft: (text) => Effect.succeed(classify(text)),
      fetchSidebarPanels: () =>
        Effect.succeed(this.scenario.sidebar?.panels ?? []),
      // Not recorded, as the panels: the fake answers what the scenario says.
      fetchApprovals: () => {
        const a = this.scenario.approvals;
        return Effect.succeed(a ? approvalsOf({ rules: a.rules }, { actions: a.actions }) : null);
      },
      removeApprovalRule: (ruleId) =>
        this.record({ kind: "approvalRuleRemove", ruleId }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      fetchDocument: (url) => {
        const doc = Object.entries(this.scenario.documents ?? {}).find(
          ([suffix]) => url.endsWith(suffix),
        );
        return doc
          ? Effect.succeed(doc[1])
          : Effect.fail(new Error("HTTP 404"));
      },
    };
    return Layer.mergeAll(
      LocalDatabase.layer(this.adapter),
      Layer.succeed(ServerEvents, { ...service, ...this.server(service) }),
    );
  }

  /** The stream the client is listening to, if any. */
  live(): Connection | undefined {
    const last = this.connections.at(-1);
    return last?.open ? last : undefined;
  }

  /** What the client did to its world, for comparison. */
  world() {
    return {
      posts: this.posts,
      opened: this.connections.map((c) => c.url),
      listening: this.live() !== undefined,
      rows: this.sorted(),
      cursor: this.cursor,
    };
  }
}

/** The seed rows a scenario starts from, as `mount-scenario.ts` stores them. */
export const seedRows = (scenario: Scenario): StoredMessage[] =>
  (scenario.seed ?? []).map((m, i) => ({
    id: scenarioId(i + 1),
    type: m.type ?? "text",
    content: m.content,
    role: m.role,
    createdAt: new Date(scenarioTimestamp(i + 1)).toISOString(),
    ...(m.metadata ? { metadata: JSON.stringify(m.metadata) } : {}),
  }));

export type Step =
  /** A view Message (UI, platform); XState gets its event. */
  | { readonly kind: "msg"; readonly msg: ViewMessage }
  /** The server opens the pending stream. */
  | { readonly kind: "open" }
  /** The server sends one SSE frame (`event`, `replay`, `live`). */
  | { readonly kind: "frame"; readonly name: string; readonly payload: unknown }
  /** The server sends what it owes in reply to posts. */
  | { readonly kind: "replies" }
  /** The stream breaks. */
  | { readonly kind: "drop" }
  | { readonly kind: "tick"; readonly ms: number }
  | { readonly kind: "faults"; readonly faults: Partial<Faults> };

export const msg = (m: ViewMessage): Step => ({ kind: "msg", msg: m });
export const frame = (event: WireEvent): Step => ({
  kind: "frame",
  name: "event",
  payload: event,
});
export const replayStarted = (total: number): Step => ({
  kind: "frame",
  name: "replay",
  payload: { total },
});
export const goneLive: Step = {
  kind: "frame",
  name: "live",
  payload: { at: scenarioTimestamp(9999) },
};

/** `n` backlog messages, as `mount-scenario.ts` replays them. */
export const backlog = (n: number, from = 1000): Step[] =>
  Array.from({ length: n }, (_, i) =>
    frame(
      wireMessage(from + i, {
        content: `backlog message ${i + 1}`,
        role: i % 2 === 0 ? "user" : "assistant",
      }),
    ),
  );

export const describeStep = (step: Step): string => {
  switch (step.kind) {
    case "msg":
      return `msg ${JSON.stringify(step.msg).slice(0, 120)}`;
    case "frame":
      return `frame ${step.name} ${JSON.stringify(step.payload).slice(0, 100)}`;
    case "tick":
      return `tick ${step.ms}ms`;
    case "faults":
      return `faults ${JSON.stringify(step.faults)}`;
    default:
      return step.kind;
  }
};

const UUID_V7 =
  /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

/**
 * `value` with every UUIDv7 replaced by `#n`, n counting first appearances in
 * `names` (one per runtime, kept for the whole run). Keys are walked sorted,
 * so the numbering does not depend on how each runtime ordered its fields.
 */
export const canonicalIds = (
  value: unknown,
  names: Map<string, string>,
): unknown => {
  if (typeof value === "string") {
    return value.replace(UUID_V7, (id) => {
      let name = names.get(id);
      if (!name) {
        name = `#${names.size}`;
        names.set(id, name);
      }
      return name;
    });
  }
  if (Array.isArray(value)) return value.map((v) => canonicalIds(v, names));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalIds((value as Record<string, unknown>)[key], names);
    }
    return out;
  }
  return value;
};

/** One turn of the real event loop: Effect's scheduler runs on `setImmediate`. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Every timer, and every `tick`, is a whole number of seconds. Time moves one
 * second at a time and the runtime settles in between, so a timer that starts
 * another (a connect timeout, then the reconnect delay) starts it at the same
 * instant whether the runtime starts it inside the timer callback (the old MVU runtime)
 * or a moment later from its mailbox (the actor).
 */
export const TICK_MS = 1000;

export interface Driver {
  readonly fakes: Fakes;
  apply(step: Step): Promise<void>;
  /** The actor's `Model` and what it did to its fakes, ids canonicalised. */
  snapshot(): unknown;
  /** The `Model`, raw. */
  model(): Model;
  /** The `Model` `message` would lead to, computed and nothing run. */
  preview(message: ViewMessage): Model;
  dispose(): Promise<void>;
}

/** Start the actor on fresh fakes for `scenario`, and let it settle. */
export const startDriver = async (
  scenario: Scenario,
  options: {
    readonly server?: (
      fake: ServerEvents["Service"],
    ) => Partial<ServerEvents["Service"]>;
  } = {},
): Promise<Driver> => {
  const fakes = new Fakes(scenario, options.server);
  const rows = seedRows(scenario);
  fakes.seed(rows, rows.at(-1)?.id ?? null);

  const handle: AppActorHandle = startAppActor(fakes.layer());
  const runtime = {
    model: () => toChatModel(handle.actor.getSnapshot()) as Model,
    state: () => handle.actor.getSnapshot(),
    send: (message: ViewMessage) =>
      handle.actor.send(messageToAppEvent(message) as never),
    dispose: () => handle.stop(),
  };
  const names = new Map<string, string>();

  // Done when neither the actor nor its fakes changed for a few turns.
  const settle = async () => {
    let last: unknown[] = [];
    let quiet = 0;
    for (let i = 0; i < 5000 && quiet < 6; i++) {
      await nextTurn();
      const now = [runtime.state(), fakes.version];
      quiet = now.every((v, k) => v === last[k]) ? quiet + 1 : 0;
      last = now;
    }
  };

  const apply = async (step: Step) => {
    switch (step.kind) {
      case "msg":
        runtime.send(step.msg);
        break;
      case "open":
        fakes.live()?.handlers.onOpen();
        break;
      case "frame":
        fakes.live()?.handlers.onEvent(step.name, JSON.stringify(step.payload));
        break;
      case "replies": {
        const owed = fakes.replies.splice(0);
        const connection = fakes.live();
        for (const event of owed) {
          connection?.handlers.onEvent("event", JSON.stringify(event));
        }
        break;
      }
      case "drop":
        fakes.live()?.handlers.onError(new Error("dropped"));
        break;
      case "tick":
        if (step.ms % TICK_MS !== 0) {
          throw new Error(`tick ${step.ms}ms is not whole seconds`);
        }
        for (let t = 0; t < step.ms; t += TICK_MS) {
          vi.advanceTimersByTime(TICK_MS);
          await settle();
        }
        break;
      case "faults":
        Object.assign(fakes.faults, step.faults);
        break;
    }
    await settle();
  };

  await settle();

  return {
    fakes,
    apply,
    snapshot: () =>
      canonicalIds({ model: runtime.model(), world: fakes.world() }, names),
    model: () => runtime.model(),
    preview: (message) =>
      toChatModel(
        previewAppEvent(
          handle.actor.getSnapshot(),
          messageToAppEvent(message),
        ),
      ) as Model,
    dispose: async () => {
      runtime.dispose();
      await nextTurn();
      await nextTurn();
    },
  };
};

/** A live assistant message, minted now (it postdates the catch-up). */
export const liveAssistant = (
  content: string,
  extra: {
    readonly actions?: string[];
    readonly type?: string;
    readonly metadata?: Record<string, unknown>;
    readonly callInvite?: CallInvite;
  } = {},
): WireEvent => ({
  ...wireMessage(0, { content, role: "assistant", ...extra }),
  id: uuidv7(),
  timestamp: Date.now(),
});
