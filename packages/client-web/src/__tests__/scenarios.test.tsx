// Integration tests over the SAME scenarios the web Storybook renders.
//
// Real <App/>, real state machine, real client-core — only the platform seam is
// faked (in-memory store, scripted SSE, stubbed fetch), by the very module the
// stories use. That shared harness is the point: a scenario you can eyeball in
// Storybook is the one asserted here, so a story can't drift away from tested
// behaviour.
//
// The fixtures live in @laika/client/client-core/scenarios and are the same
// ones packages/mobile-app/src/__tests__/scenarios.test.tsx runs. Where the
// assertions differ, the difference is real and called out in a comment — the
// two clients share a state machine, not a UI.
import { afterEach, describe, expect, test } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import {
  SCENARIOS_BY_ID,
  scenarioId,
  scenarioTimestamp,
  wireThread,
  wireMessage,
} from "@laika/client/client-core/scenarios";
import { clockTime } from "@laika/client/client-core/thread-followups";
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

let handle: ScenarioHandle | null = null;

const boot = async (id: string) => {
  handle = await mountScenario(SCENARIOS_BY_ID[id]!);
  const view = mountWebApp();
  return view.container;
};

afterEach(() => {
  handle?.restore();
  handle = null;
});

const composer = () => screen.getByPlaceholderText("Type a message...");

