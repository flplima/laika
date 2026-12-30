/**
 * The machine's synchronous logic: pure functions of (context, event) that
 * return a context patch. ./app.machine.ts decides WHEN each one runs; this
 * file is only WHAT it does. No I/O here — that is ./app.effects.ts.
 *
 * Each action is one step of the MVU `update` it replaced (the golden
 * tests in `__tests__/` pin the result), and the helpers a client needs (the
 * composer mode, the message window, the pending bubble, the metadata
 * rewrite) live here. Ids come from `uuidv7()` and timestamps from the clock.
 */

import { uuidv7 } from "@laika/shared/uuid-v7";
import { isCallCard } from "../call-card";
import { autoRoutedCandidate, CLASSIFY_MIN_CHARS } from "../classify";
import {
  activePromptOf,
  buttonLabelled,
  isPromptOpen,
  messagePromptOf,
  openPromptDeadlines,
} from "../message-prompt";
import type { Message as LegacyMessage } from "../message";
import { orderMessagesForDisplay } from "../order-messages";
import {
  EMPTY_CLASSIFY_RESULT,
  type ChatMessage,
  type ComposerModeValue,
  type ConnectionPhaseValue,
  type DraftIntentStateValue,
  type IntentCandidate,
  type OutboxStateValue,
  type QueuedMessage,
  type ReplayProgress,
} from "../services/chat-data.schema";
import { INITIAL_MESSAGE_PAGE_SIZE } from "../services/local-database.service";
import { VOICE_MIN_MS } from "../services/voice-recorder.service";
import { nextStreamingDraft, revealFromDraft } from "../reveal";
import {
  addPendingThreadMessage,
  applyThreadEvent,
  markCancelling,
  markFollowupCancelling,
  nameThreadCards,
  pruneThreadCards,
} from "../thread-cards";
import type {
  AppActions,
  AppGuards,
  AppInputs,
  AppContextPatch,
  PromptTapEvent,
} from "./app.machine";
import type { actors } from "./app.effects";
import type { Context, Events } from "./app.types";

/**
 * Below this many messages to replay, catching up is fast enough that the
 * progress screen would just flash. Above it, painting each message as it
 * arrives is what makes a cold start crawl.
 */
export const REPLAY_PROGRESS_THRESHOLD = 12;

/** Placeholder shown + stored locally for a secret message (never the real value). */
export const SECRET_MASK = "******";

// ── Tagged values (the same shapes the view's constructors build) ─────────

const Inactive: ConnectionPhaseValue = { _tag: "Inactive" };
const catchingUp = (replay: ReplayProgress | null): ConnectionPhaseValue => ({
  _tag: "CatchingUp",
  replay,
});
const OutboxIdle: OutboxStateValue = { _tag: "Idle" };
const inFlight = (message: QueuedMessage): OutboxStateValue => ({
  _tag: "InFlight",
  message,
});
const queuedOffline = (message: QueuedMessage): OutboxStateValue => ({
  _tag: "QueuedOffline",
  message,
});
const ComposingText: ComposerModeValue = { _tag: "ComposingText" };
const Untyped: DraftIntentStateValue = { _tag: "Untyped" };

// ── Helpers shared with the old update ─────────────────────────────────

/**
 * The optimistic bubble for a queued message. Secrets show only the mask; a
 * voice message shows its recording, as the server's copy will.
 */
export const pendingMessageFor = (queued: QueuedMessage): ChatMessage => ({
  id: queued.messageId,
  content: queued.secret ? SECRET_MASK : queued.content,
  role: "user",
  createdAt: new Date().toISOString(),
  type: queued.secret ? "secret" : "text",
  pending: true,
  ...(queued.attachments && queued.attachments.length > 0
    ? { metadata: JSON.stringify({ attachments: queued.attachments }) }
    : {}),
});

/**
 * Rewrite one message's metadata JSON. Returns the list unchanged (same
 * array) when the message is missing, has no metadata, or its metadata does
 * not parse — callers treat that as "nothing to do".
 */
export const updateMetadata = <
  M extends { readonly id: string; readonly metadata?: string | null },
>(
  messages: ReadonlyArray<M>,
  messageId: string,
  update: (meta: Record<string, unknown>) => void,
): ReadonlyArray<M> => {
  const index = messages.findIndex((m) => m.id === messageId);
  const target = messages[index];
  if (!target?.metadata) return messages;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(target.metadata);
  } catch {
    return messages;
  }
  update(meta);
  const next = [...messages];
  next[index] = { ...target, metadata: JSON.stringify(meta) };
  return next;
};

/**
 * The explicit `ComposerMode` (`ComposingText` | `AnsweringQuestion` |
 * `AwaitingSecret`), from the ordered transcript and the session's first
 * catch-up.
 */
