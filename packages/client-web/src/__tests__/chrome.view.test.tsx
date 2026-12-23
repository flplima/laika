// The chat's chrome in the web app: the composer's focus, the threads
// drawer and the Call button, on the real app and machine over a fake server.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/dom";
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

test("a press anywhere outside the composer lets go of it; one inside keeps it", async () => {
  await boot("empty");
  await userEvent.click(composer());
  await waitFor(() => expect(form()).toHaveClass("composer--focused"));

  await userEvent.click(composer());
  expect(document.activeElement).toBe(composer());
  expect(form()).toHaveClass("composer--focused");

  await userEvent.click(document.body);
  await waitFor(() => expect(form()).not.toHaveClass("composer--focused"));
  expect(document.activeElement).not.toBe(composer());
  expect(screen.getByRole("button", { name: "Threads" })).toBeInTheDocument();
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

const drawer = () => screen.queryByRole("dialog", { name: "Threads" });

test("the menu opens the threads drawer: Laika, then Active and Ended; Escape closes it", async () => {
  await boot("threads-parallel");
  await screen.findByTestId("menu-badge");
  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  const panel = drawer()!;
  expect(
    within(panel)
      .getAllByRole("group")
      .map((g) => g.getAttribute("aria-label")),
  ).toEqual(["Main conversation", "Active", "Ended"]);
  const active = within(panel).getByRole("group", { name: "Active" });
  expect(within(active).getAllByRole("button")).toHaveLength(2);
  expect(active).toHaveTextContent("running · step 1");
  expect(within(panel).getByRole("group", { name: "Ended" })).toHaveTextContent(
    /done ·/,
  );

  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(drawer()).toBeNull());
});

test("the scrim and the Laika row close the drawer; a thread's row opens its sheet", async () => {
  await boot("threads-parallel");
  await screen.findByTestId("menu-badge");
  const menu = screen.getByRole("button", { name: "Threads" });

  await userEvent.click(menu);
  await userEvent.click(document.querySelector(".sidebar__scrim")!);
  await waitFor(() => expect(drawer()).toBeNull());

  await userEvent.click(menu);
  await userEvent.click(within(drawer()!).getByText("Laika"));
  await waitFor(() => expect(drawer()).toBeNull());

  await userEvent.click(menu);
  const row = within(drawer()!).getByText(/^#plan/);
  await userEvent.click(row);
  await waitFor(() => expect(drawer()).toBeNull());
  expect(
    await screen.findByRole("textbox", { name: "Message to the thread" }),
  ).toBeInTheDocument();
});

test("the menu button steps aside while the composer has the focus", async () => {
  await boot("empty");
  expect(screen.getByRole("button", { name: "Threads" })).toBeInTheDocument();
  await userEvent.click(composer());
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Threads" })).toBeNull(),
  );
  await userEvent.keyboard("{Escape}");
  await screen.findByRole("button", { name: "Threads" });
});
