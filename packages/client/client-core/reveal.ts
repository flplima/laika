/**
 * The reveal of a message's text: its words fade in one after another, the
 * way an answer shows while a model writes it. Pure: this module only counts
 * words and says when each one starts; the renderers draw the fade.
 *
 * A message is counted in words as it is written (markdown), and drawn in
 * words as it is rendered. The two counts agree closely enough: the marks
 * that draw no text of their own (a heading's `##`, a list's `-`, a code
 * fence) count as nothing here.
 */

/** How long one word takes to fade in. */
export const REVEAL_FADE_MS = 380;
/** The time between two words starting, when there are few of them. */
export const REVEAL_STEP_MS = 28;
/** The longest the last word waits to start, however many words there are. */
export const REVEAL_SPREAD_MS = 900;

/** Which words of a bubble are appearing. Counts are in words. */
export interface Reveal {
  /** Words that were on screen before this bubble was drawn: never faded. */
  readonly settled: number;
  /** Words that have already started; the ones after start in turn. */
  readonly from: number;
}

const MARK = /^(#{1,6}|[-*+]|\d+[.)]|>+|```\S*|~~~\S*|-{3,}|\*{3,}|_{3,})$/;

/** The words a text holds, as the reveal counts them. */
export const revealWords = (text: string): number => {
  let count = 0;
  for (const token of text.split(/\s+/)) {
    if (token && !MARK.test(token)) count += 1;
  }
  return count;
};

/** The words in the first `chars` characters of `content`. */
export const revealWordsBefore = (content: string, chars: number): number =>
  chars <= 0 ? 0 : revealWords(content.slice(0, chars));

/**
 * When the word at `index` starts, in ms after the bubble drew it, given how
 * many words are appearing (`total - from`): the words share at most
 * `REVEAL_SPREAD_MS`, so a long message takes no longer than a short one.
 */
export const revealDelayMs = (index: number, reveal: Reveal, total: number): number => {
  const ahead = index - reveal.from;
  if (ahead <= 0) return 0;
  const appearing = Math.max(total - reveal.from, 1);
  const step = Math.min(REVEAL_STEP_MS, REVEAL_SPREAD_MS / appearing);
  return Math.round(ahead * step);
};

/** The draft of an answer on screen, and how much of it was there before. */
export interface StreamingDraft {
  readonly text: string;
  /** The characters of `text` the previous draft already held. */
  readonly shown: number;
}

/** The draft after more text arrived; null when the text is empty. */
export const nextStreamingDraft = (
  previous: StreamingDraft | null | undefined,
  text: string,
): StreamingDraft | null => {
  if (!text) return null;
  const before = previous?.text ?? "";
  return { text, shown: text.startsWith(before) ? before.length : 0 };
};

/**
 * Where a message that replaces a draft goes on from: the characters of the
 * draft it starts with (the draft may miss the last few), else none.
 */
export const revealFromDraft = (
  draft: StreamingDraft | null | undefined,
  content: string,
): number => {
  const text = draft?.text.trimEnd() ?? "";
  return text && content.startsWith(text) ? text.length : 0;
};