describe("full-app scenarios", () => {
  test("empty: boots to a usable composer and asks the server for everything", async () => {
    await boot("empty");

    expect(
      screen.getByText("Nothing here yet. Say something."),
    ).toBeInTheDocument();
    expect(composer()).toBeEnabled();
    // Nothing is sent just to open the app.
    expect(handle!.posted).toHaveLength(0);

    await waitFor(() => expect(handle!.openedUrls.length).toBe(1));
    const url = new URL(handle!.openedUrls[0]!);
    // The web client keeps messages in memory and reports a null cursor, so a
    // cold start MUST be a full replay. A `since` here would mean the client
    // asked only for what it missed while holding no history — an empty chat.
    expect(url.searchParams.get("since")).toBeNull();
    expect(url.searchParams.get("clientId")).toBe("web_scenario_client");
  });

  test("conversation: existing history renders without touching the network", async () => {
    await boot("conversation");

    expect(
      await screen.findByText(/what is the weather in rio\?/i),
    ).toBeInTheDocument();
    expect(await screen.findByText(/and tomorrow\?/i)).toBeInTheDocument();
    expect(
      screen.queryByText("Nothing here yet. Say something."),
    ).not.toBeInTheDocument();

    // Rendering history POSTs nothing — easy to regress by fetching on mount.
    expect(handle!.posted).toHaveLength(0);
  });

  test("conversation: markdown in a reply IS rendered by the web client", async () => {
    const container = await boot("conversation");

    await screen.findByText(/and tomorrow\?/i);
    // This assertion used to be inverted, pinning the gap where only the iOS
    // client rendered markdown. Both clients now parse with the SAME parser
    // (@laika/client/client-core/markdown) and differ only in the renderer, so
    // the fixture's `**28°C**` is bold here too and the asterisks are gone.
    expect(container.textContent).not.toContain("**28°C**");
    const bold = container.querySelector("strong");
    expect(bold).not.toBeNull();
    expect(bold!.textContent).toContain("28°C");
  });

  test("conversation: a user's own message is shown verbatim, not parsed", async () => {
    // The counterpart to the test above, and the reason Bubble branches on role
    // rather than always parsing: what you typed should render as you typed it.
    // Underscores and asterisks in a question are punctuation, not formatting.
    const container = await boot("conversation");

    await screen.findByText(/and tomorrow\?/i);
    const composer = screen.getByPlaceholderText("Type a message...");
    await userEvent.type(composer, "why does **this** stay literal?");
    await userEvent.keyboard("{Enter}");

    await screen.findByText(/why does \*\*this\*\* stay literal\?/);
    expect(container.textContent).toContain("**this**");
  });

  test("conversation: history in the store is what the stream resumes from", async () => {
    await boot("conversation");

    await waitFor(() => expect(handle!.openedUrls.length).toBe(1));
    const url = new URL(handle!.openedUrls[0]!);
    // Unlike the iOS client there is no persisted cursor here; the `since` can
    // only ever come from what is already in the local store this session.
    // The seeded history is 4 messages, so it is the 4th id.
    expect(url.searchParams.get("since")).toBe(scenarioId(4));
  });

  test("thinking: a ThinkingEvent surfaces the indicator", async () => {
    await boot("thinking");

    expect(await screen.findByText("Reading your calendar…")).toBeVisible();
  });

  test("thread-running: a running agent thread shows a card, and ✕ asks the server to stop it", async () => {
    const user = userEvent.setup();
    await boot("thread-running");

    expect(await screen.findByText("🧵 #compare-nas-options")).toBeVisible();
    expect(screen.getByText("1 step · find_skills")).toBeVisible();

    await user.click(
      screen.getByRole("button", { name: 'Stop "Compare NAS options"' }),
    );
    await waitFor(() =>
      expect(
        handle!.posted.some(
          (e) =>
            e.type === "ThreadCancelRequestedEvent" &&
            (e.data as { threadId?: string }).threadId === scenarioId(10),
        ),
      ).toBe(true),
    );
    // Stopping shows at once; the ✕ is gone so it can't be pressed twice.
    expect(await screen.findByText("stopping…")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: 'Stop "Compare NAS options"' }),
    ).toBeNull();
  });

  test("thread-running: tapping a thread card opens its conversation in a half-height sheet", async () => {
    const user = userEvent.setup();
    await boot("thread-running");

    const card = await screen.findByRole("button", {
      name: "🧵 #compare-nas-options Compare NAS options · 1 step · find_skills",
    });
    expect(screen.queryByTestId("thread-sheet")).toBeNull();
    await user.click(card);

    const sheet = await screen.findByTestId("thread-sheet");
    expect(sheet).toHaveAttribute("data-detent", "half");
    const panel = within(sheet);
    // The brief is the user's first bubble; the step is a compact tool row.
    expect(
      panel.getByText("Compare the three best NAS options for a home lab"),
    ).toBeVisible();
    const row = panel.getByRole("button", { name: "find_skills ✓" });
    expect(row).toHaveAttribute("aria-expanded", "false");
    expect(panel.getByText("working · find_skills")).toBeVisible();
    // ✕ stop only while running, and the close control.
    expect(
      panel.getByRole("button", { name: 'Stop "Compare NAS options"' }),
    ).toBeVisible();

    // A tool row opens to its args.
    await user.click(row);
    expect(await panel.findByText('args: {"query":"nas"}')).toBeVisible();

    await user.click(panel.getByRole("button", { name: "Close thread" }));
    await waitFor(() =>
      expect(screen.queryByTestId("thread-sheet")).toBeNull(),
    );
  });

  test("thread-running: the sheet's composer posts a ThreadMessageSentEvent, pending until it comes back", async () => {
    const user = userEvent.setup();
    await boot("thread-running");
    await user.click(
      await screen.findByRole("button", { name: /^🧵 #compare-nas-options / }),
    );
    const sheet = within(await screen.findByTestId("thread-sheet"));

    await user.type(
      sheet.getByRole("textbox", { name: "Message to the thread" }),
      "also check prices{Enter}",
    );
    await waitFor(() =>
      expect(
        handle!.posted.find((e) => e.type === "ThreadMessageSentEvent"),
      ).toMatchObject({
        type: "ThreadMessageSentEvent",
        data: {
          threadId: scenarioId(10),
          content: "also check prices",
          clientId: "web_scenario_client",
        },
      }),
    );
    expect(sheet.getByText("also check prices")).toBeVisible();
    expect(sheet.getByText("sending…")).toBeVisible();
    expect(
      sheet.getByRole("textbox", { name: "Message to the thread" }),
    ).toHaveValue("");
  });

  test("thread-running: Esc and the backdrop close the sheet; dragging the handle resizes or closes it", async () => {
    const user = userEvent.setup();
    await boot("thread-running");
    const open = async () => {
      await user.click(
        await screen.findByRole("button", {
          name: /^🧵 #compare-nas-options /,
        }),
      );
      return screen.findByTestId("thread-sheet");
    };
    const drag = (handle: Element, dy: number) => {
      fireEvent.pointerDown(handle, { clientY: 400, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientY: 400 + dy, pointerId: 1 });
      fireEvent.pointerUp(handle, { clientY: 400 + dy, pointerId: 1 });
    };

    await open();
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByTestId("thread-sheet")).toBeNull(),
    );

    await user.click((await open()).querySelector(".sheet-backdrop")!);
    await waitFor(() =>
      expect(screen.queryByTestId("thread-sheet")).toBeNull(),
    );

    const sheet = await open();
    const header = sheet.querySelector(".thread-sheet__header")!;
    drag(header, -120);
    await waitFor(() =>
      expect(screen.getByTestId("thread-sheet")).toHaveAttribute(
        "data-detent",
        "full",
      ),
    );
    drag(header, 120);
    await waitFor(() =>
      expect(screen.getByTestId("thread-sheet")).toHaveAttribute(
        "data-detent",
        "half",
      ),
    );
    drag(header, 20); // too short: nothing changes
    expect(screen.getByTestId("thread-sheet")).toHaveAttribute(
      "data-detent",
      "half",
    );
    drag(header, 120);
    await waitFor(() =>
      expect(screen.queryByTestId("thread-sheet")).toBeNull(),
    );
  });

  test("thread-follow-up: a follow-up sits where its run starts, and one sent while running is queued", async () => {
    const user = userEvent.setup();
    await boot("thread-follow-up");
    const card = await screen.findByRole("button", {
      name: /^🧵 #compare-nas-options Compare NAS options · 2 steps · web_search · 2 replies/,
    });
    await user.click(card);
    const sheet = await screen.findByTestId("thread-sheet");
    const body = sheet.querySelector(".thread-sheet__body")!;
    const texts = [...body.children].map((el) =>
      (el.textContent ?? "").replace(/\s+/g, " ").trim(),
    );
    expect(texts).toEqual([
      "Compare the three best NAS options for a home lab Context: Budget: 500",
      "Searching for current prices.web_search ✓read_page ✗",
      "The DS224+ fits the budget.",
      "and the power draw?",
      "web_search ✓",
      "and noise?",
      "queued",
      "working · web_search",
    ]);
    // Markdown renders as in a bubble.
    expect(within(sheet).getByText("DS224+").tagName).toBe("STRONG");
    await user.click(
      within(sheet).getByRole("button", { name: "read_page ✗" }),
    );
    expect(
      await within(sheet).findByText('args: {"url":"/nas"} error: HTTP 404', {
        normalizer: (t) => t.replace(/\s+/g, " ").trim(),
      }),
    ).toBeVisible();
  });

  test("thread-running: the card sits between the request and the reply", async () => {
    const container = await boot("thread-running");

    await screen.findByText(
      paragraph("On it, I'll compare them in the background."),
    );
    const rows = container.querySelectorAll(".chat__transcript > *");
    expect(
      [...rows].map((row) =>
        row.classList.contains("chat__date")
          ? "date"
          : row.classList.contains("thread-card")
            ? "card"
            : row.classList.contains("bubble-row--mine")
              ? "user"
              : "assistant",
      ),
    ).toEqual(["date", "user", "card", "assistant"]);
  });

  test("thread-followups: the card says when, the sheet lists the follow-up and heads its check, and ✕ cancels it", async () => {
    const user = userEvent.setup();
    const container = await boot("thread-followups");

    const card = await screen.findByRole("button", {
      name: /^🧵 #build-watch Watch the build · .*⏰ every 5 min$/,
    });
    // notify_user's bubble keeps its #name link.
    await waitFor(() =>
      expect(container.querySelector(".md-thread")?.textContent).toBe(
        "#build-watch",
      ),
    );
    await user.click(card);
    const sheet = await screen.findByTestId("thread-sheet");

    const rows = () =>
      [...sheet.querySelectorAll(".thread-followup")].map(
        (row) => row.querySelector(".thread-followup__label")?.textContent,
      );
    const at = (n: number) => clockTime(scenarioTimestamp(n));
    // Fired 12 minutes late: the next step after that.
    const line = `⏰ every 5 min until ${at(3600)} · next ${at(600)} · 1 check`;
    expect(rows()).toEqual([line]);
    // The check is the system's line, never the user's bubble.
    expect(sheet.querySelector(".thread-note--system")).toHaveTextContent(
      `⏰ check 1 · ${at(300)} · late 12 min`,
    );
    expect(within(sheet).queryByText("Check the build")).toBeNull();
    expect(within(sheet).getByText("The build passed.")).toBeVisible();

    const cancel = `Cancel follow-up ⏰ every 5 min until ${at(3600)}`;
    await user.click(within(sheet).getByRole("button", { name: cancel }));
    await waitFor(() =>
      expect(
        handle!.posted.find(
          (e) => e.type === "ThreadFollowupCancelRequestedEvent",
        )?.data,
      ).toEqual({ followupId: scenarioId(11) }),
    );
    expect(rows()).toEqual([`${line} · cancelling…`]);
    expect(within(sheet).queryByRole("button", { name: cancel })).toBeNull();

    handle!.push(
      wireThread(20, "ThreadFollowupCancelledEvent", {
        followupId: scenarioId(11),
        threadId: scenarioId(10),
        by: "user",
      }),
    );
    expect(
      await within(sheet).findByText("⏰ ended (cancelled by you)"),
    ).toBeVisible();
    expect(sheet.querySelector(".thread-followup__label")).toBeNull();
    expect(sheet.querySelector(".thread-sheet__meta")).not.toHaveTextContent(
      "⏰",
    );
  });

  test("thread-hashtags: a known #name in a bubble opens its thread's sheet", async () => {
    const user = userEvent.setup();
    const container = await boot("thread-hashtags");
    await screen.findByText(paragraph(/^Handed to/));

    // One chip per bubble: the user's and the reply's. Not the unknown name,
    // the code spans or the URL.
    const chips = [...container.querySelectorAll(".md-thread")];
    expect(chips.map((c) => c.textContent)).toEqual([
      "#NAS-Options",
      "#nas-options",
    ]);
    // The user's text keeps every character around the chip.
    expect(
      [...container.querySelectorAll(".bubble--mine")].at(-1)!.textContent,
    ).toBe("ask #NAS-Options about backups, not #unknown or `#nas-options`");
    expect(
      screen.getByRole("link", { name: "https://example.com/#nas-options" }),
    ).toBeVisible();

    for (const chip of chips) {
      await user.click(chip);
      const sheet = within(await screen.findByTestId("thread-sheet"));
      expect(sheet.getByText("🧵 #nas-options")).toBeVisible();
      expect(sheet.getByText("Compare NAS options")).toBeVisible();
      expect(sheet.getByText("Home NAS and backup options")).toBeVisible();
      expect(sheet.getByText("Laika: Compare backup tools too")).toBeVisible();
      await user.click(sheet.getByRole("button", { name: "Close thread" }));
      await waitFor(() =>
        expect(screen.queryByTestId("thread-sheet")).toBeNull(),
      );
    }
  });

  test("thread-hashtags: typing # offers the thread's name", async () => {
    const user = userEvent.setup();
    await boot("thread-hashtags");
    await screen.findByText(paragraph(/^Handed to/));

    await user.click(composer());
    await user.keyboard("more on #na");
    const offered = within(
      await screen.findByRole("group", { name: "Threads" }),
    );
    await user.click(offered.getByRole("button", { name: "#nas-options" }));
    expect(composer()).toHaveValue("more on #nas-options ");
    expect(screen.queryByRole("group", { name: "Threads" })).toBeNull();
  });

  test("threads-parallel: every card stays in the transcript, an ended one with how it ended", async () => {
    const user = userEvent.setup();
    const container = await boot("threads-parallel");

    expect(await screen.findByText("✓ done · 0 steps")).toBeVisible();
    expect(
      [
        ...container.querySelectorAll(".chat__transcript .thread-card__title"),
      ].map((title) => title.textContent),
    ).toEqual([
      "🧵 #compare-nas-optionsCompare NAS options",
      "🧵 #read-my-travel-notesRead my travel notes",
      "🧵 #plan-the-robot-bomPlan the robot BOM",
    ]);
    // Only a running thread can be stopped.
    expect(screen.getAllByRole("button", { name: /^Stop / })).toHaveLength(2);

    // An ended card still opens, with no ✕ stop, and can still be written to.
    await user.click(
      screen.getByRole("button", { name: /^🧵 #compare-nas-options / }),
    );
    const sheet = within(await screen.findByTestId("thread-sheet"));
    expect(sheet.getByText("✓ done · 0 steps")).toBeVisible();
    expect(sheet.queryByRole("button", { name: /^Stop / })).toBeNull();
    await user.type(
      sheet.getByRole("textbox", { name: "Message to the thread" }),
      "one more thing{Enter}",
    );
    await waitFor(() =>
      expect(
        handle!.posted.some(
          (e) =>
            e.type === "ThreadMessageSentEvent" &&
            (e.data as { threadId?: string }).threadId === scenarioId(10),
        ),
      ).toBe(true),
    );
  });
  test("round-trip: typing in the composer POSTs the wire event and the reply lands", async () => {
    const user = userEvent.setup();
    const container = await boot("round-trip");

    await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    // Drive the real composer, not the machine: Enter-sends is the web client's
    // own behaviour and nothing else covers it.
    await user.click(composer());
    await user.keyboard("what is the weather in rio?{Enter}");

    // The draft is cleared on submit, and the message shows immediately as a
    // pending bubble rather than waiting for the server to echo it.
    await waitFor(() => expect(composer()).toHaveValue(""));
    expect(screen.getByText("what is the weather in rio?")).toBeInTheDocument();

    await waitFor(() => expect(handle!.posted.length).toBe(1));
    const posted = handle!.posted[0]!;
    expect(posted.type).toBe("MessageCreatedEvent");
    expect(posted.source).toBe("client");
    expect((posted.data as { content: string }).content).toBe(
      "what is the weather in rio?",
    );

    // The scenario echoes the event, pulses a thinking status, replies, then
    // clears the status.
    await waitFor(() => expect(container.textContent).toContain("28°C"), {
      timeout: 6000,
    });

    // Ordering matters and is easy to get wrong: the reply must sort AFTER the
    // message it answers. Baked-in fixture ids sort before a live uuidv7 and
    // render the conversation inside out.
    const text = container.textContent!;
    expect(text.indexOf("28°C")).toBeGreaterThan(
      text.indexOf("what is the weather in rio?"),
    );

    // The echo is folded into the pending bubble instead of being appended
    // beside it — one message on screen, not two.
    expect(screen.getAllByText("what is the weather in rio?")).toHaveLength(1);

    // And the status clears once the reply lands, rather than sticking forever.
    await waitFor(
      () =>
        expect(container.textContent).not.toContain("Checking the forecast…"),
      { timeout: 6000 },
    );
  });

  test("round-trip: shift+enter breaks the line instead of sending", async () => {
    const user = userEvent.setup();
    await boot("round-trip");
    await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    await user.click(composer());
    await user.keyboard("first{Shift>}{Enter}{/Shift}second");

    expect(composer()).toHaveValue("first\nsecond");
    expect(handle!.posted).toHaveLength(0);
  });

  test("an empty or whitespace-only draft cannot be sent", async () => {
    const user = userEvent.setup();
    await boot("empty");
    await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    // Empty: no send button at all; spaces: there, but disabled.
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    await user.click(composer());
    await user.keyboard("   ");
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.keyboard("{Enter}");

    expect(handle!.posted).toHaveLength(0);
  });

  test("stream-down: history still renders and nothing throws when SSE fails", async () => {
    await boot("stream-down");

    expect(await screen.findByText(/are you there\?/i)).toBeInTheDocument();
    expect(await screen.findByText(/always/i)).toBeInTheDocument();

    // It tried, and the failure didn't take the app down with it.
    await waitFor(() => expect(handle!.openedUrls.length).toBe(1));
    expect(handle!.isStreamOpen()).toBe(false);
    expect(composer()).toBeEnabled();
  });

  test("catching-up: the backlog is announced as progress, then fully rendered", async () => {
    const container = await boot("catching-up");

    // A progress line while the server replays. Note the difference from the
    // iOS client, which also holds the message list back: this one paints each
    // message as it lands and only adds the counter. Same machine, different
    // choice of UI — assert what this client actually does.
    await waitFor(() => expect(container.textContent).toContain("catching up"));

    await waitFor(
      () => expect(container.textContent).not.toContain("catching up"),
      { timeout: 8000 },
    );
    // The whole backlog arrived, not just the head of it.
    expect(await screen.findByText("backlog message 120")).toBeInTheDocument();
  });

  test("pending-question: action buttons render and the composer yields to them", async () => {
    await boot("pending-question");

    expect(
      await screen.findByText(
        paragraph("Your alarm is going off. Stop it or snooze?"),
      ),
    ).toBeInTheDocument();
    // With the shared view (`viewChat`), the web client shares the same
    // declarative questionOptionsBar as iOS Native.
    expect(
      await screen.findByRole("button", { name: "stop" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "snooze" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Type a message...")).toBeNull();
  });

  test("duplicate server frames are folded, not rendered twice", async () => {
    await boot("empty");
    await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));

    // The real stream replays on reconnect, so the same event can legitimately
    // arrive more than once; the client must de-dupe by id.
    const dup = wireMessage(90, {
      content: "exactly once please",
      role: "assistant",
    });
    handle!.push(dup);
    handle!.push(dup);

    await waitFor(() =>
      expect(
        screen.getAllByText(paragraph("exactly once please")),
      ).toHaveLength(1),
    );
  });

  test("user and assistant messages land on opposite sides", async () => {
    const container = await boot("conversation");

    // `closest(".bubble")` rather than reading className off the matched node:
    // a user message's text sits directly on the bubble, but an assistant reply
    // is markdown, so the match is the <p class="md-para"> inside it. Asking
    // for the enclosing bubble is what the assertion actually means, and it
    // holds for both shapes.
    const fromUser = await screen.findByText(/what is the weather in rio\?/i);
    expect(fromUser.closest(".bubble")?.className).toContain("bubble--mine");

    const fromAssistant = within(container).getByText(/Tomorrow looks similar/);
    expect(fromAssistant.closest(".bubble")?.className).toContain(
      "bubble--theirs",
    );
  });

  test("attachments: tapping a markdown attachment chip opens the modal sheet and renders markdown", async () => {
    const user = userEvent.setup();
    const container = await boot("attachments");

    const chip = await screen.findByRole("button", {
      name: /review-tmuxy\.md/i,
    });
    expect(chip).toBeInTheDocument();
    expect(container.querySelector(".sheet-scrim")).toBeNull();

    await user.click(chip);

    const dialog = await screen.findByRole("dialog", {
      name: "review-tmuxy.md",
    });
    expect(dialog).toBeInTheDocument();
    await waitFor(() =>
      expect(dialog.textContent).toContain("What the agent said it did"),
    );
    expect(dialog.textContent).toContain("use std::io::Write;");
  });

  test("call-ended: a finished call is a card where it ended, with its bookmarks and transcript", async () => {
    const container = await boot("call-ended");
    await screen.findByText("Weekly review");
    await screen.findByText("demo__review");
    const bubbles = [...container.querySelectorAll(".bubble")];
    // In time order, and nothing for the call that started.
    expect(bubbles.map((b) => b.textContent?.split(" · ")[0])).toEqual([
      "call me at ten",
      "📞 Weekly review",
      "Good talk.",
      "📞 demo__review",
    ]);
    const [, card, reply, broken] = bubbles as HTMLElement[];
    expect(card).toHaveTextContent("📞 Weekly review · 8:32");
    expect(card).not.toHaveTextContent("dropped");
    expect(
      within(card!)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["win: shipped the release", "next: call the bank"]);
    expect(
      within(card!).getByRole("link", { name: /Transcript/ }),
    ).toHaveAttribute("href", "/api/assets/transcript-3.json");
    expect(broken).toHaveTextContent("1:05 · connection dropped");
    expect(within(broken!).queryByRole("link")).toBeNull();
    // A card stands alone among the assistant's bubbles.
    for (const b of [card, reply, broken]) {
      expect(b!.className).not.toContain("bubble--grouped");
    }
  });

  test("grouped-bubbles: consecutive messages from the same sender share flat inner corners", async () => {
    await boot("grouped-bubbles");

    const ai1 = (await screen.findByText(/First log is clean/i)).closest(
      ".bubble",
    );
    const ai2 = screen
      .getByText(/Second log has 2 retries/i)
      .closest(".bubble");
    const ai3 = screen.getByText(/Third log finished/i).closest(".bubble");

    expect(ai1?.className).toContain("bubble--grouped-next");
    expect(ai1?.className).not.toContain("bubble--grouped-prev");

    expect(ai2?.className).toContain("bubble--grouped-prev");
    expect(ai2?.className).toContain("bubble--grouped-next");

    expect(ai3?.className).toContain("bubble--grouped-prev");
    expect(ai3?.className).not.toContain("bubble--grouped-next");
  });
});
