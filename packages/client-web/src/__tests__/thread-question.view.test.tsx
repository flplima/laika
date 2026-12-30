// A thread that waits for the user, in the web app: the real app and view
// over the fake server. Its question is a card in the main chat with a
// text field; a typed answer is posted by name with its text, and the card
// then says it. The thread's card and drawer row say it needs an answer.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import { threadQuestionPrompt } from "@laika/shared/message.prompt";
import {
  SCENARIOS_BY_ID,
  liveMessage,
  type WireEvent,
} from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

const WAIT = { timeout: 5000 };

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

/** A thread event, minted now like a live message. */
const threadEvent = (type: string, data: Record<string, unknown>): WireEvent =>
  ({
    ...liveMessage({ content: "", role: "assistant" }),
    type,
    data,
  }) as WireEvent;

/** The thread starts, asks, and its question card follows, as the server logs them. */
const asks = (options: string[]) => {
  const start = threadEvent("ThreadStartedEvent", {
    title: "Plan the trip",
    name: "trip",
    goal: "Plan the trip",
  });
  const card = liveMessage({
    content: "#trip asks: Which dates?",
    role: "assistant",
  });
  const request = threadEvent("ThreadInputRequestedEvent", {
    threadId: start.id,
    run: 0,
    kind: "question",
    question: "Which dates?",
    options,
    assumption: "this week",
    handoff: "",
    expiresAt: Date.now() + 3_600_000,
    messageId: card.id,
  });
  const question = {
    ...card,
    causationId: request.id,
    data: {
      ...(card.data as object),
      metadata: {
        threadId: start.id,
        threadInputId: request.id,
        card: {
          title: "#trip",
          icon: "🧵",
          subtitle: "needs your answer",
          tone: "info",
          body: [{ kind: "text", markdown: "Which dates?" }],
        },
      },
      prompt: threadQuestionPrompt(options),
    },
  } as WireEvent;
  return { start, request, question };
};

test("a thread's question is a card with a field; a typed answer posts its text", async () => {
  let asked: ReturnType<typeof asks> | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    push: () => {
      asked = asks(["This week", "Next week"]);
      return [asked.start, asked.request, asked.question];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "#trip" }, WAIT);
  const field = await within(card).findByPlaceholderText(
    "Type an answer",
    {},
    WAIT,
  );
  expect(card.textContent).toContain("🧵");
  expect(card.textContent).toContain("needs your answer");
  expect(card.textContent).toContain("Which dates?");
  expect(within(card).getByRole("button", { name: "This week" })).toBeTruthy();
  expect(within(card).getByRole("button", { name: "Next week" })).toBeTruthy();
  // The thread's own card says it waits for the answer.
  await waitFor(
    () => expect(document.body.textContent).toContain("❓ needs your answer"),
    WAIT,
  );

  await userEvent.type(field, "May 3 to 7{Enter}");

  await waitFor(
    () =>
      expect(
        handle!.posted.filter((e) => e.type === "MessageActionSelectedEvent"),
      ).toHaveLength(1),
    WAIT,
  );
  const [selection] = handle.posted.filter(
    (e) => e.type === "MessageActionSelectedEvent",
  );
  expect(selection!.data).toEqual({
    messageId: asked!.question.id,
    selected: null,
    text: "May 3 to 7",
  });
  expect(
    handle.posted.filter((e) => e.type === "MessageCreatedEvent"),
  ).toHaveLength(0);
  await waitFor(
    () => expect(card.textContent).toContain("Answered: May 3 to 7"),
    WAIT,
  );
  expect(within(card).queryByPlaceholderText("Type an answer")).toBeNull();
});

test("replayed: a question answered by text says the answer", async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    replay: () => {
      const { start, request, question } = asks([]);
      return [
        start,
        request,
        question,
        threadEvent("MessageActionSelectedEvent", {
          messageId: question.id,
          selected: null,
          text: "Friday",
        }),
      ];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "#trip" }, WAIT);
  await waitFor(
    () => expect(card.textContent).toContain("Answered: Friday"),
    WAIT,
  );
  expect(within(card).queryByPlaceholderText("Type an answer")).toBeNull();
});
