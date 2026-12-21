import { Effect } from "effect";
import * as path from "node:path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Assets, PEER_ASSET_FLAG } from "../../core/assets.service";

/**
 * Message attachments (uploaded images + markdown documents).
 *
 *   POST /api/assets?name=<original>   raw body, `Content-Type: <mime>`
 *                                      → stores under storage/assets, returns
 *                                        the {@link Attachment} descriptor
 *   GET  /api/assets/:filename          → streams the stored file; one this
 *                                        server lacks is fetched from a peer
 *                                        first (`?peer=1`: disk only, the
 *                                        flag a peer sends so it never loops)
 *
 * Files are stored under a generated `<uuidv7><ext>` name (collision-free,
 * cacheable forever); the original filename rides in the descriptor for display.
 */

const CONTENT_TYPE_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webm": "audio/webm",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
};

const MAX_ASSET_BYTES = 25 * 1024 * 1024; // 25 MB

const firstParam = (
  v: string | readonly string[] | undefined,
): string | null => (typeof v === "string" ? v : (v?.[0] ?? null));

export const getAssetHandler = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const assets = yield* Assets;

  const url = new URL(req.url, "http://placeholder");
  // The route matches /api/assets/:filename; `locate` takes the last path
  // segment only, so no `..` traversal can escape the assets root.
  const filename = path.basename(decodeURIComponent(url.pathname));
  if (!filename || filename === "." || filename === "..") {
    return HttpServerResponse.text("Forbidden", { status: 403 });
  }
  const fromPeer = url.searchParams.get(PEER_ASSET_FLAG) === "1";
  const candidate = yield* assets.locate(filename, { fromPeers: !fromPeer });
  if (!candidate) {
    return HttpServerResponse.text("Not found", { status: 404 });
  }

  const ext = path.extname(candidate).toLowerCase();
  const contentType = CONTENT_TYPE_BY_EXT[ext] ?? "application/octet-stream";
  return yield* HttpServerResponse.file(candidate, {
    headers: {
      "content-type": contentType,
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "asset_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.get./api/assets/:filename"),
);

export const postAssetHandler = Effect.gen(function* () {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const assets = yield* Assets;

  const params = yield* HttpServerRequest.ParsedSearchParams;
  const originalName = firstParam(params.name) ?? "file";
  const mime = (req.headers["content-type"] ?? "application/octet-stream")
    .split(";")[0]
    .trim()
    .toLowerCase();

  const ab = yield* req.arrayBuffer;
  const buf = Buffer.from(ab);
  if (buf.byteLength === 0) {
    return yield* HttpServerResponse.json(
      { error: "empty_body" },
      { status: 400 },
    );
  }
  if (buf.byteLength > MAX_ASSET_BYTES) {
    return yield* HttpServerResponse.json(
      { error: "too_large" },
      { status: 413 },
    );
  }

  const attachment = yield* assets.store(buf, {
    mimeType: mime,
    filename: originalName,
  });

  return yield* HttpServerResponse.json(attachment, { status: 201 });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "upload_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.post./api/assets"),
);
