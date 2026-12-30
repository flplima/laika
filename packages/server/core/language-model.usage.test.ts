import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicUsage, apiKeyAuth, makeAnthropicLanguageModel } from "./language-model.anthropic";
import { fakeTokens, fakeUsage, makeFakeLanguageModel } from "./language-model.fake";
import { geminiUsage, makeGeminiLanguageModel } from "./language-model.gemini";
import { makeOpenAILanguageModel, openaiUsage } from "./language-model.openai";
import { addUsage, ZERO_USAGE, type AiChatOptions } from "./language-model.types";

/** Every model call's usage, mapped from what the vendor's response says. */

const reply = (body: unknown) => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(() => {
  vi.unstubAllGlobals();
});

const opts: AiChatOptions = { messages: [{ role: "user", content: "hi" }] };

describe("Anthropic usage", () => {
  it("maps usage, cached prompt tokens counted as input", async () => {
    reply({
      content: [{ type: "text", text: "hello" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 120,
        output_tokens: 30,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 4000,
      },
    });
    const out = await Effect.runPromise(makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat(opts));
    expect(out.text).toBe("hello");
    expect(out.usage).toEqual({ inputTokens: 5120, outputTokens: 30 });
  });

  it("no usage in the response: none reported", async () => {
    reply({ content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" });
    const out = await Effect.runPromise(makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat(opts));
    expect(out.usage).toBeUndefined();
    expect(anthropicUsage({ input_tokens: 5 })).toEqual({ inputTokens: 5, outputTokens: 0 });
  });
});

describe("OpenAI usage", () => {
  it("maps prompt and completion tokens", async () => {
    reply({
      choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 50, completion_tokens: 7, total_tokens: 57 },
    });
    const out = await Effect.runPromise(makeOpenAILanguageModel("k", "m").chat(opts));
    expect(out.usage).toEqual({ inputTokens: 50, outputTokens: 7 });
  });

  it("no usage in the response: none reported", async () => {
    reply({ choices: [{ message: { content: "hello" }, finish_reason: "stop" }] });
    const out = await Effect.runPromise(makeOpenAILanguageModel("k", "m").chat(opts));
    expect(out.usage).toBeUndefined();
    expect(openaiUsage({ prompt_tokens: Number.NaN, completion_tokens: 3 })).toEqual({
      inputTokens: 0,
      outputTokens: 3,
    });
  });
});

describe("Gemini usage", () => {
  it("maps usageMetadata, thoughts counted as output", async () => {
    reply({
      candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: 80,
        candidatesTokenCount: 12,
        thoughtsTokenCount: 40,
        toolUsePromptTokenCount: 5,
        totalTokenCount: 137,
      },
    });
    const out = await Effect.runPromise(makeGeminiLanguageModel("k", "m").chat(opts));
    expect(out.usage).toEqual({ inputTokens: 85, outputTokens: 52 });
  });

  it("no usageMetadata: none reported", async () => {
    reply({ candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }] });
    const out = await Effect.runPromise(makeGeminiLanguageModel("k", "m").chat(opts));
    expect(out.usage).toBeUndefined();
    expect(geminiUsage({ candidatesTokenCount: 2 })).toEqual({ inputTokens: 0, outputTokens: 2 });
  });
});

describe("fake usage", () => {
  it("counts one token per 4 chars, in and out, the same every time", async () => {
    const chat: AiChatOptions = {
      system: "be brief",
      messages: [
        { role: "user", content: "hello there" },
        { role: "assistant", content: "", toolCalls: [{ id: "1", name: "look", args: { q: "x" } }] },
        { role: "tool", toolCallId: "1", content: "found" },
      ],
    };
    const fake = makeFakeLanguageModel(null);
    const a = await Effect.runPromise(fake.chat(chat));
    const b = await Effect.runPromise(fake.chat(chat));
    expect(a.usage).toEqual(b.usage);
    const input = "be brief" + "hello there" + "" + "look" + JSON.stringify({ q: "x" }) + "found";
    expect(a.usage).toEqual({ inputTokens: fakeTokens(input), outputTokens: fakeTokens(a.text) });
    expect(fakeUsage(chat, "1234")).toMatchObject({ outputTokens: 1 });
    expect(fakeTokens("12345")).toBe(2);
  });
});

describe("addUsage", () => {
  it("adds; an unknown call counts as zero", () => {
    const one = addUsage(ZERO_USAGE, { inputTokens: 3, outputTokens: 4 });
    expect(addUsage(one, undefined)).toEqual({ inputTokens: 3, outputTokens: 4 });
    expect(addUsage(one, one)).toEqual({ inputTokens: 6, outputTokens: 8 });
  });
});
