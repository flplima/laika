/**
 * Who gets a notification, decided in one pure function: no I/O, no
 * Effect, so the rule is read and tested apart from the transport
 * (`push.service.ts` sends what this returns).
 */
import type { MessageCreatedData } from "@laika/shared/events";

// One subscription per clientId. Web browsers register a web-push endpoint
// (VAPID); the native apps register an APNs device token. Legacy records on
// disk have no `platform` field: they're web.
export interface WebPushSubscriptionRecord {
  platform?: "web";
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface ApnsSubscriptionRecord {
  platform: "apns";
  deviceToken: string;
}

export type PushSubscriptionRecord = WebPushSubscriptionRecord | ApnsSubscriptionRecord;

/** The device a subscription reaches: its APNs token or web-push endpoint. */
export const deviceOf = (sub: PushSubscriptionRecord): string =>
  sub.platform === "apns" ? `apns:${sub.deviceToken}` : `web:${sub.endpoint}`;

/** One subscription, with the id of the newest event that wrote it. */
export type PushDevice = readonly [clientId: string, sub: PushSubscriptionRecord, eventId: string];

export interface NotificationPolicyInput {
  readonly devices: ReadonlyArray<PushDevice>;
  /** Whether this clientId holds an open `/api/events` stream (`Presence.isPresent`). */
  readonly isPresent: (clientId: string) => boolean;
  /**
   * The message to notify. Today's rule does not read it (an approval is
   * skipped on an open app like any message); it is here so a rule that
   * does (a delivery field, quiet hours) changes this function alone.
   */
  readonly message: { readonly id: string; readonly data: MessageCreatedData };
}

export interface NotificationDecision {
  /** The subscriptions to send to: one per device. */
  readonly send: Array<[clientId: string, sub: PushSubscriptionRecord]>;
  /** Devices left out because the app is open on them. */
  readonly skipped: number;
}

/**
 * Which devices get this message. A device can hold more than one clientId
 * (the app renamed its clientId, or was reinstalled), and each would get its
 * own copy: the newest clientId wins. A device with the app open (any of its
 * clientIds present) gets none: it is already rendering the message.
 */
export const notificationPolicy = (input: NotificationPolicyInput): NotificationDecision => {
  const byDevice = new Map<string, PushDevice[]>();
  for (const entry of input.devices) {
    const key = deviceOf(entry[1]);
    byDevice.set(key, [...(byDevice.get(key) ?? []), entry]);
  }
  const send: Array<[string, PushSubscriptionRecord]> = [];
  let skipped = 0;
  for (const group of byDevice.values()) {
    if (group.some(([clientId]) => input.isPresent(clientId))) {
      skipped++;
      continue;
    }
    const [clientId, sub] = group.reduce((a, b) => (b[2] > a[2] ? b : a));
    send.push([clientId, sub]);
  }
  return { send, skipped };
};
