import type { Page } from "puppeteer";

import { startStack, type Stack } from "./harness/stack";
import {
  launchBrowser,
  scaled,
  waitForText,
  type BrowserSession,
} from "./harness/browser";

/**
 * The browser client (`@laika/client-web`, served at the origin root) against the real
 * local api: a real Chromium, a real HTTP POST, a real SSE stream.
 *
 * `packages/web/src/__tests__` already covers this app's behaviour in jsdom
 * against a scripted server. What is only true here is the integration: that
 * the composer's submit reaches an api that answers, that the answer comes back
 * down a live `text/event-stream`, and that a reload of a client which persists
 * nothing is re-served the whole conversation from the server's log.
 */

// Hooks get their own timeout, and it is the one that matters: booting core
// (skills + the classifier model + Vite compiling the app on first request) is
// far slower than any single assertion, and the default applies to
// `beforeAll` too — so a slow machine fails in the hook and every test in the
// file reports the same useless message.
vi.setConfig({ testTimeout: scaled(300_000), hookTimeout: scaled(300_000) });
const BOOT_TIMEOUT = scaled(600_000);

let stack: Stack;
let session: BrowserSession;

beforeAll(async () => {
  // Core serves this app itself through in-process Vite.
  stack = await startStack();
  session = await launchBrowser();
}, BOOT_TIMEOUT);

afterAll(async () => {
  await session?.close();
  await stack?.stop();
}, scaled(120_000));

/** Open the web client and wait until its composer is interactive. */
const openChat = async (): Promise<Page> => {
  const page = await session.page();
  await page.goto(stack.baseUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector(".composer__input", { timeout: scaled(60_000) });
  return page;
};

const send = async (page: Page, text: string): Promise<void> => {
  // Typing goes to the focused tab: with two open, the one behind gets none.
  await page.bringToFront();
  await page.click(".composer__input");
  await page.type(".composer__input", text);
  // Enter sends; the app's own keydown handler, not a synthetic submit.
  await page.keyboard.press("Enter");
};

describe("web client: send and receive", () => {
  it("sends a message and renders the server's reply", async () => {
    const page = await openChat();
    const content = "zzq web probe 5120 from the e2e suite";

    await send(page, content);

    // Shown immediately as a pending bubble — before any server round trip.
    await waitForText(page, new RegExp(content), { label: "web" });
    // Submitting clears the draft.
    expect(
      await page.$eval(".composer__input", (el) => (el as HTMLTextAreaElement).value),
    ).toBe("");

    // And the reply comes back over the live stream. `[fake-ai]` is the offline
    // provider's marker (packages/server/core/language-model.fake.ts): its presence proves
    // both that the real pipeline ran and that no vendor was billed for it.
    await waitForText(page, /\[fake-ai\]/, { timeoutMs: 90_000, label: "web" });

    const transcript = await page.evaluate(() => document.body.innerText);
    // The reply quotes the message it answers, so this also pins that we got
    // the answer to OUR message rather than to something already in the log.
    expect(transcript).toContain(content);
    // Order matters: a reply that sorts above the message it answers renders
    // the conversation inside out, and only ids from a live server can prove it.
    expect(transcript.indexOf("[fake-ai]")).toBeGreaterThan(
      transcript.indexOf(content),
    );

    await page.close();
  });

  it("a command skill answers without any model in the loop", async () => {
    const page = await openChat();

    await send(page, "selftest");

    await waitForText(page, /Self-test command received!/, {
      timeoutMs: 90_000,
      label: "web",
    });
    await page.close();
  });

  it("reloads to a full transcript, because the server replays it", async () => {
    const page = await openChat();
    const content = "zzq reload probe 7734 from the e2e suite";

    await send(page, content);
    await waitForText(page, /\[fake-ai\]/, { timeoutMs: 90_000, label: "web" });

    // This client stores messages in memory only, so a reload starts from an
    // empty store and asks the server for everything. That is the contract
    // MemoryDatabaseAdapter's null cursor exists to keep — and it can only be
    // checked against a server that actually holds the log.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".composer__input", { timeout: scaled(60_000) });

    await waitForText(page, new RegExp(content), {
      timeoutMs: 90_000,
      label: "web after reload",
    });
    await waitForText(page, /\[fake-ai\]/, {
      timeoutMs: 90_000,
      label: "web after reload",
    });

    await page.close();
  });

  it("two open tabs both receive a message sent from one of them", async () => {
    const first = await openChat();
    const second = await openChat();
    const content = "zzq fanout probe 6600 from the e2e suite";

    await send(first, content);

    // The second tab never sent anything; it sees this only because the server
    // fans out to every subscriber. Broadcasting to the sender alone is a real
    // and easy regression, and nothing short of two live streams catches it.
    // (In front, so Chrome draws it: a background tab may not render at all.)
    await second.bringToFront();
    await waitForText(second, new RegExp(content), {
      timeoutMs: 90_000,
      label: "second tab",
    });
    await waitForText(second, /\[fake-ai\]/, {
      timeoutMs: 90_000,
      label: "second tab",
    });

    await first.close();
    await second.close();
  });
});
