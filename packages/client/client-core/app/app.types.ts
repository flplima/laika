/**
 * The types ./app.machine.ts is checked against: `Events` has the exact events
 * the statechart handles and `Context` has the exact keys its `contextKeys`
 * declares.
 *
 * The context is the chat's state: every field of `ChatModel`
 * (../services/chat-data.schema.ts, the same fields the view's `Model` has)
 * except `connection`, which is the machine's state value.
 * `./app.selectors.ts` turns a snapshot back into a `ChatModel`.
 *
 * Every view `Message` has one event here, with the Message's fields as its
 * `data` (see `MESSAGE_EVENT_TYPES` in ./app.selectors.ts).
 */

import type {
  AudioAttachmentValue,
  ChatMessage,
  ChatModel,
  ClassifyResult,
  IntentCandidate,
  ApprovalsValue,
  SidebarPanelValue,
} from "../services/chat-data.schema";
import type { ThreadCard } from "../thread-cards";

export type {
  ChatMessage,
  ChatModel,
  QueuedMessage,
} from "../services/chat-data.schema";

export type Context = Omit<ChatModel, "connection">;

/**
 * One machine event: a serializable `type` and `data`. Events that come from
 * the server stream also carry the wire event's `id` and `causationId`.
 */
export interface AppEventOf<T extends string, D = Record<string, never>> {
  readonly type: T;
  readonly data: D;
  readonly id?: string;
  readonly causationId?: string | null;
}

/** Every event the machine accepts from outside, keyed by its `type`. */
export interface Events {
  // Local database
  MESSAGES_LOADED: AppEventOf<
    "MESSAGES_LOADED",
    {
      readonly messages: ReadonlyArray<ChatMessage>;
      readonly maxMessageId: string | null;
      /** The saved thread cards, when the store keeps any. */
      readonly threads?: ReadonlyArray<ThreadCard>;
    }
  >;
  MESSAGES_LOAD_FAILED: AppEventOf<
    "MESSAGES_LOAD_FAILED",
    { readonly error: string }
  >;
  MESSAGE_SAVED_ON_DATABASE: AppEventOf<
    "MESSAGE_SAVED_ON_DATABASE",
    { readonly message: ChatMessage }
  >;
  OLDER_MESSAGES_REQUESTED: AppEventOf<"OLDER_MESSAGES_REQUESTED">;
  OLDER_MESSAGES_LOADED: AppEventOf<
    "OLDER_MESSAGES_LOADED",
    { readonly messages: ReadonlyArray<ChatMessage> }
  >;
  RESET_DATABASE: AppEventOf<"RESET_DATABASE">;
  DATABASE_RESET_COMPLETED: AppEventOf<"DATABASE_RESET_COMPLETED">;

  // Connection
  SERVER_CONNECTION_ESTABLISHED: AppEventOf<"SERVER_CONNECTION_ESTABLISHED">;
  SERVER_CONNECTION_LOST: AppEventOf<
    "SERVER_CONNECTION_LOST",
    { readonly reason: string }
  >;
  /**
   * The server directory changed its choice (`ServerDirectory.watch`):
   * `moved` means another server, so the stream reconnects to it.
   */
  SERVER_CHANGED: AppEventOf<
    "SERVER_CHANGED",
    {
      readonly baseUrl: string;
      readonly node: string | null;
      readonly multiple: boolean;
      readonly moved: boolean;
    }
  >;
  /** The app came back to the foreground (iPhone: ChatViewController). */
  APP_FOREGROUNDED: AppEventOf<"APP_FOREGROUNDED">;
  /** The app left the screen (iPhone): the stream closes until it is back. */
  APP_BACKGROUNDED: AppEventOf<"APP_BACKGROUNDED">;
  ERROR_OCCURRED: AppEventOf<"ERROR_OCCURRED", { readonly error: string }>;

  // Server protocol
  SERVER_REPLAY_STARTED: AppEventOf<
    "SERVER_REPLAY_STARTED",
    { readonly total: number }
  >;
  SERVER_INITIALIZED_CLIENT: AppEventOf<
    "SERVER_INITIALIZED_CLIENT",
    { readonly serverTimestamp: number }
  >;
  MESSAGE_RECEIVED_FROM_SERVER: AppEventOf<
    "MESSAGE_RECEIVED_FROM_SERVER",
    { readonly message: ChatMessage; readonly causationId: string }
  >;
  AI_THINKING: AppEventOf<"AI_THINKING", { readonly thinking: string | null }>;
  AI_STREAMING: AppEventOf<"AI_STREAMING", { readonly text: string }>;
  THREAD_EVENT_RECEIVED: AppEventOf<
    "THREAD_EVENT_RECEIVED",
    {
      readonly eventId: string;
      readonly eventType: string;
      readonly timestamp: number;
      readonly data: unknown;
    }
  >;
  MESSAGE_ACTION_SELECTED: AppEventOf<
    "MESSAGE_ACTION_SELECTED",
    {
      readonly messageId: string;
      readonly selected: string | null;
      /** A typed answer, kept as the message's `answeredText`. */
      readonly text?: string;
    }
  >;

