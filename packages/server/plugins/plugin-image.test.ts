import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import {
  collectPluginTools,
  makePluginToolbox,
  pinnedToolsFor,
  PLUGIN_TOOLS_INLINE,
} from "./plugin-tools";
import { registerPlugin, type Plugin } from "./make-plugin";
import type { HandlerContextBase, SharedPluginTool } from "./plugins.context";

// The plugin lives outside this package (repo-root plugins/), so it is loaded
// by path: a static import would pull it into the server's own compile.
const pluginFile = (name: string): string =>
  path.resolve(__dirname, "../../../plugins/image", name);
/* eslint-disable @typescript-eslint/no-explicit-any */
let clampWidth: any, dataUrl: any, drawingDocument: any, fileName: any;
let generationBody: any, imageSize: any, readGeneration: any, stripDocument: any;
let imagePlugin: Plugin;

beforeAll(async () => {
  ({
    clampWidth,
    dataUrl,
    drawingDocument,
    fileName,
    generationBody,
    imageSize,
    readGeneration,
    stripDocument,
  } = await import(pluginFile("_image.ts")));
  imagePlugin = (await import(pluginFile("image.plugin.ts"))).default;
});

describe("the image plugin", () => {
  it("shares draw and generate, pinned and free to run", () => {
    const { tools } = collectPluginTools([imagePlugin], []);
    expect(tools.map((t) => t.name)).toEqual(["image__draw", "image__generate"]);
    expect(tools.every((t) => t.tool.pinned && t.tool.policy === "free")).toBe(true);
  });

  it("keeps a pinned tool a tool of its own past the inline limit", () => {
    const filler: SharedPluginTool[] = Array.from(
      { length: PLUGIN_TOOLS_INLINE + 1 },
      (_, i) => ({
        name: `echo_${i}`,
        description: `Echo ${i}.`,
        readOnly: true,
        execute: async () => "ok",
      }),
    );
    const { tools } = collectPluginTools(
      [registerPlugin("demo", {}, { tools: filler }), imagePlugin],
      [],
    );
    const box = makePluginToolbox(tools, () => ({}) as HandlerContextBase);
    expect(box.tools.map((t) => t.name)).toEqual([
      "image__draw",
      "image__generate",
      "use_tool",
    ]);
    expect(box.search?.("echo").some((t) => t.name.startsWith("image__"))).toBe(false);
  });

  it("goes to another plugin's own agent, but not twice and not to itself", () => {
    const { tools } = collectPluginTools([imagePlugin], []);
    const ctx = () => ({}) as HandlerContextBase;
    const names = (plugin: string, given: string[]) =>
      pinnedToolsFor(plugin, given.map((name) => ({ name })), tools, ctx).map((t) => t.name);
    expect(names("weather", ["get_forecast"])).toEqual(["image__draw", "image__generate"]);
    expect(names("weather", ["image__draw"])).toEqual(["image__generate"]);
    expect(names("image", [])).toEqual([]);
  });

  it("renders the markup alone, with no script and nothing fetched", () => {
    const doc = drawingDocument(
      '```html\n<!doctype html><html><body><h1>Oi</h1><script>fetch("http://x")</script></body></html>\n```',
    );
    expect(doc).toContain('<div id="canvas"><h1>Oi</h1></div>');
    expect(doc).not.toContain("fetch(");
    expect(doc).toContain("default-src 'none'");
    expect(
      stripDocument('<img src="https://x/y.png"><img alt="a" src="data:image/png;base64,AA">'),
    ).toBe('<img alt="a" src="data:image/png;base64,AA">');
    expect(stripDocument("<svg><title>x</title><circle/></svg>")).toBe(
      "<svg><circle/></svg>",
    );
    expect(Buffer.from(dataUrl("é").split(",")[1]!, "base64").toString("utf8")).toBe("é");
  });

  it("clamps the width and names the file after the caption", () => {
    expect([clampWidth(undefined), clampWidth(10), clampWidth(5000), clampWidth(640.4)]).toEqual([
      480, 280, 1200, 640,
    ]);
    expect(fileName("Mapa da viagem: Lisboa!", "png")).toBe("mapa-da-viagem-lisboa.png");
    expect(fileName(undefined, "jpg")).toBe("image.jpg");
  });

  it("reads the size of a PNG and of a JPEG from the header", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(960, 16);
    png.writeUInt32BE(1400, 20);
    expect(imageSize(png)).toEqual({ width: 960, height: 1400 });
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03,
      0x00, 0x05, 0x60, 0x03, 0x01, 0x22,
    ]);
    expect(imageSize(jpeg)).toEqual({ width: 1376, height: 768 });
    expect(imageSize(Buffer.from("not an image"))).toBeNull();
  });

  it("asks for an image only, and says why when none comes back", () => {
    expect(generationBody("a bike", "16:9").generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "16:9" },
    });
    expect(generationBody("a bike", undefined).generationConfig).toEqual({
      responseModalities: ["IMAGE"],
    });
    const ok = readGeneration({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "aGk=" } }] } },
      ],
    });
    expect(ok).toMatchObject({ ok: true, mimeType: "image/jpeg" });
    expect(readGeneration({ error: { message: "quota" } })).toEqual({ ok: false, why: "quota" });
    expect(readGeneration({ candidates: [{ finishReason: "SAFETY" }] })).toEqual({
      ok: false,
      why: "SAFETY",
    });
    expect(readGeneration(null)).toEqual({ ok: false, why: "the model returned no image" });
  });
});
