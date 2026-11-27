import { Context, Effect, Layer } from "effect";
import { HttpError } from "../runtime/runtime.errors";

/**
 * HTTP + content-extraction primitives. Used by skills (via `ctx.http`) and by
 * other services that need to fetch HTML / PDFs and pull text or links out of
 * them without each one re-implementing fetch/parse glue.
 *
 * Kept stateless and dependency-free so it can be `Effect.succeed`'d as a
 * literal service.
 */

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; Laika/0.1; +https://github.com/flplima/laika)";
const DEFAULT_TIMEOUT_MS = 20_000;

export interface FetchOptions {
  readonly init?: RequestInit;
  readonly timeoutMs?: number;
}

const withHeaders = (init?: RequestInit): RequestInit => ({
  ...init,
  headers: {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "*/*",
    ...(init?.headers ?? {}),
  },
});

const doFetch = (
  url: string,
  opts?: FetchOptions,
): Effect.Effect<Response, HttpError> =>
  Effect.tryPromise({
    try: () => {
      const controller = new AbortController();
      const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      return fetch(url, {
        ...withHeaders(opts?.init),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
    },
    catch: (cause) => new HttpError({ url, message: "fetch failed", cause }),
  }).pipe(
    Effect.flatMap((res) =>
      res.ok
        ? Effect.succeed(res)
        : Effect.fail(
            new HttpError({
              url,
              message: `HTTP ${res.status} ${res.statusText}`,
              status: res.status,
            }),
          ),
    ),
  );

const fetchText = (
  url: string,
  opts?: FetchOptions,
): Effect.Effect<string, HttpError> =>
  doFetch(url, opts).pipe(
    Effect.flatMap((res) =>
      Effect.tryPromise({
        try: () => res.text(),
        catch: (cause) =>
          new HttpError({ url, message: "failed to read text body", cause }),
      }),
    ),
  );

const fetchBuffer = (
  url: string,
  opts?: FetchOptions,
): Effect.Effect<Buffer, HttpError> =>
  doFetch(url, opts).pipe(
    Effect.flatMap((res) =>
      Effect.tryPromise({
        try: async () => Buffer.from(await res.arrayBuffer()),
        catch: (cause) =>
          new HttpError({ url, message: "failed to read body", cause }),
      }),
    ),
  );

const fetchJson = <T = unknown>(
  url: string,
  opts?: FetchOptions,
): Effect.Effect<T, HttpError> =>
  doFetch(url, opts).pipe(
    Effect.flatMap((res) =>
      Effect.tryPromise({
        try: () => res.json() as Promise<T>,
        catch: (cause) =>
          new HttpError({ url, message: "failed to parse json", cause }),
      }),
    ),
  );

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const decodeEntities = (s: string): string =>
  s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });

/**
 * Crude but dependency-free HTML → plain text. Strips `<script>`/`<style>`
 * blocks first, then all tags, collapses whitespace, decodes common entities.
 * Good enough for "feed the readable text to an LLM"; not a layout-aware
 * renderer.
 */
const extractTextFromHtml = (html: string): string => {
  const noScript = html.replace(
    /<(script|style|noscript)[\s\S]*?<\/\1>/gi,
    " ",
  );
  const noTags = noScript.replace(/<[^>]+>/g, " ");
  const collapsed = noTags.replace(/\s+/g, " ").trim();
  return decodeEntities(collapsed);
};

export interface ExtractedLink {
  readonly href: string;
  readonly text: string;
}

export interface ExtractLinksOptions {
  /** Only return links whose `href` matches this pattern. */
  readonly match?: RegExp;
  /** Resolve relative hrefs against this base URL. */
  readonly baseUrl?: string;
  /** Drop duplicates by href (preserves first occurrence). Default true. */
  readonly dedupe?: boolean;
}

/**
 * Extract `<a href="…">…</a>` pairs from a chunk of HTML. Returns them in
 * document order — for many sites (including WordPress archives) that means
 * "newest first" without further sorting.
 */
