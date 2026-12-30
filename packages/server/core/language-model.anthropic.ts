import { Effect, Semaphore } from "effect";
import { execFile } from "node:child_process";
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
import { collectSystem, httpJson, httpSse } from "./language-model.http";

/** The Anthropic adapter: Messages API, native tool_use blocks. */

/**
 * The headers that prove who a Messages API request is from: an API key, or
 * a short-lived OAuth token printed by a command (the `ant` CLI's signed-in
 * profile, or any command that mints one).
 */
export type AnthropicAuth = Effect.Effect<
  Record<string, string>,
  LanguageModelError
>;

export const apiKeyAuth = (apiKey: string): AnthropicAuth =>
  Effect.succeed({ "x-api-key": apiKey });

/** An access token, and when it expires if the command said. */
export interface TokenCredentials {
  readonly access_token: string;
  /** Unix seconds. */
  readonly expires_at?: number;
}

/** What `ANTHROPIC_CREDENTIALS=ant` runs: the signed-in profile's token. */
export const ANT_TOKEN_COMMAND = "ant auth print-credentials";

/**
 * Read a token command's stdout: JSON with `access_token` (and maybe
 * `expires_at`, as `ant auth print-credentials` prints it), or the bare
 * token on one line. `null` when it is neither.
 */
export const parseTokenOutput = (stdout: string): TokenCredentials | null => {
  const text = stdout.trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as Partial<TokenCredentials>;
      if (typeof parsed.access_token !== "string" || !parsed.access_token) {
        return null;
      }
      return {
        access_token: parsed.access_token,
        expires_at:
          typeof parsed.expires_at === "number" ? parsed.expires_at : undefined,
      };
    } catch {
      return null;
    }
  }
  return /^\S+$/.test(text) ? { access_token: text } : null;
};

/**
 * Run a token command through `/bin/sh`. The API key variables are dropped
 * from its environment: with one set, `ant` answers for the key instead of
 * the signed-in profile. stdout holds the token, so only stderr ever reaches
 * an error message.
 */
export const readTokenCommand = (
  command: string,
): Effect.Effect<TokenCredentials, LanguageModelError> =>
  Effect.callback<TokenCredentials, LanguageModelError>((resume) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    const child = execFile(
      "/bin/sh",
      ["-c", command],
      { timeout: 30_000, env },
      (err, stdout, stderr) => {
        if (err) {
          resume(
            Effect.fail(
              new LanguageModelError({
                message: `Anthropic token command \`${command}\` failed: ${stderr.trim() || err.message}`,
              }),
            ),
          );
          return;
        }
        const creds = parseTokenOutput(stdout);
        resume(
          creds
            ? Effect.succeed(creds)
            : Effect.fail(
                new LanguageModelError({
                  message: `Anthropic token command \`${command}\` printed no token`,
                }),
              ),
        );
      },
    );
    return Effect.sync(() => {
      if (!child.killed) child.kill("SIGTERM");
    });
  });

/** Run the command again this long before the token expires. */
const REFRESH_MARGIN_MS = 5 * 60_000;
/**
 * How long to trust a token that came without `expires_at`. Short, because
 * the command may hand out a token with only minutes left; it should keep
 * its own cache, so running it this often is cheap.
 */
const NO_EXPIRY_TTL_MS = 2 * 60_000;

/**
 * Bearer auth from a token command: one run per token, kept until five
 * minutes before it expires. A semaphore keeps concurrent requests from
 * running the command (and its refresh) more than once at a time.
 */
export const makeTokenCommandAuth = (
  read: Effect.Effect<TokenCredentials, LanguageModelError>,
  now: () => number = Date.now,
): AnthropicAuth => {
  const lock = Semaphore.makeUnsafe(1);
  let cached: { token: string; refreshAt: number } | null = null;
  return lock.withPermit(
    Effect.gen(function* () {
      if (cached && now() < cached.refreshAt) {
        return { authorization: `Bearer ${cached.token}` };
      }
      const creds = yield* read;
      cached = {
        token: creds.access_token,
        refreshAt:
          creds.expires_at !== undefined
            ? creds.expires_at * 1000 - REFRESH_MARGIN_MS
            : now() + NO_EXPIRY_TTL_MS,
      };
      return { authorization: `Bearer ${cached.token}` };
    }),
  );
};

const callAnthropic = (
  auth: AnthropicAuth,
  model: string,
  prompt: string,
  options: GenerateOptions | undefined,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    const body: Record<string, unknown> = {
      model,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    };
    if (options?.stopChar && options.stopChar.length > 0) {
      body.stop_sequences = options.stopChar;
    }
    type AnthropicResponse = {
      content?: Array<{ type: string; text?: string }>;
    };
    const authHeaders = yield* auth;
    const data = yield* httpJson<AnthropicResponse>(
      "https://api.anthropic.com/v1/messages",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      },
      "Anthropic",
    );
    const content = data.content
      ?.filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    if (!content) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No content in Anthropic response" }),
      );
    }
    return content.trim();
  });

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface AnthropicResp {
  content?: Array<{
    type: string;
    text?: string;
    id?: string;
    name?: string;
    input?: unknown;
  }>;
  stop_reason?: string;
  usage?: AnthropicUsage;
}

/**
 * A streamed Messages API answer, folded back into the shape the plain call
 * returns. `onText` gets the text so far each time more of it arrives.
 */
