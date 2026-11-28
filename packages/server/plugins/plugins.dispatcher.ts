import { Effect, Result, Layer } from "effect";
import {
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  SkillFailedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
} from "@laika/shared/events";
import type { IntentionMatchedData } from "@laika/shared/events";
import { Events, subscribeWithCausation } from "../events/events.service";
import { SkillRegistry } from "./plugins.registry";
import { MessagesRead } from "../projections/messages.read";
import { ConversationGate } from "../gate/gate.service";
import { Agent } from "../core/agent.service";
import { fromPromiseTool } from "../core/agent.tool";
import { reportsToMain, Threads } from "../threads/threads.service";
import { makeThreadTools, THREADS_PROMPT } from "../threads/threads.tools";
import { Assets } from "../core/assets.service";
import { Memory } from "../core/memory.service";
import { Thinking } from "../core/thinking.service";
import { makeSkillDocTools, skillSystemPrompt } from "./plugin-docs";
import { withOrigin } from "../runtime/runtime.causation";
import { parseThreadHashtags } from "@laika/shared/thread-names";
import { RemoteDispatch } from "./plugins.remote-dispatch";

/**
 * Longest error text we put in a report. Provider errors can be enormous — the
 * Gemini 400 that motivated this was ~4KB of repeated field violations — but a
 * runaway one shouldn't write an unbounded file per failure.
 */
const MAX_REPORT_ERROR_CHARS = 20_000;

/** Timestamp shaped for a filename: `2026-08-17T18-10-50`. */
const fileStamp = (): string =>
  new Date().toISOString().replace(/\..+$/, "").replace(/:/g, "-");

const reportMarkdown = (opts: {
  source: string;
  error: string;
  when: Date;
}): string => {
  const error =
    opts.error.length > MAX_REPORT_ERROR_CHARS
      ? `${opts.error.slice(0, MAX_REPORT_ERROR_CHARS)}\n\n…truncated…`
      : opts.error;
  return `
# Error report

- **When:** ${opts.when.toISOString()}
- **Source:** \`${opts.source}\`

## Details

\`\`\`text
${error}
\`\`\`
`.trim();
};

/**
 * Surface a failure without pasting the whole stack into the conversation.
 *
 * The chat gets one short, readable line; the raw error goes into a markdown
 * attachment the client already renders as a collapsed document. The old
 * behaviour inlined everything, so a provider error turned a chat bubble into
 * four kilobytes of JSON field violations and buried the one sentence that
 * told the user what had actually happened.
 *
 * Storing the attachment is best-effort by design: if the asset write fails we
 * fall back to a truncated inline message, because losing the error entirely is
 * far worse than showing an ugly one.
 */
const replyError = (
  events: typeof Events.Service,
  assets: typeof Assets.Service,
  opts: { summary: string; source: string; error: string },
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const attachment = yield* assets
      .storeMarkdown(
        reportMarkdown({
          source: opts.source,
          error: opts.error,
          when: new Date(),
        }),
        `error-${opts.source.replace(/[^a-zA-Z0-9._-]/g, "-")}-${fileStamp()}.md`,
      )
      .pipe(Effect.catch(() => Effect.succeed(null)));

    yield* events.emit({
      type: MessageCreatedEvent.type,
      data: {
        content: attachment
          ? opts.summary
          : `${opts.summary}\n\n${opts.error.slice(0, 500)}`,
        role: "assistant" as const,
        type: "text" as const,
        metadata: null,
        ...(attachment ? { attachments: [attachment] } : {}),
      },
    });
  }).pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.void),
  );

/**
 * Subscribes to IntentionMatchedEvent. Looks up the matched handler, builds
 * its context, runs it. On error, emits SkillFailedEvent and a user-facing
 * apology message.
 */
