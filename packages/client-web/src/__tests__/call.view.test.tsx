// A voice call in the web app: the real app, call machine and view over a
// scripted `CallAudio` and `GET /api/call/modes`.
import { afterEach, expect, test } from "vitest";
import { screen, waitFor, within } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import {
  makeFakeCallAudio,
  QUICK_MODE,
  REVIEW_MODE,
  startedFrame,
  type FakeCallAudio,
} from "@laika/client/client-core/call/call-audio.fake";
import {
  SCENARIOS_BY_ID,
  wireThread,
} from "@laika/client/client-core/scenarios";
import type { CallModeView, CallServerFrame } from "@laika/shared/call";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

const mount = async (
  modes: ReadonlyArray<CallModeView>,
): Promise<FakeCallAudio> => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!, {
    call: { modes, audio: audio.service },
  });
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  return audio;
};

const callButton = () => screen.findByRole("button", { name: "Call" });
/** The choice of mode above the composer, or the call screen over the chat. */
const bar = () => screen.getByRole("region", { name: "Voice call" });
const press = (name: string) =>
  userEvent.click(within(bar()).getByRole("button", { name }));
/** The call screen's header as one line: `Weekly review · 8:32 · Warm-up`. */
const headline = () =>
  [".call-screen__title", ".call-screen__time", ".call-screen__details"]
    .map((selector) => bar().querySelector(selector)?.textContent ?? "")
    .filter(Boolean)
    .join(" · ");
const pill = () => screen.queryByRole("button", { name: /^Open the call/ });

const timer = (remainingSec: number): CallServerFrame => ({
  type: "timer",
  elapsedSec: 0,
  remainingSec,
  limitSec: 600,
  phase: "opening",
});

const goLive = async (audio: FakeCallAudio, mode: CallModeView) => {
  await userEvent.click(await callButton());
  await waitFor(() => expect(headline()).toContain("connecting…"));
  audio.push(startedFrame(mode));
  await screen.findByRole("button", { name: "Mute" });
};

test("the drawer's live call row opens the minimized call's screen, not a sheet", async () => {
  const audio = await mount([REVIEW_MODE]);
  await goLive(audio, REVIEW_MODE);
  // The call is an agent thread while it lasts.
  handle!.push(
    wireThread(40, "ThreadStartedEvent", {
      parentId: "main",
      name: "weekly-review",
      title: "Weekly review",
      kind: "call",
      callId: "call-1",
    }),
  );
  await press("Minimize call");
  await waitFor(() => expect(pill()).not.toBeNull());

  await userEvent.click(screen.getByRole("button", { name: "Threads" }));
  const drawer = await screen.findByRole("dialog", { name: "Threads" });
  const row = await within(drawer).findByRole("button", {
    name: /#weekly-review.*call · live/,
  });
  await userEvent.click(row);
  await waitFor(() => expect(headline()).toContain("Weekly review"));
  expect(pill()).toBeNull();
  expect(screen.queryByRole("dialog", { name: "Threads" })).toBeNull();
  expect(screen.queryByRole("dialog", { name: /weekly-review/ })).toBeNull();
});

