/**
 * Actions — the calls to `ask` tools that wait for the user's yes, from the
 * moment one is parked to its end. The rules for one call are
 * ./actions.machine; this file hosts them, decides them and answers for them.
 *
 * ── A projection, not stored state ──────────────────────────────────────────
 * At boot the log is folded (in `seq` order) through the machine with
 * XState's pure `transition()`, one snapshot per call; nothing is
 * snapshotted. After a restart:
 *  - a call still waiting gets its live actor back, whose timer expires it on
 *    its original deadline (at once, if that passed while the server was down);
 *  - an approved call that had not started runs now (its deadline is checked
 *    again first);
 *  - a started call that never finished is `unknown`: the user is told, and it
 *    is never retried.
 *
 * ── Rules ("Always allow") ──────────────────────────────────────────────────
 * A press of a card's `always` button approves that call, as Approve does,
 * and the server that parked it writes an `ActionRuleSetEvent` for its tool.
 * From then on the gate (`ruleFor`) lets that tool run at once, logged as an
 * action with `decidedBy: "rule"` and no card. The rules are folded from the
 * log like everything else (./actions.actions.ts `rulesOf`: a rule counts
 * only when it names the user's own press), and replicate: a rule set on one
 * server holds on all. Removing one is an `ActionRuleRemovedEvent`.
 *
 * ── Several servers ─────────────────────────────────────────────────────────
 * Every server folds every call it has, but only the one that parked a call
 * (`node`) hosts its live actor: it alone expires, decides and runs it. The
 * decision is read from the ALL channel, since the user may press the button
 * on a client of another server; a press reaching a server that did not park
 * the call is only stored and replicated, like any message. A call's own
 * events all come from its parking server, in order, so a mirror applies
 * them as they arrive. The request itself is a sensitive event: without
 * `LAIKA_PEER_TOKEN` a peer has the card, the decision and the outcome, but
 * not the call.
 */
import { Clock, Context, Effect, Exit, Layer, Scope, Stream } from "effect";
import { createEffectActor } from "@xstate/effect";
import { initialTransition, transition, type SnapshotFrom } from "xstate";
import { recordTransitions } from "@laika/shared/statecharts/statechart.recording";
import {
  ActionDecidedEvent,
  ActionExpiredEvent,
  ActionFinishedEvent,
  ActionRequestedEvent,
  ActionRuleRemovedEvent,
  ActionRuleSetEvent,
  ActionStartedEvent,
  ACTION_EVENT_TYPES,
  ACTION_RULE_EVENT_TYPES,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type ActionDecidedData,
  type ActionFinishedData,
  type ActionRequestedData,
  type ActionRuleSetData,
  ThreadMessageSentEvent,
  type MessageActionSelectedData,
  type MessageCreatedData,
  type ThreadMessageSentData,
} from "@laika/shared/events";

import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { AppConfig } from "../runtime/runtime.config";
import { withCausation } from "../runtime/runtime.causation";
import { transitionSpan } from "../runtime/runtime.transition-spans";
import { ActionRuleNotFound, AgentToolError } from "../runtime/runtime.errors";
import { uuidv7 } from "@laika/shared/uuid-v7";
import {
  ACTION_TIMEOUT_MS,
  ALWAYS_BUTTON,
  actions,
  approvalCard,
  approvalPrompt,
  cardContent,
  decisionOf,
  emptyRules,
  foldRule,
  guards,
  inputs,
  outcomeLine,
  recordOf,
  resultText,
  rulesOf,
  threadOutcomeMessage,
  type RulesState,
} from "./actions.actions";
import { actors, ActionsHost, effects, executeAction } from "./actions.effects";
import {
  ActionGate,
  argsHashOf,
  waitingNote,
  type ActionGateShape,
  type ActionRule,
} from "./actions.gate";
import { actionMachineId, actionMachineVersion, createActionMachine } from "./actions.machine";
import type { ActionRecord } from "./actions.types";

export const actionMachine = createActionMachine({
  context: (input) => ({ action: input }),
  actors,
  actions,
  guards,
  inputs,
  effects,
});

type Snapshot = SnapshotFrom<typeof actionMachine>;

const FINAL: ReadonlySet<string> = new Set(["finished", "rejected", "expired", "unknown"]);

