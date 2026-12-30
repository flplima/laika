/**
 * The shared view's Model and Message, schema-first.
 *
 * Every state and message is an Effect Schema: the tagged unions below are
 * `Schema.TaggedUnion`s that also carry one constructor per tag.
 */

import { Schema } from "effect";

// ── Domain Schemas ────────────────────────────────────────────────────────

import {
  ActiveSheetSchema,
  ApprovalsSchema,
  ApprovalsSheetSchema,
  ClassifyResultSchema,
  ChatMessageSchema,
  ComposerModeFields,
  ConnectionPhaseFields,
  ConnectionStateFields,
  DraftIntentStateFields,
  EMPTY_CLASSIFY_RESULT,
  IntentCandidateSchema,
  OutboxStateFields,
  QueuedMessageSchema,
  ReplayProgressSchema,
  SidebarPanelSchema,
  ThreadCardSchema,
  ThreadSheetSchema,
  VoiceMessageSchema,
  VoiceRecordingSchema,
} from "../client-core/services/chat-data.schema";

// The data the client services exchange lives in client-core, renderer-free;
// re-exported here so the view keeps one import site.
export {
  ChatMessageSchema,
  ClassifyResultSchema,
  IntentCandidateSchema,
  IntentMatchOffsetSchema,
  IntentRefSchema,
  QueuedMessageSchema,
  type ChatMessage,
  type ClassifyResult,
  type IntentCandidate,
  type IntentRef,
  type QueuedMessage,
} from "../client-core/services/chat-data.schema";
export { INITIAL_MESSAGE_PAGE_SIZE } from "../client-core/services/local-database.service";

export {
  ActiveSheetSchema,
  ReplayProgressSchema,
  ThreadCardSchema,
  ThreadSheetSchema,
  type ActiveSheet,
  type ThreadSheet,
  type ReplayProgress,
} from "../client-core/services/chat-data.schema";

// ── Tagged unions (field maps shared with client-core's `ChatModelSchema`) ──

type Variant<F extends Record<string, Schema.Struct.Fields>, K extends keyof F & string> =
  Schema.Struct.Type<F[K]> & { readonly _tag: K };

/** One constructor per tag: `ConnectionState.Connected()`, `Message.ChangedDraft({ value })`. */
type Constructors<F extends Record<string, Schema.Struct.Fields>> = {
  readonly [K in keyof F & string]: keyof F[K] extends never
    ? (value?: Record<string, never>) => Variant<F, K>
    : (value: Schema.Struct.Type<F[K]>) => Variant<F, K>;
};

/**
 * An Effect `Schema.TaggedUnion` that also carries one constructor per tag.
 * A constructor runs the variant's `make`, so it returns a plain object with
 * `_tag` first and the fields in declaration order.
 */
export const taggedUnion = <const F extends Record<string, Schema.Struct.Fields>>(
  casesByTag: F,
) => {
  const union = Schema.TaggedUnion(casesByTag);
  const constructors: Record<string, (value?: object) => unknown> = {};
  for (const [tag, variant] of Object.entries(union.cases)) {
    if (Reflect.has(union, tag)) {
      throw new Error(`Variant name conflicts with a union property: ${tag}`);
    }
    constructors[tag] = (value) => variant.make(value ?? {});
  }
  return Object.assign(union, constructors as Constructors<F>);
};

/** Mirrors the XState app machine's states (`client-core/app/app.machine.ts`). */
export const ConnectionState = taggedUnion(ConnectionStateFields);
export type ConnectionState = typeof ConnectionState.Type;

/**
 * Online catch-up vs live phase (`online.connected.catchingUp` vs `online.connected.live`).
 * Replaces the implicit `replay !== null` / `serverInitializedAt !== null` check.
 */
export const ConnectionPhase = taggedUnion(ConnectionPhaseFields);
export type ConnectionPhase = typeof ConnectionPhase.Type;

/**
 * Explicit outbox delivery lifecycle.
 * Makes `InFlight` explicit so a network failure mid-POST can recover the queued message
 * instead of silently dropping it.
 */
export const OutboxState = taggedUnion(OutboxStateFields);
export type OutboxState = typeof OutboxState.Type;

/**
 * Explicit composer interaction mode (`chat-journey` composer vs question options vs secret).
 * Replaces recomputing `findActiveQuestion` ad-hoc and makes secret replies explicit.
 */
export const ComposerMode = taggedUnion(ComposerModeFields);
export type ComposerMode = typeof ComposerMode.Type;

/**
 * Explicit draft intention routing state.
 * Replaces the 4-way combination of `draft`, `classifyResult.available`, `intentOverride`, and `railOpen`.
 */
export const DraftIntentState = taggedUnion(DraftIntentStateFields);
export type DraftIntentState = typeof DraftIntentState.Type;

// ── Single Source of Truth Model ──────────────────────────────────────────

