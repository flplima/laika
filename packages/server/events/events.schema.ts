import { Effect, Schema } from "effect";
import {
  ActionDecidedEvent,
  ActionExpiredEvent,
  ActionFinishedEvent,
  ActionRequestedEvent,
  ActionRuleRemovedEvent,
  ActionRuleSetEvent,
  ActionStartedEvent,
  AppStateResetRequestedEvent,
  CallEndedEvent,
  CallStartedEvent,
  CronFiredEvent,
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  SkillFailedEvent,
  ThreadCancelRequestedEvent,
  ThreadMessageSentEvent,
  ThreadFollowupCancelRequestedEvent,
} from "@laika/shared/events";

const MessageRoleSchema = Schema.Literals(["user", "assistant", "system"]);
const MessageTypeSchema = Schema.Literals(["text", "image", "file", "markdown", "countdown", "secret"]);

export const MessageCreatedDataSchema = Schema.Struct({
  content: Schema.String,
  // Posting client's stable id (see MessageCreatedData.clientId).
  clientId: Schema.optional(Schema.String),
  role: MessageRoleSchema,
  type: Schema.optional(MessageTypeSchema),
  // v4 dropped `optionalWith`: an optional field plus a decoding default is
  // now `optional(...)` piped through `withDecodingDefault`.
  metadata: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  actions: Schema.optional(Schema.Array(Schema.String)),
  // Answer-timeout override (ms) for this message's `actions`. Absent → the
  // conversation gate (statecharts/conversation-gate.machine.json) applies its 10-minute default.
  answerTimeoutMs: Schema.optional(Schema.Number),
  // An explicit prompt (see @laika/shared/message.prompt). Checked loosely:
  // a client never posts one, and the server only reads its known fields.
  prompt: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  askedBy: Schema.optional(Schema.String),
  // User-chosen routing from the composer's intention chip (optional).
  intent: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ skill: Schema.String, handler: Schema.String }),
    ),
  ),
  // Attachments (image | markdown | url). Validated permissively as objects
  // carrying a `kind` discriminator so the union stays open-ended — the raw
  // payload is what gets stored (ingest persists `minimal.data` verbatim).
  attachments: Schema.optional(
    Schema.Array(
      // v4 splits "struct plus index signature" into `StructWithRest`.
      Schema.StructWithRest(Schema.Struct({ kind: Schema.String }), [
        Schema.Record(Schema.String, Schema.Unknown),
      ]),
    ),
  ),
});

export const MessageActionSelectedDataSchema = Schema.Struct({
  messageId: Schema.String,
  selected: Schema.NullOr(Schema.String),
  buttonId: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
});

export const IntentionMatchedDataSchema = Schema.Struct({
  messageId: Schema.String,
  skill: Schema.String,
  handler: Schema.String,
  confidence: Schema.Number,
});

export const IntentionUnknownDataSchema = Schema.Struct({
  messageId: Schema.String,
  topCandidates: Schema.Array(
    Schema.Struct({ id: Schema.String, score: Schema.Number }),
  ),
});

export const SkillFailedDataSchema = Schema.Struct({
  messageId: Schema.NullOr(Schema.String),
  skill: Schema.String,
  handler: Schema.String,
  error: Schema.String,
});

export const CronFiredDataSchema = Schema.Struct({
  skill: Schema.String,
  handler: Schema.String,
  firedAt: Schema.Number,
});

export const AppStateResetRequestedDataSchema = Schema.Struct({
  reason: Schema.optional(Schema.String),
});

export const ThreadCancelRequestedDataSchema = Schema.Struct({
  threadId: Schema.String,
});

export const ThreadMessageSentDataSchema = Schema.Struct({
  threadId: Schema.String,
  content: Schema.String,
  clientId: Schema.optional(Schema.String),
});

export const ThreadFollowupCancelRequestedDataSchema = Schema.Struct({
  followupId: Schema.String,
});

export const CallStartedDataSchema = Schema.Struct({
  callId: Schema.String,
  mode: Schema.String,
  // Optional here: a call logged before titles were has none.
  title: Schema.optional(Schema.String),
  startedAt: Schema.Number,
  durationSec: Schema.Number,
  threadId: Schema.optional(Schema.String),
});

export const CallEndedDataSchema = Schema.Struct({
  callId: Schema.String,
  mode: Schema.String,
  title: Schema.optional(Schema.String),
  reason: Schema.Literals(["user", "timer", "cap", "error", "dropped"]),
  durationSec: Schema.Number,
  bookmarks: Schema.Array(
    Schema.Struct({
      category: Schema.String,
      summary: Schema.String,
      atSec: Schema.Number,
    }),
  ),
  transcriptAssetId: Schema.optional(Schema.String),
  transcriptKeptUntil: Schema.optional(Schema.Number),
  threadId: Schema.optional(Schema.String),
});

