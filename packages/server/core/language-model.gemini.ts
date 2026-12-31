import { Effect } from "effect";
import { LanguageModelError } from "../runtime/runtime.errors";
import type {
  AiUsage,
  AiChatOptions,
  AiChatResponse,
  AiStopReason,
  AiToolCall,
  GenerateOptions,
  AnalyzeFileOptions,
} from "./language-model.types";
import { tokenCount } from "./language-model.types";
import type { LanguageModelAdapter } from "./language-model.service";
import { collectSystem, httpJson, httpSse } from "./language-model.http";

/**
 * The Gemini adapter: generateContent, native functionCall parts, and inline
 * file input (PDFs, images), which is why `analyzeFile` lives here only.
 */

/**
 * MIME types Gemini accepts inline. Anything else (a .docx, a .zip) is refused
 * up front: sending it yields a 400 that reads like a transient API failure,
 * and a clear "unsupported" is far easier to act on.
 */
const GEMINI_INLINE_PREFIXES = ["image/", "text/", "audio/", "video/"] as const;
const GEMINI_INLINE_EXACT = new Set([
  "application/pdf",
  "application/json",
  "application/xml",
  "application/rtf",
]);

export const isGeminiInlineSupported = (mimeType: string): boolean => {
  const type = mimeType.split(";")[0].trim().toLowerCase();
  return (
    GEMINI_INLINE_EXACT.has(type) ||
    GEMINI_INLINE_PREFIXES.some((p) => type.startsWith(p))
  );
};

const analyzeFileGemini = (
  apiKey: string,
  model: string,
  bytes: Uint8Array,
  prompt: string,
  opts: AnalyzeFileOptions,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    if (!isGeminiInlineSupported(opts.mimeType)) {
      return yield* Effect.fail(
        new LanguageModelError({
          message: `Gemini cannot read ${opts.mimeType} inline (${opts.filename ?? "file"})`,
        }),
      );
    }
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: opts.mimeType.split(";")[0].trim(),
                data: Buffer.from(bytes).toString("base64"),
              },
            },
          ],
        },
      ],
    };
    type GeminiResponse = {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const data = yield* httpJson<GeminiResponse>(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      "Gemini (analyzeFile)",
    );
    const content = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("");
    if (content === undefined) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No content in Gemini analyzeFile response" }),
      );
    }
    return content.trim();
  });

/**
 * How much a thinking model thinks before it answers (`low`, `medium`,
 * `high`; the vendor's names). Unset: the model's own default.
 */
const withThinking = (
  body: Record<string, unknown>,
  thinkingLevel: string | undefined,
): void => {
  if (!thinkingLevel) return;
  body.generationConfig = {
    ...(body.generationConfig as Record<string, unknown> | undefined),
    thinkingConfig: { thinkingLevel },
  };
};

const callGemini = (
  apiKey: string,
  model: string,
  prompt: string,
  options: GenerateOptions | undefined,
  thinkingLevel?: string,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    const body: Record<string, unknown> = {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    };
    if (options?.stopChar && options.stopChar.length > 0) {
      body.generationConfig = { stopSequences: options.stopChar };
    }
    withThinking(body, thinkingLevel);
    type GeminiResponse = {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const data = yield* httpJson<GeminiResponse>(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      "Gemini",
    );
    const content = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("");
    if (!content) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No content in Gemini response" }),
      );
    }
    return content.trim();
  });

/**
 * Gemini's `function_declarations[].parameters` accepts only a restricted
 * OpenAPI-3.0 subset and 400s on JSON-Schema-only keywords that Effect's
 * `JSONSchema.make` emits (`$id`, `$schema`, `$defs`, `additionalProperties`,
 * …). Deep-strip those keys. Returns `undefined` for an empty object schema so
 * no-arg tools omit `parameters` entirely.
 */
const GEMINI_UNSUPPORTED_KEYS = new Set([
  "$id",
  "$schema",
  "$defs",
  "$ref",
  "definitions",
  "additionalProperties",
  "$comment",
  // Constraints on an object's keys and cross-field rules: JSON Schema only.
  "propertyNames",
  "unevaluatedProperties",
  "dependentRequired",
  "dependentSchemas",
]);

/**
 * Keys whose value is a MAP of name → schema rather than a schema itself.
 *
 * The distinction matters: inside `properties`, the keys are user-chosen
 * property names, not JSON-Schema keywords. A tool with a parameter genuinely
 * named `const` (or `$ref`) must not have it rewritten or stripped.
 */
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties"]);

