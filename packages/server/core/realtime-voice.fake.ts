import { CALL_OUTPUT_SAMPLE_RATE } from "@laika/shared/call";
import { Effect, Queue, Stream } from "effect";
import type { RealtimeVoiceAdapter, RealtimeVoiceEvent } from "./realtime-voice.service";

/**
 * The offline voice (`AI_PROVIDER=fake`), for tests: the same conversation
 * every time, with no network.
 *
 *  1. On open: a short tone and a greeting.
 *  2. On the first user audio, or the first text turn after the opening one:
 *     what the "user" said, then a call to the first tool in the config.
 *  3. On that tool's result (at once, with no tools): a last turn.
 */
export const FAKE_VOICE_GREETING = "[fake-voice] Hello, I am listening.";
export const FAKE_VOICE_HEARD = "[fake-voice] something the user said";
export const FAKE_VOICE_ANSWER = "[fake-voice] That is all I have.";

/** 200 ms of a quiet 440 Hz tone, PCM16 mono. */
export const fakeTone = (): Uint8Array => {
  const samples = CALL_OUTPUT_SAMPLE_RATE / 5;
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.sin((2 * Math.PI * 440 * i) / CALL_OUTPUT_SAMPLE_RATE);
    buf.writeInt16LE(Math.round(v * 6000), i * 2);
  }
  return new Uint8Array(buf);
};

export const makeFakeRealtimeVoice = (): RealtimeVoiceAdapter => ({
  id: "fake:fake",
  open: (config) =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<RealtimeVoiceEvent>();
      const emit = (...events: RealtimeVoiceEvent[]) =>
        Effect.asVoid(Queue.offerAll(queue, events));
      const speak = (text: string) =>
        emit(
          { type: "audio", pcm: fakeTone() },
          { type: "transcript", speaker: "assistant", text },
          { type: "turn_complete" },
        );
      let opened = false;
      let answered = false;

      const answer = Effect.suspend(() => {
        if (answered) return Effect.void;
        answered = true;
        const heard: RealtimeVoiceEvent = {
          type: "transcript",
          speaker: "user",
          text: FAKE_VOICE_HEARD,
        };
        const tool = config.tools[0];
        return tool
          ? emit(heard, { type: "tool_call", id: "fake-call-1", name: tool.name, args: {} })
          : Effect.andThen(emit(heard), speak(FAKE_VOICE_ANSWER));
      });

      yield* speak(FAKE_VOICE_GREETING);
      return {
        events: Stream.fromQueue(queue),
        sendAudio: () => answer,
        pauseAudio: Effect.void,
        sendNote: () => Effect.void,
        interrupt: () => Effect.void,
        sendText: () =>
          Effect.suspend(() => {
            if (opened) return answer;
            opened = true;
            return Effect.void;
          }),
        sendToolResult: () => speak(FAKE_VOICE_ANSWER),
        close: Effect.void,
      };
    }),
});
