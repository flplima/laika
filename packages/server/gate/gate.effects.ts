/**
 * The conversation gate's side of the outside world, as Effect: the timer a
 * question waits on, and the "no response" answer it gives when the timer
 * runs out. Both run inside the gate's Effect actor, so they use the app's
 * Clock (TestClock in tests) and the Events service.
 */
import { Clock, Duration, Effect } from "effect";
import { createEffectLogic } from "@xstate/effect";
import { MessageActionSelectedEvent } from "@laika/shared/events";

import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { withCausation } from "../runtime/runtime.causation";
import type { ConversationGateEffects } from "./gate.machine";

/** What the timer is told: every open question's deadline, and who asked it. */
interface OpenDeadlines {
  readonly questions: ReadonlyArray<{
    readonly id: string;
    readonly deadline: number;
    readonly origin?: string;
  }>;
}

/** Asked here: another server's question is that server's to expire. */
const askedHere = (origin: string | undefined, node: string): boolean =>
  origin === undefined || origin === node;

export const actors = {
  /**
   * Completes when the earliest deadline among the questions this server
   * asked passes (at once if it has). Never, while it asked none.
   */
  answerDeadline: createEffectLogic(({ input }: { input: OpenDeadlines }) =>
    Events.use((events) => {
      const mine = input.questions.filter((q) => askedHere(q.origin, events.node));
      if (mine.length === 0) return Effect.never;
      const earliest = Math.min(...mine.map((q) => q.deadline));
      return Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sleep(Duration.millis(Math.max(0, earliest - now))),
      );
    }),
  ),
};

/** Emit the "no response" answer to one question, caused by the question. */
const cancel = (questionId: string) =>
  withCausation(
    questionId,
    Events.use((events) =>
      events.emit({
        type: MessageActionSelectedEvent.type,
        data: { messageId: questionId, selected: null },
      }),
    ),
  ).pipe(
    Effect.andThen(
      Effect.logInfo(`ConversationGate: auto-cancelled unanswered question ${questionId}`),
    ),
    Effect.catch((e) =>
      Effect.logError(`ConversationGate: auto-cancel of ${questionId} failed: ${String(e)}`),
    ),
  );

export const effects = {
  // Answer every question this server asked whose deadline has passed with
  // "no response" (selected: null). That event closes it here, marks it
  // answered for every client, and lets the owning skill handle the silence
  // in its onEvent(MessageActionSelectedEvent). Caused by the question
  // itself, so the chain reads ask → auto-cancel. Another server's question
  // is left to that server; its answer reaches this one by replication.
  // One already answered in the log (its answer still on its way to the
  // gate) is not answered twice.
  cancelUnanswered: ({ context }) =>
    Effect.gen(function* () {
      const events = yield* Events;
      const log = yield* EventLog;
      const now = yield* Clock.currentTimeMillis;
      for (const question of context.openQuestions) {
        if (!askedHere(question.origin, events.node) || question.deadline > now) continue;
        const answered = yield* log.hasAnswer(question.id).pipe(Effect.orElseSucceed(() => false));
        if (!answered) yield* cancel(question.id);
      }
    }),
} satisfies ConversationGateEffects<typeof actors>;
