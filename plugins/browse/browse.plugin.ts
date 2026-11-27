import { registerPlugin, onCommand } from "laika/plugins";

/**
 * Minimal browser skill. `browse <url>` opens the page in a headless browser
 * (Stagehand over CDP: CHROME_URL, or a Chromium it launches) and
 * reports its <title> and main heading. Exercises the `browser` capability end
 * to end. A command (not an intent) so it routes deterministically regardless of
 * the embeddings classifier.
 */
export default registerPlugin("browse", {
  browse: onCommand("browse", async ({ message, browser, reply }) => {
    const match = message.content.match(/https?:\/\/[^\s]+/i);
    if (!match) {
      await reply("Usage: `browse <url>` — give me an http(s) URL to open.");
      return;
    }
    const url = match[0];
    try {
      const { title, heading } = await browser.open(async (page) => {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        const heading = await page.evaluate(
          "document.querySelector('h1')?.innerText || ''",
        );
        return { title: await page.title(), heading: String(heading ?? "") };
      });
      await reply(
        `Opened ${url}\n\n**Title:** ${title || "(none)"}\n**Heading:** ${heading || "(none)"}`,
      );
    } catch (e) {
      await reply(
        `Failed to browse ${url}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }),
}, {
  emoji: "🌐",
});
