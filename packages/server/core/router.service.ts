import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { Classifier } from "./classifier.service";
import type { Question } from "./decision-model.service";
import { DecisionModel, choiceOf, noulOf } from "./decision-model.service";

/**
 * Which handler should run — decided in two tiers.
 *
 * The second tier is the DecisionModel (`decision-model.service.ts`): Jev or
 * Gemini Decision, whichever `DECISION_MODEL` picks. The notes below were
 * measured with Jev.
 *
 * ── Why two ────────────────────────────────────────────────────────────────
 * MiniLM is a sentence embedder: it is local, ~40ms, offline, and deterministic,
 * and it is the only tier that can answer fast enough to underline the matching
 * words in the composer as you type. What it cannot do is *understand* — it
 * compares sentence shapes, so "write me a haiku about rain" lands near the
 * weather examples, and a Portuguese sentence lands nowhere in particular.
 * Every workaround in `classifier.service.ts` (the `<DATE>` normaliser, the
 * head window, the `...` anchors) exists to patch that gap from the outside.
 *
 * Jev reads the message. It is ~280ms and remote, but it answers a Choice over
 * every registered intent *with calibrated confidence*, which is the thing a
 * cosine score is not: 0.62 from MiniLM does not mean "62% likely", while Jev
 * reporting 0.45 genuinely means it cannot tell these two apart.
 *
 * So: trust MiniLM when it is sure, ask Jev when it is not. Measured over the
 * 26 cases in `tools/route-check.ts` plus 23 paraphrases, fall-throughs and
 * Portuguese messages, MiniLM alone got 38/49 and this router got 49/49. Run
 * `npx tsx tools/route-check.ts` to see both tiers side by side.
 *
 * ── Which tier wins ─────────────────────────────────────────────────────────
 * Above `routerFastPath` MiniLM decides alone and no request is made — that is
 * the common case, and it stays as fast and as offline as it is today. Below
 * it, Jev's answer replaces MiniLM's **when Jev is confident**. When Jev is
 * unsure, a weak MiniLM match runs only if Jev's own pick is the same handler;
 * otherwise nothing matches and the conversational responder answers. When Jev
 * is unavailable or fails, MiniLM's own threshold decides, exactly as before.
 * Jev overriding a weak MiniLM match is the point, not a side effect: it is
 * what stops a haiku request reaching the weather skill.
 *
 * ── Speculative questions are free ─────────────────────────────────────────
 * Every question in a request is evaluated in parallel against the same state,
 * so the escalation also asks whether the message can be understood on its own.
 * That answer costs nothing extra and replaces a keyword list — see
 * `skills/resolve-references.ts`.
 */

/** One ranked intent from the local classifier. */
export interface RouteCandidate {
  readonly id: string;
  readonly score: number;
}

export interface RouteDecision {
  /** The intent to run, or null to fall through to the conversational responder. */
  readonly id: string | null;
  /** MiniLM cosine when `via` is "minilm"; the DecisionModel's confidence when it is "decision". */
  readonly confidence: number;
  /** Which tier settled it. "minilm" also covers "the DecisionModel was asked but declined". */
  readonly via: "minilm" | "decision";
  /** MiniLM's ranking, kept for IntentionUnknownEvent and for debugging. */
  readonly candidates: readonly RouteCandidate[];
  /**
   * Whether the message stands on its own, per the DecisionModel. `null` when it was not
   * asked (fast path, or the remote tier is off) — callers fall back to the
   * local heuristic then, rather than assuming either answer.
   */
  readonly selfContained: boolean | null;
}

/**
 * How many example phrasings of an intent go into its Choice criteria.
 *
 * The criteria are what tell the DecisionModel what each option means, and the examples are
 * already the human-written answer to that question. Capped because a few
 * skills carry 20–40 examples and the whole request shares one context budget —
 * the first dozen are plenty to characterise an intent.
 */
const MAX_CRITERIA_EXAMPLES = 12;

/** The option that means "no handler" — the conversational responder's slot. */
const NONE = "none";

const NONE_CRITERION =
  "General conversation, a question about the world, small talk, thanks, or a " +
  "request to write or explain something. Nothing any other option handles.";

const INTENT_INSTRUCTIONS =
  "The user sent `user_message` to their personal assistant. Which handler " +
  "should process it? Choose the handler whose example phrasings mean the " +
  `same kind of request. Choose "${NONE}" when no handler fits.`;

const SELF_CONTAINED_INSTRUCTIONS =
  "`user_message` can be understood on its own, without reading the " +
  "conversation before it. Answer false when it leans on something earlier — " +
  "a pronoun with no referent, a bare time like \"tomorrow\" with nothing to " +
  "anchor it, a fragment that continues a previous sentence, or a reply to a " +
  "question that is not shown.";

/** `"create a note ..."` is a classifier anchor; the DecisionModel should read the words only. */
const stripAnchor = (example: string): string =>
  example.replace(/\s*(\.\.\.|…)\s*$/, "").trim();

