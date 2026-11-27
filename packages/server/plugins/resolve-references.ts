import { Effect } from "effect";
import type { ProjectedMessage } from "@laika/shared/message.class";
import { hasTimeExpression } from "../core/entities";

/**
 * Resolving a message against the conversation it arrived in.
 *
 * ── The problem this solves, and the one it does NOT ────────────────────────
 * "make a reminder to wash clothes", sent right after "how is the weather
 * tomorrow?", is a **new intent** (reminders, not weather) that nonetheless
 * cannot be understood on its own: the word doing the work — "tomorrow" — is
 * only present in the previous turn.
 *
 * So the question worth asking is NOT "is this a new conversation or a
 * continuing one". That framing gets the example above wrong in the most
 * damaging way: answering "continuing" argues for routing it to the weather
 * skill. The question is **"is this message self-contained?"** — which is local,
 * decidable, and exactly what breaks.
 *
 * ── Why a rewrite rather than a flag ────────────────────────────────────────
 * The output is a self-contained rewrite of the user's text, which the
 * classifier then sees in place of the original:
 *
 *   "make a reminder to wash clothes"
 *     → "make a reminder to wash clothes tomorrow, 30 Aug 2026"
 *
 * That shape is deliberate:
 *
 *   · The classifier is trained on ~34 STANDALONE intent phrasings and judged
 *     against a cosine threshold. Feeding it raw conversational text would
 *     quietly shift its input distribution and make that threshold mean
 *     something different; feeding it a self-contained sentence keeps the
 *     training set honest, with no retraining.
 *   · It fixes grounding for EVERY skill at once. Today five skills each
 *     hand-roll `ctx.history.filter(...).slice(...)` into their own prompt, so
 *     whether "tomorrow" resolves depends on which skill you land in and how
 *     its author happened to write that prompt.
 *   · It is inspectable. The rewrite is carried on IntentionMatchedEvent and
 *     shows up in the event log and the visualizer, which is a far better
 *     debugging surface than a confidence score.
 *   · It degrades to a no-op: an unchanged rewrite means nothing was inherited.
 */

/**
 * Words and shapes that mean "this sentence leans on something said earlier".
 *
 * This is a cheap PRE-FILTER, not the decision — its only job is to decide
 * whether the LLM rewrite below is worth paying for. It is deliberately tuned
 * for recall over precision: a false positive costs one model call that returns
 * the text unchanged, while a false negative silently reproduces the bug this
 * module exists to fix.
 */
const DEPENDENT_MARKERS = [
  // Deixis — time and place that only mean something relative to the last turn.
  "tomorrow",
  "today",
  "tonight",
  "yesterday",
  "then",
  "there",
  "later",
  "afterwards",
  "that day",
  "this weekend",
  // Anaphora — a referent that is not in this sentence.
  "it",
  "that",
  "this",
  "those",
  "these",
  "them",
  "the same",
  "the second",
  "the first",
  "the last one",
  "that one",
  "the other",
  // Continuation adverbs.
  "also",
  "again",
  "too",
  "instead",
  "as well",
  "either",
];

/** Openers that make a message a fragment of the previous one. */
const FRAGMENT_OPENERS = [
  "and ",
  "but ",
  "or ",
  "so ",
  "what about",
  "how about",
  "why not",
  "make it",
  "same ",
  "no, ",
  "yes, ",
  "actually",
];

/**
 * True when `text` looks like it cannot stand on its own.
 *
 * Pure and synchronous on purpose: it runs on every inbound user message, and
 * the common case ("play some music") must cost nothing.
 */
export const needsResolution = (text: string): boolean => {
  const t = text.trim().toLowerCase();
  if (!t) return false;

  // A bare fragment — no verb worth speaking of, just a few words — is almost
  // always an answer or an amendment to what came before.
  const words = t.split(/\s+/);
  if (words.length <= 2) return true;

  if (FRAGMENT_OPENERS.some((opener) => t.startsWith(opener))) return true;

  // Word-boundary matching: "it" must not fire on "item", and "that" must not
  // fire on "thatch". Substring matching here would flag nearly everything.
  return DEPENDENT_MARKERS.some((marker) =>
    new RegExp(`(^|[^a-z])${marker.replace(/ /g, "\\s+")}([^a-z]|$)`).test(t),
  );
};

