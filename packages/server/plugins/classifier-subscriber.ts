import { Effect, Layer } from "effect";
import {
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";
import { Events, subscribeWithCausation } from "../events/events.service";
import { SkillRegistry } from "./plugins.registry";
import { Classifier } from "../core/classifier.service";
import { Router } from "../core/router.service";
import {
  LanguageModel,
  LanguageModels,
  type LanguageModelShape,
} from "../core/language-model.service";
import { MessagesRead } from "../projections/messages.read";
import { ConversationGate } from "../gate/gate.service";
import type { OpenQuestion } from "../gate/gate.types";
import { Threads } from "../threads/threads.service";
import { routeHashtags, unknownHashtags } from "../threads/threads.hashtags";
import { parseThreadHashtags } from "@laika/shared/thread-names";
import {
  fillSlots,
  missingSlots,
  needsResolution,
  resolveReferences,
} from "./resolve-references";

const TOP_CANDIDATES = 3;

const norm = (s: string): string => s.trim().toLowerCase();

/** The label `text` is, by the exact check alone, or undefined. */
const exactLabel = (text: string, labels: ReadonlyArray<string>): string | undefined =>
  labels.find((l) => norm(l) === norm(text));

/**
 * Which open question a user's reply answers, newest first, by each
 * question's prompt rules. A `loose` prompt takes any reply (`match`: the
 * labels, then the model). An `exact` one takes only its own label
 * (`exact`); any other reply closes it unanswered when its prompt is
 * `closedByOtherMessages` (`dismiss`), and otherwise passes it by, to the
 * next question down or to no question at all (`none`), going on as an
 * ordinary message while the prompt stays open.
 *
 * A reply whose `causationId` names an open question (a button pressed on
 * that message) answers that question alone, wherever it sits in the list.
 *
 * A prompt that does not capture the composer (`capturesComposer: false`,
 * an approval) is skipped: only its buttons answer it, never a typed reply.
 */
export const answerTarget = (
  text: string,
  open: ReadonlyArray<Pick<OpenQuestion, "id" | "actions" | "prompt">>,
  causationId?: string | null,
):
  | { readonly kind: "exact"; readonly id: string; readonly label: string }
  | {
      readonly kind: "match";
      readonly id: string;
      readonly actions: readonly string[];
      readonly closedByOtherMessages: boolean;
    }
  | { readonly kind: "dismiss"; readonly id: string }
  | { readonly kind: "none" } => {
  const named = causationId ? open.find((q) => q.id === causationId) : undefined;
  const questions = named ? [named] : open;
  for (const q of questions) {
    // A prompt that leaves the message field alone (an approval card) is
    // answered by its own buttons only: typing never answers or closes it.
    if (!q.prompt.capturesComposer) continue;
    if (q.actions.length === 0) return { kind: "none" };
    if (q.prompt.match === "loose") {
      return {
        kind: "match",
        id: q.id,
        actions: q.actions,
        closedByOtherMessages: q.prompt.closedByOtherMessages,
      };
    }
    const label = exactLabel(text, q.actions);
    if (label !== undefined) return { kind: "exact", id: q.id, label };
    if (q.prompt.closedByOtherMessages) return { kind: "dismiss", id: q.id };
  }
  return { kind: "none" };
};

/**
 * Resolve a user reply to one of an action message's button labels. First an
 * exact (trimmed, case-insensitive) comparison; on no match, the default AI
 * service picks the closest option or returns 'unknown'. Returns the matched
 * label, or `null` for 'unknown' / AI failure.
 */
const matchAction = (
  text: string,
  labels: ReadonlyArray<string>,
  ai: Pick<LanguageModelShape, "generateText">,
): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const exact = exactLabel(text, labels);
    if (exact !== undefined) return exact;

    const prompt = `
A user was shown a multiple-choice question with these options:
${labels.map((l, i) => `${i + 1}. ${l}`).join("\n")}

The user replied:
"${text}"

Which option did they choose? Reply with ONLY the exact text of the matching
option, or the single word "unknown" if their reply matches none of them.
`;

    const raw = yield* ai
      .generateText(prompt)
      .pipe(Effect.catch(() => Effect.succeed("unknown")));

    // Strip wrapping quotes / trailing punctuation the model sometimes adds.
    const answer = norm(raw).replace(/^["'`]+|["'`.!?]+$/g, "");
    if (answer === "unknown" || answer.length === 0) return null;
    // Accept an exact label echo, or a 1-based option number.
    const byLabel = labels.find((l) => norm(l) === answer);
    if (byLabel !== undefined) return byLabel;
    const asIndex = Number.parseInt(answer, 10);
    if (Number.isInteger(asIndex) && labels[asIndex - 1] !== undefined) {
      return labels[asIndex - 1];
    }
    return null;
  });

/**
 * Whether the local classifier is sure the message is a request for a skill,
 * at the score where the router lets it decide alone. Such a message is not
 * an answer to the buttons on screen, so no model is asked whether it is:
 * "what's the weather?" under an open question costs no extra request.
 */
export const isSurelyARequest = (
  candidates: ReadonlyArray<{ readonly score: number }>,
  fastPath: number,
): boolean => (candidates[0]?.score ?? 0) >= fastPath;

/**
 * Subscribes to MessageCreatedEvent (role:'user'), runs command-prefix match
 * first, then the router. Emits IntentionMatchedEvent or IntentionUnknownEvent.
 *
 * Also trains both routing tiers on startup from registered message triggers:
 * the MiniLM classifier embeds each example, and the router turns the same
 * examples into the criteria describing each option to the DecisionModel.
 */
export const ClassifierSubscriberLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* SkillRegistry;
    const classifier = yield* Classifier;
    const router = yield* Router;
    const events = yield* Events;
    const reads = yield* MessagesRead;
    const gate = yield* ConversationGate;
    const ai = yield* LanguageModel;
    // Matching a reply to a short list of button labels is a one-line
    // classification, and it runs before the message is routed: on the fast
    // model it does not hold the answer back.
    const fastAi = (yield* LanguageModels).get("fast");
    const threads = yield* Threads;

    // Train classifier from message-trigger examples. If the model failed to
    // load, registration is a no-op and classify() returns nothing, so every
    // message falls through to the conversational responder — say so loudly
    // rather than logging a misleading "trained N intents".
    yield* classifier.clear();
    yield* router.clear();
    if (!classifier.available) {
      yield* Effect.logError(
        "🚨 ClassifierSubscriber: model unavailable — intents NOT trained; " +
          "all messages will route to the conversational fallback until the " +
          "classifier model loads.",
      );
    } else {
      for (const entry of registry.messageEntries) {
        if (entry.trigger.examples.length > 0) {
          yield* classifier
            .register(entry.id, entry.trigger.examples)
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning(
                  `Classifier: failed to register ${entry.id}: ${err.message}`,
                ),
              ),
            );
          // The same examples describe each option to the remote tier, so the
          // two tiers can never be choosing between different intent sets.
          yield* router.register(entry.id, entry.trigger.examples);
        }
      }
      yield* Effect.log(
        `ClassifierSubscriber: trained ${registry.messageEntries.length} intents ` +
          `(threshold ${classifier.threshold}` +
          (router.available
            ? `, escalating to the DecisionModel below ${router.fastPath}`
            : ", DecisionModel tier off") +
          ")",
      );
    }

    const commandIndex = new Map(
      registry.commandEntries.map((e) => [e.trigger.command.toLowerCase(), e]),
    );

    const handle = (event: {
      id: string;
      causationId?: string | null;
      data: {
        content: string;
        role: string;
        intent?: { skill: string; handler: string } | null;
      };
    }) =>
      Effect.gen(function* () {
        // `system` messages are a schedule's prompt (Cron page; see
        // skills/schedules.service.ts). They route exactly like the user's,
        // except that they are never the answer to a pending question or a
        // requested secret: a schedule firing must not answer for the user.
        const role = event.data.role;
        if (role !== "user" && role !== "system") return;
        const text = event.data.content.trim();
        if (!text) return;
        const fromUser = role === "user";

        // 0a) secret gate — if an assistant message is awaiting a secret reply
        // (its metadata carried `secretRequest: {skill,handler}`), this user
        // message IS the secret (e.g. a pasted OAuth code, already masked to
        // "******" by ingest). Route it straight to that handler and mark the
        // request answered so it won't re-fire. The ConversationGate machine
        // (statecharts/conversation-gate.machine.json) decides what is pending, as of THIS message.
        const pendingSecret = fromUser ? yield* gate.pendingSecret(event.id) : null;
        if (pendingSecret) {
          yield* events.emit({
            type: IntentionMatchedEvent.type,
            data: {
              messageId: event.id,
              skill: pendingSecret.skill,
              handler: pendingSecret.handler,
              confidence: 1.0,
            },
          });
          yield* events.emit({
            type: MessageActionSelectedEvent.type,
            data: { messageId: pendingSecret.id, selected: "secret" },
          });
          return;
        }

        // 0b) action-button gate — if an assistant message offered buttons
        // and is still unanswered, this user message may be the answer. Each
        // open question's prompt says how (see answerTarget): a loose one
        // matches the labels (exact, then AI), and a reply that matches none
        // closes it and is routed as usual; an exact one takes only its own
        // label, and anything else carries on below. A match skips the
        // classifier/skills entirely.
        const target = fromUser
          ? answerTarget(text, yield* gate.openQuestions(event.id), event.causationId)
          : ({ kind: "none" } as const);
        if (target.kind !== "none") {
          const selected =
            target.kind === "exact"
              ? target.label
              : target.kind === "dismiss"
                ? null
                : exactLabel(text, target.actions) === undefined &&
                    isSurelyARequest(
                      yield* classifier
                        .classify(text)
                        .pipe(Effect.catch(() => Effect.succeed([]))),
                      router.fastPath,
                    )
                  ? null
                  : yield* matchAction(text, target.actions, fastAi);
          const closes =
            selected !== null || target.kind === "dismiss" || (target.kind === "match" && target.closedByOtherMessages);
          if (closes) {
            yield* events.emit({
              type: MessageActionSelectedEvent.type,
              data: { messageId: target.id, selected },
            });
          }
          if (selected !== null) return;
          // It answers none of the buttons: the question closes unanswered
          // (or stays open, if its prompt says so), and the message is a
          // message like any other, so it gets a reply.
        }

        // 1) command-prefix match (zero threshold)
        const firstToken = text.split(/\s+/)[0]?.toLowerCase() ?? "";
        const bare = commandIndex.get(firstToken);
        const cmdMatch =
          (bare && !bare.trigger.slashOnly ? bare : undefined) ??
          (firstToken.startsWith("/")
            ? commandIndex.get(firstToken.slice(1))
            : undefined);

        if (cmdMatch) {
          yield* events.emit({
            type: IntentionMatchedEvent.type,
            data: {
              messageId: event.id,
              skill: cmdMatch.skill,
              handler: cmdMatch.handler,
              confidence: 1.0,
            },
          });
          return;
        }

        // 1b) #hashtags — a message naming a thread never goes to a skill.
        // "summarize #trip-plan" goes to that thread: one
        // ThreadMessageSentEvent per thread named (from the main
        // conversation, so the run reports back, and the answer reaches the
        // chat as a first run's does), and one short line acknowledges it.
        // A #name no thread has yet goes to the main agent, told to spawn a
        // thread by that name (threads.hashtags.ts, plugins.dispatcher.ts);
        // so does a message whose threads could not take it.
        if (parseThreadHashtags(text).length > 0) {
          const sent = yield* routeHashtags(threads, events, { id: event.id, content: text });
          if (sent.length === 0 || unknownHashtags(threads, text).length > 0) {
            yield* events.emit({
              type: IntentionUnknownEvent.type,
              data: { messageId: event.id, topCandidates: [] },
            });
          }
          return;
        }

        // Fill the slots a matched handler declared but this message omits.
        // Runs AFTER routing on purpose — see ./resolve-references — so it can
        // never change which handler runs, only what that handler is told.
        const withSlots = (
          needs: readonly string[] | undefined,
          current: { text: string; changed: boolean },
        ) =>
          Effect.gen(function* () {
            const gaps = missingSlots(current.text, needs);
            if (gaps.length === 0) return current;
            const filled = yield* fillSlots(
              current.text,
              gaps,
              yield* reads.recent(6),
              ai,
            );
            return filled.changed ? filled : current;
          });

        // 2) explicit user choice — the composer's intention chip. Routing is
        // settled; slot filling below still runs, so picking a chip never costs
        // you the grounding.
        const chosen = event.data.intent;
        if (chosen?.skill && chosen?.handler) {
          const entry = registry.findById(`${chosen.skill}.${chosen.handler}`);
          if (entry && entry.trigger.kind === "message") {
            const final = yield* withSlots(entry.trigger.needs, {
              text,
              changed: false,
            });
            yield* events.emit({
              type: IntentionMatchedEvent.type,
              data: {
                messageId: event.id,
                skill: entry.skill,
                handler: entry.handler,
                confidence: 1.0,
                ...(final.changed ? { resolvedContent: final.text } : {}),
              },
            });
            return;
          }
        }

        // 3) route the user's own words FIRST. The router is MiniLM alone when
        // it is confident, and MiniLM + the DecisionModel when it is not — see
        // core/router.service.ts.
        let decision = yield* router.route(text);
        let resolved = { text, changed: false };

        // 4) only if that failed, try rewriting the message to stand on its own
        // and route again — "and tomorrow?" carries no intent until the
        // previous turn is folded into it.
        //
        // Gating the rewrite on a FAILED routing is what makes it safe.
        // A rewrite is the one step here that can change which handler runs, and
        // an unconditional one will eventually reroute a message that was
        // already routed correctly: "how is the weather tomorrow?" classifies to
        // `weather.current` at 0.84 entirely on its own, and nothing good can
        // come of letting a model second-guess that. It also means the common
        // case — a message that routes fine — costs no model call at all.
        //
        // Whether the message leans on the previous turn is answered by the
        // routing request itself when the remote tier ran (it is one more
        // question against the same state, so it costs nothing), and by the
        // local keyword heuristic when it did not.
        const dependent =
          decision.selfContained === null
            ? needsResolution(text)
            : !decision.selfContained;

        if (!decision.id && dependent) {
          resolved = yield* resolveReferences(text, yield* reads.recent(6), ai);
          if (resolved.changed) {
            const retry = yield* router.route(resolved.text);
            if (retry.id) decision = retry;
            else resolved = { text, changed: false };
          }
        }

        if (decision.id) {
          const entry = registry.findById(decision.id);
          if (entry && entry.trigger.kind === "message") {
            // 5) fill the slots this handler declared but the message omits.
            const final = yield* withSlots(entry.trigger.needs, resolved);
            yield* events.emit({
              type: IntentionMatchedEvent.type,
              data: {
                messageId: event.id,
                skill: entry.skill,
                handler: entry.handler,
                confidence: decision.confidence,
                ...(final.changed ? { resolvedContent: final.text } : {}),
              },
            });
            return;
          }
        }

        yield* events.emit({
          type: IntentionUnknownEvent.type,
          data: {
            messageId: event.id,
            topCandidates: decision.candidates
              .slice(0, TOP_CANDIDATES)
              .map((r) => ({ id: r.id, score: r.score })),
          },
        });
      });

    yield* Effect.forkScoped(
      subscribeWithCausation(MessageCreatedEvent, handle),
    );
    yield* Effect.log("ClassifierSubscriber: subscribed");
  }),
);
