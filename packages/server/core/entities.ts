import * as compromiseModule from "compromise";
import * as datesModule from "compromise-dates";

/**
 * Replace time expressions with placeholder tokens, so the classifier compares
 * the SHAPE of a request instead of its particulars.
 *
 * The problem it solves: "remind me to buy milk tomorrow" and "add a task to
 * buy milk" are near-identical to a sentence embedder — both are short,
 * imperative, and about milk — and they were separated by 0.02 of cosine, on
 * the wrong side. What actually distinguishes them is that one carries a time
 * and the other does not. Normalising turns that from a detail buried in the
 * wording into the most distinctive token in the sentence:
 *
 *   "remind me to buy milk tomorrow"  ->  "remind me to buy milk <DATE>"
 *   "notify me to take medication at 8pm" -> "notify me ... <TIME>"
 *   "remind me to drink water every hour" -> "remind me ... <EVERY>"
 *   "add a task to buy milk"          ->  unchanged
 *
 * ── The one thing to understand before changing this ────────────────────────
 * MiniLM has no idea what `<DATE>` means. It tokenises as a couple of rare
 * subwords with no useful learned meaning. This works because it makes the
 * EXAMPLE SETS LEXICALLY CONSISTENT — every reminder example ends up carrying a
 * placeholder and no task example does — not because the model understands the
 * token. Which means the normaliser must run over the registered examples and
 * the incoming message, through the same function. Normalise only one side and
 * you have made routing worse, not better.
 *
 * ── Why compromise and not a regex ──────────────────────────────────────────
 * This replaced a hand-rolled `HAS_DATE` regex whose month alternative,
 * `(jan|feb|mar|…)[a-z]*`, has an unbounded tail: `mar` matches "mark", `may`
 * matches "maybe", `dec` matches "decide", `jan` matches "janitor". Measured
 * over 17 phrasings it gave 7 false positives; this gives none. compromise also
 * separates `.times()` from `.dates()`, which is what makes `<TIME>`
 * distinguishable from `<DATE>` rather than one blunt token.
 *
 * `hasTimeExpression` below is the same parse, exported so slot-filling shares
 * it — one definition of "does this carry a time", not two that disagree.
 */

interface Match {
  text: string;
  offset: { start: number; length: number };
  /** From `.times()`: the parsed clock reading. */
  time?: { hour?: number; minute?: number };
  /** From `.dates()`: an ISO range, already in the parser's timezone. */
  dates?: { start?: string; end?: string };
}
type Parsed = Record<string, () => { json: (o?: object) => Match[] }>;
type Nlp = ((text: string) => Parsed) & { extend: (plugin: unknown) => Nlp };

/**
 * Interop, not ceremony. This package emits CommonJS and does NOT set
 * `esModuleInterop`, so `import nlp from "compromise"` compiles to
 * `require(...).default` — which is `undefined`, because compromise's CJS
 * export IS the callable. It resolves fine under tsx (ESM), so the breakage
 * only appears under ts-jest, i.e. in the test suite and not in dev. Take
 * whichever shape the loader actually handed over.
 */
const interop = <T>(mod: unknown): T =>
  ((mod as { default?: T }).default ?? mod) as T;

// `extend` mutates and returns the library; done once at module load.
const parser = interop<Nlp>(compromiseModule).extend(
  interop<unknown>(datesModule),
);

/**
 * Say so loudly if the parser did not load.
 *
 * Without this the failure is silent and expensive: `collect` catches, every
 * message normalises to itself, and routing quietly reverts to the behaviour
 * this module exists to fix — with nothing in the logs and every test that
 * does not assert on a date still passing. Same reasoning as the 🚨 on MiniLM's
 * load in classifier.service.ts: degrade, but never quietly.
 */
const usable = typeof parser === "function" && typeof parser("x")?.dates === "function";
if (!usable) {
  console.error(
    "🚨 Entities: compromise did not load — time expressions will NOT be " +
      "normalised before classification, so reminder-vs-task routing loses its " +
      "strongest signal. Check the compromise/compromise-dates interop in " +
      "core/entities.ts.",
  );
}