export const computeComposerMode = (
  messages: ReadonlyArray<ChatMessage>,
  pendingMessages: ReadonlyArray<ChatMessage>,
  serverInitializedAt: number | null,
  replay: ReplayProgress | null,
): ComposerModeValue => {
  if (replay !== null || serverInitializedAt === null) {
    return ComposingText;
  }
  const ordered = orderMessagesForDisplay(
    messages as unknown as LegacyMessage[],
    pendingMessages as unknown as LegacyMessage[],
  ) as unknown as ReadonlyArray<ChatMessage>;

  // If the newest message is from the user, any preceding secret request has been answered.
  // A call card answers nothing: a secret asked for before it is still awaited.
  const newestMsg = ordered.filter((m) => !isCallCard(m)).at(-1);
  if (newestMsg?.role === "assistant") {
    const newestMs = Date.parse(newestMsg.createdAt);
    if (!Number.isFinite(newestMs) || newestMs >= serverInitializedAt) {
      try {
        const meta = newestMsg.metadata
          ? (JSON.parse(newestMsg.metadata) as {
              expectSecret?: boolean;
              answered?: boolean;
            })
          : null;
        if (
          (newestMsg.type === "secret_request" || meta?.expectSecret === true) &&
          !meta?.answered
        ) {
          return {
            _tag: "AwaitingSecret",
            messageId: newestMsg.id,
            prompt: newestMsg.content,
          };
        }
      } catch {
        // ignore malformed metadata
      }
    }
  }

  // The one rule for which prompt owns the composer (message-prompt.ts).
  const active = activePromptOf(ordered, serverInitializedAt);
  if (active) {
    return {
      _tag: "AnsweringQuestion",
      messageId: active.messageId,
      prompt: active.text,
      actions: active.labels,
    };
  }

  return ComposingText;
};

/**
 * How many messages the model keeps in memory: what is on screen plus one
 * page, so scrolling up shows the next page at once. Everything older stays
 * in the local database and comes back through `loadOlder`.
 */
export const messageWindowSize = (visibleCount: number | undefined): number =>
  (visibleCount ?? INITIAL_MESSAGE_PAGE_SIZE) + INITIAL_MESSAGE_PAGE_SIZE;

/**
 * Drop the oldest messages beyond {@link messageWindowSize}. Without it a
 * long catch-up (the web client replays the whole log on every load) grows
 * `messages` to the full history, and every update and render sorts and
 * scans all of it: quadratic in the history, with 25 messages on screen.
 * Newest-first, like `messages` itself.
 */
export const keepRecentWindow = (
  messages: ReadonlyArray<ChatMessage>,
  visibleCount: number | undefined,
): ReadonlyArray<ChatMessage> => {
  const limit = messageWindowSize(visibleCount);
  if (messages.length <= limit) return messages;
  return [...messages]
    .sort((a, b) =>
      a.createdAt !== b.createdAt
        ? a.createdAt < b.createdAt
          ? 1
          : -1
        : a.id < b.id
          ? 1
          : a.id > b.id
            ? -1
            : 0,
    )
    .slice(0, limit);
};

/**
 * Losing the connection: an unacknowledged post goes back to the outbox (so a
 * dropped POST is retried, never lost) and the transient server state clears.
 */
export const recoverOutboxPatch = (context: Context): Partial<Context> => {
  const inFlightMessage =
    context.outbox._tag === "InFlight" ? context.outbox.message : null;
  const recovered = inFlightMessage ?? context.queuedMessage;
  return {
    connectionPhase: Inactive,
    thinking: null,
    ...(context.streaming ? { streaming: null } : {}),
    replay: null,
    queuedMessage: recovered,
    outbox: recovered ? queuedOffline(recovered) : OutboxIdle,
    pendingMessages:
      inFlightMessage !== null
        ? context.pendingMessages.filter(
            (p) => p.id !== inFlightMessage.messageId,
          )
        : context.pendingMessages,
  };
};

/** The draft classified: the user's pick, else the auto-routed one, else none. */
const draftIntentFor = (
  override: IntentCandidate | null,
  auto: IntentCandidate | null,
): DraftIntentStateValue =>
  override
    ? { _tag: "UserOverridden", candidate: override }
    : auto
      ? { _tag: "AutoMatched", candidate: auto }
      : { _tag: "NoMatch" };

/** Apply `patch` and recompute the composer mode from the result. */
const synced = (context: Context, patch: Partial<Context>): Partial<Context> => {
  const next = { ...context, ...patch };
  return {
    ...patch,
    composerMode: computeComposerMode(
      next.messages,
      next.pendingMessages,
      next.serverInitializedAt,
      next.replay,
    ),
  };
};

/** A user message on its way: posted now when connected, queued otherwise. */
const sendPatch = (
  context: Context,
  queued: QueuedMessage,
  connected: boolean,
): Partial<Context> => ({
  queuedMessage: connected ? null : queued,
  outbox: connected ? inFlight(queued) : queuedOffline(queued),
  pendingMessages: connected
    ? [pendingMessageFor(queued), ...context.pendingMessages]
    : context.pendingMessages,
});

