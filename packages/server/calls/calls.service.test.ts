/**
 * The call session on a test clock, with a voice model the test plays itself.
 * The whole thing over a real socket is in calls.socket.test.ts.
 */
import { CALL_RESUME_GRACE_SEC, type CallServerFrame } from "@laika/shared/call";
import { Deferred, Effect, Layer, PubSub, Queue, Stream } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { Assets } from "../core/assets.service";
import { RealtimeVoice, type RealtimeVoiceEvent } from "../core/realtime-voice.service";
import { Thinking } from "../core/thinking.service";
import { Events } from "../events/events.service";
import type { CallMode, EndedCall } from "../plugins/plugins.call";
import { SkillRegistry } from "../plugins/plugins.registry";
import { RealtimeVoiceError } from "../runtime/runtime.errors";
import { ThreadsHandle, type ThreadsApi } from "../threads/threads.handle";
import { Calls, type CallConnection } from "./calls.service";

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
});

interface Desk {
  /** A new client: its connection, the frames it got, whether it was hung up on. */
  readonly dial: () => { on: CallConnection; frames: CallServerFrame[]; closed: () => boolean; audio: Uint8Array[] };
  readonly model: (...events: RealtimeVoiceEvent[]) => Effect.Effect<void>;
  readonly pass: (sec: number) => Effect.Effect<void>;
  readonly toModel: string[];
  readonly log: Array<{ type: string; data: any }>;
  readonly ended: EndedCall[];
  /** What the call asked of Threads: `start <mode> <title>`, `end <id> <outcome>`. */
  readonly threadLog: string[];
  /** An event on the local bus, as another part of the server would emit it. */
  readonly publish: (event: { type: string; data: unknown }) => Effect.Effect<void>;
}

const withCalls = (
  mode: Partial<CallMode>,
  body: (desk: Desk) => Effect.Effect<void>,
  opts: { voiceFails?: boolean } = {},
) => {
  const toModel: string[] = [];
  const log: Desk["log"] = [];
  const ended: EndedCall[] = [];
  const threadLog: string[] = [];
  const bus = Effect.runSync(PubSub.unbounded<any>());
  const fakeThreads = {
    startCall: (o: { mode: string; title: string }) =>
      Effect.sync(() => (threadLog.push(`start ${o.mode} ${o.title}`), { threadId: "th1" })),
    endCall: (id: string, outcome: { ok: boolean; answer?: string; error?: string }) =>
      Effect.sync(() => void threadLog.push(`end ${id} ${outcome.ok ? outcome.answer : `failed: ${outcome.error}`}`)),
  } as unknown as ThreadsApi;
  const speech = Effect.runSync(Queue.unbounded<RealtimeVoiceEvent>());
  const note = (kind: string) => (x: any) =>
    Effect.sync(() => void toModel.push(`${kind}:${typeof x === "string" ? x : (x.name ?? x.length)}`));
  const full: CallMode = {
    id: "t",
    title: "T",
    language: "en-US",
    durationSec: 60,
    briefing: async () => ({ system: "s" }),
    onEnded: async (c) => void ended.push(c),
    ...mode,
  };
  const layer = Calls.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SkillRegistry)({
          callModes: [{ id: "p__t", plugin: "p", mode: full }],
          pluginTools: [],
          buildBaseContext: () => ({}),
        } as any),
        Layer.succeed(RealtimeVoice)({
          id: "test",
          open: () =>
            opts.voiceFails
              ? Effect.fail(new RealtimeVoiceError({ message: "no" }))
              : Effect.succeed({
                  events: Stream.fromQueue(speech),
                  sendAudio: note("audio"),
                  pauseAudio: note("pause")(""),
                  sendNote: note("note"),
                  interrupt: note("interrupt"),
                  sendText: note("text"),
                  sendToolResult: note("tool"),
                  close: Effect.void,
                }),
        }),
        Layer.succeed(Events)({
          emit: (e: any) =>
            Effect.sync(() => (log.push(e), { id: `e${log.length}`, ...e })).pipe(
              Effect.tap((ev) => PubSub.publish(bus, ev)),
            ),
          subscribeQueue: PubSub.subscribe(bus),
        } as any),
        Layer.effect(ThreadsHandle)(
          Effect.gen(function* () {
            const ready = yield* Deferred.make<ThreadsApi>();
            yield* Deferred.succeed(ready, fakeThreads);
            return { ready };
          }),
        ),
        Layer.succeed(Assets)({
          store: () => Effect.succeed({ url: "/api/assets/abc.json" }),
        } as any),
        Layer.succeed(Thinking)({ clear: () => Effect.void } as any),
      ),
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const calls = yield* Calls;
      yield* body({
        dial: () => {
          const frames: CallServerFrame[] = [];
          const audio: Uint8Array[] = [];
          let closed = false;
          const on = calls.connect({
            send: (f) => Effect.sync(() => void frames.push(f)),
            sendAudio: (a) => Effect.sync(() => void audio.push(a)),
            close: Effect.sync(() => void (closed = true)),
          });
          return { on, frames, audio, closed: () => closed };
        },
        model: (...events) => Queue.offerAll(speech, events).pipe(Effect.andThen(settle)),
        pass: (sec) =>
          Effect.gen(function* () {
            for (let i = 0; i < sec; i++) {
              yield* TestClock.adjust(1000);
              yield* settle;
            }
          }),
        toModel,
        log,
        ended,
        threadLog,
        publish: (e) => Effect.asVoid(PubSub.publish(bus, { id: "x", ...e })).pipe(Effect.andThen(settle)),
      });
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())) as Effect.Effect<void>,
  );
};

