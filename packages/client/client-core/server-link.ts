/**
 * Links to the app's own server, opened inside the app.
 *
 * Behind an auth proxy a server link handed to the system browser lands on a
 * login page: the browser does not carry the app's credentials (the native
 * apps sign their requests). So a native app opens such a link in its sheet,
 * fetched by its own signed `fetch`, and shows what came back as text: a call
 * transcript as turns, markdown and plain text as they are, other JSON
 * pretty-printed. Links to other sites, and what cannot be text (an image, a
 * PDF), still open outside the app.
 *
 * Pure: the iOS runtime decides with {@link serverLinkTarget}, and
 * `ServerEvents.fetchDocument` formats with {@link documentForSheet}.
 */

/** Files that cannot be shown as text, by extension: they open outside. */
const BINARY_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "avif",
  "heic",
  "pdf",
  "webm",
  "ogg",
  "mp3",
  "m4a",
  "wav",
  "mp4",
  "mov",
  "zip",
]);

export interface SheetLink {
  /** What the sheet fetches: the link, made absolute. */
  readonly url: string;
  /** The sheet's title. */
  readonly title: string;
}

const originOf = (url: string): string | null => {
  const m = /^(https?:\/\/[^/?#]+)/i.exec(url.trim());
  return m ? m[1]!.toLowerCase() : null;
};

const lastSegment = (path: string): string => {
  const clean = path.split(/[?#]/)[0]!.replace(/\/+$/, "");
  const seg = clean.slice(clean.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
};

const extensionOf = (path: string): string => {
  const seg = lastSegment(path);
  const dot = seg.lastIndexOf(".");
  return dot > 0 ? seg.slice(dot + 1).toLowerCase() : "";
};

/**
 * Where a tapped link goes: the sheet (a {@link SheetLink}) when it points at
 * one of the app's servers (`apiBases`, each `<origin>/api`) and can be shown
 * as text; `null` when it opens outside the app, as before.
 *
 * A server-relative link (`/api/assets/…`) hangs off the first base, and
 * stays relative with none.
 * `title` is the label the link came with (an attachment's name); without
 * one, the file's name.
 */
export const serverLinkTarget = (
  raw: string,
  apiBases: ReadonlyArray<string>,
  title?: string | null,
): SheetLink | null => {
  const link = raw.trim();
  if (!link) return null;
  const origins = apiBases
    .map(originOf)
    .filter((o): o is string => o !== null);
  let url: string;
  if (link.startsWith("/") && !link.startsWith("//")) {
    // Without a base it stays relative: the fetch hangs it off the server.
    url = origins.length > 0 ? `${origins[0]}${link}` : link;
  } else {
    const origin = originOf(link);
    if (!origin || !origins.includes(origin)) return null;
    url = link;
  }
  const path = url.replace(/^https?:\/\/[^/?#]+/i, "") || "/";
  // Only the API serves documents; the web app at `/` is a page, not text.
  if (!/^\/(api|public)\//.test(path)) return null;
  if (BINARY_EXTENSIONS.has(extensionOf(path))) return null;
  const name = title?.trim() || lastSegment(path) || "Document";
  return { url, title: name };
};

// ── Formatting what came back ──────────────────────────────────────────────

/** A turn of a call transcript, as the server stores it (`EndedCall`). */
interface TranscriptTurn {
  readonly speaker: string;
  readonly text: string;
}

interface StoredCall {
  readonly mode?: unknown;
  readonly startedAt?: unknown;
  readonly durationSec?: unknown;
  readonly transcript: ReadonlyArray<TranscriptTurn>;
}

const isStoredCall = (value: unknown): value is StoredCall => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const t = (value as { transcript?: unknown }).transcript;
  return (
    Array.isArray(t) &&
    t.every(
      (turn) =>
        !!turn &&
        typeof turn === "object" &&
        typeof (turn as TranscriptTurn).speaker === "string" &&
        typeof (turn as TranscriptTurn).text === "string",
    )
  );
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** `2026-12-22 18:40`, in the device's time zone. */
export const formatCallDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

const formatLength = (sec: number): string => {
  const whole = Math.max(0, Math.floor(sec));
  return `${Math.floor(whole / 60)}:${pad2(whole % 60)}`;
};

/** `english__practice` → `practice`: the mode as its plugin named it. */
const modeName = (mode: unknown): string | null => {
  if (typeof mode !== "string" || !mode.trim()) return null;
  const at = mode.lastIndexOf("__");
  return at >= 0 ? mode.slice(at + 2) : mode;
};

/** One line, so a turn's text cannot open a markdown block of its own. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * A stored call as something to read: the mode, the date and the length on
 * top, then each turn as `**You:** …` / `**Laika:** …`.
 */
export const formatCallTranscript = (call: StoredCall): string => {
  const head = [
    modeName(call.mode),
    typeof call.startedAt === "number" ? formatCallDate(call.startedAt) : null,
    typeof call.durationSec === "number" ? formatLength(call.durationSec) : null,
  ].filter((s): s is string => !!s);
  const turns = call.transcript
    .map((turn) => ({ ...turn, text: oneLine(turn.text) }))
    .filter((turn) => turn.text.length > 0)
    .map(
      (turn) => `**${turn.speaker === "user" ? "You" : "Laika"}:** ${turn.text}`,
    );
  return [
    ...(head.length > 0 ? [`📞 ${head.join(" · ")}`] : []),
    ...(turns.length > 0 ? turns : ["_Nobody said anything._"]),
  ].join("\n\n");
};

const NOT_TEXT = /^(image|audio|video)\/|^application\/(pdf|octet-stream|zip)/i;

/** Thrown, as its message, when what came back cannot be shown. */
export const NOT_TEXT_MESSAGE = "This file can't be shown here.";

/**
 * A fetched document as the sheet's markdown, or an Error with a sentence for
 * the sheet when it cannot be shown (`null` content type: unknown).
 */
export const documentForSheet = (
  text: string,
  contentType: string | null,
): string | Error => {
  const type = (contentType ?? "").toLowerCase();
  if (NOT_TEXT.test(type)) return new Error(NOT_TEXT_MESSAGE);
  // A server that does not say (or says text/plain) may still send JSON.
  const looksJson =
    type.includes("json") ||
    ((!type || type.startsWith("text/plain")) &&
      /^\s*[[{]/.test(text) &&
      /[\]}]\s*$/.test(text));
  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    if (isStoredCall(parsed)) return formatCallTranscript(parsed);
    return `\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``;
  }
  return text;
};

/** A failed fetch as one plain sentence for the sheet. */
export const sheetErrorText = (status: number): string =>
  status === 404 || status === 410
    ? "This is no longer on the server."
    : status === 401 || status === 403
      ? "The server would not let the app read this."
      : `The server could not send this (HTTP ${status}).`;
