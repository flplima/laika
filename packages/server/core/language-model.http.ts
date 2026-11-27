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

export const collectSystem = (opts: AiChatOptions): string | undefined => {
  const fromMessages = opts.messages
    .filter((m) => m.role === "system")
    .map((m) => (m.role === "system" ? m.content : ""))
    .filter((s) => s.length > 0)
    .join("\n\n");
  const combined = [opts.system, fromMessages].filter(Boolean).join("\n\n");
  return combined.length > 0 ? combined : undefined;
};
