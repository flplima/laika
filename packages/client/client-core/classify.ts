/**
 * Draft classification for the composer's **intention chip**.
 *
 * The chip shows which skill a draft would be routed to *before* it is sent,
 * and lets the user override that routing. Both clients call this; the shape of
 * the answer and the debounce policy live here so the web and iOS composers
 * cannot drift into disagreeing about what the chip means.
 *
 * `POST /api/classify` is deliberately a plain request/response helper rather
 * than an event on the log — a draft is per-client and recomputed on every
 * keystroke, so it must not pollute the append-only log nor fan out over SSE.
 * See packages/core/http/routes/classify.ts.
 */

export interface IntentCandidate {
  /** Classifier intent id, `skill.handler`. */
  readonly id: string;
  readonly skill: string;
  readonly handler: string;
  /** Raw cosine similarity, 0..1. */
  readonly score: number;
  /**
   * Character offsets, into the TRIMMED text that was classified, of the words
   * that carried the routing. Only the auto-routed winner gets one — see the
   * server's classifier `attribute`.
   */
  readonly match?: { readonly start: number; readonly end: number };
  /** The skill's `makeSkill(..., { emoji })`. Absent unless it declared one. */
  readonly emoji?: string;
}

export interface ClassifyResult {
  /** False when the server has no embedding model loaded — hide the chip. */
  readonly available: boolean;
  /** Score at or above which the server would auto-route on send. */
  readonly threshold: number;
  readonly candidates: readonly IntentCandidate[];
  /**
   * The exact (trimmed) text this answer is about.
   *
   * Load-bearing for the inline highlight, not bookkeeping: `match` is a pair
   * of character offsets, and classification is debounced and asynchronous, so
   * an answer for "what's the weath" can land while the box already reads
   * "what's the weather in my town". Marking up the new text with the old
   * offsets underlines the wrong words. Every consumer compares this against
   * the live draft before trusting `match`.
   */
  readonly text: string;
}

const EMPTY: ClassifyResult = {
  available: false,
  threshold: 1,
  candidates: [],
  text: "",
};

/**
 * How long the composer waits after the last keystroke before classifying.
 *
 * Long enough that ordinary typing costs one request per pause rather than one
 * per character, short enough that the chip has settled by the time a thumb
 * reaches the send button.
 */
export const CLASSIFY_DEBOUNCE_MS = 300;

/**
 * Drafts shorter than this are not worth classifying: a couple of characters
 * match everything weakly, so the chip would flicker through unrelated skills
 * while someone types the first word.
 */
export const CLASSIFY_MIN_CHARS = 4;

/**
 * Classify a draft. Never throws — a chip is an affordance, and a failed
 * classify should leave the composer working exactly as it does today rather
 * than surfacing an error for something the user did not ask for.
 */
export const classifyDraft = async (
  apiBaseUrl: string,
  text: string,
  signal?: AbortSignal,
): Promise<ClassifyResult> => {
  const trimmed = text.trim();
  if (trimmed.length < CLASSIFY_MIN_CHARS) return EMPTY;

  try {
    const res = await fetch(`${apiBaseUrl}/classify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: trimmed }),
      signal,
    });
    if (!res.ok) return EMPTY;
    const body = (await res.json()) as Partial<ClassifyResult>;
    return {
      available: Boolean(body.available),
      threshold: typeof body.threshold === "number" ? body.threshold : 1,
      candidates: Array.isArray(body.candidates) ? body.candidates : [],
      text: trimmed,
    };
  } catch {
    // Includes the AbortError from a superseded keystroke, which is the
    // expected path far more often than a real failure.
    return EMPTY;
  }
};

/**
 * The candidate the server would actually dispatch to on send, or null when
 * nothing clears the threshold (the message would go to the fallback
 * responder). This is what the chip shows when the user has not overridden it.
 */
export const autoRoutedCandidate = (
  result: ClassifyResult,
): IntentCandidate | null => {
  const top = result.candidates[0];
  return top && top.score >= result.threshold ? top : null;
};

/** `todoist.add` → `todoist · add`, for a chip label. */
export const candidateLabel = (candidate: IntentCandidate): string =>
  `${candidate.skill} · ${candidate.handler}`;


/** One run of the draft, either inside the matched phrase or outside it. */
export interface DraftSegment {
  readonly text: string;
  readonly matched: boolean;
}

/**
 * Split a draft into the runs the composer renders: the words that routed it,
 * and everything else. Returns `null` when there is nothing to mark up — no
 * match, or an answer that has gone stale against what is now in the box.
 *
 * Shared rather than written twice because "which characters get the pill" has
 * to be the same answer in both composers; the *rendering* differs (react-dom
 * can mirror a textarea, iOS's native input cannot) but the split must not.
 */
export const draftSegments = (
  draft: string,
  result: ClassifyResult,
  candidate: IntentCandidate | null,
): readonly DraftSegment[] | null => {
  if (!candidate?.match) return null;

  // Offsets are into the trimmed text the server saw, so shift them past any
  // leading whitespace the box still holds.
  const lead = draft.length - draft.trimStart().length;
  if (draft.trim() !== result.text) return null; // stale answer, see `text`

  const start = lead + candidate.match.start;
  const end = lead + candidate.match.end;
  if (start < 0 || end > draft.length || start >= end) return null;

  const segments: DraftSegment[] = [];
  if (start > 0) segments.push({ text: draft.slice(0, start), matched: false });
  segments.push({ text: draft.slice(start, end), matched: true });
  if (end < draft.length) segments.push({ text: draft.slice(end), matched: false });
  return segments;
};

/**
 * The label for a chip that names the matched words rather than the intent —
 * "weather 🌦️" instead of "weather · current". Used where a composer cannot
 * mark up its own input (the iOS app's native `<input>`), so the same
 * information still reaches the user.
 */
export const matchedLabel = (
  draft: string,
  result: ClassifyResult,
  candidate: IntentCandidate | null,
): string | null => {
  const segments = draftSegments(draft, result, candidate);
  const phrase = segments?.find((s) => s.matched)?.text.trim();
  if (!phrase) return null;
  return candidate?.emoji ? `${phrase} ${candidate.emoji}` : phrase;
};
