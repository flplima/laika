import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { MessageCreatedEvent, type MessageCreatedData } from "@laika/shared/events";
import { Actions } from "../../actions/actions.service";
import { EventLog } from "../../events/events.log";

/**
 * The action log: every call to an `ask` tool, newest first, and the
 * "Always allow" rules.
 *
 *   GET    /api/actions?limit=50        → { actions: [ActionView & { cause }] }
 *   GET    /api/actions/rules           → { rules: ActionRule[] }
 *   DELETE /api/actions/rules/:ruleId   → { ok }; 404 for no such rule
 *
 * A call a rule let through is listed too, `decidedBy: "rule"`.
 *
 * A projection of the Action events (actions/actions.service.ts). Each row
 * shows the args as the card did (`shownArgs`, never the real ones) and
 * `cause`: the message the call came from (the nearest MessageCreatedEvent up
 * its causation chain), or null. Only gated calls are listed.
 */

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** How far up a causation chain to look for the message. */
const MAX_HOPS = 12;

const limitOf = (url: string): number => {
  const raw = new URL(url, "http://local").searchParams.get("limit");
  const n = raw === null ? DEFAULT_LIMIT : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_LIMIT) : DEFAULT_LIMIT;
};

export const getActionsHandler = Effect.gen(function* () {
  const actions = yield* Actions;
  const log = yield* EventLog;
  const req = yield* HttpServerRequest.HttpServerRequest;

  /** The message a call came from: up its causation chain. */
  const causeOf = (id: string | null) =>
    Effect.gen(function* () {
      let next = id;
      for (let hop = 0; next && hop < MAX_HOPS; hop++) {
        const event = yield* log.getById(next).pipe(Effect.orElseSucceed(() => null));
        if (!event) return null;
        if (event.type === MessageCreatedEvent.type) {
          const data = event.data as MessageCreatedData;
          return {
            id: event.id,
            role: data.role,
            content: data.content.length > 280 ? `${data.content.slice(0, 279)}…` : data.content,
          };
        }
        next = event.causationId;
      }
      return null;
    });

  const rows = yield* Effect.forEach(actions.list(limitOf(req.url)), (row) =>
    Effect.map(causeOf(row.causationId), (cause) => ({ ...row, cause })),
  );
  return yield* HttpServerResponse.json({ actions: rows });
});

export const getActionRulesHandler = Effect.gen(function* () {
  const actions = yield* Actions;
  return yield* HttpServerResponse.json({ rules: actions.rules() });
});

/** `:ruleId` from `/api/actions/rules/:ruleId`. */
const ruleIdOf = (url: string): string =>
  decodeURIComponent(new URL(url, "http://local").pathname.split("/")[4] ?? "");

export const deleteActionRuleHandler = Effect.gen(function* () {
  const actions = yield* Actions;
  const req = yield* HttpServerRequest.HttpServerRequest;
  yield* actions.removeRule(ruleIdOf(req.url));
  return yield* HttpServerResponse.json({ ok: true });
}).pipe(
  Effect.catchTag("ActionRuleNotFound", (e) =>
    HttpServerResponse.json({ error: "not_found", id: e.id }, { status: 404 }),
  ),
  Effect.catch((err) =>
    HttpServerResponse.json({ error: "delete_failure", message: String(err) }, { status: 500 }),
  ),
);
