import { registerPlugin, onMessage, type MsgCtx } from "laika/plugins";

/**
 * Memory — the user-facing face of Laika's long-term memory.
 *
 * Facts are also captured automatically (the api's memory-subscriber extracts
 * durable facts from every user message), so this skill covers the explicit
 * paths: "remember that…", "what do you know about me?", and "forget…".
 * Storage/recall live in the Memory service (`ctx.memory`) — SQLite +
 * MiniLM embeddings with near-duplicate dedupe.
 */

const MAX_LISTED = 30;

const extractionPrompt = (message: string): string => `
  The user explicitly asked their assistant to remember something. Extract
  what should be stored as one or more short, self-contained statements in
  the third person starting with "User" (e.g. ["User's sister is called Ana"]).

  Reply with ONLY a JSON array of strings. If the message contains nothing
  storable, reply with [].

  User message: ${JSON.stringify(message)}
`;

const parseFacts = (raw: string): string[] => {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const parsed: unknown = JSON.parse(raw.slice(start, end + 1));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((f): f is string => typeof f === "string")
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
  } catch {
    return [];
  }
};

/** Fallback when the AI can't restate the fact: strip the imperative prefix. */
const stripRememberPrefix = (message: string): string =>
  message
    .replace(/^(please\s+)?(remember|note|don't forget)( that|:)?\s*/i, "")
    .trim();

const handleRemember = async (ctx: MsgCtx): Promise<void> => {
  const content = ctx.message.content;
  let facts: string[] = [];
  try {
    facts = parseFacts(await ctx.ai.generateText(extractionPrompt(content)));
  } catch (err) {
    ctx.logger.warn("memory extraction failed, storing raw", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (facts.length === 0) {
    const raw = stripRememberPrefix(content);
    if (!raw) {
      await ctx.reply("What should I remember? Tell me the fact itself. 🙂");
      return;
    }
    facts = [raw];
  }

  const stored: string[] = [];
  for (const fact of facts) {
    const result = await ctx.memory.remember(fact);
    stored.push(
      result.deduped
        ? `${result.record.content} _(updated)_`
        : result.record.content,
    );
  }
  await ctx.reply(
    stored.length === 1
      ? `🧠 Got it — I'll remember: ${stored[0]}`
      : `🧠 Got it — I'll remember:\n${stored.map((f) => `- ${f}`).join("\n")}`,
  );
};

const handleWhatDoYouKnow = async (ctx: MsgCtx): Promise<void> => {
  const memories = await ctx.memory.list(MAX_LISTED + 1);
  if (memories.length === 0) {
    await ctx.reply(
      "I don't have any long-term memories yet. Tell me things worth keeping " +
        "(“remember that…”) — I also pick up durable facts as we talk.",
    );
    return;
  }
  const shown = memories.slice(0, MAX_LISTED);
  const more =
    memories.length > shown.length
      ? `\n\n_…and more. Ask me to forget anything that's wrong._`
      : "";
  await ctx.reply(
    `🧠 Here's what I remember:\n${shown
      .map((m) => `- ${m.content}`)
      .join("\n")}${more}`,
  );
};

const handleForget = async (ctx: MsgCtx): Promise<void> => {
  const matches = await ctx.memory.recall(ctx.message.content, {
    limit: 1,
    minScore: 0.35,
  });
  const target = matches[0];
  if (!target) {
    await ctx.reply(
      "I couldn't find a memory matching that. Ask “what do you know about " +
        "me?” to see everything I've stored.",
    );
    return;
  }
  await ctx.memory.forget(target.id);
  await ctx.reply(`🗑️ Forgotten: ${target.content}`);
};

export default registerPlugin(
  "memory",
  {
    remember: onMessage(
      [
        // Content dominates MiniLM similarity, so the examples deliberately
        // span domains (pets, family, work, dates, places, preferences).
        "Remember that I like my coffee black",
        "Remember that my dog's name is Rex and he loves walks",
        "Remember this: my anniversary is October 12",
        "Please remember my mom's name is Regina",
        "Don't forget that I work at Acme as a designer",
        "Remember that I live in Lisbon",
        "Remember that my favorite team is Flamengo",
        "Remember that my shoe size is 42",
        "Note that I prefer morning meetings",
        "Lembra que eu prefiro treinar de manhã",
        "Lembra que meu aniversário é em junho",
      ],
      handleRemember,
    ),
    recall: onMessage(
      [
        "What do you know about me?",
        "What do you remember about me?",
        "Show me your memories",
        "List everything you remember",
        "What have you learned about me so far?",
        "O que você sabe sobre mim?",
      ],
      handleWhatDoYouKnow,
    ),
    forget: onMessage(
      [
        "Forget what I said about my diet",
        "Forget that I work at Acme",
        "Forget about my dog",
        "Delete the memory about my anniversary",
        "Please forget my mom's name",
        "Esquece o que eu falei sobre meu trabalho",
      ],
      handleForget,
    ),
  },
  {
    emoji: "🧠",
    description:
      "Laika's long-term memory: explicitly store facts (“remember that…”), " +
      "list everything known about the user, and delete memories on request. " +
      "Facts are also captured automatically from conversation.",
  },
);
