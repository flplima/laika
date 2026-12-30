import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKeyAuth, makeAnthropicLanguageModel } from "./language-model.anthropic";
import { makeGeminiLanguageModel } from "./language-model.gemini";
import type { AiChatOptions } from "./language-model.types";

/**
 * A chat call with `onText` reads the answer as it is written and returns
 * the same response the plain call would.
 */

/** A fetch that answers with these server-sent events, cut at odd places. */
const stream = (events: ReadonlyArray<unknown>) => {
  const text = events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
afterEach(() => {
  vi.unstubAllGlobals();
});

const ask = (seen: string[]): AiChatOptions => ({
  messages: [{ role: "user", content: "hi" }],
  onText: (text) => seen.push(text),
});

describe("Anthropic, streamed", () => {
  it("reports the text as it grows and folds the events into one response", async () => {
    const fetch = stream([
      { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Olá, " } },
      { type: "ping" },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "tudo bem?" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]);
    const seen: string[] = [];
    const out = await Effect.runPromise(
      makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat(ask(seen)),
    );
    expect(seen).toEqual(["Olá, ", "Olá, tudo bem?"]);
    expect(out).toEqual({
      text: "Olá, tudo bem?",
      toolCalls: [],
      stopReason: "end_turn",
      usage: { inputTokens: 12, outputTokens: 9 },
    });
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).stream).toBe(true);
  });

  it("puts a tool call's arguments together from their pieces", async () => {
    stream([
      { type: "message_start", message: { usage: { input_tokens: 5 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checking." } },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "t1", name: "list", input: {} },
      },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"day":' } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"today"}' } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
    ]);
    const out = await Effect.runPromise(
      makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat(ask([])),
    );
    expect(out.text).toBe("Checking.");
    expect(out.toolCalls).toEqual([{ id: "t1", name: "list", args: { day: "today" } }]);
    expect(out.stopReason).toBe("tool_use");
  });

  it("fails on an error the stream carries", async () => {
    stream([
      { type: "message_start", message: {} },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]);
    const exit = await Effect.runPromiseExit(
      makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat(ask([])),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("overloaded_error: Overloaded");
  });

  it("without onText it asks for the whole answer at once", async () => {
    const fetch = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ content: [{ type: "text", text: "hi" }] }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    await Effect.runPromise(
      makeAnthropicLanguageModel(apiKeyAuth("k"), "m").chat({
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body)).stream).toBeUndefined();
  });
});

describe("Gemini, streamed", () => {
  it("reports the text as it grows, and keeps the calls and the usage", async () => {
    const fetch = stream([
      { candidates: [{ content: { parts: [{ text: "Você tem " }] } }] },
      { candidates: [{ content: { parts: [{ text: "duas tarefas." }] } }] },
      {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: "list", args: { n: 2 } }, thoughtSignature: "sig" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 8, thoughtsTokenCount: 2 },
      },
    ]);
    const seen: string[] = [];
    const out = await Effect.runPromise(makeGeminiLanguageModel("k", "m").chat(ask(seen)));
    expect(seen).toEqual(["Você tem ", "Você tem duas tarefas."]);
    expect(out).toEqual({
      text: "Você tem duas tarefas.",
      toolCalls: [{ id: "gemini-0", name: "list", args: { n: 2 }, signature: "sig" }],
      stopReason: "tool_use",
      usage: { inputTokens: 30, outputTokens: 10 },
    });
    expect(String(fetch.mock.calls[0]![0])).toContain(":streamGenerateContent?alt=sse");
  });

  it("fails when the stream holds no candidate", async () => {
    stream([{ usageMetadata: { promptTokenCount: 3 } }]);
    const exit = await Effect.runPromiseExit(makeGeminiLanguageModel("k", "m").chat(ask([])));
    expect(exit._tag).toBe("Failure");
  });
});