test("no modes, no Call button", async () => {
  await mount([]);
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole("button", { name: "Call" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
});

test("one mode: tapping Call opens the call screen, frames update it, End returns to idle", async () => {
  const audio = await mount([REVIEW_MODE]);
  const composer = document.querySelector("#composer-input");
  await goLive(audio, REVIEW_MODE);
  expect(audio.log).toEqual([
    "unlock",
    "start https://scenario.laika.test/api demo__review",
  ]);
  expect(screen.queryByRole("button", { name: "Call" })).toBeNull();

  audio.push(timer(512));
  audio.push({
    type: "transcript",
    speaker: "assistant",
    text: "How was your week?",
    final: false,
    atSec: 3,
  });
  audio.push({ type: "tool", id: "1", name: "find_tasks", status: "started" });
  audio.push({
    type: "transcript",
    speaker: "user",
    text: "Fine, thanks",
    final: true,
    atSec: 4,
  });
  await waitFor(() =>
    expect(headline()).toBe("Weekly review · 8:32 · Warm-up"),
  );
  // Laika's words and its tools rise; the user's own words stay out.
  const said = () =>
    [...bar().querySelectorAll(".call-screen__line")].map((p) => p.textContent);
  expect(said()).toEqual(["How was your week?", "find tasks…"]);
  expect(bar().querySelector("canvas")).toHaveAttribute("data-figure", "think");
  audio.push({ type: "tool", id: "1", name: "find_tasks", status: "done" });
  await waitFor(() =>
    expect(said()).toEqual(["How was your week?", "find tasks ✓"]),
  );
  expect(bar().querySelector("canvas")).toHaveAttribute(
    "data-figure",
    "listen",
  );
  audio.playback(true);
  await waitFor(() =>
    expect(bar().querySelector("canvas")).toHaveAttribute(
      "data-figure",
      "speak",
    ),
  );
  expect(bar().querySelector(".call-screen__time--warning")).toBeNull();

  audio.push(timer(90));
  await waitFor(() =>
    expect(
      bar().querySelector(".call-screen__time--warning"),
    ).toHaveTextContent("1:30"),
  );

  await press("Mute");
  await waitFor(() => expect(headline()).toContain("muted"));
  await press("Unmute");
  await press("More time");
  await waitFor(() =>
    expect(audio.log.slice(2)).toEqual(["mute true", "mute false", "extend"]),
  );

  // Minimized, the chat goes on during the call, in the composer that was
  // there before it, and a pill says how long is left.
  await press("Minimize call");
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull(),
  );
  expect(pill()).toHaveTextContent("📞 Weekly review · 1:30");
  expect(pill()).toHaveClass("call-pill--warning");
  expect(document.querySelector("#composer-input")).toBe(composer);
  await userEvent.type(composer!, "a note{Enter}");
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  await userEvent.click(pill()!);
  await waitFor(() => expect(headline()).toContain("Weekly review"));
  expect(pill()).toBeNull();

  await press("End");
  await waitFor(() => expect(headline()).toContain("ending…"));
  audio.push({ type: "ended", reason: "user", durationSec: 88 });
  audio.close();
  await callButton();
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
  expect(audio.log.at(-1)).toBe("released");
});

test("several modes: Call asks which; a mode that cannot be extended has no More time", async () => {
  const audio = await mount([REVIEW_MODE, QUICK_MODE]);
  await userEvent.click(await callButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Which call?"));
  await press("Cancel");
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull(),
  );
  expect(audio.log).toEqual([]);

  await userEvent.click(await callButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Which call?"));
  await press("Quick chat");
  await waitFor(() => expect(audio.log).toHaveLength(2));
  audio.push(startedFrame(QUICK_MODE));
  await screen.findByRole("button", { name: "Mute" });
  expect(within(bar()).queryByRole("button", { name: "More time" })).toBeNull();
});

test("a call that fails says why until it is dismissed", async () => {
  const audio = await mount([REVIEW_MODE]);
  await userEvent.click(await callButton());
  await waitFor(() => expect(audio.log).toHaveLength(2));
  audio.fail("Microphone access was denied.");
  await waitFor(() =>
    expect(bar()).toHaveTextContent("Microphone access was denied."),
  );
  await press("Dismiss");
  await callButton();
});

test("a phase shows by its title, and not at all in a mode without phases", async () => {
  const audio = await mount([QUICK_MODE]);
  await goLive(audio, QUICK_MODE);
  audio.push(timer(100));
  await waitFor(() => expect(headline()).toBe("Quick chat · 1:40"));
  expect(bar()).not.toHaveTextContent("opening");
});

test("a dropped call says Reconnecting… with the last time and only End, then goes on", async () => {
  const audio = await mount([REVIEW_MODE]);
  await goLive(audio, REVIEW_MODE);
  audio.push(timer(512));
  await waitFor(() => expect(bar()).toHaveTextContent("8:32"));
  audio.push({ type: "reconnecting" });
  await waitFor(() =>
    expect(headline()).toBe("Weekly review · 8:32 · Reconnecting… · Warm-up"),
  );
  expect(bar().querySelector("canvas")).toHaveAttribute("data-figure", "cloud");
  expect(within(bar()).queryByRole("button", { name: "Mute" })).toBeNull();
  audio.push({
    type: "resumed",
    callId: "call-1",
    elapsedSec: 100,
    remainingSec: 500,
    limitSec: 600,
    phase: "wins",
    muted: false,
  });
  await screen.findByRole("button", { name: "Mute" });
  expect(headline()).toBe("Weekly review · 8:20 · What went well");

  audio.push({ type: "reconnecting" });
  await waitFor(() => expect(headline()).toContain("Reconnecting…"));
  await press("End");
  await callButton();
  expect(audio.log).not.toContain("end");
});

test("a call that is gone says so in the server's words", async () => {
  const audio = await mount([REVIEW_MODE]);
  await goLive(audio, REVIEW_MODE);
  audio.push({ type: "reconnecting" });
  audio.push({
    type: "ended",
    reason: "dropped",
    durationSec: 40,
    message: "This call is over.",
  });
  await waitFor(() => expect(bar()).toHaveTextContent("This call is over."));
});

test("unmounting the app ends the call", async () => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!, {
    call: { modes: [REVIEW_MODE], audio: audio.service },
  });
  const { unmount } = mountWebApp();
  await goLive(audio, REVIEW_MODE);
  unmount();
  await waitFor(() => expect(audio.log.at(-1)).toBe("released"));
});