const START = JSON.stringify({ type: "start", mode: "p__t" });
const begin = (desk: Desk) =>
  Effect.gen(function* () {
    const client = desk.dial();
    yield* client.on.text(START);
    yield* settle;
    expect(client.frames[0]?.type).toBe("started");
    return client;
  });
type Started = Extract<CallServerFrame, { type: "started" }>;
/** A new socket whose first frame asks for `call` back. */
const takeBack = (desk: Desk, call: { frames: CallServerFrame[] }, wrong: { callId?: string; token?: string } = {}) =>
  Effect.gen(function* () {
    const { callId, resumeToken } = call.frames[0] as Started;
    const client = desk.dial();
    yield* client.on.text(JSON.stringify({ type: "resume", callId, token: resumeToken, ...wrong }));
    yield* settle;
    return client;
  });
const refusal = { type: "ended", reason: "dropped", durationSec: 0, message: expect.stringMatching(/^That call/) };
const last = (frames: CallServerFrame[]) => frames[frames.length - 1];
const audio = (sec: number): RealtimeVoiceEvent => ({ type: "audio", pcm: new Uint8Array(48_000 * sec) });

describe("Calls", () => {
  it("ends at the limit when the model is quiet", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(59);
        expect(last(c.frames)).toMatchObject({ type: "timer", elapsedSec: 59, remainingSec: 1 });
        // One timer frame a second, none skipped or repeated.
        expect(c.frames.flatMap((f) => (f.type === "timer" ? [f.elapsedSec] : []))).toEqual(
          Array.from({ length: 60 }, (_, i) => i),
        );
        yield* desk.pass(1);
        expect(last(c.frames)).toEqual({ type: "ended", reason: "timer", durationSec: 60 });
        expect(c.closed()).toBe(true);
        expect(desk.log.map((e) => e.type)).toEqual(["call_started", "call_ended"]);
      }),
    ));

  it("lets the model finish its turn, and its audio play, past the limit", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(58);
        yield* desk.model(audio(5));
        yield* desk.pass(3);
        yield* desk.model({ type: "turn_complete" });
        expect(c.closed()).toBe(false); // 61 s, and 2 s of speech still to play
        yield* desk.pass(2);
        expect(last(c.frames)).toEqual({ type: "ended", reason: "timer", durationSec: 63 });
      }),
    ));

  it("caps a model that never stops", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.model(audio(1));
        yield* desk.pass(94);
        expect(c.closed()).toBe(false);
        yield* desk.pass(1);
        expect(last(c.frames)).toEqual({ type: "ended", reason: "cap", durationSec: 95 });
      }),
    ));

  it("greets with the opening phase, nudges at the next, and extends up to the maximum", () =>
    withCalls(
      { durationSec: 200, maxExtendSec: 120, phases: [{ id: "a", at: 0, nudge: "First." }, { id: "b", at: 0.5, nudge: "Second." }] },
      (desk) =>
        Effect.gen(function* () {
          const c = yield* begin(desk);
          expect(desk.toModel[0]).toMatch(/^text:\[CALL CONNECTED\].* First\.$/);
          yield* desk.pass(100);
          expect(desk.toModel.at(-1)).toMatch(/^note:.* Second\.$/);
          expect(last(c.frames)).toMatchObject({ type: "timer", phase: "b" });
          yield* c.on.text('{"type":"extend"}');
          yield* c.on.text('{"type":"extend"}');
          yield* settle;
          expect(last(c.frames)).toMatchObject({ type: "timer", limitSec: 320, remainingSec: 220 });
          expect(desk.toModel.filter((t) => t.includes("added time"))).toHaveLength(1);
        }),
    ));

  it("a dropped client still gets its call logged and handed to onEnded", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(4);
        yield* desk.model({ type: "transcript", speaker: "user", text: "wait" });
        yield* c.on.gone;
        yield* settle;
        const frames = c.frames.length;
        yield* desk.pass(CALL_RESUME_GRACE_SEC - 1);
        expect(desk.ended).toEqual([]);
        yield* desk.pass(1);
        expect(c.frames).toHaveLength(frames);
        expect(desk.ended).toMatchObject([
          { reason: "dropped", durationSec: 4, transcript: [{ speaker: "user", text: "wait", atSec: 4 }] },
        ]);
        expect(desk.log.map((e) => e.data.title)).toEqual(["T", "T"]);
        expect(desk.log[1]!.data).toMatchObject({ reason: "dropped", durationSec: 4, transcriptAssetId: "abc.json" });
        const late = yield* takeBack(desk, c);
        expect(late.frames).toEqual([refusal]);
        expect(late.closed()).toBe(true);
      }),
    ));

  it("hands the call to a socket that resumes it within the grace", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(4);
        yield* desk.model(audio(1));
        yield* c.on.gone;
        yield* settle;
        expect(desk.toModel.slice(-2)).toEqual(["pause:", expect.stringMatching(/^interrupt:\[LINE DROPPED\]/)]);

        yield* desk.pass(5);
        const told = desk.toModel.length;
        yield* desk.model(audio(1), { type: "tool_call", id: "1", name: "bookmark_insight", args: { category: "idea", summary: "x" } });
        yield* desk.model({ type: "tool_call", id: "2", name: "nope", args: {} });
        expect(desk.toModel).toHaveLength(told); // no answer to speak to nobody

        const back = yield* takeBack(desk, c);
        const { callId } = c.frames[0] as Started;
        expect(back.frames[0]).toEqual({
          type: "resumed", callId, elapsedSec: 9, remainingSec: 51, limitSec: 60, phase: null, muted: false,
        });
        expect(back.frames).toContainEqual({ type: "tool", id: "1", name: "bookmark_insight", status: "done" });
        expect(back.frames).toContainEqual({ type: "bookmark", category: "idea", summary: "x" });
        expect(desk.toModel.slice(told)).toEqual([
          expect.stringMatching(/^note:\[LINE BACK\]/), "tool:bookmark_insight", "tool:nope",
        ]);
        expect([c.audio.length, back.audio.length]).toEqual([1, 0]);

        yield* desk.model(audio(1), { type: "turn_complete" });
        yield* back.on.audio(new Uint8Array(4));
        yield* desk.pass(1);
        expect(back.audio).toHaveLength(1);
        expect(desk.toModel.at(-1)).toBe("audio:4");
        expect(last(back.frames)).toMatchObject({ type: "timer", elapsedSec: 10 });
        // The first drop's wait is over by now, and means nothing any more.
        yield* desk.pass(CALL_RESUME_GRACE_SEC);
        expect(back.closed()).toBe(false);
        yield* back.on.text('{"type":"end"}');
        yield* settle;
        expect(last(back.frames)).toEqual({ type: "ended", reason: "user", durationSec: 40 });
        expect(desk.log.map((e) => e.type)).toEqual(["call_started", "call_ended"]);
      }),
    ));

  it("waits the whole grace again after a second drop, and keeps the mute", () =>
    withCalls({ durationSec: 200 }, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* c.on.text('{"type":"mute","muted":true}');
        yield* c.on.gone;
        yield* desk.pass(20);
        const second = yield* takeBack(desk, c);
        expect(second.frames[0]).toMatchObject({ type: "resumed", muted: true });
        yield* second.on.audio(new Uint8Array(4));
        yield* second.on.gone;
        yield* desk.pass(CALL_RESUME_GRACE_SEC - 1);
        expect(desk.ended).toEqual([]);
        yield* desk.pass(1);
        expect(desk.ended).toMatchObject([{ reason: "dropped", durationSec: 20 }]);
        expect(desk.toModel.filter((t) => t.startsWith("audio") || t.startsWith("pause"))).toEqual(["pause:"]);
      }),
    ));

  it("lets a valid resume take over a socket that still looks open", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const old = yield* begin(desk);
        yield* desk.pass(2);
        const next = yield* takeBack(desk, old);
        expect(old.closed()).toBe(true);
        expect(old.frames.some((f) => f.type === "ended")).toBe(false);
        expect(next.frames[0]).toMatchObject({ type: "resumed", elapsedSec: 2 });
        const told = desk.toModel.length;
        yield* old.on.audio(new Uint8Array(4));
        yield* old.on.text('{"type":"end"}');
        yield* old.on.gone;
        yield* desk.pass(CALL_RESUME_GRACE_SEC + 1);
        expect(desk.toModel.slice(told).filter((t) => !t.includes("[TIMER"))).toEqual([]);
        expect(last(next.frames)).toMatchObject({ type: "timer", elapsedSec: 33 });
        expect(next.closed()).toBe(false);
      }),
    ));

  it("refuses a wrong token or call id, and leaves the call alone", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        for (const wrong of [{ token: "nope" }, { callId: "nope" }]) {
          const thief = yield* takeBack(desk, c, wrong);
          expect(thief.frames).toEqual([refusal]);
          expect(thief.closed()).toBe(true);
          yield* thief.on.text('{"type":"end"}');
          yield* thief.on.gone;
        }
        yield* desk.pass(1);
        expect(last(c.frames)).toMatchObject({ type: "timer", elapsedSec: 1 });
      }),
    ));

  it("answers a resume that arrives as the call ends", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        const { callId, resumeToken } = c.frames[0] as Started;
        const late = desk.dial();
        yield* c.on.text('{"type":"end"}');
        yield* late.on.text(JSON.stringify({ type: "resume", callId, token: resumeToken }));
        yield* settle;
        expect(last(c.frames)).toMatchObject({ type: "ended", reason: "user" });
        expect(late.frames).toEqual([refusal]);
        expect(late.closed()).toBe(true);
      }),
    ));

  it("still ends by the timer, and holds the line, while nobody is there", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(25);
        yield* desk.model(audio(1)); // a turn the provider never closes
        yield* desk.pass(20);
        yield* c.on.gone;
        yield* settle;
        const other = desk.dial();
        yield* other.on.text(START);
        yield* settle;
        expect(other.frames).toEqual([{ type: "error", message: "Another call is already on." }]);
        yield* desk.pass(15);
        expect(desk.ended).toMatchObject([{ reason: "timer", durationSec: 60 }]);
        expect((yield* takeBack(desk, c)).frames).toEqual([refusal]);
        yield* begin(desk);
      }),
    ));

  it("runs tools, keeps bookmarks, and reports an unknown tool as failed", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.model(
          { type: "tool_call", id: "1", name: "bookmark_insight", args: { category: "idea", summary: "x" } },
          { type: "tool_call", id: "2", name: "p__write", args: {} },
        );
        expect(c.frames.filter((f) => f.type === "tool" || f.type === "bookmark")).toEqual([
          { type: "tool", id: "1", name: "bookmark_insight", status: "started" },
          { type: "tool", id: "2", name: "p__write", status: "started" },
          expect.objectContaining({}),
          expect.objectContaining({}),
          expect.objectContaining({}),
        ]);
        expect(c.frames).toContainEqual({ type: "bookmark", category: "idea", summary: "x" });
        expect(c.frames).toContainEqual({ type: "tool", id: "2", name: "p__write", status: "failed" });
        yield* c.on.text('{"type":"end"}');
        yield* settle;
        expect(desk.ended[0]).toMatchObject({
          reason: "user",
          bookmarks: [{ category: "idea", summary: "x", atSec: 0 }],
          toolCalls: [{ name: "bookmark_insight", ok: true }, { name: "p__write", ok: false }],
        });
      }),
    ));

  it("sends no audio while muted, and passes an interruption on", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* c.on.audio(new Uint8Array(4));
        yield* c.on.text('{"type":"mute","muted":true}');
        yield* c.on.audio(new Uint8Array(6));
        yield* c.on.text('{"type":"mute","muted":false}');
        yield* c.on.audio(new Uint8Array(8));
        yield* settle;
        expect(desk.toModel.slice(1)).toEqual(["audio:4", "pause:", "audio:8"]);
        yield* desk.model(audio(1), { type: "interrupted" });
        expect(last(c.frames)).toEqual({ type: "interrupted" });
      }),
    ));

  it("takes one call at a time, and the next once it ends", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const first = yield* begin(desk);
        const second = desk.dial();
        yield* second.on.text(START);
        yield* settle;
        expect(second.frames).toEqual([{ type: "error", message: "Another call is already on." }]);
        expect(second.closed()).toBe(true);
        yield* second.on.gone;
        expect(first.closed()).toBe(false);
        yield* first.on.text('{"type":"end"}');
        yield* settle;
        yield* begin(desk);
      }),
    ));

  it("refuses an unknown mode and a first frame that is not start", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        for (const frame of ['{"type":"start","mode":"x"}', '{"type":"end"}']) {
          const c = desk.dial();
          yield* c.on.text(frame);
          yield* settle;
          expect(c.frames.map((f) => f.type)).toEqual(["error"]);
          expect(c.closed()).toBe(true);
        }
        const c = desk.dial();
        yield* c.on.text('{"type":"resume","callId":"a","token":"b"}');
        yield* settle;
        expect(c.frames).toEqual([refusal]);
        expect(c.closed()).toBe(true);
        expect(desk.log).toEqual([]);
      }),
    ));

  it("ends with an error when the model hangs up", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.model({ type: "closed", reason: "quota" });
        expect(last(c.frames)).toEqual({
          type: "ended", reason: "error", durationSec: 0, message: "The voice model hung up.",
        });
        expect(desk.ended).toHaveLength(1);
      }),
    ));

  it("a call that cannot start says so, logs nothing and frees the line", () =>
    withCalls(
      {},
      (desk) =>
        Effect.gen(function* () {
          for (let i = 0; i < 2; i++) {
            const c = desk.dial();
            yield* c.on.text(START);
            yield* settle;
            expect(c.frames).toEqual([{ type: "error", message: expect.stringMatching(/could not start/) }]);
            expect(c.closed()).toBe(true);
          }
          expect(desk.log).toEqual([]);
        }),
      { voiceFails: true },
    ));

  it("a client that leaves during the briefing frees the line", () =>
    withCalls({ briefing: () => new Promise(() => {}) }, (desk) =>
      Effect.gen(function* () {
        for (let i = 0; i < 2; i++) {
          const c = desk.dial();
          yield* c.on.text(START);
          yield* settle;
          yield* c.on.gone;
          yield* settle;
          expect(c.frames).toEqual([]);
        }
        expect(desk.log).toEqual([]);
      }),
    ));

  it("survives an onEnded that throws", () =>
    withCalls({ onEnded: async () => Promise.reject(new Error("boom")) }, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* c.on.text('{"type":"end"}');
        yield* settle;
        expect(c.frames.some((f) => f.type === "error")).toBe(false);
        yield* begin(desk);
      }),
    ));
  it("is a thread while it lasts: started live, ended with one line", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        expect(desk.threadLog).toEqual(["start p__t T"]);
        expect(desk.log[0]).toMatchObject({ type: "call_started", data: { threadId: "th1" } });
        yield* desk.pass(5);
        yield* c.on.text('{"type":"end"}');
        yield* settle;
        expect(desk.log.at(-1)).toMatchObject({ type: "call_ended", data: { threadId: "th1" } });
        expect(desk.threadLog).toEqual(["start p__t T", "end th1 Call ended after 0:05"]);
      }),
    ));

  it("fails its thread when the call ends by an error", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        yield* begin(desk);
        yield* desk.model({ type: "closed", reason: "gone" });
        expect(desk.threadLog.at(-1)).toBe("end th1 failed: The voice model hung up.");
      }),
    ));

  it("hangs up when its thread is asked to stop, and only its own", () =>
    withCalls({}, (desk) =>
      Effect.gen(function* () {
        const c = yield* begin(desk);
        yield* desk.pass(3);
        yield* desk.publish({ type: "ThreadCancelRequestedEvent", data: { threadId: "other" } });
        expect(c.closed()).toBe(false);
        yield* desk.publish({ type: "ThreadCancelRequestedEvent", data: { threadId: "th1" } });
        expect(last(c.frames)).toEqual({ type: "ended", reason: "user", durationSec: 3 });
        expect(desk.threadLog).toEqual(["start p__t T", "end th1 Call ended after 0:03"]);
      }),
    ));
});
