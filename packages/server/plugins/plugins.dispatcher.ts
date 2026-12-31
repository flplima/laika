import { Effect, Result, Layer } from "effect";
import {
  ActionFinishedEvent,
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  SkillFailedEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
} from "@laika/shared/events";
import type { IntentionMatchedData, MessageCreatedData } from "@laika/shared/events";
import type { MessageCard } from "@laika/shared/message.card";
import { threadNextPrompt } from "@laika/shared/message.prompt";
import { Events, subscribeWithCausation } from "../events/events.service";
import { SkillRegistry } from "./plugins.registry";
import { MessagesRead } from "../projections/messages.read";
import { ConversationGate } from "../gate/gate.service";
import type { OpenQuestion } from "../gate/gate.types";
import { Agent } from "../core/agent.service";
import { endReportsToMain, reportsToMain, Threads } from "../threads/threads.service";
import { makeThreadTools, THREADS_PROMPT } from "../threads/threads.tools";
import { Assets } from "../core/assets.service";
import { Memory } from "../core/memory.service";
import { Thinking } from "../core/thinking.service";
import { skillSystemPrompt } from "./plugin-docs";
import { PLUGIN_TOOLS_PROMPT } from "./plugin-tools";
import { makeToolbox } from "./plugins.toolbox";
import { withOrigin } from "../runtime/runtime.causation";
import { hashtagHint } from "../threads/threads.hashtags";
import { RemoteDispatch } from "./plugins.remote-dispatch";
import { Actions } from "../actions/actions.service";
import { withToolOrigin } from "../actions/actions.gate";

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
/**
 * The open questions a failing handler of `plugin` takes with it: those the
 * plugin asked itself, whose prompt is `cancelledByHandlerFailure`. Pure.
 */
