import { Effect } from "effect";
import { LanguageModelError } from "../runtime/runtime.errors";
import type {
  AiUsage,
  AiChatOptions,
  AiChatResponse,
  AiStopReason,
  AiToolCall,
  GenerateOptions,
} from "./language-model.types";
import { tokenCount } from "./language-model.types";
import type { LanguageModelAdapter } from "./language-model.service";
import { httpJson } from "./language-model.http";

/** The OpenAI adapter: Chat Completions, native tool_calls. */

const callOpenAI = (
  apiKey: string,
  model: string,
  prompt: string,
  options: GenerateOptions | undefined,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: "user", content: prompt }],
    };
    if (options?.stopChar && options.stopChar.length > 0) {
      body.stop = options.stopChar;
    }
    type OpenAIResponse = {
      choices?: Array<{ message: { content: string } }>;
    };
    const data = yield* httpJson<OpenAIResponse>(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      },
      "OpenAI",
    );
    const content = data.choices?.[0]?.message.content;
    if (!content) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No content in OpenAI response" }),
      );
    }
    return content.trim();
  });

const chatOpenAI = (
  apiKey: string,
  model: string,
  opts: AiChatOptions,
): Effect.Effect<AiChatResponse, LanguageModelError> =>
  Effect.gen(function* () {
    type OpenAIMsg = {
      role: "system" | "user" | "assistant" | "tool";
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
      tool_call_id?: string;
    };
    const messages: OpenAIMsg[] = [];
    if (opts.system) messages.push({ role: "system", content: opts.system });
    for (const m of opts.messages) {
      if (m.role === "system") {
        messages.push({ role: "system", content: m.content });
      } else if (m.role === "user") {
        messages.push({ role: "user", content: m.content });
      } else if (m.role === "assistant") {
        const msg: OpenAIMsg = {
          role: "assistant",
          content: m.content || null,
        };
        if (m.toolCalls && m.toolCalls.length > 0) {
          msg.tool_calls = m.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args ?? {}),
            },
          }));
        }
        messages.push(msg);
      } else {
        messages.push({
          role: "tool",
          tool_call_id: m.toolCallId,
          content: m.content,
        });
      }
    }

    const body: Record<string, unknown> = { model, messages };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchemaJSON,
        },
      }));
      body.tool_choice = opts.toolChoice ?? "auto";
    }

    type OpenAIResp = {
      choices?: Array<{
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            type: string;
            function: { name: string; arguments: string };
          }>;
        };
        finish_reason?: string;
      }>;
      usage?: OpenAIUsage;
    };
    const data = yield* httpJson<OpenAIResp>(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      },
      "OpenAI",
    );
    const choice = data.choices?.[0];
    if (!choice) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No choices in OpenAI response" }),
      );
    }
    const text = choice.message.content ?? "";
    const toolCalls: AiToolCall[] = (choice.message.tool_calls ?? []).map(
      (tc) => {
        let args: unknown = {};
        try {
          args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          args = { _raw: tc.function.arguments };
        }
        return { id: tc.id, name: tc.function.name, args };
      },
    );
    const stopReason: AiStopReason =
      choice.finish_reason === "tool_calls"
        ? "tool_use"
        : choice.finish_reason === "length"
          ? "max_tokens"
          : "end_turn";

    const usage = openaiUsage(data.usage);
    return { text: text.trim(), toolCalls, stopReason, ...(usage ? { usage } : {}) };
  });

/** The `usage` of a Chat Completions response (reasoning is in completion). */
export interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

export const openaiUsage = (u: OpenAIUsage | undefined): AiUsage | undefined =>
  u
    ? { inputTokens: tokenCount(u.prompt_tokens), outputTokens: tokenCount(u.completion_tokens) }
    : undefined;

export const makeOpenAILanguageModel = (
  apiKey: string,
  model: string,
): LanguageModelAdapter => ({
  vendor: "openai",
  model,
  generateText: (prompt, options) =>
    callOpenAI(apiKey, options?.model ?? model, prompt, options),
  chat: (opts) => chatOpenAI(apiKey, opts.model ?? model, opts),
});
