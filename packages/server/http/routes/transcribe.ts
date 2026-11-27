import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { uuidv7 } from "@laika/shared/uuid-v7";
import type { AudioAttachment } from "@laika/shared/attachment";
import { Transcriber } from "../../core/transcriber.service";
import { AppConfig } from "../../runtime/runtime.config";
import { TranscriberError } from "../../runtime/runtime.errors";

/**
 * POST /api/transcribe?name=<original>&durationMs=<n> — raw audio body,
 * `Content-Type: audio/<codec>`.
 *
 * One round trip for a voice message: stores the recording under
 * `storage/assets` (served by GET /api/assets/:filename) AND transcribes it,
 * returning `{ attachment, transcript }` — the client then submits a normal
 * user message with `content = transcript` and the audio attachment, so the
 * voice path reuses the whole classify → skill → reply pipeline untouched.
 */

const MAX_AUDIO_BYTES = 20 * 1024 * 1024; // 20 MB ≈ many minutes of opus
const EXT_BY_MIME: Record<string, string> = {
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
};

const firstParam = (
  v: string | readonly string[] | undefined,
): string | null => (typeof v === "string" ? v : (v?.[0] ?? null));

export const postTranscribeHandler = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const transcriber = yield* Transcriber;
  const assetsDir = yield* AppConfig.assetsDir;
  const root = path.resolve(process.cwd(), assetsDir);
  yield* Effect.sync(() => {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  });

  const params = yield* HttpServerRequest.ParsedSearchParams;
  const originalName = firstParam(params.name) ?? "voice-message.webm";
  const durationRaw = Number(firstParam(params.durationMs) ?? NaN);
  const durationMs =
    Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.round(durationRaw)
      : undefined;
  const mime = (req.headers["content-type"] ?? "audio/webm")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (!mime.startsWith("audio/")) {
    return yield* HttpServerResponse.json(
      { error: "not_audio", message: `Expected audio/*, got ${mime}` },
      { status: 415 },
    );
  }

  const ab = yield* req.arrayBuffer;
  const buf = Buffer.from(ab);
  if (buf.byteLength === 0) {
    return yield* HttpServerResponse.json(
      { error: "empty_body" },
      { status: 400 },
    );
  }
  if (buf.byteLength > MAX_AUDIO_BYTES) {
    return yield* HttpServerResponse.json(
      { error: "too_large" },
      { status: 413 },
    );
  }

  const ext =
    EXT_BY_MIME[mime] ?? path.extname(originalName).toLowerCase() ?? ".webm";
  const stored = `${uuidv7()}${ext}`;
  yield* Effect.try({
    try: () => fs.writeFileSync(path.join(root, stored), buf),
    catch: (cause) => new Error(`write failed: ${String(cause)}`),
  });

  const transcript = yield* transcriber.transcribe(buf, {
    mimeType: mime,
    filename: originalName,
  });

  const attachment: AudioAttachment = {
    kind: "audio",
    url: `/api/assets/${stored}`,
    filename: originalName,
    mimeType: mime,
    ...(durationMs !== undefined ? { durationMs } : {}),
    transcript,
  };

  return yield* HttpServerResponse.json(
    { attachment, transcript },
    { status: 201 },
  );
}).pipe(
  Effect.catch((err) =>
    err instanceof TranscriberError
      ? HttpServerResponse.json(
          { error: "transcription_failed", message: err.message },
          { status: 502 },
        )
      : HttpServerResponse.json(
          { error: "transcribe_failure", message: String(err) },
          { status: 500 },
        ),
  ),
  Effect.withSpan("http.post./api/transcribe"),
);
