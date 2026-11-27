import { registerPlugin, onCommand, onMessage } from "laika/plugins";

export default registerPlugin("english", {
  translateCommand: onCommand(
    "translate",
    async ({ args, ai, reply, logger, thinking }) => {
      if (!args.trim()) {
        await reply("Usage: translate <text>");
        return;
      }
      await thinking("Translating…");
      const prompt = `You are a professional translator.
- If the text is in English, translate to Portuguese (pt-BR).
- Otherwise translate to English.
- Return ONLY the translation, no preamble.

Text: "${args}"`;
      try {
        const out = await ai.generateText(prompt);
        await reply(out);
      } catch (err) {
        logger.error("translate failed", { err: String(err) });
        await reply("Sorry, I could not translate that text right now.");
      }
    },
  ),

  translateNatural: onMessage(
    [
      "translate this to english",
      "translate to portuguese",
      'how do you say "tô com saudades" in english?',
      'what does "low-hanging fruit" mean?',
      "how do you say good morning in french",
    ],
    async ({ message, ai, reply, thinking }) => {
      await thinking("Translating…");
      const prompt = `Translate the user's request: "${message.content}". Reply with only the translation.`;
      await reply(await ai.generateText(prompt));
    },
  ),
}, {
  emoji: "🗣️",
});
