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
});