/** A request's snapshot, as the machine starts it. */
export const startAction = (record: ActionRecord): Snapshot =>
  initialTransition(actionMachine, record)[0];

/** Apply one of a call's own events. Pure. */
export const stepAction = (snapshot: Snapshot, event: ServerEvent): Snapshot =>
  transition(actionMachine, snapshot, event as never)[0];

/** The card message of a call: posted by its server, caused by its request. */
const cardActionId = (event: ServerEvent): string | null => {
  if (event.type !== MessageCreatedEvent.type || event.source !== "server") return null;
  const data = event.data as MessageCreatedData;
  const actionId = data.metadata?.actionId;
  return typeof actionId === "string" && actionId === event.causationId ? actionId : null;
};

/** Every call in `events`, folded: the boot-time projection. Pure. */
export const foldActions = (
  events: Iterable<ServerEvent>,
): { snapshots: Map<string, Snapshot>; cards: Map<string, string>; rules: RulesState } => {
  const snapshots = new Map<string, Snapshot>();
  const cards = new Map<string, string>();
  const rules = emptyRules();
  for (const event of events) {
    foldRule(rules, event);
    if (event.type === ActionRequestedEvent.type) {
      if (!snapshots.has(event.id)) {
        snapshots.set(event.id, startAction(recordOf(event as ServerEvent<ActionRequestedData>)));
      }
      continue;
    }
    const card = cardActionId(event);
    if (card) {
      cards.set(event.id, card);
      continue;
    }
    if (!ACTION_EVENT_TYPES.has(event.type)) continue;
    const actionId = (event.data as { actionId?: unknown } | null)?.actionId;
    const snapshot = typeof actionId === "string" ? snapshots.get(actionId) : undefined;
    if (snapshot) snapshots.set(actionId as string, stepAction(snapshot, event));
  }
  return { snapshots, cards, rules };
};

/** What `GET /api/actions` lists for one call. */
export interface ActionView extends Omit<ActionRecord, "args"> {
  /** The card message. */
  readonly messageId?: string;
}

/** A record as the log shows it: the shown args only, never the real ones. */
const viewOf = (record: ActionRecord, messageId: string | undefined): ActionView => {
  const { args: _args, ...rest } = record;
  return { ...rest, ...(messageId ? { messageId } : {}) };
};

