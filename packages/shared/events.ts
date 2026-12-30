import { BaseEvent, globalEventRegistry } from "./base-event.class";
import type { EventClass } from "./base-event.class";
import type { Attachment } from "./attachment";
import type { CallEndReason, CallInvite } from "./call";
import type { MessagePrompt } from "./message.prompt";

export {
  BaseEvent,
  EventRegistry,
  globalEventRegistry,
} from "./base-event.class";
export type {
  Attachment,
  AttachmentKind,
  AudioAttachment,
  ImageAttachment,
  MarkdownAttachment,
  UrlAttachment,
} from "./attachment";
export type {
  BaseEventJSON,
  EventClass,
  EventSource,
} from "./base-event.class";

// ---------------------------------------------------------------------------
// Core event vocabulary (6 types).
// ---------------------------------------------------------------------------

export interface MessageCreatedData {
  content: string;
  /**
   * Which client posted this (role:'user' only): the same stable id the SSE
   * `clientId` query param carries. Diagnostic, so a message in the log can
   * be traced back to the device that sent it.
   */
  clientId?: string;
  role: "user" | "assistant" | "system";
  type?: "text" | "image" | "file" | "markdown" | "countdown";
  metadata?: Record<string, unknown> | null;
  /**
   * Action-button labels rendered under an assistant message. Pressing a button
   * submits its label as the user's next message; the server matches that reply
   * against these labels (see {@link MessageActionSelectedEvent}).
   */
  actions?: string[];
  /**
   * How long (ms) the server waits for an answer to this message's `actions`
   * before auto-cancelling the question (emitting `MessageActionSelectedEvent`
   * with `selected: null`, which the skill handles as "no response"). Only
   * meaningful when `actions` is present. Defaults to 10 minutes server-side.
   */
  answerTimeoutMs?: number;
  /**
   * Attachments rendered below the message — images, markdown documents, and
   * rich URL links. See {@link Attachment}. Carried on the wire and folded into
   * the client message; image/markdown bytes live server-side under
   * `storage/assets` and are referenced by `url`.
   */
  attachments?: Attachment[];
  /**
   * Explicit routing chosen by the user via the composer's intention chip. When
   * present on a `role:'user'` message the classifier-subscriber skips
   * classification and dispatches straight to this skill/handler. `null`/absent
   * → classify as usual.
   */
  intent?: { skill: string; handler: string } | null;
  /**
   * Set when this assistant message invites the user to a voice call: its
   * `actions` are the invitation's labels. See {@link CallInvite}.
   */
  callInvite?: CallInvite;
  /**
   * What this assistant message asks, stated explicitly: its buttons and the
   * rules its answer follows. Absent, it is derived from `callInvite` or
   * `actions` (see `promptOf` in ./message.prompt). A message that carries
   * one also carries `actions` (its labels) and `answerTimeoutMs`, for
   * clients that read only those.
   */
  prompt?: MessagePrompt;
  /**
   * The plugin whose handler wrote this assistant message (`ctx.reply`).
   * Set when the message asks something, so a failing handler of that
   * plugin can cancel its own questions and no one else's.
   */
  askedBy?: string;
}

/**
 * Fundamental conversational unit. Emitted by client (role:'user') and server
 * (role:'assistant'). The event's `id` IS the message id.
 */
export class MessageCreatedEvent extends BaseEvent<MessageCreatedData> {
  static readonly type = "MessageCreatedEvent";
}

export interface MessageActionSelectedData {
  /** The assistant message whose buttons were answered. */
  messageId: string;
  /**
   * The matched button label, or `null` when the user's reply matched none of
   * the options ('unknown'). Folded into the message projection to disable the
   * buttons and highlight the chosen one.
   */
  selected: string | null;
  /**
   * The id of the button picked (`PromptButton.id`, see ./message.prompt),
   * when the sender knows it. Older clients send `selected` alone.
   */
  buttonId?: string;
  /**
   * A typed answer, for a prompt that takes one (`MessagePrompt.input`):
   * non-empty, with no `buttonId` and `selected: null`. The server also sets
   * it when an answer given elsewhere (a thread's sheet) closes the prompt.
   */
  text?: string;
}

/**
 * Records the user's answer to an action-button question. The server emits
 * it when a typed reply answers a question, or when a question goes
 * unanswered (`selected: null`); a client posts it when a button (or the ×
 * that dismisses the question) is pressed, in the app or on a notification.
 * The server checks a posted one against the question's rules
 * (`acceptAnswer`) before it enters the log. The messages projection folds it
 * to mark the question answered, and the client folds it to render the
 * buttons as disabled/selected.
 */
export class MessageActionSelectedEvent extends BaseEvent<MessageActionSelectedData> {
  static readonly type = "MessageActionSelectedEvent";
}

export interface IntentionMatchedData {
  messageId: string;
  skill: string;
  handler: string;
  confidence: number;
  /**
   * The message rewritten to stand on its own, when the conversation supplied
   * something it was missing ("…wash clothes" → "…wash clothes tomorrow, 30
   * Aug 2026"). Present ONLY when resolution actually changed the text, so its
   * presence is itself the signal that context was inherited — which is what
   * makes it worth carrying on the event rather than recomputing it.
   *
   * The skill receives it as `ctx.resolved`; `ctx.message.content` always stays
   * the user's own words. See packages/core/skills/resolve-references.ts.
   */
  resolvedContent?: string;
}

/** Classifier picked a skill with confidence ≥ threshold. */
export class IntentionMatchedEvent extends BaseEvent<IntentionMatchedData> {
  static readonly type = "IntentionMatchedEvent";
}