  // Posts the server acknowledged
  MESSAGE_POSTED: AppEventOf<"MESSAGE_POSTED", { readonly messageId: string }>;
  CANCELLATION_POSTED: AppEventOf<
    "CANCELLATION_POSTED",
    { readonly messageId: string }
  >;
  THREAD_CANCEL_POSTED: AppEventOf<
    "THREAD_CANCEL_POSTED",
    { readonly threadId: string }
  >;
  FOLLOWUP_CANCEL_POSTED: AppEventOf<
    "FOLLOWUP_CANCEL_POSTED",
    { readonly followupId: string }
  >;
  THREAD_MESSAGE_POSTED: AppEventOf<
    "THREAD_MESSAGE_POSTED",
    { readonly threadId: string; readonly messageId: string }
  >;

  // Composer and UI
  DRAFT_CHANGED: AppEventOf<"DRAFT_CHANGED", { readonly value: string }>;
  DRAFT_CLASSIFIED: AppEventOf<
    "DRAFT_CLASSIFIED",
    { readonly result: ClassifyResult }
  >;
  INTENT_CANDIDATE_SELECTED: AppEventOf<
    "INTENT_CANDIDATE_SELECTED",
    { readonly candidate: IntentCandidate }
  >;
  INTENT_RAIL_TOGGLED: AppEventOf<"INTENT_RAIL_TOGGLED">;
  DRAFT_SUBMITTED: AppEventOf<"DRAFT_SUBMITTED">;
  QUESTION_OPTION_TAPPED: AppEventOf<
    "QUESTION_OPTION_TAPPED",
    { readonly messageId: string; readonly option: string }
  >;
  /**
   * A card's button (`viewChat`'s card for a prompt that leaves the message
   * field alone): answered like the options bar's button of that prompt.
   */
  CARD_BUTTON_PRESSED: AppEventOf<
    "CARD_BUTTON_PRESSED",
    { readonly cardId: string; readonly buttonId: string }
  >;
  /**
   * A card's input submitted: a typed answer to the card's prompt, when it
   * has `input` (a thread's question). Answered by name, as an exact
   * prompt's button is; ignored when empty, offline or no longer open.
   */
  CARD_INPUT_SUBMITTED: AppEventOf<
    "CARD_INPUT_SUBMITTED",
    { readonly cardId: string; readonly text: string }
  >;
  /** The app's clock passed the deadline of an open call invitation. */
  CALL_INVITES_DUE: AppEventOf<"CALL_INVITES_DUE", { readonly now: number }>;
  /** Answer on a call invitation, where this device cannot make calls. */
  CALL_INVITE_UNAVAILABLE: AppEventOf<
    "CALL_INVITE_UNAVAILABLE",
    { readonly messageId: string }
  >;
  /** The options bar's "×": answer the question with nothing. */
  CANCEL_PENDING_QUESTION: AppEventOf<
    "CANCEL_PENDING_QUESTION",
    { readonly messageId: string }
  >;
  /** The ✕ on a thread card. */
  CANCEL_THREAD: AppEventOf<"CANCEL_THREAD", { readonly threadId: string }>;
  /** The ✕ of a follow-up in a thread's sheet. */
  CANCEL_FOLLOWUP: AppEventOf<
    "CANCEL_FOLLOWUP",
    { readonly followupId: string }
  >;
  /** Tapping a thread card opens its conversation in a sheet. */
  THREAD_SHEET_OPENED: AppEventOf<
    "THREAD_SHEET_OPENED",
    { readonly threadId: string }
  >;
  THREAD_SHEET_CLOSED: AppEventOf<"THREAD_SHEET_CLOSED">;
  COMPOSER_FOCUSED: AppEventOf<"COMPOSER_FOCUSED">;
  COMPOSER_BLURRED: AppEventOf<"COMPOSER_BLURRED">;
  SIDEBAR_OPENED: AppEventOf<"SIDEBAR_OPENED">;
  SIDEBAR_CLOSED: AppEventOf<"SIDEBAR_CLOSED">;
  /** What the server answered for the drawer's panels (none on a failure). */
  SIDEBAR_PANELS_LOADED: AppEventOf<
    "SIDEBAR_PANELS_LOADED",
    { readonly panels: ReadonlyArray<SidebarPanelValue> }
  >;
  /** A panel row with `send`: its text goes as the user's message. */
  SIDEBAR_PANEL_ROW_TAPPED: AppEventOf<
    "SIDEBAR_PANEL_ROW_TAPPED",
    { readonly text: string }
  >;
  /** The drawer's Approvals row: the sheet opens and asks for its data. */
  APPROVALS_SHEET_OPENED: AppEventOf<"APPROVALS_SHEET_OPENED">;
  APPROVALS_SHEET_CLOSED: AppEventOf<"APPROVALS_SHEET_CLOSED">;
  APPROVALS_SHEET_RESIZED: AppEventOf<
    "APPROVALS_SHEET_RESIZED",
    { readonly detent: "half" | "full" }
  >;
  /** What the server answered for the screen; null: it failed. */
  APPROVALS_LOADED: AppEventOf<
    "APPROVALS_LOADED",
    { readonly approvals: ApprovalsValue | null }
  >;
  /** An action or rule event passed on the stream. */
  APPROVALS_CHANGED: AppEventOf<"APPROVALS_CHANGED">;
  /** A rule's Remove. */
  APPROVAL_RULE_REMOVE_PRESSED: AppEventOf<
    "APPROVAL_RULE_REMOVE_PRESSED",
    { readonly ruleId: string }
  >;
  /** The server's answer to a Remove: `removed` false when it failed. */
  APPROVAL_RULE_REMOVED: AppEventOf<
    "APPROVAL_RULE_REMOVED",
    { readonly ruleId: string; readonly removed: boolean }
  >;
  /** The composer's + button. Accepted and ignored until attachments land. */
  ADD_PRESSED: AppEventOf<"ADD_PRESSED">;