const streamAnthropic = (
  url: string,
  init: RequestInit,
  onText: (text: string) => void,
): Effect.Effect<AnthropicResp, LanguageModelError> =>
  Effect.gen(function* () {
    type Block = NonNullable<AnthropicResp["content"]>[number];
    const blocks: Array<Block & { json?: string }> = [];
    let stopReason: string | undefined;
    let usage: AnthropicUsage = {};
    let failure: string | undefined;
    let written = "";
    yield* httpSse(url, init, "Anthropic", (raw) => {
      const ev = raw as {
        type?: string;
        index?: number;
        message?: { usage?: AnthropicUsage };
        content_block?: Block;
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
        usage?: AnthropicUsage;
        error?: { type?: string; message?: string };
      };
      if (ev.type === "message_start") usage = { ...usage, ...ev.message?.usage };
      else if (ev.type === "content_block_start" && ev.index !== undefined && ev.content_block) {
        blocks[ev.index] = { ...ev.content_block };
      } else if (ev.type === "content_block_delta" && ev.index !== undefined) {
        const block = blocks[ev.index];
        if (!block) return;
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          block.text = (block.text ?? "") + ev.delta.text;
          written += ev.delta.text;
          onText(written);
        } else if (ev.delta?.type === "input_json_delta") {
          block.json = (block.json ?? "") + (ev.delta.partial_json ?? "");
        }
      } else if (ev.type === "message_delta") {
        if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
        usage = { ...usage, ...ev.usage };
      } else if (ev.type === "error") {
        failure = `${ev.error?.type ?? "error"}: ${ev.error?.message ?? "the stream failed"}`;
      }
    });
    if (failure !== undefined) {
      return yield* Effect.fail(
        new LanguageModelError({ message: `Anthropic API error: ${failure}` }),
      );
    }
    const content: Block[] = [];
    for (const block of blocks) {
      if (!block) continue;
      const { json, ...rest } = block;
      if (rest.type !== "tool_use") {
        content.push(rest);
        continue;
      }
      let input: unknown = rest.input ?? {};
      if (json) {
        try {
          input = JSON.parse(json);
        } catch {
          return yield* Effect.fail(
            new LanguageModelError({
              message: `Anthropic: tool call ${rest.name ?? ""} arrived with broken arguments`,
            }),
          );
        }
      }
      content.push({ ...rest, input });
    }
    return { content, stop_reason: stopReason, usage };
  });

const chatAnthropic = (
  auth: AnthropicAuth,
  model: string,
  opts: AiChatOptions,
): Effect.Effect<AiChatResponse, LanguageModelError> =>
  Effect.gen(function* () {
    const messages: Array<{
      role: "user" | "assistant";
      content: string | AnthropicBlock[];
    }> = [];
    for (const m of opts.messages) {
      if (m.role === "system") continue;
      if (m.role === "user") {
        messages.push({ role: "user", content: m.content });
      } else if (m.role === "assistant") {
        const hasTools = (m.toolCalls?.length ?? 0) > 0;
        if (!hasTools) {
          messages.push({ role: "assistant", content: m.content });
        } else {
          const blocks: AnthropicBlock[] = [];
          if (m.content) blocks.push({ type: "text", text: m.content });
          for (const tc of m.toolCalls ?? []) {
            blocks.push({
              type: "tool_use",
              id: tc.id,
              name: tc.name,
              input: tc.args,
            });
          }
          messages.push({ role: "assistant", content: blocks });
        }
      } else {
        // tool result → user message containing a tool_result block
        messages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: m.toolCallId,
              content: m.content,
            },
          ],
        });
      }
    }

    const body: Record<string, unknown> = {
      model,
      max_tokens: opts.maxTokens ?? 4096,
      messages,
    };
    const system = collectSystem(opts);
    if (system) body.system = system;
    if (opts.tools && opts.tools.length > 0) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchemaJSON,
      }));
      body.tool_choice =
        opts.toolChoice === "required"
          ? { type: "any" }
          : opts.toolChoice === "none"
            ? { type: "none" }
            : { type: "auto" };
    }

    const authHeaders = yield* auth;
    const init = (payload: Record<string, unknown>) => ({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
    });
    const url = "https://api.anthropic.com/v1/messages";
    const onText = opts.onText;
    const data: AnthropicResp = onText
      ? yield* streamAnthropic(url, init({ ...body, stream: true }), onText)
      : yield* httpJson<AnthropicResp>(url, init(body), "Anthropic");

    let text = "";
    const toolCalls: AiToolCall[] = [];
    for (const block of data.content ?? []) {
      if (block.type === "text" && block.text) text += block.text;
      else if (block.type === "tool_use" && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          args: block.input ?? {},
        });
      }
    }
    const stopReason: AiStopReason =
      data.stop_reason === "tool_use"
        ? "tool_use"
        : data.stop_reason === "max_tokens"
          ? "max_tokens"
          : data.stop_reason === "stop_sequence"
            ? "stop_sequence"
            : "end_turn";

    const usage = anthropicUsage(data.usage);
    return { text: text.trim(), toolCalls, stopReason, ...(usage ? { usage } : {}) };
  });

/** The `usage` of a Messages API response. */
export interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/** Input counts the cached prompt too (written or read): it was sent. */
export const anthropicUsage = (u: AnthropicUsage | undefined): AiUsage | undefined =>
  u
    ? {
        inputTokens:
          tokenCount(u.input_tokens) +
          tokenCount(u.cache_creation_input_tokens) +
          tokenCount(u.cache_read_input_tokens),
        outputTokens: tokenCount(u.output_tokens),
      }
    : undefined;

export const makeAnthropicLanguageModel = (
  auth: AnthropicAuth,
  model: string,
): LanguageModelAdapter => ({
  vendor: "anthropic",
  model,
  generateText: (prompt, options) =>
    callAnthropic(auth, options?.model ?? model, prompt, options),
  chat: (opts) => chatAnthropic(auth, opts.model ?? model, opts),
});
