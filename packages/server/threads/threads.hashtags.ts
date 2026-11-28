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
 * thread, and the message routes as usual (the main agent hears about a
 * `#name` no thread has, see plugins.dispatcher.ts).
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
