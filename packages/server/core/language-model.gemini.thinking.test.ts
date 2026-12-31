import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeGeminiLanguageModel } from "./language-model.gemini";

/**
 * GEMINI_THINKING_LEVEL reaches the request of the adapter's own model, and
 * of no other.
 */

const answer = { candidates: [{ content: { parts: [{ text: "ok" }] } }] };
const stubFetch = () => {
  const fetch = vi.fn(
    async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(answer), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const sent = (fetch: ReturnType<typeof stubFetch>) =>
  JSON.parse(String(fetch.mock.calls[0]![1]!.body)) as {
    generationConfig?: Record<string, unknown>;
  };
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Gemini thinking level", () => {
  it("is sent with a chat call, beside the other generation settings", async () => {
    const fetch = stubFetch();
    await Effect.runPromise(
      makeGeminiLanguageModel("k", "m", "low").chat({
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 50,
      }),
    );
    expect(sent(fetch).generationConfig).toEqual({
      maxOutputTokens: 50,
      thinkingConfig: { thinkingLevel: "low" },
    });
  });

  it("is sent with generateText", async () => {
    const fetch = stubFetch();
    await Effect.runPromise(makeGeminiLanguageModel("k", "m", "low").generateText("hi"));
    expect(sent(fetch).generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "low" } });
  });

  it("is left out when unset, and for a call that names another model", async () => {
    const plain = stubFetch();
    await Effect.runPromise(makeGeminiLanguageModel("k", "m").generateText("hi"));
    expect(sent(plain).generationConfig).toBeUndefined();

    const other = stubFetch();
    await Effect.runPromise(
      makeGeminiLanguageModel("k", "m", "low").generateText("hi", { model: "other" }),
    );
    expect(sent(other).generationConfig).toBeUndefined();
  });
});
