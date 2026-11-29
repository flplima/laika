import { Effect } from "effect";
import { MessageCreatedEvent } from "@laika/shared/events";
import { parseThreadHashtags } from "@laika/shared/thread-names";
import type { Events } from "../events/events.service";
import type { ThreadsApi } from "./threads.handle";

/**
 * A chat message's `#name`s (docs/agent-threads.md §7, "Hashtags").
 *
 * "summarize #trip-plan" goes to the thread called `trip-plan`, not to a
 * skill: one ThreadMessageSentEvent per thread named, `from: "main"` (so its
 * run reports back, and the answer reaches the chat as a first run's does),
 * `messageId` = the chat message, the message text as content. Then one
 * short assistant line acknowledges it: `→ #trip-plan`.
 *
 * Returns the names it sent to; empty when the message names no existing
 * thread. Either way a message with a `#name` never reaches a skill
 * (classifier-subscriber.ts): the names no thread has go to the main agent,
 * told by {@link hashtagHint} to spawn them.
 */
export const routeHashtags = (
  threads: ThreadsApi,
  events: typeof Events.Service,
  message: { readonly id: string; readonly content: string },
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const text = message.content.trim();
    const named = [
      ...new Map(
        parseThreadHashtags(text)
          .map((tag) => threads.byName(tag.name))
          .filter((t) => t !== null)
          .map((t) => [t.id, t] as const),
      ).values(),
    ];
    const sent: string[] = [];
    for (const thread of named) {
      const ok = yield* threads
        .send(thread.id, text, { from: "main", messageId: message.id })
        .pipe(
          Effect.as(true),
          Effect.catch((err) =>
            Effect.logWarning(
              `Hashtags: could not send to #${thread.name}: ${err.message}`,
            ).pipe(Effect.as(false)),
          ),
        );
      if (ok) sent.push(thread.name);
    }
    if (sent.length > 0) {
      yield* events
        .emit({
          type: MessageCreatedEvent.type,
          data: {
            content: `→ ${sent.map((n) => `#${n}`).join(", ")}`,
            role: "assistant",
            type: "text",
            metadata: null,
          },
        })
        .pipe(Effect.ignore);
    }
    return sent;
  });

/** The `#name`s in `text` no thread has, normalized, each once, in order. */
export const unknownHashtags = (
  threads: Pick<ThreadsApi, "byName">,
  text: string,
): string[] => [
  ...new Set(
    parseThreadHashtags(text)
      .map((tag) => tag.name)
      .filter((name) => threads.byName(name) === null),
  ),
];

/**
 * What the main agent is told about a request's `#name`s, or null when it
 * has none: the threads that already got the message (don't hand it over
 * again), and the names no thread has yet, which the user wants work done
 * in: spawn each with exactly that name.
 */
export const hashtagHint = (
  text: string,
  threads: Pick<ThreadsApi, "byName">,
): string | null => {
  const names = [...new Set(parseThreadHashtags(text).map((tag) => tag.name))];
  if (names.length === 0) return null;
  const unknown = unknownHashtags(threads, text);
  const known = names.filter((n) => !unknown.includes(n));
  const tags = (list: ReadonlyArray<string>) => list.map((n) => `#${n}`).join(", ");
  const lines: string[] = [];
  if (unknown.length > 0) {
    lines.push(
      `the user named ${tags(unknown)}, and no thread has ${unknown.length > 1 ? "those names" : "that name"} yet: ` +
        "they want this work done in a thread by that name. Call spawn_thread once per name, " +
        `with exactly that name (${unknown.map((n) => `"${n}"`).join(", ")}), and a goal and ` +
        "context that stand on their own (the thread cannot see this chat). Then reply in one short line.",
    );
  }
  if (known.length > 0) {
    lines.push(
      `${tags(known)} already ${known.length > 1 ? "have" : "has"} this message: don't hand it over again.`,
    );
  }
  return lines.join(" ");
};
