import { Effect, Fiber } from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { AgentTool } from "../core/agent.tool";
import { buildCallTools, runCallTool } from "../calls/calls.tools";
import { registerPlugin } from "./make-plugin";
import { collectPluginTools } from "./plugin-tools";
import { collectCallModes, resolveInviteMode, viewCallMode, type CallMode } from "./plugins.call";
import type { HandlerContextBase, SharedPluginTool } from "./plugins.context";

const mode = (extra: Partial<CallMode> = {}): CallMode => ({
  id: "chat",
  title: "Chat",
  language: "en-US",
  durationSec: 300,
  briefing: async () => ({ system: "Be brief." }),
  ...extra,
});
const read: SharedPluginTool = { name: "read", description: "Reads.", readOnly: true, execute: async (_a, ctx) => ctx };
const write: SharedPluginTool = { name: "write", description: "Writes.", execute: async () => "wrote" };

describe("registerPlugin calls", () => {
  it("keeps valid modes", () => {
    const m = mode({ tools: ["demo__read", "other__later"] });
    expect(registerPlugin("demo", {}, { tools: [read], calls: [m] }).calls).toEqual([m]);
    expect(registerPlugin("demo", {}).calls).toBeUndefined();
  });
  it("rejects a mode that lists the plugin's own writing tool", () => {
    expect(() =>
      registerPlugin("demo", {}, { tools: [read, write], calls: [mode({ tools: ["demo__read", "demo__write"] })] }),
    ).toThrow(/call mode "chat" lists demo__write, not marked readOnly/);
  });
  it.each([
    [mode({ id: "Chat" }), /must match/],
    [mode({ durationSec: 0 }), /durationSec/],
    [mode({ maxExtendSec: -1 }), /maxExtendSec/],
    [mode({ title: " " }), /title/],
    [mode({ phases: [{ id: "a", at: 0.5, nudge: "" }, { id: "b", at: 0.2, nudge: "" }] }), /ascending/],
    [mode({ phases: [{ id: "a", at: 1.2, nudge: "" }] }), /fraction/],
    [mode({ phases: [{ id: "a", title: " ", at: 0, nudge: "" }] }), /title/],
    [mode({ phases: [{ id: "a", title: 3 as never, at: 0, nudge: "" }] }), /title/],
  ])("rejects a malformed mode (%#)", (m, message) => {
    expect(() => registerPlugin("demo", {}, { calls: [m] })).toThrow(message);
  });
  it("rejects two modes with one id", () => {
    expect(() => registerPlugin("demo", {}, { calls: [mode(), mode()] })).toThrow(/twice/);
  });
});

describe("viewCallMode", () => {
  const phasesOf = (m: CallMode) => viewCallMode({ id: "demo__chat", plugin: "demo", mode: m }).phases;
  it("names each phase, by its id when it has no title", () => {
    const phases = [{ id: "a", title: "Warm-up", at: 0, nudge: "x" }, { id: "b", at: 0.5, nudge: "y" }];
    expect(phasesOf(mode({ phases }))).toEqual([{ id: "a", title: "Warm-up" }, { id: "b", title: "b" }]);
    expect(phasesOf(mode())).toEqual([]);
  });
});

describe("collectCallModes", () => {
  const tooled = registerPlugin("tooled", {}, { tools: [read, write] });
  it("rejects a mode listing another plugin's writing tool, whatever the load order", () => {
    const bad = registerPlugin("bad", {}, { calls: [mode({ tools: ["tooled__write"] }), mode({ id: "ok" })] });
    for (const plugins of [[bad, tooled], [tooled, bad]]) {
      const { modes, errors } = collectCallModes(plugins, []);
      expect(modes.map((m) => m.id)).toEqual(["bad__ok"]);
      expect(errors).toEqual([expect.stringMatching(/bad__chat rejected.*tooled__write.*readOnly/)]);
    }
  });
  it("leaves an unknown tool for the call to check", () => {
    const early = registerPlugin("early", {}, { calls: [mode({ tools: ["nobody__knows"] })] });
    expect(collectCallModes([early], [])).toMatchObject({ modes: [{ id: "early__chat" }], errors: [] });
  });
  it("does not offer modes whose requires this server lacks", () => {
    const needy = registerPlugin("needy", {}, { calls: [mode()], requires: ["camera"] });
    expect(collectCallModes([needy], []).modes).toEqual([]);
    expect(collectCallModes([needy], ["camera"]).modes).toHaveLength(1);
  });
});

