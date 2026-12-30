/**
 * The data the client services read and write, as Effect Schemas: a stored
 * chat message, a user message waiting to be posted, and the draft
 * classifier's answer. Renderer-free, so the services and every UI layer
 * (the view's `chat.model.ts` re-exports these) share one definition.
 */

import { Schema } from "effect";
import { FOLLOWUP_ENDS } from "../thread-followups";

export const ChatMessageSchema = Schema.Struct({
  id: Schema.String,
  content: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  createdAt: Schema.String,
  type: Schema.String,
  metadata: Schema.optional(Schema.NullOr(Schema.String)),
  pending: Schema.optional(Schema.Boolean),
});
export type ChatMessage = typeof ChatMessageSchema.Type;

export const IntentRefSchema = Schema.Struct({
  skill: Schema.String,
  handler: Schema.String,
});
export type IntentRef = typeof IntentRefSchema.Type;

/** A voice message's recording, as `/api/transcribe` stored it. */
export const AudioAttachmentSchema = Schema.Struct({
  kind: Schema.Literal("audio"),
  url: Schema.String,
  filename: Schema.String,
  mimeType: Schema.String,
  durationMs: Schema.optional(Schema.Number),
  transcript: Schema.optional(Schema.String),
});
export type AudioAttachmentValue = typeof AudioAttachmentSchema.Type;

export const QueuedMessageSchema = Schema.Struct({
  messageId: Schema.String,
  content: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  causationId: Schema.String,
  secret: Schema.optional(Schema.Boolean),
  intent: Schema.optional(IntentRefSchema),
  /** A voice message carries its recording. */
  attachments: Schema.optional(Schema.Array(AudioAttachmentSchema)),
});
export type QueuedMessage = typeof QueuedMessageSchema.Type;

export const IntentMatchOffsetSchema = Schema.Struct({
  start: Schema.Number,
  end: Schema.Number,
});

export const IntentCandidateSchema = Schema.Struct({
  id: Schema.String,
  skill: Schema.String,
  handler: Schema.String,
  score: Schema.Number,
  match: Schema.optional(IntentMatchOffsetSchema),
  emoji: Schema.optional(Schema.String),
});
export type IntentCandidate = typeof IntentCandidateSchema.Type;

export const ClassifyResultSchema = Schema.Struct({
  available: Schema.Boolean,
  threshold: Schema.Number,
  candidates: Schema.Array(IntentCandidateSchema),
  text: Schema.String,
});
export type ClassifyResult = typeof ClassifyResultSchema.Type;

// ── The chat's state, as data ─────────────────────────────────────────────
//
// Everything a client renders, renderer-free: the XState app machine holds it
// in its context (`client-core/app/app.selectors.ts` reads it back out as a
// `ChatModel`) and the view's `chat.model.ts` builds its `Model` from the same
// pieces. The tagged unions are declared once as field maps, so the view can
// turn them into its constructors and this file into plain schemas.

export const ReplayProgressSchema = Schema.Struct({
  total: Schema.Number,
  loaded: Schema.Number,
});
export type ReplayProgress = typeof ReplayProgressSchema.Type;

export const ActiveSheetSchema = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["loading", "loaded", "error"]),
  content: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
export type ActiveSheet = typeof ActiveSheetSchema.Type;

const ThreadToolCallEntrySchema = Schema.Struct({
  name: Schema.String,
  args: Schema.String,
  result: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});

