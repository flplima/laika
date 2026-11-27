import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { validateScheduleInput } from "@laika/shared/schedules";
import { Schedules } from "../../plugins/schedules.service";

/**
 * The app's Cron page.
 *
 *   GET    /api/schedules             → { schedules: ScheduleView[] }
 *   POST   /api/schedules             { days, time, prompt } → 201 { schedule }
 *   PUT    /api/schedules/:id         { days, time, prompt } → { schedule }
 *   POST   /api/schedules/:id/pause   { paused: boolean } → { schedule }
 *   POST   /api/schedules/:id/run     → { ok } (custom schedules: run now)
 *   DELETE /api/schedules/:id         → { ok }; 409 for a skill's schedule
 *
 * Every write is an event; see skills/schedules.service.ts.
 */

/** `:id` from `/api/schedules/:id[/…]`. */
const scheduleId = (url: string): string => {
  const path = new URL(url, "http://local").pathname;
  return decodeURIComponent(path.split("/")[3] ?? "");
};

const notFound = (e: { id: string }) =>
  HttpServerResponse.json({ error: "not_found", id: e.id }, { status: 404 });

const failure = (what: string) => (err: unknown) =>
  HttpServerResponse.json(
    { error: `${what}_failure`, message: String(err) },
    { status: 500 },
  );

const invalid = (message: string) =>
  HttpServerResponse.json({ error: "invalid_body", message }, { status: 400 });

export const getSchedulesHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  return yield* HttpServerResponse.json({ schedules: yield* schedules.list });
});

export const postScheduleHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  const req = yield* HttpServerRequest.HttpServerRequest;
  const input = validateScheduleInput(yield* req.json);
  if (!input.ok) return yield* invalid(input.error);
  const schedule = yield* schedules.create(input.value);
  return yield* HttpServerResponse.json({ schedule }, { status: 201 });
}).pipe(Effect.catch(failure("create")));

export const putScheduleHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  const req = yield* HttpServerRequest.HttpServerRequest;
  const input = validateScheduleInput(yield* req.json);
  if (!input.ok) return yield* invalid(input.error);
  const schedule = yield* schedules.update(scheduleId(req.url), input.value);
  return yield* HttpServerResponse.json({ schedule });
}).pipe(
  Effect.catchTag("ScheduleNotFound", notFound),
  Effect.catch(failure("update")),
);

export const postSchedulePauseHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  const req = yield* HttpServerRequest.HttpServerRequest;
  const body = (yield* req.json) as Record<string, unknown> | null;
  if (typeof body?.paused !== "boolean") {
    return yield* invalid("expected { paused: boolean }");
  }
  const schedule = yield* schedules.setPaused(scheduleId(req.url), body.paused);
  return yield* HttpServerResponse.json({ schedule });
}).pipe(
  Effect.catchTag("ScheduleNotFound", notFound),
  Effect.catch(failure("pause")),
);

export const postScheduleRunHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  const req = yield* HttpServerRequest.HttpServerRequest;
  yield* schedules.runNow(scheduleId(req.url));
  return yield* HttpServerResponse.json({ ok: true });
}).pipe(
  Effect.catchTag("ScheduleNotFound", notFound),
  Effect.catch(failure("run")),
);

export const deleteScheduleHandler = Effect.gen(function* () {
  const schedules = yield* Schedules;
  const req = yield* HttpServerRequest.HttpServerRequest;
  yield* schedules.remove(scheduleId(req.url));
  return yield* HttpServerResponse.json({ ok: true });
}).pipe(
  Effect.catchTag("ScheduleNotDeletable", (e) =>
    HttpServerResponse.json(
      {
        error: "not_deletable",
        id: e.id,
        message: "Skill schedules can be paused, not deleted.",
      },
      { status: 409 },
    ),
  ),
  Effect.catchTag("ScheduleNotFound", notFound),
  Effect.catch(failure("delete")),
);
