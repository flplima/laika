import { Clock, Context, Effect, Layer, Option, Redacted } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import * as webpush from "web-push";
import {
  PushSubscriptionChangedEvent,
  type MessageCreatedData,
  type PushSubscriptionChangedData,
} from "@laika/shared/events";
import { AppConfig } from "../runtime/runtime.config";
import { Events, type ServerEvent } from "../events/events.service";
import { followEvents } from "../projections/state.follow";
import { Presence } from "./presence.service";
import { PushError } from "../runtime/runtime.errors";
import {
  isApnsTokenGone,
  sendApnsNotification,
  type ApnsAlert,
  type ApnsConfig,
  type ApnsPayload,
  type ApnsSendResult,
} from "./apns";
import {
  deviceOf,
  notificationPolicy,
  type ApnsSubscriptionRecord,
  type PushSubscriptionRecord,
  type WebPushSubscriptionRecord,
} from "./push.policy";

export type {
  ApnsSubscriptionRecord,
  PushSubscriptionRecord,
  WebPushSubscriptionRecord,
} from "./push.policy";

/**
 * A notification: an APNs alert (`./apns`), which web push also gets as its
 * JSON. `collapseId` is the message id, `expiresAt` the deadline of the
 * prompt it carries, when it carries one (see `pushPayloadFor`).
 */
export type PushPayload = ApnsAlert;

/** How a notification leaves this server; tests swap it for a fake. */
export interface PushTransportShape {
  readonly apns: (cfg: ApnsConfig, deviceToken: string, payload: ApnsPayload) => Promise<ApnsSendResult>;
  readonly web: (
    sub: WebPushSubscriptionRecord,
    body: string,
    options: webpush.RequestOptions,
  ) => Promise<unknown>;
}

export const PushTransport = Context.Reference<PushTransportShape>("PushTransport", {
  defaultValue: () => ({
    apns: sendApnsNotification,
    web: (sub, body, options) =>
      webpush.sendNotification(sub as unknown as webpush.PushSubscription, body, options),
  }),
});

/**
 * Web push's equivalents of the APNs fields: `TTL` (seconds) to the prompt's
 * deadline, `topic` (≤ 32 URL-safe chars: the message id without its
 * dashes) so a resend replaces, and `urgency: high` for a prompt. Thread and
 * interruption level have none.
 */
export const webPushOptions = (payload: PushPayload, now: number): webpush.RequestOptions => ({
  ...(payload.expiresAt !== undefined
    ? { TTL: Math.max(0, Math.ceil((payload.expiresAt - now) / 1000)) }
    : {}),
  ...(payload.collapseId ? { topic: payload.collapseId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32) } : {}),
  ...(payload.timeSensitive ? { urgency: "high" as const } : {}),
});

/** How long after its deadline a notified prompt is still remembered for a withdraw. */
const NOTIFIED_GRACE_MS = 60 * 60_000;

// The JSON file subscriptions lived in before they moved into the event log.
// Read once at boot to backfill, then renamed to `<file>.migrated`.
const legacyStoragePath = (): string =>
  process.env.PUSH_SUBSCRIPTIONS_PATH ??
  path.join(process.cwd(), "storage", "push-subscriptions.json");

const readLegacyFile = (file: string): Array<[string, PushSubscriptionRecord]> => {
  try {
    if (!fs.existsSync(file)) return [];
    return Object.entries(
      JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, PushSubscriptionRecord>,
    );
  } catch {
    return [];
  }
};

const TYPES: ReadonlySet<string> = new Set([PushSubscriptionChangedEvent.type]);

/**
 * Push subscriptions, replicated across servers: subscribe/unsubscribe (and
 * pruning a dead token) are `PushSubscriptionChangedEvent`s, and the map below
 * is their projection, rebuilt from the log at boot and kept current for local
 * and replicated events, last write wins per clientId by event id. The events
 * hold endpoint keys and device tokens, so they are sensitive.
 *
 * Sending stays a reaction: `push-subscriber.ts` listens on the local channel,
 * so only the server that wrote a reply sends its notification, once.
 */
