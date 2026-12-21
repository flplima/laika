import type { LiveConnectParameters, LiveServerMessage } from "@google/genai";
import { Effect, Fiber, Stream } from "effect";
import { makeGeminiRealtimeVoice } from "./realtime-voice.gemini";
import type { RealtimeVoiceEvent, RealtimeVoiceSession } from "./realtime-voice.service";

/** Google's side of each connection: what it was sent, and a way to talk back. */
interface Line {
  readonly params: LiveConnectParameters;
  readonly sent: Array<[string, any]>;
  closed: boolean;
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const config = {
  system: "Be brief.",
  language: "en-US",
  tools: [{ name: "look", description: "Looks.", parameters: { type: "object", properties: {} } }],
};
const speech = { modelTurn: { parts: [{ inlineData: { data: Buffer.from([1, 2]).toString("base64") } }] } };

const withSession = async (
  body: (s: {
    lines: Line[];
    events: RealtimeVoiceEvent[];
    session: RealtimeVoiceSession;
    from: (line: number, msg: unknown) => void;
  }) => Promise<void>,
  refuse: (attempt: number) => string | null = () => null,
) => {
  const lines: Line[] = [];
  let attempts = 0;
  const voice = makeGeminiRealtimeVoice({
    apiKey: "s3cret",
    model: "m",
    connect: (params) => {
      const no = refuse(attempts++);
      if (no) {
        params.callbacks.onclose?.({ reason: no } as CloseEvent);
        return new Promise(() => {});
      }
      const line: Line = { params, sent: [], closed: false };
      lines.push(line);
      const log = (kind: string) => (p: unknown) => void line.sent.push([kind, p]);
      return Promise.resolve({
        sendClientContent: log("content"),
        sendRealtimeInput: log("realtime"),
        sendToolResponse: log("tool"),
        close: () => {
          line.closed = true;
          params.callbacks.onclose?.({ reason: "" } as CloseEvent);
        },
      });
    },
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* voice.open(config);
        const events: RealtimeVoiceEvent[] = [];
        const fiber = yield* Effect.forkChild(
          Stream.runForEach(session.events, (e) => Effect.sync(() => void events.push(e))),
        );
        const from = (i: number, msg: unknown) =>
          lines[i]!.params.callbacks.onmessage(msg as LiveServerMessage);
        yield* Effect.promise(() => body({ lines, events, session, from }));
        yield* Fiber.interrupt(fiber);
      }),
    ),
  );
  return lines;
};
const run = (e: Effect.Effect<void>) => Effect.runPromise(e);
const handle = (newHandle: string) => ({ sessionResumptionUpdate: { resumable: true, newHandle } });

describe("Gemini Live adapter", () => {
  it("asks for audio, transcripts, resumption, compression and non-blocking tools", async () => {
    const lines = await withSession(async () => {});
    expect(lines[0]!.params.config).toMatchObject({
      responseModalities: ["AUDIO"],
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: {},
      contextWindowCompression: { slidingWindow: {} },
      tools: [{ functionDeclarations: [{ name: "look", behavior: "NON_BLOCKING" }] }],
    });
    // Leaving the scope hangs up.
    expect(lines[0]!.closed).toBe(true);
  });

  it("translates what the model sends", async () => {
    await withSession(async ({ events, from }) => {
      from(0, { serverContent: { inputTranscription: { text: "hi" } } });
      from(0, { serverContent: { ...speech, outputTranscription: { text: "hey" } } });
      from(0, { toolCall: { functionCalls: [{ id: "1", name: "look" }] } });
      from(0, { serverContent: { interrupted: true } });
      from(0, { serverContent: { turnComplete: true } });
      await tick();
      expect(events).toEqual([
        { type: "transcript", speaker: "user", text: "hi" },
        { type: "audio", pcm: new Uint8Array([1, 2]) },
        { type: "transcript", speaker: "assistant", text: "hey" },
        { type: "tool_call", id: "1", name: "look", args: {} },
        { type: "interrupted" },
        { type: "turn_complete" },
      ]);
    });
  });

  it("holds a note until the model's turn ends, since content would cut it", async () => {
    await withSession(async ({ lines, session, from }) => {
      from(0, { serverContent: speech });
      await run(session.sendNote("[TIMER]"));
      expect(lines[0]!.sent).toEqual([]);
      from(0, { serverContent: { turnComplete: true } });
      expect(lines[0]!.sent).toEqual([
        ["content", { turns: [{ role: "user", parts: [{ text: "[TIMER]" }] }], turnComplete: false }],
      ]);
    });
  });

  it("interrupts at once, after the notes that were waiting", async () => {
    await withSession(async ({ lines, session, from }) => {
      from(0, { serverContent: speech });
      await run(session.sendNote("a"));
      await run(session.interrupt("b"));
      expect(lines[0]!.sent.map(([, p]) => [p.turns[0].parts[0].text, p.turnComplete])).toEqual([
        ["a", false],
        ["b", false],
      ]);
    });
  });

  it("on goAway, lets the turn finish, resumes with the handle and sends what was held", async () => {
    await withSession(async ({ lines, events, session, from }) => {
      from(0, handle("h1"));
      from(0, { serverContent: speech });
      from(0, { goAway: { timeLeft: "5s" } });
      await tick();
      expect(lines).toHaveLength(1);
      from(0, { serverContent: { turnComplete: true } });
      await run(session.sendAudio(new Uint8Array([3, 4])));
      await run(session.sendToolResult({ id: "1", name: "look", output: "x" }));
      await tick();
      expect(lines).toHaveLength(2);
      expect(lines[0]!.closed).toBe(true);
      expect(lines[1]!.params.config?.sessionResumption).toEqual({ handle: "h1" });
      expect(lines[1]!.sent.map(([k]) => k)).toEqual(["realtime", "tool"]);
      from(0, { serverContent: { turnComplete: true } }); // the old line is ignored
      await tick();
      expect(events.map((e) => e.type)).toEqual(["audio", "going_away", "turn_complete"]);
    });
  });

  it("resumes after a drop, closing the turn that died with it", async () => {
    await withSession(async ({ lines, events, from }) => {
      from(0, handle("h1"));
      from(0, { serverContent: speech });
      lines[0]!.params.callbacks.onclose?.({ reason: "reset" } as CloseEvent);
      await tick();
      expect(lines).toHaveLength(2);
      expect(events.map((e) => e.type)).toEqual(["audio", "turn_complete"]);
    });
  });

  it("is over when it drops with nothing to resume, and never quotes the key", async () => {
    await withSession(async ({ lines, events }) => {
      lines[0]!.params.callbacks.onclose?.({ reason: "bad ?key=s3cret" } as CloseEvent);
      await tick();
      expect(events).toEqual([{ type: "closed", reason: "bad ?key=[key]" }]);
    });
  });

  it("gives up after three failed attempts to resume", async () => {
    await withSession(
      async ({ lines, events, from }) => {
        from(0, handle("h1"));
        lines[0]!.params.callbacks.onclose?.({ reason: "reset" } as CloseEvent);
        await tick(2_000);
        expect(events).toEqual([{ type: "closed", reason: "could not resume: refused" }]);
      },
      (attempt) => (attempt === 0 ? null : "refused"),
    );
  });

  it("fails to open when Google closes before the setup is done", async () => {
    await expect(withSession(async () => {}, () => "API key s3cret not valid")).rejects.toThrow(
      "Gemini Live: API key [key] not valid",
    );
  });
});