export const SkillDispatcherLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* SkillRegistry;
    const events = yield* Events;
    const reads = yield* MessagesRead;
    const gate = yield* ConversationGate;
    const assets = yield* Assets;
    const remote = yield* RemoteDispatch;

    /**
     * The message a remote request is about. It replicated before the
     * request, but the messages projection applies it on its own fiber, so
     * give it a moment.
     */
    const awaitMessage = (messageId: string) =>
      Effect.gen(function* () {
        for (let i = 0; i < 20; i++) {
          const m = yield* reads.getById(messageId);
          if (m) return m;
          yield* Effect.sleep("250 millis");
        }
        return yield* reads.getById(messageId);
      });

    /**
     * Run the handler an intention matched. `fromPeer`: a peer asked this
     * server to (see plugins.remote-dispatch.ts), so it runs here whatever
     * its `requires`, and the message may still be on its way into the
     * projection.
     */
    const run = (
      event: { id: string; data: IntentionMatchedData },
      fromPeer = false,
    ) => {
      // Sent to a peer: its reply clears the status, not this run.
      let elsewhere = false;
      return withOrigin(
        { skill: event.data.skill, handler: event.data.handler },
        Effect.gen(function* () {
          const entry = registry.findById(
            event.data.skill + "." + event.data.handler,
          );
          if (!entry) {
            yield* events.emit({
              type: SkillFailedEvent.type,
              data: {
                messageId: event.data.messageId,
                skill: event.data.skill,
                handler: event.data.handler,
                error: `Handler "${event.data.skill}.${event.data.handler}" not registered`,
              },
            });
            return;
          }

          if (!fromPeer && entry.requires?.length) {
            const where = yield* remote.route({
              skill: entry.skill,
              handler: entry.handler,
              requires: entry.requires,
              trigger: entry.trigger.kind === "command" ? "command" : "message",
              eventId: event.id,
            });
            if (where === "elsewhere") elsewhere = true;
            if (where !== "here") return;
          }

          const messageId = event.data.messageId;
          const message = fromPeer
            ? yield* awaitMessage(messageId)
            : yield* reads.getById(messageId);

          if (!message) {
            yield* Effect.logWarning(
              `Dispatcher: message ${messageId} missing in projection`,
            );
            return;
          }

          // Capture the runtime AFTER subscribeWithCausation set CausationRef
          // = event.id. The runtime carries that FiberRef snapshot; capabilities
          // built from it will run on fibers that inherit the value, so any
          // `events.emit(...)` they perform produces an event chained off this
          // `IntentionMatchedEvent`.
          const runtime = yield* Effect.context<never>();

          const trigger = entry.trigger;
          const result: unknown = yield* Effect.tryPromise({
            try: async () => {
              if (trigger.kind === "message") {
                const ctx = await registry.buildMsgContext(
                  entry.skill,
                  message,
                  runtime,
                  event.data.resolvedContent,
                );
                return await trigger.handler(ctx);
              }
              if (trigger.kind === "command") {
                const args = message.content
                  .split(/\s+/)
                  .slice(1)
                  .join(" ")
                  .trim();
                const ctx = await registry.buildCmdContext(
                  entry.skill,
                  message,
                  args,
                  runtime,
                );
                return await trigger.handler(ctx);
              }
              // schedule/event triggers are not dispatched via IntentionMatched
              return undefined;
            },
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                const msg =
                  cause instanceof Error ? cause.message : String(cause);
                yield* events.emit({
                  type: SkillFailedEvent.type,
                  data: {
                    messageId,
                    skill: entry.skill,
                    handler: entry.handler,
                    error: msg,
                  },
                });
                return null;
              }),
            ),
          );

          if (typeof result === "string" && result.trim().length > 0) {
            // Chained off the fiber's causation: the intention here, the
            // dispatch request when a peer asked.
            yield* events.emit({
              type: MessageCreatedEvent.type,
              data: {
                content: result,
                role: "assistant",
                type: "text",
                metadata: null,
              },
            });
          }
        }).pipe(
          Effect.withSpan("SkillDispatcher.run", {
            attributes: {
              skill: event.data.skill,
              handler: event.data.handler,
            },
          }),
          // Reset the "thinking" status once the handler is done (reply sent or
          // failed). The skill's `thinking(...)`/AI `begin()` set it; we clear it.
          Effect.ensuring(
            Effect.suspend(() =>
              elsewhere ? Effect.void : Thinking.use((t) => t.clear()),
            ),
          ),
        ),
      );
    };

    yield* Effect.forkScoped(
      subscribeWithCausation(IntentionMatchedEvent, (event) => run(event)),
    );

    // A peer asked this server to run a message or command handler: the
    // intention it matched is in this log too (it replicated first).
    yield* remote.onRequest(["message", "command"], (request) =>
      Effect.gen(function* () {
        const intention = yield* remote.triggeringEvent(request);
        if (!intention || intention.type !== IntentionMatchedEvent.type) {
          yield* Effect.logWarning(
            `Dispatcher: request ${request.id} names intention ${request.data.eventId}, not in this log; not run`,
          );
          return;
        }
        yield* run(
          { id: intention.id, data: intention.data as IntentionMatchedData },
          true,
        );
      }),
    );

    // Error-reply subscriber: surface failures as a user-facing apology, and
    // clear any action-button question the failing handler left outstanding —
    // otherwise its Stop/Snooze buttons stick with no way back to the composer,
    // and the pending-question gate hijacks every later message. Emitting
    // `selected: null` marks it answered (composer returns) and lets the skill's
    // own MessageActionSelectedEvent handler treat it as "no response".
    yield* Effect.forkScoped(
      subscribeWithCausation(SkillFailedEvent, (event) =>
        Effect.gen(function* () {
          const pending = yield* gate.pendingQuestion();
          if (pending && pending.actions.length > 0) {
            yield* events.emit({
              type: MessageActionSelectedEvent.type,
              data: { messageId: pending.id, selected: null },
            });
          }
          yield* replyError(events, assets, {
            summary: `Sorry — something went wrong while running "${event.data.skill}". The details are in the attached report.`,
            source: `${event.data.skill}.${event.data.handler}`,
            error: event.data.error,
          });
        }),
      ),
    );

    yield* Effect.log("SkillDispatcher: subscribed");
  }),
);

