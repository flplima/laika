// The chat's chrome in the web app: the composer's focus, the threads
// drawer and the Call button, on the real app and machine over a fake server.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import { SCENARIOS_BY_ID } from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

const boot = async (id: string) => {
  handle = await mountScenario(SCENARIOS_BY_ID[id]!);
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
};

const composer = () =>
  screen.getByPlaceholderText<HTMLTextAreaElement>("Type a message...");
const form = () => screen.getByRole("form", { name: "Message composer" });

test("the composer does not take the focus on open", async () => {
  await boot("empty");
  await new Promise((r) => setTimeout(r, 20));
  expect(document.activeElement).not.toBe(composer());
  expect(form()).not.toHaveClass("composer--focused");
});

test("focused, the composer grows; Escape lets go of it", async () => {
  await boot("empty");
  await userEvent.click(composer());
  await waitFor(() => expect(form()).toHaveClass("composer--focused"));

  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(form()).not.toHaveClass("composer--focused"));
  expect(document.activeElement).not.toBe(composer());
});

test("the send button shows only once there is text, and a send keeps the focus", async () => {
  await boot("empty");
  expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
  await userEvent.click(composer());
  await userEvent.keyboard("hi");
  const send = screen.getByRole("button", { name: "Send" });
  await userEvent.click(send);
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(document.activeElement).toBe(composer());
  expect(form()).toHaveClass("composer--focused");
});
