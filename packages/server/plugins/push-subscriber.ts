import { Effect, Layer } from "effect";
import { MessageCreatedEvent, type MessageCreatedData } from "@laika/shared/events";
import {
  CALL_INVITE_CATEGORY,
  CALL_INVITE_NO_SNOOZE_CATEGORY,
  promptOf,
  type MessagePrompt,
} from "@laika/shared/message.prompt";
import { Push, type PushPayload } from "../core/push.service";
import { Events, subscribeWithCausation } from "../events/events.service";

/**
 * APNs categories of an invitation to a call (`ctx.call.invite`): the iPhone
 * registers both, with the buttons Answer, Later and Not now (Later only in
 * the first). Categories are static, so the buttons' titles are fixed; the
 * labels the prompt really has ride in `data.callInvite`, and the app posts
 * those. Defined with the prompt presets that pick them.
 */
export { CALL_INVITE_CATEGORY, CALL_INVITE_NO_SNOOZE_CATEGORY };

const clip = (text: string): string =>
  text.length > 100 ? text.slice(0, 100) + "…" : text;

/** The label of the prompt's button with this role, or null. */
const labelOf = (prompt: MessagePrompt, role: string): string | null =>
  prompt.buttons.find((b) => b.role === role)?.label ?? null;

/**
 * The notification for an assistant message. One whose prompt has a
 * `pushCategory` also carries that category and what the app needs to
 * answer it from the notification: the message id, the labels of its
 * `answer`, `snooze` and `decline` buttons (under `callInvite`, the key the
 * app reads), and the node that sent it (the server to post the answer to).
 * Every other message: title, body and the message id, as always.
 */
export const pushPayloadFor = (
  messageId: string,
  data: MessageCreatedData,
  node: string,
): PushPayload => {
  const base = { title: "Laika", body: clip(data.content) };
  const prompt = promptOf(data);
  if (!prompt?.pushCategory) return { ...base, data: { messageId } };
  return {
    ...base,
    category: prompt.pushCategory,
    data: {
      messageId,
      node,
      callInvite: {
        answer: labelOf(prompt, "answer"),
        snooze: labelOf(prompt, "snooze"),
        decline: labelOf(prompt, "decline"),
      },
    },
  };
};

/**
 * Forward every assistant `MessageCreatedEvent` as a push notification to all
 * subscribed clients. Mirrors the old PushService @OnEvent handler.
 */
export const PushSubscriberLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const push = yield* Push;
    const node = (yield* Events).node;

    yield* Effect.forkScoped(
      subscribeWithCausation(MessageCreatedEvent, (event) =>
        Effect.gen(function* () {
          if (event.data.role !== "assistant") return;
          yield* push
            .sendToAll(pushPayloadFor(event.id, event.data, node))
            .pipe(
              Effect.catch((err) =>
                Effect.logWarning(`Push send failed: ${err.message}`),
              ),
            );
        }),
      ),
    );

    yield* Effect.log("PushSubscriber: subscribed");
  }),
);
