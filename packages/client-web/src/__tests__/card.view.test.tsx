// A prompt that leaves the message field alone, in the web app: the real
// app and view over the fake server. It is a card in the transcript; its
// button posts the answer by name, and the card then says the answer.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import { questionPrompt } from "@laika/shared/message.prompt";
import {
  SCENARIOS_BY_ID,
  liveMessage,
  type WireEvent,
} from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

/** Headroom for a busy machine (the whole suite runs at once). */
const WAIT = { timeout: 5000 };

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

const approval = {
  ...questionPrompt(["Approve", "Decline"]),
  kind: "approval",
  match: "exact" as const,
  capturesComposer: false,
  buttons: [
    { id: "ok", label: "Approve" },
    { id: "no", label: "Decline", role: "decline" },
  ],
};

test("a prompt that leaves the message field alone is a card; its button answers it", async () => {
  // Minted when the fake server pushes it, after its live marker: a prompt
  // asked before the session's first catch-up would be closed already.
  let asked: WireEvent | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    push: () => {
      const m = liveMessage({
        content: "Deploy **web** now?",
        role: "assistant",
        actions: ["Approve", "Decline"],
      });
      asked = {
        ...m,
        data: { ...(m.data as object), prompt: approval },
      } as WireEvent;
      return [asked];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "Approval" }, WAIT);
  // Its buttons once the session's first catch-up is done.
  const approve = await within(card).findByRole(
    "button",
    { name: "Approve" },
    WAIT,
  );
  expect(card.textContent).toContain("Deploy web now?");
  // The message field stays: no options bar.
  expect(screen.getByPlaceholderText("Type a message...")).toBeTruthy();
  expect(approve.className).toContain("card__button--primary");

  await userEvent.click(approve);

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
  expect(selection!.data).toMatchObject({
    messageId: asked!.id,
    selected: "Approve",
    buttonId: "ok",
  });
  // No message goes with an answer by name.
  expect(
    handle.posted.filter((e) => e.type === "MessageCreatedEvent"),
  ).toHaveLength(0);

  await waitFor(
    () =>
      expect(
        within(card).queryByRole("button", { name: "Approve" }),
      ).toBeNull(),
    WAIT,
  );
  expect(card.textContent).toContain("Answered: Approve");
});

test("replayed: a card answered before the app opened says its answer", async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    // The question and its answer come back to back, as a server replays
    // them: the answer must not be lost to the message still being stored.
    replay: () => {
      const m = liveMessage({
        content: "Deploy **web** now?",
        role: "assistant",
        actions: ["Approve", "Decline"],
      });
      return [
        {
          ...m,
          data: { ...(m.data as object), prompt: approval },
        } as WireEvent,
        {
          ...liveMessage({ content: "", role: "assistant" }),
          type: "MessageActionSelectedEvent",
          data: { messageId: m.id, selected: "Approve", buttonId: "ok" },
        } as WireEvent,
      ];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "Approval" }, WAIT);
  await waitFor(
    () => expect(card.textContent).toContain("Answered: Approve"),
    WAIT,
  );
  expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
});

const described = {
  ...questionPrompt(["Approve", "Deny"]),
  kind: "approval",
  match: "exact" as const,
  capturesComposer: false,
  answerableAfterReload: true,
  timeoutMs: 3_600_000,
  buttons: [
    { id: "approve", label: "Approve", role: "approve" },
    { id: "deny", label: "Deny", role: "deny" },
  ],
};
const describedMeta = {
  prompt: described,
  card: {
    title: "Run a tool?",
    icon: "🔐",
    subtitle: "bash wants to run",
    tone: "warning",
    body: [{ kind: "keyValue", rows: [{ key: "command", value: "ls -la" }] }],
  },
};
const approvalMessage = () => {
  const m = liveMessage({
    content: "Approve bash?",
    role: "assistant",
    actions: ["Approve", "Deny"],
  });
  return {
    ...m,
    data: {
      ...(m.data as object),
      metadata: JSON.stringify(describedMeta),
    },
  } as WireEvent;
};

test("an approval message draws the card it describes; Approve posts its button id", async () => {
  let asked: WireEvent | null = null;
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    push: () => {
      asked = approvalMessage();
      return [asked];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "Run a tool?" }, WAIT);
  const approve = await within(card).findByRole(
    "button",
    { name: "Approve" },
    WAIT,
  );
  expect(card.textContent).toContain("🔐");
  expect(card.textContent).toContain("bash wants to run");
  expect(card.textContent).toContain("command");
  expect(card.textContent).toContain("ls -la");

  await userEvent.click(approve);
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
  expect(selection!.data).toMatchObject({
    messageId: asked!.id,
    buttonId: "approve",
  });
  await waitFor(() => expect(card.textContent).toContain("Approved"), WAIT);
});

test("replayed: an answered approval says Approved", async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    replay: () => {
      const m = approvalMessage();
      return [
        m,
        {
          ...liveMessage({ content: "", role: "assistant" }),
          type: "MessageActionSelectedEvent",
          data: { messageId: m.id, selected: "Approve", buttonId: "approve" },
        } as WireEvent,
      ];
    },
  });
  mountWebApp();

  const card = await screen.findByRole("region", { name: "Run a tool?" }, WAIT);
  await waitFor(() => expect(card.textContent).toContain("Approved"), WAIT);
  expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
  expect(card.textContent).toContain("ls -la");
});
