/**
 * Voice messages in the app machine: hold the microphone and it records
 * (one tick a second), let go and it uploads, then goes as a normal message
 * with its recording; under a second it is dropped, sliding away drops it,
 * a failed upload waits for Retry, a refused microphone leaves a note, and
 * five minutes send it on their own.
 *
 * Runs the real actor on the golden harness's fakes plus a scripted
 * recorder; the machine's timers run on fake `setTimeout`s.
 */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Layer } from "effect";

import {
  startAppActor,
  toChatModel,
  type AppActorHandle,
} from "../../app-machine";
import { messageToAppEvent } from "../app.events";
import { SCENARIOS_BY_ID } from "../../scenarios";
import { VoiceRecorder } from "../../services/voice-recorder.service";
import { makeFakeVoiceRecorder } from "../../services/voice-recorder.fake";
import { Fakes } from "./app.golden.harness";

const turn = () => new Promise<void>((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 30; i++) await turn();
};

let handle: AppActorHandle | null = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(async () => {
  handle?.stop();
  handle = null;
  await settle();
  vi.useRealTimers();
});

const boot = async (options: { available?: boolean } = {}) => {
  const fakes = new Fakes(SCENARIOS_BY_ID["empty"]!);
  const mic = makeFakeVoiceRecorder(options);
  handle = startAppActor(
    Layer.merge(fakes.layer(), VoiceRecorder.layer(mic.recorder)),
  );
  await settle();
  fakes.live()?.handlers.onOpen();
  await settle();
  const model = () => toChatModel(handle!.actor.getSnapshot());
  const send = async (tag: string, fields: Record<string, unknown> = {}) => {
    handle!.actor.send(messageToAppEvent({ _tag: tag, ...fields }) as never);
    await settle();
  };
  const seconds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      vi.advanceTimersByTime(1000);
      await settle();
    }
  };
  return { fakes, mic, model, send, seconds };
};

const posted = (fakes: Fakes) =>
  (fakes.posts as Array<Record<string, unknown>>).filter(
    (p) => p.kind === "message",
  );

test("a platform with a recorder has a microphone; without one, none", async () => {
  const yes = await boot();
  expect(yes.model().voiceAvailable).toBe(true);
  handle!.stop();
  const no = await boot({ available: false });
  expect(no.model().voiceAvailable).toBeUndefined();
  await no.send("PressedVoice");
  expect(no.mic.calls).toEqual([]);
});

test("hold, release: it uploads, then goes as a message with its recording", async () => {
  const { fakes, mic, model, send, seconds } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  expect(model().voiceRecording).toEqual({ id, phase: "recording", elapsedSec: 0 });
  await seconds(7);
  expect(model().voiceRecording!.elapsedSec).toBe(7);

  mic.durationMs = 7200;
  mic.uploads.push("move the gym to tomorrow");
  await send("ReleasedVoice");
  expect(model().voiceRecording).toBeNull();
  expect(mic.calls).toEqual([
    `start:${id}`,
    `stop:${id}`,
    `upload:${id}`,
    `discard:${id}`,
  ]);
  expect(mic.uploadedTo[0]).toMatch(/\/api$/);
  expect(model().voiceMessages).toEqual([]);
  const [message] = posted(fakes);
  expect(message).toMatchObject({
    messageId: id,
    content: "move the gym to tomorrow",
    attachments: [
      { kind: "audio", url: `/api/assets/${id}.webm`, durationMs: 7200 },
    ],
  });
  // The ticks stopped with the recording.
  await seconds(3);
  expect(model().voiceRecording).toBeNull();
});

test("the bubble shows at once while it uploads", async () => {
  const { fakes, mic, model, send } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  mic.uploads.push(null);
  await send("ReleasedVoice");
  expect(model().voiceMessages).toEqual([
    { id, durationMs: 3000, status: "uploading" },
  ]);
  expect(posted(fakes)).toEqual([]);
});

test("a recording under a second is dropped without a word", async () => {
  const { fakes, mic, model, send } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  mic.durationMs = 600;
  await send("ReleasedVoice");
  expect(mic.calls).toEqual([`start:${id}`, `stop:${id}`, `discard:${id}`]);
  expect(model().voiceMessages ?? []).toEqual([]);
  expect(model().voiceNotice ?? null).toBeNull();
  expect(posted(fakes)).toEqual([]);
});

test("sliding away drops it: nothing is uploaded", async () => {
  const { fakes, mic, model, send, seconds } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  await seconds(4);
  await send("CancelledVoice");
  expect(model().voiceRecording).toBeNull();
  expect(mic.calls).toEqual([`start:${id}`, `cancel:${id}`]);
  // The release that follows the slide does nothing.
  await send("ReleasedVoice");
  expect(mic.calls).toHaveLength(2);
  expect(posted(fakes)).toEqual([]);
});

test("a failed upload keeps the recording; Retry uploads it again", async () => {
  const { fakes, mic, model, send } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  mic.uploads.push(new Error("The server answered 502."), "second time lucky");
  await send("ReleasedVoice");
  expect(model().voiceMessages).toEqual([
    { id, durationMs: 3000, status: "failed", error: "The server answered 502." },
  ]);
  expect(mic.kept.has(id)).toBe(true);
  expect(posted(fakes)).toEqual([]);

  await send("RetriedVoiceMessage", { id });
  expect(mic.calls.filter((c) => c === `upload:${id}`)).toHaveLength(2);
  expect(model().voiceMessages).toEqual([]);
  expect(mic.kept.has(id)).toBe(false);
  expect(posted(fakes)[0]).toMatchObject({
    messageId: id,
    content: "second time lucky",
  });
  // A Retry on a message that is not failed does nothing.
  await send("RetriedVoiceMessage", { id });
  expect(mic.calls.filter((c) => c === `upload:${id}`)).toHaveLength(2);
});

test("a refused microphone leaves a note, and the next press tries again", async () => {
  const { mic, model, send } = await boot();
  mic.refuse = "Microphone access is off for Laika.";
  await send("PressedVoice");
  expect(model().voiceRecording).toBeNull();
  expect(model().voiceNotice).toBe("Microphone access is off for Laika.");
  mic.refuse = null;
  await send("PressedVoice");
  expect(model().voiceNotice).toBeNull();
  expect(model().voiceRecording?.phase).toBe("recording");
});

test("five minutes: it is sent on its own", async () => {
  const { fakes, mic, model, send } = await boot();
  await send("PressedVoice");
  const id = model().voiceRecording!.id;
  mic.durationMs = 300_000;
  vi.advanceTimersByTime(299_000);
  await settle();
  expect(model().voiceRecording?.phase).toBe("recording");
  vi.advanceTimersByTime(1000);
  await settle();
  expect(model().voiceRecording).toBeNull();
  expect(mic.calls).toContain(`upload:${id}`);
  expect(posted(fakes)[0]).toMatchObject({ messageId: id });
});

test("no microphone while typing", async () => {
  const { mic, send } = await boot();
  await send("ChangedDraft", { value: "hi" });
  await send("PressedVoice");
  expect(mic.calls).toEqual([]);
});
