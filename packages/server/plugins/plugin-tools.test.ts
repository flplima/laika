/**
 * Tools a code plugin shares with the main agent and her threads
 * (`registerPlugin(..., { tools })`, ./plugin-tools.ts).
 */
import { Context, Effect, Layer, Schema } from "effect";
import { getCausation } from "../runtime/runtime.causation";
import { Assets } from "../core/assets.service";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentRunOptions } from "../core/agent.service";
import { Agent } from "../core/agent.service";
import type { AgentTool } from "../core/agent.tool";
import { LanguageModel } from "../core/language-model.service";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { Threads } from "../threads/threads.service";
import { ThreadsHandle } from "../threads/threads.handle";
import { registerPlugin } from "./make-plugin";
import { buildCallTools } from "../calls/calls.tools";
import {
  bindOwnTools,
  collectPluginTools,
  collectRegisteredTools,
  makePluginToolbox,
  PLUGIN_TOOLS_INLINE,
  searchPluginTools,
  sharedToolName,
} from "./plugin-tools";
import { bindPluginTool } from "./plugin-tool.binding";
import type { HandlerContextBase, SharedPluginTool } from "./plugins.context";
import { SkillRegistry } from "./plugins.registry";
import { makeToolbox, toolboxNames } from "./plugins.toolbox";
import { onCommand } from "./triggers";

const handlers = { go: onCommand("go", async () => "ok") };

/** A generic tool: echoes its text, and which plugin's ctx it got. */
const echo: SharedPluginTool<{ text: string }> = {
  name: "echo",
  description: "Echo a text back.",
  parameters: Schema.Struct({ text: Schema.String }),
  execute: async ({ text }, ctx) => ({ echoed: text, ctx: (ctx as { plugin?: string }).plugin }),
};
const broken: SharedPluginTool = {
  name: "broken",
  description: "Always fails.",
  execute: async () => {
    throw new Error("the device is offline");
  },
};

const fakeCtx = (plugin: string) => ({ plugin }) as unknown as HandlerContextBase;

const run = (tool: AgentTool, args: unknown) => Effect.runPromise(Effect.result(tool.execute(args)));

describe("registerPlugin tools", () => {
  it("keeps the tools", () => {
    expect(registerPlugin("demo", handlers, { tools: [echo] }).tools).toEqual([echo]);
    expect(registerPlugin("demo", handlers).tools).toBeUndefined();
  });
  it("rejects a bad name, a duplicate, or a tool without a description", () => {
    expect(() => registerPlugin("demo", handlers, { tools: [{ ...echo, name: "Echo" }] })).toThrow(/must match/);
    expect(() => registerPlugin("demo", handlers, { tools: [{ ...echo, name: "a.b" }] })).toThrow(/must match/);
    expect(() => registerPlugin("demo", handlers, { tools: [echo, echo] })).toThrow(/two tools named "echo"/);
    expect(() => registerPlugin("demo", handlers, { tools: [{ ...echo, description: "" }] })).toThrow(/description/);
  });
});

describe("collectPluginTools", () => {
  it("namespaces each tool with its plugin, and names the plugin in its description", () => {
    const { tools, notes } = collectPluginTools([registerPlugin("demo", handlers, { tools: [echo] })], []);
    expect(tools.map((t) => t.name)).toEqual(["demo__echo"]);
    expect(tools[0]!.description).toBe("[plugin demo] Echo a text back.");
    expect(notes).toEqual([]);
  });

  it("does not offer the tools of a plugin whose requires this server lacks", () => {
    const needy = registerPlugin("needy", handlers, { tools: [echo], requires: ["camera"] });
    expect(collectPluginTools([needy], ["linux"])).toEqual({
      tools: [],
      notes: ["needy: 1 tool(s) not offered, needs camera"],
    });
    expect(collectPluginTools([needy], ["camera"]).tools.map((t) => t.name)).toEqual(["needy__echo"]);
  });

  it("keeps the first plugin's tool when two claim the same name", () => {
    // "a" + "b__echo" and "a__b" + "echo" are both a__b__echo.
    const first = registerPlugin("a", handlers, { tools: [{ ...echo, name: "b__echo" }] });
    const second = registerPlugin("a__b", handlers, { tools: [echo] });
    const { tools, notes } = collectPluginTools([first, second], []);
    expect(tools.map((t) => [t.name, t.plugin])).toEqual([["a__b__echo", "a"]]);
    expect(notes).toEqual(["a__b: tool a__b__echo ignored, a already offers it"]);
  });
});

