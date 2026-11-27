import { Context, Effect, Layer, Option, Redacted } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { DecisionModelError } from "../runtime/runtime.errors";
import { makeGeminiDecisionModel } from "./decision-model.gemini";
import { makeJevDecisionModel } from "./decision-model.jev";

/**
 * DecisionModel — a model that answers typed questions, not one that writes.
 *
 * It answers questions about a *state*: pick one of these options (Choice),
 * rate it against these levels (Score), is this true (Noul). Every answer is
 * a calibrated probability distribution, and Choice and Score also carry a
 * `confidence`. There is no text to parse and nothing to coerce — which is the
 * reason it earns a place next to the LanguageModel rather than replacing it.
 *
 * Adapters (`decision-model.<vendor>.ts`):
 *
 * - `jev`: TypeSafe's Jev, through `@effect/ai-typesafe`.
 * - `gemini`: Google's Gemini Decision (`gemini-decision-1`, launched
 *   2026-11-11), over the Decisions API. Same three question types, same
 *   answer shape.
 *
 * ── What it is for here, and what it is not ─────────────────────────────────
 * Use it for judgments whose answer space you can write down: which handler,
 * is this self-contained, is this worth remembering. Do NOT use it for
 * anything the LanguageModel does (replies, rewrites, summaries) or anything
 * code can compute exactly (arithmetic, date comparison, counting).
 *
 * ── Ask everything at once ──────────────────────────────────────────────────
 * Questions in one request are evaluated in parallel against the same state
 * and in isolation from each other, so ten cost about what one does. That
 * makes *speculative* questions cheap. See `Router`.
 *
 * ── Failure is a normal outcome ─────────────────────────────────────────────
 * Every caller must still work when this service is off: no key,
 * `DECISION_MODEL=off`, `AI_PROVIDER=fake`, or an unhappy network.
 * `available` is the switch to check first; beyond that, `ask` fails with a
 * `DecisionModelError` that callers catch and degrade from, never propagate
 * to the user.
 */

/** Free text, or the structured JSON both vendors accept in places. */
type Text = string;

/** A question to ask about a state. */
export type Question =
  | {
      readonly type: "choice";
      readonly instructions: Text;
      /** option id → what the option means. */
      readonly criteria: Readonly<Record<string, Text>>;
    }
  | {
      readonly type: "score";
      readonly instructions: Text;
      /** Levels, lowest first. */
      readonly criteria: ReadonlyArray<Text>;
    }
  | {
      readonly type: "noul";
      readonly instructions: Text;
      readonly criteria?: { readonly true?: Text; readonly false?: Text };
    };