/** One item of a thread's conversation; see `ThreadEntry` in ../thread-cards.ts. */
const ThreadEntrySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.tag("step"),
    id: Schema.String,
    index: Schema.Number,
    text: Schema.NullOr(Schema.String),
    toolCalls: Schema.Array(ThreadToolCallEntrySchema),
  }),
  Schema.Struct({
    kind: Schema.tag("answer"),
    id: Schema.String,
    run: Schema.Number,
    text: Schema.String,
    failed: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.tag("ended"),
    id: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.tag("message"),
    id: Schema.String,
    text: Schema.String,
    pending: Schema.Boolean,
    run: Schema.NullOr(Schema.Number),
    from: Schema.optional(Schema.Literals(["main", "schedule"])),
    firedId: Schema.optional(Schema.String),
    sentAt: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    kind: Schema.tag("question"),
    id: Schema.String,
    run: Schema.Number,
    ask: Schema.Literals(["question", "approval"]),
    text: Schema.String,
    options: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.tag("resumed"),
    id: Schema.String,
    run: Schema.Number,
    messageIds: Schema.Array(Schema.String),
  }),
]);

const ThreadConversationSchema = Schema.Struct({
  brief: Schema.String,
  entries: Schema.Array(ThreadEntrySchema),
});

/** A thread's follow-up; see ../thread-followups.ts. */
const ThreadFollowupSchema = Schema.Struct({
  id: Schema.String,
  message: Schema.String,
  at: Schema.Number,
  everyMs: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  maxRuns: Schema.optional(Schema.Number),
  quiet: Schema.Boolean,
  fired: Schema.Number,
  lastScheduledAt: Schema.optional(Schema.Number),
  lastFiredAt: Schema.optional(Schema.Number),
  cancelling: Schema.optional(Schema.Boolean),
  endedBy: Schema.optional(Schema.Literals(FOLLOWUP_ENDS)),
});

const ThreadFollowupFireSchema = Schema.Struct({
  id: Schema.String,
  n: Schema.Number,
  scheduledAt: Schema.Number,
  lateMs: Schema.optional(Schema.Number),
});

/** What a `needs_input` card waits on; see ../thread-cards.ts. */
const ThreadQuestionSchema = Schema.Struct({
  requestId: Schema.String,
  messageId: Schema.String,
  ask: Schema.Literals(["question", "approval"]),
  text: Schema.String,
  expiresAt: Schema.Number,
});

/** The background job a `running` card waits on; see ../thread-cards.ts. */
const ThreadJobSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  line: Schema.NullOr(Schema.String),
});

/** An agent-thread card; see ../thread-cards.ts. */
export const ThreadCardSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals([
    "waiting",
    "running",
    "needs_input",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]),
  steps: Schema.Number,
  progress: Schema.NullOr(Schema.String),
  startedAt: Schema.Number,
  // Optional: cards saved before names, descriptions or the sheet existed
  // still decode (and an old `stepLines` is ignored).
  name: Schema.optional(Schema.String),
  derivedName: Schema.optional(Schema.Boolean),
  description: Schema.optional(Schema.String),
  describedAt: Schema.optional(Schema.Number),
  // A voice call's thread (ThreadStartedData.kind); absent on older cards.
  kind: Schema.optional(Schema.Literal("call")),
  callId: Schema.optional(Schema.String),
  run: Schema.optional(Schema.Number),
  replies: Schema.optional(Schema.Number),
  conversation: Schema.optional(ThreadConversationSchema),
  followups: Schema.optional(Schema.Array(ThreadFollowupSchema)),
  fires: Schema.optional(Schema.Array(ThreadFollowupFireSchema)),
  question: Schema.optional(ThreadQuestionSchema),
  // Absent on cards saved before job waits were drawn.
  job: Schema.optional(ThreadJobSchema),
});

/** The thread conversation sheet a card opened, if any. */
export const ThreadSheetSchema = Schema.Struct({
  threadId: Schema.String,
  /** Half height when it opens; dragged up, full screen. */
  detent: Schema.Literals(["half", "full"]),
  /** The sheet's own composer, apart from the chat's. */
  draft: Schema.String,
  /** The tool calls opened to show their args and result (`<entry id>:<i>`). */
  openToolCalls: Schema.Array(Schema.String),
});
export type ThreadSheet = typeof ThreadSheetSchema.Type;

