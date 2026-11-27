import { Context, Effect, Layer } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { ClassifierError } from "../runtime/runtime.errors";
import { normaliseEntities } from "./entities";

/**
 * One embedded example. We keep TWO views so a leading imperative dominates:
 *  - `full`   — the whole example (or, for a `...` prefix example, just the
 *               anchor before the `...`).
 *  - `head`   — the first `headLen` words of the example. For normal examples
 *               that's the leading window; for prefix examples it equals `full`.
 * `headLen` is the word count the input is truncated to when comparing against
 * `head`, so we compare like-for-like leading windows.
 */
interface ExampleEmbedding {
  full: number[];
  head: number[];
  headLen: number;
  /**
   * `...`-anchored example ("create a note ..."). Matched ONLY on the leading
   * window (input's first `headLen` words vs the anchor), so anything after the
   * anchor in the user's message is accepted — the anchor alone decides it.
   */
  isPrefix: boolean;
}

interface IntentRecord {
  /** Stable key for the intention, e.g. `english.translate`. */
  id: string;
  /** Original example phrases — kept for debugging. */
  examples: string[];
  /** Per-example embeddings (full + leading-window views). */
  embs: ExampleEmbedding[];
}

export interface ClassificationResult {
  id: string;
  score: number;
}

/**
 * The stretch of the input that carried a match, as character offsets into the
 * text that was classified (end exclusive). What the composer underlines.
 */
export interface MatchSpan {
  start: number;
  end: number;
}

/** Split into words on whitespace. */
const words = (text: string): string[] =>
  text.trim().split(/\s+/).filter(Boolean);

