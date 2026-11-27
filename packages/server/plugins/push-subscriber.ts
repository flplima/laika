import { Effect, Layer } from "effect";
import { MessageCreatedEvent } from "@laika/shared/events";
import { Push } from "../core/push.service";
import { subscribeWithCausation } from "../events/events.service";

/**
 * Forward every assistant `MessageCreatedEvent` as a push notification to all
 * subscribed clients. Mirrors the old PushService @OnEvent handler.
 */
export const PushSubscriberLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const push = yield* Push;

    yield* Effect.forkScoped(
      subscribeWithCausation(MessageCreatedEvent, (event) =>
        Effect.gen(function* () {
          if (event.data.role !== "assistant") return;
          const body =
            event.data.content.length > 100
              ? event.data.content.slice(0, 100) + "…"
              : event.data.content;
          yield* push
            .sendToAll({
              title: "Laika",
              body,
              data: { messageId: event.id },
            })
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
