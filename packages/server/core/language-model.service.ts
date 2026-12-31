import { Context, Effect, Layer, Option, Redacted } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { LanguageModelError } from "../runtime/runtime.errors";
import type {
  AiChatOptions,
  AiChatResponse,
  AiPrompt,
  AnalyzeFileOptions,
  GenerateOptions,
  LanguageModelVendor,
} from "./language-model.types";
import { composePrompt } from "./language-model.http";
import {
  ANT_TOKEN_COMMAND,
  type AnthropicAuth,
  apiKeyAuth,
  makeAnthropicLanguageModel,
  makeTokenCommandAuth,
  readTokenCommand,
} from "./language-model.anthropic";
import { makeFakeLanguageModel } from "./language-model.fake";
import { makeGeminiLanguageModel } from "./language-model.gemini";
import { makeOpenAILanguageModel } from "./language-model.openai";

/**
 * LanguageModel — a model that writes text and calls tools.
 *
 * It is one of the two kinds of model Laika talks to; the other is the
 * DecisionModel (`decision-model.service.ts`), which answers typed questions
 * with calibrated probabilities and writes nothing. Each vendor is an
 * **adapter** (`language-model.<vendor>.ts`) behind the same interface, and
 * nothing outside the adapters names a vendor.
 *
 * Two services:
 *
 * - `LanguageModels` holds every configured adapter under an alias
 *   (`default`, `fast`, `smart`), because an agent thread picks its model.
 * - `LanguageModel` is the default one, for the many callers that don't care.
 */

/** What a vendor adapter implements. Prompts arrive already composed. */
export interface LanguageModelAdapter {
  readonly vendor: LanguageModelVendor;
  readonly model: string;
  readonly generateText: (
    prompt: string,
    options?: GenerateOptions,
  ) => Effect.Effect<string, LanguageModelError>;
  readonly chat: (
    opts: AiChatOptions,
  ) => Effect.Effect<AiChatResponse, LanguageModelError>;
  /** Only vendors that read files inline (Gemini) implement it. */
  readonly analyzeFile?: (
    bytes: Uint8Array,
    prompt: string,
    opts: AnalyzeFileOptions,
  ) => Effect.Effect<string, LanguageModelError>;
}

/** What callers get: an adapter, traced, taking structured prompts too. */
export interface LanguageModelShape {
  /** `vendor:model`, e.g. `anthropic:claude-haiku-4-5-20251001`. */
  readonly id: string;
  readonly vendor: LanguageModelVendor;
  readonly model: string;
  readonly generateText: (
    prompt: string | AiPrompt,
    options?: GenerateOptions,
  ) => Effect.Effect<string, LanguageModelError>;
  readonly chat: (
    opts: AiChatOptions,
  ) => Effect.Effect<AiChatResponse, LanguageModelError>;
  /**
   * Read a document or image and answer `prompt` about it. Gemini-only by
   * design: when the default model is another vendor, the Gemini adapter still
   * reads the file if its key is set, because silently skipping the attachment
   * produces a task that looks complete and is missing what was only in it.
   */
  readonly analyzeFile: (
    bytes: Uint8Array,
    prompt: string,
    opts: AnalyzeFileOptions,
  ) => Effect.Effect<string, LanguageModelError>;
}

export const MODEL_ALIASES = ["default", "fast", "smart"] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

export const isModelAlias = (value: unknown): value is ModelAlias =>
  typeof value === "string" &&
  (MODEL_ALIASES as readonly string[]).includes(value);

const VENDORS: ReadonlyArray<LanguageModelVendor> = [
  "openai",
  "gemini",
  "anthropic",
  "fake",
];

const parseVendor = (
  raw: string,
): Effect.Effect<LanguageModelVendor, LanguageModelError> => {
  const v = raw.trim().toLowerCase();
  return (VENDORS as readonly string[]).includes(v)
    ? Effect.succeed(v as LanguageModelVendor)
    : Effect.fail(
        new LanguageModelError({
          message: `Unknown vendor "${raw}" (expected: ${VENDORS.join(" | ")})`,
        }),
      );
};

/** An adapter whose every call fails: the vendor's key is not configured. */
const missingKeyAdapter = (
  vendor: LanguageModelVendor,
  model: string,
  envVar: string,
): LanguageModelAdapter => {
  const fail = Effect.fail(
    new LanguageModelError({ message: `${envVar} is not configured` }),
  );
  return { vendor, model, generateText: () => fail, chat: () => fail };
};

