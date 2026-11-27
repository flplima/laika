import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

const cacheControl = (filename: string): string => {
  if (filename.endsWith(".html")) return "no-cache, no-store, must-revalidate";
  // The service worker is the one .js that must never be pinned. The browser
  // re-fetches it to discover an update, and the immutable year below would
  // freeze @laika/client-web's entire update path behind a stale worker.
  if (filename === "sw.js") return "no-cache";
  if (/\.(js|css)$/.test(filename))
    return "public, max-age=31536000, immutable";
  return "public, max-age=3600, must-revalidate";
};

/**
 * Static file handler for a production SPA bundle. Serves files under
 * `webDistDir`; falls back to `index.html` for any unmatched path (SPA).
 * Returns 404 if `webDistDir` doesn't exist (unbundled dev).
 *
 * `mountPrefix` is stripped from the request path before lookup, so an app can
 * be served from a sub-path of the unified origin (`/viz`, `/legacy`). The app
 * itself must be *built* with a matching Vite `base`, or its own asset URLs
 * won't carry the prefix — stripping here only routes the request, it can't
 * rewrite what the HTML asks for.
 */
export const makeStaticHandler = (webDistDir: string, mountPrefix = "") =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(req.url, "http://placeholder");
    const resolvedRoot = path.resolve(webDistDir);

    if (!fs.existsSync(resolvedRoot)) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }

    const relPath = mountPrefix
      ? url.pathname.slice(mountPrefix.length) || "/"
      : url.pathname;

    const candidate = path.normalize(
      path.join(resolvedRoot, decodeURIComponent(relPath)),
    );
    if (!candidate.startsWith(resolvedRoot)) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }

    const targetPath =
      fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(resolvedRoot, "index.html");

    if (!fs.existsSync(targetPath)) {
      return HttpServerResponse.text("Not found", { status: 404 });
    }

    return yield* HttpServerResponse.file(targetPath, {
      headers: { "cache-control": cacheControl(path.basename(targetPath)) },
    });
  }).pipe(
    Effect.catch((err) =>
      HttpServerResponse.json(
        { error: "static_failure", message: String(err) },
        { status: 500 },
      ),
    ),
  );
