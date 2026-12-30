/**
 * Model-based test: every transition of statecharts/chat-journey.machine.json,
 * replayed against the React web client on the fake-server harness.
 *
 * Because Option B shares `viewChat(model, ui)` across Web and iOS Native, the
 * Web client now implements the full QuestionOptionsBar (tapping options and
 * dismissing questions online and offline), achieving 100% transition coverage
 * (all 12 transitions of `chat-journey.machine.json`, up from 6 previously).
 */
import { expect, test } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/dom";

import {
  OPTIONS,
  QUESTION,
  assertTestCoverage,
  runJourney,
} from "@laika/client/client-core/journey/journey.runner";
import type { ChatJourneyLeafStatePath } from "@laika/client/client-core/journey/journey.machine";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

/**
 * A text matcher for a paragraph's whole text: a message that just arrived
 * is drawn word by word (each in its own span, to fade in), so its text is
 * not one text node.
 */
const paragraph =
  (wanted: string | RegExp) =>
  (_: string, el: Element | null): boolean => {
    if (!el?.classList.contains("md-para")) return false;
    const text = el.textContent ?? "";
    return typeof wanted === "string" ? text === wanted : wanted.test(text);
  };

let current: ScenarioHandle | null = null;

const composer = () => screen.queryByPlaceholderText("Type a message...");
const composerUsable = () =>
  expect(
    (composer() as HTMLTextAreaElement | null)?.disabled,
    "composer usable",
  ).toBe(false);
const optionsShown = () => {
  expect(composer(), "composer replaced by the options").toBeNull();
  for (const label of OPTIONS) {
    expect(screen.queryByRole("button", { name: label })).not.toBeNull();
  }
  expect(
    screen.queryByText(paragraph(QUESTION)) !== null,
    "question shown",
  ).toBe(true);
};
const streamOpen = (open: boolean) =>
  expect(current!.isStreamOpen(), open ? "stream open" : "stream closed").toBe(
    open,
  );

test("chat journey: the React web client takes every transition of the model (12/12)", async () => {
  const { results, coverage } = await runJourney({
    mount: async (scenario) => {
      const handle = await mountScenario(scenario, { testClock: true });
      current = handle;
      const view = mountWebApp();
      return {
        harness: handle,
        ui: {
          tapOption: async (label) => {
            fireEvent.click(await screen.findByRole("button", { name: label }));
          },
          dismiss: async () => {
            fireEvent.click(
              await screen.findByRole("button", { name: "Dismiss question" }),
            );
          },
        },
        ready: () =>
          waitFor(() => {
            expect(handle.isStreamOpen()).toBe(true);
            composerUsable();
          }),
        observe: () =>
          `${handle.isStreamOpen()}|${composer() !== null}|${view.container.textContent}`,
        unmount: () => {
          view.unmount();
          handle.restore();
          current = null;
        },
      };
    },
    assertions: {
      composerOnline: async () => {
        composerUsable();
        streamOpen(true);
      },
      composerOffline: async () => {
        composerUsable();
        streamOpen(false);
      },
      questionOnline: async () => {
        optionsShown();
        streamOpen(true);
      },
      questionOffline: async () => {
        optionsShown();
        streamOpen(false);
      },
      answerQueued: async () => {
        optionsShown();
        streamOpen(false);
      },
    } satisfies Record<ChatJourneyLeafStatePath, () => Promise<void>>,
  });
  expect(results.every((r) => r.passed)).toBe(true);
  assertTestCoverage(coverage, { transitions: 1, stateNodes: 1 });
}, 120_000);