describe("makePluginToolbox", () => {
  const exported = collectPluginTools(
    [registerPlugin("demo", handlers, { tools: [echo, broken] })],
    [],
  ).tools;

  it("sends a few tools as tools of their own, run with their plugin's ctx", async () => {
    const { tools, search } = makePluginToolbox(exported, fakeCtx);
    expect(search).toBeUndefined();
    expect(tools.map((t) => t.name)).toEqual(["demo__echo", "demo__broken"]);
    const ok = await run(tools[0]!, { text: "hi" });
    expect(ok).toMatchObject({ _tag: "Success", success: { echoed: "hi", ctx: "demo" } });
  });

  it("turns a throwing tool into a tool error, not a crash", async () => {
    const { tools } = makePluginToolbox(exported, fakeCtx);
    const failed = await run(tools[1]!, {});
    expect(failed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AgentToolError", tool: "demo__broken", message: "the device is offline" },
    });
  });

  it("past the inline limit, offers one use_tool and lets find_skills find the rest", async () => {
    const many: SharedPluginTool[] = Array.from({ length: PLUGIN_TOOLS_INLINE }, (_, i) => ({
      ...echo,
      name: `echo_${i}`,
      description: `Echo number ${i}.`,
    }));
    const all = collectPluginTools(
      [registerPlugin("demo", handlers, { tools: [...many, broken] })],
      [],
    ).tools;
    const tools = makeToolbox({
      docs: [],
      search: async () => [],
      pluginTools: all,
      ctxFor: fakeCtx,
    });
    expect(tools.map((t) => t.name)).toEqual([
      "find_skills",
      "load_skill",
      "read_skill_file",
      "run_script",
      "use_tool",
    ]);
    const find = tools.find((t) => t.name === "find_skills")!;
    const found = await run(find, { query: "always fails" });
    expect(found).toMatchObject({
      _tag: "Success",
      success: [expect.objectContaining({ tool: "demo__broken", parameters: expect.any(Object) })],
    });
    const use = tools.find((t) => t.name === "use_tool")!;
    expect(await run(use, { name: "demo__echo_3", args: { text: "yo" } })).toMatchObject({
      _tag: "Success",
      success: { echoed: "yo", ctx: "demo" },
    });
    expect(await run(use, { name: "demo__echo_3", args: {} })).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining("invalid args") },
    });
    expect(await run(use, { name: "demo__broken" })).toMatchObject({
      _tag: "Failure",
      failure: { message: "the device is offline" },
    });
    expect(await run(use, { name: "nope__nothing" })).toMatchObject({
      _tag: "Failure",
      failure: { message: expect.stringContaining("No plugin tool") },
    });
    // A thread that picks a few of them gets them as tools of their own.
    expect(makeToolbox({ docs: [], search: async () => [], pluginTools: all, ctxFor: fakeCtx }, ["demo__echo_1"]).map((t) => t.name)).toEqual(["demo__echo_1"]);
  });

  it("lists every shared tool among the names a thread may get", () => {
    expect(toolboxNames({ pluginTools: exported })).toEqual([
      "find_skills",
      "load_skill",
      "read_skill_file",
      "run_script",
      sharedToolName("demo", "echo"),
      sharedToolName("demo", "broken"),
    ]);
  });
});

