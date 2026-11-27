import { registerPlugin, onMessage } from "laika/plugins";

/**
 * Laika's self-knowledge skill. Answers meta questions about the app itself —
 * what it can do, which skills/capabilities exist, and how the classifier and
 * event flow work — by letting the Agent query the introspection tools
 * (`ctx.introspection.tools()`) rather than guessing from a static prompt.
 */
export default registerPlugin(
  "laika",
  {
    about: onMessage(
      [
        "What can you do?",
        "What are you capable of?",
        "What are your capabilities?",
        "How do you work?",
        "How does the classifier work?",
        "How do you decide which skill to run?",
        "How do you understand my messages?",
        "What skills do you have?",
        "What skills are installed?",
        "What tools do you have?",
        "Tell me about Laika",
        "What is Laika?",
        "Who are you?",
        "How are my messages processed?",
      ],
      async (ctx) => {
        const result = await ctx.agent.run({
          goal: ctx.message.content,
          tools: ctx.introspection.tools(),
          system: [
            "You are Laika, a personal-assistant app, answering a question about YOURSELF.",
            "Ground every claim in real data by calling the introspection tools:",
            "- laika_overview: what Laika is and how a message flows through it,",
            "- list_skills: what you can actually do (the installed skills),",
            "- list_capabilities: the backend services that power those skills,",
            "- explain_classifier: how you route a message to a skill.",
            "Call the tools you need first, then answer concisely in friendly Markdown.",
            "Never invent skills or capabilities the tools don't report.",
          ].join("\n"),
        });
        return result.answer || "I'm Laika — ask me what I can do!";
      },
    ),
  },
  {
    emoji: "🐕",
    description:
      "Laika's self-knowledge skill: answers meta questions about the app " +
      "itself — what it can do, which skills and capabilities exist, and how " +
      "the classifier and event flow work.",
  },
);
