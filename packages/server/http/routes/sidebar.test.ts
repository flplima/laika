import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { getSidebarHandler } from "./sidebar";
import { registerPlugin } from "../../plugins/make-plugin";
import { collectSidebarProviders, loadSidebarPanels } from "../../plugins/plugin-sidebar";
import { SkillRegistry } from "../../plugins/plugins.registry";
import { onCommand } from "../../plugins/triggers";

const handlers = { go: onCommand("go", async () => "ok") };
const row = (id: string) => ({ id, title: `T${id}`, detail: "d", dot: "running" as const });

const fake = (
  plugins: Parameters<typeof collectSidebarProviders>[0],
  capabilities: string[] = [],
) =>
  Layer.succeed(SkillRegistry)({
    sidebarProviders: collectSidebarProviders(plugins, capabilities).providers,
  } as unknown as typeof SkillRegistry.Service);

const get = async (layer: Layer.Layer<SkillRegistry>) => {
  const res = await Effect.runPromise(
    getSidebarHandler.pipe(Effect.provide(layer)),
  );
  expect(res.status).toBe(200);
  if (res.body._tag !== "Uint8Array") throw new Error(`body ${res.body._tag}`);
  return JSON.parse(new TextDecoder().decode(res.body.body)) as {
    panels: Array<{ plugin: string; title: string; rows: Array<Record<string, unknown>> }>;
  };
};

describe("registerPlugin sidebar", () => {
  it("rejects a non-function", () => {
    expect(() =>
      registerPlugin("demo", handlers, { sidebar: {} as never }),
    ).toThrow(/sidebar must be a function/);
  });
});

describe("GET /api/sidebar", () => {
  it("answers no panels without providers", async () => {
    expect(await get(fake([registerPlugin("a", handlers)]))).toEqual({ panels: [] });
  });

  it("lists panels in plugin order, adding the plugin's name", async () => {
    const a = registerPlugin("a", handlers, {
      sidebar: async () => ({ title: "Builds", rows: [row("1")] }),
    });
    const b = registerPlugin("b", handlers, {
      sidebar: async () => [
        { title: "One", rows: [] },
        { title: "Two", rows: [row("2")] },
      ],
    });
    const body = await get(fake([a, b]));
    expect(body.panels.map((p) => `${p.plugin}:${p.title}`)).toEqual([
      "a:Builds",
      "b:One",
      "b:Two",
    ]);
  });

  it("skips a provider that throws, answers null or answers junk", async () => {
    const ok = registerPlugin("ok", handlers, {
      sidebar: async () => ({ title: "Fine", rows: [] }),
    });
    const boom = registerPlugin("boom", handlers, {
      sidebar: async () => {
        throw new Error("nope");
      },
    });
    const none = registerPlugin("none", handlers, { sidebar: async () => null });
    const junk = registerPlugin("junk", handlers, {
      sidebar: (async () => "hello") as never,
    });
    const body = await get(fake([boom, none, junk, ok]));
    expect(body.panels.map((p) => p.plugin)).toEqual(["ok"]);
  });

  it("sanitizes panels and rows", async () => {
    const long = "x".repeat(3000);
    const rows: unknown[] = [
      { id: "a", title: "A" },
      { id: "b", title: "B", detail: 5, dot: "purple", send: "" },
      { id: "c", title: "C", dot: "failed", send: long },
      { title: "no id" },
      { id: "d" },
      null,
      ...Array.from({ length: 40 }, (_, i) => row(`n${i}`)),
    ];
    const p = registerPlugin("p", handlers, {
      sidebar: (async () => [
        { title: "Ok", rows },
        { title: "", rows: [row("z")] },
        { rows: [] },
      ]) as never,
    });
    const body = await get(fake([p]));
    expect(body.panels).toHaveLength(1);
    const [a, b, c] = body.panels[0]!.rows;
    expect(a).toEqual({ id: "a", title: "A", detail: "", dot: "idle" });
    expect(b).toEqual({ id: "b", title: "B", detail: "", dot: "idle" });
    expect((c!.send as string).length).toBe(2000);
    expect(body.panels[0]!.rows).toHaveLength(30);
  });

  it("skips a provider that never answers, and keeps the others", async () => {
    const hang = registerPlugin("hang", handlers, {
      sidebar: () => new Promise(() => {}),
    });
    const ok = registerPlugin("ok", handlers, {
      sidebar: async () => ({ title: "Fine", rows: [] }),
    });
    const { providers } = collectSidebarProviders([hang, ok], []);
    const panels = await Effect.runPromise(loadSidebarPanels(providers, "30 millis"));
    expect(panels.map((p) => p.plugin)).toEqual(["ok"]);
  });

  it("skips a plugin whose requires this server lacks", async () => {
    const needy = registerPlugin("needy", handlers, {
      requires: ["mac-apps"],
      sidebar: async () => ({ title: "Mac", rows: [] }),
    });
    expect((await get(fake([needy], []))).panels).toEqual([]);
    expect((await get(fake([needy], ["mac-apps"]))).panels).toHaveLength(1);
  });
});