// ── An invitation to a call, in the chat ──────────────────────────────────

const mountInvite = async (
  modes: ReadonlyArray<CallModeView>,
): Promise<FakeCallAudio> => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(SCENARIOS_BY_ID["call-invite"]!, {
    call: { modes, audio: audio.service },
  });
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  return audio;
};

const card = (text: string) =>
  screen
    .findByText(text)
    .then((el) => el.closest(".bubble") ?? el.parentElement!);

test("an invitation is a card with 📞 and its title, and its buttons in the bar", async () => {
  const audio = await mountInvite([REVIEW_MODE]);
  const live = await card("Shall we do the weekly review now?");
  expect(live).toHaveTextContent("📞 Weekly review");
  // The one from history settled with nobody there, and started nothing.
  const old = await card("Time for the weekly review?");
  expect(old).toHaveTextContent("Missed: no answer");
  for (const name of ["Answer", "In 10 min", "Not now"]) {
    expect(await screen.findByRole("button", { name })).toBeInTheDocument();
  }
  expect(
    screen.getByRole("group", {
      name: "📞 Weekly review: Shall we do the weekly review now?",
    }),
  ).toBeInTheDocument();
  expect(audio.log).toEqual([]);
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
});

test("Answer sends the reply and starts the call in the invitation's mode", async () => {
  // The mode is not among this server's: it starts anyway, by id.
  const audio = await mountInvite([QUICK_MODE]);
  await userEvent.click(await screen.findByRole("button", { name: "Answer" }));
  // The call screen opens at once, not minimized.
  await waitFor(() => expect(headline()).toBe("Weekly review · connecting…"));
  expect(pill()).toBeNull();
  expect(audio.log).toEqual([
    "unlock",
    "start https://scenario.laika.test/api demo__review",
  ]);
  await waitFor(() =>
    expect(
      handle!.posted.some(
        (e) =>
          e.type === "MessageActionSelectedEvent" &&
          (e.data as { selected?: string; buttonId?: string }).buttonId ===
            "answer" &&
          (e.data as { selected?: string }).selected === "Answer",
      ),
    ).toBe(true),
  );
  // Answered: the card says so and the buttons are gone.
  expect(await card("Shall we do the weekly review now?")).toHaveTextContent(
    "📞 Answer",
  );
  expect(screen.queryByRole("button", { name: "In 10 min" })).toBeNull();
  audio.push(startedFrame(REVIEW_MODE));
  await screen.findByRole("button", { name: "Mute" });
});

test("the Call button steps aside while an invitation's options are up", async () => {
  await mountInvite([REVIEW_MODE]);
  await screen.findByRole("button", { name: "Answer" });
  expect(screen.queryByRole("button", { name: "Call" })).toBeNull();
});

