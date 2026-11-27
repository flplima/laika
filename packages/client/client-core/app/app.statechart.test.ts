/**
 * The client app machine against the statechart runtime: the typed specs
 * validate against `JsonMachineSchema`, and a recorded app session replays
 * through the pure machine with no divergence. Lives in @laika/client because
 * it needs the app and journey machines; the runtime-only tests stay in
 * `@laika/shared/statecharts/statechart.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { compileJsonMachine } from "@laika/shared/statecharts/statechart.schema";
import {
  recordTransitions,
  replay,
  type TransitionRecord,
} from "@laika/shared/statecharts/statechart.recording";
import { appMachine, clientLayer, startAppActor } from "../app-machine";
import type { EventStreamHandlers } from "../server-events";
import type { ILocalDatabaseAdapter, Message } from "../message";
import { appMachineSpec, appMachineVersion } from "./app.machine";
import {
  chatJourneyMachineSpec,
  chatJourneyMachineVersion,
} from "../journey/journey.machine";

test("typed appMachineSpec and chatJourneyMachineSpec validate against JsonMachineSchema with deterministic versions", () => {
  const compiledApp = compileJsonMachine(
    appMachineSpec,
    "packages/client/client-core/app/app.machine.ts",
  );
  assert.equal(compiledApp.version, appMachineVersion);
  assert.equal(compiledApp.name, "app");

  const compiledJourney = compileJsonMachine(
    chatJourneyMachineSpec,
    "packages/client/client-core/journey/journey.machine.ts",
  );
  assert.equal(compiledJourney.version, chatJourneyMachineVersion);
  assert.equal(compiledJourney.name, "chatJourney");

  // Verify explicit substates on appMachineSpec: catchingUp, live, resettingDatabase
  const stateIds = new Set(compiledApp.states.map((s) => s.id));
  assert.ok(stateIds.has("catchingUp"));
  assert.ok(stateIds.has("live"));
  assert.ok(stateIds.has("resettingDatabase"));
});

class MemoryDb implements ILocalDatabaseAdapter {
  messages: Message[] = [];
  async initialize() {}
  async createMessage(type: string, content: string, role: string) {
    return this.createMessageWithId(
      `m${this.messages.length}`,
      type,
      content,
      role,
      new Date(0).toISOString(),
    );
  }
  async createMessageWithId(
    id: string,
    type: string,
    content: string,
    role: string,
    createdAt: string,
    metadata?: string,
  ) {
    const m = { id, type, content, role, createdAt, metadata };
    this.messages = [...this.messages.filter((x) => x.id !== id), m];
    return m;
  }
  async getAllMessages() {
    return [...this.messages];
  }
  async getRecentMessages() {
    return [...this.messages];
  }
  async getMaxMessageId() {
    return this.messages.at(-1)?.id ?? null;
  }
  async resetDatabase() {
    this.messages = [];
  }
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test("a recorded app session replays through the pure machine with no divergence", async () => {
  let handlers: EventStreamHandlers | null = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("{}", { status: 200 })) as typeof fetch;
  const records: TransitionRecord[] = [];
  const { actor, stop } = startAppActor(
    clientLayer({
      database: new MemoryDb(),
      serverEvents: {
        apiBaseUrl: "http://test/api",
        getClientId: () => "c1",
        cursor: { get: () => null, set: () => {} },
        openStream: (_url, h) => {
          handlers = h;
          return { close() {} };
        },
      },
    }),
  );
  try {
    recordTransitions(actor, {
      machine: "app",
      version: appMachineVersion,
      onRecord: (r) => records.push(r),
    });
    await settle();
    handlers!.onOpen();
    await settle();
    actor.send({ type: "DRAFT_CHANGED", data: { value: "what's up" } });
    actor.send({ type: "DRAFT_SUBMITTED", data: {} });
    handlers!.onEvent(
      "event",
      JSON.stringify({
        id: "m-1",
        type: "MessageCreatedEvent",
        causationId: null,
        timestamp: 1,
        source: "client",
        data: { content: "what's up", role: "user", type: "text" },
      }),
    );
    await settle();
    handlers!.onError(new Error("drop"));
    await settle();
  } finally {
    stop();
    globalThis.fetch = realFetch;
  }

  const states = records.map((r) => JSON.stringify(r.to));
  assert.ok(
    states.includes(JSON.stringify({ online: { connected: "catchingUp" } })),
    `never connected: ${states.join(" → ")}`,
  );
  assert.equal(records.at(-1)!.to, "disconnected");
  assert.ok(!JSON.stringify(records).includes("what's up"));

  const result = replay(appMachine, records, appMachineVersion);
  assert.equal(result.versionMismatch, null);
  assert.equal(
    result.divergence,
    null,
    `diverged at ${JSON.stringify(result.divergence)}`,
  );
  assert.ok(result.ok);
  assert.equal(result.steps.length, records.length);

  const tampered = records.map((r, i) =>
    i === 2 ? { ...r, to: "disconnected" } : r,
  );
  const bad = replay(appMachine, tampered, appMachineVersion);
  assert.equal(bad.ok, false);
  assert.equal(bad.divergence!.seq, records[2]!.seq);
});