describe("buildCallTools", () => {
  const { tools: pluginTools } = collectPluginTools([registerPlugin("demo", {}, { tools: [read, write] })], []);
  const saved: string[][] = [];
  const box = buildCallTools({
    wanted: ["demo__read", "demo__write", "run_script", "gone__tool"],
    pluginTools,
    ctxFor: (plugin) => ({ plugin }) as unknown as HandlerContextBase,
    timer: Effect.succeed({ elapsedSec: 1, remainingSec: 2, limitSec: 3, phase: null }),
    bookmark: (c, s) => Effect.sync(() => void saved.push([c, s])),
  });
  const run = (name: string, args: unknown) => Effect.runPromise(runCallTool(box.tools, name, args));

  it("hands the model read-only tools and the built-in two, nothing else", () => {
    expect(box.tools.map((t) => t.name)).toEqual(["demo__read", "get_call_timer", "bookmark_insight"]);
    expect(box.left).toEqual([
      "demo__write: not readOnly",
      "run_script: no such tool on this server",
      "gone__tool: no such tool on this server",
    ]);
  });
  it("runs them, with the plugin's ctx, and refuses the rest", async () => {
    expect(await run("demo__read", {})).toEqual({ ok: true, output: { plugin: "demo" } });
    expect(await run("demo__write", {})).toMatchObject({ ok: false });
    expect(await run("get_call_timer", {})).toMatchObject({ ok: true, output: { remainingSec: 2 } });
    expect(await run("bookmark_insight", { category: "idea", summary: " x " })).toMatchObject({ ok: true });
    expect(await run("bookmark_insight", {})).toMatchObject({ ok: false, error: expect.stringMatching(/invalid args/) });
    expect(await run("bookmark_insight", { category: "idea", summary: " " })).toMatchObject({ ok: false });
    expect(saved).toEqual([["idea", "x"]]);
  });
});

describe("resolveInviteMode (ctx.call.invite)", () => {
  const offered = [
    { id: "demo__chat", plugin: "demo", mode: mode() },
    { id: "other__drill", plugin: "other", mode: mode({ id: "drill", title: "Drill" }) },
  ];
  it("finds the plugin's own mode by its short id", () => {
    expect(resolveInviteMode("demo", "chat", offered)).toEqual({ id: "demo__chat", title: "Chat" });
  });
  it("refuses an unknown mode, naming the plugin's own", () => {
    expect(resolveInviteMode("demo", "nope", offered)).toEqual({
      error: 'call.invite: plugin "demo" has no call mode "nope" on this server (its modes: chat)',
    });
  });
  it("refuses another plugin's mode, by short or full id", () => {
    expect(resolveInviteMode("demo", "drill", offered)).toHaveProperty("error");
    expect(resolveInviteMode("demo", "other__drill", offered)).toHaveProperty("error");
    expect(resolveInviteMode("third", "chat", offered)).toEqual({
      error: 'call.invite: plugin "third" has no call mode "chat" on this server',
    });
  });
});

describe("runCallTool", () => {
  const hangs: AgentTool = { name: "hangs", description: "Never answers.", execute: () => Effect.never };
  const crashes: AgentTool = { name: "crashes", description: "Dies.", execute: () => Effect.die(new Error("boom")) };

  it("names a tool the call does not have", async () => {
    expect(await Effect.runPromise(runCallTool([], "nope", {}))).toEqual({
      ok: false,
      error: 'no tool "nope" on this call',
    });
  });
  it("answers that it took too long after 30 seconds", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runCallTool([hangs], "hangs", {}));
        yield* TestClock.adjust("31 seconds");
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(out).toEqual({ ok: false, error: "it took too long" });
  });
  it("turns a crash into an outcome", async () => {
    expect(await Effect.runPromise(runCallTool([crashes], "crashes", {}))).toEqual({
      ok: false,
      error: "it crashed",
    });
  });
});