const submitDraft =
  (connected: boolean) =>
  ({ context }: { readonly context: Context }): AppContextPatch => {
    const messageId = context.nextDraftId ?? uuidv7();
    const secret = context.composerMode._tag === "AwaitingSecret";
    const causationId =
      context.composerMode._tag === "AwaitingSecret"
        ? context.composerMode.messageId
        : uuidv7();
    const queued: QueuedMessage = {
      messageId,
      content: context.draft.trim(),
      role: "user",
      causationId,
      ...(secret ? { secret: true } : {}),
      ...(context.intentOverride
        ? {
            intent: {
              skill: context.intentOverride.skill,
              handler: context.intentOverride.handler,
            },
          }
        : {}),
    };
    return synced(context, {
      draft: "",
      nextDraftId: null,
      classifyResult: EMPTY_CLASSIFY_RESULT,
      intentOverride: null,
      draftIntent: Untyped,
      railOpen: false,
      ...sendPatch(context, queued, connected),
    });
  };

/** A press on a prompt's button, whichever view drew it. */
export interface PromptTap {
  readonly messageId: string;
  /** The button's label: what a loose answer posts. */
  readonly option: string;
  /** The button's id, when the press named it (a card's). */
  readonly buttonId?: string;
}

/** The message a prompt tap is about, the options bar's or a card's. */
export const promptTapMessageId = (event: PromptTapEvent): string =>
  event.type === "CARD_BUTTON_PRESSED" ? event.data.cardId : event.data.messageId;

/**
 * What a prompt tap answers: the options bar's tap as it came; a card's
 * press resolved to its button's label, or null when the card is no message
 * with an open prompt (`isPromptOpen`) or the prompt has no such button.
 */
export const promptTapOf = (
  context: Context,
  event: PromptTapEvent,
): PromptTap | null => {
  if (event.type === "QUESTION_OPTION_TAPPED") return event.data;
  const { cardId, buttonId } = event.data;
  const target = context.messages.find((m) => m.id === cardId);
  const state = target ? messagePromptOf(target) : null;
  if (!target || !state) return null;
  if (!isPromptOpen(target, state, context.serverInitializedAt)) return null;
  const button = state.prompt.buttons.find((b) => b.id === buttonId);
  return button ? { messageId: cardId, option: button.label, buttonId } : null;
};

const answerQuestion =
  (connected: boolean) =>
  ({
    context,
    event,
  }: {
    readonly context: Context;
    readonly event: PromptTapEvent;
  }): AppContextPatch => {
    const tap = promptTapOf(context, event);
    if (!tap) return;
    const { messageId, option } = tap;
    const messages = connected
      ? updateMetadata(context.messages, messageId, (meta) => {
          meta.answered = true;
          meta.selected = option;
        })
      : context.messages;
    const queued: QueuedMessage = {
      messageId: uuidv7(),
      content: option,
      role: "user",
      causationId: messageId,
    };
    return synced(context, {
      messages,
      ...sendPatch(context, queued, connected),
    });
  };

/** A transcribed voice message, as the message it becomes. */
const voiceQueued = (
  event: Events["VOICE_TRANSCRIBED"],
): QueuedMessage => ({
  messageId: event.data.id,
  // A recording with no words still goes, with its audio.
  content: event.data.transcript.trim() || "🎙",
  role: "user",
  causationId: uuidv7(),
  attachments: [event.data.attachment],
});

const sendVoice =
  (connected: boolean) =>
  ({
    context,
    event,
  }: {
    readonly context: Context;
    readonly event: Events["VOICE_TRANSCRIBED"];
  }): AppContextPatch =>
    synced(context, {
      voiceMessages: (context.voiceMessages ?? []).filter(
        (v) => v.id !== event.data.id,
      ),
      ...sendPatch(context, voiceQueued(event), connected),
    });

/**
 * A drawer panel row's text, as the user's message: no intent, so it routes
 * like anything typed. The draft on screen stays as it is.
 */
const sendPanelRow =
  (connected: boolean) =>
  ({
    context,
    event,
  }: {
    readonly context: Context;
    readonly event: Events["SIDEBAR_PANEL_ROW_TAPPED"];
  }): AppContextPatch =>
    synced(
      context,
      sendPatch(
        context,
        {
          messageId: uuidv7(),
          content: event.data.text.trim(),
          role: "user",
          causationId: uuidv7(),
        },
        connected,
      ),
    );

const setVoiceStatus = (
  context: Context,
  id: string,
  status: "uploading" | "failed",
  error?: string,
): AppContextPatch => {
  const list = context.voiceMessages ?? [];
  if (!list.some((v) => v.id === id)) return;
  return {
    voiceMessages: list.map((v) =>
      v.id === id
        ? { id: v.id, durationMs: v.durationMs, status, ...(error ? { error } : {}) }
        : v,
    ),
  };
};

/** A server without a known node, named by its host (`laika-a`). */
export const serverHostLabel = (baseUrl: string): string => {
  const host = /^https?:\/\/([^/:]+)/.exec(baseUrl)?.[1];
  return host ? host.split(".")[0]! : baseUrl;
};

