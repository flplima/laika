/**
 * A scripted `CallAudio` for tests, shared by the machine's tests and the web
 * client's: the test plays the server's frames and reads what was asked.
 */

import { Cause, Effect, Queue, Stream } from "effect";
import type { CallModeView, CallServerFrame } from "@laika/shared/call";
import {
  CallAudioError,
  SILENT,
  type CallAudio,
  type CallLevels,
  type CallSessionFrame,
} from "../services/call-audio.service";

export const REVIEW_MODE: CallModeView = {
  id: "demo__review",
  plugin: "demo",
  title: "Weekly review",
  language: "en-US",
  durationSec: 600,
  maxExtendSec: 300,
  phases: [
    { id: "opening", title: "Warm-up" },
    { id: "wins", title: "What went well" },
  ],
};

export const QUICK_MODE: CallModeView = {
  id: "demo__quick",
  plugin: "demo",
  title: "Quick chat",
  language: "en-US",
  durationSec: 120,
  maxExtendSec: 0,
};

export const startedFrame = (mode: CallModeView): CallServerFrame => ({
  type: "started",
  callId: "call-1",
  resumeToken: "resume-token",
  mode,
  startedAt: 0,
  limitSec: mode.durationSec,
});

export interface FakeCallAudio {
  readonly service: CallAudio["Service"];
  /** Everything asked of it, in order: `unlock`, `start <base> <mode>`, … */
  readonly log: string[];
  /** Play a frame to the call in progress (`reconnecting`: its socket dropped). */
  readonly push: (frame: CallSessionFrame) => void;
  /** The socket closed and the last audio played. */
  readonly close: () => void;
  readonly fail: (reason: string) => void;
  /** Laika's audio started or stopped playing (a `playback` frame). */
  readonly playback: (playing: boolean) => void;
  /** What `levels()` reads from now on. */
  readonly setLevels: (levels: CallLevels) => void;
}

export const makeFakeCallAudio = (): FakeCallAudio => {
  const log: string[] = [];
  let queue: Queue.Queue<CallSessionFrame, CallAudioError | Cause.Done> | null =
    null;
  const open = () => {
    if (!queue) throw new Error("no call in progress");
    return queue;
  };
  const note = (line: string) => Effect.sync(() => void log.push(line));
  let levels: CallLevels = SILENT;
  return {
    log,
    playback: (playing) =>
      void Queue.offerUnsafe(open(), { type: "playback", playing }),
    setLevels: (next) => {
      levels = next;
    },
    push: (frame) => void Queue.offerUnsafe(open(), frame),
    close: () => void Queue.endUnsafe(open()),
    fail: (reason) =>
      void Queue.failCauseUnsafe(
        open(),
        Cause.fail(new CallAudioError({ reason })),
      ),
    service: {
      available: true,
      unlock: () => void log.push("unlock"),
      start: (baseUrl, modeId) =>
        Stream.callback<CallSessionFrame, CallAudioError>((q) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              log.push(`start ${baseUrl} ${modeId}`);
              queue = q;
            }),
            () =>
              Effect.sync(() => {
                log.push("released");
                queue = null;
              }),
          ),
        ),
      mute: (muted) => note(`mute ${muted}`),
      extend: note("extend"),
      end: note("end"),
      levels: () => (queue ? levels : SILENT),
    },
  };
};