/** The last few turns, as `role: content` lines — the format both prompts use. */
const transcriptOf = (turns: readonly ProjectedMessage[]): string =>
  turns.map((m) => `${m.role}: ${m.content}`).join("\n");

/** How many prior turns the rewrite is allowed to see. */
const HISTORY_WINDOW = 6;

export interface ResolvedReference {
  /** The self-contained text. Equal to the input when nothing was inherited. */
  readonly text: string;
  /** True when the rewrite actually inherited something. */
  readonly changed: boolean;
}

const PROMPT_GUARD =
  "If the message is already self-contained, or the conversation does not " +
  "supply what is missing, return it EXACTLY as given.";

/**
 * Rewrite `text` so it stands on its own, using the last few turns.
 *
 * Never throws and never blocks a message: any model failure returns the
 * original text unchanged, because a routing decision made on the user's own
 * words is a far better failure than no reply at all.
 */
export const resolveReferences = (
  text: string,
  history: readonly ProjectedMessage[],
  ai: { generateText: (prompt: string) => Effect.Effect<string, unknown> },
  now: Date = new Date(),
): Effect.Effect<ResolvedReference> =>
  Effect.gen(function* () {
    const turns = history.slice(-HISTORY_WINDOW);
    if (turns.length === 0) return { text, changed: false };

    const transcript = transcriptOf(turns);

    const prompt = `
      You rewrite the last user message so that it can be understood on its own,
      without the conversation above it.

      Resolve only what the conversation actually establishes: dates implied by
      words like "tomorrow", pronouns, and references such as "that one" or
      "the same". Preserve the user's intent, wording and tone otherwise — you
      are filling in referents, NOT rephrasing, expanding or answering.
      ${PROMPT_GUARD}

      Today is ${now.toDateString()}.

      Conversation:
      ${transcript}

      Last user message:
      ${text}

      Rewritten message:
    `;

    const raw = yield* ai
      .generateText(prompt)
      .pipe(Effect.catch(() => Effect.succeed(text)));

    const rewritten = String(raw)
      .trim()
      .replace(/^["']|["']$/g, "");

    // Guard against a model that answers the question, summarises, or otherwise
    // runs away with it. A resolution ADDS a referent — usually a few words —
    // so it should neither shrink the message nor balloon it.
    //
    // The ceiling is `max(1.8x, +60 chars)` rather than a plain multiple
    // because neither bound works alone: a multiple is far too generous for a
    // short message (3x of "yes" is nothing, 3x of a long one is a paragraph),
    // while a flat allowance would reject a legitimate expansion of a
    // two-word reply. Taking the larger of the two keeps both ends sane.
    const tooShort = rewritten.length < text.length * 0.6;
    const tooLong =
      rewritten.length > Math.max(text.length * 1.8, text.length + 60);
    if (!rewritten || tooShort || tooLong) return { text, changed: false };

    return { text: rewritten, changed: rewritten !== text };
  });

// ---------------------------------------------------------------------------
// Slot filling — the other half, and the one that handles the motivating case.
// ---------------------------------------------------------------------------

/**
 * `needsResolution` above catches messages that LOOK dependent: a fragment, a
 * pronoun, a bare "tomorrow". It cannot catch the case that prompted all of
 * this, because that one depends on an ABSENCE:
 *
 *   > how is the weather tomorrow?
 *   < it's sunny 32C
 *   > make a reminder to wash clothes      ← no marker, nothing to key off
 *
 * Nothing in that last message is anaphoric. It is a well-formed, standalone
 * English sentence — it just happens to be missing the date, and no keyword
 * heuristic can detect a word that is not there.
 *
 * Two facts, both measured, decide the design:
 *
 *   1. Routing was never the problem. That raw text already matches
 *      `todoist.remind` at 0.85 — the classifier is not confused, the handler
 *      is simply missing a date.
 *   2. Appending context could not have fixed routing anyway. The classifier
 *      matches prefix-anchored intents against a leading word window, so
 *      "…wash clothes" and "…wash clothes tomorrow, 30 Aug 2026" score
 *      BIT-IDENTICALLY (0.8529107392543807).
 *
 * So this half runs AFTER routing, not before, and only for the slots the
 * matched handler declared. That makes it cheaper (no call unless a declared
 * slot is genuinely absent) and structurally unable to change routing, which
 * the pre-classifier rewrite cannot promise.
 */

/**
 * The declared slots `text` does NOT already supply.
 *
 * ── Why this is a parser and not a regex ────────────────────────────────────
 * The asymmetry here is sharp: a **false positive is the bug** — a reminder
 * with no date is handed to the handler as though it had one, and the user gets
 * a reminder for a day they never named — whereas a false negative merely costs
 * a model call that answers NONE.
 *
 * This used to be a hand-rolled `HAS_DATE` regex tuned for exactly that
 * precision, and it was not precise. Its month alternative,
 * `(jan|feb|mar|…)[a-z]*`, has an unbounded tail, so `mar` matches **"mark"**,
 * `may` matches "maybe", `dec` matches "decide", `jan` matches "janitor" and
 * `apr` matches "apron". Measured against 17 phrasings it produced **7 false
 * positives** — "remind me to call the janitor", "maybe remind me to stretch"
 * and "mark the laundry task as done" all read as already-dated. Every one of
 * those skipped slot-filling.
 *
 * `core/entities.ts` parses grammatically instead and scored 0 false positives
 * and 0 false negatives on the same set. It is the same parse (and cache) the
 * classifier uses to normalise time expressions before embedding, so there is
 * one definition of "does this carry a time" rather than two that disagree.
 */

export const missingSlots = (
  text: string,
  needs: readonly string[] = [],
): string[] =>
  needs.filter((slot) => slot === "date" && !hasTimeExpression(text));

const SLOT_QUESTION: Record<string, string> = {
  date: "the date or time the user means",
};

/**
 * Fill `slots` from the conversation and fold them into the message.
 *
 * Returns the ORIGINAL text unchanged when the conversation does not establish
 * the slot — which is the case that must not be papered over. Inventing a date
 * here would produce a reminder for a day the user never mentioned, and they
 * would have no way to tell it apart from one they asked for. Better that the
 * handler notices the gap and asks.
 */
export const fillSlots = (
  text: string,
  slots: readonly string[],
  history: readonly ProjectedMessage[],
  ai: { generateText: (prompt: string) => Effect.Effect<string, unknown> },
  now: Date = new Date(),
): Effect.Effect<ResolvedReference> =>
  Effect.gen(function* () {
    const turns = history.slice(-HISTORY_WINDOW);
    if (slots.length === 0 || turns.length === 0) {
      return { text, changed: false };
    }

    const wanted = slots.map((s) => SLOT_QUESTION[s] ?? s).join(", and ");

    const prompt = `
      Read the conversation and decide what the user's last message leaves
      unsaid: ${wanted}.

      Answer with the last message rewritten to include it, changing nothing
      else. If the conversation does not actually establish it, answer with the
      single word NONE — do NOT guess, and do not use today's date as a default.

      Today is ${now.toDateString()}.

      Conversation:
      ${transcriptOf(turns)}

      Last user message:
      ${text}

      Answer:
    `;

    const raw = yield* ai
      .generateText(prompt)
      .pipe(Effect.catch(() => Effect.succeed("NONE")));

    const answer = String(raw)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (!answer || answer.toUpperCase().startsWith("NONE")) {
      return { text, changed: false };
    }

    // Same runaway guard as the rewrite above, and for the same reason: filling
    // a slot ADDS a few words, it does not restate the conversation.
    const tooShort = answer.length < text.length * 0.6;
    const tooLong =
      answer.length > Math.max(text.length * 1.8, text.length + 60);
    if (tooShort || tooLong) return { text, changed: false };

    return { text: answer, changed: answer !== text };
  });