describe("a thread uses a plugin's tool", () => {
  const exported = collectPluginTools(
    [registerPlugin("demo", handlers, { tools: [echo, broken] })],
    [],
  ).tools;
  const Registry = Layer.succeed(SkillRegistry)({
    docs: [],
    rankDocs: () => Effect.succeed([]),
    searchDocs: () => () => Promise.resolve([]),
    pluginTools: exported,
    buildBaseContext: (plugin: string) => fakeCtx(plugin),
  } as unknown as typeof SkillRegistry.Service);

  /** An agent that calls every plugin tool it was given, and answers with what they returned. */
  const toolCallingAgent = () => {
    const calls: AgentRunOptions[] = [];
    const layer = Layer.succeed(Agent)({
      run: (opts: AgentRunOptions) =>
        Effect.gen(function* () {
          calls.push(opts);
          const results: unknown[] = [];
          for (const tool of opts.tools.filter((t) => t.name.startsWith("demo__"))) {
            const r = yield* Effect.result(tool.execute({ text: "from a thread" }));
            results.push(r._tag === "Success" ? r.success : { error: r.failure.message });
          }
          const answer = JSON.stringify(results);
          return { answer, steps: [], stopReason: "completed" as const };
        }),
      description: "tool-calling",
    } as unknown as typeof Agent.Service);
    return { calls, layer };
  };

  it("gets all of them by default, a subset when asked, and refuses unknown names", async () => {
    const db = path.join(os.tmpdir(), `laika-plugin-tools-${Date.now()}-${Math.random()}.sqlite`);
    const agent = toolCallingAgent();
    const Base = Layer.mergeAll(agent.layer, Registry, ThreadsHandle.Default, Assets.Default).pipe(
      Layer.provideMerge(LanguageModel.Default),
    );
    const TestLayer = Threads.Default.pipe(
      Layer.provideMerge(Events.Default),
      Layer.provideMerge(EventLog.Default),
      Layer.provideMerge(Base),
      Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: db, AI_PROVIDER: "fake" })),
    );
    try {
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const threads = yield* Threads;
          const all = yield* threads.spawn({ title: "All", goal: "Use the tools", name: "all-tools" });
          const allView = yield* threads.wait(all.threadId);
          const one = yield* threads.spawn({
            title: "One",
            goal: "Echo",
            name: "one-tool",
            tools: ["demo__echo"],
          });
          const oneView = yield* threads.wait(one.threadId);
          const refused = yield* Effect.result(
            threads.spawn({ title: "Bad", goal: "x", name: "bad", tools: ["demo__nothing"] }),
          );
          return { allView, oneView, refused, names: threads.toolNames };
        }).pipe(Effect.scoped, Effect.provide(TestLayer)),
      );
      expect(out.names).toContain("demo__echo");
      expect(agent.calls[0]!.tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(["find_skills", "demo__echo", "demo__broken"]),
      );
      expect(JSON.parse(out.allView.answer ?? "[]")).toEqual([
        { echoed: "from a thread", ctx: "demo" },
        { error: "the device is offline" },
      ]);
      // The one it asked for, plus the seven every thread run gets (asking,
      // telling, follow-ups, next steps); no job tools without run_script.
      expect(agent.calls[1]!.tools.map((t) => t.name)).toEqual([
        "demo__echo",
        "ask_user",
        "notify_user",
        "stop_followup",
        "schedule_followup",
        "list_followups",
        "cancel_followup",
        "offer_next_steps",
      ]);
      expect(out.oneView.state).toBe("completed");
      expect(out.refused._tag).toBe("Failure");
    } finally {
      for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    }
  });
});

describe("a shared tool called from a thread", () => {
  /**
   * The registry's capabilities run on the context they were built with
   * (`buildBaseContext(plugin, runtime)`), so an event a tool emits takes
   * its cause from that context. This fake does what the registry does.
   */
  const causeOf: SharedPluginTool = {
    name: "cause_of",
    description: "Says what an event it emitted would be caused by.",
    execute: (_args, ctx) => (ctx as unknown as { cause: () => Promise<string | null> }).cause(),
  };
  const exported = collectPluginTools(
    [registerPlugin("demo", handlers, { tools: [causeOf] })],
    [],
  ).tools;
  const Registry = Layer.succeed(SkillRegistry)({
    docs: [],
    rankDocs: () => Effect.succeed([]),
    searchDocs: () => () => Promise.resolve([]),
    pluginTools: exported,
    buildBaseContext: (_plugin: string, runtime: Context.Context<never>) => ({
      cause: () => Effect.runPromise(Effect.provideContext(getCausation, runtime)),
    }),
  } as unknown as typeof SkillRegistry.Service);

  const agentLayer = Layer.succeed(Agent)({
    run: (opts: AgentRunOptions) =>
      Effect.gen(function* () {
        const tool = opts.tools.find((t) => t.name === "demo__cause_of")!;
        const r = yield* Effect.orDie(tool.execute({}));
        return { answer: String(r), steps: [], stopReason: "completed" as const };
      }),
    description: "cause-reading",
  } as unknown as typeof Agent.Service);

  it("has the thread's run as the cause of what it emits", async () => {
    const db = path.join(os.tmpdir(), `laika-plugin-cause-${Date.now()}-${Math.random()}.sqlite`);
    const Base = Layer.mergeAll(agentLayer, Registry, ThreadsHandle.Default, Assets.Default).pipe(
      Layer.provideMerge(LanguageModel.Default),
    );
    const TestLayer = Threads.Default.pipe(
      Layer.provideMerge(Events.Default),
      Layer.provideMerge(EventLog.Default),
      Layer.provideMerge(Base),
      Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: db, AI_PROVIDER: "fake" })),
    );
    try {
      const out = await Effect.runPromise(
        Effect.gen(function* () {
          const threads = yield* Threads;
          const t = yield* threads.spawn({ title: "Cause", goal: "Emit", name: "cause" });
          return { threadId: t.threadId, view: yield* threads.wait(t.threadId) };
        }).pipe(Effect.scoped, Effect.provide(TestLayer)),
      );
      expect(out.view.answer).toBe(out.threadId);
    } finally {
      for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    }
  });
});

