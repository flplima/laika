/**
 * The call machine on its real host, with a scripted `CallAudio` and server:
 * every state, the ways out of a call, and what it asks of the audio.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import type { CallModeView, CallServerFrame } from "@laika/shared/call";
import { compileJsonMachine } from "@laika/shared/statecharts/statechart.schema";

import { startCallHost } from "../call-machine";
import { CallAudio, unavailableCallAudio } from "../services/call-audio.service";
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
    play: async (...frames: CallServerFrame[]) => {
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