/** What a matched span is replaced with. Distinct tokens, distinct shapes. */
type Token = "<DATE>" | "<TIME>" | "<DATETIME>" | "<EVERY>" | "<DURATION>";

interface Span {
  start: number;
  end: number;
  token: Token;
}

/** A clock reading: 8pm, 9 am, 15:30. */
const CLOCK = /\b\d{1,2}\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b/i;
/** Recurrence, which is a reminder's strongest tell. */
const RECURRING = /\b(?:every|each)\b/i;

const tokenFor = (text: string, fromTimes: boolean): Token => {
  if (RECURRING.test(text)) return "<EVERY>";
  const hasClock = CLOCK.test(text);
  // "tomorrow at 9am" is both, and the pair is the strongest reminder signal
  // there is — worth its own token rather than being flattened to one side.
  if (hasClock && /\b(?:today|tonight|tomorrow|yesterday|next|this|last|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(text))
    return "<DATETIME>";
  if (hasClock || fromTimes) return "<TIME>";
  return "<DATE>";
};

/**
 * Punctuation is part of the sentence, not the entity: compromise reports
 * "today?" for "…my tasks today?", and swallowing the question mark turns a
 * question into a statement — which is exactly the kind of shape the rest of
 * the classifier is reading.
 */
const trimSpan = (text: string, start: number, end: number): [number, number] => {
  let s = start;
  let e = end;
  while (e > s && !/[\p{L}\p{N}]/u.test(text[e - 1]!)) e--;
  while (s < e && !/[\p{L}\p{N}]/u.test(text[s]!)) s++;
  return [s, e];
};

const collect = (text: string): Span[] => {
  if (!usable) return [];
  const doc = parser(text);

  const spans: Span[] = [];
  const add = (
    matches: Array<{ text: string; offset: { start: number; length: number } }>,
    fromTimes: boolean,
    forced?: Token,
  ) => {
    for (const m of matches) {
      const [start, end] = trimSpan(
        text,
        m.offset.start,
        m.offset.start + m.offset.length,
      );
      if (end <= start) continue;
      spans.push({ start, end, token: forced ?? tokenFor(m.text, fromTimes) });
    }
  };

  try {
    add(doc.dates?.().json({ offset: true }) ?? [], false);
    add(doc.times?.().json({ offset: true }) ?? [], true);
    add(doc.durations?.().json({ offset: true }) ?? [], false, "<DURATION>");
  } catch {
    // A parser failure must never cost us a classification — an un-normalised
    // message still routes, just without the extra signal.
    return [];
  }
  return spans;
};

/**
 * Longest span wins where two overlap. `.dates()` and `.times()` both report
 * "at 8pm", and `.dates()` reports "tomorrow at 9am" over the `.times()` "at
 * 9am" — taking the longer one keeps the combined `<DATETIME>` rather than
 * cutting it in half.
 */
const pickNonOverlapping = (spans: Span[]): Span[] => {
  const ordered = [...spans].sort(
    (a, b) => a.start - b.start || b.end - b.start - (a.end - a.start),
  );
  const kept: Span[] = [];
  for (const span of ordered) {
    if (kept.some((k) => span.start < k.end && k.start < span.end)) continue;
    kept.push(span);
  }
  return kept;
};

/** Cache: the same ~40 example sets are normalised on every boot, and the same draft arrives repeatedly while typing. */
const cache = new Map<string, string>();
const CACHE_MAX = 2000;

export const normaliseEntities = (text: string): string => {
  if (!text) return text;
  const hit = cache.get(text);
  if (hit !== undefined) return hit;

  let out = text;
  const kept = pickNonOverlapping(collect(text));
  // Right to left, so an earlier replacement cannot shift a later offset.
  for (const span of kept.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, span.start) + span.token + out.slice(span.end);
  }

  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(text, out);
  return out;
};