describe("use_tool's errors", () => {
  const many: SharedPluginTool[] = Array.from({ length: PLUGIN_TOOLS_INLINE + 1 }, (_, i) => ({
    ...echo,
    name: `echo_${i}`,
  }));
  const all = collectPluginTools([registerPlugin("demo", handlers, { tools: [...many, broken] })], []).tools;
  const use = makePluginToolbox(all, fakeCtx).tools.find((t) => t.name === "use_tool")!;

  it("are worded as before", async () => {
    expect(await run(use, { name: "nope__nothing" })).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AgentToolError", tool: "use_tool", message: 'No plugin tool "nope__nothing". find_skills lists them.' },
    });
    expect(await run(use, { name: "demo__echo_1", args: { text: 1 } })).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AgentToolError", tool: "demo__echo_1", message: expect.stringMatching(/^invalid args: /) },
    });
    expect(await run(use, { name: "demo__broken" })).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AgentToolError", tool: "demo__broken", message: "the device is offline" },
    });
  });
});

describe("a bound plugin tool", () => {
  it("keeps its owner and whether it only reads", () => {
    const exported = collectPluginTools(
      [registerPlugin("demo", handlers, { tools: [{ ...echo, readOnly: true }, broken] })],
      [],
    ).tools;
    const [reads, writes] = makePluginToolbox(exported, fakeCtx).tools;
    expect(reads).toMatchObject({ name: "demo__echo", owner: "demo", readOnly: true });
    expect(writes).toMatchObject({ name: "demo__broken", owner: "demo" });
    expect(writes!.readOnly).toBeUndefined();
  });
  it("binds a handler's agent.run tools to the handler's plugin", () => {
    const bound = bindPluginTool("demo", { name: "t", description: "T.", readOnly: true, execute: async () => 1 });
    expect(bound).toMatchObject({ owner: "demo", readOnly: true });
    expect("owner" in bindPluginTool(undefined, { name: "t", description: "T.", execute: async () => 1 })).toBe(false);
  });
});

describe("visibility: \"plugin\"", () => {
  const secret: SharedPluginTool<{ text: string }> = { ...echo, name: "secret", visibility: "plugin" };
  const plugin = registerPlugin("demo", handlers, { tools: [echo, secret] });

  it("is validated by registerPlugin", () => {
    expect(registerPlugin("demo", handlers, { tools: [secret] }).tools).toEqual([secret]);
    expect(() =>
      registerPlugin("demo", handlers, { tools: [{ ...echo, visibility: "public" as never }] }),
    ).toThrow(/visibility must be "shared" or "plugin"/);
  });
  it("is registered by id but not offered to the agent, threads, use_tool or find_skills", async () => {
    expect(collectRegisteredTools([plugin], []).tools.map((t) => t.name)).toEqual(["demo__echo", "demo__secret"]);
    const shared = collectPluginTools([plugin], []).tools;
    expect(shared.map((t) => t.name)).toEqual(["demo__echo"]);
    expect(toolboxNames({ pluginTools: shared })).not.toContain("demo__secret");
    expect(searchPluginTools(shared, "echo text")).toHaveLength(1);
  });
  it("is not offered to a call mode", () => {
    const reads = { ...secret, readOnly: true };
    const p = registerPlugin("demo", handlers, { tools: [reads] });
    const box = buildCallTools({
      wanted: ["demo__secret"],
      pluginTools: collectPluginTools([p], []).tools,
      ctxFor: fakeCtx,
      timer: Effect.succeed({ elapsedSec: 0, remainingSec: 0, limitSec: 0, phase: null }),
      bookmark: () => Effect.void,
    });
    expect(box.left).toEqual(["demo__secret: no such tool on this server"]);
  });
  it("is offered to its own plugin's handlers, bare-named and bound to their ctx", async () => {
    const ctx = fakeCtx("demo");
    const own = bindOwnTools("demo", plugin.tools!, ctx, (e) => Effect.runPromise(e));
    expect(own.map((t) => t.name)).toEqual(["echo", "secret"]);
    expect(own[1]!.description).toBe(echo.description);
    expect(await own[1]!.execute({ text: "hi" })).toEqual({ echoed: "hi", ctx: "demo" });
  });
});
