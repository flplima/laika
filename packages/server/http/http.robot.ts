import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { MOUNT, stripMount } from "./http.mounts";

/**
 * Public mount point for @laika/robot. Re-exported from the shared mount table
 * so the path lives in one place.
 */
// No explicit `string` annotation: HttpRouter needs the literal `/${string}`
// type to accept it as a path, and MOUNT is `as const`.
export const ROBOT_PREFIX = MOUNT.robot;

/**
 * Extensions the platform's inference gets wrong or doesn't know. `.urdf` is
 * the one that matters — the sandbox fetches it and parses it as XML.
 */
const CONTENT_TYPES: Record<string, string> = {
  ".urdf": "application/xml; charset=utf-8",
  ".xacro": "application/xml; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

/**
 * Nothing under this mount is content-hashed — the sandbox loads
 * `js/main.js` and `../urdf/two_wheel_leg_robot.urdf` by their real names. An
 * immutable cache would therefore pin a stale ES module behind a fresh page,
 * and a stale module is very hard to tell apart from a physics bug. Revalidate
 * everything except images, which are few and never edited in place.
 */
const cacheControl = (filename: string): string =>
  /\.(png|jpe?g|gif|webp|svg|woff2?)$/i.test(filename)
    ? "public, max-age=3600, must-revalidate"
    : "no-cache, must-revalidate";

/**
 * Static handler for @laika/robot, mounted at {@link ROBOT_PREFIX}.
 *
 * Deliberately NOT `makeStaticHandler`. That one falls back to `index.html` for
 * every unmatched path, which is right for an SPA and wrong here: the sandbox
 * fetches a URDF, and a model that 404s must say so. Falling back to HTML would
 * hand the parser a page of markup and produce a confusing downstream error
 * instead of a plain "not found" — the same failure shape as the black-screen
 * bug that `bin/smoke` exists to prevent.
 *
 * Directory requests behave like a normal static server: `…/sim` redirects to
 * `…/sim/` so the page's *relative* asset and model URLs resolve one level
 * deeper, and `…/sim/` serves that directory's `index.html`.
 */
export const makeRobotHandler = (robotDir: string) =>
  Effect.gen(function* () {
    const req = yield* HttpServerRequest.HttpServerRequest;
    const url = new URL(req.url, "http://placeholder");
    const root = path.resolve(robotDir);

    if (!fs.existsSync(root)) {
      return HttpServerResponse.text(
        `The robot package isn't available on this server (looked in ${root}).`,
        { status: 404 },
      );
    }

    const rel = decodeURIComponent(stripMount(url.pathname, ROBOT_PREFIX));
    const candidate = path.normalize(path.join(root, rel));
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }

    const stat = fs.existsSync(candidate) ? fs.statSync(candidate) : null;

    if (stat?.isDirectory()) {
      // A directory without a trailing slash would resolve the page's relative
      // URLs against its PARENT, so redirect rather than serve.
      if (!url.pathname.endsWith("/")) {
        return HttpServerResponse.empty({ status: 301 }).pipe(
          HttpServerResponse.setHeader("location", `${url.pathname}/`),
        );
      }
      const index = path.join(candidate, "index.html");
      if (!fs.existsSync(index)) {
        return HttpServerResponse.text("Not found", { status: 404 });
      }
      return yield* HttpServerResponse.file(index, {
        headers: {
          "content-type": CONTENT_TYPES[".html"],
          "cache-control": cacheControl("index.html"),
        },
      });
    }

    if (!stat?.isFile()) {
      return HttpServerResponse.text(`Not found: ${rel}`, { status: 404 });
    }

    // Set the type through `headers`, not the `contentType` option: the
    // platform infers a type from the extension and that inference wins over
    // the option, which leaves `.urdf` as application/octet-stream.
    const ext = path.extname(candidate).toLowerCase();
    return yield* HttpServerResponse.file(candidate, {
      headers: {
        ...(CONTENT_TYPES[ext] ? { "content-type": CONTENT_TYPES[ext] } : {}),
        "cache-control": cacheControl(path.basename(candidate)),
      },
    });
  }).pipe(
    Effect.catch((err) =>
      HttpServerResponse.json(
        { error: "robot_failure", message: String(err) },
        { status: 500 },
      ),
    ),
  );
