/**
 * How long Laika talks by default. Every agent answer carries this rule (see
 * `AgentRunOptions.brief`), and the conversational fallback uses it too.
 *
 * Code that parses model output (JSON extraction, labels, SQL) must not get
 * it: a word cap there truncates data instead of tightening prose.
 */
export const BRIEF_REPLY =
  "Reply in under 25 words: the answer itself, plainly. No preamble, no " +
  "restating the question, no offers of further help. Go longer only when the " +
  "user explicitly asks for detail, an explanation or a full list.";
