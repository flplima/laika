import { Context, Effect, Layer, Option, Redacted, type Scope, type Stream } from "effect";
import type { CallSpeaker } from "@laika/shared/call";
import { AppConfig } from "../runtime/runtime.config";
import { RealtimeVoiceError } from "../runtime/runtime.errors";
import { makeFakeRealtimeVoice } from "./realtime-voice.fake";
import { makeGeminiRealtimeVoice } from "./realtime-voice.gemini";

/**
 * RealtimeVoice: a model you talk to, speech in and speech out.
 *
 * The third kind of model beside LanguageModel and DecisionModel. Each vendor
 * is an **adapter** (`realtime-voice.<vendor>.ts`). The interface is what
 * they all can do: anything only one of them has (Gemini's session resumption
 * and goAway, say) is handled inside its adapter and never shows here.
 */

export type RealtimeVoiceEvent =
  /** Speech to play: PCM16 little-endian mono, 24 kHz. */
  | { readonly type: "audio"; readonly pcm: Uint8Array }
  /** A piece of what was said, to append to that speaker's turn. */
  | { readonly type: "transcript"; readonly speaker: CallSpeaker; readonly text: string }
  /** The model finished its turn. */
  | { readonly type: "turn_complete" }
  /** Answer with `sendToolResult`; the model may go on talking meanwhile. */
  | {
      readonly type: "tool_call";
      readonly id: string;
      readonly name: string;
      readonly args: unknown;
    }
  /** The user spoke over the model, whose turn ends there. */
  | { readonly type: "interrupted" }
  /** The provider will drop the connection soon. The adapter deals with it. */
  | { readonly type: "going_away" }
  /** The session is over and cannot be recovered. The last event. */
  | { readonly type: "closed"; readonly reason: string };

export interface RealtimeVoiceTool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. */
  readonly parameters: Record<string, unknown>;
}

export interface RealtimeVoiceConfig {
  readonly system: string;
  /** BCP-47. The caller also says it in `system`; some models take only that. */
  readonly language: string;
  readonly tools: ReadonlyArray<RealtimeVoiceTool>;
}

export type RealtimeVoiceToolResult =
  | { readonly id: string; readonly name: string; readonly output: unknown }
  | { readonly id: string; readonly name: string; readonly error: string };

/** One conversation. Sending never fails: a dead session says so with `closed`. */
export interface RealtimeVoiceSession {
  readonly events: Stream.Stream<RealtimeVoiceEvent>;
  /** The user's speech: PCM16 little-endian mono, 16 kHz. */
  readonly sendAudio: (pcm: Uint8Array) => Effect.Effect<void>;
  /** No more audio for now (muted), so what was said counts as finished. */
  readonly pauseAudio: Effect.Effect<void>;
  /** Tell the model something without making it speak or cutting its turn. */
  readonly sendNote: (text: string) => Effect.Effect<void>;
  /** Like `sendNote`, but at once: a turn the model is in the middle of is cut. */
  readonly interrupt: (text: string) => Effect.Effect<void>;
  /** A turn in text: the model answers it aloud. */
  readonly sendText: (text: string) => Effect.Effect<void>;
  readonly sendToolResult: (result: RealtimeVoiceToolResult) => Effect.Effect<void>;
  /** Also done when the scope it was opened in closes. */
  readonly close: Effect.Effect<void>;
}

export interface RealtimeVoiceAdapter {
  /** `vendor:model`. */
  readonly id: string;
  readonly open: (
    config: RealtimeVoiceConfig,
  ) => Effect.Effect<RealtimeVoiceSession, RealtimeVoiceError, Scope.Scope>;
}

const makeRealtimeVoice = Effect.gen(function* () {
  const provider = (yield* AppConfig.aiProvider).trim().toLowerCase();
  const key = yield* AppConfig.geminiApiKey;
  const model = yield* AppConfig.callVoiceModel;
  const voiceName = Option.getOrUndefined(yield* AppConfig.callVoiceName);

  // Gemini whatever AI_PROVIDER is, as long as its key is set: it is the only
  // vendor with an adapter, and a call needs none of the LanguageModel's.
  const adapter: RealtimeVoiceAdapter =
    provider === "fake"
      ? makeFakeRealtimeVoice()
      : Option.isSome(key) && Redacted.value(key.value)
        ? makeGeminiRealtimeVoice({ apiKey: Redacted.value(key.value), model, voiceName })
        : {
            id: `gemini:${model}`,
            open: () =>
              Effect.fail(
                new RealtimeVoiceError({
                  message: "GOOGLE_GENERATIVE_AI_API_KEY is not configured",
                }),
              ),
          };
  return adapter;
});

export class RealtimeVoice extends Context.Service<RealtimeVoice, RealtimeVoiceAdapter>()(
  "RealtimeVoice",
) {
  static readonly Default = Layer.effect(RealtimeVoice)(makeRealtimeVoice);
}
