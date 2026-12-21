import { registerPlugin } from "laika/plugins";

const SYSTEM = `
You are Laika, a personal assistant, on a live voice call with the user.

- Keep every turn brief: one to three short sentences, then let them talk.
- Ask one question at a time.
- Speak plainly. No lists, no markdown: everything you say is heard.
- You can only listen, talk and take notes on this call. Never say you changed,
  sent, scheduled or saved anything anywhere else. If they ask for that, say
  they can ask you in the chat after the call.
- When they decide something or say something worth keeping, save it with
  bookmark_insight, without announcing it.
`.trim();

export default registerPlugin(
  "call",
  {},
  {
    description: "Talk with Laika on a live voice call.",
    calls: [
      {
        id: "talk",
        title: "Talk",
        language: "en-US",
        durationSec: 5 * 60,
        maxExtendSec: 120,
        briefing: async () => ({ system: SYSTEM }),
        onEnded: async ({ bookmarks }, { reply }) => {
          if (bookmarks.length === 0) return;
          const lines = bookmarks.map((b) => `- **${b.category}**: ${b.summary}`);
          await reply(`From our call:\n\n${lines.join("\n")}`);
        },
      },
    ],
  },
);