/** How many skills the fallback agent sees up front; find_skills has the rest. */
const SKILL_INDEX_SIZE = 5;

/**
 * Fallback subscriber: when the router matched nothing, answer the
 * conversation — as an agent that can open instruction skills (SKILL.md, see
 * ./skill-docs) and hand long tasks to agent threads (../threads).
 *
 * This is the **main thread** of docs/agent-threads.md: it spawns threads,
 * and when one of its threads ends it runs again with the result, so the
 * user hears about it in Laika's own voice rather than as the thread's raw
 * output.
 *
 * The agent does not see every skill. It sees the few whose descriptions are
 * closest to the message (MiniLM cosine, the classifier's own embeddings) and
 * can search the rest with `find_skills`: a full catalogue in every prompt
 * costs tokens on every unmatched message, and most of them are just talk.
 */
export const FallbackResponderLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const events = yield* Events;
    const agent = yield* Agent;
    const reads = yield* MessagesRead;
    const memory = yield* Memory;
    const assets = yield* Assets;
    const registry = yield* SkillRegistry;
    const threads = yield* Threads;

    const docs = registry.docs.filter((d) => d.available);

    /**
     * One main-thread turn. `note` is a system line appended to the
     * transcript: a thread's result, when a thread is why this turn runs.
     */
    const handle = (note?: string) =>
      Effect.gen(function* () {
        yield* Thinking.use((t) => t.begin());
        const history = yield* reads.recent(5);

        // Ground the reply in long-term memory: recall facts relevant to the
        // latest user message. Best-effort — an empty/failed recall just means
        // no memory block in the prompt.
        // The latest request: typed, or a schedule's prompt (`system`).
        const lastUser = [...history]
          .reverse()
          .find((m) => m.role === "user" || m.role === "system");
        const memories = lastUser
          ? yield* memory
              .recall(lastUser.content, { limit: 4 })
              .pipe(Effect.catch(() => Effect.succeed([])))
          : [];
        const memoryBlock =
          memories.length > 0
            ? `\nThings you know about the user:\n${memories
                .map((m) => `- ${m.content}`)
                .join("\n")}\n`
            : "";
        // A #name in the request that no thread has: the user may want a
        // thread by that name (a #name of an existing thread never gets here,
        // see classifier-subscriber.ts).
        const unknownTags = lastUser
          ? [
              ...new Set(
                parseThreadHashtags(lastUser.content)
                  .map((t) => t.name)
                  .filter((name) => !threads.byName(name)),
              ),
            ]
          : [];
        const transcript = [
          ...history.map((m) => `${m.role}: ${m.content}`),
          ...(note ? [`system: ${note}`] : []),
          ...(!note && unknownTags.length > 0
            ? [
                `system: the user wrote ${unknownTags.map((n) => `#${n}`).join(", ")}, ` +
                  "and no thread has that name. If the request is a thread's kind " +
                  "of task, spawn_thread with that name.",
              ]
            : []),
        ].join("\n");

        const generated = yield* Effect.gen(function* () {
          const runtime = yield* Effect.context<never>();
          const ranked =
            docs.length > 0
              ? yield* registry.rankDocs(lastUser?.content ?? transcript)
              : [];
          const system = [
            docs.length > 0
              ? skillSystemPrompt({ index: ranked.slice(0, SKILL_INDEX_SIZE) })
              : "You are Laika, a personal assistant.",
            THREADS_PROMPT.trim(),
          ].join("\n\n");
          const tools = [
            ...makeSkillDocTools(docs, {
              search: registry.searchDocs(runtime),
            }).map(fromPromiseTool),
            ...makeThreadTools(threads, lastUser ? { messageId: lastUser.id } : {}),
          ];
          const r = yield* agent.run({
            goal: `
              ${note ? "One of your threads just ended; tell the user what matters in its result." : "Continue this conversation; reply to the last message."}
              ${memoryBlock}
              ${transcript}
            `,
            system,
            tools,
            maxSteps: 8,
          });
          yield* Effect.log(
            `Fallback agent: ${r.stopReason}, tools [${r.steps
              .flatMap((st) => st.toolCalls ?? [])
              .map((c) => (c.error ? `${c.name}!` : c.name))
              .join(", ")}]`,
          );
          return r.answer;
        }).pipe(Effect.result);

        // Same treatment as a skill failure: a provider error here is often a
        // wall of JSON, and inlining it made the fallback — the path a user
        // hits when nothing matched — the ugliest message in the app.
        if (Result.isFailure(generated)) {
          yield* replyError(events, assets, {
            summary:
              "Sorry — I couldn't answer that right now. The details are in the attached report.",
            source: "fallback-responder",
            error: generated.failure.message,
          });
          return;
        }

        yield* events.emit({
          type: MessageCreatedEvent.type,
          data: {
            content: generated.success,
            role: "assistant",
            type: "text",
            metadata: null,
          },
        });
      }).pipe(Effect.ensuring(Thinking.use((t) => t.clear())));

    // ── A main-thread thread ended: run a turn with its result. ────────────
    // A thread's first run reports here, and so does any run the main
    // conversation started (send_to_thread, a #name in a chat message). A
    // run that answers the thread's own sheet keeps its answer there.
    const mainThread = (threadId: string, run: number | undefined) => {
      const view = threads.get(threadId);
      return reportsToMain(view, run) ? view : null;
    };
    yield* Effect.forkScoped(
      subscribeWithCausation(ThreadCompletedEvent, (event) => {
        const view = mainThread(event.data.threadId, event.data.run);
        if (!view) return Effect.void;
        const how =
          event.data.stopReason === "completed"
            ? "completed"
            : `stopped early (${event.data.stopReason})`;
        return handle(
          `thread #${view.name} ("${view.title}") ${how}. Its answer:\n${event.data.answer}`,
        );
      }),
    );
    yield* Effect.forkScoped(
      subscribeWithCausation(ThreadFailedEvent, (event) => {
        const view = mainThread(event.data.threadId, event.data.run);
        if (!view) return Effect.void;
        return handle(
          `thread #${view.name} ("${view.title}") failed: ${event.data.error}`,
        );
      }),
    );

    // Threads cut off by a restart: say so once, without a model call.
    const interrupted = threads.interruptedAtBoot.filter((t) =>
      reportsToMain(t, t.run),
    );
    if (interrupted.length > 0) {
      yield* events
        .emit({
          type: MessageCreatedEvent.type,
          data: {
            content:
              `I restarted, so I stopped working on ${interrupted
                .map((t) => `#${t.name}`)
                .join(", ")}. Ask me again if you still need it.`,
            role: "assistant",
            type: "text",
            metadata: null,
          },
          causationId: interrupted[interrupted.length - 1]!.id,
        })
        .pipe(Effect.ignore);
    }

    yield* Effect.forkScoped(
      subscribeWithCausation(IntentionUnknownEvent, () => handle()),
    );

    yield* Effect.log("FallbackResponder: subscribed");
  }),
);