const traced =
  (adapter: LanguageModelAdapter, op: string, extra?: Record<string, unknown>) =>
  (model: string | undefined) =>
  <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    eff.pipe(
      // One span per model call, so a slow reply shows WHICH call was slow
      // and on which model.
      Effect.withSpan(`LanguageModel.${op}`, {
        attributes: {
          "llm.vendor": adapter.vendor,
          "llm.model": model ?? adapter.model,
          ...extra,
        },
      }),
    );

/** Wrap an adapter into what callers use. */
const toShape = (
  adapter: LanguageModelAdapter,
  fileReader: LanguageModelAdapter | null,
): LanguageModelShape => ({
  id: `${adapter.vendor}:${adapter.model}`,
  vendor: adapter.vendor,
  model: adapter.model,
  generateText: (prompt, options) =>
    adapter
      .generateText(composePrompt(prompt), options)
      .pipe(traced(adapter, "generateText")(options?.model)),
  chat: (opts) =>
    adapter.chat(opts).pipe(
      traced(adapter, "chat", {
        "llm.messages": opts.messages.length,
        "llm.tools": opts.tools?.length ?? 0,
      })(opts.model),
    ),
  analyzeFile: (bytes, prompt, opts) => {
    const reader = adapter.analyzeFile ? adapter : fileReader;
    if (!reader?.analyzeFile) {
      return Effect.fail(
        new LanguageModelError({
          message: "GOOGLE_GENERATIVE_AI_API_KEY is not configured",
        }),
      );
    }
    return reader
      .analyzeFile(bytes, prompt, opts)
      .pipe(traced(reader, "analyzeFile")(opts.model));
  },
});

/**
 * `ANTHROPIC_CREDENTIALS`: `key` (the default) needs no token auth; `ant`
 * and `command` run a command for a Bearer token. `null` for `key`.
 */
const makeAnthropicTokenAuth = Effect.gen(function* () {
  const mode = (yield* AppConfig.anthropicCredentials).trim().toLowerCase();
  const command = yield* AppConfig.anthropicTokenCommand;
  switch (mode) {
    case "key":
      return null as AnthropicAuth | null;
    case "ant":
      return makeTokenCommandAuth(readTokenCommand(ANT_TOKEN_COMMAND));
    case "command":
      if (Option.isNone(command) || !command.value.trim()) {
        return yield* Effect.fail(
          new LanguageModelError({
            message:
              "ANTHROPIC_CREDENTIALS=command needs ANTHROPIC_TOKEN_COMMAND",
          }),
        );
      }
      return makeTokenCommandAuth(readTokenCommand(command.value));
    default:
      return yield* Effect.fail(
        new LanguageModelError({
          message: `Unknown ANTHROPIC_CREDENTIALS "${mode}" (expected: key | ant | command)`,
        }),
      );
  }
});

