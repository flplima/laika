/**
 * A thread asks the user and waits: `ask_user` ends the run (`needs_input`),
 * the question is a card in the main chat, and the answer (a button, typed
 * text, a message in the thread's sheet, or the expiry) resumes the thread.
 * A tool call parked for approval waits the same way. Across a restart and
 * across two servers.
 */
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ActionRequestedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  ThreadFollowupFiredEvent,
  ThreadInputRequestedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  type MessageCreatedData,
  type ThreadInputRequestedData,
  type ThreadMessageSentData,
  type ThreadResumedData,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { Agent, type AgentResult, type AgentRunOptions } from "../core/agent.service";
import { isEndRun, runToolCall } from "../core/agent.tool";
import { Assets } from "../core/assets.service";
import { LanguageModel } from "../core/language-model.service";
import { Mcp } from "../core/mcp.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { ActionsLive } from "../actions/actions.service";
import { registerPlugin } from "../plugins/make-plugin";
import { collectPluginTools, collectRegisteredTools } from "../plugins/plugin-tools";
import type { HandlerContextBase } from "../plugins/plugins.context";
import { SkillRegistry } from "../plugins/plugins.registry";
import { TestConfigLayer } from "../tests/test-runtime";
import { tmpDir } from "../tests/state-harness";
import { ThreadsHandle } from "./threads.handle";
import { threadConversation, Threads } from "./threads.service";
import {
  ThreadCancelledEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
} from "@laika/shared/events";

// ── A plugin with one tool that asks for approval ─────────────────────────
const ran: string[] = [];
const plugin = registerPlugin(
  "files",
  {},
  {
    tools: [
      {
        name: "delete_file",
        title: "Delete a file",
        description: "Delete a file.",
        policy: "ask",
        parameters: Schema.Struct({ path: Schema.String }),
        execute: async (args) => {
          ran.push((args as { path: string }).path);
          return `deleted ${(args as { path: string }).path}`;
        },
      },
    ],
  },
);
const pluginTools = collectPluginTools([plugin], []).tools;
const fakeCtx = (p: string) => ({ plugin: p }) as unknown as HandlerContextBase;

const Registry = Layer.succeed(SkillRegistry)({
  docs: [],
  rankDocs: () => Effect.succeed([]),
  searchDocs: () => () => Promise.resolve([]),
  pluginTools,
  registeredTools: collectRegisteredTools([plugin], []).tools,
  buildBaseContext: fakeCtx,
} as unknown as typeof SkillRegistry.Service);

// ── A scripted agent: each run does what its step says ─────────────────────
type Step = (opts: AgentRunOptions) => Effect.Effect<AgentResult>;

/** Call one of the run's tools, record it as a round, and end if it says so. */
const callTool =
  (name: string, args: unknown, after = ""): Step =>
  (opts) =>
    Effect.gen(function* () {
      const out = yield* runToolCall((n) => opts.tools.find((t) => t.name === n), name, args);
      const step = {
        index: 0,
        ...(after ? { assistantText: after } : {}),
        toolCalls: [
          out.ok
            ? { name, args, result: isEndRun(out.output) ? out.output.result : out.output }
            : { name, args, error: out.message },
        ],
      };
      if (opts.onStep) yield* opts.onStep(step);
      const ends = out.ok && isEndRun(out.output);
      return {
        answer: after,
        steps: [step],
        stopReason: ends ? ("needs_input" as const) : ("tool_error" as const),
      };
    });

const ask = (args: Record<string, unknown> = {}): Step =>
  callTool("ask_user", {
    question: "Which NAS should I order?",
    options: ["Synology", "QNAP"],
    assumption: "the Synology",
    handoff: "Both fit the budget. Synology: order DS224+. QNAP: order TS-264.",
    ...args,
  });

const finish =
  (answer: string): Step =>
  (opts) =>
    Effect.gen(function* () {
      const step = { index: 0, assistantText: answer, final: answer };
      if (opts.onStep) yield* opts.onStep(step);
      return { answer, steps: [step], stopReason: "completed" as const };
    });