/**
 * A panel a plugin adds to the threads drawer, as `GET /api/sidebar` sends it
 * (`SidebarPanel` in `@laika/shared/sidebar`): a titled group of rows.
 */
export const SidebarPanelRowSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  dot: Schema.Literals(["running", "waiting", "failed", "idle"]),
  /** Sent as the user's message when the row is tapped. */
  send: Schema.optional(Schema.String),
});
export const SidebarPanelSchema = Schema.Struct({
  plugin: Schema.String,
  title: Schema.String,
  rows: Schema.Array(SidebarPanelRowSchema),
});
export type SidebarPanelValue = typeof SidebarPanelSchema.Type;

/** An "Always allow" rule, on the Approvals screen (`GET /api/actions/rules`). */
export const ApprovalRuleSchema = Schema.Struct({
  ruleId: Schema.String,
  toolId: Schema.String,
  title: Schema.String,
  owner: Schema.String,
  setAt: Schema.Number,
});
export type ApprovalRuleValue = typeof ApprovalRuleSchema.Type;

/** One call of the action log, on the Approvals screen (`GET /api/actions`). */
export const ApprovalHistoryRowSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  owner: Schema.String,
  outcome: Schema.Literals(["waiting", "approved", "denied", "expired", "rule", "failed", "unknown"]),
  /** Epoch ms it last moved. */
  at: Schema.Number,
  /** As the card showed them, clipped. */
  args: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })),
  /** The approval card's message; none for a call a rule let through. */
  messageId: Schema.optional(Schema.String),
});
export type ApprovalHistoryRowValue = typeof ApprovalHistoryRowSchema.Type;

/** What the Approvals screen shows, as the server last sent it. */
export const ApprovalsSchema = Schema.Struct({
  rules: Schema.Array(ApprovalRuleSchema),
  /** Newest first. */
  history: Schema.Array(ApprovalHistoryRowSchema),
});
export type ApprovalsValue = typeof ApprovalsSchema.Type;

/** The Approvals sheet, open from the drawer. */
export const ApprovalsSheetSchema = Schema.Struct({
  detent: Schema.Literals(["half", "full"]),
  /** `loading` until the first answer since it opened; `error` when it failed. */
  status: Schema.Literals(["loading", "loaded", "error"]),
  /** Rules whose Remove was pressed, until the server answers. */
  removing: Schema.Array(Schema.String),
});
export type ApprovalsSheet = typeof ApprovalsSheetSchema.Type;

/** Where the client is with the local database and the server. */
export const ConnectionStateFields = {
  ConnectingToLocalDatabase: {},
  ConnectingToServer: {},
  Connected: {},
  Disconnected: {},
  ResettingDatabase: {},
} as const;

/** Catching up with the server's history, or live. */
export const ConnectionPhaseFields = {
  Inactive: {},
  CatchingUp: {
    replay: Schema.NullOr(ReplayProgressSchema),
  },
  Live: {
    initializedAt: Schema.Number,
  },
} as const;

/** The outgoing user message: none, waiting for a connection, or posted. */
export const OutboxStateFields = {
  Idle: {},
  QueuedOffline: {
    message: QueuedMessageSchema,
  },
  InFlight: {
    message: QueuedMessageSchema,
  },
} as const;

/** What the composer asks for: text, a question's options, or a secret. */
export const ComposerModeFields = {
  ComposingText: {},
  AnsweringQuestion: {
    messageId: Schema.String,
    prompt: Schema.String,
    actions: Schema.Array(Schema.String),
  },
  AwaitingSecret: {
    messageId: Schema.String,
    prompt: Schema.String,
  },
} as const;

/** Where the draft will be routed. */
export const DraftIntentStateFields = {
  Untyped: {},
  Classifying: {
    text: Schema.String,
  },
  AutoMatched: {
    candidate: IntentCandidateSchema,
  },
  UserOverridden: {
    candidate: IntentCandidateSchema,
  },
  NoMatch: {},
} as const;

