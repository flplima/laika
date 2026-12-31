import { Effect, Layer } from "effect";
import { CronJob } from "cron";
import { CronFiredEvent } from "@laika/shared/events";
import { CausationRef } from "../runtime/runtime.causation";
import { Events } from "../events/events.service";
import { Thinking } from "../core/thinking.service";
import { SkillRegistry } from "./plugins.registry";
import { Schedules } from "./schedules.service";
import { AppConfig } from "../runtime/runtime.config";
import { RemoteDispatch } from "./plugins.remote-dispatch";
import { withCausation } from "../runtime/runtime.causation";

/**
 * Boots a cron job per `onSchedule` trigger. Each fire emits `CronFiredEvent`
 * as the causation root, then captures a fresh runtime under
 * `Effect.locally(CausationRef, cronFired.id)` so the handler context's
 * `emit`/`reply` chain off that event.
 */
export const CronLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* SkillRegistry;
    const events = yield* Events;
    const thinking = yield* Thinking;
    const schedules = yield* Schedules;
    const remote = yield* RemoteDispatch;
    const runtime = yield* Effect.context<never>();
    const run = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
      Effect.runPromise(Effect.provideContext(eff, runtime));

    // A peer fired a schedule whose plugin needs what this server has. Wired
    // even with LAIKA_RUNS_SCHEDULES off: that server fires, this one runs.
    yield* remote.onRequest(["schedule"], (request) =>
      Effect.gen(function* () {
        const entry = registry.scheduleEntries.find(
          (e) => e.skill === request.data.skill && e.handler === request.data.handler,
        );
        if (!entry) {
          yield* Effect.logWarning(
            `Cron: request ${request.id} for ${request.data.skill}.${request.data.handler}: no such schedule here; not run`,
          );
          return;
        }
        const childRuntime = yield* Effect.context<never>();
        const ctx = registry.buildSchedContext(
          entry.skill,
          new Date(request.data.firedAt ?? request.timestamp),
          childRuntime,
          { handler: entry.handler, model: entry.trigger.model },
        );
        yield* Effect.tryPromise({
          try: async () => {
            await entry.trigger.handler(ctx);
          },
          catch: (err) => err,
        }).pipe(
          Effect.catch((err) =>
            Effect.logError(`Cron job ${entry.id} (for ${request.origin}) failed: ${String(err)}`),
          ),
          Effect.ensuring(thinking.clear()),
        );
      }),
    );

    const jobs: CronJob[] = [];

    // LAIKA_RUNS_SCHEDULES=false: another server fires the skills' schedules.
    // Pause state and the Cron page keep working (that is Schedules).
    if (!(yield* AppConfig.runsSchedules)) {
      yield* Effect.log(
        `Cron: LAIKA_RUNS_SCHEDULES is off; ${registry.scheduleEntries.length} scheduled job(s) not started`,
      );
      return;
    }

    for (const entry of registry.scheduleEntries) {
      const job = new CronJob(
        entry.trigger.cron,
        async () => {
          // Paused from the app's Cron page: the job keeps ticking, nothing
          // runs. Checked per fire, so resuming needs no restart.
          if (schedules.isPaused(entry.id)) return;
          const firedAt = new Date();
          try {
            // Silent schedules skip the CronFiredEvent (and run under a null
            // causation root) so high-frequency ticks don't flood the log.
            const causationId = entry.trigger.silent
              ? null
              : ((
                  await run(
                    events.emit({
                      type: CronFiredEvent.type,
                      data: {
                        skill: entry.skill,
                        handler: entry.handler,
                        firedAt: firedAt.getTime(),
                      },
                    }),
                  )
                ).id as string | null);
            // Needs what this server lacks: a peer runs it, or it is logged.
            if (entry.requires?.length) {
              const where = await run(
                withCausation(
                  causationId,
                  remote.route({
                    skill: entry.skill,
                    handler: entry.handler,
                    requires: entry.requires,
                    trigger: "schedule",
                    eventId: causationId,
                    firedAt: firedAt.getTime(),
                  }),
                ),
              );
              if (where !== "here") return;
            }
            // Re-capture the runtime with CausationRef = the fire's id so the
            // skill's capability calls inherit that causation.
            const childRuntime = await run(
              Effect.provideService(
                Effect.context<never>(),
                CausationRef,
                causationId,
              ),
            );
            const ctx = registry.buildSchedContext(
              entry.skill,
              firedAt,
              childRuntime,
              { handler: entry.handler, model: entry.trigger.model },
            );
            await entry.trigger.handler(ctx);
          } catch (err) {
            console.error(
              `Cron job ${entry.id} failed: ${(err as Error).message}`,
            );
          } finally {
            // Reset the thinking status the handler's AI/`thinking(...)` set.
            await run(thinking.clear()).catch(() => {});
          }
        },
        null,
        true,
        entry.trigger.timezone ?? process.env.TZ ?? "UTC",
      );
      jobs.push(job);
    }

    yield* Effect.log(`Cron: started ${jobs.length} scheduled job(s)`);

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const j of jobs) j.stop();
      }),
    );
  }),
);