/** Words with their character offsets, so a match can be pointed at in the original. */
const tokens = (text: string): Array<{ text: string; start: number; end: number }> =>
  [...text.matchAll(/\S+/g)].map((m) => ({
    text: m[0],
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));

/** First `n` words of `text`, rejoined. */
const firstWords = (text: string, n: number): string =>
  words(text).slice(0, n).join(" ");

/**
 * A `...` (or `…`) marker in an example means "match on the words before it;
 * anything after is accepted". Returns the anchor text and whether the example
 * was a prefix anchor.
 */
const parsePrefixExample = (
  example: string,
): { text: string; isPrefix: boolean } => {
  const m = example.match(/\.\.\.|…/);
  if (!m || m.index === undefined)
    return { text: example.trim(), isPrefix: false };
  return { text: example.slice(0, m.index).trim(), isPrefix: true };
};

/** Past this many words, occlusion tells you nothing — see `attribute`. */
const ATTRIBUTION_MAX_WORDS = 24;
/** Below this, no word stood out and the highlight would be arbitrary. */
const ATTRIBUTION_MIN_DROP = 0.01;
/** Neighbours within this fraction of the peak join the highlighted phrase. */
const ATTRIBUTION_SPAN_RATIO = 0.6;

export const cosine = (a: number[], b: number[]): number => {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
};

type FeatureExtractor = (
  text: string,
  opts: { pooling: string; normalize: boolean },
) => Promise<{ data: ArrayLike<number> }>;

/** Best-effort one-line description of a ClassifierError's underlying cause. */
const causeMessage = (err: ClassifierError): string => {
  const c = err.cause;
  if (c instanceof Error) return c.message.split("\n")[0];
  if (typeof c === "string") return c.split("\n")[0];
  return err.message;
};

/**
 * Load the MiniLM feature-extractor. On failure we return `null` (the app keeps
 * serving) but log **loudly at error level** with the real cause — a silent
 * degrade is exactly what let a broken model quietly misroute every message.
 * With no model the classifier matches nothing, so everything falls through to
 * the conversational responder instead of being sprayed at random skills.
 */
const loadModel = (): Effect.Effect<FeatureExtractor | null> =>
  Effect.tryPromise({
    try: async () => {
      const mod = await import("@huggingface/transformers");
      // q8 is the quantized ONNX file the old @xenova/transformers loaded by
      // default, so the vectors (and the thresholds tuned on them) stay put.
      const extractor = await mod.pipeline(
        "feature-extraction",
        "Xenova/all-MiniLM-L6-v2",
        { dtype: "q8" },
      );
      return extractor as unknown as FeatureExtractor;
    },
    catch: (cause) =>
      new ClassifierError({ message: "Failed to load the MiniLM model", cause }),
  }).pipe(
    Effect.tap(() => Effect.logInfo("Classifier: MiniLM model loaded")),
    Effect.catch((err) =>
      Effect.logError(
        "🚨 Classifier: MiniLM model FAILED to load — intent classification is " +
          "DISABLED. Every message will fall through to the conversational " +
          "responder until this is fixed (no skills will match). Cause: " +
          causeMessage(err),
      ).pipe(Effect.as(null)),
    ),
  );

const makeClassifier = Effect.gen(function* () {
    const threshold = yield* AppConfig.classifierThreshold;
    const headWords = yield* AppConfig.classifierHeadWords;
    const extractor = yield* loadModel();
    const intents = new Map<string, IntentRecord>();
    // Union of every example's `headLen`; the input is embedded once per
    // distinct length at classify time (small set — anchors + the head window).
    const neededPrefixLens = new Set<number>();

    const available = extractor !== null;

    const embed = (text: string): Effect.Effect<number[], ClassifierError> =>
      !extractor
        ? Effect.fail(
            new ClassifierError({ message: "MiniLM model not available" }),
          )
        : Effect.tryPromise({
            try: async () => {
              const out = await extractor!(text, {
                pooling: "mean",
                normalize: true,
              });
              return Array.from(out.data);
            },
            catch: (cause) =>
              new ClassifierError({ message: "Embedding failed", cause }),
          });

    const register = (
      id: string,
      examples: string[],
    ): Effect.Effect<void, ClassifierError> =>
      Effect.gen(function* () {
        // No model → no embeddings to compare against; classify() returns [] so
        // the message routes to the conversational fallback. Skip registration.
        if (!extractor) return;
        const embs: ExampleEmbedding[] = [];
        for (const ex of examples) {
          const parsed = parsePrefixExample(ex);
          const isPrefix = parsed.isPrefix;
          // Normalised AFTER the `...` marker is parsed off, so the anchor
          // keeps its meaning, and through the SAME function the input goes
          // through at classify time — see core/entities.ts. Normalising one
          // side only would make routing worse than not doing it at all.
          const text = normaliseEntities(parsed.text);
          if (!text) continue;
          const wc = words(text).length;
          const full = yield* embed(text);
          if (isPrefix) {
            // Anchor-only: compare the input's first `wc` words to the anchor.
            embs.push({ full, head: full, headLen: wc, isPrefix: true });
            neededPrefixLens.add(wc);
          } else {
            const headLen = Math.min(headWords, wc);
            const head =
              headLen >= wc ? full : yield* embed(firstWords(text, headLen));
            embs.push({ full, head, headLen, isPrefix: false });
            neededPrefixLens.add(headLen);
          }
        }
        intents.set(id, { id, examples, embs });
      });

    const clear = (): Effect.Effect<void> =>
      Effect.sync(() => {
        intents.clear();
        neededPrefixLens.clear();
      });

    const classify = (
      input: string,
    ): Effect.Effect<ClassificationResult[], ClassifierError> =>
      Effect.gen(function* () {
        // No model (or nothing registered) → no confident matches. Returning []
        // makes the subscriber emit IntentionUnknownEvent → conversational
        // fallback, rather than matching on a meaningless embedding.
        if (!extractor || intents.size === 0)
          return [] as ClassificationResult[];

        // Both sides of every comparison below are normalised. Word windows
        // are counted on the normalised text too, because a replaced span
        // changes the count ("tomorrow at 9am" is three words, `<DATETIME>` is
        // one) and the examples were registered the same way.
        const text = normaliseEntities(input);
        const fullIn = yield* embed(text);
        const inWords = words(text).length;

        // Embed the input's leading window once per distinct length any example
        // needs. Lengths ≥ the input's own length reuse the full embedding.
        const prefixIn = new Map<number, number[]>();
        for (const len of neededPrefixLens) {
          prefixIn.set(
            len,
            len >= inWords ? fullIn : yield* embed(firstWords(text, len)),
          );
        }

        const results: ClassificationResult[] = [];
        for (const intent of intents.values()) {
          let best = 0;
          for (const ex of intent.embs) {
            const headIn = prefixIn.get(ex.headLen) ?? fullIn;
            // Prefix anchors match on the leading window ALONE (so trailing
            // content can't dilute them); normal examples take the better of the
            // full-message and leading-window comparisons.
            const score = ex.isPrefix
              ? cosine(headIn, ex.full)
              : Math.max(cosine(fullIn, ex.full), cosine(headIn, ex.head));
            if (score > best) best = score;
          }
          results.push({ id: intent.id, score: best });
        }
        results.sort((a, b) => b.score - a.score);
        return results;
      });

    /**
     * If a `...`-anchored example is what this intent matched on, how many
     * words its anchor covers; null when a plain example won instead.
     *
     * Scored the same way `classify` scores — anchors on the leading window
     * alone, plain examples on the better of full and leading — so this agrees
     * with the routing decision rather than second-guessing it.
     */
    const bestPrefixAnchor = (
      input: string,
      intent: IntentRecord,
    ): Effect.Effect<number | null, ClassifierError> =>
      Effect.gen(function* () {
        const fullIn = yield* embed(input);
        const inWords = words(input).length;
        const heads = new Map<number, number[]>();
        for (const ex of intent.embs) {
          if (heads.has(ex.headLen)) continue;
          heads.set(
            ex.headLen,
            ex.headLen >= inWords ? fullIn : yield* embed(firstWords(input, ex.headLen)),
          );
        }
        let best = -1;
        let bestLen: number | null = null;
        for (const ex of intent.embs) {
          const headIn = heads.get(ex.headLen) ?? fullIn;
          const score = ex.isPrefix
            ? cosine(headIn, ex.full)
            : Math.max(cosine(fullIn, ex.full), cosine(headIn, ex.head));
          if (score > best) {
            best = score;
            bestLen = ex.isPrefix ? ex.headLen : null;
          }
        }
        return bestLen;
      });

    /**
     * Which words in `input` actually carried the match to `intentId` — what
     * the composer highlights.
     *
     * Occlusion: drop one word, re-embed, and see how far the score falls. The
     * word whose absence costs the most is the one doing the work, and the
     * contiguous run of words that cost nearly as much is the phrase. It is the
     * honest answer to "why this skill?" in a way that keyword matching is not:
     * "weather" scores highly against the weather examples, and "my town"
     * barely moves the needle, so only the first is underlined.
     *
     * Note it works on the RAW input, not the normalised text `classify` uses.
     * That is required, not an oversight: the span it returns is a pair of
     * character offsets the composer uses to mark up what the user actually
     * typed, and offsets into "remind me to buy milk <DATE>" address nothing
     * on screen. The cost is that it scores raw text against normalised
     * example embeddings, which makes a date in the message look uninformative
     * — arguably right, since the date is not what routed the message, "remind
     * me" is.
     *
     * Two further approximations, because this is an affordance and not a
     * routing decision:
     *
     *  - The occlusion pass scores against each example's FULL embedding, not
     *    the head-window blend `classify` uses. Reproducing that exactly would
     *    mean re-embedding every prefix length per occlusion — many times the
     *    cost, for a highlight that lands in the same place almost always.
     *    (Prefix anchors do NOT go through this: they are handled exactly,
     *    below, because there the approximation is not close, it is wrong.)
     *  - It is skipped for long drafts. Removing one word from thirty barely
     *    changes the embedding, so every drop is noise; and a long message has
     *    no crisp trigger phrase to point at anyway.
     */
    const attribute = (
      input: string,
      intentId: string,
    ): Effect.Effect<MatchSpan | null, ClassifierError> =>
      Effect.gen(function* () {
        const intent = intents.get(intentId);
        if (!extractor || !intent || intent.embs.length === 0) return null;

        const toks = tokens(input);
        // One word is its own answer and needs no explaining; past the cap the
        // signal is gone (see above).
        if (toks.length < 2 || toks.length > ATTRIBUTION_MAX_WORDS) return null;

        // A `...` anchor is not an approximation problem — it is the answer.
        // "create a note ..." matched on those three words ALONE, by
        // construction, and occlusion would happily report "reading list"
        // instead because that is what carries the sentence's meaning. It did
        // not carry the routing. So when the intent's best example is an
        // anchor, the anchor's own width is the span, exactly.
        const anchor = yield* bestPrefixAnchor(input, intent);
        if (anchor !== null) {
          const width = Math.min(anchor, toks.length);
          return { start: toks[0].start, end: toks[width - 1].end };
        }

        const score = (text: string): Effect.Effect<number, ClassifierError> =>
          Effect.map(embed(text), (v) =>
            intent.embs.reduce((best, ex) => Math.max(best, cosine(v, ex.full)), 0),
          );

        const base = yield* score(input);
        const drops: number[] = [];
        for (let i = 0; i < toks.length; i++) {
          const without = toks
            .filter((_, j) => j !== i)
            .map((t) => t.text)
            .join(" ");
          drops.push(base - (yield* score(without)));
        }

        const peak = Math.max(...drops);
        // Every word mattering equally means none of them did in particular —
        // highlighting the whole draft says nothing, so say nothing.
        if (peak < ATTRIBUTION_MIN_DROP) return null;

        const bar = peak * ATTRIBUTION_SPAN_RATIO;
        let lo = drops.indexOf(peak);
        let hi = lo;
        while (lo > 0 && drops[lo - 1] >= bar) lo--;
        while (hi < drops.length - 1 && drops[hi + 1] >= bar) hi++;
        // A span covering everything is the same non-answer as no span at all.
        if (lo === 0 && hi === drops.length - 1) return null;

        return { start: toks[lo].start, end: toks[hi].end };
      });

    const ids = (): Effect.Effect<string[]> =>
      Effect.sync(() => Array.from(intents.keys()));

    const description =
      "Local intent classifier. Embeds a message with a MiniLM " +
      "sentence-transformer and cosine-matches it against each skill's example " +
      "phrases; the best match above the threshold picks the skill to run. To " +
      "stop trailing content from diluting a leading imperative, it also scores " +
      'a leading-word window; an example ending in `...` ("create a note ...") ' +
      "matches on its anchor alone, so anything the user types after still routes.";

    return {
      register,
      clear,
      classify,
      attribute,
      threshold,
      ids,
      /**
       * Embed arbitrary text with the shared MiniLM pipeline (normalized,
       * mean-pooled). Other services (e.g. Memory) reuse this so the model is
       * only ever loaded once. Fails with ClassifierError when the model
       * isn't available — check {@link available} first.
       */
      embed,
      /** Whether the MiniLM model loaded; when false, classification is off. */
      available,
      description,
    };
  });

export class Classifier extends Context.Service<
  Classifier,
  Effect.Success<typeof makeClassifier>
>()("Classifier") {
  static readonly Default = Layer.effect(Classifier)(makeClassifier);
}