/**
 * Does `text` carry a time expression of its own?
 *
 * Same parse as {@link normaliseEntities} (and the same cache), exposed for
 * slot-filling: `skills/resolve-references.ts` uses it to decide whether a
 * handler that declares `needs: ["date"]` already has its date, or whether the
 * conversation has to be asked for one.
 *
 * The asymmetry that matters there: a **false positive is the bug** — a
 * date-less reminder gets handed to the handler as though it were dated — while
 * a false negative merely costs a model call that answers NONE. That is exactly
 * why this replaced a regex whose month alternative, `(jan|feb|mar|…)[a-z]*`,
 * read "mark the laundry task as done" as dated.
 */
export const hasTimeExpression = (text: string): boolean =>
  normaliseEntities(text) !== text;

// ---------------------------------------------------------------------------
// Parsers built on the same grammar, for skills that need the VALUE and not
// just a placeholder.
//
// ⚠️ All three are ENGLISH-ONLY, and the owner writes to Laika in English and
// Portuguese. Measured: "me acorda às 7" and "alarme para as 8 da manhã" both
// parse to null here, while the hand-rolled regexes they are meant to improve
// still return a usable answer. So every caller must treat these as a FIRST
// PASS with its existing parser as the fallback — `parseClockTime(t) ?? regex(t)`
// — never as a replacement. Swapping outright regresses every Portuguese
// message, which is the whole reason these are separate exports rather than an
// in-place edit of the skills.
// ---------------------------------------------------------------------------

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * The clock time in `text` as "HH:MM" (24h), or null when there is none.
 *
 * Takes the LAST time mentioned, because that is what an amendment means:
 * "change my 6am alarm to 7am" is about 7am. The regex this fronts took the
 * first number anywhere in the string, so it answered 06:00 — confirming the
 * alarm you were trying to move.
 */
export const parseClockTime = (text: string): string | null => {
  if (!usable || !text) return null;
  try {
    const hits = parser(text).times?.().json() ?? [];
    for (let i = hits.length - 1; i >= 0; i--) {
      const t = hits[i]?.time;
      if (t && typeof t.hour === "number") {
        return `${pad(t.hour)}:${pad(t.minute ?? 0)}`;
      }
    }
  } catch {
    /* fall through — the caller has its own parser */
  }
  return null;
};

/**
 * The date/time phrase in `text`, verbatim — e.g. "next friday" out of "pay
 * the bill next friday".
 *
 * Returned as the user's own words rather than a computed date so it can be
 * handed to Todoist's `due_string`, whose parser is better than anything worth
 * writing here and understands Portuguese besides. We only need compromise to
 * answer *whether* there is a date and *which words* it is.
 */
export const extractWhenPhrase = (text: string): string | null => {
  if (!usable || !text) return null;
  const spans = pickNonOverlapping(collect(text));
  if (spans.length === 0) return null;
  // The last one, for the same reason parseClockTime takes the last time.
  const span = spans.sort((a, b) => a.start - b.start).at(-1)!;
  const phrase = text.slice(span.start, span.end).trim();
  return phrase.length > 0 ? phrase : null;
};

/**
 * The date in `text` as "YYYY-MM-DD", or null.
 *
 * For callers that need a calendar date rather than a phrase — Todoist's
 * `due_date` field accepts only this shape and silently drops anything else.
 */
export const parseIsoDate = (text: string): string | null => {
  if (!usable || !text) return null;
  try {
    const hits = parser(text).dates?.().json() ?? [];
    for (const hit of hits) {
      const start = hit.dates?.start;
      // Already in the parser's timezone, so the first 10 chars are the local
      // calendar date — no UTC round-trip to shift it across midnight.
      if (typeof start === "string" && /^\d{4}-\d{2}-\d{2}/.test(start)) {
        return start.slice(0, 10);
      }
    }
  } catch {
    /* fall through */
  }
  return null;
};