export const initialContext: Context = {
  connectionPhase: Inactive,
  outbox: OutboxIdle,
  composerMode: ComposingText,
  draftIntent: Untyped,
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

/**
 * The optional fields, cleared. A context patch merges, so a reset has to
 * name them; `toChatModel` leaves out the ones that are undefined.
 */
const clearedOptionalFields: Partial<Context> = {
  visibleCount: undefined,
  loadingOlderMessages: undefined,
  exhaustedOlderMessages: undefined,
  activeSheet: undefined,
  threads: undefined,
  threadSheet: undefined,
  sidebarPanels: undefined,
  approvals: undefined,
  approvalsSheet: undefined,
};

/** The invoked actors, as types — so inputs are exact. */
type Actors = typeof actors;

export const actions: AppActions = {
  // ── The connection step ────────────────────────────────────────────────

  enterResettingDatabase: () => ({
    connectionPhase: Inactive,
    thinking: null,
    replay: null,
  }),

  // A reset starts the chat over: everything but the connection, which the
  // transition moves to connectingToLocalDatabase.
  resetChat: () => ({ ...initialContext, ...clearedOptionalFields }),

  enterConnectingToServer: () => ({ connectionPhase: Inactive }),

  enterConnected: () => ({ connectionPhase: catchingUp(null) }),

  enterConnectingToLocalDatabase: () => ({ connectionPhase: Inactive }),

  recoverOutbox: ({ context }) => recoverOutboxPatch(context),

  // The node shows only with two or more servers; one server, no label.
  // Another server has other plugins: its panels are asked for anew.
  storeServer: ({ event }) => ({
    serverNode: event.data.multiple
      ? (event.data.node ?? serverHostLabel(event.data.baseUrl))
      : undefined,
    ...(event.data.moved ? { sidebarPanels: undefined, approvals: undefined } : {}),
  }),

  // ── The domain step ────────────────────────────────────────────────────

  syncComposerMode: ({ context }) => synced(context, {}),

  // Saved thread cards seed a chat that has none yet (a boot); on a
  // reconnect the ones in memory are at least as new.
  storeLoadedMessages: ({ context, event }) =>
    synced(context, {
      messages: event.data.messages,
      lastMessageId: event.data.maxMessageId,
      ...(!context.threads && event.data.threads
        ? // Cards saved before names existed get theirs here.
          { threads: nameThreadCards(event.data.threads) }
        : {}),
    }),

  // The connection is open: a message queued while offline is now in flight.
  flushQueuedMessage: ({ context }) => {
    const queued = context.queuedMessage;
    if (!queued) return;
    return synced(context, {
      pendingMessages: [pendingMessageFor(queued), ...context.pendingMessages],
      queuedMessage: null,
      outbox: inFlight(queued),
    });
  },

  // Only worth a progress UI when there's a real backlog; a handful of events
  // would just flash the bar on and off.
  startReplay: ({ context, event }) => {
    const replay =
      event.data.total >= REPLAY_PROGRESS_THRESHOLD
        ? { total: event.data.total, loaded: 0 }
        : null;
    return synced(context, { replay, connectionPhase: catchingUp(replay) });
  },

  // Caught up: release the list. Driven by the server's `live` marker rather
  // than by loaded === total, because the count is a hint and a dropped event
  // would otherwise strand the UI on the progress screen.
  //
  // `serverInitializedAt` keeps the FIRST catch-up of this app session, not
  // the latest: clients treat questions older than it as history. Moving it
  // on every reconnect turned a question asked before a dropped connection
  // into "history" — its buttons vanished while the server still waited for
  // the answer (found by the chat-journey model test).
  markLive: ({ context, event }) => {
    const initializedAt =
      context.serverInitializedAt ?? event.data.serverTimestamp;
    return synced(context, {
      serverInitializedAt: initializedAt,
      replay: null,
      connectionPhase: { _tag: "Live", initializedAt },
    });
  },

  countReplayed: ({ context }) => {
    const replay = context.replay
      ? { total: context.replay.total, loaded: context.replay.loaded + 1 }
      : null;
    return {
      replay,
      connectionPhase:
        context.connectionPhase._tag === "CatchingUp"
          ? catchingUp(replay)
          : context.connectionPhase,
    };
  },

  // A save replaces the message it upserted (a touched question) or adds it,
  // and clears its pending twin. The cursor never moves backwards.
  addSavedMessage: ({ context, event }) => {
    const saved = event.data.message;
    const existingIdx = context.messages.findIndex((m) => m.id === saved.id);
    return synced(context, {
      messages: keepRecentWindow(
        existingIdx >= 0
          ? context.messages.map((m, i) => (i === existingIdx ? saved : m))
          : [saved, ...context.messages],
        context.visibleCount,
      ),
      pendingMessages: context.pendingMessages.filter((p) => p.id !== saved.id),
      ...(context.streaming && context.reveal?.messageId === saved.id
        ? { streaming: null }
        : {}),
      lastMessageId:
        context.lastMessageId && context.lastMessageId > saved.id
          ? context.lastMessageId
          : saved.id,
    });
  },

  // Scrolling up shows one more page; the database is asked only when the
  // window in memory runs short.
  showOlderMessages: ({ context }) => {
    if (context.loadingOlderMessages || context.exhaustedOlderMessages) return;
    return {
      visibleCount:
        (context.visibleCount ?? INITIAL_MESSAGE_PAGE_SIZE) +
        INITIAL_MESSAGE_PAGE_SIZE,
      ...(olderPageRequest(context) ? { loadingOlderMessages: true } : {}),
    };
  },

  storeOlderMessages: ({ context, event }) => {
    const older = event.data.messages;
    const existingIds = new Set(context.messages.map((m) => m.id));
    const fresh = older.filter((m) => !existingIds.has(m.id));
    return synced(context, {
      loadingOlderMessages: false,
      exhaustedOlderMessages: older.length < INITIAL_MESSAGE_PAGE_SIZE,
      ...(fresh.length > 0 ? { messages: [...context.messages, ...fresh] } : {}),
    });
  },

  // A status that clears ends the work, so a draft nothing replaced goes too.
  setThinking: ({ context, event }) => ({
    thinking: event.data.thinking,
    ...(event.data.thinking === null && context.streaming ? { streaming: null } : {}),
  }),

  setStreaming: ({ context, event }) => {
    const streaming = nextStreamingDraft(context.streaming, event.data.text);
    if (!streaming && !context.streaming) return;
    return { streaming };
  },

  // A message from Laika that arrives live fades in. It goes on from the
  // draft it replaces; the draft stays until the message is on screen
  // (`addSavedMessage`). A replayed one, or one already here, is only drawn.
  revealIncoming: ({ context, event }) => {
    const message = event.data.message;
    if (
      context.connectionPhase._tag !== "Live" ||
      message.role !== "assistant" ||
      message.type !== "text" ||
      context.messages.some((m) => m.id === message.id)
    ) {
      return;
    }
    return {
      reveal: {
        messageId: message.id,
        from: revealFromDraft(context.streaming, message.content),
      },
    };
  },

  applyThreadEvent: ({ context, event }) => ({
    threads: pruneThreadCards(applyThreadEvent(context.threads ?? [], event.data)),
  }),

  markThreadCancelling: ({ context, event }) => ({
    threads: markCancelling(context.threads ?? [], event.data.threadId),
  }),

  markFollowupCancelling: ({ context, event }) => ({
    threads: markFollowupCancelling(
      context.threads ?? [],
      event.data.followupId,
    ),
  }),

  // A card opens its conversation at half height, over any other sheet;
  // from the threads drawer, the drawer closes behind it.
  openThreadSheet: ({ context, event }) => ({
    ...(context.sidebarOpen ? { sidebarOpen: false } : {}),
    ...(context.approvalsSheet ? { approvalsSheet: null } : {}),
    activeSheet: null,
    threadSheet: {
      threadId: event.data.threadId,
      detent: "half",
      draft: "",
      openToolCalls: [],
    },
  }),

  closeThreadSheet: () => ({ threadSheet: null }),

  // Focus is the platform's to report; the view hides the buttons around
  // the composer while it has it.
  focusComposer: ({ context }) =>
    context.composerFocused ? undefined : { composerFocused: true },
  blurComposer: ({ context }) =>
    context.composerFocused ? { composerFocused: false } : undefined,

  openSidebar: ({ context }) =>
    context.sidebarOpen ? undefined : { sidebarOpen: true },
  closeSidebar: ({ context }) =>
    context.sidebarOpen ? { sidebarOpen: false } : undefined,

  storeSidebarPanels: ({ event }) => ({ sidebarPanels: event.data.panels }),

  // ── The Approvals sheet ────────────────────────────────────────────────

  // From the drawer, which closes behind it, over any other sheet. The last
  // data stays on screen while the answer loads.
  openApprovalsSheet: ({ context }) => ({
    ...(context.sidebarOpen ? { sidebarOpen: false } : {}),
    activeSheet: null,
    threadSheet: null,
    approvalsSheet: {
      detent: "half",
      status: context.approvals ? "loaded" : "loading",
      removing: [],
    },
  }),
  closeApprovalsSheet: () => ({ approvalsSheet: null }),
  resizeApprovalsSheet: ({ context, event }) =>
    context.approvalsSheet
      ? { approvalsSheet: { ...context.approvalsSheet, detent: event.data.detent } }
      : undefined,
  // A failure keeps the last data; an open sheet says it failed.
  storeApprovals: ({ context, event }) => {
    const sheet = context.approvalsSheet;
    if (event.data.approvals === null) {
      return sheet ? { approvalsSheet: { ...sheet, status: "error" } } : undefined;
    }
    return {
      approvals: event.data.approvals,
      ...(sheet ? { approvalsSheet: { ...sheet, status: "loaded" } } : {}),
    };
  },
  markApprovalRuleRemoving: ({ context, event }) =>
    context.approvalsSheet
      ? {
          approvalsSheet: {
            ...context.approvalsSheet,
            removing: [...context.approvalsSheet.removing, event.data.ruleId],
          },
        }
      : undefined,
  // Removed: its row goes at once (the refetch confirms it). Failed: it stays.
  finishApprovalRuleRemoval: ({ context, event }) => ({
    ...(context.approvalsSheet
      ? {
          approvalsSheet: {
            ...context.approvalsSheet,
            removing: context.approvalsSheet.removing.filter((id) => id !== event.data.ruleId),
          },
        }
      : {}),
    ...(event.data.removed && context.approvals
      ? {
          approvals: {
            ...context.approvals,
            rules: context.approvals.rules.filter((r) => r.ruleId !== event.data.ruleId),
          },
        }
      : {}),
  }),

  queuePanelRowOffline: sendPanelRow(false),
  postPanelRowOnline: sendPanelRow(true),

  // ── Voice messages ─────────────────────────────────────────────────────

  markVoiceAvailable: ({ context }) =>
    context.voiceAvailable ? undefined : { voiceAvailable: true },

  beginVoiceRecording: () => ({
    voiceRecording: { id: uuidv7(), phase: "starting", elapsedSec: 0 },
    voiceNotice: null,
  }),

  markVoiceRecording: ({ context }) =>
    context.voiceRecording
      ? { voiceRecording: { ...context.voiceRecording, phase: "recording" } }
      : undefined,

  failVoiceStart: ({ event }) => ({
    voiceRecording: null,
    voiceNotice: event.data.reason,
  }),

  tickVoice: ({ context }) =>
    context.voiceRecording
      ? {
          voiceRecording: {
            ...context.voiceRecording,
            elapsedSec: context.voiceRecording.elapsedSec + 1,
          },
        }
      : undefined,

  endVoiceRecording: () => ({ voiceRecording: null }),

  addVoiceMessage: ({ context, event }) => ({
    voiceMessages: [
      ...(context.voiceMessages ?? []).filter((v) => v.id !== event.data.id),
      {
        id: event.data.id,
        durationMs: event.data.durationMs,
        status: "uploading",
      },
    ],
  }),

  queueVoiceOffline: sendVoice(false),
  postVoiceOnline: sendVoice(true),

  failVoiceMessage: ({ context, event }) =>
    setVoiceStatus(context, event.data.id, "failed", event.data.error),

  retryVoiceMessage: ({ context, event }) =>
    setVoiceStatus(context, event.data.id, "uploading"),

  resizeThreadSheet: ({ context, event }) =>
    context.threadSheet
      ? { threadSheet: { ...context.threadSheet, detent: event.data.detent } }
      : undefined,

  changeThreadDraft: ({ context, event }) =>
    context.threadSheet
      ? { threadSheet: { ...context.threadSheet, draft: event.data.value } }
      : undefined,

  // Shown at once as pending; `postThreadMessage` posts it under the same id,
  // and the server's copy clears the pending mark.
  addPendingThreadMessage: ({ context }) => {
    const sheet = context.threadSheet;
    if (!sheet) return;
    return {
      threads: addPendingThreadMessage(
        context.threads ?? [],
        sheet.threadId,
        uuidv7(),
        sheet.draft.trim(),
      ),
      threadSheet: { ...sheet, draft: "" },
    };
  },

  toggleThreadToolCall: ({ context, event }) => {
    const sheet = context.threadSheet;
    if (!sheet) return;
    const { key } = event.data;
    return {
      threadSheet: {
        ...sheet,
        openToolCalls: sheet.openToolCalls.includes(key)
          ? sheet.openToolCalls.filter((k) => k !== key)
          : [...sheet.openToolCalls, key],
      },
    };
  },

  // Missed: the invitations whose time is up, with no answer from the server
  // yet. The same mark as a question answered with nothing.
  expireInvites: ({ context, event }) => {
    const due = new Set(
      openPromptDeadlines(context.messages)
        .filter((d) => d.deadline <= event.data.now)
        .map((d) => d.id),
    );
    if (due.size === 0) return;
    return synced(context, {
      messages: context.messages.map((m) => {
        if (!due.has(m.id) || !m.metadata) return m;
        const meta = JSON.parse(m.metadata) as Record<string, unknown>;
        return {
          ...m,
          metadata: JSON.stringify({
            ...meta,
            answered: true,
            selected: null,
            expired: true,
          }),
        };
      }),
    });
  },

  markCallUnavailable: ({ context, event }) =>
    synced(context, {
      messages: updateMetadata(context.messages, event.data.messageId, (meta) => {
        meta.callUnavailable = true;
      }),
    }),

  // Answered by the server (a matched reply) or dismissed locally (the "×",
  // which answers it with nothing). Either way the buttons stop being live.
  markQuestionAnswered: ({ context, event }) =>
    synced(context, {
      messages: updateMetadata(context.messages, event.data.messageId, (meta) => {
        meta.answered = true;
        meta.selected =
          event.type === "MESSAGE_ACTION_SELECTED" ? event.data.selected : null;
        // A typed answer (a card's field, a thread's sheet): what it said.
        if (event.type === "MESSAGE_ACTION_SELECTED" && event.data.text) {
          meta.answeredText = event.data.text;
        }
      }),
    }),

  // Only for the message in flight: `postedIsInFlight` guards it.
  clearPostedOutbox: () => ({ outbox: OutboxIdle }),

  // Typing keeps one draft id (the idempotency key of its post); a draft long
  // enough is classified once typing pauses, a short one drops the routing.
  changeDraft: ({ context, event }) => {
    const { value } = event.data;
    const trimmed = value.trim();
    const shouldClassify = trimmed.length >= CLASSIFY_MIN_CHARS;
    return {
      draft: value,
      nextDraftId: value ? (context.nextDraftId ?? uuidv7()) : null,
      draftIntent: shouldClassify
        ? { _tag: "Classifying", text: trimmed }
        : Untyped,
      ...(shouldClassify
        ? {}
        : {
            classifyResult: EMPTY_CLASSIFY_RESULT,
            intentOverride: null,
            railOpen: false,
          }),
    };
  },

  storeClassifyResult: ({ context, event }) => ({
    classifyResult: event.data.result,
    draftIntent: draftIntentFor(
      context.intentOverride,
      autoRoutedCandidate(event.data.result),
    ),
  }),

  // Picking the candidate already in charge (the override, or the auto-routed
  // one) clears the override.
  selectIntentCandidate: ({ context, event }) => {
    const { candidate } = event.data;
    const auto = autoRoutedCandidate(context.classifyResult);
    const override =
      context.intentOverride?.id === candidate.id || auto?.id === candidate.id
        ? null
        : candidate;
    return {
      intentOverride: override,
      railOpen: false,
      draftIntent: draftIntentFor(override, auto),
    };
  },

  toggleIntentRail: ({ context }) => ({ railOpen: !context.railOpen }),

  queueDraftOffline: submitDraft(false),
  postDraftOnline: submitDraft(true),

  // Offline the question stays open; the reply waits in the outbox.
  queueAnswerOffline: answerQuestion(false),
  postAnswerOnline: answerQuestion(true),
  // A button of an exact prompt: answered here at once, and posted by name
  // (`postSelection`); no message goes with it.
  selectPromptButton: ({ context, event }) => {
    const tap = promptTapOf(context, event);
    if (!tap) return;
    return synced(context, {
      messages: updateMetadata(context.messages, tap.messageId, (meta) => {
        meta.answered = true;
        meta.selected = tap.option;
      }),
    });
  },

  // A card's typed answer: answered here at once with the text, and posted
  // by name (`postSelection`); `submittedOpenInput` guards it.
  answerCardInput: ({ context, event }) =>
    synced(context, {
      messages: updateMetadata(context.messages, event.data.cardId, (meta) => {
        meta.answered = true;
        meta.selected = null;
        meta.answeredText = event.data.text.trim();
      }),
    }),

  openAttachmentSheet: ({ event }) => ({
    activeSheet: {
      url: event.data.url,
      title: event.data.title,
      status: "loading",
      content: null,
      error: null,
    },
  }),

  closeAttachmentSheet: () => ({ activeSheet: null }),

  // A document that arrives for a sheet no longer open is dropped.
  storeAttachment: ({ context, event }) => {
    const sheet = context.activeSheet;
    if (!sheet || sheet.url !== event.data.url) return;
    return {
      activeSheet: {
        ...sheet,
        status: "loaded",
        content: event.data.content,
        error: null,
      },
    };
  },

  storeAttachmentError: ({ context, event }) => {
    const sheet = context.activeSheet;
    if (!sheet || sheet.url !== event.data.url) return;
    return {
      activeSheet: {
        ...sheet,
        status: "error",
        content: null,
        error: event.data.error,
      },
    };
  },
};

/**
 * The page `loadOlder` should fetch when the user scrolls up, or null when the
 * messages in memory already cover the next page (or there are none).
 */
export const olderPageRequest = (
  context: Context,
): { readonly beforeId: string; readonly limit: number } | null => {
  const nextVisible =
    (context.visibleCount ?? INITIAL_MESSAGE_PAGE_SIZE) +
    INITIAL_MESSAGE_PAGE_SIZE;
  const oldestId =
    context.messages.map((m) => m.id).sort((a, b) => a.localeCompare(b))[0] ??
    null;
  return oldestId !== null && context.messages.length < nextVisible
    ? { beforeId: oldestId, limit: INITIAL_MESSAGE_PAGE_SIZE }
    : null;
};

export const guards: AppGuards = {
  hasQueuedMessage: ({ context }) => context.queuedMessage !== null,

  serverMoved: ({ event }) => event.data.moved,

  needsOlderFromDatabase: ({ context }) =>
    !context.loadingOlderMessages &&
    !context.exhaustedOlderMessages &&
    olderPageRequest(context) !== null,

  draftNeedsClassifying: ({ context }) =>
    context.draft.trim().length >= CLASSIFY_MIN_CHARS,

  // An answer is about the exact trimmed text it classified: anything else
  // is older than the draft on screen (or about a draft already sent).
  classifiedIsCurrentDraft: ({ context, event }) =>
    context.draft.trim().length >= CLASSIFY_MIN_CHARS &&
    event.data.result.text === context.draft.trim(),

  postedIsInFlight: ({ context, event }) =>
    context.outbox._tag === "InFlight" &&
    context.outbox.message.messageId === event.data.messageId,

  // Nothing to send, or a handler firing twice for one tap: the draft id is
  // already pending, and the second post would be a no-op on the server.
  canSubmitDraft: ({ context }) =>
    context.draft.trim() !== "" &&
    !(
      context.nextDraftId !== null &&
      context.pendingMessages.some((p) => p.id === context.nextDraftId)
    ),

  // Only with an empty draft, nothing recording and no question's options
  // up (the microphone is drawn only then).
  canStartVoice: ({ context }) =>
    context.voiceAvailable === true &&
    !context.voiceRecording &&
    context.draft.length === 0 &&
    context.composerMode._tag === "ComposingText",

  voiceIsStarting: ({ context, event }) =>
    context.voiceRecording?.phase === "starting" &&
    context.voiceRecording.id === event.data.id,

  voiceStartIsCurrent: ({ context, event }) =>
    context.voiceRecording?.id === event.data.id,

  voiceIsRecording: ({ context }) =>
    context.voiceRecording?.phase === "recording",

  voiceIsActive: ({ context }) => Boolean(context.voiceRecording),

  voiceIsLongEnough: ({ event }) => event.data.durationMs >= VOICE_MIN_MS,

  voiceMessageIsPending: ({ context, event }) =>
    (context.voiceMessages ?? []).some(
      (v) => v.id === event.data.id && v.status === "uploading",
    ),

  voiceMessageFailed: ({ context, event }) =>
    (context.voiceMessages ?? []).some(
      (v) => v.id === event.data.id && v.status === "failed",
    ),

  // Never while the server waits for a secret: the row's text would be taken
  // for it.
  // The tap is on a button of an open prompt whose answers name a button.
  tappedExactPrompt: ({ context, event }) => {
    const target = context.messages.find((m) => m.id === event.data.messageId);
    const state = target ? messagePromptOf(target) : null;
    return (
      state !== null &&
      !state.answered &&
      state.prompt.match === "exact" &&
      buttonLabelled(state.prompt, event.data.option) !== null
    );
  },
  // A card's button: its card is a message whose prompt is open, and the
  // prompt has the button.
  pressedOpenCard: ({ context, event }) => promptTapOf(context, event) !== null,
  // Offline, only a loose prompt takes a press (queued as its label): the
  // server counts an exact prompt's answer only as a button id, so a card
  // of one stays disabled until the app is connected again.
  pressedOpenLooseCard: ({ context, event }) => {
    if (promptTapOf(context, event) === null) return false;
    const target = context.messages.find((m) => m.id === event.data.cardId);
    return target ? messagePromptOf(target)?.prompt.match !== "exact" : false;
  },
  // …and the prompt's answers name a button (an exact prompt).
  pressedExactCard: ({ context, event }) => {
    if (promptTapOf(context, event) === null) return false;
    const target = context.messages.find((m) => m.id === event.data.cardId);
    return target ? messagePromptOf(target)?.prompt.match === "exact" : false;
  },
  // A card's typed answer: not empty, and its card is a message whose
  // prompt is open and takes text (`input`).
  submittedOpenInput: ({ context, event }) => {
    if (event.data.text.trim() === "") return false;
    const target = context.messages.find((m) => m.id === event.data.cardId);
    const state = target ? messagePromptOf(target) : null;
    return (
      target !== undefined &&
      state !== null &&
      state.prompt.input !== undefined &&
      isPromptOpen(target, state, context.serverInitializedAt)
    );
  },
  approvalsSheetIsOpen: ({ context }) => !!context.approvalsSheet,
  // Once per press, and only for a rule on screen.
  canRemoveApprovalRule: ({ context, event }) =>
    !!context.approvalsSheet &&
    !context.approvalsSheet.removing.includes(event.data.ruleId) &&
    (context.approvals?.rules ?? []).some((r) => r.ruleId === event.data.ruleId),

  canSendPanelRow: ({ context, event }) =>
    event.data.text.trim() !== "" &&
    context.composerMode._tag !== "AwaitingSecret",

  // Only to a thread the client knows: its card has to show the message.
  canSubmitThreadDraft: ({ context }) => {
    const sheet = context.threadSheet;
    return (
      !!sheet &&
      sheet.draft.trim() !== "" &&
      (context.threads ?? []).some((c) => c.id === sheet.threadId)
    );
  },
};

export const inputs: AppInputs<Actors> = {
  serverEventsInput: ({ context }) => ({
    lastMessageId: context.lastMessageId,
  }),
};
