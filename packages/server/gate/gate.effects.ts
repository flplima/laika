/**
 * The conversation gate's side of the outside world, as Effect: the timer a
 * question waits on, and the "no response" answer it gives when the timer
 * runs out. Both run inside the gate's Effect actor, so they use the app's
 * Clock (TestClock in tests) and the Events service.
 */
import { Clock, Duration, Effect } from "effect";
import { createEffectLogic } from "@xstate/effect";
import { MessageActionSelectedEvent } from "@laika/shared/events";

import { Events } from "../events/events.service";
import { withCausation } from "../runtime/runtime.causation";
import type { ConversationGateEffects } from "./gate.machine";

export const actors = {
  /** Completes when the current question's deadline passes (at once if it has). */
  answerDeadline: createEffectLogic(({ input }: { input: { deadline: number } }) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.sleep(Duration.millis(Math.max(0, input.deadline - now))),
    ),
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
  // Answer the current question with "no response" (selected: null). That
  // event closes it here, marks it answered for every client, and lets the
  // owning skill handle the silence in its onEvent(MessageActionSelectedEvent).
  // Caused by the question itself, so the chain reads ask → auto-cancel.
  cancelUnanswered: ({ context }) => {
    const question = context.openQuestions.at(-1);
    if (!question) return Effect.void;
    return Events.use((events) =>
      // Another server asked it: that server answers it, and its answer
      // reaches this one by replication.
      question.origin !== undefined && question.origin !== events.node
        ? Effect.void
        : cancel(question.id),
    );
  },
} satisfies ConversationGateEffects<typeof actors>;
