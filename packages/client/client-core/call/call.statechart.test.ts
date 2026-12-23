/**
 * The call machine on its real host, with a scripted `CallAudio` and server:
 * every state, the ways out of a call, and what it asks of the audio.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { CallModeView } from "@laika/shared/call";
import { compileJsonMachine } from "@laika/shared/statecharts/statechart.schema";

import { startCallHost } from "../call-machine";
import {
  CallAudio,
  unavailableCallAudio,
  type CallSessionFrame,
} from "../services/call-audio.service";
import { CallServer } from "../services/call-server.service";
import {
  makeFakeCallAudio,
  QUICK_MODE,
  REVIEW_MODE,
  startedFrame,
} from "./call-audio.fake";
import { callMachineSpec, callMachineVersion } from "./call.machine";

const settle = () => new Promise((r) => setTimeout(r, 10));

const setup = async (
  modes: ReadonlyArray<CallModeView> = [REVIEW_MODE, QUICK_MODE],
) => {
  const audio = makeFakeCallAudio();
  let base = "https://a.test/api";
  const clockScope = Effect.runSync(Scope.make());
  const clock = Effect.runSync(
    Layer.buildWithScope(TestClock.layer(), clockScope),
  );
  const host = startCallHost(
    Layer.mergeAll(
      CallAudio.layer(audio.service),
      Layer.succeed(CallServer, {
        apiBaseUrl: () => base,
        modes: Effect.succeed(modes),
      }),
      Layer.succeedContext(clock) as Layer.Layer<never>,
    ),
  );
  host.refreshModes();
  await settle();
  const send = async (_tag: string, fields: object = {}) => {
    host.send({ _tag, ...fields });
    await settle();
    return host.model();
  };
  return {
    audio,
    host,
    send,
    play: async (...frames: CallSessionFrame[]) => {
      for (const frame of frames) audio.push(frame);
      await settle();
      return host.model();
    },
    startLive: async () => {
      await send("SelectedCallMode", { modeId: REVIEW_MODE.id });
      audio.push(startedFrame(REVIEW_MODE));
      await settle();
    },
    moveServer: (to: string) => {
      base = to;
    },
    advance: async (ms: number) => {
      await Effect.runPromise(
        TestClock.adjust(ms).pipe(Effect.provideContext(clock)),
      );
      await settle();
    },
  };
};

test("callMachineSpec compiles, with a deterministic version", () => {
  assert.equal(compileJsonMachine(callMachineSpec).version, callMachineVersion);
});

test("idle → connecting → live → frames → ending → idle", async () => {
  const { audio, host, send, play, moveServer } = await setup();
  assert.equal(host.model().status, "idle");
  assert.equal(host.model().modes.length, 2);

  assert.equal((await send("ToggledCallPicker")).pickerOpen, true);
  const connecting = await send("SelectedCallMode", { modeId: REVIEW_MODE.id });
  assert.equal(connecting.status, "connecting");
  assert.equal(connecting.pickerOpen, false);
  // Unlocked during the tap, before the call starts, on the server in use.
  assert.deepEqual(audio.log, [
    "unlock",
    `start https://a.test/api ${REVIEW_MODE.id}`,
  ]);

  const live = await play(startedFrame(REVIEW_MODE));
  assert.equal(live.status, "live");
  assert.equal(live.callId, "call-1");
  assert.equal(live.remainingSec, null, "only the server's timer sets it");
  // The app moving to another server leaves the call where it is.
  moveServer("https://b.test/api");

  const busy = await play(
    { type: "timer", elapsedSec: 5, remainingSec: 595, limitSec: 600, phase: "opening" },
    { type: "transcript", speaker: "assistant", text: "How was", final: false, atSec: 5 },
    { type: "tool", id: "t1", name: "find_tasks", status: "started" },
    { type: "bookmark", category: "win", summary: "shipped" },
    { type: "error", message: "a tool is slow" },
    { type: "interrupted" },
  );
  assert.equal(busy.status, "live");
  assert.equal(busy.remainingSec, 595);
  assert.equal(busy.phase, "opening");
  assert.deepEqual(busy.tools, [{ id: "t1", name: "find_tasks" }]);
  assert.equal(busy.bookmarks, 1);
  assert.equal(busy.notice, "a tool is slow");
  assert.deepEqual(busy.turns, [
    { speaker: "assistant", text: "How was", final: true, atSec: 5 },
  ]);

  assert.equal((await send("ToggledCallMute")).muted, true);
  assert.equal((await send("ToggledCallMute")).muted, false);
  await send("ClickedExtendCall");
  assert.equal((await send("ClickedEndCall")).status, "ending");
  assert.deepEqual(audio.log.slice(2), [
    "mute true",
    "mute false",
    "extend",
    "end",
  ]);

  // Still ending until the last audio has played.
  const ended = await play({ type: "ended", reason: "user", durationSec: 9 });
  assert.equal(ended.status, "ending");
  audio.close();
  await settle();
  const idle = host.model();
  assert.equal(idle.status, "idle");
  assert.equal(idle.endReason, "user");
  assert.equal(idle.mode, null);
  assert.deepEqual(idle.turns, []);
  assert.equal(audio.log.at(-1), "released");
  assert.equal(audio.log.filter((l) => l.startsWith("start")).length, 1);
  host.stop();
});

test("the server's timer ends the call: ending, then idle, without asking to end", async () => {
  const { audio, host, startLive, play } = await setup();
  await startLive();
  const model = await play({ type: "ended", reason: "timer", durationSec: 600 });
  assert.equal(model.status, "ending");
  audio.close();
  await settle();
  assert.equal(host.model().status, "idle");
  assert.equal(host.model().endReason, "timer");
  assert.ok(!audio.log.includes("end"));
  host.stop();
});

test("the microphone or the server fails: failed with the reason, idle once dismissed", async () => {
  const { audio, host, send } = await setup();
  await send("SelectedCallMode", { modeId: REVIEW_MODE.id });
  audio.fail("Microphone access was denied.");
  await settle();
  assert.equal(host.model().status, "failed");
  assert.equal(host.model().failure, "Microphone access was denied.");
  assert.equal((await send("DismissedCallFailure")).status, "idle");
  assert.equal(host.model().failure, null);
  // And another call can start.
  assert.equal(
    (await send("SelectedCallMode", { modeId: QUICK_MODE.id })).status,
    "connecting",
  );
  host.stop();
});

test("a socket that closes without `ended`, or an `ended` with an error, fails", async () => {
  const dropped = await setup();
  await dropped.startLive();
  dropped.audio.close();
  await settle();
  assert.equal(dropped.host.model().status, "failed");
  assert.equal(dropped.host.model().endReason, "dropped");
  dropped.host.stop();

  const broken = await setup();
  await broken.startLive();
  const model = await broken.play(
    { type: "error", message: "model unavailable" },
    { type: "ended", reason: "error", durationSec: 3 },
  );
  assert.equal(model.status, "failed");
  assert.equal(model.failure, "model unavailable");
  assert.equal(broken.audio.log.at(-1), "released");
  broken.host.stop();
});

const drop: CallSessionFrame = { type: "reconnecting" };
const resumed: CallSessionFrame = {
  type: "resumed",
  callId: "call-1",
  elapsedSec: 20,
  remainingSec: 580,
  limitSec: 600,
  phase: "wins",
  muted: false,
};

test("a drop: reconnecting with the last known time, resumed, live again on the same session", async () => {
  const { audio, host, send, play, startLive } = await setup();
  await startLive();
  await play({ type: "timer", elapsedSec: 10, remainingSec: 590, limitSec: 600, phase: "opening" });
  const down = await play(drop);
  assert.equal(down.status, "reconnecting");
  assert.equal(down.remainingSec, 590);
  assert.equal((await send("ToggledCallMute")).muted, false);

  const back = await play(resumed);
  assert.equal(back.status, "live");
  assert.equal(back.remainingSec, 580);
  assert.equal(back.phase, "wins");
  assert.equal((await play(drop)).status, "reconnecting");
  assert.equal((await play(resumed)).status, "live");
  assert.equal(audio.log.filter((l) => l.startsWith("start")).length, 1);
  assert.ok(!audio.log.includes("released"));
  assert.ok(!JSON.stringify(host.model()).includes("resume-token"));
  host.stop();
});

test("a drop the session gives up on fails, whatever the server complained about before", async () => {
  const { audio, host, play, startLive } = await setup();
  await startLive();
  await play({ type: "error", message: "a tool is slow" }, drop);
  audio.fail("The connection dropped.");
  await settle();
  assert.equal(host.model().status, "failed");
  assert.equal(host.model().failure, "The connection dropped.");
  assert.equal(host.model().endReason, "dropped");
  host.stop();
});

test("End while reconnecting gives up locally, without asking the server", async () => {
  const { audio, host, send, play, startLive } = await setup();
  await startLive();
  await play(drop);
  assert.equal((await send("ClickedEndCall")).status, "idle");
  assert.equal(audio.log.at(-1), "released");
  assert.ok(!audio.log.includes("end"));
  host.stop();
});

test("a resume answered with `ended` fails with its message, whatever the reason", async () => {
  for (const reason of ["dropped", "user", "timer"] as const) {
    const { host, play, startLive } = await setup();
    await startLive();
    const model = await play(drop, {
      type: "ended",
      reason,
      durationSec: 40,
      message: "This call is over.",
    });
    assert.equal(model.status, "failed");
    assert.equal(model.failure, "This call is over.");
    assert.equal(model.endReason, reason);
    host.stop();
  }
});

test("a message on a normal end shows while the last audio plays", async () => {
  const { host, play, startLive } = await setup();
  await startLive();
  const model = await play({ type: "ended", reason: "cap", durationSec: 700, message: "Out of time." });
  assert.equal(model.status, "ending");
  assert.equal(model.notice, "Out of time.");
  host.stop();
});

test("End while connecting hangs up at once and releases the audio", async () => {
  const { audio, host, send } = await setup();
  await send("SelectedCallMode", { modeId: REVIEW_MODE.id });
  assert.equal((await send("ClickedEndCall")).status, "idle");
  assert.equal(audio.log.at(-1), "released");
  host.stop();
});

test("a server that never answers End does not hold the call open", async () => {
  const { audio, host, send, startLive, advance } = await setup();
  await startLive();
  assert.equal((await send("ClickedEndCall")).status, "ending");
  await advance(11_000);
  assert.equal(host.model().status, "ending");
  await advance(1_000);
  assert.equal(host.model().status, "idle");
  assert.equal(audio.log.at(-1), "released");
  host.stop();
});

test("an unknown mode starts nothing, and unlocks nothing", async () => {
  const { audio, host, send } = await setup();
  assert.equal((await send("SelectedCallMode", { modeId: "x" })).status, "idle");
  assert.deepEqual(audio.log, []);
  host.stop();
});

test("stopping the host releases a call in progress", async () => {
  const { audio, host, startLive } = await setup();
  await startLive();
  host.stop();
  await settle();
  assert.equal(audio.log.at(-1), "released");
});

test("a platform without calls never asks for modes", async () => {
  let asked = 0;
  const host = startCallHost(
    Layer.mergeAll(
      CallAudio.layer(unavailableCallAudio),
      Layer.succeed(CallServer, {
        apiBaseUrl: () => "/api",
        modes: Effect.sync(() => {
          asked++;
          return [REVIEW_MODE];
        }),
      }),
    ),
  );
  host.refreshModes();
  await settle();
  assert.equal(asked, 0);
  assert.deepEqual(host.model().modes, []);
  host.stop();
});

test("an answered invitation starts a call in its mode, even one not listed", async () => {
  const { audio, host, send } = await setup();
  const known = await send("AnsweredCallInvite", {
    modeId: REVIEW_MODE.id,
    title: "ignored: the mode is known",
  });
  assert.equal(known.status, "connecting");
  assert.equal(known.mode?.title, REVIEW_MODE.title);
  assert.deepEqual(audio.log.slice(0, 2), [
    "unlock",
    `start https://a.test/api ${REVIEW_MODE.id}`,
  ]);
  await send("ClickedEndCall");
  assert.equal(host.model().status, "idle");

  const other = await send("AnsweredCallInvite", {
    modeId: "elsewhere__standup",
    title: "Stand-up",
  });
  assert.equal(other.status, "connecting");
  assert.equal(other.mode?.id, "elsewhere__standup");
  assert.equal(other.mode?.title, "Stand-up");
  assert.ok(audio.log.includes("start https://a.test/api elsewhere__standup"));
});

test("an invitation answered in a call starts nothing new", async () => {
  const { audio, host, send, startLive } = await setup();
  await startLive();
  const starts = audio.log.filter((l) => l.startsWith("start")).length;
  const model = await send("AnsweredCallInvite", {
    modeId: QUICK_MODE.id,
    title: QUICK_MODE.title,
  });
  assert.equal(model.status, "live");
  assert.equal(model.mode?.id, REVIEW_MODE.id);
  assert.equal(audio.log.filter((l) => l.startsWith("start")).length, starts);
  assert.equal(host.model().callId !== null, true);
});

test("an invitation answered where calls are unavailable fails with the reason", async () => {
  const host = startCallHost(
    Layer.mergeAll(
      CallAudio.layer(unavailableCallAudio),
      Layer.succeed(CallServer, {
        apiBaseUrl: () => "https://a.test/api",
        modes: Effect.succeed([]),
      }),
    ),
  );
  host.send({ _tag: "AnsweredCallInvite", modeId: "demo__review", title: "Review" });
  await settle();
  assert.equal(host.model().status, "failed");
  assert.equal(host.model().failure, "Calls aren't available on this device yet.");
  host.stop();
});

test("the voice: listening, speaking while Laika's audio plays, thinking while a tool runs", async () => {
  const { audio, host, play, startLive } = await setup();
  await startLive();
  assert.equal(host.model().voice, "listening");

  audio.playback(true);
  assert.equal((await play()).voice, "speaking");
  const thinking = await play({
    type: "tool",
    id: "t1",
    name: "todoist__find_tasks",
    status: "started",
  });
  assert.equal(thinking.voice, "thinking", "a tool wins over audio");
  assert.equal(
    (await play({ type: "tool", id: "t1", name: "todoist__find_tasks", status: "done" }))
      .voice,
    "speaking",
  );
  audio.playback(false);
  assert.equal((await play()).voice, "listening");

  // A drop stops what was playing.
  audio.playback(true);
  await play();
  const dropped = await play({ type: "reconnecting" });
  assert.equal(dropped.assistantSpeaking, false);
  assert.equal(dropped.voice, "listening");
});

test("the levels are read from the audio, never through the machine", async () => {
  const { audio, host, startLive } = await setup();
  assert.deepEqual(host.levels(), { mic: 0, laika: 0 });
  await startLive();
  const before = host.actor.getSnapshot();
  audio.setLevels({ mic: 0.4, laika: 0.7 });
  assert.deepEqual(host.levels(), { mic: 0.4, laika: 0.7 });
  assert.equal(host.actor.getSnapshot(), before, "no new snapshot");
});

test("minimize hides the screen while the call goes on; the pill brings it back", async () => {
  const { audio, send, play, startLive } = await setup();
  await startLive();
  const minimized = await send("MinimizedCall");
  assert.equal(minimized.status, "live");
  assert.equal(minimized.minimized, true);
  assert.equal((await play({ type: "interrupted" })).minimized, true);
  assert.equal((await send("RestoredCall")).minimized, false);

  // A call that fails while minimized says so on the screen.
  await send("MinimizedCall");
  audio.fail("The call lost its audio.");
  const failed = await play();
  assert.equal(failed.status, "failed");
  assert.equal(failed.minimized, false);

  // The next call opens on its screen, whatever the last one was.
  await send("DismissedCallFailure");
  await startLive();
  await send("MinimizedCall");
  await send("ClickedEndCall");
  await play({ type: "ended", reason: "user", durationSec: 3 });
  audio.close();
  await settle();
  const again = await send("SelectedCallMode", { modeId: REVIEW_MODE.id });
  assert.equal(again.status, "connecting");
  assert.equal(again.minimized, false);
});

test("the screen's lines: only Laika's turns and its tools, growing in place", async () => {
  const { play, startLive } = await setup();
  await startLive();
  const model = await play(
    { type: "transcript", speaker: "assistant", text: "How did", final: false, atSec: 1 },
    { type: "transcript", speaker: "user", text: "fine", final: true, atSec: 2 },
    { type: "transcript", speaker: "assistant", text: "How did it go?", final: true, atSec: 3 },
    { type: "tool", id: "t1", name: "todoist__find_tasks", status: "started" },
    { type: "transcript", speaker: "assistant", text: "Nine", final: false, atSec: 4 },
    { type: "tool", id: "t1", name: "todoist__find_tasks", status: "done" },
  );
  assert.deepEqual(model.lines, [
    { kind: "said", key: "said-0", text: "How did it go?", final: true },
    { kind: "tool", key: "tool-t1", name: "todoist__find_tasks", status: "done" },
    { kind: "said", key: "said-1", text: "Nine", final: false },
  ]);
});
