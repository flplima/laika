import { Context, Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { uuidv7 } from "@laika/shared/uuid-v7";
import type { Attachment } from "@laika/shared/attachment";
import { AppConfig } from "../runtime/runtime.config";
import { AssetError } from "../runtime/runtime.errors";

/**
 * Owns the on-disk store for message attachments under `storage/assets`
 * (config `assetsDir`). Files are written as `<uuidv7><ext>` — collision-free
 * and cacheable forever — and served by `GET /api/assets/:filename`. Both the
 * upload route (`POST /api/assets`) and skills (via `ctx.assets`) go through
 * here so the storage rules live in exactly one place.
 */

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "text/markdown": ".md",
  "text/x-markdown": ".md",
  "text/plain": ".md",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/wav": ".wav",
};

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const AUDIO_EXT_RE = /\.(webm|ogg|mp3|m4a|wav)$/i;
const PREVIEW_CHARS = 320;

export interface StoreAssetOptions {
  /** MIME type of the bytes; drives the kind + file extension. */
  mimeType: string;
  /** Original filename, shown in the descriptor (and used for its extension). */
  filename: string;
}

/** Build the {@link Attachment} descriptor for a stored file. */
const describe = (
  buf: Buffer,
  mime: string,
  originalName: string,
  assetUrl: string,
): Attachment => {
  const isImage = mime.startsWith("image/") || IMAGE_EXT_RE.test(originalName);
  const isAudio = mime.startsWith("audio/") || AUDIO_EXT_RE.test(originalName);
  if (isImage) {
    return {
      kind: "image",
      url: assetUrl,
      filename: originalName,
      mimeType: mime || "application/octet-stream",
    };
  }
  if (isAudio) {
    return {
      kind: "audio",
      url: assetUrl,
      filename: originalName,
      mimeType: mime || "application/octet-stream",
    };
  }
  return {
    kind: "markdown",
    url: assetUrl,
    filename: originalName,
    mimeType: mime || "text/markdown",
    preview: buf
      .toString("utf-8")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, PREVIEW_CHARS),
  };
};

/** Same cap as uploads (`http/routes/assets.ts`). */
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
/** How long one peer may take to hand over an asset. */
const PEER_FETCH_TIMEOUT_MS = 15_000;
/** The query flag that marks a request from a peer: answer from disk only. */
export const PEER_ASSET_FLAG = "peer";

/**
 * The on-disk path for a requested asset name, or null when the name would
 * escape `root`. Takes the last path segment only, so no `..` gets out.
 */
export const safeAssetPath = (root: string, raw: string): string | null => {
  const filename = path.basename(raw);
  if (!filename || filename === "." || filename === "..") return null;
  const candidate = path.normalize(path.join(root, filename));
  return candidate.startsWith(root + path.sep) ? candidate : null;
};

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

