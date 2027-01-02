/**
 * The two ways Laika makes a picture: drawing (HTML or SVG, rendered in the
 * headless browser) and generating (an image model). Kept apart from the
 * plugin so the pure parts can be tested without a browser or a key.
 */

/** The narrowest and widest a drawing may be, in CSS pixels. */
export const MIN_WIDTH = 280;
export const MAX_WIDTH = 1200;
/** A phone's width: the default, since that is where most answers are read. */
export const DEFAULT_WIDTH = 480;
/** Taller than this and the drawing is cut: nobody scrolls an image that long. */
export const MAX_HEIGHT = 6000;
/** The most markup a drawing may be. */
export const MAX_MARKUP = 200_000;

export const clampWidth = (width: number | undefined): number =>
  Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width ?? DEFAULT_WIDTH)));

/**
 * Nothing the drawing asks for leaves the page: no script runs and nothing is
 * fetched, so markup a model wrote cannot reach the network the server is on.
 * Styles, fonts and images must be inline (`data:`).
 */
const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const BASE_STYLE = `
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #ffffff; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
      "Helvetica Neue", Arial, "Noto Sans", sans-serif, "Apple Color Emoji",
      "Noto Color Emoji";
    font-size: 16px; line-height: 1.45; color: #1f2328;
  }
  #canvas { padding: 20px; overflow: hidden; }
  #canvas > svg { display: block; max-width: 100%; height: auto; }
  h1, h2, h3 { margin: 0 0 12px; line-height: 1.2; }
  h1 { font-size: 22px; } h2 { font-size: 18px; } h3 { font-size: 16px; }
  p { margin: 0 0 10px; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #d0d7de; }
`;

/** What the model wrote, without a document around it. */
export const stripDocument = (markup: string): string =>
  markup
    .replace(/^\s*```(?:html|svg|xml)?\s*\n?/i, "")
    .replace(/\n?```\s*$/, "")
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*>/gi, "")
    .replace(/<title\b[\s\S]*?<\/title\s*>/gi, "")
    // An image that is not inline cannot load: drop it, not its broken icon.
    .replace(/<img\b(?![^>]*\bsrc\s*=\s*["']?data:)[^>]*>/gi, "")
    .trim();

/** The page the browser renders: the markup in a fixed-width canvas. */
export const drawingDocument = (markup: string): string => `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>${BASE_STYLE}</style></head>
<body><div id="canvas">${stripDocument(markup)}</div></body></html>`;

export const dataUrl = (html: string): string =>
  `data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`;

/** Width and height of a PNG or JPEG, from its header; null when neither. */
export const imageSize = (
  bytes: Uint8Array,
): { width: number; height: number } | null => {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    const length = b.readUInt16BE(at + 2);
    // SOF0..SOF15, minus the three that are not frame headers.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    }
    at += 2 + length;
  }
  return null;
};

/** A filename from a caption: `mapa-da-viagem.png`. */
export const fileName = (caption: string | undefined, ext: string): string => {
  const slug = (caption ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${slug || "image"}.${ext}`;
};

export const ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4"] as const;
export type Aspect = (typeof ASPECTS)[number];

/** The request body the Gemini image models take. */
export const generationBody = (prompt: string, aspect: Aspect | undefined) => ({
  contents: [{ parts: [{ text: prompt }] }],
  generationConfig: {
    responseModalities: ["IMAGE"],
    ...(aspect ? { imageConfig: { aspectRatio: aspect } } : {}),
  },
});

interface GenerationAnswer {
  readonly error?: { readonly message?: string };
  readonly promptFeedback?: { readonly blockReason?: string };
  readonly candidates?: ReadonlyArray<{
    readonly finishReason?: string;
    readonly content?: {
      readonly parts?: ReadonlyArray<{
        readonly text?: string;
        readonly inlineData?: { readonly mimeType?: string; readonly data?: string };
      }>;
    };
  }>;
}

/** The image in a generation answer, or why there is none. */
export const readGeneration = (
  answer: unknown,
): { ok: true; bytes: Buffer; mimeType: string } | { ok: false; why: string } => {
  const a = (answer ?? {}) as GenerationAnswer;
  if (a.error?.message) return { ok: false, why: a.error.message };
  const candidate = a.candidates?.[0];
  const part = candidate?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) {
    const said = candidate?.content?.parts?.find((p) => p.text)?.text;
    return {
      ok: false,
      why:
        a.promptFeedback?.blockReason ??
        said ??
        candidate?.finishReason ??
        "the model returned no image",
    };
  }
  return {
    ok: true,
    bytes: Buffer.from(part.inlineData.data, "base64"),
    mimeType: part.inlineData.mimeType ?? "image/png",
  };
};
