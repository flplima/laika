/**
 * The main agent and approvals (plugins.dispatcher.ts): its tool calls are
 * made as origin `chat`, and when a call it parked ran after the user's
 * Approve it runs one turn with the result. A call parked by anything else
 * gets no turn (the actions service posts one line instead).
 */
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ActionFinishedEvent, IntentionUnknownEvent } from "@laika/shared/events";
import { ToolOrigin, type ActionOrigin } from "../actions/actions.gate";
import { Actions } from "../actions/actions.service";
import type { ActionRecord } from "../actions/actions.types";
import { Agent, type AgentRunOptions } from "../core/agent.service";
import { Assets } from "../core/assets.service";
import { Memory } from "../core/memory.service";
import { Thinking } from "../core/thinking.service";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { MessagesRead } from "../projections/messages.read";
import { TestConfigLayer } from "../tests/test-runtime";
import { Threads } from "../threads/threads.service";
import { FallbackResponderLive } from "./plugins.dispatcher";
import { SkillRegistry } from "./plugins.registry";

const record = (id: string, origin: ActionOrigin): ActionRecord =>
  ({ id, title: "delete_note", origin, status: "finished" }) as unknown as ActionRecord;

const run = async (body: (events: typeof Events.Service) => Effect.Effect<void, unknown>) => {
  const db = path.join(os.tmpdir(), `laika-approvals-${Date.now()}-${Math.random()}.sqlite`);
  const runs: Array<{ goal: string; origin: ActionOrigin }> = [];
  const actions = new Map<string, ActionRecord>([
    ["a-chat", record("a-chat", { kind: "chat" })],
    ["a-thread", record("a-thread", { kind: "thread", threadId: "t1" })],
  ]);
  const Deps = Layer.mergeAll(
    Layer.succeed(Actions)({ get: (id: string) => actions.get(id) } as unknown as typeof Actions.Service),
    Layer.succeed(Threads)({
      get: () => null,
      list: () => [],
      toolNames: [],
      interruptedAtBoot: [],
    } as unknown as typeof Threads.Service),
    Layer.succeed(SkillRegistry)({
      docs: [],
      rankDocs: () => Effect.succeed([]),
      searchDocs: () => () => Promise.resolve([]),
      pluginTools: [],
      buildBaseContext: () => ({}),
    } as unknown as typeof SkillRegistry.Service),
    Layer.succeed(MessagesRead)({
      recent: () => Effect.succeed([{ id: "u1", role: "user", content: "delete my note" }]),
    } as unknown as typeof MessagesRead.Service),
    Layer.succeed(Memory)({ recall: () => Effect.succeed([]) } as unknown as typeof Memory.Service),
    Layer.succeed(Assets)({} as unknown as typeof Assets.Service),
    Layer.succeed(Thinking)({
      set: () => Effect.void,
      begin: () => Effect.void,
      clear: () => Effect.void,
      writer: Effect.succeed({ push: () => {}, close: Effect.void }),
    } as unknown as typeof Thinking.Service),
    Layer.succeed(Agent)({
      run: (opts: AgentRunOptions) =>
        Effect.gen(function* () {
          runs.push({ goal: opts.goal, origin: yield* ToolOrigin });
          return { answer: "ok", steps: [], stopReason: "completed" as const };
        }),
    } as unknown as typeof Agent.Service),
  );
  const TestLayer = FallbackResponderLive.pipe(
    Layer.provideMerge(Deps),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: db, AI_PROVIDER: "fake" })),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.sleep("30 millis");
      yield* body(yield* Events);
      yield* Effect.sleep("120 millis");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)) as Effect.Effect<void>,
  ).finally(() => {
    for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
  });
  return runs;
};

describe("the main agent and approvals", () => {
  it("calls its tools as origin chat", async () => {
    const runs = await run((events) =>
      Effect.asVoid(events.emit({ type: IntentionUnknownEvent.type, data: { messageId: "u1", topCandidates: [] } })),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]!.origin).toEqual({ kind: "chat" });
  });

  it("runs one turn with the result of its own call the user approved", async () => {
    const runs = await run((events) =>
      Effect.asVoid(
        events.emit({
          type: ActionFinishedEvent.type,
          data: { actionId: "a-chat", tool: "notes__delete_note", outcome: "ok", result: "deleted 42" },
        }),
      ),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]!.goal).toContain("the user approved delete_note, and it ran. Its result:\ndeleted 42");
  });

  it("no turn for another origin's call, or an unknown end", async () => {
    const runs = await run((events) =>
      Effect.gen(function* () {
        yield* events.emit({
          type: ActionFinishedEvent.type,
          data: { actionId: "a-thread", tool: "notes__delete_note", outcome: "ok", result: "x" },
        });
        yield* events.emit({
          type: ActionFinishedEvent.type,
          data: { actionId: "a-chat", tool: "notes__delete_note", outcome: "unknown" },
        });
      }),
    );
    expect(runs).toHaveLength(0);
  });
});

