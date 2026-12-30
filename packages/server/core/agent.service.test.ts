import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { TestConfigLayer } from "../tests/test-runtime";
import { Agent } from "./agent.service";
import { endRun, type AgentTool } from "./agent.tool";
import { WRITTEN_CALL_FAILURE, WRITTEN_CALL_NUDGE } from "./agent.written-call";
import type { LanguageModelShape } from "./language-model.service";
import type { AiChatOptions, AiChatResponse } from "./language-model.types";

/** A model that answers from a script, one response per chat call. */
const scripted = (responses: ReadonlyArray<AiChatResponse>) => {
  const seen: AiChatOptions[] = [];
  const model = {
    id: "fake:scripted",
    vendor: "fake",
    model: "scripted",
    chat: (opts: AiChatOptions) => {
      seen.push({ ...opts, messages: [...opts.messages] });
      const next = responses[seen.length - 1];
      return Effect.succeed(next ?? { text: "out of script", toolCalls: [], stopReason: "end_turn" });
    },
  } as unknown as LanguageModelShape;
  return { model, seen };
};

const text = (t: string): AiChatResponse => ({ text: t, toolCalls: [], stopReason: "end_turn" });
const call = (name: string, args: unknown): AiChatResponse => ({
  text: "",
  toolCalls: [{ id: `c-${name}`, name, args }],
  stopReason: "tool_use",
});

const scheduleTool = (ran: string[]): AgentTool<{ in: string }> => ({
  name: "schedule_followup",
  description: "schedule",
  parameters: Schema.Struct({ in: Schema.String }),
  execute: (args) =>
    Effect.sync(() => {
      ran.push(args.in);
      return { next: "2026-11-28 23:29" };
    }),
});

const runAgent = (responses: ReadonlyArray<AiChatResponse>) => {
  const ran: string[] = [];
  const { model, seen } = scripted(responses);
  const layer = Agent.Default.pipe(
    Layer.provide(TestConfigLayer({ AI_PROVIDER: "fake", FAKE_AI_RESPONSE: "x" })),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const agent = yield* Agent;
      return yield* agent.run({
        goal: "check again in 5 min",
        tools: [scheduleTool(ran) as AgentTool],
        languageModel: model,
        brief: false,
      });
    }).pipe(Effect.provide(layer)),
  ).then((result) => ({ result, ran, seen }));
};

describe("Agent.run, a tool call written as text", () => {
  it("nudges once, then takes the real call", async () => {
    const { result, ran, seen } = await runAgent([
      text("[called schedule_followup{in:5m}]\n\nI'll check again at 13:33."),
      call("schedule_followup", { in: "5m" }),
      text("I'll check again at 23:29."),
    ]);
    expect(result).toMatchObject({ stopReason: "completed", answer: "I'll check again at 23:29." });
    expect(ran).toEqual(["5m"]);
    const nudge = seen[1]!.messages[seen[1]!.messages.length - 1]!;
    expect(nudge).toEqual({ role: "user", content: WRITTEN_CALL_NUDGE });
    // The written call is recorded as a step, never as the final answer.
    expect(result.steps[0]).toMatchObject({ index: 0 });
    expect(result.steps[0]!.final).toBeUndefined();
  });

  it("ends the run as failed when it writes one again", async () => {
    const { result, ran } = await runAgent([
      text("schedule_followup(in='5m')\nOK, checking again in 5 min."),
      text("[called schedule_followup{in:5m}] Done, checking in 5 min."),
    ]);
    expect(result.stopReason).toBe("tool_error");
    expect(result.answer).toBe(WRITTEN_CALL_FAILURE);
    expect(result.answer).not.toContain("OK");
    expect(ran).toEqual([]);
  });

  it("leaves prose that only names a tool alone", async () => {
    const { result, seen } = await runAgent([
      text("I can use schedule_followup if you want a later check."),
    ]);
    expect(result).toMatchObject({ stopReason: "completed" });
    expect(seen).toHaveLength(1);
  });
});

describe("Agent.run, a tool that ends the run", () => {
  it("finishes the round, gives the model the tool's result, and stops as needs_input", async () => {
    const ran: string[] = [];
    const asker: AgentTool<{ q: string }> = {
      name: "ask_user",
      description: "ask",
      parameters: Schema.Struct({ q: Schema.String }),
      execute: (args) =>
        Effect.sync(() => {
          ran.push(`ask:${args.q}`);
          return endRun({ status: "asked" });
        }),
    };
    const { model, seen } = scripted([
      {
        text: "I need to ask.",
        toolCalls: [
          { id: "c1", name: "ask_user", args: { q: "which?" } },
          { id: "c2", name: "schedule_followup", args: { in: "5m" } },
        ],
        stopReason: "tool_use",
      },
      text("never asked"),
    ]);
    const layer = Agent.Default.pipe(
      Layer.provide(TestConfigLayer({ AI_PROVIDER: "fake", FAKE_AI_RESPONSE: "x" })),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* Agent;
        return yield* agent.run({
          goal: "do it",
          tools: [asker as AgentTool, scheduleTool(ran) as AgentTool],
          languageModel: model,
          brief: false,
        });
      }).pipe(Effect.provide(layer)),
    );
    expect(result).toMatchObject({ stopReason: "needs_input", answer: "I need to ask." });
    // The rest of the round ran; the model was not asked again.
    expect(ran).toEqual(["ask:which?", "5m"]);
    expect(seen).toHaveLength(1);
    expect(result.steps[0]!.toolCalls![0]).toMatchObject({ name: "ask_user", result: { status: "asked" } });
  });
});

