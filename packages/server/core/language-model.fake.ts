import { Effect } from "effect";
import type { LanguageModelAdapter } from "./language-model.service";
import type { AiChatOptions, AiUsage } from "./language-model.types";

// ---------------------------------------------------------------------------
// fake — the offline provider.
//
// Selected with AI_PROVIDER=fake. It makes no network call at all, which is the
// whole point: the root `tests/` e2e suite boots a real server and drives the
// real pipeline through the real clients, and the ONLY thing it wants to opt
// out of is paying a vendor per token. Stubbing at this seam (rather than, say,
// intercepting HTTP) keeps every other layer honest — ingest, the event log,
// the classifier, skill dispatch, thinking status and SSE all run for real.
//
// The reply is derived from the prompt rather than constant, so a test can
// assert that the answer it got back belongs to the message it sent — a
// constant would pass even if the server replied to the wrong conversation.
// Set FAKE_AI_RESPONSE to pin an exact string instead.
// ---------------------------------------------------------------------------

/** Marks every fake reply, so one can never be mistaken for a real model's. */
export const FAKE_AI_PREFIX = "[fake-ai]";

const fakeReply = (prompt: string, override: string | null): string => {
  if (override) return override;
  // The last non-empty line of a composed prompt is the most recent turn (see
  // the conversational fallback in skills/skills.dispatcher.ts, which appends
  // the history in order), so echoing it is both deterministic and traceable.
  const lastLine =
    prompt
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? "";
  return `${FAKE_AI_PREFIX} ${lastLine}`.trim();
};

/** Fake tokens: one per 4 chars, rounded up, as a rough real tokenizer counts. */
export const fakeTokens = (text: string): number => Math.ceil(text.length / 4);

/**
 * What a fake chat call "spends": its system prompt, every message (tool
 * calls' args included) and the tool specs in, the reply out. Deterministic,
 * so a test or the e2e suite can predict a thread's total.
 */
export const fakeUsage = (opts: AiChatOptions, reply: string): AiUsage => {
  let input = opts.system ?? "";
  for (const m of opts.messages) {
    input += m.content;
    if (m.role === "assistant") for (const c of m.toolCalls ?? []) input += c.name + JSON.stringify(c.args ?? {});
  }
  for (const t of opts.tools ?? []) input += t.name + t.description;
  return { inputTokens: fakeTokens(input), outputTokens: fakeTokens(reply) };
};

/**
 * The offline adapter (`AI_PROVIDER=fake`). No tool calls, ever: the Agent
 * loop keeps going while a response asks for tools, so a fake that invented
 * one would spin.
 */
export const makeFakeLanguageModel = (
  override: string | null,
): LanguageModelAdapter => ({
  vendor: "fake",
  model: "fake",
  generateText: (prompt) => Effect.succeed(fakeReply(prompt, override)),
  chat: (opts) => {
    const last = [...opts.messages].reverse().find((m) => m.role === "user");
    const text = fakeReply(last && "content" in last ? last.content : "", override);
    opts.onText?.(text);
    return Effect.succeed({
      text,
      toolCalls: [],
      stopReason: "end_turn" as const,
      usage: fakeUsage(opts, text),
    });
  },
  analyzeFile: (bytes, _prompt, opts) =>
    Effect.succeed(
      fakeReply(
        `analysis of ${opts.filename ?? "file"} (${opts.mimeType}, ${bytes.byteLength} bytes)`,
        override,
      ),
    ),
});
