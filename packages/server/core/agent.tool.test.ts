/**
 * `runToolCall`, the one function every tool call goes through, and the
 * owner and readOnly a tool keeps through `fromPromiseTool`.
 */
import { Effect, Schema } from "effect";
import { AgentToolError } from "../runtime/runtime.errors";
import { fromPromiseTool, runToolCall, toJSONSchema, type AgentTool } from "./agent.tool";

const seen: unknown[] = [];
const echo: AgentTool<{ text: string }> = {
  name: "echo",
  description: "Echo.",
  parameters: Schema.Struct({ text: Schema.String }),
  execute: ({ text }) => Effect.succeed({ echoed: text }),
};
const broken: AgentTool = {
  name: "broken",
  description: "Fails.",
  execute: () => Effect.fail(new AgentToolError({ tool: "broken", message: "offline" })),
};
const raw: AgentTool<{ text: number }> = {
  name: "raw",
  description: "Raw JSON Schema, not decoded.",
  // A schema the args would fail, to show it is not used when inputSchemaJSON is set.
  parameters: Schema.Struct({ text: Schema.Number }),
  inputSchemaJSON: { type: "object", properties: {} },
  execute: (args) => Effect.sync(() => (seen.push(args), "ran")),
};
const tools = new Map<string, AgentTool>([echo, broken, raw].map((t) => [t.name, t as AgentTool]));
const run = (name: string, args: unknown) =>
  Effect.runPromise(runToolCall((n) => tools.get(n), name, args));

describe("runToolCall", () => {
  it("runs a tool with its decoded args", async () => {
    expect(await run("echo", { text: "hi" })).toEqual({ ok: true, output: { echoed: "hi" } });
  });
  it("names an unknown tool", async () => {
    expect(await run("nope", {})).toEqual({ ok: false, kind: "unknown", message: 'unknown tool "nope"' });
  });
  it("refuses args its parameters do not decode", async () => {
    expect(await run("echo", { text: 3 })).toMatchObject({
      ok: false,
      kind: "invalid_args",
      message: expect.stringMatching(/^invalid args: /),
    });
  });
  it("keeps the failure's own error", async () => {
    const out = await run("broken", {});
    expect(out).toMatchObject({ ok: false, kind: "failed", message: "offline" });
    expect(out.ok === false && out.kind === "failed" && out.error).toBeInstanceOf(AgentToolError);
  });
  it("passes args through for a tool with inputSchemaJSON, {} when there are none", async () => {
    seen.length = 0;
    expect(await run("raw", { text: "not a number" })).toEqual({ ok: true, output: "ran" });
    expect(await run("raw", undefined)).toEqual({ ok: true, output: "ran" });
    expect(seen).toEqual([{ text: "not a number" }, {}]);
  });
});

describe("fromPromiseTool", () => {
  it("keeps owner and readOnly, and leaves them out when unset", () => {
    const base = { name: "t", description: "T.", execute: async () => 1 };
    expect(fromPromiseTool({ ...base, owner: "demo", readOnly: true })).toMatchObject({
      owner: "demo",
      readOnly: true,
    });
    const bare = fromPromiseTool(base);
    expect("owner" in bare || "readOnly" in bare).toBe(false);
  });
});

describe("toJSONSchema", () => {
  it("says a tool with no parameters takes an empty object", () => {
    expect(toJSONSchema(Schema.Struct({}))).toEqual({ type: "object", properties: {} });
  });

  it("keeps the fields of a tool that has some", () => {
    const out = toJSONSchema(Schema.Struct({ text: Schema.String }));
    expect(out.type).toBe("object");
    expect(Object.keys(out.properties as object)).toEqual(["text"]);
  });
});