const makeAssets = Effect.gen(function* () {
    const assetsDir = yield* AppConfig.assetsDir;
    const root = path.resolve(process.cwd(), assetsDir);
    const peers = yield* AppConfig.peers;

    /** Names removed by {@link expire} since boot (the sweep re-runs after a restart). */
    const expired = new Set<string>();

    /** Ask one peer for the bytes (disk only on its side), or null. */
    const fetchFromPeer = (peer: string, filename: string) =>
      Effect.tryPromise({
        try: async (signal) => {
          const res = await fetch(
            `${peer}/api/assets/${encodeURIComponent(filename)}?${PEER_ASSET_FLAG}=1`,
            { signal: AbortSignal.any([signal, AbortSignal.timeout(PEER_FETCH_TIMEOUT_MS)]) },
          );
          if (!res.ok) return null;
          const buf = Buffer.from(await res.arrayBuffer());
          return buf.byteLength > 0 && buf.byteLength <= MAX_ASSET_BYTES ? buf : null;
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.catch((cause) =>
          Effect.logDebug(`Assets: peer ${peer} did not answer for ${filename}: ${String(cause)}`).pipe(
            Effect.as(null),
          ),
        ),
      );

    /**
     * The local path of an asset, fetching it from the configured peers
     * (`LAIKA_PEERS`, in order) when this server does not have it: the first
     * peer that has it wins, and the bytes are saved here so the next read is
     * local. `fromPeers: false` (a request that came from a peer) reads the
     * disk only, so a miss never fans out again. Null when the name is unsafe
     * or nobody has it.
     */
    const locate = (
      rawName: string,
      opts?: { fromPeers?: boolean },
    ): Effect.Effect<string | null> =>
      Effect.gen(function* () {
        const target = safeAssetPath(root, rawName);
        if (!target) return null;
        if (isFile(target)) return target;
        if (opts?.fromPeers === false) return null;
        // Deleted here on purpose: a peer that has not swept yet must not
        // bring it back.
        if (expired.has(path.basename(target))) return null;
        const filename = path.basename(target);
        for (const peer of peers) {
          const buf = yield* fetchFromPeer(peer, filename);
          if (!buf) continue;
          const saved = yield* Effect.try({
            try: () => {
              if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
              // Write aside, then rename: a reader never sees half a file.
              const tmp = `${target}.${process.pid}.${Date.now()}.part`;
              fs.writeFileSync(tmp, buf);
              fs.renameSync(tmp, target);
              return target;
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning(`Assets: could not cache ${filename}: ${String(cause)}`).pipe(
                Effect.as(null),
              ),
            ),
          );
          if (saved) {
            yield* Effect.logDebug(`Assets: fetched ${filename} from ${peer}`);
            return saved;
          }
        }
        return null;
      });

    /**
     * Persist bytes and return the {@link Attachment} descriptor (image,
     * audio, or markdown, chosen by mime/extension). The bytes are written
     * under `assetsDir`; the descriptor's `url` is served by the asset route.
     */
    const store = (
      bytes: Uint8Array | Buffer,
      opts: StoreAssetOptions,
    ): Effect.Effect<Attachment, AssetError> =>
      Effect.try({
        try: () => {
          if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
          const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
          const mime = opts.mimeType.split(";")[0].trim().toLowerCase();
          const originalName = opts.filename || "file";
          const isImage =
            mime.startsWith("image/") || IMAGE_EXT_RE.test(originalName);
          const isAudio =
            mime.startsWith("audio/") || AUDIO_EXT_RE.test(originalName);
          const ext =
            path.extname(originalName).toLowerCase() ||
            EXT_BY_MIME[mime] ||
            (isImage || isAudio ? ".bin" : ".md");
          const stored = `${uuidv7()}${ext}`;
          fs.writeFileSync(path.join(root, stored), buf);
          return describe(buf, mime, originalName, `/api/assets/${stored}`);
        },
        catch: (cause) =>
          new AssetError({ message: "Failed to store asset", cause }),
      });

    /** Convenience for skills: store a markdown document, get its attachment. */
    const storeMarkdown = (
      content: string,
      filename: string,
    ): Effect.Effect<Attachment, AssetError> =>
      store(Buffer.from(content, "utf-8"), {
        mimeType: "text/markdown",
        filename: filename.endsWith(".md") ? filename : `${filename}.md`,
      });

    /** The bytes of an asset (from a peer if need be), or null. */
    const read = (rawName: string): Effect.Effect<Buffer | null> =>
      Effect.gen(function* () {
        const file = yield* locate(rawName);
        if (!file) return null;
        return yield* Effect.try({
          try: () => fs.readFileSync(file),
          catch: (cause) => cause,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
      });

    /**
     * Delete this server's copy of an asset and keep it from being fetched
     * back from a peer until restart. Local housekeeping: no event, no
     * network. True when a file was removed; false for a missing file or an
     * unsafe name.
     */
    const expire = (rawName: string): Effect.Effect<boolean> =>
      Effect.sync(() => {
        const target = safeAssetPath(root, rawName);
        if (!target) return false;
        expired.add(path.basename(target));
        if (!isFile(target)) return false;
        try {
          fs.unlinkSync(target);
          return true;
        } catch {
          return false;
        }
      });

    const description =
      "On-disk store for message attachments (images, audio, markdown) under " +
      "storage/assets, served by GET /api/assets/:filename; a file another " +
      "server stored is fetched from it on first read.";

    return { store, storeMarkdown, locate, read, expire, description };
  });

export class Assets extends Context.Service<
  Assets,
  Effect.Success<typeof makeAssets>
>()("Assets") {
  static readonly Default = Layer.effect(Assets)(makeAssets);
}