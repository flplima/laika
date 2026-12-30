/**
 * App-internal events. These exist to type XState transitions and inter-actor
 * messaging. They never cross the wire — the wire vocabulary lives in
 * `@laika/shared/events` (BaseEvent + the 6 core types). Only `MessageCreatedEvent`
 * gets posted to the api by the server-events client.
 */
import { BaseEvent } from "@laika/shared/events";
import type { Attachment } from "@laika/shared/events";

/**
 * The server matched a user reply to an assistant message's action buttons.
 * `selected` is the chosen label, or null for 'unknown'. Translated from the
 * wire `MessageActionSelectedEvent`; the machine folds it to disable the
 * buttons and highlight the selection.
 */
export class MessageActionSelectedLocalEvent extends BaseEvent<{
  messageId: string;
  selected: string | null;
  /** A typed answer (`MessagePrompt.input`), with `selected: null`. */
  text?: string;
}> {
  static readonly type = "MESSAGE_ACTION_SELECTED";
  declare readonly type: typeof MessageActionSelectedLocalEvent.type;
}

/**
 * User dismissed an action-button question via the options-bar "×" — cancel it
 * without answering. The machine folds it locally (marks the message answered
 * with `selected: null` so the composer returns immediately) and forwards it to
 * `postCancellation` effect (app/effects.ts), which POSTs a wire `MessageActionSelectedEvent` so the
 * server clears its pending question and the skill can handle the no-response.
 */
export class CancelPendingQuestionEvent extends BaseEvent<{
  messageId: string;
}> {
  static readonly type = "CANCEL_PENDING_QUESTION";
  declare readonly type: typeof CancelPendingQuestionEvent.type;
}

/**
 * The user pressed a button of an exact prompt (an invitation to a call):
 * posted as a wire `MessageActionSelectedEvent` naming the button by label
 * and id, so the answer goes to that message and is no message of its own.
 * Or typed an answer in a card's field (`text`, with `selected: null` and
 * no button).
 */
export class SelectPromptButtonEvent extends BaseEvent<{
  messageId: string;
  selected: string | null;
  buttonId?: string;
  text?: string;
}> {
  static readonly type = "SELECT_PROMPT_BUTTON";
  declare readonly type: typeof SelectPromptButtonEvent.type;
}

export class NewUserMessageEvent extends BaseEvent<{
  /** UUIDv7 — used as both pending id and wire event id. */
  messageId: string;
  content: string;
  /** Attachments to post on the wire alongside the message. */
  attachments?: Attachment[];
  /**
   * When true, this is a secret reply (e.g. a pasted OAuth code). The real
   * `content` is sent on the wire (type "secret") but never stored locally —
   * the pending bubble + IndexedDB hold "******" instead.
   */
  secret?: boolean;
  /** User-chosen routing from the composer's intention chip (skips server classify). */
  intent?: { skill: string; handler: string };
}> {
  static readonly type = "NEW_USER_MESSAGE";
  declare readonly type: typeof NewUserMessageEvent.type;
}

export class UserMessageSubmittedEvent extends BaseEvent<{
  content: string;
  role: string;
  /**
   * Idempotency key, minted by the composer when the draft starts and reused
   * for every submit of that draft. It becomes the pending id AND the wire
   * event id, so a handler that fires twice for one tap posts the same event
   * twice and the id-idempotent log (server + local store) absorbs it. Omit
   * and the machine mints one per submit.
   */
  messageId?: string;
  messageType?: string;
  /** Images / markdown docs / URLs attached to this outgoing message. */
  attachments?: Attachment[];
  /** Submit as a masked secret (see {@link NewUserMessageEvent.secret}). */
  secret?: boolean;
  /** User-chosen routing from the composer's intention chip. */
  intent?: { skill: string; handler: string };
}> {
  static readonly type = "USER_MESSAGE_SUBMITTED";
  declare readonly type: typeof UserMessageSubmittedEvent.type;
}

export class ResetDatabaseEvent extends BaseEvent {
  static readonly type = "RESET_DATABASE";
  declare readonly type: typeof ResetDatabaseEvent.type;
}

export class ServerConnectionEstablishedEvent extends BaseEvent {
  static readonly type = "SERVER_CONNECTION_ESTABLISHED";
  declare readonly type: typeof ServerConnectionEstablishedEvent.type;
}