const extractLinks = (
  html: string,
  opts?: ExtractLinksOptions,
): ReadonlyArray<ExtractedLink> => {
  const anchorRe = /<a\s+[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const out: ExtractedLink[] = [];
  const seen = new Set<string>();
  const dedupe = opts?.dedupe ?? true;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null) {
    let href = m[1];
    if (opts?.match && !opts.match.test(href)) continue;
    if (opts?.baseUrl) {
      try {
        href = new URL(href, opts.baseUrl).toString();
      } catch {
        // keep raw href
      }
    }
    if (dedupe) {
      if (seen.has(href)) continue;
      seen.add(href);
    }
    const text = decodeEntities(
      m[2]
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    );
    out.push({ href, text });
  }
  return out;
};

// ---------------------------------------------------------------------------
// PDF helpers
// ---------------------------------------------------------------------------

/**
 * PDF text extraction, one child process per document.
 *
 * pdf-parse bundles a 2018-era pdf.js and runs it with its worker disabled,
 * which makes the library single-shot: the FIRST document a process parses
 * succeeds and every one after it fails, whatever it is. Clearing the require
 * cache does not help — the state that survives is pdf.js's own globals — and
 * two parses in flight together corrupt each other outright. The failure is
 * quiet and misleading: "InvalidPDFException: Invalid PDF structure" on a file
 * that opens perfectly on its own.
 *
 * A mail with two attachments is enough to hit it, so each document is parsed
 * in a short-lived `node -e` child instead. That costs a couple of hundred
 * milliseconds of startup and buys a guaranteed-clean parser every time; it
 * also sidesteps the same library misbehaving under `tsx`, which is how the dev
 * server runs.
 *
 * Encrypted files are handled in the child too, since the password has to be
 * given at `getDocument` time.
 */

/**
 * pdf-parse ships four pdf.js builds and defaults to v1.10.100. The newest has
 * the widest decryption coverage, so the encrypted path asks for it by name.
 * Verified locally against RC4-128; the AES revisions are taken on pdf.js's
 * word, since Ghostscript will only *produce* revisions 2 and 3.
 */
const PDF_CRYPTO_VERSION = "v2.0.550";

/**
 * True when the file carries an /Encrypt entry, i.e. it needs a password.
 *
 * Worth checking before anything else touches the bytes: an encrypted PDF is
 * unreadable both to text extraction and to the vision models, and both fail
 * with messages that describe the symptom rather than the cause.
 */
const isEncryptedPdf = (buf: Buffer): boolean =>
  buf.subarray(0, 5).toString("latin1") === "%PDF-" &&
  buf.includes(Buffer.from("/Encrypt"));

export interface PdfTextOptions {
  /**
   * Passwords to try, in order, when the document is encrypted. The first that
   * opens it wins; if none do, the error says how many were tried, so a wrong
   * password reads differently from a corrupt file.
   */
  passwords?: readonly string[];
}

/**
 * Marks the child's answer in its stdout.
 *
 * pdf.js writes its own diagnostics ("Warning: Invalid stream…", "Indexing all
 * PDF objects") through console.log, so stdout is shared with the library and
 * cannot be assumed to hold only the result. The child redirects console to
 * stderr AND prefixes its JSON with this, so a library that finds another way
 * to print still cannot corrupt the answer. Learned from production: the first
 * real boleto came back as "child returned unreadable output".
 */
const PDF_RESULT_MARK = "\u0001pdf-result:";

/** Runs inside the child. Kept as a string so nothing has to be built or copied. */
const PDF_CHILD_SCRIPT = `
for (const k of ["log", "warn", "info", "debug"]) {
  console[k] = (...a) => process.stderr.write(a.join(" ") + "\\n");
}
const parse = require(process.argv[1]);
const passwords = JSON.parse(process.argv[2]);
const version = process.argv[3];
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", async () => {
  const data = Buffer.concat(chunks);
  const done = (o) => process.stdout.write("\u0001pdf-result:" + JSON.stringify(o));
  // pdf.js may take ownership of what it is handed, so every attempt gets its
  // own zero-offset copy rather than a view into Node's shared buffer pool.
  const own = () => Buffer.from(new Uint8Array(data));
  const encrypted =
    data.subarray(0, 5).toString("latin1") === "%PDF-" &&
    data.includes(Buffer.from("/Encrypt"));

  // The FIRST getDocument in a process can fail on a file that parses perfectly
  // on the next call — observed in production as InvalidPDFException from the
  // correct password, with the wrong ones that followed reporting an honest
  // PasswordException. So the whole sequence runs twice before giving up; the
  // second round is free in the failure case and never reached in the good one
  // on a warmed-up parser.
  let last = null;
  for (let round = 0; round < 2; round++) {
    try {
      if (!encrypted) return done({ text: (await parse(own())).text });
      let wrongOnly = true;
      for (const password of passwords) {
        try {
          return done({
            text: (await parse({ data: own(), password }, { version })).text,
          });
        } catch (e) {
          if (!e || e.name !== "PasswordException") { wrongOnly = false; last = e; }
        }
      }
      // Every password was rejected as wrong — a second round cannot help.
      if (wrongOnly) return done({ error: "wrong-password" });
    } catch (e) {
      last = e;
    }
  }
  done({ error: String((last && last.message) || last || "pdf could not be read") });
});
`;

