import { Context, Effect, Layer, Option, Redacted } from "effect";
import { AppConfig } from "../runtime/runtime.config";
import { LanguageModelError, TranscriberError } from "../runtime/runtime.errors";
import { httpJson } from "./language-model.http";
import { FAKE_AI_PREFIX } from "./language-model.fake";

/**
 * Transcriber — audio bytes → text.
 *
 * Not a LanguageModel: speech-to-text is its own capability with its own
 * vendor rule. OpenAI uses Whisper (`/v1/audio/transcriptions`, multipart);
 * Gemini takes the audio inline on generateContent. Anthropic has no audio
 * input, so with `AI_PROVIDER=anthropic` whichever of the other two has a key
 * does the job.
 */

export interface TranscribeOptions {
  mimeType: string;
  filename?: string;
  /** BCP-47 hint, e.g. "pt" or "en" — improves Whisper accuracy when known. */
  language?: string;
}

const transcribeOpenAI = (
  apiKey: string,
  audio: Uint8Array,
  opts: TranscribeOptions,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    const form = new FormData();
    form.append(
      "file",
      new Blob([audio as BlobPart], { type: opts.mimeType }),
      opts.filename ?? "audio.webm",
    );
    form.append("model", "whisper-1");
    if (opts.language) form.append("language", opts.language);

    type WhisperResponse = { text?: string };
    const data = yield* httpJson<WhisperResponse>(
      "https://api.openai.com/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      },
      "OpenAI (Whisper)",
    );
    if (typeof data.text !== "string") {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No text in Whisper response" }),
      );
    }
    return data.text.trim();
  });

const transcribeGemini = (
  apiKey: string,
  model: string,
  audio: Uint8Array,
  opts: TranscribeOptions,
): Effect.Effect<string, LanguageModelError> =>
  Effect.gen(function* () {
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            {
              text:
                "Transcribe this audio recording verbatim, in its original " +
                "language. Reply with ONLY the transcription — no quotes, no " +
                "commentary. If the audio contains no intelligible speech, " +
                "reply with an empty string.",
            },
            {
              inlineData: {
                mimeType: opts.mimeType,
                data: Buffer.from(audio).toString("base64"),
              },
            },
          ],
        },
      ],
    };
    type GeminiResponse = {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const data = yield* httpJson<GeminiResponse>(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
      "Gemini (transcribe)",
    );
    const content = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text ?? "")
      .join("");
    if (content === undefined) {
      return yield* Effect.fail(
        new LanguageModelError({ message: "No content in Gemini transcribe response" }),
      );
    }
    return content.trim();
  });

// ---------------------------------------------------------------------------
// analyzeFile — document/image bytes + a prompt → text.
// Gemini reads PDFs, images, and plain-text formats natively as `inlineData`,
// which is what lets the mail skill pull a due date or an amount straight out
// of a scanned bill without an OCR step of our own.

const makeTranscriber = Effect.gen(function* () {
  const provider = (yield* AppConfig.aiProvider).trim().toLowerCase();
  const openaiKey = Option.map(yield* AppConfig.openaiApiKey, Redacted.value);
  const geminiKey = Option.map(yield* AppConfig.geminiApiKey, Redacted.value);
  const geminiModel = yield* AppConfig.geminiModel;
  const fakeResponse = Option.getOrNull(yield* AppConfig.fakeAiResponse);

  const vendor =
    provider === "fake"
      ? "fake"
      : provider === "openai" ||
          (provider !== "gemini" && Option.isSome(openaiKey))
        ? "openai"
        : "gemini";

  const missingKey = (envVar: string) =>
    Effect.fail(new TranscriberError({ message: `${envVar} is not configured` }));

  const toTranscriberError = (err: LanguageModelError) =>
    new TranscriberError({ message: err.message, cause: err.cause });

  const transcribe = (
    audio: Uint8Array,
    opts: TranscribeOptions,
  ): Effect.Effect<string, TranscriberError> => {
    switch (vendor) {
      case "fake":
        return Effect.succeed(
          fakeResponse ??
            `${FAKE_AI_PREFIX} transcript of ${audio.byteLength} bytes of ${opts.mimeType}`,
        );
      case "openai":
        return Option.match(openaiKey, {
          onNone: () => missingKey("OPENAI_API_KEY"),
          onSome: (k) =>
            transcribeOpenAI(k, audio, opts).pipe(
              Effect.mapError(toTranscriberError),
            ),
        });
      case "gemini":
        return Option.match(geminiKey, {
          onNone: () => missingKey("GOOGLE_GENERATIVE_AI_API_KEY"),
          onSome: (k) =>
            transcribeGemini(k, geminiModel, audio, opts).pipe(
              Effect.mapError(toTranscriberError),
            ),
        });
    }
  };

  return {
    transcribe: (audio: Uint8Array, opts: TranscribeOptions) =>
      transcribe(audio, opts).pipe(
        Effect.withSpan("Transcriber.transcribe", {
          attributes: { "transcriber.vendor": vendor },
        }),
      ),
    vendor,
    description: `Transcriber: speech to text (currently: ${vendor}).`,
  };
});

export class Transcriber extends Context.Service<
  Transcriber,
  Effect.Success<typeof makeTranscriber>
>()("Transcriber") {
  static readonly Default = Layer.effect(Transcriber)(makeTranscriber);
}