const sanitizeSchemaMap = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return sanitizeGeminiSchema(value);
  }
  const out: Record<string, unknown> = {};
  for (const [name, schema] of Object.entries(
    value as Record<string, unknown>,
  )) {
    out[name] = sanitizeGeminiSchema(schema);
  }
  return out;
};

const sanitizeGeminiSchema = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
  if (!value || typeof value !== "object") return value;

  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (GEMINI_UNSUPPORTED_KEYS.has(k)) continue;
    if (k === "const") continue; // rewritten below, not copied through
    out[k] = SCHEMA_MAP_KEYS.has(k)
      ? sanitizeSchemaMap(v)
      : sanitizeGeminiSchema(v);
  }

  // `const` is JSON-Schema-only; OpenAPI 3.0 (Gemini's subset) has no such
  // field and 400s on it — which is exactly how every MCP tool using a
  // discriminated union used to take the whole request down, since one bad
  // tool schema fails the entire `tools` payload rather than just itself.
  //
  // A single-value `enum` means the same thing and IS supported, so rewrite
  // instead of dropping: dropping would silently widen a discriminator to "any
  // string" and invite the model to invent a value. Gemini only accepts `enum`
  // on a STRING type, so a non-string const keeps its type and loses only the
  // constraint.
  if ("const" in obj && obj.const !== undefined) {
    const literal = obj.const;
    if (typeof literal === "string") {
      out.enum = [literal];
      out.type = "string";
    } else if (out.type === undefined) {
      out.type =
        typeof literal === "number"
          ? "number"
          : typeof literal === "boolean"
            ? "boolean"
            : "string";
    }
  }
  return out;
};

export const geminiParameters = (
  schema: Record<string, unknown>,
): Record<string, unknown> | undefined => {
  const clean = sanitizeGeminiSchema(schema) as Record<string, unknown>;
  const props = clean.properties as Record<string, unknown> | undefined;
  // Gemini requires `parameters` to be a non-empty OBJECT schema. A no-arg tool
  // (empty `Schema.Struct({})`) serializes to a typeless `anyOf` with no
  // properties — omit `parameters` entirely so the tool registers as no-arg.
  if (clean.type !== "object" || !props || Object.keys(props).length === 0) {
    return undefined;
  }
  return clean;
};

