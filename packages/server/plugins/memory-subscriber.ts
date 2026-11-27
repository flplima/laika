import { Effect, Layer } from "effect";
import { MessageCreatedEvent, MemoryNotedEvent } from "@laika/shared/events";
import { LanguageModel } from "../core/language-model.service";
import { Memory } from "../core/memory.service";
import { DecisionModel, noulOf } from "../core/decision-model.service";
import { Events, subscribeWithCausation } from "../events/events.service";

/**
 * Watches every user `MessageCreatedEvent` and extracts durable facts worth
 * keeping across conversations (preferences, personal details, routines,
 * ongoing projects). Each fact is written to the Memory store — deduped
 * against near-identical existing memories — and announced with a
 * `MemoryNotedEvent` chained off the message.
 *
 * Deliberately quiet: extraction failures (no AI key, malformed output) are
 * logged and swallowed; this subscriber must never affect the message flow.
 */

const MIN_MESSAGE_LENGTH = 10;

/**
 * Above this, the message is worth an extraction call.
 *
 * ── Why there is a gate at all ──────────────────────────────────────────────
 * Extraction ran an LLM call on EVERY user message, and the prompt itself says
 * "most messages have nothing; be strict" — so the overwhelming majority of
 * those calls returned `[]` at full price and full latency. The judgment "does
 * this message state a durable fact about the user?" is exactly a System One
 * question: closed (yes/no), local to the message, and needing no generated
 * text. It costs about a thousandth of the call it replaces.
 *
 * The LLM still does the extraction, because turning a message into a
 * third-person statement IS generation and Jev cannot do it.
 *
 * ── Why 0.35 and not 0.5 ────────────────────────────────────────────────────
 * The two errors here are not symmetric. A false negative silently loses a
 * fact forever — the user never learns it was dropped. A false positive costs
 * one LLM call that returns `[]`, which is what happens today on nearly every
 * message anyway. So the gate leans towards asking: it only has to be better
 * than "always ask", which is the behaviour it replaces.
 */
const MEMORY_WORTHY_THRESHOLD = 0.35;

const MEMORY_WORTHY_INSTRUCTIONS =
  "`user_message` states a durable fact about the user worth remembering " +
  "across conversations: a stable preference, a personal detail, a person or " +
  "relationship, a routine, an ongoing project, or an important date. Answer " +
  "false for questions, one-off requests or commands, transient states (\"I'm " +
  "tired\"), small talk, and anything secret-looking.";

const extractionPrompt = (message: string): string => `
  You maintain the long-term memory of a personal assistant.

  From the user message below, extract durable facts worth remembering across
  conversations: stable preferences, personal details, people and
  relationships, routines, ongoing projects, important dates.

  Do NOT extract: questions, one-off requests or commands, transient states
  ("I'm tired"), small talk, or anything secret-looking (passwords, tokens).

  Reply with ONLY a JSON array of short, self-contained statements written in
  the third person starting with "User" (e.g. ["User's dog is called Laika"]).
  Reply with [] when nothing is worth remembering — most messages have
  nothing; be strict.

  User message: ${JSON.stringify(message)}
`;

/** Tolerant JSON-array extraction from an LLM reply. */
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

export const MemorySubscriberLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const ai = yield* LanguageModel;
    const memory = yield* Memory;
    const events = yield* Events;
    const decisions = yield* DecisionModel;

    /**
     * Is this message worth an extraction call?
     *
     * Answers `true` whenever the remote tier is off or fails, so the behaviour
     * without a DecisionModel is exactly what it was before the gate existed.
     */
    const worthExtracting = (content: string): Effect.Effect<boolean> =>
      !decisions.available
        ? Effect.succeed(true)
        : decisions
            .ask(
              { user_message: content },
              {
                durable_fact: {
                  type: "noul",
                  instructions: MEMORY_WORTHY_INSTRUCTIONS,
                },
              },
            )
            .pipe(
              Effect.map((answers) => {
                const p = noulOf(answers, "durable_fact");
                return p === null ? true : p >= MEMORY_WORTHY_THRESHOLD;
              }),
              Effect.catch(() => Effect.succeed(true)),
            );

    yield* Effect.forkScoped(
      subscribeWithCausation(MessageCreatedEvent, (event) =>
        Effect.gen(function* () {
          const { role, content } = event.data;
          if (role !== "user") return;
          if (!content || content.length < MIN_MESSAGE_LENGTH) return;
          if (content.startsWith("/")) return;
          if (content.includes("******")) return; // masked secret

          if (!(yield* worthExtracting(content))) return;

          const raw = yield* ai.generateText(extractionPrompt(content));
          const facts = parseFacts(raw);

          for (const fact of facts) {
            const result = yield* memory.remember(fact, {
              sourceEventId: event.id,
            });
            yield* Effect.logInfo(
              `Memory: ${result.deduped ? "refreshed" : "noted"} "${fact}"`,
            );
            yield* events
              .emit({
                type: MemoryNotedEvent.type,
                data: {
                  memoryId: result.record.id,
                  content: result.record.content,
                  kind: result.record.kind,
                  updated: result.deduped,
                },
              })
              .pipe(Effect.asVoid);
          }
        }).pipe(
          Effect.catch((err) =>
            Effect.logDebug(
              `Memory extraction skipped: ${
                err instanceof Error ? err.message : String(err)
              }`,
            ),
          ),
        ),
      ),
    );

    yield* Effect.log("MemorySubscriber: subscribed");
  }),
);
