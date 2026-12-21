// The browser half of a call against fake Web Audio, microphone and socket:
// what goes on the wire, how sound is scheduled, and that every way out frees
// everything. The worklet runs for real, on a fake AudioWorklet global.
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Effect, Fiber, Stream } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { CallServerFrame } from "@laika/shared/call";
import type { CallAudio } from "@laika/client/client-core/services/call-audio.service";
import { callSocketUrl, makeWebCallAudio } from "@/call/web-call-audio.layer";
import {
  REVIEW_MODE,
  startedFrame,
} from "@laika/client/client-core/call/call-audio.fake";

class FakeSource {
  buffer: { duration: number } | null = null;
  onended: (() => void) | null = null;
  startedAt = -1;
  stopped = false;
  connect() {}
  start(at: number) {
    this.startedAt = at;
  }
  stop() {
    this.stopped = true;
  }
}

let contexts: FakeAudioContext[] = [];
class FakeAudioContext {
  state = "running";
  currentTime = 1;
  destination = {};
  sources: FakeSource[] = [];
  audioWorklet = { addModule: async () => {} };
  constructor() {
    contexts.push(this);
  }
  resume = async () => {};
  close = async () => {
    this.state = "closed";
  };
  createBuffer(_channels: number, length: number, rate: number) {
    return {
      duration: length / rate,
      getChannelData: () => new Float32Array(length),
    };
  }
  createBufferSource() {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  createMediaStreamSource() {
    return { connect: () => {} };
  }
}

let worklets: FakeWorklet[] = [];
class FakeWorklet {
  port: { onmessage: ((e: { data: ArrayBuffer }) => void) | null } = {
    onmessage: null,
  };
  constructor() {
    worklets.push(this);
  }
}

let sockets: FakeSocket[] = [];
class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: Array<string | ArrayBuffer> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  frame(frame: CallServerFrame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const track = { stop: vi.fn() };
const lock = { released: false, release: vi.fn(async () => {}) };
const getUserMedia = vi.fn();

beforeEach(() => {
  contexts = [];
  worklets = [];
  sockets = [];
  track.stop.mockClear();
  lock.release.mockClear();
  getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({ getTracks: () => [track] });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeWorklet);
  vi.stubGlobal("WebSocket", FakeSocket);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: { request: vi.fn(async () => lock) },
  });
});
afterEach(() => vi.unstubAllGlobals());

const run = (audio: CallAudio["Service"]) => {
  const frames: string[] = [];
  const fiber = Effect.runFork(
    audio.start("/api", REVIEW_MODE.id).pipe(
      Stream.runForEach((f) => Effect.sync(() => void frames.push(f.type))),
      Effect.match({
        onFailure: (e) => `failed: ${e.reason}`,
        onSuccess: () => "closed",
      }),
    ),
  );
  const result = Effect.runPromise(Fiber.join(fiber)).catch(
    () => "interrupted",
  );
  return { frames, fiber, result };
};

const live = async () => {
  const audio = makeWebCallAudio();
  audio.unlock();
  const call = run(audio);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  socket.open();
  socket.frame(startedFrame(REVIEW_MODE));
  return { audio, socket, playback: contexts[0]!, ...call };
};

const expectReleased = () => {
  expect(track.stop).toHaveBeenCalled();
  expect(lock.release).toHaveBeenCalled();
  expect(contexts.map((c) => c.state)).toEqual(["closed", "closed"]);
  expect(sockets[0]!.readyState).toBe(3);
};

const text = (socket: FakeSocket) =>
  socket.sent.filter((s) => typeof s === "string").map((s) => JSON.parse(s));

test("the socket's URL follows the API base", () => {
  const page = "https://laika.test/";
  expect(callSocketUrl("/api", page)).toBe("wss://laika.test/api/call");
  expect(callSocketUrl("http://b.test:3000/api/", page)).toBe(
    "ws://b.test:3000/api/call",
  );
});

test("start goes first; the microphone is sent as binary, only once started and not while muted", async () => {
  const audio = makeWebCallAudio();
  const call = run(audio);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  const socket = sockets[0]!;
  const speak = () =>
    worklets[0]!.port.onmessage!({ data: new ArrayBuffer(3200) });
  socket.open();
  speak();
  expect(text(socket)).toEqual([{ type: "start", mode: REVIEW_MODE.id }]);
  expect(socket.sent).toHaveLength(1);
  socket.frame(startedFrame(REVIEW_MODE));
  speak();
  expect(socket.sent).toHaveLength(2);
  Effect.runSync(audio.mute(true));
  speak();
  Effect.runSync(audio.mute(false));
  speak();
  expect(socket.sent.filter((s) => typeof s !== "string")).toHaveLength(2);
  Effect.runSync(audio.extend);
  expect(text(socket).slice(1)).toEqual([
    { type: "mute", muted: true },
    { type: "mute", muted: false },
    { type: "extend" },
  ]);
  await Effect.runPromise(Fiber.interrupt(call.fiber));
});

