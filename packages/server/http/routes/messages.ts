import { isSensitiveEvent, shownData } from "../../events/events.sensitive";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { EventLog, type StoredEvent } from "../../events/events.log";
import { MessagesRead } from "../../projections/messages.read";

/**
 * GET /api/messages/:id — full detail for one message plus the causation stack
 * trace around it:
 *
 *   - `ancestors`   — the chain that LED to this message, root → … → parent.
 *                     For an assistant reply this is e.g. the user message →
 *                     IntentionMatched → (this reply). For a user message it's
 *                     empty (it's a root).
 *   - `descendants` — events this message CAUSED, breadth-first. For a user
 *                     message this is the classifier intent, the skill run, and
 *                     the assistant reply it produced.
 *
 * Each trace node carries the recorded `skill`/`handler` provenance (which
 * service produced it) when available, plus a short human summary. The client
 * tolerates any of these fields being absent.
 */

// Defensive bounds — causation chains are short in practice, but a corrupt log
// (or a self-referential cycle) must never hang the request.
const MAX_ANCESTORS = 64;
const MAX_DESCENDANTS = 512;

interface TraceNode {
  id: string;
  type: string;
  source: string;
  timestamp: number;
  causationId: string | null;
  skill: string | null;
  handler: string | null;
  /** Depth relative to the subject message (0 = a direct child/parent). */
  depth: number;
  summary: string;
  data: unknown;
}

const summarize = (e: StoredEvent): string => {
  const d = (e.data ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string =>
    typeof v === "string" ? v : String(v ?? "");
  switch (e.type) {
    case "MessageCreatedEvent":
      return `${str(d.role) || "?"}: ${str(d.content).slice(0, 100)}`;
    case "IntentionMatchedEvent":
      return `matched ${str(d.skill)}.${str(d.handler)} (${Math.round(
        (typeof d.confidence === "number" ? d.confidence : 0) * 100,
      )}%)`;
    case "IntentionUnknownEvent":
      return "no intent matched — fallback responder";
    case "SkillFailedEvent":
      return `${str(d.skill)}.${str(d.handler)} failed: ${str(d.error)}`;
    case "MessageActionSelectedEvent":
      return `answer: ${d.selected == null ? "unknown" : str(d.selected)}`;
    case "CronFiredEvent":
      return `cron fired ${str(d.skill)}.${str(d.handler)}`;
    default:
      return e.type;
  }
};

const toNode = (e: StoredEvent, depth: number): TraceNode => ({
  id: e.id,
  type: e.type,
  source: e.source,
  timestamp: e.timestamp,
  causationId: e.causationId,
  skill: e.skill,
  handler: e.handler,
  depth,
  summary: isSensitiveEvent(e.type) ? e.type : summarize(e),
  data: shownData(e.type, e.data),
});

export const getMessageDetailHandler = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const log = yield* EventLog;
  const reads = yield* MessagesRead;

  const url = new URL(req.url, "http://placeholder");
  const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  if (!id) {
    return yield* HttpServerResponse.json(
      { error: "missing_id" },
      { status: 400 },
    );
  }

  const message = yield* reads.getById(id);
  const event = yield* log.getStored(id);

  if (!message && !event) {
    return yield* HttpServerResponse.json(
      { error: "not_found", id },
      { status: 404 },
    );
  }

  const seen = new Set<string>([id]);

  // Ancestors: walk causationId upward, then reverse so it reads root → parent.
  const ancestors: TraceNode[] = [];
  let cursor = event?.causationId ?? message?.causationId ?? null;
  let depth = 1;
  while (cursor && !seen.has(cursor) && ancestors.length < MAX_ANCESTORS) {
    seen.add(cursor);
    const parent = yield* log.getStored(cursor);
    if (!parent) break;
    ancestors.push(toNode(parent, depth));
    cursor = parent.causationId;
    depth += 1;
  }
  // Re-number ancestors so depth grows toward the subject (root has greatest
  // distance), then reverse to chronological order.
  const total = ancestors.length;
  ancestors.forEach((n, i) => {
    n.depth = total - i;
  });
  ancestors.reverse();

  // Descendants: BFS over children (events caused by this message), depth-first
  // distance recorded for indentation.
  const descendants: TraceNode[] = [];
  const queue: Array<{ id: string; depth: number }> = [{ id, depth: 0 }];
  while (queue.length > 0 && descendants.length < MAX_DESCENDANTS) {
    const cur = queue.shift()!;
    const children = yield* log.childrenOf(cur.id);
    for (const child of children) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      descendants.push(toNode(child, cur.depth + 1));
      queue.push({ id: child.id, depth: cur.depth + 1 });
    }
  }

  return yield* HttpServerResponse.json({
    id,
    message,
    event: event ? toNode(event, 0) : null,
    ancestors,
    descendants,
  });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "message_detail_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.get./api/messages/:id"),
);
