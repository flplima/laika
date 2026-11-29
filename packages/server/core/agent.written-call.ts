/**
 * A model that writes a tool call as text instead of making it.
 *
 * Some models (Gemini more than most) imitate a call they read in their
 * context, or write one as code, and end the turn: nothing ran, and the text
 * often goes on to confirm what never happened ("I'll check again at 23:29").
 * `Agent.run` uses this to refuse such a turn as an answer.
 *
 * Pure and deliberately narrow: a known tool name right before `(` or `{`
 * (`schedule_followup(in="5m")`, `notify_user{text: …}`), or the old
 * `[called name…` replay form. Prose that only names a tool ("I used
 * notify_user to tell you") is not a call.
 */

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Does `text` look like a tool call written out instead of made? `toolNames`
 * are the tools the model was given; only those count, so a function in a
 * code sample (`print(…)`) never does.
 */
export const writtenToolCall = (
  text: string | undefined,
  toolNames: ReadonlyArray<string>,
): boolean => {
  if (!text) return false;
  if (/\[called\s+[\w.-]+/.test(text)) return true;
  const names = toolNames.filter((n) => n.length > 0);
  if (names.length === 0) return false;
  // Longest first, so `list_followups` wins over a shorter prefix name.
  const alternation = [...names]
    .sort((a, b) => b.length - a.length)
    .map(escape)
    .join("|");
  // Not inside a longer identifier (`my_notify_user(`), but `api.name(` is
  // still a call (Gemini's `default_api.schedule_followup(...)`).
  const call = new RegExp(`(?<![\\w-])(?:${alternation})\\s*[({]`);
  return call.test(text);
};

/** The user turn `Agent.run` sends after a written call, once. */
export const WRITTEN_CALL_NUDGE =
  "You wrote a tool call as text; nothing ran. Call the tool itself, " +
  "through the tool-calling interface, then answer.";

/** The answer of a run that wrote a call as text again after the nudge. */
export const WRITTEN_CALL_FAILURE =
  "This run failed: the model wrote a tool call as text instead of making it, " +
  "twice, so nothing it described ran. Nothing was scheduled or done.";
