import { registerPlugin, onMessage, onCommand } from "laika/plugins";

export default registerPlugin("test-greet", {
  greet: onMessage(
    ["Hello", "Hi there", "Hey", "Good morning", "Greetings", "What's up"],
    async ({ reply }) => {
      await reply(
        "Hello! I'm Laika, your AI assistant. How can I help you today?",
      );
    },
  ),

  // Smoke-test command. Renamed from "test" to "selftest" so natural phrases
  // like "test the alarm" aren't swallowed by the command-prefix match (which
  // short-circuits the classifier before any intent runs).
  selftest: onCommand("selftest", async ({ reply }) => {
    await reply(
      "Self-test command received! The skill system is working correctly.",
    );
  }),

  // A card that takes only a typed answer, as a thread's question does
  // (`threadQuestionPrompt([])`, written out: a plugin copied into a temp
  // folder cannot import the shared package).
  textprompttest: onCommand(
    "textprompttest",
    async ({ reply }) => {
      await reply("Which color?", {
        prompt: {
          kind: "threadQuestion",
          buttons: [],
          match: "exact",
          closedByOtherMessages: false,
          firstAnswerWins: true,
          lateAnswersIgnored: true,
          cancelledByHandlerFailure: false,
          capturesComposer: false,
          answerableAfterReload: true,
          timeoutMs: 3_600_000,
          pushCategory: null,
          input: { placeholder: "Type an answer" },
        },
      });
    },
    { slashOnly: true },
  ),

  // Calls its own `ask` tool, the way an agent would, so the e2e suite can
  // park a call without a real model. Its reply is what the gate answered.
  approvaltest: onCommand(
    "approvaltest",
    async ({ ownTools, reply }) => {
      const tool = ownTools().find((t) => t.name === "delete_note");
      const result = await tool!.execute({ id: "42", title: "Buy milk" });
      await reply(`gate said: ${JSON.stringify(result)}`);
    },
    { slashOnly: true },
  ),
}, {
  tools: [
    {
      name: "delete_note",
      title: "delete_note",
      description: "Delete a note (e2e fixture: it only says it ran).",
      policy: "ask",
      // Raw JSON Schema: a plugin copied into a temp folder cannot import
      // `effect` (no NODE_PATH there).
      inputSchemaJSON: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" } },
        required: ["id", "title"],
      },
      execute: async ({ id }: { id: string }, ctx) => {
        await ctx.reply(`e2e tool ran: deleted note ${id}`);
        return `deleted ${id}`;
      },
    },
  ],
});
