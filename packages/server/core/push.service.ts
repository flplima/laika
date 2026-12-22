import { Context, Effect, Layer, Option, Redacted } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import * as webpush from "web-push";
import {
  PushSubscriptionChangedEvent,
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
  type ApnsConfig,
} from "./apns";

// One subscription per clientId. Web browsers register a web-push endpoint
// (VAPID); the native LaikaIOS shell registers an APNs device token. Legacy
// records on disk have no `platform` field — they're web.
export interface WebPushSubscriptionRecord {
  platform?: "web";
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface ApnsSubscriptionRecord {
  platform: "apns";
  deviceToken: string;
}

export type PushSubscriptionRecord =
  | WebPushSubscriptionRecord
  | ApnsSubscriptionRecord;

export interface PushPayload {
  title: string;
  body: string;
  /** APNs `aps.category`: the buttons the iPhone shows (an invitation's). */
  category?: string;
  data?: Record<string, unknown>;
}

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

/** The device a subscription reaches: its APNs token or web-push endpoint. */
const deviceOf = (sub: PushSubscriptionRecord): string =>
  sub.platform === "apns" ? `apns:${sub.deviceToken}` : `web:${sub.endpoint}`;

/**
 * Who gets this push: one subscription per device. A device can hold more
 * than one clientId (the app renamed its clientId, or was reinstalled), and
 * each would get its own copy. The newest clientId wins; a device is skipped
 * when any of its clientIds has the app open.
 */
export const recipients = (
  subs: ReadonlyArray<readonly [clientId: string, sub: PushSubscriptionRecord, eventId: string]>,
  isPresent: (clientId: string) => boolean,
): { send: Array<[string, PushSubscriptionRecord]>; skipped: number } => {
  const byDevice = new Map<string, Array<(typeof subs)[number]>>();
  for (const entry of subs) {
    const key = deviceOf(entry[1]);
    byDevice.set(key, [...(byDevice.get(key) ?? []), entry]);
  }
  const send: Array<[string, PushSubscriptionRecord]> = [];
  let skipped = 0;
  for (const group of byDevice.values()) {
    if (group.some(([clientId]) => isPresent(clientId))) {
      skipped++;
      continue;
    }
    const [clientId, sub] = group.reduce((a, b) => (b[2] > a[2] ? b : a));
    send.push([clientId, sub]);
  }
  return { send, skipped };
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

    // One send, per-platform. Resolves void; failed/expired tokens are pruned.
    const sendToOne = (
      clientId: string,
      sub: PushSubscriptionRecord,
      payload: PushPayload,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (sub.platform === "apns") {
          if (!apnsConfig) return;
          const result = yield* Effect.tryPromise({
            try: () =>
              sendApnsNotification(apnsConfig, sub.deviceToken, payload),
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
        if (!webConfigured) return;
        yield* Effect.tryPromise({
          try: () =>
            webpush.sendNotification(
              sub as unknown as webpush.PushSubscription,
              JSON.stringify(payload),
            ),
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

    const sendToAll = (payload: PushPayload): Effect.Effect<void, PushError> =>
      Effect.gen(function* () {
        if (subs.size === 0) return;
        // Don't notify a device that is already watching. Presence is an open
        // /api/events stream, so this skips exactly the devices rendering this
        // message as it arrives — and, being per device, only those: a phone
        // in your pocket still buzzes while the laptop tab stays quiet.
        const { send: away, skipped } = recipients(
          Array.from(subs.entries()).map(
            ([clientId, sub]) => [clientId, sub, versions.get(clientId)?.eventId ?? ""] as const,
          ),
          presence.isPresent,
        );
        if (skipped > 0) {
          yield* Effect.logDebug(`Push: skipping ${skipped} device(s) with the app open`);
        }
        if (away.length === 0) return;
        yield* Effect.forEach(
          away,
          ([clientId, sub]) => sendToOne(clientId, sub, payload),
          { concurrency: 5 },
        );
      });

    return { subscribe, unsubscribe, sendToAll, listSubscribers };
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