describe("Agent.run, more input between steps", () => {
  const runWith = (
    responses: ReadonlyArray<AiChatResponse>,
    moreInput: () => Effect.Effect<ReadonlyArray<string>>,
  ) => {
    const ran: string[] = [];
    const { model, seen } = scripted(responses);
    const layer = Agent.Default.pipe(
      Layer.provide(TestConfigLayer({ AI_PROVIDER: "fake", FAKE_AI_RESPONSE: "x" })),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* Agent;
        return yield* agent.run({
          goal: "watch the build",
          tools: [scheduleTool(ran) as AgentTool],
          languageModel: model,
          brief: false,
          moreInput,
        });
      }).pipe(Effect.provide(layer)),
    ).then((result) => ({ result, seen }));
  };

  it("adds what came in after a tool round as one user turn before the next call", async () => {
    let asked = 0;
    const { result, seen } = await runWith(
      [call("schedule_followup", { in: "5m" }), text("done, and I saw the note")],
      () =>
        Effect.sync(() => {
          asked++;
          return asked === 1 ? ["also check the tests", "and the lint"] : [];
        }),
    );
    expect(result.stopReason).toBe("completed");
    // Asked once: after the tool round, never after the final answer.
    expect(asked).toBe(1);
    const last = seen[1]!.messages[seen[1]!.messages.length - 1]!;
    expect(last).toEqual({ role: "user", content: "also check the tests\n\nand the lint" });
    expect(seen[1]!.messages[seen[1]!.messages.length - 2]!.role).toBe("tool");
  });

  it("adds nothing when nothing came", async () => {
    const { seen } = await runWith(
      [call("schedule_followup", { in: "5m" }), text("done")],
      () => Effect.succeed([]),
    );
    expect(seen[1]!.messages[seen[1]!.messages.length - 1]!.role).toBe("tool");
  });
});

describe("Agent.run usage", () => {
  const spent = (r: AiChatResponse, inputTokens: number, outputTokens: number): AiChatResponse => ({
    ...r,
    usage: { inputTokens, outputTokens },
  });
  const runBudget = (responses: ReadonlyArray<AiChatResponse>, tokenBudget?: number) => {
    const { model, seen } = scripted(responses);
    const layer = Agent.Default.pipe(
      Layer.provide(TestConfigLayer({ AI_PROVIDER: "fake", FAKE_AI_RESPONSE: "x" })),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* Agent;
        return yield* agent.run({
          goal: "watch the build",
          tools: [scheduleTool([]) as AgentTool],
          languageModel: model,
          brief: false,
          ...(tokenBudget !== undefined ? { tokenBudget } : {}),
        });
      }).pipe(Effect.provide(layer)),
    ).then((result) => ({ result, seen }));
  };

  it("sums every call's usage; a call that reports none counts as zero", async () => {
    const { result } = await runBudget([
      spent(call("schedule_followup", { in: "5m" }), 100, 10),
      call("schedule_followup", { in: "6m" }),
      spent(text("done"), 300, 30),
    ]);
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toEqual({ inputTokens: 400, outputTokens: 40 });
  });

  it("stops before the next call once the token budget is spent", async () => {
    const { result, seen } = await runBudget(
      [
        spent({ ...call("schedule_followup", { in: "5m" }), text: "checking" }, 500, 50),
        spent(call("schedule_followup", { in: "6m" }), 500, 50),
        spent(text("done"), 1, 1),
      ],
      1000,
    );
    expect(result.stopReason).toBe("token_limit");
    expect(result.answer).toBe("checking");
    expect(result.usage).toEqual({ inputTokens: 1000, outputTokens: 100 });
    expect(seen).toHaveLength(2);
  });

  it("the first call always goes out, whatever the budget", async () => {
    const { result, seen } = await runBudget([spent(text("done"), 5, 5)], 0);
    expect(result.stopReason).toBe("completed");
    expect(seen).toHaveLength(1);
  });
});

describe("Agent.run, the answer while it is written", () => {
  /** A model that reports each response's text before returning it. */
  const writing = (responses: ReadonlyArray<AiChatResponse>) => {
    let n = 0;
    return {
      id: "fake:writing",
      vendor: "fake",
      model: "writing",
      chat: (opts: AiChatOptions) => {
        const next = responses[n++] ?? text("out of script");
        if (next.text) opts.onText?.(next.text);
        return Effect.succeed(next);
      },
    } as unknown as LanguageModelShape;
  };
  const run = (responses: ReadonlyArray<AiChatResponse>) => {
    const seen: string[] = [];
    const layer = Agent.Default.pipe(
      Layer.provide(TestConfigLayer({ AI_PROVIDER: "fake", FAKE_AI_RESPONSE: "x" })),
    );
    return Effect.runPromise(
      Effect.gen(function* () {
        const agent = yield* Agent;
        return yield* agent.run({
          goal: "what is next?",
          tools: [scheduleTool([]) as AgentTool],
          languageModel: writing(responses),
          onText: (t) => seen.push(t),
        });
      }).pipe(Effect.provide(layer)),
    ).then((result) => ({ result, seen }));
  };

  it("passes the text on, and takes back what a turn wrote before calling a tool", async () => {
    const { result, seen } = await run([
      { text: "Let me look.", toolCalls: [{ id: "c1", name: "schedule_followup", args: { in: "5m" } }], stopReason: "tool_use" },
      text("Done: in 5 minutes."),
    ]);
    expect(seen).toEqual(["Let me look.", "", "Done: in 5 minutes."]);
    expect(result.answer).toBe("Done: in 5 minutes.");
  });
});
