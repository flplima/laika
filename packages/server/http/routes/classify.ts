import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Classifier } from "../../core/classifier.service";
import { SkillRegistry } from "../../plugins/plugins.registry";

/**
 * POST /api/classify  { text: string }
 *   → { available: boolean, threshold: number, candidates: Candidate[] }
 *
 * Classifies a *draft* message (what the composer's intention chip shows). This
 * is deliberately a plain request/response helper, NOT an event on the log: a
 * draft is per-client and re-computed on every (debounced) keystroke, so it must
 * not pollute the append-only event log nor broadcast to every SSE client. The
 * client debounces and calls this; the result drives the chip locally.
 *
 * `candidates` are the registered message-skill intents, ranked by match, each
 * mapped from the classifier's intent id to its skill/handler. `score` is the
 * raw cosine (0..1); the client renders it as a percentage. Only intents
 * scoring at/above `threshold` would actually be auto-dispatched on send, but we
 * return the top handful regardless so the user can override with a lower match.
 *
 * The winning candidate also carries `match` — the character offsets, into the
 * TRIMMED text that was sent, of the words that actually carried the routing —
 * and the skill's `emoji`. That is what lets the composer mark up the draft in
 * place ("what's the [weather 🌦️] in my town?") instead of showing a rail of
 * chips beside it. Only the winner gets one: attribution costs an embedding per
 * word, and nothing highlights a candidate the message is not going to.
 */

const MAX_CANDIDATES = 6;

interface Candidate {
  readonly id: string;
  readonly skill: string;
  readonly handler: string;
  readonly score: number;
  /** Character offsets into the trimmed text; only on the auto-routed winner. */
  readonly match?: { readonly start: number; readonly end: number };
  /** The skill's `makeSkill(..., { emoji })`, when it declared one. */
  readonly emoji?: string;
}

export const postClassifyHandler = Effect.gen(function* () {
  const classifier = yield* Classifier;
  const registry = yield* SkillRegistry;
  const req = yield* HttpServerRequest.HttpServerRequest;

  const body = (yield* req.json) as { text?: unknown } | null;
  const text =
    body && typeof body.text === "string" ? body.text.trim() : "";

  const base = {
    available: classifier.available,
    threshold: classifier.threshold,
  };

  if (!text) {
    return yield* HttpServerResponse.json({ ...base, candidates: [] });
  }

  const results = yield* classifier
    .classify(text)
    .pipe(Effect.catch(() => Effect.succeed([])));

  const candidates: Candidate[] = [];
  for (const r of results) {
    const entry = registry.findById(r.id);
    if (!entry) continue;
    candidates.push({
      id: r.id,
      skill: entry.skill,
      handler: entry.handler,
      score: r.score,
      ...(entry.emoji ? { emoji: entry.emoji } : {}),
    });
    if (candidates.length >= MAX_CANDIDATES) break;
  }

  // Attribution only for a winner that would actually be dispatched, and never
  // at the cost of the answer: a failure here drops the highlight and leaves
  // the rest of the response exactly as it was.
  const top = candidates[0];
  if (top && top.score >= classifier.threshold) {
    const span = yield* classifier
      .attribute(text, top.id)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (span) candidates[0] = { ...top, match: span };
  }

  return yield* HttpServerResponse.json({ ...base, candidates });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "classify_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.post./api/classify"),
);