// Approvals (server-emitted only; checked here like every core event).
const ActionOriginSchema = Schema.Struct({
  kind: Schema.Literals(["chat", "thread", "handler", "call"]),
  threadId: Schema.optional(Schema.String),
});

export const ActionRequestedDataSchema = Schema.Struct({
  tool: Schema.String,
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("plugin"), id: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("mcp"), serverUrl: Schema.String, name: Schema.String }),
  ]),
  title: Schema.String,
  owner: Schema.String,
  args: Schema.Unknown,
  shownArgs: Schema.Unknown,
  argsHash: Schema.String,
  policy: Schema.Literals(["ask", "always-ask"]),
  decidedBy: Schema.optional(Schema.Literal("rule")),
  ruleId: Schema.optional(Schema.String),
  origin: ActionOriginSchema,
  expiresAt: Schema.Number,
  node: Schema.String,
});

export const ActionDecidedDataSchema = Schema.Struct({
  actionId: Schema.String,
  decision: Schema.Literals(["approve", "reject"]),
  argsHash: Schema.String,
  messageId: Schema.String,
  buttonId: Schema.String,
  selectionId: Schema.String,
});

export const ActionRefDataSchema = Schema.Struct({
  actionId: Schema.String,
  tool: Schema.String,
});

export const ActionFinishedDataSchema = Schema.Struct({
  actionId: Schema.String,
  tool: Schema.String,
  outcome: Schema.Literals(["ok", "error", "unknown"]),
  result: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});

export const ActionRuleSetDataSchema = Schema.Struct({
  ruleId: Schema.String,
  toolId: Schema.String,
  title: Schema.String,
  owner: Schema.String,
  setBy: Schema.String,
});

export const ActionRuleRemovedDataSchema = Schema.Struct({
  ruleId: Schema.String,
});

/**
 * Maps core event type → data schema. Consumed by {@link EventSchemaRegistry}
 * at construction; skill-defined schemas are added at load time via
 * `registry.register(type, schema)`.
 */
export const CORE_DATA_SCHEMAS = new Map<string, Schema.Top>([
  [MessageCreatedEvent.type, MessageCreatedDataSchema],
  [MessageActionSelectedEvent.type, MessageActionSelectedDataSchema],
  [IntentionMatchedEvent.type, IntentionMatchedDataSchema],
  [IntentionUnknownEvent.type, IntentionUnknownDataSchema],
  [SkillFailedEvent.type, SkillFailedDataSchema],
  [CronFiredEvent.type, CronFiredDataSchema],
  [AppStateResetRequestedEvent.type, AppStateResetRequestedDataSchema],
  [ThreadCancelRequestedEvent.type, ThreadCancelRequestedDataSchema],
  [ThreadMessageSentEvent.type, ThreadMessageSentDataSchema],
  [ThreadFollowupCancelRequestedEvent.type, ThreadFollowupCancelRequestedDataSchema],
  [CallStartedEvent.type, CallStartedDataSchema],
  [CallEndedEvent.type, CallEndedDataSchema],
  [ActionRequestedEvent.type, ActionRequestedDataSchema],
  [ActionDecidedEvent.type, ActionDecidedDataSchema],
  [ActionStartedEvent.type, ActionRefDataSchema],
  [ActionFinishedEvent.type, ActionFinishedDataSchema],
  [ActionExpiredEvent.type, ActionRefDataSchema],
  [ActionRuleSetEvent.type, ActionRuleSetDataSchema],
  [ActionRuleRemovedEvent.type, ActionRuleRemovedDataSchema],
]);

export const BaseEventJSONSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  causationId: Schema.NullOr(Schema.String),
  timestamp: Schema.Number,
  source: Schema.Literals(["client", "server"]),
  data: Schema.Unknown,
});

export const PostEventBodySchema = Schema.Union([Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    causationId: Schema.optional(Schema.NullOr(Schema.String)),
    timestamp: Schema.optional(Schema.Number),
    source: Schema.optional(Schema.Literals(["client", "server"])),
    data: Schema.Unknown,
  }), Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.String,
      causationId: Schema.optional(Schema.NullOr(Schema.String)),
      timestamp: Schema.optional(Schema.Number),
      source: Schema.optional(Schema.Literals(["client", "server"])),
      data: Schema.Unknown,
    }),
  )]);
