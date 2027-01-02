import { Schema } from "effect";
import {
  registerPlugin,
  type Attachment,
  type SharedPluginTool,
} from "laika/plugins";
import {
  ASPECTS,
  MAX_HEIGHT,
  MAX_MARKUP,
  clampWidth,
  dataUrl,
  drawingDocument,
  fileName,
  generationBody,
  imageSize,
  readGeneration,
  type Aspect,
} from "./_image";

/**
 * Answers with a picture. Two tools, shared with Laika and her threads:
 *
 * - `draw`: the model writes HTML or SVG and gets a screenshot of it in the
 *   chat. For anything with structure: a chart, a diagram, a map, a timeline,
 *   a table, a plan. Exact, cheap, and the text in it is real text.
 * - `generate`: an image model paints from a description. For a picture of
 *   something: an illustration, a cover, a concept.
 *
 * Each sends the image as a message of its own, so the answer that follows
 * is only what is left to say.
 */

const IMAGE_MODEL = () => process.env.IMAGE_MODEL?.trim() || "gemini-3.1-flash-image";
const GEMINI_KEY = () =>
  process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim();

const withSize = (attachment: Attachment, bytes: Uint8Array): Attachment => {
  const size = imageSize(bytes);
  return attachment.kind === "image" && size ? { ...attachment, ...size } : attachment;
};

const SENT =
  "The image is in the chat now, above your answer. Do not describe it again " +
  "or say how it was made: add one short line if something is left to say, or nothing.";

const draw: SharedPluginTool<{ markup: string; width?: number; caption?: string }> = {
  name: "draw",
  pinned: true,
  policy: "free",
  title: "Draw an image",
  description:
    "Answer with a picture you draw: write HTML or SVG and the user gets a " +
    "screenshot of it in the chat. Use it whenever a picture says it better " +
    "than text: a chart of numbers, a diagram of a flow or a system, a simple " +
    "map of places and a route, a timeline or plan, a comparison table, a " +
    "floor plan, a step-by-step explainer. Prefer it to `generate` for " +
    "anything with labels, numbers or structure. Rules: static markup only " +
    "(no scripts, no external images, fonts or stylesheets; inline CSS and " +
    "inline SVG); the canvas has a white background, 20px padding and a " +
    "system font; draw for a phone: vertical layouts, top to bottom, text of " +
    "14px or more, no wide tables; write labels in the user's language; use " +
    "only data you have, never invent numbers.",
  parameters: Schema.Struct({
    markup: Schema.String.annotate({
      description:
        "The HTML fragment or <svg> element to render: what goes inside <body>.",
    }),
    width: Schema.optional(
      Schema.Number.annotate({
        description:
          "Canvas width in CSS pixels, 280 to 1200. Default 480 (a phone). " +
          "Go wider only for a map or a wide diagram.",
      }),
    ),
    caption: Schema.optional(
      Schema.String.annotate({
        description: "One short line shown with the image, in the user's language.",
      }),
    ),
  }),
  execute: async ({ markup, width, caption }, ctx) => {
    if (markup.length > MAX_MARKUP) {
      return { error: `The markup is too long (${markup.length} characters, ${MAX_MARKUP} at most).` };
    }
    const w = clampWidth(width);
    const png = await ctx.browser.open(async (page) => {
      await page.setViewportSize(w, 800, { deviceScaleFactor: 2 });
      await page.goto(dataUrl(drawingDocument(markup)), { waitUntil: "load" });
      const measured = await page.evaluate<number>(
        "Math.ceil(document.getElementById('canvas').getBoundingClientRect().height)",
      );
      const h = Math.min(MAX_HEIGHT, Math.max(40, Number(measured) || 40));
      await page.setViewportSize(w, h, { deviceScaleFactor: 2 });
      return page.screenshot({ clip: { x: 0, y: 0, width: w, height: h } });
    });
    const stored = await ctx.assets.store(png, {
      mimeType: "image/png",
      filename: fileName(caption, "png"),
    });
    await ctx.reply(caption?.trim() ?? "", { attachments: [withSize(stored, png)] });
    return { sent: true, note: SENT };
  },
};

const generate: SharedPluginTool<{ prompt: string; aspect?: Aspect; caption?: string }> = {
  name: "generate",
  pinned: true,
  policy: "free",
  title: "Generate an image",
  description:
    "Answer with a picture an image model paints from your description; the " +
    "user gets it in the chat. Use it for a picture OF something: an " +
    "illustration, a cover, a concept of an object or a place, an icon. Not " +
    "for charts, diagrams, maps or anything with exact labels or numbers: " +
    "`draw` those. Takes about ten seconds.",
  parameters: Schema.Struct({
    prompt: Schema.String.annotate({
      description:
        "What to paint, in detail: subject, setting, style, light, colors. " +
        "Say what text, if any, must appear, and in which language.",
    }),
    aspect: Schema.optional(
      Schema.Literals(ASPECTS).annotate({
        description: "Shape of the image. Default 1:1; 9:16 fills a phone.",
      }),
    ),
    caption: Schema.optional(
      Schema.String.annotate({
        description: "One short line shown with the image, in the user's language.",
      }),
    ),
  }),
  execute: async ({ prompt, aspect, caption }, ctx) => {
    const key = GEMINI_KEY();
    if (!key) {
      return { error: "Generating images needs GOOGLE_GENERATIVE_AI_API_KEY. `draw` works without it." };
    }
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${IMAGE_MODEL()}:generateContent`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(generationBody(prompt, aspect)),
        signal: AbortSignal.timeout(120_000),
      },
    );
    const image = readGeneration(await res.json().catch(() => null));
    if (!image.ok) return { error: `No image: ${image.why}` };
    const ext = image.mimeType.includes("jpeg") ? "jpg" : "png";
    const stored = await ctx.assets.store(image.bytes, {
      mimeType: image.mimeType,
      filename: fileName(caption, ext),
    });
    await ctx.reply(caption?.trim() ?? "", {
      attachments: [withSize(stored, image.bytes)],
    });
    return { sent: true, note: SENT };
  },
};

export default registerPlugin("image", {}, { emoji: "🖼️", tools: [draw, generate] });