const taggedUnion = <const F extends Record<string, Schema.Struct.Fields>>(
  fields: F,
) =>
  Schema.Union(
    Object.entries(fields).map(([tag, f]) => Schema.TaggedStruct(tag, f)),
  ) as unknown as Schema.Codec<
    {
      [K in keyof F & string]: Schema.Struct.Type<F[K]> & {
        readonly _tag: K;
      };
    }[keyof F & string]
  >;

export const ConnectionStateSchema = taggedUnion(ConnectionStateFields);
export type ConnectionStateValue = typeof ConnectionStateSchema.Type;
export const ConnectionPhaseSchema = taggedUnion(ConnectionPhaseFields);
export type ConnectionPhaseValue = typeof ConnectionPhaseSchema.Type;
export const OutboxStateSchema = taggedUnion(OutboxStateFields);
export type OutboxStateValue = typeof OutboxStateSchema.Type;
export const ComposerModeSchema = taggedUnion(ComposerModeFields);
export type ComposerModeValue = typeof ComposerModeSchema.Type;
export const DraftIntentStateSchema = taggedUnion(DraftIntentStateFields);
export type DraftIntentStateValue = typeof DraftIntentStateSchema.Type;

/**
 * The composer's recorder: asking for the microphone (`starting`), then
 * recording. Absent or null: idle. `elapsedSec` counts the machine's
 * one-second ticks; the level is never state.
 */
export const VoiceRecordingSchema = Schema.Struct({
  id: Schema.String,
  phase: Schema.Literals(["starting", "recording"]),
  elapsedSec: Schema.Number,
});
export type VoiceRecording = typeof VoiceRecordingSchema.Type;

/**
 * A recorded voice message on its way: uploading and transcribing, or
 * failed (Retry uploads the recording the recorder kept). Once transcribed
 * it is a normal message in the outbox.
 */
export const VoiceMessageSchema = Schema.Struct({
  id: Schema.String,
  durationMs: Schema.Number,
  status: Schema.Literals(["uploading", "failed"]),
  error: Schema.optional(Schema.String),
});
export type VoiceMessage = typeof VoiceMessageSchema.Type;

export const EMPTY_CLASSIFY_RESULT: ClassifyResult = {
  available: false,
  threshold: 1,
  candidates: [],
  text: "",
};

/** Every field of the chat's state, the same one the view's `Model` has. */
export const ChatModelSchema = Schema.Struct({
  connection: ConnectionStateSchema,
  connectionPhase: ConnectionPhaseSchema,
  outbox: OutboxStateSchema,
  composerMode: ComposerModeSchema,
  draftIntent: DraftIntentStateSchema,
  messages: Schema.Array(ChatMessageSchema),
  pendingMessages: Schema.Array(ChatMessageSchema),
  lastMessageId: Schema.NullOr(Schema.String),
  thinking: Schema.NullOr(Schema.String),
  /** The answer being written, and how many of its characters were there before. */
  streaming: Schema.optional(
    Schema.NullOr(Schema.Struct({ text: Schema.String, shown: Schema.Number })),
  ),
  /** The message fading in, and the characters a draft had already shown. */
  reveal: Schema.optional(
    Schema.NullOr(Schema.Struct({ messageId: Schema.String, from: Schema.Number })),
  ),
  /** First catch-up timestamp of this session (never overwritten on reconnect). */
  serverInitializedAt: Schema.NullOr(Schema.Number),
  replay: Schema.NullOr(ReplayProgressSchema),
  queuedMessage: Schema.NullOr(QueuedMessageSchema),
  /** Composer UI state. */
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
  /**
   * The Approvals screen's rules and history, as the server last sent them:
   * asked for when the drawer or the sheet opens, and again while the sheet
   * is open when an action or a rule event passes. Absent: none yet.
   */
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
export type ChatModel = typeof ChatModelSchema.Type;
