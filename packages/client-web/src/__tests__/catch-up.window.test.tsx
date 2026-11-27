// A long catch-up at startup, on the web client.
//
// The web client keeps no history between loads: every load replays the
// whole log from the server. The model now keeps only the messages on screen
// plus one page (see `keepRecentWindow` in @laika/client/client-core/app/app.actions),
// so each replayed message costs the same whatever the history length. This
// pins down what the user sees: the newest page after the catch-up, and older
// pages still there when scrolling up, the first from memory and the next
// from the local store.
import { afterEach, describe, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/dom";

import { SCENARIOS_BY_ID } from "@laika/client/client-core/scenarios";
import { INITIAL_MESSAGE_PAGE_SIZE } from "@laika/client/client-core/services/local-database.service";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

const BACKLOG = 600;
const PAGE = INITIAL_MESSAGE_PAGE_SIZE;

let handle: ScenarioHandle | null = null;

afterEach(() => {
  handle?.restore();
  handle = null;
});

const boot = async () => {
  handle = await mountScenario({
    ...SCENARIOS_BY_ID["catching-up"]!,
    id: "long-catch-up",
    replayBacklog: BACKLOG,
  });
  return mountWebApp().container;
};

const bubbles = (container: HTMLElement) =>
  container.querySelectorAll(".bubble").length;

/** Scroll the transcript to its top, which asks for the next older page. */
const scrollToTop = (container: HTMLElement) => {
  const el = container.querySelector<HTMLElement>(".chat__scroll");
  if (!el) throw new Error("no .chat__scroll in the page");
  // jsdom lays nothing out: give the list a size, then sit at the top
  // (`column-reverse`: scrollTop is 0 at the bottom, -max at the top).
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    value: 5000,
  });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: 800 });
  Object.defineProperty(el, "scrollTop", { configurable: true, value: -4200 });
  el.dispatchEvent(new Event("scroll"));
};

describe("long catch-up on the web", () => {
  test(`${BACKLOG} replayed messages: the newest page shows, older pages load on scroll`, async () => {
    const container = await boot();

    // Wait for the catch-up to start first: right after mount it isn't on
    // screen yet, so "not catching up" would pass before the replay began.
    await waitFor(
      () => expect(container.textContent).toContain("catching up"),
      { timeout: 15_000 },
    );
    await waitFor(
      () => expect(container.textContent).not.toContain("catching up"),
      { timeout: 15_000 },
    );
    expect(
      await screen.findByText(`backlog message ${BACKLOG}`),
    ).toBeInTheDocument();
    await waitFor(() => expect(bubbles(container)).toBe(PAGE));
    expect(screen.queryByText(`backlog message ${BACKLOG - PAGE}`)).toBeNull();

    // Page 2 is still in memory.
    scrollToTop(container);
    expect(
      await screen.findByText(`backlog message ${BACKLOG - PAGE}`),
    ).toBeInTheDocument();
    await waitFor(() => expect(bubbles(container)).toBe(2 * PAGE));

    // Page 3 was dropped from the model during the catch-up and comes back
    // from the local store.
    scrollToTop(container);
    expect(
      await screen.findByText(`backlog message ${BACKLOG - 2 * PAGE}`),
    ).toBeInTheDocument();
    await waitFor(() => expect(bubbles(container)).toBe(3 * PAGE));
  }, 30_000);
});
