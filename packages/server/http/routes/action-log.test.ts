import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { Actions } from "../../actions/actions.service";
import type { ActionRule } from "../../actions/actions.gate";
import { ActionRuleNotFound } from "../../runtime/runtime.errors";
import { deleteActionRuleHandler, getActionRulesHandler } from "./action-log";

const rule: ActionRule = {
  ruleId: "r1",
  toolId: "notes__delete_note",
  title: "Delete a note",
  owner: "notes",
  setBy: "a1",
  setAt: 1,
};

const fake = (removed: string[]) =>
  Layer.succeed(Actions)({
    rules: () => [rule],
    removeRule: (id: string) =>
      id === "r1"
        ? Effect.sync(() => void removed.push(id))
        : Effect.fail(new ActionRuleNotFound({ id })),
  } as unknown as typeof Actions.Service);

const run = async (
  handler: typeof getActionRulesHandler | typeof deleteActionRuleHandler,
  url: string,
  method: string,
  removed: string[] = [],
) => {
  const res = await Effect.runPromise(
    (handler as typeof deleteActionRuleHandler).pipe(
      Effect.provide(fake(removed)),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`http://local${url}`, { method })),
      ),
    ),
  );
  if (res.body._tag !== "Uint8Array") throw new Error(`body ${res.body._tag}`);
  return { status: res.status, body: JSON.parse(new TextDecoder().decode(res.body.body)) as unknown };
};

describe("the rules routes", () => {
  it("GET /api/actions/rules lists the rules", async () => {
    expect(await run(getActionRulesHandler, "/api/actions/rules", "GET")).toEqual({
      status: 200,
      body: { rules: [rule] },
    });
  });

  it("DELETE /api/actions/rules/:ruleId removes one; an unknown id is a 404", async () => {
    const removed: string[] = [];
    expect(await run(deleteActionRuleHandler, "/api/actions/rules/r1", "DELETE", removed)).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(removed).toEqual(["r1"]);
    expect(await run(deleteActionRuleHandler, "/api/actions/rules/nope", "DELETE")).toEqual({
      status: 404,
      body: { error: "not_found", id: "nope" },
    });
  });
});
