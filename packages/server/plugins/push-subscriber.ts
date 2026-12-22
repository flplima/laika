import { Effect, Layer } from "effect";
import { MessageCreatedEvent, type MessageCreatedData } from "@laika/shared/events";
import { Push, type PushPayload } from "../core/push.service";
import { Events, subscribeWithCausation } from "../events/events.service";

/**
 * APNs categories of an invitation to a call (`ctx.call.invite`): the iPhone
 * registers both, with the buttons Answer, Later and Not now (Later only in
 * the first). Categories are static, so the buttons' titles are fixed; the
 * labels the invitation really has ride in `data.callInvite`, and the app
 * posts those.
 */
export const CALL_INVITE_CATEGORY = "LAIKA_CALL_INVITE";
export const CALL_INVITE_NO_SNOOZE_CATEGORY = "LAIKA_CALL_INVITE_NO_SNOOZE";

const clip = (text: string): string =>
  text.length > 100 ? text.slice(0, 100) + "…" : text;

/**
 * The notification for an assistant message. An invitation to a call also
 * carries its category and what the app needs to answer it from the
 * notification: the message id, the three labels, and the node that sent it
 * (the server to post the answer to). Every other message: title, body and
 * the message id, as always.
 */
export const pushPayloadFor = (
  messageId: string,
  data: MessageCreatedData,
  node: string,
): PushPayload => {
  const base = { title: "Laika", body: clip(data.content) };
  const invite = data.callInvite;
  if (!invite) return { ...base, data: { messageId } };
  return {
    ...base,
    category: invite.snooze ? CALL_INVITE_CATEGORY : CALL_INVITE_NO_SNOOZE_CATEGORY,
    data: {
      messageId,
      node,
      callInvite: {
        answer: invite.answer,
        snooze: invite.snooze,
        decline: invite.decline,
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
