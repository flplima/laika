import { Effect } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { DecisionModelError } from "../runtime/runtime.errors";
import type {
  Answer,
  Answers,
  DecisionModelAdapter,
  Question,
} from "./decision-model.service";

/**
 * The Gemini Decision adapter: `gemini-decision-1` over Google's Decisions
 * API (launched 2026-11-11, `POST /v1beta/decisions`).
 *
 * Same contract as Jev: up to 1,000 typed questions (noul, choice, score)
 * against one shared input, each answered in isolation with calibrated
 * probabilities and no generated text. Two differences this adapter absorbs:
 *
 * - **Input is text or content blocks, not JSON state.** A named state
 *   (`{ user_message, conversation }`) is rendered as labelled sections, so an
 *   instruction that says "`user_message`" still points at the right part.
 * - **Noul criteria** are `true_description` / `false_description`.
 *
 * Docs: https://aistudio.google.com/docs/decisions-api
 */

const ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/decisions";

/**
 * Render the caller's state as the Decisions API's text input. A string
 * passes through; an object becomes one labelled section per key, in order.
 */
export const renderState = (state: unknown): string => {
  if (typeof state === "string") return state;
  if (state && typeof state === "object" && !Array.isArray(state)) {
    return Object.entries(state as Record<string, unknown>)
      .map(
        ([key, value]) =>
          `${key}:\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`,
      )
      .join("\n\n");
  }
  return JSON.stringify(state ?? null);
};

type GeminiQuestion =
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string>;
    }
  | { type: "score"; instructions: string; criteria: string[] }
  | {
      type: "noul";
      instructions: string;
      criteria?: { true_description?: string; false_description?: string };
    };

export const toGeminiQuestion = (q: Question): GeminiQuestion => {
  switch (q.type) {
    case "choice":
      return {
        type: "choice",
        instructions: q.instructions,
        criteria: { ...q.criteria },
      };
    case "score":
      return {
        type: "score",
        instructions: q.instructions,
        criteria: [...q.criteria],
      };
    case "noul":
      return {
        type: "noul",
        instructions: q.instructions,
        ...(q.criteria
          ? {
              criteria: {
                ...(q.criteria.true !== undefined
                  ? { true_description: q.criteria.true }
                  : {}),
                ...(q.criteria.false !== undefined
                  ? { false_description: q.criteria.false }
                  : {}),
              },
            }
          : {}),
      };
  }
};

type GeminiAnswer =
  | {
      type: "choice";
      choice: string;
      probabilities: Record<string, number>;
      confidence: number;
    }
  | {
      type: "score";
      score: number;
      probabilities: Record<string, number>;
      confidence: number;
    }
  | { type: "noul"; noul: number; confidence?: number };

type GeminiResponse = {
  answers?: Record<string, GeminiAnswer>;
  error?: { code?: string; message?: string };
};

export const fromGeminiAnswer = (a: GeminiAnswer): Answer | null => {
  switch (a?.type) {
    case "choice":
      return typeof a.choice === "string"
        ? {
            type: "choice",
            choice: a.choice,
            probabilities: a.probabilities ?? {},
            confidence: a.confidence,
          }
        : null;
    case "score":
      return typeof a.score === "number"
        ? {
            type: "score",
            score: a.score,
            probabilities: a.probabilities ?? {},
            confidence: a.confidence,
          }
        : null;
    case "noul":
      return typeof a.noul === "number" ? { type: "noul", noul: a.noul } : null;
    default:
      return null;
  }
};

/** 429 and 5xx can clear on their own; a 400 (safety, a bad key) cannot. */
const isRetryableStatus = (status: number): boolean =>
  status === 429 || status >= 500;

export const makeGeminiDecisionModel = (
  apiKey: string,
): Effect.Effect<DecisionModelAdapter> =>
  Effect.gen(function* () {
    const model = yield* AppConfig.geminiDecisionModel.pipe(Effect.orDie);
    const timeoutMs = yield* AppConfig.geminiDecisionTimeoutMs.pipe(
      Effect.orDie,
    );

    const ask = (
      state: unknown,
      questions: Readonly<Record<string, Question>>,
    ): Effect.Effect<Answers, DecisionModelError> =>
      Effect.gen(function* () {
        const body = {
          model,
          input: renderState(state),
          questions: Object.fromEntries(
            Object.entries(questions).map(([k, q]) => [k, toGeminiQuestion(q)]),
          ),
        };
        const response = yield* Effect.tryPromise({
          try: (signal) =>
            fetch(ENDPOINT, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": apiKey,
              },
              body: JSON.stringify(body),
              signal,
            }),
          catch: (cause) =>
            new DecisionModelError({
              message: "Gemini Decision request failed",
              retryable: true,
              cause,
            }),
        });
        const data = yield* Effect.tryPromise({
          try: () => response.json() as Promise<GeminiResponse>,
          catch: (cause) =>
            new DecisionModelError({
              message: `Gemini Decision: unreadable response (${response.status})`,
              status: response.status,
              cause,
            }),
        });
        if (!response.ok || !data.answers) {
          return yield* Effect.fail(
            new DecisionModelError({
              message:
                data.error?.message ??
                `Gemini Decision API error: ${response.status} ${response.statusText}`,
              // `safety`, `prohibited_content`, … on a blocked input.
              tag: data.error?.code,
              retryable: isRetryableStatus(response.status),
              status: response.status,
            }),
          );
        }
        const answers: Record<string, Answer> = {};
        for (const [k, a] of Object.entries(data.answers)) {
          const mapped = fromGeminiAnswer(a);
          if (mapped) answers[k] = mapped;
        }
        return answers as Answers;
      }).pipe(
        // Routing is on the message path: give up early and let the caller
        // fall back to the local classifier.
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () =>
            Effect.fail(
              new DecisionModelError({
                message: `Gemini Decision timed out after ${timeoutMs} ms`,
                tag: "Timeout",
                retryable: true,
              }),
            ),
        }),
      );

    return { vendor: "gemini", model, ask } satisfies DecisionModelAdapter;
  });