const makeRouter = Effect.gen(function* () {
    const classifier = yield* Classifier;
    const decisions = yield* DecisionModel;
    const fastPath = yield* AppConfig.routerFastPath;
    const minConfidence = yield* AppConfig.routerMinConfidence;

    /**
     * intent id → what that option means, built once at registration.
     *
     * Rebuilt per message it would be wasted work: the intents only change when
     * skills are (re)loaded, which is when `register` runs.
     */
    const criteria = new Map<string, string>();

    const register = (
      id: string,
      examples: readonly string[],
    ): Effect.Effect<void, never> =>
      Effect.gen(function* () {
        const phrasings = examples
          .map(stripAnchor)
          .filter((e) => e.length > 0)
          .slice(0, MAX_CRITERIA_EXAMPLES);
        if (phrasings.length > 0) {
          criteria.set(id, `Messages like: ${phrasings.join("; ")}`);
        }
      });

    const clear = (): Effect.Effect<void> =>
      Effect.sync(() => {
        criteria.clear();
      });

    /**
     * Escalation needs both a configured remote tier and something to choose
     * between — before `register` has run there are no options, and a Choice
     * with only "none" in it is not a question.
     */
    const canEscalate = () => decisions.available && criteria.size > 0;

    const questions = (): Record<string, Question> => ({
      intent: {
        type: "choice",
        instructions: INTENT_INSTRUCTIONS,
        criteria: {
          ...Object.fromEntries(criteria),
          [NONE]: NONE_CRITERION,
        },
      },
      // Speculative: usually irrelevant (the message is self-contained), and
      // free, because it is evaluated in parallel with the Choice above.
      self_contained: { type: "noul", instructions: SELF_CONTAINED_INSTRUCTIONS },
    });

    const localDecision = (
      candidates: readonly RouteCandidate[],
      selfContained: boolean | null,
    ): RouteDecision => {
      const top = candidates[0];
      const matched = top && top.score >= classifier.threshold ? top : null;
      return {
        id: matched?.id ?? null,
        confidence: matched?.score ?? top?.score ?? 0,
        via: "minilm",
        candidates,
        selfContained,
      };
    };

    const route = (text: string): Effect.Effect<RouteDecision> =>
      Effect.gen(function* () {
        const candidates = yield* classifier.classify(text).pipe(
          Effect.catch((err) =>
            Effect.logWarning(`Router: classifier error: ${err.message}`).pipe(
              Effect.as([] as RouteCandidate[]),
            ),
          ),
        );

        const top = candidates[0];

        // 1) MiniLM is sure. No request, no latency, no network.
        if (top && top.score >= fastPath) {
          return {
            id: top.id,
            confidence: top.score,
            via: "minilm" as const,
            candidates,
            selfContained: null,
          };
        }

        // 2) No remote tier → the classifier's own threshold decides, which is
        //    exactly what happened before this service existed.
        if (!canEscalate()) return localDecision(candidates, null);

        // 3) Escalate. One request, both questions.
        const answers = yield* decisions
          .ask({ user_message: text }, questions())
          .pipe(
            Effect.catch((err) =>
              Effect.logWarning(
                `Router: DecisionModel unavailable (${err.tag ?? "error"}: ${err.message}) — ` +
                  "falling back to the local classifier.",
              ).pipe(Effect.as(null)),
            ),
          );

        if (!answers) return localDecision(candidates, null);

        const noul = noulOf(answers, "self_contained");
        const selfContained = noul === null ? null : noul >= 0.5;

        const intent = choiceOf(answers, "intent");
        // No answer to the question at all: the classifier's threshold decides,
        // as when the remote tier is off.
        if (!intent) return localDecision(candidates, selfContained);

        // A low-confidence answer is the DecisionModel saying it cannot tell,
        // about a message MiniLM was not sure of either. A weak cosine match
        // is then a guess, and a guess runs a plugin: "what is left to book
        // for my trip?" reached a smart-home plugin at 0.62 this way. So the
        // weak match stands only when both tiers name the same handler;
        // otherwise the message goes to the conversational responder, which
        // can still call a plugin's tools.
        if (intent.confidence < minConfidence) {
          const local = localDecision(candidates, selfContained);
          return local.id !== null && local.id === intent.choice
            ? local
            : { ...local, id: null };
        }

        // The options are a closed set we supplied, so this is belt-and-braces:
        // an id we do not know about must not reach the dispatcher.
        const chosen =
          intent.choice === NONE || !criteria.has(intent.choice)
            ? null
            : intent.choice;

        return {
          id: chosen,
          confidence: intent.confidence,
          via: "decision" as const,
          candidates,
          selfContained,
        };
      });

    const description =
      "Two-tier intent router. The local MiniLM classifier decides on its own " +
      "when it scores above the fast-path threshold; below it, the DecisionModel " +
      "answers a Choice over every registered intent with calibrated " +
      "confidence and wins when confident. When it is unsure, a weak MiniLM " +
      "match runs only if both name the same handler; when it is unavailable, " +
      "MiniLM decides alone.";

    return {
      register,
      clear,
      route,
      /**
       * Whether the remote tier is configured. A plain boolean, not a getter:
       * `Effect.Service` snapshots the returned object's properties, so a
       * getter here would be evaluated once at construction — before any
       * intent had been registered — and answer false forever.
       */
      available: decisions.available,
      fastPath,
      minConfidence,
      description,
    };
  });

export class Router extends Context.Service<
  Router,
  Effect.Success<typeof makeRouter>
>()("Router") {
  // Both are also merged into InfrastructureLive; Effect memoises a layer by
  // identity, so naming them here reuses those instances rather than building
  // a second MiniLM (which would load the model twice).
  /** The router alone: a test provides its own Classifier and DecisionModel. */
  static readonly layer = Layer.effect(Router)(makeRouter);

  static readonly Default = Router.layer.pipe(
    Layer.provide(Layer.merge(Classifier.Default, DecisionModel.Default)),
  );
}