const scripted = (steps: ReadonlyArray<Step>) => {
  const calls: AgentRunOptions[] = [];
  const layer = Layer.succeed(Agent)({
    run: (opts: AgentRunOptions) => {
      const n = calls.length;
      calls.push(opts);
      return (steps[n] ?? finish(`answer ${n}`))(opts);
    },
    description: "scripted",
  } as unknown as typeof Agent.Service);
  return { calls, layer };
};

// ── The runtime: Threads and Actions on one log ────────────────────────────
type Rt = ManagedRuntime.ManagedRuntime<Threads | Events | EventLog, unknown>;

const boot = (dir: string, agent: Layer.Layer<Agent>, env: Record<string, string> = {}): Rt => {
  const config = TestConfigLayer({
    EVENTS_DB_PATH: path.join(dir, "events.sqlite"),
    SKILLS_DB_PATH: path.join(dir, "skills.sqlite"),
    MEMORY_DB_PATH: path.join(dir, "memory.sqlite"),
    AI_PROVIDER: "fake",
    FAKE_AI_RESPONSE: "x",
    LAIKA_NODE: "node-a",
    LAIKA_PEERS: "",
    ...env,
  });
  const base = Layer.mergeAll(
    agent,
    Registry,
    ThreadsHandle.Default,
    Assets.Default,
    Layer.succeed(Mcp)({} as unknown as typeof Mcp.Service),
  ).pipe(Layer.provideMerge(LanguageModel.Default));
  const layer = Threads.Default.pipe(
    Layer.provideMerge(ActionsLive),
    Layer.provideMerge(base),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(config),
  );
  return ManagedRuntime.make(layer) as unknown as Rt;
};

const run = <A>(rt: Rt, effect: Effect.Effect<A, unknown, Threads | Events | EventLog>) =>
  rt.runPromise(effect as Effect.Effect<A, unknown, never>);

const all = (rt: Rt) =>
  run(rt, Effect.flatMap(EventLog.use(Effect.succeed), (log) => Effect.orDie(log.all())));

const ofType = (events: ReadonlyArray<ServerEvent>, type: string) =>
  events.filter((e) => e.type === type);