/**
 * Parses are also serialised, so a message with five attachments spawns five
 * children one after another rather than all at once.
 */
let pdfQueue: Promise<unknown> = Promise.resolve();
const serialised = <A>(work: () => Promise<A>): Promise<A> => {
  const next = pdfQueue.then(work, work);
  // Keep the chain alive but unrejected, or one failure poisons every later job.
  pdfQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

const runPdfChild = (
  buf: Buffer,
  passwords: readonly string[],
  timeoutMs: number,
): Promise<string> =>
  new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { spawn } = require("node:child_process") as typeof import("node:child_process");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const parserPath = require.resolve("pdf-parse");

    const child = spawn(
      process.execPath,
      [
        "-e",
        PDF_CHILD_SCRIPT,
        parserPath,
        JSON.stringify(passwords),
        PDF_CRYPTO_VERSION,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("pdf parse timed out"));
    }, timeoutMs);

    child.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const marked = out.lastIndexOf(PDF_RESULT_MARK);
      if (marked === -1) {
        reject(
          new Error(
            `pdf parse child exited ${code} without a result` +
              `${err ? `: ${err.slice(0, 300)}` : ""}`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(
          out.slice(marked + PDF_RESULT_MARK.length),
        ) as { text?: string; error?: string };
        if (parsed.error === "wrong-password") {
          reject(
            new Error(
              `pdf is password-protected and none of the ${passwords.length} ` +
                "configured passwords opened it",
            ),
          );
        } else if (parsed.error) reject(new Error(parsed.error));
        else resolve(parsed.text ?? "");
      } catch {
        reject(new Error("pdf parse child returned unreadable output"));
      }
    });

    child.stdin.on("error", () => {
      /* the child died first; `close` reports it */
    });
    child.stdin.end(buf);
  });

const extractTextFromPdf = (
  buf: Buffer,
  opts?: PdfTextOptions,
): Effect.Effect<string, HttpError> =>
  Effect.tryPromise({
    try: () =>
      serialised(async () => {
        const passwords = opts?.passwords ?? [];
        if (isEncryptedPdf(buf) && passwords.length === 0) {
          throw new Error(
            "pdf is password-protected and no passwords were given",
          );
        }
        return runPdfChild(buf, passwords, 90_000);
      }),
    catch: (cause) =>
      new HttpError({ url: "(buffer)", message: "pdf parse failed", cause }),
  });

/** One-shot fetch + parse — what most callers actually want. */
const fetchPdfText = (
  url: string,
  opts?: FetchOptions,
): Effect.Effect<string, HttpError> =>
  fetchBuffer(url, opts).pipe(Effect.flatMap(extractTextFromPdf));

const makeHttp = Effect.succeed({
    description:
      "HTTP fetching plus content extraction — fetch text/JSON/PDF/raw bytes, " +
      "strip HTML to readable text, and pull out links. Skills' window to the " +
      "web.",
    fetchText,
    fetchBuffer,
    fetchJson,
    fetchPdfText,
    extractTextFromHtml,
    extractTextFromPdf,
    isEncryptedPdf,
    extractLinks,
  });

export class Http extends Context.Service<
  Http,
  Effect.Success<typeof makeHttp>
>()("Http") {
  static readonly Default = Layer.effect(Http)(makeHttp);
}