const makeLanguageModels = Effect.gen(function* () {
  const vendor = yield* parseVendor(yield* AppConfig.aiProvider);
  const keys = {
    openai: Option.map(yield* AppConfig.openaiApiKey, Redacted.value),
    gemini: Option.map(yield* AppConfig.geminiApiKey, Redacted.value),
    anthropic: Option.map(yield* AppConfig.anthropicApiKey, Redacted.value),
  };
  const defaultModels: Record<LanguageModelVendor, string> = {
    openai: yield* AppConfig.openaiModel,
    gemini: yield* AppConfig.geminiModel,
    anthropic: yield* AppConfig.anthropicModel,
    fake: "fake",
  };
  const fakeResponse = Option.getOrNull(yield* AppConfig.fakeAiResponse);
  // One token cache for every Anthropic adapter (default and aliases).
  const tokenAuth = yield* makeAnthropicTokenAuth;

  if (vendor === "fake") {
    yield* Effect.logWarning(
      "🤖 LanguageModel: AI_PROVIDER=fake — replies are generated offline and " +
        "NO model is called. Never set this in production.",
    );
  }

  const geminiThinkingLevel = Option.getOrUndefined(
    yield* AppConfig.geminiThinkingLevel,
  );

  const build = (
    v: LanguageModelVendor,
    model: string = defaultModels[v],
  ): LanguageModelAdapter => {
    switch (v) {
      case "fake":
        return makeFakeLanguageModel(fakeResponse);
      case "openai":
        return Option.match(keys.openai, {
          onNone: () => missingKeyAdapter(v, model, "OPENAI_API_KEY"),
          onSome: (k) => makeOpenAILanguageModel(k, model),
        });
      case "gemini":
        return Option.match(keys.gemini, {
          onNone: () =>
            missingKeyAdapter(v, model, "GOOGLE_GENERATIVE_AI_API_KEY"),
          // The thinking level is set for GEMINI_MODEL, so it goes with it.
          onSome: (k) =>
            makeGeminiLanguageModel(
              k,
              model,
              model === defaultModels.gemini ? geminiThinkingLevel : undefined,
            ),
        });
      case "anthropic":
        if (tokenAuth) return makeAnthropicLanguageModel(tokenAuth, model);
        return Option.match(keys.anthropic, {
          onNone: () => missingKeyAdapter(v, model, "ANTHROPIC_API_KEY"),
          onSome: (k) => makeAnthropicLanguageModel(apiKeyAuth(k), model),
        });
    }
  };

  // Gemini reads files for everyone (see `analyzeFile`). Under `fake` the
  // fake adapter answers instead, so the e2e suite never calls out.
  const fileReader =
    vendor === "fake"
      ? null
      : Option.isSome(keys.gemini)
        ? build("gemini")
        : null;

  const defaultAdapter = build(vendor);

  /**
   * An alias spec is `vendor:model`. Under `fake` every alias stays fake:
   * a test run must never reach a vendor because one alias was configured.
   */
  const fromSpec = (
    alias: ModelAlias,
    spec: Option.Option<string>,
  ): Effect.Effect<LanguageModelAdapter> =>
    Effect.gen(function* () {
      if (vendor === "fake" || Option.isNone(spec)) return defaultAdapter;
      const [rawVendor, ...rest] = spec.value.split(":");
      const parsed = yield* Effect.result(parseVendor(rawVendor ?? ""));
      if (parsed._tag === "Failure") {
        yield* Effect.logWarning(
          `LanguageModels: ignoring ${alias} = "${spec.value}" (${parsed.failure.message}); using the default model.`,
        );
        return defaultAdapter;
      }
      const model = rest.join(":").trim();
      return build(parsed.success, model.length > 0 ? model : undefined);
    });

  const adapters: Record<ModelAlias, LanguageModelAdapter> = {
    default: defaultAdapter,
    fast: yield* fromSpec("fast", yield* AppConfig.languageModelFast),
    smart: yield* fromSpec("smart", yield* AppConfig.languageModelSmart),
  };
  const shapes: Record<ModelAlias, LanguageModelShape> = {
    default: toShape(adapters.default, fileReader),
    fast: toShape(adapters.fast, fileReader),
    smart: toShape(adapters.smart, fileReader),
  };

  yield* Effect.logInfo(
    `LanguageModels: ${MODEL_ALIASES.map((a) => `${a}=${shapes[a].id}`).join(", ")}`,
  );

  return {
    /** The model behind an alias. Unconfigured aliases are the default. */
    get: (alias: ModelAlias): LanguageModelShape => shapes[alias],
    aliases: MODEL_ALIASES,
  };
});

export class LanguageModels extends Context.Service<
  LanguageModels,
  Effect.Success<typeof makeLanguageModels>
>()("LanguageModels") {
  static readonly Default = Layer.effect(LanguageModels)(makeLanguageModels);
}

const makeLanguageModel = Effect.gen(function* () {
  const models = yield* LanguageModels;
  const model = models.get("default");
  return {
    ...model,
    description:
      "LanguageModel: writes text and calls tools. `generateText` for " +
      "single-shot prompts, `chat` for multi-turn native tool calling (the " +
      "engine behind the Agent and agent threads). Adapters for Anthropic, " +
      `Gemini and OpenAI (currently: ${model.id}).`,
  };
});

/** The default LanguageModel. Ask `LanguageModels` for another alias. */
export class LanguageModel extends Context.Service<
  LanguageModel,
  Effect.Success<typeof makeLanguageModel>
>()("LanguageModel") {
  static readonly Default = Layer.effect(LanguageModel)(makeLanguageModel).pipe(
    Layer.provideMerge(LanguageModels.Default),
  );
}
