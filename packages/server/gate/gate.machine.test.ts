import { describe, expect, it } from "vitest";
import { initialTransition, transition } from "xstate";
import { emptyContext } from "./gate.actions";
import { conversationGateMachineSpec } from "./gate.machine";
import { gateMachine } from "./gate.service";

describe("conversationGate explicit statechart states", () => {
  it("transitions through waitingForDeadline -> cancellingExpired on answerDeadline done, then to noQuestion on MessageActionSelectedEvent", () => {
    expect(
      conversationGateMachineSpec.states.question?.states?.awaitingAnswer
        ?.initial,
    ).toBe("waitingForDeadline");

    const [s0] = initialTransition(gateMachine, emptyContext);
    expect(s0.value).toEqual({
      question: "noQuestion",
      secret: "noSecret",
    });

    const askEvent = {
      id: "q-1",
      type: "MessageCreatedEvent" as const,
      causationId: null,
      timestamp: 1000,
      source: "server" as const,
      data: {
        content: "Stop or snooze?",
        role: "assistant" as const,
        type: "text" as const,
        actions: ["stop", "snooze"],
        answerTimeoutMs: 5000,
      },
    };

    const [s1] = transition(gateMachine, s0, askEvent);
    expect(s1.value).toEqual({
      question: { awaitingAnswer: "waitingForDeadline" },
      secret: "noSecret",
    });
    expect(s1.context.openQuestions).toHaveLength(1);

    // Deadline actor completes -> transitions to explicit cancellingExpired substate
    const doneEvent = {
      type: "xstate.done.actor",
      actorId: "answerDeadline",
      output: undefined,
    };
    const [s2] = transition(gateMachine, s1, doneEvent as never);
    expect(s2.value).toEqual({
      question: { awaitingAnswer: "cancellingExpired" },
      secret: "noSecret",
    });

    // Cancellation event lands from EventLog -> transitions to noQuestion
    const cancelEvent = {
      id: "act-1",
      type: "MessageActionSelectedEvent" as const,
      causationId: "q-1",
      timestamp: 6000,
      source: "server" as const,
      data: {
        messageId: "q-1",
        selected: null,
      },
    };
    const [s3] = transition(gateMachine, s2, cancelEvent);
    expect(s3.value).toEqual({
      question: "noQuestion",
      secret: "noSecret",
    });
    expect(s3.context.openQuestions).toHaveLength(0);
  });
});
