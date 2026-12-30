import { Effect, Layer, Stream } from "effect";
import {
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type MessageActionSelectedData,
  type MessageCreatedData,
} from "@laika/shared/events";
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  promptDeadline,
  promptOf,
  type MessagePrompt,
} from "@laika/shared/message.prompt";
import { pushButtonsOf } from "@laika/shared/push.categories";
import { Push, type PushPayload } from "../core/push.service";
import { Events, subscribeWithCausation } from "../events/events.service";

/** Defined with the prompt presets that pick them; re-exported for old imports. */
export { CALL_INVITE_CATEGORY, CALL_INVITE_NO_SNOOZE_CATEGORY };

/** `aps.thread-id` of a message of the main conversation. */
export const MAIN_THREAD_ID = "main";

const clip = (text: string): string =>
  text.length > 100 ? text.slice(0, 100) + "…" : text;

/** The label of the prompt's button with this role, or null. */
const labelOf = (prompt: MessagePrompt, role: string): string | null =>
  prompt.buttons.find((b) => b.role === role)?.label ?? null;

/** One line: what a prompt asks fits the lock screen. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The agent thread a message belongs to (`metadata.threadId`), else the main conversation. */
const threadOf = (data: MessageCreatedData): string => {
  const id = data.metadata?.["threadId"];
  return typeof id === "string" && id.length > 0 ? id : MAIN_THREAD_ID;
};

/**
 * The notification for an assistant message, built from its prompt:
 *
 * - every message: title, body (clipped), `data.messageId`, the message id
 *   as `collapseId` and its thread as `threadId`;
 * - a message with a prompt: its body on one line, `timeSensitive`, and the
 *   prompt's deadline as `expiresAt`;
 * - a prompt whose category has its buttons (`pushButtonsOf` is not null):
 *   `category`, `data.node` (the server to post the answer to) and
 *   `data.buttons`, exactly `pushButtonsOf(prompt)`. An invitation to a call
 *   also keeps `data.callInvite` (its labels), which installed apps read.
 */
export const pushPayloadFor = (
  messageId: string,
  data: MessageCreatedData,
  node: string,
  askedAt: number,
): PushPayload => {
  const prompt = promptOf(data);
  const base: PushPayload = {
    title: "Laika",
    body: clip(prompt ? oneLine(data.content) : data.content),
    collapseId: messageId,
    threadId: threadOf(data),
    data: { messageId },
  };
  if (!prompt) return base;
  const asked: PushPayload = {
    ...base,
    timeSensitive: true,
    expiresAt: promptDeadline(prompt, askedAt),
  };
  const buttons = pushButtonsOf(prompt);
  if (!buttons || !prompt.pushCategory) return asked;
  return {
    ...asked,
    category: prompt.pushCategory,
    data: {
      messageId,
      node,
      buttons,
      ...(data.callInvite
        ? {
            callInvite: {
              answer: labelOf(prompt, "answer"),
              snooze: labelOf(prompt, "snooze"),
              decline: labelOf(prompt, "decline"),
            },
          }
        : {}),
    },
  };
};

/**
 * Every assistant `MessageCreatedEvent` this server wrote becomes a push
 * (local channel: a message is pushed by its origin only). Every answer to a
 * prompt, local or replicated (the user may answer through a peer),
 * withdraws its notification from the devices this server sent it to.
 */
export const PushSubscriberLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const push = yield* Push;
    const events = yield* Events;
    const node = events.node;

    yield* Effect.forkScoped(
      subscribeWithCausation(MessageCreatedEvent, (event) =>
        Effect.gen(function* () {
          if (event.data.role !== "assistant") return;
          yield* push
            .sendToAll(pushPayloadFor(event.id, event.data, node, event.timestamp), {
              id: event.id,
              data: event.data,
            })
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning(`Push send failed: ${err.message}`),
              ),
            );
        }),
      ),
    );

    // Subscribed before the layer is up: no answer is missed.
    const answers = yield* events.subscribeAllQueue;
    yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromSubscription(answers), (event) => {
        if (event.type !== MessageActionSelectedEvent.type) return Effect.void;
        const { messageId } = event.data as MessageActionSelectedData;
        if (typeof messageId !== "string") return Effect.void;
        return push.withdraw(messageId).pipe(
          Effect.flatMap((n) =>
            n > 0 ? Effect.logDebug(`Push: withdrew ${messageId} from ${n} device(s)`) : Effect.void,
          ),
        );
      }),
    );

    yield* Effect.log("PushSubscriber: subscribed");
  }),
);
