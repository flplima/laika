/**
 * A finished thread's report to the main chat (plugins.dispatcher.ts): with
 * next steps it is a card with one button per step (`threadNext`); without,
 * it is the plain reply it always was.
 */
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MessageCreatedEvent,
  ThreadCompletedEvent,
  type MessageCreatedData,
  type ThreadCompletedData,
} from "@laika/shared/events";
import { Actions } from "../actions/actions.service";
import { Agent } from "../core/agent.service";
import { Assets } from "../core/assets.service";
import { Memory } from "../core/memory.service";
import { Thinking } from "../core/thinking.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { MessagesRead } from "../projections/messages.read";
import { TestConfigLayer } from "../tests/test-runtime";
import { Threads, type ThreadView } from "../threads/threads.service";
import { FallbackResponderLive } from "./plugins.dispatcher";
import { SkillRegistry } from "./plugins.registry";

const view = {
  id: "t1",
  name: "nas-compare",
  title: "Compare NAS options",
  state: "completed",
  run: 0,
  mainRuns: [0],
} as unknown as ThreadView;

const report = async (data: ThreadCompletedData) => {
  const db = path.join(os.tmpdir(), `laika-next-${Date.now()}-${Math.random()}.sqlite`);
  const goals: string[] = [];
  const Deps = Layer.mergeAll(
    Layer.succeed(Actions)({ get: () => undefined } as unknown as typeof Actions.Service),
    Layer.succeed(Threads)({
      get: (id: string) => (id === "t1" ? view : null),
      list: () => [view],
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
      recent: () => Effect.succeed([{ id: "u1", role: "user", content: "compare NAS options" }]),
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
      run: (opts: { goal: string }) =>
        Effect.sync(() => {
          goals.push(opts.goal);
          return { answer: "The DS224+ fits best.", steps: [], stopReason: "completed" as const };
        }),
    } as unknown as typeof Agent.Service),
  );
  const TestLayer = FallbackResponderLive.pipe(
    Layer.provideMerge(Deps),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: db, AI_PROVIDER: "fake" })),
  );
  const posted = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.sleep("30 millis");
      const events = yield* Events;
      yield* events.emit({ type: ThreadCompletedEvent.type, data });
      yield* Effect.sleep("120 millis");
      const log = yield* EventLog;
      const all = yield* Effect.orDie(log.all());
      return all.filter((e) => e.type === MessageCreatedEvent.type) as Array<
        ServerEvent<MessageCreatedData>
      >;
    }).pipe(Effect.scoped, Effect.provide(TestLayer)) as Effect.Effect<
      Array<ServerEvent<MessageCreatedData>>
    >,
  ).finally(() => {
    for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
  });
  return { posted, goals };
};

describe("a finished thread's report", () => {
  it("is a card with a button per next step", async () => {
    const { posted, goals } = await report({
      threadId: "t1",
      answer: "DS224+ wins on price and noise.",
      stopReason: "completed",
      run: 0,
      nextSteps: ["Compare prices", "Order it"],
    });
    expect(goals[0]).toContain("It offers next steps, shown to the user as buttons");
    expect(goals[0]).toContain("Compare prices / Order it");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.data).toMatchObject({
      content: "The DS224+ fits best.",
      role: "assistant",
      metadata: {
        threadId: "t1",
        card: {
          title: "#nas-compare",
          icon: "🧵",
          subtitle: "Compare NAS options",
          body: [{ kind: "text", markdown: "The DS224+ fits best." }],
        },
      },
      prompt: {
        kind: "threadNext",
        buttons: [
          { id: "0", label: "Compare prices" },
          { id: "1", label: "Order it" },
        ],
        match: "exact",
        capturesComposer: false,
        answerableAfterReload: true,
        closedByOtherMessages: false,
        firstAnswerWins: true,
        pushCategory: null,
        timeoutMs: 7 * 24 * 3_600_000,
      },
    });
    expect(posted[0]!.data.prompt?.input).toBeUndefined();
  });

  it("without next steps is the plain reply, as before", async () => {
    const { posted, goals } = await report({
      threadId: "t1",
      answer: "DS224+ wins.",
      stopReason: "completed",
      run: 0,
    });
    expect(goals[0]).not.toContain("next steps");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.data).toEqual({
      content: "The DS224+ fits best.",
      role: "assistant",
      type: "text",
      metadata: null,
    });
  });
});