export class ServerConnectionLostEvent extends BaseEvent {
  static readonly type = "SERVER_CONNECTION_LOST";
  declare readonly type: typeof ServerConnectionLostEvent.type;
}

export class MessageReceivedFromServerEvent extends BaseEvent<{
  message: any;
}> {
  static readonly type = "MESSAGE_RECEIVED_FROM_SERVER";
  declare readonly type: typeof MessageReceivedFromServerEvent.type;
}

export class AiThinkingEvent extends BaseEvent<{ thinking: string | null }> {
  static readonly type = "AI_THINKING";
  declare readonly type: typeof AiThinkingEvent.type;
}

/** The answer being written: its whole text so far, `""` when taken back. */
export class AiStreamingEvent extends BaseEvent<{ text: string }> {
  static readonly type = "AI_STREAMING";
  declare readonly type: typeof AiStreamingEvent.type;
}

/**
 * Any agent-thread wire event (`Thread*Event`, see ../events.ts), passed
 * through as-is: `thread-cards.ts` folds it into the thread cards.
 */
export class ThreadEventReceivedEvent extends BaseEvent<{
  eventId: string;
  eventType: string;
  timestamp: number;
  data: unknown;
}> {
  static readonly type = "THREAD_EVENT_RECEIVED";
  declare readonly type: typeof ThreadEventReceivedEvent.type;
}

/**
 * An action or a rule event passed on the stream (`APPROVAL_STREAM_EVENT_TYPES`):
 * an open Approvals sheet asks for its data again. It carries nothing: the
 * data comes over HTTP.
 */
export class ApprovalsChangedEvent extends BaseEvent<Record<string, never>> {
  static readonly type = "APPROVALS_CHANGED";
  declare readonly type: typeof ApprovalsChangedEvent.type;
}

/** The ✕ on a thread card. Posted as a wire `ThreadCancelRequestedEvent`. */
export class CancelThreadEvent extends BaseEvent<{ threadId: string }> {
  static readonly type = "CANCEL_THREAD";
  declare readonly type: typeof CancelThreadEvent.type;
}

/**
 * The ✕ of a follow-up in a thread's sheet. Posted as a wire
 * `ThreadFollowupCancelRequestedEvent`.
 */
export class CancelThreadFollowupEvent extends BaseEvent<{
  followupId: string;
}> {
  static readonly type = "CANCEL_THREAD_FOLLOWUP";
  declare readonly type: typeof CancelThreadFollowupEvent.type;
}

/**
 * The composer of a thread's sheet. Posted as a wire
 * `ThreadMessageSentEvent` with the same id, which the card's pending
 * message waits for.
 */
export class SendThreadMessageEvent extends BaseEvent<{
  threadId: string;
  content: string;
}> {
  static readonly type = "SEND_THREAD_MESSAGE";
  declare readonly type: typeof SendThreadMessageEvent.type;
}


export class MessageSavedOnDatabaseEvent extends BaseEvent<{
  message: any;
}> {
  static readonly type = "MESSAGE_SAVED_ON_DATABASE";
  declare readonly type: typeof MessageSavedOnDatabaseEvent.type;
}

/**
 * The server is about to replay `total` historical events before going live.
 * Sent as the first SSE frame (see packages/core/http/routes/events.ts).
 *
 * Without it a cold start has no idea how much is coming, so it paints each
 * message as it lands — hundreds of re-renders, and the app looks like it's
 * hanging. Knowing the size lets the UI hold the list back and show progress.
 */
export class ServerReplayStartedEvent extends BaseEvent<{
  total: number;
}> {
  static readonly type = "SERVER_REPLAY_STARTED";
  declare readonly type: typeof ServerReplayStartedEvent.type;
}

export class ServerInitializedClientEvent extends BaseEvent<{
  serverTimestamp: number;
}> {
  static readonly type = "SERVER_INITIALIZED_CLIENT";
  declare readonly type: typeof ServerInitializedClientEvent.type;
}

export class DatabaseResetCompletedEvent extends BaseEvent {
  static readonly type = "DATABASE_RESET_COMPLETED";
  declare readonly type: typeof DatabaseResetCompletedEvent.type;
}

export class ErrorOccurredEvent extends BaseEvent<{ error: string }> {
  static readonly type = "ERROR_OCCURRED";
  declare readonly type: typeof ErrorOccurredEvent.type;
}




export { BaseEvent };
