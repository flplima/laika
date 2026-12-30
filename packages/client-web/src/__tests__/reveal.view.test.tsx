// An answer in the web app while it is written, and after: the draft is a
// bubble that grows, the message that ends it takes its place, and the words
// that are new fade in (each in a span with its own delay).
import { afterEach, expect, test } from "vitest";
import { waitFor } from "@testing-library/dom";

import {
  SCENARIOS_BY_ID,
  liveMessage,
  liveStreaming,
  liveThinking,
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

const bubble = (id: string) =>
  document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const fading = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>(".reveal-word")].map(
    (w) => w.textContent,
  );
const delays = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>(".reveal-word")].map((w) =>
    Number.parseInt(w.style.animationDelay, 10),
  );

test("a draft shows while the answer is written, and its message goes on from it", async () => {
  // Pushed after the live marker: only then is a message one that arrived live.
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["empty"]!,
    push: () => [
      liveThinking("Thinking..."),
      liveStreaming("Você tem"),
      liveStreaming("Você tem **duas** tarefas"),
    ],
  });
  mountWebApp();

  await waitFor(
    () =>
      expect(bubble("streaming-draft")?.textContent).toBe(
        "Você tem duas tarefas",
      ),
    WAIT,
  );
  // The draft is the sign of work: no status line beside it.
  expect(document.querySelector(".chat__thinking")).toBeNull();
  const draft = bubble("streaming-draft")!;
  expect(fading(draft)).toEqual(["Você", "tem", "duas", "tarefas"]);
  // What the draft before held starts at once; the new words in turn.
  expect(delays(draft)).toEqual([0, 0, 0, 28]);

  const answer = liveMessage({
    content: "Você tem **duas** tarefas hoje.",
    role: "assistant",
  });
  handle.push(answer);
  handle.push(liveThinking(null));
  await waitFor(() => expect(bubble(answer.id)).toBeTruthy(), WAIT);
  expect(bubble("streaming-draft")).toBeNull();
  const final = bubble(answer.id)!;
  expect(final.textContent).toBe("Você tem duas tarefas hoje.");
  // Only the word the draft never showed fades in.
  expect(fading(final)).toEqual(["hoje."]);
});

test("a message that was never a draft fades in whole; history does not", async () => {
  const note = liveMessage({
    content: "Lembrete: beber água.",
    role: "assistant",
  });
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["conversation"]!,
    push: () => [note],
  });
  mountWebApp();

  await waitFor(() => expect(bubble(note.id)).toBeTruthy(), WAIT);
  expect(fading(bubble(note.id)!)).toEqual(["Lembrete:", "beber", "água."]);
  expect(delays(bubble(note.id)!)).toEqual([0, 28, 56]);
  // Only the new message: the history above it is plain text.
  expect(document.querySelectorAll("[data-message-id]").length).toBeGreaterThan(
    1,
  );
  expect(document.querySelectorAll(".reveal-word")).toHaveLength(3);
});
