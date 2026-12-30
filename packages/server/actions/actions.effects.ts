/**
 * The approvals' side of the outside world, as Effect: the timer a parked
 * call waits on, its expiry, and running it once the user said yes. They run
 * inside a parked call's Effect actor (./actions.service), so they use the
 * app's Clock (TestClock in tests) and its services. Only the server that
 * parked a call hosts its actor, so only that server runs or expires it.
 */
import { Cause, Clock, Context, Duration, Effect, Schema, type Scope } from "effect";
import { createEffectLogic } from "@xstate/effect";
import {
  ActionExpiredEvent,
  ActionFinishedEvent,
  ActionStartedEvent,
  type ActionFinishedData,
} from "@laika/shared/events";

import { Mcp } from "../core/mcp.service";
import { Events } from "../events/events.service";
import { SkillRegistry } from "../plugins/plugins.registry";
import { withCausation } from "../runtime/runtime.causation";
import { argsHashOf } from "./actions.gate";
import { resultText } from "./actions.actions";
import type { ActionEffects } from "./actions.machine";
import type { ActionRecord } from "./actions.types";

/**
 * The scope a running call is forked in: the actions service's, not the
 * actor's, so a call that has started runs to its end whatever happens to
 * the actor that started it.
 */
export class ActionsHost extends Context.Service<ActionsHost, { readonly scope: Scope.Scope }>()(
  "ActionsHost",
) {}

/** What the expiry timer is told. */
interface Deadline {
  readonly expiresAt: number;
  readonly node: string;
}

export const actors = {
  /** Completes at the call's deadline (at once if it passed). Never on another server. */
  expiryDeadline: createEffectLogic(({ input }: { input: Deadline }) =>
    Events.use((events) =>
      input.node !== events.node
        ? Effect.never
        : Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.sleep(Duration.millis(Math.max(0, input.expiresAt - now))),
          ),
    ),
  ),
};

/** Emit one of a call's events, caused by its request. */
const emitFor = <D>(action: ActionRecord, type: string, data: D) =>
  withCausation(
    action.id,
    Events.use((events) => events.emit({ type, data })),
  );

/** The call went unanswered: as a deny, it is not done. */
export const expireAction = (action: ActionRecord) =>
  emitFor(action, ActionExpiredEvent.type, { actionId: action.id, tool: action.tool }).pipe(
    Effect.andThen(Effect.logInfo(`Actions: ${action.tool} (${action.id}) expired unanswered`)),
    Effect.catch((e) => Effect.logError(`Actions: expiring ${action.id} failed: ${String(e)}`)),
  );

type Ran = { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: string };

const failed = (error: string): Ran => ({ ok: false, error });

/**
 * Run the stored call through the tool's real `execute`, verbatim: its args
 * are decoded through the tool's schema again. A tool that is gone (its
 * plugin removed, or reloaded without it), or now `never`, does not run.
 * Never fails: every failure is a result.
 */
const runStored = (action: ActionRecord): Effect.Effect<Ran, never, SkillRegistry | Mcp> =>
  Effect.gen(function* () {
    if (argsHashOf(action.args) !== action.argsHash) return failed("its arguments changed");
    const target = action.target;
    if (target.kind === "mcp") {
      const mcp = yield* Mcp;
      const connected = yield* Effect.result(mcp.connect(target.serverUrl));
      if (connected._tag === "Failure") return failed(connected.failure.message);
      if (connected.success.status !== "ready") return failed("its MCP server needs signing in again");
      const out = yield* Effect.result(mcp.callTool(target.serverUrl, target.name, action.args));
      return out._tag === "Success" ? { ok: true, output: out.success } : failed(out.failure.message);
    }
    const registry = yield* SkillRegistry;
    const found = registry.registeredTools.find((t) => t.name === target.id);
    if (!found) return failed(`the tool ${target.id} no longer exists`);
    if (found.tool.policy === "never") return failed(`the tool ${target.id} is no longer allowed to run`);
    let args: unknown = action.args;
    if (found.tool.parameters && !found.tool.inputSchemaJSON) {
      const decoded = Schema.decodeUnknownResult(found.tool.parameters)(action.args);
      if (decoded._tag === "Failure") return failed(`invalid args: ${decoded.failure.message}`);
      args = decoded.success;
    }
    const runtime = yield* Effect.context<never>();
    const ctx = registry.buildBaseContext(found.plugin, runtime);
    const out = yield* Effect.result(
      Effect.tryPromise({
        try: () => found.tool.execute(args, ctx),
        catch: (cause) => (cause instanceof Error ? cause.message : String(cause)),
      }),
    );
    return out._tag === "Success" ? { ok: true, output: out.success } : failed(out.failure);
  });

/**
 * Run an approved call once: `ActionStartedEvent` BEFORE it runs (so a
 * restart in the middle reads as `unknown`, never as "not run yet"), then
 * `ActionFinishedEvent`. Past its deadline it expires instead.
 */
export const executeAction = (action: ActionRecord) =>
  withCausation(
    action.id,
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now >= action.expiresAt) {
        yield* expireAction(action);
        return;
      }
      yield* emitFor(action, ActionStartedEvent.type, { actionId: action.id, tool: action.tool });
      const ran = yield* runStored(action).pipe(
        Effect.catchCause((cause) =>
          Effect.succeed(failed(`it crashed: ${Cause.pretty(cause).split("\n")[0] ?? "defect"}`)),
        ),
      );
      const data: ActionFinishedData = ran.ok
        ? { actionId: action.id, tool: action.tool, outcome: "ok", result: resultText(ran.output) }
        : { actionId: action.id, tool: action.tool, outcome: "error", error: resultText(ran.error) };
      yield* emitFor(action, ActionFinishedEvent.type, data);
      yield* Effect.logInfo(`Actions: ${action.tool} (${action.id}) ran: ${data.outcome}`);
    }),
  ).pipe(
    Effect.catch((e) => Effect.logError(`Actions: running ${action.id} failed: ${String(e)}`)),
  );

export const effects = {
  // Approved: run it on the service's scope, so the actor reaching a final
  // state (or being replaced) cannot cut a running tool short.
  runApproved: ({ context }) =>
    Effect.gen(function* () {
      const host = yield* ActionsHost;
      yield* Effect.forkIn(executeAction(context.action), host.scope);
    }),
  // The deadline passed with no decision: expire it, here only.
  expire: ({ context }) => expireAction(context.action),
} satisfies ActionEffects<typeof actors>;
