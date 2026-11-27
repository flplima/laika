import puppeteer, { type Browser, type Page } from "puppeteer";

import { scaled } from "./stack";

export { scaled, TIMEOUT_SCALE } from "./stack";

/**
 * A real Chromium, driving the real clients against the real api.
 *
 * The web package's own vitest suite already covers the state machine and the
 * rendering in jsdom against a fake server; there is no point repeating that
 * here. What only a browser can tell us is whether the two things jsdom fakes
 * — the network and the renderer — actually work: a live SSE stream over HTTP
 * and a bundle served from the right path.
 */

export interface BrowserSession {
  readonly browser: Browser;
  page(): Promise<Page>;
  close(): Promise<void>;
}

export async function launchBrowser(): Promise<BrowserSession> {
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      // /dev/shm is small in containers, and Chromium falls over rather than
      // degrading when it fills.
      "--disable-dev-shm-usage",
      // A test with two tabs types into the one behind. Chrome pauses a
      // background tab's timers and frames, so the page never answers.
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
    ],
    // Default is 180s for the whole CDP connection; on a loaded machine even
    // `Target.createTarget` (opening a tab) can blow through the default.
    protocolTimeout: scaled(180_000),
    // How long to wait for Chromium to print its DevTools WS endpoint. The
    // 30s default is for a machine that has a spare core to start a browser on.
    timeout: scaled(120_000),
  });

  return {
    browser,
    async page() {
      const page = await browser.newPage();
      page.setDefaultTimeout(scaled(30_000));
      page.setDefaultNavigationTimeout(scaled(60_000));
      await page.setViewport({ width: 900, height: 900 });
      // Console output is where the browser reports a failed bundle load or render crash.
      // Surfacing it turns "the assertion timed out" into an actual cause.
      page.on("console", (msg) => {
        if (msg.type() === "error" && process.env.E2E_VERBOSE) {
          console.error(`[page] ${msg.text()}`);
        }
      });
      page.on("pageerror", (err: unknown) => {
        console.error(`[page error] ${(err as Error)?.message ?? err}`);
      });
      return page;
    },
    async close() {
      await browser.close();
    },
  };
}

/**
 * Wait until the page's rendered text matches, and fail with what WAS on screen.
 *
 * `page.waitForFunction` on its own reports only "waiting failed: timeout",
 * which for a chat app is the least useful sentence possible — the whole
 * question is what the transcript said instead.
 */
export async function waitForText(
  page: Page,
  pattern: RegExp,
  { timeoutMs = 30_000, label = "page" }: { timeoutMs?: number; label?: string } = {},
): Promise<void> {
  timeoutMs = scaled(timeoutMs);
  try {
    await page.waitForFunction(
      (source: string, flags: string) =>
        new RegExp(source, flags).test(document.body.innerText),
      { timeout: timeoutMs, polling: 250 },
      pattern.source,
      pattern.flags,
    );
  } catch {
    const seen = await page.evaluate(() => document.body.innerText).catch(() => "");
    throw new Error(
      `${label}: never rendered ${pattern} within ${timeoutMs}ms.\n` +
        `What was on screen:\n${seen.slice(0, 2000)}`,
    );
  }
}