const until = async (cond: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const settle = () => new Promise((r) => setTimeout(r, 60));

const stateOf = (rt: Rt, threadId: string) =>
  run(rt, Effect.map(Threads.use(Effect.succeed), (t) => t.get(threadId)?.state));

const spawn = (rt: Rt, title = "Order a NAS") =>
  run(
    rt,
    Effect.flatMap(Threads.use(Effect.succeed), (t) =>
      Effect.map(t.spawn({ title, goal: `${title} for the home office` }), (r) => r.threadId),
    ),
  );

/** What ingest does with a client's POST: store it as `source: "client"`, publish it. */
const clientPost = (rt: Rt, type: string, data: unknown) =>
  run(
    rt,
    Effect.gen(function* () {
      const log = yield* EventLog;
      const events = yield* Events;
      const event = {
        id: uuidv7(),
        type,
        causationId: null,
        timestamp: Date.now(),
        source: "client" as const,
        data,
      };
      const { seq, origin } = yield* Effect.orDie(log.append(event));
      yield* events.publish({ ...event, seq, origin });
      return event.id;
    }),
  );

const press = (rt: Rt, messageId: string, answer: Record<string, unknown>) =>
  clientPost(rt, MessageActionSelectedEvent.type, { messageId, selected: null, ...answer });

/** The question a thread asked: its request and its card. */
const questionOf = async (rt: Rt, threadId: string) => {
  const events = await all(rt);
  const request = ofType(events, ThreadInputRequestedEvent.type).filter(
    (e) => (e.data as ThreadInputRequestedData).threadId === threadId,
  );
  const last = request[request.length - 1] as ServerEvent<ThreadInputRequestedData>;
  const card = events.find((e) => e.id === last.data.messageId) as ServerEvent<MessageCreatedData>;
  return { request: last, card };
};

const answersTo = (events: ReadonlyArray<ServerEvent>, threadId: string) =>
  ofType(events, ThreadMessageSentEvent.type).filter(
    (e) => (e.data as ThreadMessageSentData).threadId === threadId,
  ) as Array<ServerEvent<ThreadMessageSentData>>;

const resumesOf = (events: ReadonlyArray<ServerEvent>, threadId: string) =>
  ofType(events, ThreadResumedEvent.type).filter(
    (e) => (e.data as ThreadResumedData).threadId === threadId,
  ) as Array<ServerEvent<ThreadResumedData>>;

let dir: string;
const runtimes: Rt[] = [];
const start = (agent: Layer.Layer<Agent>, env: Record<string, string> = {}) => {
  const rt = boot(dir, agent, env);
  runtimes.push(rt);
  return rt;
};
const stop = async (rt: Rt) => {
  runtimes.splice(runtimes.indexOf(rt), 1);
  await rt.dispose();
};

beforeEach(() => {
  dir = tmpDir("threads-ask");
  ran.length = 0;
});
afterEach(async () => {
  for (const rt of runtimes.splice(0)) await rt.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a thread asks the user", () => {
  it("ends its run as needs_input, posts one card, and holds no slot", async () => {
    const agent = scripted([ask(), finish("other done")]);
    const rt = start(agent.layer, { THREADS_MAX: "1" });
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { request, card } = await questionOf(rt, threadId);
    expect(request.data).toMatchObject({
      threadId,
      run: 0,
      kind: "question",
      question: "Which NAS should I order?",
      options: ["Synology", "QNAP"],
      assumption: "the Synology",
      handoff: "Both fit the budget. Synology: order DS224+. QNAP: order TS-264.",
    });
    // 12 h by default.
    expect(request.data.expiresAt - request.timestamp).toBeGreaterThan(11.9 * 3_600_000);
    expect(card.causationId).toBe(request.id);
    expect(card.id > request.id).toBe(true);
    expect(card.data).toMatchObject({
      content: "#order-a-nas asks: Which NAS should I order?",
      role: "assistant",
      metadata: {
        threadId,
        threadInputId: request.id,
        card: {
          title: "#order-a-nas",
          icon: "🧵",
          subtitle: "needs your answer",
          tone: "info",
          body: [{ kind: "text", markdown: "Which NAS should I order?" }],
        },
      },
      prompt: {
        kind: "threadQuestion",
        buttons: [
          { id: "0", label: "Synology" },
          { id: "1", label: "QNAP" },
        ],
        match: "exact",
        closedByOtherMessages: false,
        firstAnswerWins: true,
        lateAnswersIgnored: true,
        cancelledByHandlerFailure: false,
        capturesComposer: false,
        answerableAfterReload: true,
        timeoutMs: 12 * 3_600_000,
        pushCategory: null,
        input: { placeholder: "Type an answer" },
      },
    });
    // It waits, not ended: wait() does not resolve, and the only slot is free.
    const waited = await run(
      rt,
      Effect.flatMap(Threads.use(Effect.succeed), (t) =>
        t.wait(threadId).pipe(Effect.timeoutOption("50 millis")),
      ),
    );
    expect(waited._tag).toBe("None");
    const other = await spawn(rt, "Something else");
    await until(async () => (await stateOf(rt, other)) === "completed");
    expect(await stateOf(rt, threadId)).toBe("needs_input");
  });

  it("survives a restart, and a button answer resumes it once, reporting to main", async () => {
    const first = start(scripted([ask()]).layer);
    const threadId = await spawn(first);
    await until(async () => (await stateOf(first, threadId)) === "needs_input");
    await stop(first);

    const agent = scripted([finish("ordered the QNAP")]);
    const rt = start(agent.layer);
    // Not interrupted at boot: it still waits.
    expect(await stateOf(rt, threadId)).toBe("needs_input");
    expect(ofType(await all(rt), "ThreadInterruptedEvent")).toHaveLength(0);
    const { request, card } = await questionOf(rt, threadId);
    await press(rt, card.id, { selected: "QNAP", buttonId: "1" });
    const view = await run(rt, Effect.flatMap(Threads.use(Effect.succeed), (t) => t.wait(threadId)));
    expect(view).toMatchObject({ state: "completed", answer: "ordered the QNAP", run: 1 });
    const events = await all(rt);
    const answers = answersTo(events, threadId);
    expect(answers).toHaveLength(1);
    expect(answers[0]!.data).toMatchObject({
      content: "QNAP",
      answer: { requestId: request.id, how: "button" },
    });
    const resumes = resumesOf(events, threadId);
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.data).toMatchObject({ run: 1, reportsToMain: true, answers: request.id });
    // The run reads the answer, and its own note in the conversation.
    const opts = agent.calls[0]!;
    expect(opts.goal).toContain("[The user's answer to your question]\nQNAP");
    expect(JSON.stringify(opts.history)).toContain("Synology: order DS224+");
    expect(opts.system).toContain("Your last run stopped to wait: for the user");
  });

  it("takes a typed answer", async () => {
    const agent = scripted([ask({ options: [] }), finish("noted")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    expect(card.data.prompt?.buttons).toEqual([]);
    await press(rt, card.id, { text: "  whichever is quieter  " });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const answers = answersTo(await all(rt), threadId);
    expect(answers.map((a) => [a.data.content, a.data.answer?.how])).toEqual([
      ["whichever is quieter", "text"],
    ]);
    expect(agent.calls[1]!.goal).toContain("whichever is quieter");
  });

  it("a message typed in the thread's sheet answers it, and closes the card", async () => {
    const agent = scripted([ask(), finish("ok")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    await clientPost(rt, ThreadMessageSentEvent.type, { threadId, content: "QNAP please" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const events = await all(rt);
    const closed = ofType(events, MessageActionSelectedEvent.type).filter(
      (e) => (e.data as { messageId: string }).messageId === card.id,
    );
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      source: "server",
      data: { messageId: card.id, selected: null, text: "QNAP please" },
    });
    expect(agent.calls[1]!.goal).toContain("QNAP please");
    // A late press on the closed card changes nothing.
    await press(rt, card.id, { selected: "Synology", buttonId: "0" });
    await settle();
    expect(resumesOf(await all(rt), threadId)).toHaveLength(1);
  });

  it("two threads asking at once each get their own answer", async () => {
    const agent = scripted([ask({ question: "A?" }), ask({ question: "B?" })]);
    const rt = start(agent.layer);
    const a = await spawn(rt, "Thread A");
    await until(async () => (await stateOf(rt, a)) === "needs_input");
    const b = await spawn(rt, "Thread B");
    await until(async () => (await stateOf(rt, b)) === "needs_input");
    const qa = await questionOf(rt, a);
    const qb = await questionOf(rt, b);
    await press(rt, qb.card.id, { selected: "QNAP", buttonId: "1" });
    await press(rt, qa.card.id, { text: "for A" });
    await until(
      async () =>
        (await stateOf(rt, a)) === "completed" && (await stateOf(rt, b)) === "completed",
    );
    const events = await all(rt);
    expect(answersTo(events, a).map((m) => m.data.content)).toEqual(["for A"]);
    expect(answersTo(events, b).map((m) => m.data.content)).toEqual(["QNAP"]);
  });

  it("a follow-up due while it waits does not fire; it does once the thread goes on", async () => {
    const agent = scripted([ask()]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const fired = await run(
      rt,
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        const f = yield* threads.scheduleFollowup({
          threadId,
          message: "check the price",
          at: Date.now() + 60_000,
          quiet: true,
          by: "main",
        });
        yield* threads.fireDueFollowups(f.at + 1);
        return ofType(yield* Effect.orDie(log.all()), ThreadFollowupFiredEvent.type).length;
      }),
    );
    expect(fired).toBe(0);
    expect(await stateOf(rt, threadId)).toBe("needs_input");
    const { card } = await questionOf(rt, threadId);
    await press(rt, card.id, { selected: "QNAP", buttonId: "1" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const after = await run(
      rt,
      Effect.gen(function* () {
        const threads = yield* Threads;
        const log = yield* EventLog;
        yield* threads.fireDueFollowups(Date.now() + 120_000);
        return ofType(yield* Effect.orDie(log.all()), ThreadFollowupFiredEvent.type).length;
      }),
    );
    expect(after).toBe(1);
  });

  it("when the wait passes, it goes on with its assumption, and says so", async () => {
    const agent = scripted([ask({ wait: "30m" }), finish("assumed the Synology")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { request, card } = await questionOf(rt, threadId);
    expect(card.data.prompt?.timeoutMs).toBe(30 * 60_000);
    // Not yet.
    await run(rt, Effect.flatMap(Threads.use(Effect.succeed), (t) => t.expireDueQuestions(request.data.expiresAt - 1)));
    expect(await stateOf(rt, threadId)).toBe("needs_input");
    await run(rt, Effect.flatMap(Threads.use(Effect.succeed), (t) => t.expireDueQuestions(request.data.expiresAt)));
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const answers = answersTo(await all(rt), threadId);
    expect(answers).toHaveLength(1);
    expect(answers[0]!.data.answer).toEqual({ requestId: request.id, how: "expired" });
    expect(answers[0]!.data.content).toContain("No answer came (the question waited 30 min)");
    expect(answers[0]!.data.content).toContain("assumption (the Synology)");
    expect(answers[0]!.data.content).toContain("say in your answer that you assumed it");
    expect(agent.calls[1]!.goal).toContain("[Your question went unanswered]");
  });

  it("ignores an answer that is not the user's, and a second one", async () => {
    const agent = scripted([ask(), finish("done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    // A server's answer (the gate, a plugin): not the user's.
    await run(
      rt,
      Effect.flatMap(Events.use(Effect.succeed), (events) =>
        Effect.orDie(
          events.emit({
            type: MessageActionSelectedEvent.type,
            data: { messageId: card.id, selected: "QNAP", buttonId: "1" },
          }),
        ),
      ),
    );
    await settle();
    expect(await stateOf(rt, threadId)).toBe("needs_input");
    await press(rt, card.id, { selected: "Synology", buttonId: "0" });
    await press(rt, card.id, { selected: "QNAP", buttonId: "1" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    await settle();
    const events = await all(rt);
    expect(answersTo(events, threadId).map((m) => m.data.content)).toEqual(["Synology"]);
    expect(resumesOf(events, threadId)).toHaveLength(1);
  });

  it("a dismissed question goes on with the assumption", async () => {
    const agent = scripted([ask(), finish("done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    await press(rt, card.id, {});
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    const [answer] = answersTo(await all(rt), threadId);
    expect(answer!.data.answer?.how).toBe("dismissed");
    expect(answer!.data.content).toContain("assumption (the Synology)");
  });

  it("a cancel while it waits ends it and closes the card", async () => {
    const rt = start(scripted([ask()]).layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    const view = await run(
      rt,
      Effect.gen(function* () {
        const threads = yield* Threads;
        expect(yield* threads.cancel(threadId)).toBe(true);
        return yield* threads.wait(threadId);
      }),
    );
    expect(view.state).toBe("cancelled");
    const closed = ofType(await all(rt), MessageActionSelectedEvent.type).filter(
      (e) => (e.data as { messageId: string }).messageId === card.id,
    );
    expect(closed).toHaveLength(1);
  });

  it("refuses a second question in one run, and bad options", async () => {
    const agent = scripted([
      (opts) =>
        Effect.gen(function* () {
          const call = (args: unknown) =>
            runToolCall((n) => opts.tools.find((t) => t.name === n), "ask_user", args);
          const base = { question: "Q?", assumption: "a", handoff: "h" };
          const one = yield* call({ ...base, options: ["only"] });
          const five = yield* call({ ...base, options: ["a", "b", "c", "d", "e"] });
          const noAssumption = yield* call({ ...base, assumption: " " });
          const ok = yield* call(base);
          const again = yield* call(base);
          expect([one.ok, five.ok, noAssumption.ok, ok.ok, again.ok]).toEqual([
            false,
            false,
            false,
            true,
            false,
          ]);
          return { answer: "", steps: [], stopReason: "needs_input" as const };
        }),
    ]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    expect(ofType(await all(rt), ThreadInputRequestedEvent.type)).toHaveLength(1);
  });
});

describe("an approval inside a thread", () => {
  const parkThenFinish = () =>
    scripted([callTool("files__delete_file", { path: "/tmp/old.log" }, "Asked to delete it."), finish("all done")]);

  it("parks, waits as needs_input, and resumes with the result once approved", async () => {
    const agent = parkThenFinish();
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const events = await all(rt);
    const request = ofType(events, ThreadInputRequestedEvent.type)[0] as ServerEvent<ThreadInputRequestedData>;
    const action = ofType(events, ActionRequestedEvent.type)[0]!;
    const card = events.find(
      (e) => e.type === MessageCreatedEvent.type && (e.data as MessageCreatedData).prompt?.kind === "approval",
    )!;
    expect(request.data).toMatchObject({
      kind: "approval",
      actionId: action.id,
      messageId: card.id,
      question: "Approve Delete a file?",
      options: [],
      handoff: "Asked to delete it.",
    });
    // No question card of its own: the approval card is the question.
    expect(
      events.filter(
        (e) => e.type === MessageCreatedEvent.type && (e.data as MessageCreatedData).prompt?.kind === "threadQuestion",
      ),
    ).toHaveLength(0);
    expect(ran).toEqual([]);
    await press(rt, card.id, { selected: "Approve", buttonId: "approve" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    expect(ran).toEqual(["/tmp/old.log"]);
    const after = await all(rt);
    const [message] = answersTo(after, threadId);
    expect(message!.data).toMatchObject({ actionId: action.id });
    expect(message!.data.content).toContain("The user approved Delete a file, and it ran");
    expect(message!.data.content).toContain("deleted /tmp/old.log");
    expect(resumesOf(after, threadId)[0]!.data).toMatchObject({
      answers: request.id,
      reportsToMain: true,
    });
    expect(agent.calls[1]!.goal).toContain("[The tool call you waited on]");
    // No outcome line in the main chat: the thread tells it.
    const lines = ofType(after, MessageCreatedEvent.type).filter((e) =>
      String((e.data as MessageCreatedData).content).startsWith("Done:"),
    );
    expect(lines).toHaveLength(0);
  });

  it("resumes knowing it was not done when denied", async () => {
    const agent = parkThenFinish();
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const events = await all(rt);
    const card = events.find(
      (e) => e.type === MessageCreatedEvent.type && (e.data as MessageCreatedData).prompt?.kind === "approval",
    )!;
    await press(rt, card.id, { selected: "Deny", buttonId: "deny" });
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    expect(ran).toEqual([]);
    const [message] = answersTo(await all(rt), threadId);
    expect(message!.data.content).toContain("The user denied Delete a file: it was NOT done");
  });
});

describe("two servers", () => {
  it("asked on A, answered through B: A resumes it once", async () => {
    const agent = scripted([ask(), finish("done")]);
    const rt = start(agent.layer);
    const threadId = await spawn(rt);
    await until(async () => (await stateOf(rt, threadId)) === "needs_input");
    const { card } = await questionOf(rt, threadId);
    // B took the press from a client and replicated it here; then again,
    // and a second press from another client.
    const pressed = {
      id: uuidv7(),
      type: MessageActionSelectedEvent.type,
      causationId: null,
      timestamp: Date.now(),
      source: "client" as const,
      data: { messageId: card.id, selected: "QNAP", buttonId: "1" },
      origin: "node-b",
    };
    await run(
      rt,
      Effect.gen(function* () {
        const events = yield* Events;
        yield* Effect.orDie(events.absorb(pressed));
        yield* Effect.orDie(events.absorb(pressed));
        yield* Effect.orDie(
          events.absorb({
            ...pressed,
            id: uuidv7(),
            data: { messageId: card.id, selected: "Synology", buttonId: "0" },
          }),
        );
      }),
    );
    await until(async () => (await stateOf(rt, threadId)) === "completed");
    await settle();
    const events = await all(rt);
    expect(answersTo(events, threadId).map((m) => m.data.content)).toEqual(["QNAP"]);
    expect(resumesOf(events, threadId)).toHaveLength(1);
  });

  it("a server that does not run the thread does nothing with its answer", async () => {
    const rt = start(scripted([]).layer, { LAIKA_NODE: "node-b" });
    // A's question, replicated here, and the press on it.
    const peerThread = uuidv7();
    await run(
      rt,
      Effect.gen(function* () {
        const events = yield* Events;
        yield* Effect.orDie(
          events.absorb({
            id: uuidv7(),
            type: MessageActionSelectedEvent.type,
            causationId: null,
            timestamp: Date.now(),
            source: "client",
            data: { messageId: "q-of-a", selected: "QNAP", buttonId: "1" },
            origin: "node-a",
          }),
        );
      }),
    );
    await settle();
    expect(answersTo(await all(rt), peerThread)).toHaveLength(0);
  });
});

describe("the conversation a run reads", () => {
  const e = (id: string, type: string, data: unknown): ServerEvent => ({
    id,
    type,
    causationId: null,
    timestamp: 1,
    source: "server",
    data,
  });
  const start = e("t1", ThreadStartedEvent.type, {
    parentId: "main",
    title: "NAS",
    goal: "Order a NAS",
    tools: [],
    model: "default",
    budget: { maxSteps: 5, timeoutMs: 1000 },
  });
  const step = e("s1", ThreadStepEvent.type, {
    threadId: "t1",
    index: 0,
    toolCalls: [{ name: "ask_user", args: { question: "Which?" }, result: "{}" }],
  });
  const request = e("a1", ThreadInputRequestedEvent.type, {
    threadId: "t1",
    run: 0,
    kind: "question",
    question: "Which NAS?",
    options: ["Synology", "QNAP"],
    assumption: "the Synology",
    handoff: "Synology: DS224+. QNAP: TS-264.",
    expiresAt: 10,
    messageId: "q1",
  } satisfies ThreadInputRequestedData);

  it("shows the question, the options, the assumption and the note, then the answer", () => {
    const turns = threadConversation(
      [
        start,
        step,
        request,
        e("r1", ThreadResumedEvent.type, { threadId: "t1", run: 1, messageIds: ["m1"], answers: "a1" }),
      ],
      new Map([["m1", "[The user's answer to your question]\nQNAP"]]),
    );
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user"]);
    expect(turns[1]!.content).toContain("[I stopped here and asked the user: Which NAS?]");
    expect(turns[1]!.content).toContain("Options I gave: Synology / QNAP");
    expect(turns[1]!.content).toContain("If no answer came, I said I would assume: the Synology");
    expect(turns[1]!.content).toContain("My note for the next run: Synology: DS224+. QNAP: TS-264.");
    expect(turns[2]!.content).toContain("QNAP");
  });

  it("a cancel while it waits joins the same turn: no two assistant turns in a row", () => {
    const turns = threadConversation(
      [start, step, request, e("x1", ThreadCancelledEvent.type, { threadId: "t1" })],
      new Map(),
    );
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(turns[1]!.content).toContain("cancelled the thread while it waited");
  });
});
