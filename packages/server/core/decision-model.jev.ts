import { Effect, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TypeSafeClient from "@effect/ai-typesafe/TypeSafeClient";
import type * as TypeSafeSchema from "@effect/ai-typesafe/TypeSafeSchema";
import { AppConfig } from "../runtime/runtime.config";
import { DecisionModelError } from "../runtime/runtime.errors";
import type {
  Answer,
  Answers,
  DecisionModelAdapter,
  Question,
} from "./decision-model.service";

/**
 * The Jev adapter: TypeSafe's decision model, through `@effect/ai-typesafe`.
 *
 * The official client decodes the response against the API's schema, so a
 * shape change surfaces as a typed `InvalidOutputError` rather than as
 * `undefined` three frames later, and its `AiError` reasons already classify
 * failures (`RateLimitError` carries `retry-after`, `isRetryable` says whether
 * another attempt could help). We flatten that into `DecisionModelError`.
 */

/** Flatten the client's `AiError` into the repo's tagged error. */
const toDecisionModelError = (cause: unknown): DecisionModelError => {
  const reason = (cause as { reason?: Record<string, unknown> })?.reason;
  const http = reason?.http as { response?: { status?: number } } | undefined;
  return new DecisionModelError({
    message:
      (reason?.description as string | undefined) ??
      (cause as { message?: string })?.message ??
      String(cause),
    tag: reason?._tag as string | undefined,
    retryable: reason?.isRetryable === true,
    status: http?.response?.status,
    cause,
  });
};

const toJevQuestion = (q: Question): typeof TypeSafeSchema.Question.Encoded => {
  switch (q.type) {
    case "choice":
      return { type: "choice", instructions: q.instructions, criteria: { ...q.criteria } };
    case "score":
      return { type: "score", instructions: q.instructions, criteria: [...q.criteria] };
    case "noul":
      return {
        type: "noul",
        instructions: q.instructions,
        ...(q.criteria
          ? {
              criteria: {
                true: q.criteria.true ?? null,
                false: q.criteria.false ?? null,
              },
            }
          : {}),
      };
  }
};

/** Keep the three answer types we ask for; Jev also has `box`, never asked. */
const fromJevAnswer = (a: typeof TypeSafeSchema.Answer.Type): Answer | null => {
  switch (a.type) {
    case "choice":
      return {
        type: "choice",
        choice: a.choice,
        probabilities: a.probabilities,
        confidence: a.confidence,
      };
    case "score":
      return {
        type: "score",
        score: a.score,
        probabilities: a.probabilities,
        confidence: a.confidence,
      };
    case "noul":
      return { type: "noul", noul: a.noul };
    default:
      return null;
  }
};

export const makeJevDecisionModel = (
  apiKey: string,
): Effect.Effect<DecisionModelAdapter> =>
  Effect.gen(function* () {
    const model = yield* AppConfig.typesafeModel.pipe(Effect.orDie);
    const timeoutMs = yield* AppConfig.typesafeTimeoutMs.pipe(Effect.orDie);
    const client = yield* TypeSafeClient.make({
      apiKey: Redacted.make(apiKey),
    }).pipe(Effect.provide(FetchHttpClient.layer));

    return {
      vendor: "jev",
      model,
      ask: (state, questions) =>
        client
          .systemOne({
            model,
            state: state as (typeof TypeSafeSchema.SystemOneRequest.Encoded)["state"],
            questions: Object.fromEntries(
              Object.entries(questions).map(([k, q]) => [k, toJevQuestion(q)]),
            ),
          })
          .pipe(
            // Routing is on the message path: give up early and let the
            // caller fall back to the local classifier.
            Effect.timeout(timeoutMs),
            Effect.mapError(toDecisionModelError),
            Effect.map((response) => {
              const answers: Record<string, Answer> = {};
              for (const [k, a] of Object.entries(response.answers)) {
                const mapped = fromJevAnswer(a);
                if (mapped) answers[k] = mapped;
              }
              return answers as Answers;
            }),
          ),
    } satisfies DecisionModelAdapter;
  });
