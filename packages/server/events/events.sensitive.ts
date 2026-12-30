/**
 * Event types whose data holds credentials or other private material (a
 * plugin's stored OAuth tokens, push subscription keys).
 *
 * They live in the event log so every server has them, but they leave a
 * server only on a peer stream that proved itself with `LAIKA_PEER_TOKEN`
 * (`http/routes/events.ts`): never to a client, and never to a peer when no
 * token is configured. Without a token they simply stay local.
 */
export const SENSITIVE_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  // Plugin key-value storage: OAuth tokens, API keys a skill saved.
  "StorageChangedEvent",
  // Web-push endpoint keys and APNs device tokens.
  "PushSubscriptionChangedEvent",
  // A parked tool call's exact args: whatever the model put there, a token
  // or a password included. The card message shows `redact(args)` instead.
  "ActionRequestedEvent",
]);

export const isSensitiveEvent = (type: string): boolean =>
  SENSITIVE_EVENT_TYPES.has(type);

/** What a sensitive event's data is replaced with wherever events are shown. */
export const REDACTED = { redacted: true } as const;

/**
 * An event's data as it may be shown to a person or a client (the
 * visualizer, the message-details trace): a sensitive event keeps its place
 * in the picture and loses its payload.
 */
export const shownData = (type: string, data: unknown): unknown =>
  isSensitiveEvent(type) ? REDACTED : data;
