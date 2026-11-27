import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The PWA's static half — the manifest, the icons it points at, and the tags in
 * index.html. None of it is imported by the app, so nothing else in this suite
 * would notice a renamed icon or a mistyped path; the failure mode in a browser
 * is that the install option quietly stops being offered, with no console error
 * to go looking for.
 */

const at = (relative: string) =>
  fileURLToPath(new URL(relative, import.meta.url));

const manifest = JSON.parse(
  readFileSync(at("../../public/manifest.webmanifest"), "utf-8"),
) as {
  start_url: string;
  scope: string;
  display: string;
  theme_color: string;
  background_color: string;
  icons: { src: string; sizes: string; purpose: string }[];
};

const indexHtml = readFileSync(at("../../index.html"), "utf-8");
const tokensCss = readFileSync(
  at("../../../client/design/tokens.css"),
  "utf-8",
);

describe("the web app manifest", () => {
  it("is scoped to the origin root, where this app is mounted", () => {
    // packages/core/http/mounts.ts — @laika/client-web holds "/" in dev and prod.
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
  });

  it("offers both an 'any' and a 'maskable' icon of at least 192px", () => {
    const purposes = manifest.icons.map((icon) => icon.purpose);
    expect(purposes).toContain("any");
    expect(purposes).toContain("maskable");
    for (const icon of manifest.icons) {
      expect(Number(icon.sizes.split("x")[0])).toBeGreaterThanOrEqual(192);
    }
  });

  it("points at icons that exist", () => {
    for (const icon of manifest.icons) {
      expect(existsSync(at(`../../public${icon.src}`))).toBe(true);
    }
  });
});

describe("index.html", () => {
  it("links the manifest and an apple-touch-icon that exist", () => {
    expect(indexHtml).toContain('href="/manifest.webmanifest"');

    const hrefs = [...indexHtml.matchAll(/href="(\/icons\/[^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      expect(existsSync(at(`../../public${href}`))).toBe(true);
    }
  });

  /**
   * Regression pin. A manifest link is fetched WITHOUT credentials by default,
   * same-origin included, and in production this origin is behind OAuth2 Proxy
   * — so a cookieless manifest request gets a 302 to the auth host, Chrome has
   * nothing to parse, and "Install" silently stops being offered while the app
   * itself works perfectly. Nothing else in the suite would catch that.
   */
  it("fetches the manifest with credentials, for the auth proxy in prod", () => {
    const link = /<link\b[^>]*rel="manifest"[\s\S]*?\/>/.exec(indexHtml)?.[0];
    expect(link).toBeTruthy();
    expect(link).toContain('crossorigin="use-credentials"');
  });
});

describe("the theme colour", () => {
  /**
   * It is written down three times — the manifest's `theme_color` and
   * `background_color`, and index.html's <meta>. Neither JSON nor a <meta> can
   * read a CSS custom property, so this test stands in for the `var()` that
   * would otherwise keep them honest.
   */
  it("is --laika-background in all three places it has to be written", () => {
    const token = /--laika-background:\s*([^;]+);/.exec(tokensCss)?.[1].trim();
    expect(token).toBeTruthy();

    const meta = /<meta name="theme-color" content="([^"]+)"/.exec(
      indexHtml,
    )?.[1];

    expect(manifest.theme_color).toBe(token);
    expect(manifest.background_color).toBe(token);
    expect(meta).toBe(token);
  });
});
