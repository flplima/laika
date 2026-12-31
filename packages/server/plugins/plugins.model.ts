import { Effect } from "effect";
import {
  isModelAlias,
  type LanguageModelShape,
  type ModelAlias,
} from "../core/language-model.service";
import type { AiUsage } from "../core/language-model.types";

/** What a ctx knows about the handler it is built for. */
export interface HandlerScope {
  /** The handler's name in its plugin, for the model log line. */
  readonly handler?: string;
  /** Its default model alias (`onMessage(..., { model })`). */
  readonly model?: ModelAlias;
}

/** The model one `ctx.agent.run` or `ctx.ai.generateText` call runs on. */
export interface ModelPick {
  /** The alias, or `default` when the call named none or named an id. */
  readonly alias: string;
  /** The model to call: the alias's, or the default one for an id. */
  readonly languageModel: LanguageModelShape;
  /** Set only when the choice was not an alias: a model id of the default vendor. */
  readonly modelId?: string;
  /** `vendor:model`, what the log line names. */
  readonly id: string;
}

/**
 * An alias picks that alias's model; any other string is a model id of the
 * default vendor; nothing is the handler's alias, else the default model.
 * An explicit choice beats the handler's.
 */
export const pickModel = (
  models: { readonly get: (alias: ModelAlias) => LanguageModelShape },
  choice: string | undefined,
  scope: HandlerScope,
): ModelPick => {
  const wanted = choice ?? scope.model;
  if (wanted !== undefined && isModelAlias(wanted)) {
    const languageModel = models.get(wanted);
    return { alias: wanted, languageModel, id: languageModel.id };
  }
  const languageModel = models.get("default");
  return wanted
    ? {
        alias: "default",
        languageModel,
        modelId: wanted,
        id: `${languageModel.vendor}:${wanted}`,
      }
    : { alias: "default", languageModel, id: languageModel.id };
};

/**
 * One greppable line per model run through a plugin, so spend per alias can
 * be read from the log. A call that reports no usage has no tokens part.
 */
export const logModelRun = (
  pick: ModelPick,
  plugin: string,
  usage?: AiUsage,
) =>
  Effect.logInfo(
    `LanguageModel run: alias=${pick.alias} model=${pick.id} plugin=${plugin}` +
      (usage ? ` tokens in=${usage.inputTokens} out=${usage.outputTokens}` : ""),
  );