export interface ChoiceAnswer {
  readonly type: "choice";
  readonly choice: string;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

export interface ScoreAnswer {
  readonly type: "score";
  /** Probability-weighted mean of the 0-based level indices. */
  readonly score: number;
  readonly probabilities: Readonly<Record<string, number>>;
  readonly confidence: number;
}

export interface NoulAnswer {
  readonly type: "noul";
  /** Probability of "true". */
  readonly noul: number;
}

export type Answer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

/** The answers to one request, keyed by the ids the caller chose. */
export type Answers = Readonly<Record<string, Answer>>;

/** A Choice answer, or null when that key is missing or answered another type. */
export const choiceOf = (
  answers: Answers,
  key: string,
): ChoiceAnswer | null => {
  const a = answers[key];
  return a && a.type === "choice" ? a : null;
};

/** A Score answer, or null when that key is missing or answered another type. */
export const scoreOf = (answers: Answers, key: string): ScoreAnswer | null => {
  const a = answers[key];
  return a && a.type === "score" ? a : null;
};

/**
 * A Noul's probability, or `null` when the key is missing.
 *
 * Returned raw rather than as a boolean on purpose: the threshold is the
 * caller's decision, chosen for what a false positive costs in that place.
 */
export const noulOf = (answers: Answers, key: string): number | null => {
  const a = answers[key];
  return a && a.type === "noul" ? a.noul : null;
};

/** What a vendor adapter implements. */
export interface DecisionModelAdapter {
  readonly vendor: DecisionModelVendor;
  readonly model: string;
  /**
   * Evaluate `questions` against `state` in one request.
   *
   * `state` should name its parts (`{ user_message, conversation }`) rather
   * than being one concatenated string: accuracy falls as the state grows with
   * material a question does not need, and named fields are what let an
   * instruction point at one of them.
   */
  readonly ask: (
    state: unknown,
    questions: Readonly<Record<string, Question>>,
  ) => Effect.Effect<Answers, DecisionModelError>;
}

export type DecisionModelVendor = "jev" | "gemini";

const makeDecisionModel = Effect.gen(function* () {
  const choice = (yield* AppConfig.decisionModel).trim().toLowerCase();
  const provider = (yield* AppConfig.aiProvider).trim().toLowerCase();
  const typesafeEnabled = yield* AppConfig.typesafeEnabled;
  const typesafeKey = Option.map(
    yield* AppConfig.typesafeApiKey,
    Redacted.value,
  );
  const geminiKey = Option.map(yield* AppConfig.geminiApiKey, Redacted.value);

  // `fake` is the offline provider the e2e suite runs under: it must make no
  // network call. Rather than inventing stub probabilities that would make a
  // test look like it exercised a model, the DecisionModel reports itself
  // unavailable and every caller takes its local path.
  const off = (why: string) =>
    Effect.logInfo(
      `DecisionModel: off (${why}) — routing and gating stay local (MiniLM + heuristics).`,
    ).pipe(Effect.as(null));

  const adapter: DecisionModelAdapter | null = yield* Effect.gen(function* () {
    if (provider === "fake") return yield* off("AI_PROVIDER=fake");
    switch (choice) {
      case "off":
        return yield* off("DECISION_MODEL=off");
      case "jev": {
        if (!typesafeEnabled) return yield* off("TYPESAFE_ENABLED=false");
        if (Option.isNone(typesafeKey)) return yield* off("no TYPESAFE_API_KEY");
        return yield* makeJevDecisionModel(typesafeKey.value);
      }
      case "gemini": {
        if (Option.isNone(geminiKey)) {
          return yield* off("no GOOGLE_GENERATIVE_AI_API_KEY");
        }
        return yield* makeGeminiDecisionModel(geminiKey.value);
      }
      default:
        yield* Effect.logWarning(
          `DecisionModel: unknown DECISION_MODEL "${choice}" (expected: jev | gemini | off)`,
        );
        return yield* off(`unknown DECISION_MODEL "${choice}"`);
    }
  });

  if (adapter) {
    yield* Effect.logInfo(
      `DecisionModel: ${adapter.vendor} (model ${adapter.model})`,
    );
  }

  const ask = (
    state: unknown,
    questions: Readonly<Record<string, Question>>,
  ): Effect.Effect<Answers, DecisionModelError> => {
    if (!adapter) {
      return Effect.fail(
        new DecisionModelError({ message: "DecisionModel is off" }),
      );
    }
    if (Object.keys(questions).length === 0) return Effect.succeed({});
    return adapter.ask(state, questions).pipe(
      Effect.tap((answers) =>
        Effect.logDebug(
          `DecisionModel: ${Object.keys(answers).length} question(s) answered by ${adapter.vendor}:${adapter.model}`,
        ),
      ),
      Effect.withSpan("DecisionModel.ask", {
        attributes: {
          "decision.vendor": adapter.vendor,
          "decision.model": adapter.model,
          "decision.questions": Object.keys(questions).length,
        },
      }),
    );
  };

  return {
    ask,
    /** False when off, keyless, or under `AI_PROVIDER=fake`. */
    available: adapter !== null,
    vendor: adapter?.vendor ?? null,
    /** `vendor:model`, or `null` when off. */
    id: adapter ? `${adapter.vendor}:${adapter.model}` : null,
    description:
      "DecisionModel: answers typed questions (pick one option, rate " +
      "against levels, is this true) about a state with calibrated " +
      "probabilities instead of generated text. Every question in a request " +
      "is evaluated in parallel, so asking ten costs about what one does. " +
      "Used for intent routing and yes/no gates. Adapters: Jev (TypeSafe), " +
      `Gemini Decision (currently: ${adapter ? `${adapter.vendor}:${adapter.model}` : "off"}).`,
  };
});

export class DecisionModel extends Context.Service<
  DecisionModel,
  Effect.Success<typeof makeDecisionModel>
>()("DecisionModel") {
  static readonly Default = Layer.effect(DecisionModel)(makeDecisionModel);
}
