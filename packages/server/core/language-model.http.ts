import { Effect } from "effect";
import { LanguageModelError } from "../runtime/runtime.errors";
import type { AiChatOptions, AiPrompt } from "./language-model.types";

/**
 * Helpers every LanguageModel adapter shares: JSON over fetch, prompt
 * composition, and folding system messages into one system prompt.
 */

export const composePrompt = (prompt: string | AiPrompt): string => {
  if (typeof prompt === "string") return prompt;
  const parts: string[] = [];
  if (prompt.actLike) parts.push(`Act like: ${prompt.actLike}`);
  parts.push(`Task: ${prompt.task}`);
  if (prompt.examples && prompt.examples.length > 0) {
    parts.push(
      `Examples:\n${prompt.examples.map((ex) => `- ${ex}`).join("\n")}`,
    );
  }
  if (prompt.important) parts.push(`Important: ${prompt.important}`);
  return parts.join("\n\n");
};

export const httpJson = <T>(
  url: string,
  init: RequestInit,
  label: string,
): Effect.Effect<T, LanguageModelError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: () => fetch(url, init),
      catch: (cause) =>
        new LanguageModelError({ message: `${label} request failed`, cause }),
    });
    if (!response.ok) {
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () =>
          new LanguageModelError({ message: `${label}: failed reading error body` }),
      });
      return yield* Effect.fail(
        new LanguageModelError({
          message: `${label} API error: ${response.status} ${response.statusText} - ${text}`,
        }),
      );
    }
    return yield* Effect.tryPromise({
      try: () => response.json() as Promise<T>,
      catch: (cause) =>
        new LanguageModelError({ message: `${label}: failed to parse response`, cause }),
    });
  });

/**
 * POST and read the answer as server-sent events: the JSON of each `data:`
 * line goes to `onData`, in order. Ends when the stream does. A line that is
 * not JSON (`[DONE]`, a comment) is skipped.
 */
export const httpSse = (
  url: string,
  init: RequestInit,
  label: string,
  onData: (data: unknown) => void,
): Effect.Effect<void, LanguageModelError> =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) => fetch(url, { ...init, signal }),
      catch: (cause) =>
        new LanguageModelError({ message: `${label} request failed`, cause }),
    });
    if (!response.ok || !response.body) {
      const text = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: () =>
          new LanguageModelError({ message: `${label}: failed reading error body` }),
      });
      return yield* Effect.fail(
        new LanguageModelError({
          message: `${label} API error: ${response.status} ${response.statusText} - ${text}`,
        }),
      );
    }
    const body = response.body;
    yield* Effect.tryPromise({
      try: async (signal) => {
        const reader = body.getReader();
        signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
        const decoder = new TextDecoder();
        let buffer = "";
        const line = (raw: string) => {
          if (!raw.startsWith("data:")) return;
          const payload = raw.slice(5).trim();
          if (!payload) return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            return;
          }
          onData(parsed);
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let at: number;
          while ((at = buffer.indexOf("\n")) >= 0) {
            line(buffer.slice(0, at).replace(/\r$/, ""));
            buffer = buffer.slice(at + 1);
          }
        }
        line(buffer.trim());
      },
      catch: (cause) =>
        new LanguageModelError({ message: `${label}: the stream broke`, cause }),
    });
  });

export const collectSystem = (opts: AiChatOptions): string | undefined => {
  const fromMessages = opts.messages
    .filter((m) => m.role === "system")
    .map((m) => (m.role === "system" ? m.content : ""))
    .filter((s) => s.length > 0)
    .join("\n\n");
  const combined = [opts.system, fromMessages].filter(Boolean).join("\n\n");
  return combined.length > 0 ? combined : undefined;
};