test("chunks play back to back; an interruption stops all of them", async () => {
  const { socket, playback, fiber } = await live();
  for (let i = 0; i < 3; i++)
    socket.onmessage!({ data: new ArrayBuffer(4800) }); // 100 ms each
  const starts = playback.sources.map((s) => s.startedAt);
  expect(starts[0]).toBeCloseTo(1.03);
  expect(starts[1]! - starts[0]!).toBeCloseTo(0.1);
  expect(starts[2]! - starts[1]!).toBeCloseTo(0.1);
  socket.frame({ type: "interrupted" });
  expect(playback.sources.every((s) => s.stopped)).toBe(true);
  // What comes next starts now, not after the sound that was dropped.
  socket.onmessage!({ data: new ArrayBuffer(4800) });
  expect(playback.sources[3]!.startedAt).toBeCloseTo(1.03);
  await Effect.runPromise(Fiber.interrupt(fiber));
});

test("the server ends the call: the last audio plays, then everything is released", async () => {
  const { socket, playback, result, frames } = await live();
  socket.onmessage!({ data: new ArrayBuffer(4800) });
  socket.frame({ type: "ended", reason: "timer", durationSec: 600 });
  socket.drop();
  expect(track.stop).toHaveBeenCalled();
  expect(playback.state).toBe("running");
  playback.sources[0]!.onended!();
  expect(await result).toBe("closed");
  expect(frames).toEqual(["started", "ended"]);
  expectReleased();
  expect(text(socket)).not.toContainEqual({ type: "end" });
});

test("End asks once, goes quiet at once, and closes when the server does", async () => {
  const { audio, socket, playback, result } = await live();
  socket.onmessage!({ data: new ArrayBuffer(4800) });
  Effect.runSync(audio.end);
  expect(playback.sources[0]!.stopped).toBe(true);
  expect(track.stop).toHaveBeenCalled();
  socket.frame({ type: "ended", reason: "user", durationSec: 4 });
  expect(await result).toBe("closed");
  expect(text(socket).filter((f) => f.type === "end")).toHaveLength(1);
  expectReleased();
});

test("leaving the call or the page tells the server and releases everything", async () => {
  const left = await live();
  await Effect.runPromise(Fiber.interrupt(left.fiber));
  expect(text(left.socket).at(-1)).toEqual({ type: "end" });
  expectReleased();

  contexts = [];
  sockets = [];
  const hidden = await live();
  window.dispatchEvent(new Event("pagehide"));
  expect(await hidden.result).toBe("closed");
  expect(text(hidden.socket).at(-1)).toEqual({ type: "end" });
  expectReleased();
});

test("no server, or no permission, fails with the reason and releases everything", async () => {
  const unreachable = run(makeWebCallAudio());
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  sockets[0]!.drop();
  expect(await unreachable.result).toMatch(/could not reach the server/);
  expectReleased();

  contexts = [];
  getUserMedia.mockRejectedValue(new DOMException("no", "NotAllowedError"));
  expect(await run(makeWebCallAudio()).result).toMatch(/denied/);
  expect(contexts.map((c) => c.state)).toEqual(["closed"]);
  expect(sockets).toHaveLength(1);
});

test("hanging up while the permission prompt is open turns the microphone off again", async () => {
  let allow!: (stream: unknown) => void;
  getUserMedia.mockReturnValue(new Promise((r) => (allow = r)));
  const { fiber } = run(makeWebCallAudio());
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalled());
  await Effect.runPromise(Fiber.interrupt(fiber));
  allow({ getTracks: () => [track] });
  await vi.waitFor(() => expect(track.stop).toHaveBeenCalled());
  expect(sockets).toHaveLength(0);
});

// ── The worklet ───────────────────────────────────────────────────────────

const capture = (rate: number, seconds: number, hz: number): Int16Array[] => {
  const chunks: Int16Array[] = [];
  let Processor!: new (o: object) => {
    process(inputs: Float32Array[][]): boolean;
  };
  const source = readFileSync(
    path.resolve(__dirname, "../call/pcm-capture.worklet.js"),
    "utf8",
  );
  new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    source,
  )(
    class {
      port = {
        postMessage: (b: ArrayBuffer) => void chunks.push(new Int16Array(b)),
      };
    },
    (_name: string, processor: typeof Processor) => (Processor = processor),
    rate,
  );
  const node = new Processor({ processorOptions: { targetSampleRate: 16000 } });
  for (let at = 0; at < rate * seconds; at += 128) {
    const block = Float32Array.from(
      { length: 128 },
      (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * (at + i)) / rate),
    );
    node.process([[block]]);
  }
  return chunks;
};

test.each([48000, 44100, 24000, 16000, 8000])(
  "the worklet turns %i Hz into 100 ms chunks of 16 kHz without drift",
  (rate) => {
    const chunks = capture(rate, 2.05, 200);
    expect(chunks).toHaveLength(20);
    expect(chunks.every((c) => c.length === 1600)).toBe(true);
    const samples = chunks.flatMap((c) => [...c]);
    // A 200 Hz tone stays 200 Hz: 400 rising zero crossings in 2 s.
    const crossings = samples.filter(
      (s, i) => i > 0 && samples[i - 1]! < 0 && s >= 0,
    ).length;
    expect(Math.abs(crossings - 400)).toBeLessThanOrEqual(1);
    expect(Math.max(...samples) / 32767).toBeCloseTo(0.5, 1);
  },
);
