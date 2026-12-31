// The chat's chrome in the web app: the composer's focus, the threads
// drawer and the Call button, on the real app and machine over a fake server.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import {
  SCENARIOS_BY_ID,
  type Scenario,
} from "@laika/client/client-core/scenarios";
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

test("focused, the composer takes the whole width; Escape lets go of it", async () => {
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
  ).toEqual(["Main conversation", "Active", "Ended", "Settings"]);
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

test("the menu button sits at the top left; the Add button is inside the field, with the focus too", async () => {
  await boot("empty");
  const menu = screen.getByRole("button", { name: "Threads" });
  expect(menu.parentElement).toHaveClass("chat__top-left");
  const add = screen.getByRole("button", { name: "Add" });
  expect(add.parentElement).toHaveClass("composer__box");
  // Before the text, as the microphone is after it.
  expect(add.parentElement!.firstElementChild).toBe(add);
  await userEvent.click(add);
  expect(handle!.posted).toHaveLength(0);

  await userEvent.click(composer());
  await waitFor(() =>
    expect(document.querySelector(".composer--focused")).not.toBeNull(),
  );
  expect(screen.getByRole("button", { name: "Add" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Threads" })).toBeInTheDocument();
});

test("the field carries its draft, line breaks included, which is what gives it its height", async () => {
  await boot("empty");
  const field = composer().parentElement!;
  expect(field).toHaveAttribute("data-draft", "");
  await userEvent.type(composer(), "one{Shift>}{Enter}{/Shift}two");
  expect(field).toHaveAttribute("data-draft", "one\ntwo");
  await userEvent.clear(composer());
  expect(field).toHaveAttribute("data-draft", "");
});

const withPanels: Scenario = {
  ...SCENARIOS_BY_ID["empty"]!,
  sidebar: {
    panels: [
      {
        plugin: "builds",
        title: "Builds",
        rows: [
          {
            id: "web",
            title: "web",
            detail: "running · 2 min",
            dot: "running",
            send: "show the web build",
          },
          { id: "docs", title: "docs", detail: "queued", dot: "waiting" },
        ],
      },
    ],
  },
};

test("the drawer shows the plugins' panels; a row with text sends it and closes the drawer", async () => {
  handle = await mountScenario(withPanels);
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  const builds = await within(drawer()!).findByRole("group", {
    name: "Builds",
  });
  expect(builds).toHaveTextContent("running · 2 min");
  // The row with nothing to send is only read.
  expect(within(builds).getAllByRole("button")).toHaveLength(1);
  expect(builds.querySelector(".sidebar__dot--call")).not.toBeNull();

  await userEvent.click(within(builds).getByText("web"));
  await waitFor(() => expect(drawer()).toBeNull());
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.posted[0]!.data).toMatchObject({
    content: "show the web build",
  });
});

test("an older server without panels: the drawer has only the threads", async () => {
  await boot("empty");
  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  await new Promise((r) => setTimeout(r, 20));
  expect(
    within(drawer()!)
      .getAllByRole("group")
      .map((g) => g.getAttribute("aria-label")),
  ).toEqual(["Main conversation", "Settings"]);
});

const SET_AT = Date.UTC(2026, 11, 30, 14, 5);
const withApprovals: Scenario = {
  ...SCENARIOS_BY_ID["empty"]!,
  approvals: {
    rules: [
      {
        ruleId: "r1",
        toolId: "notes__delete_note",
        title: "Delete a note",
        owner: "notes",
        setBy: "a0",
        setAt: SET_AT,
      },
    ],
    actions: [
      {
        id: "a2",
        title: "Delete a note",
        owner: "notes",
        status: "finished",
        outcome: "ok",
        decidedBy: "rule",
        shownArgs: { id: "2", title: "x".repeat(200) },
        requestedAt: SET_AT,
        finishedAt: SET_AT,
      },
      {
        id: "a1",
        title: "Pay a bill",
        owner: "bank",
        status: "rejected",
        shownArgs: { amount: 5 },
        requestedAt: SET_AT,
        messageId: "m1",
      },
    ],
  },
};

test("the drawer's Approvals row opens the sheet: the rules with Remove, then the history", async () => {
  handle = await mountScenario(withApprovals);
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  const settings = within(drawer()!).getByRole("group", { name: "Settings" });
  await waitFor(() => expect(settings).toHaveTextContent("1 always allowed"));
  await userEvent.click(within(settings).getByText("Approvals"));
  await waitFor(() => expect(drawer()).toBeNull());

  const sheet = await screen.findByRole("dialog", { name: "🔐 Approvals" });
  // No composer: nothing to write to.
  expect(within(sheet).queryByRole("textbox")).toBeNull();
  await waitFor(() => expect(sheet).toHaveTextContent("always allowed since"));
  expect(sheet).toHaveTextContent("ran under a rule");
  expect(sheet).toHaveTextContent("denied");
  expect(sheet).toHaveTextContent("amount");
  // A long arg is clipped.
  expect(sheet.textContent).not.toContain("x".repeat(100));

  await userEvent.click(within(sheet).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(handle!.removedRules).toEqual(["r1"]));
  await waitFor(() =>
    expect(sheet).toHaveTextContent("Nothing is always allowed"),
  );
  expect(within(sheet).queryByRole("button", { name: "Remove" })).toBeNull();
});
