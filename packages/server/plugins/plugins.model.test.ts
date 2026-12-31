import { Effect } from "effect";
import {
  LanguageModels,
  MODEL_ALIASES,
  type LanguageModelShape,
  type ModelAlias,
} from "../core/language-model.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { onMessage, onSchedule } from "./triggers";
import { pickModel } from "./plugins.model";

const shape = (vendor: string, model: string): LanguageModelShape =>
  ({ id: `${vendor}:${model}`, vendor, model }) as unknown as LanguageModelShape;

const stub = {
  default: shape("anthropic", "mid"),
  fast: shape("gemini", "flash"),
  smart: shape("anthropic", "big"),
};
const models = { get: (alias: ModelAlias) => stub[alias] };

describe("pickModel", () => {
  it("sends an alias to that alias's adapter, with no model id", () => {
    for (const alias of MODEL_ALIASES) {
      const pick = pickModel(models, alias, {});
      expect(pick.languageModel).toBe(stub[alias]);
      expect(pick.alias).toBe(alias);
      expect(pick.modelId).toBeUndefined();
    }
  });

  it("keeps any other string as a model id on the default adapter", () => {
    const pick = pickModel(models, "claude-haiku-4-5", {});
    expect(pick.languageModel).toBe(stub.default);
    expect(pick.modelId).toBe("claude-haiku-4-5");
    expect(pick.alias).toBe("default");
    expect(pick.id).toBe("anthropic:claude-haiku-4-5");
  });

  it("uses the default model when nothing is named", () => {
    const pick = pickModel(models, undefined, {});
    expect(pick).toMatchObject({ alias: "default", id: "anthropic:mid" });
    expect(pick.modelId).toBeUndefined();
  });

  it("uses the handler's alias when the call names none, and the call wins when it does", () => {
    const scope = { handler: "forecast", model: "fast" as const };
    expect(pickModel(models, undefined, scope).languageModel).toBe(stub.fast);
    expect(pickModel(models, "smart", scope).languageModel).toBe(stub.smart);
    const byId = pickModel(models, "some-id", scope);
    expect(byId.languageModel).toBe(stub.default);
    expect(byId.modelId).toBe("some-id");
  });
});

describe("the handler's model option", () => {
  it("is kept by onMessage and onSchedule, and absent without it", () => {
    expect(onMessage(["hi"], async () => {}, { model: "fast" }).model).toBe("fast");
    expect(onMessage(["hi"], async () => {}).model).toBeUndefined();
    expect(onSchedule({ cron: "* * * * *", model: "smart" }, async () => {}).model).toBe("smart");
    expect(onSchedule({ cron: "* * * * *" }, async () => {}).model).toBeUndefined();
  });
});

describe("LanguageModels under AI_PROVIDER=fake", () => {
  it("keeps every alias fake, even when one is configured", async () => {
    const ids = await Effect.runPromise(
      Effect.gen(function* () {
        const lm = yield* LanguageModels;
        return MODEL_ALIASES.map((a) => lm.get(a).id);
      }).pipe(
        Effect.provide(LanguageModels.Default),
        Effect.provide(
          TestConfigLayer({
            AI_PROVIDER: "fake",
            LANGUAGE_MODEL_FAST: "anthropic:claude-haiku-4-5",
            LANGUAGE_MODEL_SMART: "openai:gpt-5",
          }),
        ),
      ),
    );
    expect(ids).toEqual(["fake:fake", "fake:fake", "fake:fake"]);
  });
});
