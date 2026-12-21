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
import { SCENARIOS_BY_ID } from "@laika/client/client-core/scenarios";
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

const callButton = () => screen.findByRole("button", { name: "📞 Call" });
const bar = () => screen.getByRole("region", { name: "Voice call" });
const press = (name: string) =>
  userEvent.click(within(bar()).getByRole("button", { name }));

const timer = (remainingSec: number): CallServerFrame => ({
  type: "timer",
  elapsedSec: 0,
  remainingSec,
  limitSec: 600,
  phase: "opening",
});

const goLive = async (audio: FakeCallAudio, mode: CallModeView) => {
  await userEvent.click(await callButton());
  await waitFor(() => expect(bar()).toHaveTextContent("connecting…"));
  audio.push(startedFrame(mode));
  await within(bar()).findByRole("button", { name: "Mute" });
};

test("no modes, no Call button", async () => {
  await mount([]);
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByRole("button", { name: "📞 Call" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Voice call" })).toBeNull();
});

test("one mode: tapping Call starts it, frames update the bar, End returns to idle", async () => {
  const audio = await mount([REVIEW_MODE]);
  const composer = document.querySelector("#composer-input");
  await goLive(audio, REVIEW_MODE);
  expect(audio.log).toEqual([
    "unlock",
    "start https://scenario.laika.test/api demo__review",
  ]);
  expect(screen.queryByRole("button", { name: "📞 Call" })).toBeNull();

  audio.push(timer(512));
  audio.push({
    type: "transcript",
    speaker: "assistant",
    text: "How was your week?",
    final: false,
    atSec: 3,
  });
  audio.push({ type: "tool", id: "1", name: "find_tasks", status: "started" });
  await waitFor(() =>
    expect(bar()).toHaveTextContent("Weekly review · 8:32 · Warm-up"),
  );
  expect(bar()).toHaveTextContent("Laika: How was your week?");
  expect(bar()).toHaveTextContent("using find_tasks…");
  expect(bar().querySelector(".thread-note--warning")).toBeNull();

  audio.push(timer(90));
  await waitFor(() =>
    expect(bar().querySelector(".thread-note--warning")).toHaveTextContent(
      "1:30",
    ),
  );

  await press("Mute");
  await waitFor(() => expect(bar()).toHaveTextContent("muted"));
  await press("Unmute");
  await press("More time");
  await waitFor(() =>
    expect(audio.log.slice(2)).toEqual(["mute true", "mute false", "extend"]),
  );

  // Chat goes on during the call, in the composer that was there before it.
  expect(document.querySelector("#composer-input")).toBe(composer);
  await userEvent.type(composer!, "a note{Enter}");
  await waitFor(() => expect(handle!.posted).toHaveLength(1));

  await press("End");
  await waitFor(() => expect(bar()).toHaveTextContent("ending…"));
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
  await within(bar()).findByRole("button", { name: "Mute" });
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
  await waitFor(() => expect(bar()).toHaveTextContent("Quick chat · 1:40"));
  expect(bar()).not.toHaveTextContent("opening");
});

test("a dropped call says Reconnecting… with the last time and only End, then goes on", async () => {
  const audio = await mount([REVIEW_MODE]);
  await goLive(audio, REVIEW_MODE);
  audio.push(timer(512));
  await waitFor(() => expect(bar()).toHaveTextContent("8:32"));
  audio.push({ type: "reconnecting" });
  await waitFor(() =>
    expect(bar()).toHaveTextContent("Weekly review · Reconnecting… · 8:32"),
  );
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
  await within(bar()).findByRole("button", { name: "Mute" });
  expect(bar()).toHaveTextContent("Weekly review · 8:20 · What went well");

  audio.push({ type: "reconnecting" });
  await waitFor(() => expect(bar()).toHaveTextContent("Reconnecting…"));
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