const make = Effect.gen(function* () {
  const events = yield* Events;
  const log = yield* EventLog;
  const defaultPolicy = yield* AppConfig.toolPolicyDefault;
  const node = events.node;

  // Subscribe BEFORE reading the log, so an event appended in between is in
  // the queue (and skipped there when the fold already saw it). A reader of
  // every server's events: a press may reach a peer first.
  const subscription = yield* events.subscribeAllQueue;
  const history = yield* Effect.orDie(log.all());
  const ordered = [...history].sort(
    (a, b) => ((a as { seq?: number }).seq ?? 0) - ((b as { seq?: number }).seq ?? 0),
  );
  const folded = new Set(history.map((e) => e.id));
  const { snapshots, cards, rules } = foldActions(ordered);
  /** card message id → action id */
  const byCard = new Map<string, string>(cards);
  /** action id → card message id */
  const cardOf = new Map<string, string>([...cards].map(([m, a]) => [a, m]));

  const services = yield* Effect.context<never>();
  const scope = yield* Effect.scope;

  /** Live actors: only for calls parked here and still waiting. */
  const live = new Map<string, { actor: { send: (event: never) => void }; scope: Scope.Closeable }>();

  const startLive = (record: ActionRecord) =>
    Effect.gen(function* () {
      const actorScope = yield* Scope.fork(scope);
      const actor = yield* createEffectActor(actionMachine, { input: record }).pipe(
        Effect.provideService(ActionsHost, { scope }),
        Scope.provide(actorScope),
      );
      const stop = recordTransitions(actor, {
        machine: actionMachineId,
        version: actionMachineVersion,
        input: record,
        onRecord: (r) => {
          Effect.runForkWith(services)(transitionSpan(r));
        },
      });
      yield* Scope.addFinalizer(actorScope, Effect.sync(stop));
      live.set(record.id, { actor, scope: actorScope });
    });

  const stopLive = (id: string) =>
    Effect.gen(function* () {
      const entry = live.get(id);
      if (!entry) return;
      live.delete(id);
      yield* Scope.close(entry.scope, Exit.void);
    });

  const recordFor = (id: string): ActionRecord | undefined => snapshots.get(id)?.context.action;

  /** The rules in force, oldest first. */
  const ruleList = (): ActionRule[] => rulesOf(rules, recordFor);
  const ruleFor = (toolId: string): ActionRule | undefined =>
    ruleList().find((r) => r.toolId === toolId);

  // ── Boot ──────────────────────────────────────────────────────────────────
  for (const snapshot of snapshots.values()) {
    const record = snapshot.context.action;
    if (record.node !== node) continue;
    switch (record.status) {
      case "requested":
        yield* startLive(record);
        break;
      case "approved":
        if (record.decidedBy === "rule") {
          // A rule's call runs inline, for the model waiting on it: cut off
          // before it started, it did not run, and it is not run now.
          yield* withCausation(
            record.id,
            events.emit({
              type: ActionFinishedEvent.type,
              data: {
                actionId: record.id,
                tool: record.tool,
                outcome: "error",
                error: "the server restarted before it ran",
              },
            }),
          ).pipe(Effect.ignore);
          break;
        }
        // Decided, never started: nothing ran, so it runs now (or expires).
        yield* Effect.forkIn(executeAction(record), scope);
        break;
      case "started":
        // It may or may not have run to its end: say so, never run it again.
        yield* withCausation(
          record.id,
          events.emit({
            type: ActionFinishedEvent.type,
            data: { actionId: record.id, tool: record.tool, outcome: "unknown" },
          }),
        ).pipe(Effect.ignore);
        break;
      default:
        break;
    }
  }

  /** Post the short line that says how a call ended, caused by its request. */
  const announce = (record: ActionRecord) =>
    withCausation(
      record.id,
      events.emit({
        type: MessageCreatedEvent.type,
        data: { content: outcomeLine(record), role: "assistant", type: "text", metadata: null },
      }),
    ).pipe(Effect.ignore);

  /**
   * A thread's call ended: the thread hears it, as a message that resumes it
   * (it waits on the call, `needs_input`), never as a line in the main chat.
   */
  const tellThread = (record: ActionRecord, threadId: string) =>
    withCausation(
      record.id,
      events.emit({
        type: ThreadMessageSentEvent.type,
        data: {
          threadId,
          content: threadOutcomeMessage(record),
          actionId: record.id,
        } satisfies ThreadMessageSentData,
      }),
    ).pipe(Effect.ignore);

  /** What a call's own event means here, on the server that parked it. */
  const react = (record: ActionRecord, event: ServerEvent) =>
    Effect.gen(function* () {
      if (record.node !== node || event.origin !== node) return;
      // A rule's call ran inline: its caller has the result already.
      if (record.decidedBy === "rule") return;
      const threadId = record.origin.kind === "thread" ? record.origin.threadId : undefined;
      if (threadId) {
        const ended =
          ((event.type === ActionDecidedEvent.type || event.type === ActionExpiredEvent.type) &&
            (record.status === "rejected" || record.status === "expired")) ||
          event.type === ActionFinishedEvent.type;
        if (ended) yield* tellThread(record, threadId);
        return;
      }
      switch (event.type) {
        case ActionDecidedEvent.type:
        case ActionExpiredEvent.type:
          if (record.status === "rejected" || record.status === "expired") yield* announce(record);
          break;
        case ActionFinishedEvent.type:
          // The main conversation's own calls get a turn with the result
          // (plugins/plugins.dispatcher.ts); every other end is one line.
          if (record.status === "unknown" || record.origin.kind !== "chat") yield* announce(record);
          break;
        default:
          break;
      }
    });

  /** Calls being decided right now, so a second press in flight is ignored. */
  const deciding = new Set<string>();

  const decide = (selection: ServerEvent<MessageActionSelectedData>) =>
    Effect.gen(function* () {
      const actionId = byCard.get(selection.data.messageId);
      const record = actionId ? recordFor(actionId) : undefined;
      if (!actionId || !record || deciding.has(actionId)) return;
      const verdict = decisionOf(selection, record, node);
      if (!verdict.decide) {
        if (verdict.reason !== "not_decided_here") {
          yield* Effect.logInfo(`Actions: ${selection.id} does not decide ${actionId}: ${verdict.reason}`);
        }
        return;
      }
      deciding.add(actionId);
      const data: ActionDecidedData = {
        actionId,
        decision: verdict.decision,
        argsHash: record.argsHash,
        messageId: selection.data.messageId,
        buttonId: verdict.buttonId,
        selectionId: selection.id,
      };
      const decided = yield* withCausation(
        selection.id,
        events.emit({ type: ActionDecidedEvent.type, data }),
      ).pipe(Effect.option);
      // "Always allow": a rule for the tool, unless one holds already.
      if (verdict.buttonId !== ALWAYS_BUTTON || decided._tag === "None" || ruleFor(record.tool)) return;
      const rule: ActionRuleSetData = {
        ruleId: uuidv7(),
        toolId: record.tool,
        title: record.title,
        owner: record.owner,
        setBy: actionId,
      };
      yield* withCausation(
        decided.value.id,
        events.emit({ type: ActionRuleSetEvent.type, data: rule }),
      ).pipe(Effect.ignore);
      yield* Effect.logInfo(`Actions: ${record.tool} is always allowed from now on (rule ${rule.ruleId})`);
    });

  const apply = (event: ServerEvent) =>
    Effect.gen(function* () {
      foldRule(rules, event);
      if (ACTION_RULE_EVENT_TYPES.has(event.type)) return;
      if (event.type === ActionRequestedEvent.type) {
        if (snapshots.has(event.id)) return;
        const record = recordOf(event as ServerEvent<ActionRequestedData>);
        snapshots.set(event.id, startAction(record));
        if (record.node === node && record.status === "requested") yield* startLive(record);
        return;
      }
      const card = cardActionId(event);
      if (card) {
        byCard.set(event.id, card);
        cardOf.set(card, event.id);
        return;
      }
      if (event.type === MessageActionSelectedEvent.type) {
        yield* decide(event as ServerEvent<MessageActionSelectedData>);
        return;
      }
      if (!ACTION_EVENT_TYPES.has(event.type)) return;
      const actionId = (event.data as { actionId?: unknown } | null)?.actionId;
      if (typeof actionId !== "string") return;
      const snapshot = snapshots.get(actionId);
      if (!snapshot) return;
      const next = stepAction(snapshot, event);
      snapshots.set(actionId, next);
      if (event.type === ActionDecidedEvent.type) deciding.delete(actionId);
      const entry = live.get(actionId);
      if (entry) {
        entry.actor.send(event as never);
        // Done for good: stop its actor. An approved call's run was forked
        // on this service's scope (it emitted ActionStartedEvent), so
        // stopping the actor cannot cut it short.
        if (FINAL.has(next.context.action.status)) yield* stopLive(actionId);
      }
      yield* react(next.context.action, event);
    });

  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(subscription), (event) =>
      folded.has(event.id)
        ? Effect.void
        : apply(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`Actions: applying ${event.type} ${event.id} failed`, cause),
            ),
          ),
    ),
  );

  // ── The gate every bound tool reads (./actions.gate) ─────────────────────
  const gate: ActionGateShape = {
    defaultPolicy,
    request: (call) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const data: ActionRequestedData = {
          tool: call.tool,
          target: call.target,
          title: call.title,
          owner: call.owner,
          args: call.args,
          shownArgs: call.shownArgs,
          argsHash: argsHashOf(call.args),
          policy: call.policy,
          origin: call.origin,
          expiresAt: now + ACTION_TIMEOUT_MS,
          node,
        };
        const request = yield* events.emit({ type: ActionRequestedEvent.type, data });
        const card = yield* withCausation(
          request.id,
          events.emit({
            type: MessageCreatedEvent.type,
            data: {
              content: cardContent(call.title, call.shownArgs),
              role: "assistant",
              type: "text",
              metadata: { card: approvalCard(data), actionId: request.id },
              prompt: approvalPrompt(ACTION_TIMEOUT_MS, call.policy !== "always-ask"),
            } satisfies MessageCreatedData,
          }),
        );
        yield* Effect.logInfo(`Actions: ${call.tool} parked as ${request.id}, waiting for approval`);
        return {
          status: "waiting_for_approval" as const,
          actionId: request.id,
          note: waitingNote(call.title),
          messageId: card.id,
          title: call.title,
          expiresAt: data.expiresAt,
        };
      }).pipe(
        Effect.mapError(
          (e) =>
            new AgentToolError({
              tool: call.tool,
              message: `could not ask the user for approval: ${e.message}`,
              cause: e,
            }),
        ),
      ),
    ruleFor,
    runUnderRule: (call, rule, run) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const data: ActionRequestedData = {
          tool: call.tool,
          target: call.target,
          title: call.title,
          owner: call.owner,
          args: call.args,
          shownArgs: call.shownArgs,
          argsHash: argsHashOf(call.args),
          policy: "ask",
          decidedBy: "rule",
          ruleId: rule.ruleId,
          origin: call.origin,
          expiresAt: now + ACTION_TIMEOUT_MS,
          node,
        };
        const logFailed = (e: { message: string }) =>
          new AgentToolError({ tool: call.tool, message: `could not log the call: ${e.message}`, cause: e });
        const request = yield* events
          .emit({ type: ActionRequestedEvent.type, data })
          .pipe(Effect.mapError(logFailed));
        const exit = yield* withCausation(
          request.id,
          Effect.gen(function* () {
            yield* events
              .emit({ type: ActionStartedEvent.type, data: { actionId: request.id, tool: call.tool } })
              .pipe(Effect.mapError(logFailed));
            const ran = yield* Effect.exit(run);
            const finished: ActionFinishedData = Exit.isSuccess(ran)
              ? { actionId: request.id, tool: call.tool, outcome: "ok", result: resultText(ran.value) }
              : {
                  actionId: request.id,
                  tool: call.tool,
                  outcome: "error",
                  error: resultText(
                    ran.cause.reasons
                      .map((r) => (r._tag === "Fail" ? r.error.message : String(r)))
                      .join("; ") || "failed",
                  ),
                };
            yield* events.emit({ type: ActionFinishedEvent.type, data: finished }).pipe(Effect.ignore);
            return ran;
          }),
        );
        yield* Effect.logInfo(`Actions: ${call.tool} ran under rule ${rule.ruleId} as ${request.id}`);
        return yield* exit;
      }),
  };

  yield* Effect.log(
    `Actions: restored ${snapshots.size} parked call(s), ${live.size} waiting here; default tool policy ${defaultPolicy}`,
  );

  return {
    gate,
    /** One call, by its id. */
    get: (id: string): ActionRecord | undefined => recordFor(id),
    /** The calls, newest first, at most `limit`; shown args only. */
    list: (limit: number): ReadonlyArray<ActionView> =>
      [...snapshots.values()]
        .map((s) => s.context.action)
        .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .slice(0, Math.max(0, limit))
        .map((r) => viewOf(r, cardOf.get(r.id))),
    /** The "Always allow" rules in force, oldest first. */
    rules: (): ReadonlyArray<ActionRule> => ruleList(),
    /** Remove a rule: an event, replicated; the tool asks again. */
    removeRule: (ruleId: string) =>
      Effect.gen(function* () {
        if (!ruleList().some((r) => r.ruleId === ruleId)) {
          return yield* Effect.fail(new ActionRuleNotFound({ id: ruleId }));
        }
        yield* events.emit({ type: ActionRuleRemovedEvent.type, data: { ruleId } });
        // Folded at once, so the next call (and the next GET) asks again.
        rules.removed.add(ruleId);
      }),
  };
});

export class Actions extends Context.Service<Actions, Effect.Success<typeof make>>()("Actions") {
  static readonly Default = Layer.effect(Actions)(make);
}

/**
 * The actions service and the gate it fills: provide this, and every bound
 * tool below it parks its `ask` calls here instead of refusing them.
 */
export const ActionsLive = Layer.merge(
  Actions.Default,
  Layer.effect(ActionGate)(
    Effect.gen(function* () {
      return (yield* Actions).gate;
    }),
  ).pipe(
    Layer.provide(Actions.Default),
  ),
);