export const Model = Schema.Struct({
  connection: ConnectionState,
  connectionPhase: ConnectionPhase,
  outbox: OutboxState,
  composerMode: ComposerMode,
  draftIntent: DraftIntentState,
  messages: Schema.Array(ChatMessageSchema),
  pendingMessages: Schema.Array(ChatMessageSchema),
  lastMessageId: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  /**
   * The answer being written, shown as a bubble under the transcript until
   * its message arrives. Absent or null: none.
   */
  streaming: Schema.optional(
    Schema.NullOr(Schema.Struct({ text: Schema.String, shown: Schema.Number })),
  ),
  /**
   * The message whose text is fading in: the newest one from Laika that
   * arrived live. `from` is the characters a draft had already shown.
   */
  reveal: Schema.optional(
    Schema.NullOr(Schema.Struct({ messageId: Schema.String, from: Schema.Number })),
  ),
  /** First catch-up timestamp of this session (never overwritten on reconnect). */
  serverInitializedAt: Schema.NullOr(Schema.Number),
  replay: Schema.NullOr(ReplayProgressSchema),
  queuedMessage: Schema.NullOr(QueuedMessageSchema),
  /** Composer UI state — part of the single Model tree rather than React useState. */
  draft: Schema.String,
  nextDraftId: Schema.NullOr(Schema.String),
  classifyResult: ClassifyResultSchema,
  intentOverride: Schema.NullOr(IntentCandidateSchema),
  railOpen: Schema.Boolean,
  /** Number of most-recent messages rendered initially; grows on scroll-up. */
  visibleCount: Schema.optional(Schema.Number),
  loadingOlderMessages: Schema.optional(Schema.Boolean),
  exhaustedOlderMessages: Schema.optional(Schema.Boolean),
  /** Currently open modal sheet (e.g. markdown document attachment viewer). */
  activeSheet: Schema.optional(Schema.NullOr(ActiveSheetSchema)),
  /** Agent threads, running and ended (cards in the transcript). */
  threads: Schema.optional(Schema.Array(ThreadCardSchema)),
  /** The thread conversation sheet open, if any. */
  threadSheet: Schema.optional(Schema.NullOr(ThreadSheetSchema)),
  /**
   * The node name of the server in use, set only while the client holds
   * two or more servers (the chat shows it); absent with one.
   */
  serverNode: Schema.optional(Schema.String),
  /**
   * The main composer has the focus: it takes the whole width and the
   * buttons around it hide. Absent: not focused.
   */
  composerFocused: Schema.optional(Schema.Boolean),
  /** The threads drawer is open over the chat. Absent: closed. */
  sidebarOpen: Schema.optional(Schema.Boolean),
  /**
   * The panels plugins add to the drawer, as the server last sent them: asked
   * for each time it opens, kept on screen while the next answer loads.
   * Absent: none asked for yet on this server.
   */
  sidebarPanels: Schema.optional(Schema.Array(SidebarPanelSchema)),
  /** The Approvals screen's rules and history, as the server last sent them. */
  approvals: Schema.optional(ApprovalsSchema),
  /** The Approvals sheet, open from the drawer. Absent or null: closed. */
  approvalsSheet: Schema.optional(Schema.NullOr(ApprovalsSheetSchema)),
  /** The platform can record voice messages: the composer has a microphone. */
  voiceAvailable: Schema.optional(Schema.Boolean),
  /** A voice message being recorded. Absent or null: none. */
  voiceRecording: Schema.optional(Schema.NullOr(VoiceRecordingSchema)),
  /** Recorded voice messages not posted yet, oldest first. */
  voiceMessages: Schema.optional(Schema.Array(VoiceMessageSchema)),
  /** Why the microphone did nothing (permission off, no microphone). */
  voiceNotice: Schema.optional(Schema.NullOr(Schema.String)),
});
export type Model = typeof Model.Type;

export { EMPTY_CLASSIFY_RESULT };

export const initialModel: Model = {
  connection: ConnectionState.ConnectingToLocalDatabase(),
  connectionPhase: ConnectionPhase.Inactive(),
  outbox: OutboxState.Idle(),
  composerMode: ComposerMode.ComposingText(),
  draftIntent: DraftIntentState.Untyped(),
  messages: [],
  pendingMessages: [],
  lastMessageId: null,
  thinking: null,
  serverInitializedAt: null,
  replay: null,
  queuedMessage: null,
  draft: "",
  nextDraftId: null,
  classifyResult: EMPTY_CLASSIFY_RESULT,
  intentOverride: null,
  railOpen: false,
};

// ── Fact-Named Messages (replaces XState Events + React local callbacks) ──

