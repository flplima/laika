import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { Attachment, UrlAttachment } from "@laika/shared/attachment";

/**
 * GET /api/url-metadata?url=<href> — fetch a page and extract its link
 * metadata (Open Graph title/description/image + site name) so the client can
 * render a rich link card. Best-effort: on any fetch/parse failure it still
 * returns a usable `{ kind: "url", url }` descriptor.
 */

const USER_AGENT =
  "Mozilla/5.0 (compatible; Laika/0.1; +https://github.com/flplima/laika)";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 500_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
};

const decodeEntities = (s: string): string =>
  s.replace(/&(#x?[0-9a-f]+|[a-z0-9]+);/gi, (match, entity: string) => {
    if (/^#x/i.test(entity)) {
      const code = parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith("#")) {
      const code = parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });

const metaContent = (html: string, prop: string): string | undefined => {
  const p = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re1 = new RegExp(
    `<meta[^>]+(?:property|name)=["']${p}["'][^>]*?content=["']([^"']*)["']`,
    "i",
  );
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']*)["'][^>]*?(?:property|name)=["']${p}["']`,
    "i",
  );
  const raw = html.match(re1)?.[1] ?? html.match(re2)?.[1];
  return raw !== undefined ? decodeEntities(raw).trim() : undefined;
};

const titleTag = (html: string): string | undefined => {
  const raw = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return raw !== undefined ? decodeEntities(raw).trim() : undefined;
};

const absolutize = (
  href: string | undefined,
  base: string,
): string | undefined => {
  if (!href) return undefined;
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
};

const fetchMeta = (target: string): Effect.Effect<Partial<UrlAttachment>> =>
  Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      const res = await fetch(target, {
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,*/*" },
        signal: controller.signal,
        redirect: "follow",
      }).finally(() => clearTimeout(timer));
      const html = (await res.text()).slice(0, MAX_HTML_BYTES);
      const meta: Partial<UrlAttachment> = {};
      const title = metaContent(html, "og:title") ?? titleTag(html);
      const description =
        metaContent(html, "og:description") ?? metaContent(html, "description");
      const image = absolutize(metaContent(html, "og:image"), target);
      const siteName =
        metaContent(html, "og:site_name") ?? new URL(target).hostname;
      if (title) meta.title = title;
      if (description) meta.description = description;
      if (image) meta.image = image;
      if (siteName) meta.siteName = siteName;
      return meta;
    },
    catch: (cause) => cause,
  }).pipe(Effect.catch(() => Effect.succeed({} as Partial<UrlAttachment>)));

export const getUrlMetadataHandler = Effect.gen(function* () {
  const params = yield* HttpServerRequest.ParsedSearchParams;
  const raw = params.url;
  const target = typeof raw === "string" ? raw : (raw?.[0] ?? null);
  if (!target || !/^https?:\/\//i.test(target)) {
    return yield* HttpServerResponse.json(
      { error: "invalid_url" },
      { status: 400 },
    );
  }
  const meta = yield* fetchMeta(target);
  const attachment: Attachment = { kind: "url", url: target, ...meta };
  return yield* HttpServerResponse.json(attachment, { status: 200 });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "url_metadata_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.get./api/url-metadata"),
);