export interface IntentionUnknownData {
  messageId: string;
  topCandidates: Array<{ id: string; score: number }>;
}

/** Classifier found nothing above threshold — fallback subscriber runs. */
export class IntentionUnknownEvent extends BaseEvent<IntentionUnknownData> {
  static readonly type = "IntentionUnknownEvent";
}

export interface SkillFailedData {
  messageId: string | null;
  skill: string;
  handler: string;
  error: string;
}

/** A skill handler threw. Triggers the error-reply subscriber. */
export class SkillFailedEvent extends BaseEvent<SkillFailedData> {
  static readonly type = "SkillFailedEvent";
}

export interface CronFiredData {
  skill: string;
  handler: string;
  firedAt: number;
}

/** Cron / every / at schedule fired — causation root for emissions it spawns. */
export class CronFiredEvent extends BaseEvent<CronFiredData> {
  static readonly type = "CronFiredEvent";
}

export interface PluginDispatchRequestedData {
  /** The node (`LAIKA_NODE`) that must run the handler; every other node ignores it. */
  target: string;
  skill: string;
  handler: string;
  /** Which kind of trigger fired. */
  trigger: "message" | "command" | "event" | "schedule";
  /**
   * The event that triggered the handler, in the log of both servers: the
   * `IntentionMatchedEvent` (message, command), the event itself (event), or
   * the `CronFiredEvent` (schedule; null for a silent schedule).
   */
  eventId: string | null;
  /** Schedules only: when the schedule fired, ms since the epoch. */
  firedAt?: number;
}

/**
 * This server is about to run a plugin handler whose `requires` it does not
 * meet, so it asks `target`, a connected peer that meets them, to run it
 * instead. The one event a server reacts to without being its origin: see
 * the server README, "capabilities".
 */
export class PluginDispatchRequestedEvent extends BaseEvent<PluginDispatchRequestedData> {
  static readonly type = "PluginDispatchRequestedEvent";
  static readonly clientVisible = false;
}
globalEventRegistry.register(PluginDispatchRequestedEvent);

export interface SchedulePausedData {
  /** The schedule's id: `skill.handler` for a skill's `onSchedule`. */
  scheduleId: string;
  paused: boolean;
}

/**
 * A schedule was paused or resumed (the app's Cron page). The log is the only
 * record: the Schedules service folds these at boot, and the cron runner skips
 * a paused schedule's fires.
 */
export class SchedulePausedEvent extends BaseEvent<SchedulePausedData> {
  static readonly type = "SchedulePausedEvent";
}

/** A user-created schedule: on these days, at this time, send this prompt. */
export interface CustomScheduleData {
  scheduleId: string;
  /** Days of the week it runs, 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** "HH:MM", 24-hour, in the server's user timezone. */
  time: string;
  /** Sent to Laika as a `system` message when it runs. */
  prompt: string;
}

/** A schedule was created from the app's Cron page. */
export class ScheduleCreatedEvent extends BaseEvent<CustomScheduleData> {
  static readonly type = "ScheduleCreatedEvent";
}

/** A user-created schedule was edited (the whole definition, replaced). */
export class ScheduleUpdatedEvent extends BaseEvent<CustomScheduleData> {
  static readonly type = "ScheduleUpdatedEvent";
}

export interface ScheduleDeletedData {
  scheduleId: string;
}

/** A user-created schedule was deleted. */
export class ScheduleDeletedEvent extends BaseEvent<ScheduleDeletedData> {
  static readonly type = "ScheduleDeletedEvent";
}

export interface AppStateResetRequestedData {
  reason?: string;
}

/** Dev/admin signal. Subscriber wipes projections (not the event log). */
export class AppStateResetRequestedEvent extends BaseEvent<AppStateResetRequestedData> {
  static readonly type = "AppStateResetRequestedEvent";
}

export interface McpServerConnectedData {
  /** The MCP server URL whose OAuth flow just completed. */
  serverUrl: string;
}

/**
 * A remote MCP server finished its OAuth dance (`/api/mcp/callback` exchanged
 * the code for tokens). Skills that declare the server in `mcpServers`
 * subscribe via `onEvent` to confirm the connection to the user and resume any
 * request that was parked while waiting for authorization.
 */
export class McpServerConnectedEvent extends BaseEvent<McpServerConnectedData> {
  static readonly type = "McpServerConnectedEvent";
}

export interface MemoryNotedData {
  /** Id of the memory row in the memory store. */
  memoryId: string;
  /** The remembered fact, as stored. */
  content: string;
  /** Loose taxonomy: "fact" (default), "preference", "person", "project", … */
  kind: string;
  /** True when an existing near-identical memory was refreshed, not inserted. */
  updated: boolean;
}

/**
 * A durable fact was written to Laika's long-term memory — either extracted
 * automatically from a user message (memory-subscriber) or explicitly via the
 * memory skill. Server-emitted only; chained off the message that produced it.
 */
export class MemoryNotedEvent extends BaseEvent<MemoryNotedData> {
  static readonly type = "MemoryNotedEvent";
}

// ---------------------------------------------------------------------------
// Replicated state (packages/server/README.md "several servers"): every write
// to plugin storage, memory and push subscriptions is one of these events, and
// each store is a last-write-wins projection of them (by event id), so every
// server converges on the same state. Server-emitted only.
// ---------------------------------------------------------------------------

export interface StorageChangedData {
  skill: string;
  key: string;
  /** The value, JSON-encoded; `null` deletes the key. */
  value: string | null;
}