const chatGemini = (
  apiKey: string,
  model: string,
  opts: AiChatOptions,
  thinkingLevel?: string,
): Effect.Effect<AiChatResponse, LanguageModelError> =>
  Effect.gen(function* () {
    // Side-map id → name so tool-result messages can be converted to Gemini's
    // functionResponse (which is keyed by name, not id).
    const idToName = new Map<string, string>();
    for (const m of opts.messages) {
      if (m.role === "assistant" && m.toolCalls) {
        for (const tc of m.toolCalls) idToName.set(tc.id, tc.name);
      }
    }

    type GeminiPart =
      | { text: string }
      | {
          functionCall: { name: string; args: unknown };
          thoughtSignature?: string;
        }
      | {
          functionResponse: { name: string; response: Record<string, unknown> };
        };
    type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

    const contents: GeminiContent[] = [];
    for (const m of opts.messages) {
      if (m.role === "system") continue;
      if (m.role === "user") {
        contents.push({ role: "user", parts: [{ text: m.content }] });
      } else if (m.role === "assistant") {
        const parts: GeminiPart[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const tc of m.toolCalls ?? []) {
          parts.push({
            functionCall: { name: tc.name, args: (tc.args ?? {}) as unknown },
            // Echo Gemini's opaque thought signature so thinking models accept
            // the multi-turn tool history (omitted → 400).
            ...(tc.signature ? { thoughtSignature: tc.signature } : {}),
          });
        }
        if (parts.length > 0) contents.push({ role: "model", parts });
      } else {
        const name = idToName.get(m.toolCallId) ?? "unknown_tool";
        let response: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(m.content);
          response =
            parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : { result: parsed };
        } catch {
          response = { result: m.content };
        }
        contents.push({
          role: "user",
          parts: [{ functionResponse: { name, response } }],
        });
      }
    }

    const body: Record<string, unknown> = { contents };
    const system = collectSystem(opts);
    if (system) {
      body.systemInstruction = { role: "system", parts: [{ text: system }] };
    }
    if (opts.maxTokens) {
      body.generationConfig = { maxOutputTokens: opts.maxTokens };
    }
    withThinking(body, thinkingLevel);
    if (opts.tools && opts.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: opts.tools.map((t) => {
            const parameters = geminiParameters(t.inputSchemaJSON);
            return {
              name: t.name,
              description: t.description,
              ...(parameters ? { parameters } : {}),
            };
          }),
        },
      ];
      const mode =
        opts.toolChoice === "required"
          ? "ANY"
          : opts.toolChoice === "none"
            ? "NONE"
            : "AUTO";
      body.toolConfig = { functionCallingConfig: { mode } };
    }

    type GeminiResp = {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: unknown };
            thoughtSignature?: string;
          }>;
        };
        finishReason?: string;
      }>;
      usageMetadata?: GeminiUsage;
    };
    const base = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}`;
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    };
    type GeminiCandidate = NonNullable<GeminiResp["candidates"]>[number];
    let cand: GeminiCandidate | undefined;
    let usageMetadata: GeminiUsage | undefined;
    const onText = opts.onText;
    if (onText) {
      // The same answer in pieces: each event is a response holding the
      // parts written since the last one.
      const parts: NonNullable<NonNullable<GeminiCandidate["content"]>["parts"]> = [];
      let finishReason: string | undefined;
      let seen = false;
      let written = "";
      yield* httpSse(
        `${base}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`,
        init,
        "Gemini",
        (raw) => {
          const chunk = raw as GeminiResp;
          if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
          const c = chunk.candidates?.[0];
          if (!c) return;
          seen = true;
          if (c.finishReason) finishReason = c.finishReason;
          for (const part of c.content?.parts ?? []) {
            parts.push(part);
            if (typeof part.text === "string" && part.text) {
              written += part.text;
              onText(written);
            }
          }
        },
      );
      if (seen) cand = { content: { parts }, finishReason };
    } else {
      const data = yield* httpJson<GeminiResp>(
        `${base}:generateContent?key=${encodeURIComponent(apiKey)}`,
        init,
        "Gemini",
      );
      cand = data.candidates?.[0];
      usageMetadata = data.usageMetadata;
    }
    if (!cand) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No candidates in Gemini response" }),
      );
    }
    let text = "";
    const toolCalls: AiToolCall[] = [];
    let idCounter = 0;
    for (const part of cand.content?.parts ?? []) {
      if (typeof part.text === "string") text += part.text;
      if (part.functionCall) {
        toolCalls.push({
          id: `gemini-${idCounter++}`,
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
          ...(part.thoughtSignature
            ? { signature: part.thoughtSignature }
            : {}),
        });
      }
    }
    const stopReason: AiStopReason =
      toolCalls.length > 0
        ? "tool_use"
        : cand.finishReason === "MAX_TOKENS"
          ? "max_tokens"
          : "end_turn";

    const usage = geminiUsage(usageMetadata);
    return { text: text.trim(), toolCalls, stopReason, ...(usage ? { usage } : {}) };
  });

/** A response's `usageMetadata`; thinking models bill thoughts as output. */
export interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  toolUsePromptTokenCount?: number;
}

export const geminiUsage = (u: GeminiUsage | undefined): AiUsage | undefined =>
  u
    ? {
        inputTokens: tokenCount(u.promptTokenCount) + tokenCount(u.toolUsePromptTokenCount),
        outputTokens: tokenCount(u.candidatesTokenCount) + tokenCount(u.thoughtsTokenCount),
      }
    : undefined;

/**
 * `thinkingLevel` holds for the adapter's own model only: a call that names
 * another model id gets that model's default, since not every model takes
 * every level.
 */
export const makeGeminiLanguageModel = (
  apiKey: string,
  model: string,
  thinkingLevel?: string,
): LanguageModelAdapter => ({
  vendor: "gemini",
  model,
  generateText: (prompt, options) =>
    callGemini(
      apiKey,
      options?.model ?? model,
      prompt,
      options,
      (options?.model ?? model) === model ? thinkingLevel : undefined,
    ),
  chat: (opts) =>
    chatGemini(
      apiKey,
      opts.model ?? model,
      opts,
      (opts.model ?? model) === model ? thinkingLevel : undefined,
    ),
  analyzeFile: (bytes, prompt, opts) =>
    analyzeFileGemini(apiKey, opts.model ?? model, bytes, prompt, opts),
});
