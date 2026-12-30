/**
 * Vendor-neutral LanguageModel types: prompts, chat messages, tool use.
 *
 * These are the shapes `LanguageModel.chat()` and `generateText()` take and
 * return. Each adapter (`language-model.<vendor>.ts`) maps them to and from
 * its own native representation (Anthropic tool_use blocks, OpenAI
 * tool_calls, Gemini functionCall parts).
 */

/** A structured single-shot prompt; composed into one string by the caller. */
export interface AiPrompt {
  actLike?: string;
  task: string;
  examples?: string[];
  important?: string;
}

export interface GenerateOptions {
  stopChar?: string[];
  /** Overrides the adapter's model for this one call. */
  model?: string;
}

export interface AnalyzeFileOptions {
  mimeType: string;
  filename?: string;
  /** Overrides the configured model — use a vision-capable one. */
  model?: string;
}

/**
 * The vendors a LanguageModel adapter exists for. `fake` is not a vendor: it
 * answers offline from the prompt so the e2e suite can drive the real
 * pipeline without a bill (see `language-model.fake.ts`).
 */
export type LanguageModelVendor = "openai" | "gemini" | "anthropic" | "fake";

export type AiRole = "user" | "assistant" | "system" | "tool";

export interface AiToolCall {
  /** Provider-assigned id used to correlate the call with its tool message. */
  readonly id: string;
  readonly name: string;
  /** Parsed JSON args (never the raw string). */
  readonly args: unknown;
  /**
   * Opaque provider continuation token that must be echoed back verbatim on the
   * next turn. Gemini's thinking models return a `thoughtSignature` on
   * functionCall parts and 400 if it isn't sent back. Unused by other providers.
   */
  readonly signature?: string;
}

export type AiMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: ReadonlyArray<AiToolCall>;
    }
  | { readonly role: "system"; readonly content: string }
  | {
      readonly role: "tool";
      readonly toolCallId: string;
      readonly content: string;
    };

export interface AiToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON-Schema object derived from an effect/Schema. */
  readonly inputSchemaJSON: Record<string, unknown>;
}

export type AiStopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence";

/**
 * Tokens one model call spent, as the vendor counted them. `inputTokens`
 * includes cached prompt tokens (read or written); `outputTokens` includes
 * thinking tokens.
 */
export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export const ZERO_USAGE: AiUsage = { inputTokens: 0, outputTokens: 0 };

/** The sum of two usages; an unknown one (`undefined`) counts as zero. */
export const addUsage = (a: AiUsage, b: AiUsage | undefined): AiUsage =>
  b
    ? { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens }
    : a;

/** A count from a vendor response: a finite number ≥ 0, else 0. */
export const tokenCount = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

export interface AiChatResponse {
  /** Assistant text content; empty string when only tool calls were emitted. */
  readonly text: string;
  readonly toolCalls: ReadonlyArray<AiToolCall>;
  readonly stopReason: AiStopReason;
  /** What the call spent; absent when the vendor's response did not say. */
  readonly usage?: AiUsage;
}

export interface AiChatOptions {
  readonly messages: ReadonlyArray<AiMessage>;
  readonly system?: string;
  readonly tools?: ReadonlyArray<AiToolSpec>;
  readonly toolChoice?: "auto" | "required" | "none";
  readonly model?: string;
  readonly maxTokens?: number;
  /**
   * Called while the answer is written, each time with the whole text so
   * far. An adapter that cannot stream never calls it; the response is the
   * same either way.
   */
  readonly onText?: (text: string) => void;
}