/**
 * A plugin's key-value storage changed (`ctx.storage.set`/`del`). Holds OAuth
 * tokens, so it is a sensitive event: it never reaches a client.
 */
export class StorageChangedEvent extends BaseEvent<StorageChangedData> {
  static readonly type = "StorageChangedEvent";
}

export interface MemoryChangedData {
  memoryId: string;
  /** The fact; `null` means the memory was forgotten. */
  content: string | null;
  kind: string;
  sourceEventId: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * A memory was written, refreshed or forgotten. Carries the text only: each
 * server embeds it with its own MiniLM model.
 */
export class MemoryChangedEvent extends BaseEvent<MemoryChangedData> {
  static readonly type = "MemoryChangedEvent";
}

export type PushSubscriptionData =
  | { platform?: "web"; endpoint: string; keys: { p256dh: string; auth: string } }
  | { platform: "apns"; deviceToken: string };

export interface PushSubscriptionChangedData {
  clientId: string;
  /** The subscription; `null` unsubscribes the client. */
  subscription: PushSubscriptionData | null;
}

/**
 * A client subscribed to (or left) push notifications. Holds push endpoint
 * keys and device tokens, so it is a sensitive event.
 */
export class PushSubscriptionChangedEvent extends BaseEvent<PushSubscriptionChangedData> {
  static readonly type = "PushSubscriptionChangedEvent";
}

// ---------------------------------------------------------------------------
// Agent threads (packages/server/docs/agent-threads.md).
//
// A thread is one agent run the main conversation handed a long task to. Its
// whole lifecycle is in the log: started → steps → one terminal event
// (completed | failed | cancelled | interrupted). The id of its
// ThreadStartedEvent IS the thread id.
//
// The user can write to a thread straight (ThreadMessageSentEvent), even
// after it ended. Each message starts one more RUN of the same thread:
// ThreadResumedEvent → more steps (index continues) → a terminal event again.
// Run 0 is the first one, the one ThreadStartedEvent began; run N is the
// N-th ThreadResumedEvent. Run 0 of a thread the conversation spawned reports
// back to the main conversation, and so does a later run the main
// conversation started (ThreadResumedData.reportsToMain).
//
// Every thread has a NAME (`trip-plan`, rules in `./thread-names.ts`), unique
// over every thread ever, and is referred to as `#name`: Laika re-uses a
// thread by name, and a `#name` in a chat message sends it to that thread.
// ---------------------------------------------------------------------------

/** Which LanguageModel a thread runs on; aliases, never raw model ids. */
export type ThreadModel = "default" | "fast" | "smart";

export interface ThreadStartedData {
  /** `"main"` for a thread the conversation spawned, `skill:<name>` for a skill's. */
  parentId: string;
  /** 3–6 words for the UI. */
  title: string;
  /**
   * The thread's `#name` (see `./thread-names.ts`): unique over every thread,
   * ended ones included. Always set on new threads; absent only in logs from
   * before names, where `assignThreadNames` over the starts in log order gives
   * it.
   */
  name?: string;
  /**
   * One line on what the thread is about, for choosing it again later.
   * Always set on new threads; absent in older logs, where it is the title.
   * A ThreadDescribedEvent replaces it.
   */
  description?: string;
  /** Self-contained: the thread cannot see the conversation. */
  goal: string;
  /** Facts from the conversation the thread needs. */
  context?: string;
  /** Tool names, a subset of the parent's tools. */
  tools: string[];
  model: ThreadModel;
  budget: { maxSteps: number; timeoutMs: number };
  /**
   * Started for later (`spawn_thread({ run: "later" })`): the thread is
   * created `waiting` and does not run until a follow-up fires or a message
   * comes; that first run is run 0. Absent = false (older logs).
   */
  deferred?: boolean;
  /**
   * `"call"`: the thread IS a live voice call (`callId`) for as long as it
   * lasts. No agent runs for its start; the call ends it, and a message
   * after that runs it as a text thread. Absent = an agent thread.
   */
  kind?: "call";
  /** For `kind: "call"`: the call's id (`call_started`, `call_ended`). */
  callId?: string;
}

export class ThreadStartedEvent extends BaseEvent<ThreadStartedData> {
  static readonly type = "ThreadStartedEvent";
}

export interface ThreadStepToolCall {
  name: string;
  args: unknown;
  /** Truncated: the full result stays in the thread's own context. */
  result?: string;
  error?: string;
}

export interface ThreadStepData {
  threadId: string;
  index: number;
  assistantText?: string;
  toolCalls: ThreadStepToolCall[];
}

/** One model↔tool round of a running thread. */
export class ThreadStepEvent extends BaseEvent<ThreadStepData> {
  static readonly type = "ThreadStepEvent";
}

export type ThreadStopReason =
  | "completed"
  | "max_steps"
  | "timeout"
  | "tool_error";

/**
 * The tokens a run spent over its model calls (in, out), as its model's
 * vendor counted them; a call whose vendor did not say counts as zero. On
 * the event that ends the run (completed, failed, needs_input, waiting on a
 * job). Absent on events logged before it was added, and they fold as zero:
 * a thread's total is the sum over its runs (THREAD_TOKEN_LIMIT).
 */
export interface ThreadRunTokens {
  input: number;
  output: number;
}

/**
 * How a thread's run ended waiting for the user: `question` (it called
 * `ask_user`; the question is a card in the main chat) or `approval` (a tool
 * call it made was parked for the user's yes; the approval card is the
 * question).
 */
export type ThreadInputKind = "question" | "approval";

export interface ThreadInputRequestedData {
  threadId: string;
  /** The run that asked: it ended here (see ThreadCompletedData.run). */
  run: number;
  kind: ThreadInputKind;
  /** What it asks. For an approval: `Approve <tool title>?`. */
  question: string;
  /** Button labels, 2 to 4, in order (button ids "0", "1", …); [] = typed answer only. */
  options: string[];
  /** What the thread will do if no answer comes. "" for an approval. */
  assumption: string;
  /**
   * The thread's own note for its next run: what it knows and what it will
   * do with each answer. "" when it gave none.
   */
  handoff: string;
  /** Epoch ms: the answer is no longer waited for after this. */
  expiresAt: number;
  /**
   * The message the user answers: the question card (posted right after,
   * caused by this event) or, for an approval, the approval card.
   */
  messageId: string;
  /** For `kind: "approval"`: the parked call (ActionRequestedEvent id). */
  actionId?: string;
  /**
   * Server-only: the run stopped at one of the thread's limits, and asks
   * whether to go on (`options` Continue / Stop). `work`: its total work
   * time across runs (THREAD_WORK_LIMIT_MS). `tokens`: its total tokens
   * across runs (THREAD_TOKEN_LIMIT). "Continue" grants as much again;
   * anything else ends the thread with a last, tool-less answer.
   */
  limit?: ThreadLimit;
  /** What the run that asked spent (ThreadRunTokens). */
  tokens?: ThreadRunTokens;
}

/** The budgets a thread asks to go past (ThreadInputRequestedData.limit). */
export type ThreadLimit = "work" | "tokens";

/**
 * A thread's run ended to wait for the user (state → `needs_input`). Not a
 * terminal event: the thread is not done, holds no run slot, and runs again
 * (a ThreadResumedEvent) when the answer comes, when the wait expires, or
 * when the user writes to it. Server-emitted.
 */
export class ThreadInputRequestedEvent extends BaseEvent<ThreadInputRequestedData> {
  static readonly type = "ThreadInputRequestedEvent";
}

/** How an answer to a thread's question came (ThreadMessageSentData.answer). */
export type ThreadAnswerHow = "button" | "text" | "dismissed" | "expired" | "sheet";

export interface ThreadCompletedData {
  threadId: string;
  /** Never truncated. */
  answer: string;
  stopReason: ThreadStopReason;
  /** Which run ended: 0 for the first, N after the N-th resume. Absent = 0. */
  run?: number;
  /**
   * The run told the user itself (`notify_user`), so its end gets no
   * main-thread turn: the news is posted once. Absent = false.
   */
  notified?: boolean;
  /**
   * Up to 3 short labels the thread offers as what to do next
   * (`offer_next_steps`). When the run reports to main, its report is a card
   * with one button per label (`threadNextPrompt`); a tap sends the label to
   * the thread. Absent: none.
   */
  nextSteps?: string[];
  /** What the run spent (ThreadRunTokens). */
  tokens?: ThreadRunTokens;
}

export class ThreadCompletedEvent extends BaseEvent<ThreadCompletedData> {
  static readonly type = "ThreadCompletedEvent";
}

export interface ThreadFailedData {
  threadId: string;
  error: string;
  /** Which run failed (see ThreadCompletedData.run). Absent = 0. */
  run?: number;
  /** See ThreadCompletedData.notified. */
  notified?: boolean;
  /** What the run spent before it broke (ThreadRunTokens). */
  tokens?: ThreadRunTokens;
}

/** The run itself broke (a provider error, a crash), not the task. */
export class ThreadFailedEvent extends BaseEvent<ThreadFailedData> {
  static readonly type = "ThreadFailedEvent";
}

export interface ThreadRefData {
  threadId: string;
}

/** Stop a running thread: the ✕ on its card, or the main thread's cancel. */
export class ThreadCancelRequestedEvent extends BaseEvent<ThreadRefData> {
  static readonly type = "ThreadCancelRequestedEvent";
}

/** The thread's fiber was interrupted after a cancel request. */
export class ThreadCancelledEvent extends BaseEvent<ThreadRefData> {
  static readonly type = "ThreadCancelledEvent";
}

/** The server restarted while the thread ran; emitted at boot. */
export class ThreadInterruptedEvent extends BaseEvent<ThreadRefData> {
  static readonly type = "ThreadInterruptedEvent";
}

export interface ThreadMessageSentData {
  threadId: string;
  /** What the user wrote to the thread. Blank content is ignored. */
  content: string;
  /** Which client posted it (see MessageCreatedData.clientId). */
  clientId?: string;
  /**
   * Who handed it to the thread. `"user"` (or absent): typed into the
   * thread's sheet. `"main"`: the main conversation sent it (Laika re-using
   * the thread, or a `#name` in a chat message); the run that takes it
   * reports back to the main conversation. Only the server may say `"main"`:
   * on a client-posted event it counts as `"user"`. `"schedule"`: a
   * follow-up fired (ThreadFollowupFiredEvent); server-only too.
   */
  from?: "user" | "main" | "schedule";
  /**
   * The chat message that sent it here (a `#name` in it, or a hand-off).
   * For `from: "schedule"`: the ThreadFollowupFiredEvent's id.
   */
  messageId?: string;
  /** For `from: "schedule"`: the follow-up that fired it. */
  followupId?: string;
  /**
   * Server-only: this message answers a ThreadInputRequestedEvent
   * (`requestId`), and how. `content` is then the answer: a button's label,
   * the typed text, or a note that it was dismissed or expired.
   */
  answer?: { requestId: string; how: ThreadAnswerHow };
  /**
   * Server-only: this message carries how a parked call the thread made
   * ended (approved and ran, failed, denied, expired, unknown).
   */
  actionId?: string;
  /**
   * Server-only: this message carries how a background job of the thread
   * ended (ThreadJobStartedEvent id): its exit code, the tail of its output
   * and the files it wrote, or that it failed, timed out or was cut off.
   */
  jobId?: string;
}

/**
 * The user writes to a thread straight, not to the main conversation.
 * Client-emittable. On an ended thread it starts a new run at once (or as
 * soon as a slot frees, see THREADS_MAX); on a running one it waits until
 * the current run ends. Either way a ThreadResumedEvent marks the run that
 * takes it. Unknown thread ids are ignored.
 */
export class ThreadMessageSentEvent extends BaseEvent<ThreadMessageSentData> {
  static readonly type = "ThreadMessageSentEvent";
}

export interface ThreadResumedData {
  threadId: string;
  /** This run's number: 1 for the first resume, 2 for the next… */
  run: number;
  /**
   * The ThreadMessageSentEvent ids this run answers, oldest first: one, or
   * several that queued up while the previous run was going.
   */
  messageIds: string[];
  /**
   * True when the main conversation started this run (one of the messages is
   * `from: "main"`): its terminal event then gets a main-thread turn, as a
   * first run's does. Absent/false: a run answering sheet messages only, whose
   * answer stays in the thread.
   */
  reportsToMain?: boolean;
  /**
   * True when every message of this run came from quiet follow-ups: nobody
   * reads its answer, and it speaks to the main chat only through
   * `notify_user`.
   */
  quiet?: boolean;
  /**
   * The ThreadInputRequestedEvent this run answers: the thread was
   * `needs_input`, and one of `messageIds` is the answer (or the note that
   * none came, or how the parked call ended). It reports to the main
   * conversation when the run that asked did.
   */
  answers?: string;
  /**
   * True: the run did not end. Messages that came while it worked were
   * handed to it between two model steps (`Agent.run`'s `moreInput`), and
   * from here on it is run `run`. Its steps and its end carry the new
   * number; nothing was interrupted. A message is taken by exactly one
   * ThreadResumedEvent, this kind or the other, so it is answered once.
   */
  continued?: boolean;
}

/**
 * An ended thread runs again (state → running), to answer the messages in
 * `messageIds`. Its model sees the thread's whole conversation rebuilt from
 * the log. Server-emitted; `causationId` = the last of those messages.
 */
export class ThreadResumedEvent extends BaseEvent<ThreadResumedData> {
  static readonly type = "ThreadResumedEvent";
}

export interface ThreadDescribedData {
  threadId: string;
  /** The new one-line description; replaces the started one. */
  description: string;
}

/**
 * Laika re-used a thread for a broader task and said so in a new
 * description. Server-emitted, just before the message it hands over.
 */
export class ThreadDescribedEvent extends BaseEvent<ThreadDescribedData> {
  static readonly type = "ThreadDescribedEvent";
}

// ---------------------------------------------------------------------------
// Follow-ups: wake a thread at a time, once or every N, by sending it a
// message (docs/agent-threads.md, "Follow-ups"). The ThreadFollowupScheduled
// event's id IS the follow-up id. Only the server that runs the thread fires
// its follow-ups.
// ---------------------------------------------------------------------------

/** Who scheduled or ended a follow-up. */
export type ThreadFollowupBy = "user" | "main" | "thread";

export interface ThreadFollowupScheduledData {
  threadId: string;
  /** What the thread is sent at every fire. */
  message: string;
  /** First fire, epoch ms. */
  at: number;
  /** Repeat every this many ms (≥ 60 000). Absent: a one-off. */
  everyMs?: number;
  /** Stop after this time, epoch ms. */
  until?: number;
  /** Stop after this many fires. */
  maxRuns?: number;
  /**
   * True: a fired run posts to the main chat only through `notify_user`.
   * False: its answer reports to the main conversation, like a hand-off.
   */
  quiet: boolean;
  by: ThreadFollowupBy;
}

export class ThreadFollowupScheduledEvent extends BaseEvent<ThreadFollowupScheduledData> {
  static readonly type = "ThreadFollowupScheduledEvent";
}

export interface ThreadFollowupFiredData {
  followupId: string;
  threadId: string;
  /** Which fire, 1-based. */
  n: number;
  /** The time this fire was due, epoch ms. */
  scheduledAt: number;
  /** How late it fired, when it was late (the server was down or asleep). */
  lateMs?: number;
}

/**
 * A follow-up fired. Followed by a ThreadMessageSentEvent with
 * `from: "schedule"` and `messageId` = this event's id.
 */
export class ThreadFollowupFiredEvent extends BaseEvent<ThreadFollowupFiredData> {
  static readonly type = "ThreadFollowupFiredEvent";
}

export interface ThreadFollowupCancelledData {
  followupId: string;
  threadId: string;
  /**
   * `user` | `main` | `thread`: someone stopped it. `until`: past its end
   * time. `cap`: a repeating follow-up with neither `until` nor `maxRuns`,
   * 6 h after its first fire. `max_runs`: it fired `maxRuns` times.
   */
  by: ThreadFollowupBy | "until" | "cap" | "max_runs";
}

/** A follow-up ended for good. A one-off that fired ends without one. */
export class ThreadFollowupCancelledEvent extends BaseEvent<ThreadFollowupCancelledData> {
  static readonly type = "ThreadFollowupCancelledEvent";
}

export interface ThreadFollowupCancelRequestedData {
  followupId: string;
}

/**
 * Stop a follow-up: the ✕ in the thread's sheet. Client-emittable; the
 * server that runs the thread answers with ThreadFollowupCancelledEvent
 * (`by: "user"`).
 */
export class ThreadFollowupCancelRequestedEvent extends BaseEvent<ThreadFollowupCancelRequestedData> {
  static readonly type = "ThreadFollowupCancelRequestedEvent";
}

// ---------------------------------------------------------------------------
// Background jobs (docs/agent-threads.md, "Background jobs"): a thread starts
// a skill script that may run for hours (`start_job`) and may end its run to
// wait for it (`wait_for_job`), holding no slot and spending no model turn.
// The ThreadJobStartedEvent's id IS the job id. Only the server that started
// a job runs it, so only it emits its progress and its end. None is in
// THREAD_EVENT_TYPES. The start and the end hold paths, arguments and
// output, so they never reach a client (`clientVisible = false`; peers get
// them). The wait and the progress lines do (THREAD_APP_JOB_EVENT_TYPES):
// the card of a thread that waits for a job says so.
// ---------------------------------------------------------------------------

export interface ThreadJobStartedData {
  threadId: string;
  /** The run that started it. */
  run: number;
  kind: "script";
  /** The skill whose `scripts/` holds it. */
  skill: string;
  script: string;
  /** The argument list, one string each: there is no shell. */
  args: string[];
  /** A few words for the thread and the logs. */
  title: string;
  /** Where its stdout and stderr go, as they come (a path, not the content). */
  outputPath: string;
  /** The folder it may write its files to (`JOB_OUTPUT_DIR` in its env). */
  filesDir: string;
  /** It is killed after this long. */
  timeoutMs: number;
}

export class ThreadJobStartedEvent extends BaseEvent<ThreadJobStartedData> {
  static readonly type = "ThreadJobStartedEvent";
  static readonly clientVisible = false;
}

export interface ThreadJobProgressData {
  jobId: string;
  threadId: string;
  /** The last non-empty line it printed to stdout, clipped (200 chars). */
  line: string;
}

/** What a running job last printed. At most one every 10 s per job. */
export class ThreadJobProgressEvent extends BaseEvent<ThreadJobProgressData> {
  static readonly type = "ThreadJobProgressEvent";
}

/**
 * How a job ended. `ok`: exit code 0. `failed`: another exit code, or it
 * could not start. `timeout`: killed at its limit. `cancelled`: killed
 * because its thread was cancelled (the thread is not told). `unknown`: the
 * server restarted while it ran; processes do not survive that.
 */
export type ThreadJobOutcome = "ok" | "failed" | "timeout" | "cancelled" | "unknown";

export interface ThreadJobAwaitedData {
  threadId: string;
  /** The run that ended to wait. */
  run: number;
  jobId: string;
  /** The thread's own note for the run its result starts. */
  handoff: string;
  /** The job's title (ThreadJobStartedData.title), for the apps' card. */
  title?: string;
  /** The job's last progress line so far, as ThreadJobProgressData.line. */
  line?: string;
  /** What the run that ended to wait spent (ThreadRunTokens). */
  tokens?: ThreadRunTokens;
}

/**
 * A thread's run ended to wait for one of its jobs (`wait_for_job`): the
 * thread is `needs_input` until the job's result comes, in a
 * ThreadMessageSentEvent with `jobId`. Like a question, it holds no slot.
 */
export class ThreadJobAwaitedEvent extends BaseEvent<ThreadJobAwaitedData> {
  static readonly type = "ThreadJobAwaitedEvent";
}

export interface ThreadJobFinishedData {
  jobId: string;
  threadId: string;
  outcome: ThreadJobOutcome;
  /** For `ok` and `failed` when it ran: its exit code. */
  exitCode?: number;
  /** The end of its output (stdout and stderr, as they came), clipped. */
  tail: string;
  /** The files it left in its `filesDir`, as paths. */
  files: string[];
  durationMs: number;
  /** Why it failed to start, when it did. */
  error?: string;
}

export class ThreadJobFinishedEvent extends BaseEvent<ThreadJobFinishedData> {
  static readonly type = "ThreadJobFinishedEvent";
  static readonly clientVisible = false;
}

export const THREAD_JOB_EVENT_TYPES: ReadonlySet<string> = new Set([
  ThreadJobStartedEvent.type,
  ThreadJobProgressEvent.type,
  ThreadJobAwaitedEvent.type,
  ThreadJobFinishedEvent.type,
]);

/**
 * The job events the apps fold (thread-cards.ts): a thread waits for a job,
 * and what the job printed last. Neither holds a path or the job's output.
 */
export const THREAD_APP_JOB_EVENT_TYPES: ReadonlySet<string> = new Set([
  ThreadJobAwaitedEvent.type,
  ThreadJobProgressEvent.type,
]);

export const THREAD_FOLLOWUP_EVENT_TYPES: ReadonlySet<string> = new Set([
  ThreadFollowupScheduledEvent.type,
  ThreadFollowupFiredEvent.type,
  ThreadFollowupCancelledEvent.type,
  ThreadFollowupCancelRequestedEvent.type,
]);

/** Every thread event, follow-ups included: the clients get them all. */
export const THREAD_EVENT_TYPES: ReadonlySet<string> = new Set([
  ThreadStartedEvent.type,
  ThreadStepEvent.type,
  ThreadCompletedEvent.type,
  ThreadFailedEvent.type,
  ThreadCancelRequestedEvent.type,
  ThreadCancelledEvent.type,
  ThreadInterruptedEvent.type,
  ThreadMessageSentEvent.type,
  ThreadResumedEvent.type,
  ThreadDescribedEvent.type,
  ThreadInputRequestedEvent.type,
  ...THREAD_FOLLOWUP_EVENT_TYPES,
]);

// ---------------------------------------------------------------------------
// Live voice calls (`./call.ts`). Emitted by the server that holds the call's
// socket. The transcript is not in the log: it is an asset.
// ---------------------------------------------------------------------------

export interface CallStartedData {
  callId: string;
  /** The call mode, `<plugin>__<mode>`. */
  mode: string;
  /** The mode's title then. Missing from events logged before it was added. */
  title: string;
  /** Epoch ms. */
  startedAt: number;
  /** The limit it started with. */
  durationSec: number;
  /** The call's thread (ThreadStartedData.kind "call"). Absent in older logs. */
  threadId?: string;
}

export class CallStartedEvent extends BaseEvent<CallStartedData> {
  static readonly type = "call_started";
}

export interface CallEndedData {
  callId: string;
  mode: string;
  /** As in {@link CallStartedData}. */
  title: string;
  reason: CallEndReason;
  /** How long it lasted. */
  durationSec: number;
  bookmarks: Array<{ category: string; summary: string; atSec: number }>;
  /**
   * The whole call as JSON, `GET /api/assets/<transcriptAssetId>`. Absent
   * when nobody said anything, or it could not be stored.
   */
  transcriptAssetId?: string;
  /**
   * Epoch ms after which the transcript is deleted from every server
   * (`CALL_TRANSCRIPT_DAYS`). Absent: it is kept. The call card hides its
   * link from then on.
   */
  transcriptKeptUntil?: number;
  /** As in {@link CallStartedData}. */
  threadId?: string;
}

export class CallEndedEvent extends BaseEvent<CallEndedData> {
  static readonly type = "call_ended";
}

// ---------------------------------------------------------------------------
// Approvals (packages/server/README.md "tool policy and approvals"). A tool
// whose policy is `ask` does not run when it is called: the call is parked as
// an ActionRequestedEvent, whose id IS the action id, and the server that
// parked it posts one card message asking the user. Only that server decides
// it (from the user's button, read on every server's channel), runs it and
// finishes it. Server-emitted only.
// ---------------------------------------------------------------------------

/**
 * What a tool may do without asking: run, ask the user first, or never.
 * `always-ask` asks every time: its card offers no "Always allow", and a rule
 * for it is ignored.
 */
export type ToolPolicy = "free" | "ask" | "always-ask" | "never";

/** Where a parked call came from: what reads its result. */
export interface ActionOrigin {
  /** The main conversation, a thread, a plugin handler or a live call. */
  kind: "chat" | "thread" | "handler" | "call";
  /** For `thread`: the thread's id. */
  threadId?: string;
}

/** How a parked call is run again once approved. */
export type ActionTarget =
  /** A tool a plugin registered (`registerPlugin(..., { tools })`), by id. */
  | { kind: "plugin"; id: string }
  /** A tool of a remote MCP server, through the owner plugin's connection. */
  | { kind: "mcp"; serverUrl: string; name: string };

export interface ActionRequestedData {
  /** The tool's id: `<plugin>__<tool>`, or `mcp:<server>#<tool>`. */
  tool: string;
  target: ActionTarget;
  /** What the card calls it: the tool's title, else its id. */
  title: string;
  /** The plugin the tool belongs to. */
  owner: string;
  /** The exact arguments, as JSON (encoded through the tool's schema). */
  args: unknown;
  /** What the card and the log show: `redact(args)`, or the args. */
  shownArgs: unknown;
  /** SHA-256 (hex) of the canonical JSON of `args`. */
  argsHash: string;
  /** The tool's policy when it was called. */
  policy: "ask" | "always-ask";
  /**
   * `rule`: an "Always allow" rule let it run at once, with no card (it is
   * logged as approved, then started and finished). Unset: the user decides.
   */
  decidedBy?: "rule";
  /** For `decidedBy: "rule"`: the rule (ActionRuleSetData.ruleId). */
  ruleId?: string;
  origin: ActionOrigin;
  /** Epoch ms; unanswered by then, it expires (a deny). */
  expiresAt: number;
  /** The server that parked it (`LAIKA_NODE`): the only one that runs it. */
  node: string;
}

/**
 * A call to an `ask` tool was parked, waiting for the user. Its args may hold
 * anything the model put there, so it is a sensitive event
 * (`events/events.sensitive.ts`): it reaches no client, and a peer only with
 * `LAIKA_PEER_TOKEN`. The card message (caused by this event) is what the
 * clients see.
 */
export class ActionRequestedEvent extends BaseEvent<ActionRequestedData> {
  static readonly type = "ActionRequestedEvent";
}

export interface ActionDecidedData {
  actionId: string;
  decision: "approve" | "reject";
  /** The request's `argsHash`: what was approved. */
  argsHash: string;
  /** The card message whose button decided it. */
  messageId: string;
  /** The button: `approve` or `deny`. */
  buttonId: string;
  /** The client's MessageActionSelectedEvent that pressed it. */
  selectionId: string;
}

/** The user decided a parked call, with the card's button. */
export class ActionDecidedEvent extends BaseEvent<ActionDecidedData> {
  static readonly type = "ActionDecidedEvent";
}

export interface ActionRefData {
  actionId: string;
  /** The tool's id, as in the request. */
  tool: string;
}

/** An approved call is about to run. Written before it runs, never after. */
export class ActionStartedEvent extends BaseEvent<ActionRefData> {
  static readonly type = "ActionStartedEvent";
}

/** Longest result an ActionFinishedEvent keeps. */
export const ACTION_RESULT_MAX = 2_000;

export interface ActionFinishedData extends ActionRefData {
  /**
   * `ok`: it ran. `error`: it failed, or could not run (the tool is gone).
   * `unknown`: the server restarted while it ran; it is never retried.
   */
  outcome: "ok" | "error" | "unknown";
  /** What it returned, as text, cut to {@link ACTION_RESULT_MAX}. */
  result?: string;
  error?: string;
}

export class ActionFinishedEvent extends BaseEvent<ActionFinishedData> {
  static readonly type = "ActionFinishedEvent";
}

/** A parked call went unanswered until `expiresAt`: not done, as a deny. */
export class ActionExpiredEvent extends BaseEvent<ActionRefData> {
  static readonly type = "ActionExpiredEvent";
}

export interface ActionRuleSetData {
  ruleId: string;
  /** The tool it allows, by the id an action names it (`ActionRequestedData.tool`). */
  toolId: string;
  /** What the card called the tool. */
  title: string;
  /** The plugin the tool belongs to. */
  owner: string;
  /** The action whose "Always allow" press set it. */
  setBy: string;
}

/**
 * "Always allow": from now on the tool runs without asking, whatever its
 * arguments. Written only by the server that parked `setBy`, after the
 * user's own press of that card's `always` button; a rule naming no such
 * press is ignored. No arguments in it, so it is not sensitive, and it
 * replicates: a rule set on one server holds on all.
 */
export class ActionRuleSetEvent extends BaseEvent<ActionRuleSetData> {
  static readonly type = "ActionRuleSetEvent";
}

export interface ActionRuleRemovedData {
  ruleId: string;
}

/** A rule was removed (`DELETE /api/actions/rules/:ruleId`): the tool asks again. */
export class ActionRuleRemovedEvent extends BaseEvent<ActionRuleRemovedData> {
  static readonly type = "ActionRuleRemovedEvent";
}

export const ACTION_RULE_EVENT_TYPES: ReadonlySet<string> = new Set([
  ActionRuleSetEvent.type,
  ActionRuleRemovedEvent.type,
]);

export const ACTION_EVENT_TYPES: ReadonlySet<string> = new Set([
  ActionRequestedEvent.type,
  ActionDecidedEvent.type,
  ActionStartedEvent.type,
  ActionFinishedEvent.type,
  ActionExpiredEvent.type,
]);

// ---------------------------------------------------------------------------
// Registration + client-emittable whitelist.
// ---------------------------------------------------------------------------

export const CORE_EVENT_CLASSES: ReadonlyArray<EventClass<any>> = [
  MessageCreatedEvent,
  MessageActionSelectedEvent,
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  SkillFailedEvent,
  CronFiredEvent,
  SchedulePausedEvent,
  ScheduleCreatedEvent,
  ScheduleUpdatedEvent,
  ScheduleDeletedEvent,
  AppStateResetRequestedEvent,
  McpServerConnectedEvent,
  MemoryNotedEvent,
  StorageChangedEvent,
  MemoryChangedEvent,
  PushSubscriptionChangedEvent,
  ThreadStartedEvent,
  ThreadStepEvent,
  ThreadCompletedEvent,
  ThreadFailedEvent,
  ThreadCancelRequestedEvent,
  ThreadCancelledEvent,
  ThreadInterruptedEvent,
  ThreadMessageSentEvent,
  ThreadResumedEvent,
  ThreadDescribedEvent,
  ThreadInputRequestedEvent,
  ThreadFollowupScheduledEvent,
  ThreadFollowupFiredEvent,
  ThreadFollowupCancelledEvent,
  ThreadFollowupCancelRequestedEvent,
  // Registered so the routes know the start and the end are not for clients.
  ThreadJobStartedEvent,
  ThreadJobProgressEvent,
  ThreadJobAwaitedEvent,
  ThreadJobFinishedEvent,
  CallStartedEvent,
  CallEndedEvent,
  ActionRequestedEvent,
  ActionDecidedEvent,
  ActionStartedEvent,
  ActionFinishedEvent,
  ActionExpiredEvent,
  ActionRuleSetEvent,
  ActionRuleRemovedEvent,
];

for (const cls of CORE_EVENT_CLASSES) {
  globalEventRegistry.register(cls);
}

/**
 * Events the client may submit via POST /events. Server force-sets
 * `source: 'client'` and rejects anything not in this set. Skill-defined
 * client-emittable events register themselves at module load.
 */
export const CLIENT_EMITTABLE: Set<string> = new Set([
  MessageCreatedEvent.type,
  AppStateResetRequestedEvent.type,
  // Lets the client cancel/dismiss a pending action-button question (the "×" on
  // the options bar) by posting `selected: null` — same shape the server emits.
  MessageActionSelectedEvent.type,
  // The ✕ on a thread's card.
  ThreadCancelRequestedEvent.type,
  // The user writing to a thread straight, from the sheet its card opens.
  ThreadMessageSentEvent.type,
  // The ✕ on a follow-up in a thread's sheet.
  ThreadFollowupCancelRequestedEvent.type,
]);

export const registerClientEmittable = (type: string): void => {
  CLIENT_EMITTABLE.add(type);
};

// Re-export Message helpers for convenience.
export type {
  MessageData,
  MessageRole,
  MessageType,
  ProjectedMessage,
} from "./message.class";
export { Message } from "./message.class";