test("Answer while a call is live starts no second call", async () => {
  // The call starts first (the Call button hides while the invitation's
  // options are up), then the invitation arrives.
  const audio = await mount([REVIEW_MODE, QUICK_MODE]);
  await userEvent.click(await callButton());
  await waitFor(() => expect(bar()).toHaveTextContent("Which call?"));
  await press(QUICK_MODE.title);
  await waitFor(() => expect(audio.log).toHaveLength(2));
  audio.push(startedFrame(QUICK_MODE));
  await screen.findByRole("button", { name: "Mute" });

  await press("Minimize call");
  const invite = SCENARIOS_BY_ID["call-invite"]!;
  const pushes =
    typeof invite.push === "function" ? invite.push() : (invite.push ?? []);
  for (const event of pushes) handle!.push(event);

  await userEvent.click(await screen.findByRole("button", { name: "Answer" }));
  await new Promise((r) => setTimeout(r, 30));
  expect(audio.log.filter((l) => l.startsWith("start"))).toEqual([
    `start https://scenario.laika.test/api ${QUICK_MODE.id}`,
  ]);
  expect(pill()).toHaveTextContent(QUICK_MODE.title);
});

test("Not now declines: the reply goes, no call starts", async () => {
  const audio = await mountInvite([REVIEW_MODE]);
  await userEvent.click(await screen.findByRole("button", { name: "Not now" }));
  expect(await card("Shall we do the weekly review now?")).toHaveTextContent(
    "✕ Not now",
  );
  expect(audio.log).toEqual([]);
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
});

// ── Invitations that came while the app was closed ────────────────────────

const mountReplayed = async (testClock = false): Promise<FakeCallAudio> => {
  const audio = makeFakeCallAudio();
  handle = await mountScenario(SCENARIOS_BY_ID["call-invite-replayed"]!, {
    call: { modes: [REVIEW_MODE], audio: audio.service },
    testClock,
  });
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  return audio;
};

test("replayed: the open one owns the bar, the others say how they ended, and nothing starts", async () => {
  const audio = await mountReplayed();
  expect(
    await screen.findByRole("group", {
      name: "📞 Weekly review: Shall we do the weekly review now?",
    }),
  ).toBeInTheDocument();
  expect(await card("Review before lunch?")).toHaveTextContent("📞 Answer");
  expect(await card("Review this morning?")).toHaveTextContent(
    "Missed: no answer",
  );
  const open = await card("Shall we do the weekly review now?");
  expect(open).not.toHaveTextContent("Missed");
  for (const name of ["Answer", "In 10 min", "Not now"]) {
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
  }
  await new Promise((r) => setTimeout(r, 50));
  expect(audio.log).toEqual([]);
  expect(handle!.posted).toHaveLength(0);
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
});

test("replayed: Answer on the open one sends the reply and starts the call", async () => {
  const audio = await mountReplayed();
  await userEvent.click(await screen.findByRole("button", { name: "Answer" }));
  await waitFor(() => expect(headline()).toBe("Weekly review · connecting…"));
  expect(audio.log).toEqual([
    "unlock",
    "start https://scenario.laika.test/api demo__review",
  ]);
  await waitFor(() =>
    expect(
      handle!.posted.some(
        (e) =>
          e.type === "MessageActionSelectedEvent" &&
          (e.data as { selected?: string; buttonId?: string }).buttonId ===
            "answer" &&
          (e.data as { selected?: string }).selected === "Answer",
      ),
    ).toBe(true),
  );
  expect(await card("Shall we do the weekly review now?")).toHaveTextContent(
    "📞 Answer",
  );
});

test("replayed: an open invitation is missed once its time is up", async () => {
  await mountReplayed(true);
  await screen.findByRole("button", { name: "Answer" });
  // It came 5 min ago with 30 min to answer: 25 min more and it is missed.
  // The machine's TestClock starts at 0, so bring it to now first.
  await handle!.advanceTime(Date.now() + 25 * 60_000 + 1000);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull(),
  );
  expect(await card("Shall we do the weekly review now?")).toHaveTextContent(
    "Missed: no answer",
  );
});

test("the Call button sits right of the composer in its row, and steps aside while it has the focus", async () => {
  await mount([REVIEW_MODE]);
  const button = await callButton();
  const row = button.closest(".chat__dock-row");
  expect(row).not.toBeNull();
  expect(row!.lastElementChild).toBe(button);
  expect(row!.querySelector(".composer")).not.toBeNull();
  expect(button).toHaveClass("chat__fab");
  await userEvent.click(screen.getByPlaceholderText("Type a message..."));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Call" })).toBeNull(),
  );
  await userEvent.keyboard("{Escape}");
  await callButton();
});