export const cancelledByFailureOf = (
  open: ReadonlyArray<OpenQuestion>,
  plugin: string,
): ReadonlyArray<OpenQuestion> =>
  open.filter(
    (q) => q.prompt.cancelledByHandlerFailure && q.askedBy === plugin && q.actions.length > 0,
  );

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
                  { handler: entry.handler, model: trigger.model },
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
    // clear the action-button questions the failing plugin left outstanding —
    // otherwise their Stop/Snooze buttons stick with no way back to the
    // composer, and the pending-question gate hijacks every later message.
    // Emitting `selected: null` marks each answered (composer returns) and
    // lets the plugin's own MessageActionSelectedEvent handler treat it as
    // "no response". Only questions this plugin asked, and only those whose
    // prompt is `cancelledByHandlerFailure`: an invitation to a call stays
    // open, and so does another plugin's question.
    yield* Effect.forkScoped(
      subscribeWithCausation(SkillFailedEvent, (event) =>
        Effect.gen(function* () {
          const stale = cancelledByFailureOf(yield* gate.openQuestions(), event.data.skill);
          for (const q of stale) {
            yield* events.emit({
              type: MessageActionSelectedEvent.type,
              data: { messageId: q.id, selected: null },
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

/** A finished thread's report that offers next steps. */
interface NextStepsCard {
  readonly threadId: string;
  readonly name: string;
  readonly title: string;
  readonly steps: ReadonlyArray<string>;
}

/**
 * The report of a thread that offers next steps: the main turn's reply as a
 * card (the thread's name, the reply as its body) with the `threadNext`
 * prompt, one button per step. The Threads service turns a tap into the
 * thread's next message.
 */
export const nextStepsMessage = (reply: string, next: NextStepsCard): MessageCreatedData => {
  const card: MessageCard = {
    title: `#${next.name}`,
    icon: "🧵",
    subtitle: next.title,
    tone: "info",
    body: [{ kind: "text", markdown: reply }],
  };
  return {
    content: reply,
    role: "assistant",
    type: "text",
    metadata: { card, threadId: next.threadId },
    prompt: threadNextPrompt(next.steps),
  };
};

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
    const actions = yield* Actions;

    const docs = registry.docs.filter((d) => d.available);

    /**
     * One main-thread turn. `note` is a system line appended to the
     * transcript: a thread's result, when a thread is why this turn runs.
     * `next`: the thread offers next steps, so the reply is its report card,
     * with one button per step (a tap sends that step to the thread).
     */
    const handle = (note?: string, next?: NextStepsCard) =>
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
        // #names in the request: a message with one never reaches a skill
        // (classifier-subscriber.ts). The threads it names already have it;
        // the names no thread has yet are for this turn to spawn.
        const hint = !note && lastUser ? hashtagHint(lastUser.content, threads) : null;
        const transcript = [
          ...history.map((m) => `${m.role}: ${m.content}`),
          ...(note ? [`system: ${note}`] : []),
          ...(hint ? [`system: ${hint}`] : []),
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
            ...(registry.pluginTools.length > 0
              ? [PLUGIN_TOOLS_PROMPT.trim()]
              : []),
            THREADS_PROMPT.trim(),
          ].join("\n\n");
          const tools = [
            ...makeToolbox({
              docs,
              search: registry.searchDocs(runtime),
              pluginTools: registry.pluginTools,
              ctxFor: (plugin) => registry.buildBaseContext(plugin, runtime),
            }),
            ...makeThreadTools(threads, lastUser ? { messageId: lastUser.id } : {}),
          ];
          const draft = yield* Thinking.use((t) => t.writer);
          const r = yield* withToolOrigin({ kind: "chat" }, agent.run({
            onText: draft.push,
            goal: `
              ${note ? "Something you started just ended (see the last system line); tell the user what matters in it." : "Continue this conversation; reply to the last message."}
              ${memoryBlock}
              ${transcript}
            `,
            system,
            tools,
            maxSteps: 8,
          })).pipe(Effect.ensuring(draft.close));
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
          data: next
            ? nextStepsMessage(generated.success, next)
            : {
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
    // run that answers the thread's own sheet keeps its answer there, and a
    // run that told the user itself (notify_user) gets no turn: one message
    // per run.
    const mainThread = (data: { threadId: string; run?: number; notified?: boolean }) => {
      const view = threads.get(data.threadId);
      return endReportsToMain(view, data) ? view : null;
    };
    yield* Effect.forkScoped(
      subscribeWithCausation(ThreadCompletedEvent, (event) => {
        const view = mainThread(event.data);
        if (!view) return Effect.void;
        const how =
          event.data.stopReason === "completed"
            ? "completed"
            : `stopped early (${event.data.stopReason})`;
        const steps = (event.data.nextSteps ?? []).filter((x) => typeof x === "string" && x.trim());
        const offer =
          steps.length > 0
            ? `\nIt offers next steps, shown to the user as buttons under your reply: ${steps.join(" / ")}. Do not list them again.`
            : "";
        return handle(
          `thread #${view.name} ("${view.title}") ${how}. Its answer:\n${event.data.answer}${offer}`,
          steps.length > 0
            ? { threadId: view.id, name: view.name, title: view.title, steps }
            : undefined,
        );
      }),
    );
    yield* Effect.forkScoped(
      subscribeWithCausation(ThreadFailedEvent, (event) => {
        const view = mainThread(event.data);
        if (!view) return Effect.void;
        return handle(
          `thread #${view.name} ("${view.title}") failed: ${event.data.error}`,
        );
      }),
    );

    // ── A call the user approved ran: a turn with its result. ─────────────
    // Only the main conversation's own calls (origin `chat`); a thread's, a
    // handler's or a live call's end is one line from the actions service,
    // and so is a deny, an expiry or an unknown end (actions/).
    yield* Effect.forkScoped(
      subscribeWithCausation(ActionFinishedEvent, (event) => {
        const action = actions.get(event.data.actionId);
        // A call a rule let through ran inline: the turn that made it has the result.
        if (
          !action ||
          action.origin.kind !== "chat" ||
          action.decidedBy === "rule" ||
          event.data.outcome === "unknown"
        ) {
          return Effect.void;
        }
        return handle(
          event.data.outcome === "ok"
            ? `the user approved ${action.title}, and it ran. Its result:\n${event.data.result ?? "(nothing)"}`
            : `the user approved ${action.title}, but it failed: ${event.data.error ?? "unknown error"}`,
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