  // Voice messages: the composer's microphone and the recorder's answers
  /** The platform has a recorder (`VoiceRecorder.available`). */
  VOICE_AVAILABLE: AppEventOf<"VOICE_AVAILABLE">;
  /** The microphone pressed: start recording. */
  VOICE_PRESSED: AppEventOf<"VOICE_PRESSED">;
  /** Let go: send it (dropped when under a second). */
  VOICE_RELEASED: AppEventOf<"VOICE_RELEASED">;
  /** Slid away: drop it. */
  VOICE_CANCELLED: AppEventOf<"VOICE_CANCELLED">;
  /** The microphone opened: it records. */
  VOICE_STARTED: AppEventOf<"VOICE_STARTED", { readonly id: string }>;
  /** It could not (permission off, no microphone): `reason` says so. */
  VOICE_START_FAILED: AppEventOf<
    "VOICE_START_FAILED",
    { readonly id: string; readonly reason: string }
  >;
  /** Stopped and kept: how long it is. */
  VOICE_RECORDED: AppEventOf<
    "VOICE_RECORDED",
    { readonly id: string; readonly durationMs: number }
  >;
  /** Uploaded and transcribed: now a normal message. */
  VOICE_TRANSCRIBED: AppEventOf<
    "VOICE_TRANSCRIBED",
    {
      readonly id: string;
      readonly transcript: string;
      readonly attachment: AudioAttachmentValue;
    }
  >;
  VOICE_UPLOAD_FAILED: AppEventOf<
    "VOICE_UPLOAD_FAILED",
    { readonly id: string; readonly error: string }
  >;
  /** Retry on a failed voice message. */
  VOICE_RETRIED: AppEventOf<"VOICE_RETRIED", { readonly id: string }>;
  /** Dragged up to full screen, or back down to half. */
  THREAD_SHEET_RESIZED: AppEventOf<
    "THREAD_SHEET_RESIZED",
    { readonly detent: "half" | "full" }
  >;
  THREAD_DRAFT_CHANGED: AppEventOf<
    "THREAD_DRAFT_CHANGED",
    { readonly value: string }
  >;
  /** Send the sheet's draft to its thread (`ThreadMessageSentEvent`). */
  THREAD_DRAFT_SUBMITTED: AppEventOf<"THREAD_DRAFT_SUBMITTED">;
  /** Show or hide a tool call's args and result. */
  THREAD_TOOL_CALL_TOGGLED: AppEventOf<
    "THREAD_TOOL_CALL_TOGGLED",
    { readonly key: string }
  >;
  ATTACHMENT_SHEET_OPENED: AppEventOf<
    "ATTACHMENT_SHEET_OPENED",
    { readonly url: string; readonly title: string }
  >;
  ATTACHMENT_SHEET_CLOSED: AppEventOf<"ATTACHMENT_SHEET_CLOSED">;
  ATTACHMENT_FETCHED: AppEventOf<
    "ATTACHMENT_FETCHED",
    { readonly url: string; readonly content: string }
  >;
  ATTACHMENT_FETCH_FAILED: AppEventOf<
    "ATTACHMENT_FETCH_FAILED",
    { readonly url: string; readonly error: string }
  >;
}

/**
 * The machine's own timers (delayed sends in ./app.machine.ts): the old MVU runtime's
 * `TimedOutServerConnect` and `TickedReconnect`, and the classify debounce.
 */
export interface InternalEvents {
  CONNECT_TIMEOUT: AppEventOf<"CONNECT_TIMEOUT">;
  RECONNECT: AppEventOf<"RECONNECT">;
  /** Typing paused for `CLASSIFY_DEBOUNCE_MS`: classify the draft. */
  DRAFT_PAUSED: AppEventOf<"DRAFT_PAUSED">;
  /** A second of recording. */
  VOICE_TICK: AppEventOf<"VOICE_TICK">;
  /** Five minutes of recording: it is sent. */
  VOICE_LIMIT: AppEventOf<"VOICE_LIMIT">;
}