export const Message = taggedUnion({
  // Database lifecycle
  SucceededLoadMessages: {
    messages: Schema.Array(ChatMessageSchema),
    maxMessageId: Schema.NullOr(Schema.String),
  },
  FailedLoadMessages: {
    error: Schema.String,
  },
  SavedMessageOnDatabase: {
    message: ChatMessageSchema,
  },
  RequestedLoadOlderMessages: {},
  SucceededLoadOlderMessages: {
    messages: Schema.Array(ChatMessageSchema),
  },
  RequestedResetDatabase: {},
  CompletedResetDatabase: {},

  // SSE stream & connection lifecycle
  ConnectedServerStream: {},
  LostServerStream: {
    reason: Schema.String,
  },
  TimedOutServerConnect: {},
  TickedReconnect: {},
  ForegroundedApp: {},
  BackgroundedApp: {},
  OccurredError: {
    error: Schema.String,
  },

  // Server protocol events
  StartedServerReplay: {
    total: Schema.Number,
  },
  InitializedClientFromServer: {
    serverTimestamp: Schema.Number,
  },
  ReceivedMessageFromServer: {
    message: ChatMessageSchema,
    causationId: Schema.String,
  },
  UpdatedAiThinking: {
    thinking: Schema.NullOr(Schema.String),
  },
  UpdatedAiStreaming: {
    text: Schema.String,
  },
  ReceivedThreadEvent: {
    eventId: Schema.String,
    eventType: Schema.String,
    timestamp: Schema.Number,
    data: Schema.Unknown,
  },
  SelectedMessageAction: {
    messageId: Schema.String,
    selected: Schema.NullOr(Schema.String),
  },

  // Outbound POST completion facts
  SucceededPostMessage: {
    messageId: Schema.String,
  },
  SucceededPostCancellation: {
    messageId: Schema.String,
  },
  SucceededPostThreadCancel: {
    threadId: Schema.String,
  },
  SucceededPostFollowupCancel: {
    followupId: Schema.String,
  },
  SucceededPostThreadMessage: {
    threadId: Schema.String,
    messageId: Schema.String,
  },

  // Composer & UI interactions
  ChangedDraft: {
    value: Schema.String,
  },
  ReceivedClassifyResult: {
    result: ClassifyResultSchema,
  },
  SelectedIntentCandidate: {
    candidate: IntentCandidateSchema,
  },
  ToggledIntentRail: {},
  SubmittedDraft: {},
  TappedQuestionOption: {
    messageId: Schema.String,
    option: Schema.String,
  },
  DismissedQuestion: {
    messageId: Schema.String,
  },
  /** Answer on a call invitation, where this device cannot make calls. */
  TappedUnavailableCall: {
    messageId: Schema.String,
  },
  /** A button of a card (`UiBuilder.card`), by the card's and the button's ids. */
  PressedCardButton: {
    cardId: Schema.String,
    buttonId: Schema.String,
  },
  /** A card's input submitted, with what the field held. */
  SubmittedCardInput: {
    cardId: Schema.String,
    text: Schema.String,
  },
  ClickedCancelThread: {
    threadId: Schema.String,
  },
  OpenedThreadSheet: {
    threadId: Schema.String,
  },
  ClickedCancelFollowup: {
    followupId: Schema.String,
  },
  ClosedThreadSheet: {},
  /** The main composer took the focus (a tap or a click in it). */
  FocusedComposer: {},
  /** It lost it: a tap outside, the keyboard down, Escape. */
  BlurredComposer: {},
  /** The menu button (or a swipe from the left edge): the threads drawer. */
  OpenedSidebar: {},
  /** Its scrim, the "Laika" row, Escape or a swipe back. */
  ClosedSidebar: {},
  /** A plugin panel's row that carries text: sent as the user's message. */
  TappedSidebarPanelRow: { text: Schema.String },
  /** The drawer's Approvals row: the rules and the history, in a sheet. */
  OpenedApprovalsSheet: {},
  ClosedApprovalsSheet: {},
  ResizedApprovalsSheet: {
    detent: Schema.Literals(["half", "full"]),
  },
  /** A rule's Remove: the tool asks again. */
  PressedRemoveApprovalRule: { ruleId: Schema.String },
  /** The round + left of the composer. Nothing yet; later it attaches files. */
  PressedAdd: {},
  /** The microphone pressed (or Space/Enter on it): start recording. */
  PressedVoice: {},
  /** Let go of it (or Space/Enter again): send what was recorded. */
  ReleasedVoice: {},
  /** Slid left past the threshold: drop the recording. */
  CancelledVoice: {},
  /** Retry on a voice message that failed to upload. */
  RetriedVoiceMessage: { id: Schema.String },
  ResizedThreadSheet: {
    detent: Schema.Literals(["half", "full"]),
  },
  ChangedThreadDraft: {
    value: Schema.String,
  },
  SubmittedThreadDraft: {},
  ToggledThreadToolCall: {
    key: Schema.String,
  },
  OpenedAttachmentSheet: {
    url: Schema.String,
    title: Schema.String,
  },
  ClosedAttachmentSheet: {},
  SucceededFetchAttachment: {
    url: Schema.String,
    content: Schema.String,
  },
  FailedFetchAttachment: {
    url: Schema.String,
    error: Schema.String,
  },
});
export type Message = typeof Message.Type;