const makePush = Effect.gen(function* () {
    const presence = yield* Presence;
    const transport = yield* PushTransport;
    const publicKeyOpt = yield* AppConfig.vapidPublicKey;
    const privateKeyOpt = yield* AppConfig.vapidPrivateKey;
    const subject = yield* AppConfig.vapidSubject;

    const webConfigured =
      Option.isSome(publicKeyOpt) && Option.isSome(privateKeyOpt);
    if (webConfigured) {
      webpush.setVapidDetails(
        subject,
        Option.getOrThrow(publicKeyOpt),
        Redacted.value(Option.getOrThrow(privateKeyOpt)),
      );
    } else {
      yield* Effect.logWarning(
        "VAPID keys not configured — web push notifications disabled",
      );
    }

    // APNs provider credentials. The key comes inline (APNS_KEY_P8, with
    // literal "\n" escapes accepted) or from a .p8 file path.
    const apnsTeamId = yield* AppConfig.apnsTeamId;
    const apnsKeyId = yield* AppConfig.apnsKeyId;
    const apnsKeyInline = yield* AppConfig.apnsKeyP8;
    const apnsKeyPath = yield* AppConfig.apnsKeyP8Path;
    const apnsTopic = yield* AppConfig.apnsTopic;
    const apnsEnv = yield* AppConfig.apnsEnv;

    const apnsKeyPem = Option.isSome(apnsKeyInline)
      ? Redacted.value(Option.getOrThrow(apnsKeyInline)).replace(/\\n/g, "\n")
      : Option.isSome(apnsKeyPath) &&
          fs.existsSync(Option.getOrThrow(apnsKeyPath))
        ? fs.readFileSync(Option.getOrThrow(apnsKeyPath), "utf-8")
        : null;

    const apnsConfig: ApnsConfig | null =
      Option.isSome(apnsTeamId) &&
      Option.isSome(apnsKeyId) &&
      Option.isSome(apnsTopic) &&
      apnsKeyPem
        ? {
            teamId: Option.getOrThrow(apnsTeamId),
            keyId: Option.getOrThrow(apnsKeyId),
            privateKeyPem: apnsKeyPem,
            topic: Option.getOrThrow(apnsTopic),
            host:
              apnsEnv === "production"
                ? "api.push.apple.com"
                : "api.sandbox.push.apple.com",
          }
        : null;
    if (!apnsConfig) {
      yield* Effect.logWarning(
        "APNs credentials not configured — iOS push notifications disabled",
      );
    }

    const events = yield* Events;
    /** clientId → the newest event about it; `subscription: null` = gone. */
    const versions = new Map<string, { eventId: string; sub: PushSubscriptionRecord | null }>();
    const subs = new Map<string, PushSubscriptionRecord>();

    const applyEvent = (event: ServerEvent): Effect.Effect<void> =>
      Effect.sync(() => {
        const d = event.data as PushSubscriptionChangedData;
        if (typeof d?.clientId !== "string") return;
        const current = versions.get(d.clientId);
        if (current && current.eventId >= event.id) return;
        const sub = (d.subscription ?? null) as PushSubscriptionRecord | null;
        versions.set(d.clientId, { eventId: event.id, sub });
        if (sub) subs.set(d.clientId, sub);
        else subs.delete(d.clientId);
      });

    const record = (
      clientId: string,
      sub: PushSubscriptionRecord | null,
    ): Effect.Effect<void, PushError> =>
      events
        .emit({
          type: PushSubscriptionChangedEvent.type,
          data: { clientId, subscription: sub },
        })
        .pipe(
          Effect.flatMap(applyEvent),
          Effect.mapError(
            (cause) =>
              new PushError({
                message: sub ? "Failed to save subscription" : "Failed to remove subscription",
                cause,
              }),
          ),
        );

    // ── Projection: the whole log at boot, then live. ─────────────────────
    yield* followEvents({ label: "Push", types: TYPES, fromSeq: 0, apply: applyEvent });

    // ── Backfill: the legacy JSON file, once. ─────────────────────────────
    const legacyFile = legacyStoragePath();
    const legacy = readLegacyFile(legacyFile);
    if (legacy.length > 0) {
      const fresh = legacy.filter(([clientId]) => !versions.has(clientId));
      yield* Effect.forEach(fresh, ([clientId, sub]) => record(clientId, sub), {
        discard: true,
      }).pipe(
        Effect.andThen(
          Effect.try({
            try: () => fs.renameSync(legacyFile, `${legacyFile}.migrated`),
            catch: (cause) => new PushError({ message: "Failed to retire legacy file", cause }),
          }),
        ),
        Effect.andThen(
          Effect.log(`Push: backfilled ${fresh.length} subscription(s) into the event log`),
        ),
        Effect.catch((err) =>
          Effect.logError(`Push: backfill stopped, retried next boot: ${err.message}`),
        ),
      );
    }

    /** Subscribe, and drop this device's older clientIds: one push per device. */
    const subscribe = (
      clientId: string,
      sub: PushSubscriptionRecord,
    ): Effect.Effect<void, PushError> =>
      record(clientId, sub).pipe(
        Effect.andThen(
          Effect.forEach(
            Array.from(subs.entries()).filter(
              ([other, s]) => other !== clientId && deviceOf(s) === deviceOf(sub),
            ),
            ([other]) => record(other, null),
            { discard: true },
          ),
        ),
      );

    const unsubscribe = (clientId: string): Effect.Effect<void, PushError> =>
      record(clientId, null);

    /** Prune a subscription whose token the push service says is gone. */
    const prune = (clientId: string): Effect.Effect<void> =>
      subs.has(clientId)
        ? record(clientId, null).pipe(
            Effect.catch((err) =>
              Effect.logWarning(`Push: could not prune ${clientId}: ${err.message}`),
            ),
          )
        : Effect.void;

    const listSubscribers = (): Effect.Effect<string[]> =>
      Effect.sync(() => Array.from(subs.keys()));

    /**
     * The APNs devices each prompt's notification went to, until its
     * deadline (plus a grace): what a withdraw reaches. In memory: a restart
     * forgets them, and the notification then stays until the app clears it.
     */
    const notified = new Map<
      string,
      { devices: Array<[string, ApnsSubscriptionRecord]>; until: number }
    >();

    // One send, per-platform. Resolves void; failed/expired tokens are pruned.
    const sendToOne = (
      clientId: string,
      sub: PushSubscriptionRecord,
      payload: ApnsPayload,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (sub.platform === "apns") {
          if (!apnsConfig) return;
          const result = yield* Effect.tryPromise({
            try: () => transport.apns(apnsConfig, sub.deviceToken, payload),
            catch: (err) => ({ clientId, err }),
          });
          if (result.status !== 200) {
            if (isApnsTokenGone(result)) yield* prune(clientId);
            yield* Effect.logWarning(
              `APNs push failed for ${clientId}: ${result.status} ${result.reason ?? ""}`,
            );
          }
          return;
        }
        // A withdraw is APNs only: a web push must show a notification
        // (`userVisibleOnly`), or the browser shows a generic one.
        if (!webConfigured || "background" in payload) return;
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.tryPromise({
          try: () => transport.web(sub, JSON.stringify(payload), webPushOptions(payload, now)),
          catch: (err) => ({ clientId, err }),
        });
      }).pipe(
        Effect.catch((failure) =>
          Effect.gen(function* () {
            const status = (failure.err as { statusCode?: number })
              ?.statusCode;
            if (status === 410) yield* prune(failure.clientId);
            yield* Effect.logWarning(
              `Push notification failed for ${failure.clientId}: ${String(failure.err)}`,
            );
          }),
        ),
      );

    /**
     * Notify `message` on the devices `notificationPolicy` picks. A payload
     * with a deadline (a prompt) remembers its APNs devices for
     * {@link withdraw}.
     */
    const sendToAll = (
      payload: PushPayload,
      message: { readonly id: string; readonly data: MessageCreatedData },
    ): Effect.Effect<void, PushError> =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const [id, entry] of notified) if (entry.until < now) notified.delete(id);
        if (subs.size === 0) return;
        const { send: away, skipped } = notificationPolicy({
          devices: Array.from(subs.entries()).map(
            ([clientId, sub]) => [clientId, sub, versions.get(clientId)?.eventId ?? ""] as const,
          ),
          isPresent: presence.isPresent,
          message,
        });
        if (skipped > 0) {
          yield* Effect.logDebug(`Push: skipping ${skipped} device(s) with the app open`);
        }
        if (away.length === 0) return;
        if (payload.expiresAt !== undefined) {
          const devices = away.filter(
            (d): d is [string, ApnsSubscriptionRecord] => d[1].platform === "apns",
          );
          if (devices.length > 0) {
            notified.set(message.id, { devices, until: payload.expiresAt + NOTIFIED_GRACE_MS });
          }
        }
        yield* Effect.forEach(
          away,
          ([clientId, sub]) => sendToOne(clientId, sub, payload),
          { concurrency: 5 },
        );
      });

    /**
     * The prompt of `messageId` was answered or expired: send the devices its
     * notification reached a background push `{ data: { withdraw } }`, so the
     * app removes it. Once; a server that did not notify it has nothing to do.
     */
    const withdraw = (messageId: string): Effect.Effect<number> =>
      Effect.gen(function* () {
        const entry = notified.get(messageId);
        if (!entry) return 0;
        notified.delete(messageId);
        yield* Effect.forEach(
          entry.devices,
          ([clientId, sub]) =>
            sendToOne(clientId, sub, { background: true, data: { withdraw: messageId } }),
          { concurrency: 5, discard: true },
        );
        return entry.devices.length;
      });

    return { subscribe, unsubscribe, sendToAll, withdraw, listSubscribers };
  });

export class Push extends Context.Service<
  Push,
  Effect.Success<typeof makePush>
>()("Push") {
  /** Needs `Events` and `EventLog` from the caller (runtime.layer.ts). */
  static readonly Default = Layer.effect(Push)(makePush).pipe(
    Layer.provide(Presence.Default),
  );
}