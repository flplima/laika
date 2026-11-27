import { Effect } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Push, type PushSubscriptionRecord } from "../../core/push.service";

/**
 * POST /api/push/subscribe — register a push subscription for a client.
 * Two body shapes, one per platform:
 *
 *   web (browser, VAPID):   { clientId, subscription: { endpoint, keys } }
 *   ios (LaikaIOS, APNs): { clientId, platform: "apns", deviceToken }
 *
 * POST /api/push/unsubscribe — { clientId } drops the stored subscription.
 *
 * Subscriptions are keyed by clientId (one per client, last write wins) and
 * persisted by the Push service; `push-subscriber.ts` fans assistant messages
 * out to all of them.
 */

const parseSubscription = (body: unknown): PushSubscriptionRecord | null => {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;

  if (b.platform === "apns") {
    return typeof b.deviceToken === "string" && b.deviceToken.length > 0
      ? { platform: "apns", deviceToken: b.deviceToken }
      : null;
  }

  const sub = b.subscription as Record<string, unknown> | undefined;
  const keys = sub?.keys as Record<string, unknown> | undefined;
  if (
    sub &&
    typeof sub.endpoint === "string" &&
    typeof keys?.p256dh === "string" &&
    typeof keys?.auth === "string"
  ) {
    return {
      platform: "web",
      endpoint: sub.endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    };
  }
  return null;
};

export const postPushSubscribeHandler = Effect.gen(function* () {
  const push = yield* Push;
  const req = yield* HttpServerRequest.HttpServerRequest;

  const body = (yield* req.json) as Record<string, unknown> | null;
  const clientId =
    body && typeof body.clientId === "string" ? body.clientId : "";
  const subscription = parseSubscription(body);

  if (!clientId || !subscription) {
    return yield* HttpServerResponse.json(
      { error: "invalid_subscription" },
      { status: 400 },
    );
  }

  yield* push.subscribe(clientId, subscription);
  return yield* HttpServerResponse.json({ ok: true });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "subscribe_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.post./api/push/subscribe"),
);

export const postPushUnsubscribeHandler = Effect.gen(function* () {
  const push = yield* Push;
  const req = yield* HttpServerRequest.HttpServerRequest;

  const body = (yield* req.json) as Record<string, unknown> | null;
  const clientId =
    body && typeof body.clientId === "string" ? body.clientId : "";
  if (!clientId) {
    return yield* HttpServerResponse.json(
      { error: "invalid_client_id" },
      { status: 400 },
    );
  }

  yield* push.unsubscribe(clientId);
  return yield* HttpServerResponse.json({ ok: true });
}).pipe(
  Effect.catch((err) =>
    HttpServerResponse.json(
      { error: "unsubscribe_failure", message: String(err) },
      { status: 500 },
    ),
  ),
  Effect.withSpan("http.post./api/push/unsubscribe"),
);
