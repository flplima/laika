/**
 * The app machine's events and the UI's Messages, one for one.
 *
 * A UI Message (what the view emits) is `{ _tag, ...fields }`; its
 * machine event is `{ type, data: fields }`. `MESSAGE_EVENT_TYPES` pairs the
 * two names, and `messageToAppEvent` is the one mapping both clients send
 * their UI Messages through. The server stream is translated here too
 * (`translateServerEvent`). Pure: no I/O, no renderer.
 */

import type { Message as LegacyMessage } from "../message";
import type { ServerEvent } from "../services/server-events.service";
import { toChatMessage } from "../services/local-database.service";
import type { AppEventType, AppInternalEventType } from "./app.machine";
import type { Events } from "./app.types";

/** Every view Message tag, and the machine event it is. */
export const MESSAGE_EVENT_TYPES = {
  SucceededLoadMessages: "MESSAGES_LOADED",
  FailedLoadMessages: "MESSAGES_LOAD_FAILED",
  SavedMessageOnDatabase: "MESSAGE_SAVED_ON_DATABASE",
  RequestedLoadOlderMessages: "OLDER_MESSAGES_REQUESTED",
  SucceededLoadOlderMessages: "OLDER_MESSAGES_LOADED",
  RequestedResetDatabase: "RESET_DATABASE",
  CompletedResetDatabase: "DATABASE_RESET_COMPLETED",
  ConnectedServerStream: "SERVER_CONNECTION_ESTABLISHED",
  LostServerStream: "SERVER_CONNECTION_LOST",
  TimedOutServerConnect: "CONNECT_TIMEOUT",
  TickedReconnect: "RECONNECT",
  ForegroundedApp: "APP_FOREGROUNDED",
  BackgroundedApp: "APP_BACKGROUNDED",
  OccurredError: "ERROR_OCCURRED",
  StartedServerReplay: "SERVER_REPLAY_STARTED",
  InitializedClientFromServer: "SERVER_INITIALIZED_CLIENT",
  ReceivedMessageFromServer: "MESSAGE_RECEIVED_FROM_SERVER",
  UpdatedAiThinking: "AI_THINKING",
  UpdatedAiStreaming: "AI_STREAMING",
  ReceivedThreadEvent: "THREAD_EVENT_RECEIVED",
  SelectedMessageAction: "MESSAGE_ACTION_SELECTED",
  SucceededPostMessage: "MESSAGE_POSTED",
  SucceededPostCancellation: "CANCELLATION_POSTED",
  SucceededPostThreadCancel: "THREAD_CANCEL_POSTED",
  SucceededPostFollowupCancel: "FOLLOWUP_CANCEL_POSTED",
  SucceededPostThreadMessage: "THREAD_MESSAGE_POSTED",
  ChangedDraft: "DRAFT_CHANGED",
  ReceivedClassifyResult: "DRAFT_CLASSIFIED",
  SelectedIntentCandidate: "INTENT_CANDIDATE_SELECTED",
  ToggledIntentRail: "INTENT_RAIL_TOGGLED",
  SubmittedDraft: "DRAFT_SUBMITTED",
  TappedQuestionOption: "QUESTION_OPTION_TAPPED",
  TappedUnavailableCall: "CALL_INVITE_UNAVAILABLE",
  PressedCardButton: "CARD_BUTTON_PRESSED",
  SubmittedCardInput: "CARD_INPUT_SUBMITTED",
  DismissedQuestion: "CANCEL_PENDING_QUESTION",
  ClickedCancelThread: "CANCEL_THREAD",
  ClickedCancelFollowup: "CANCEL_FOLLOWUP",
  OpenedThreadSheet: "THREAD_SHEET_OPENED",
  ClosedThreadSheet: "THREAD_SHEET_CLOSED",
  FocusedComposer: "COMPOSER_FOCUSED",
  BlurredComposer: "COMPOSER_BLURRED",
  OpenedSidebar: "SIDEBAR_OPENED",
  ClosedSidebar: "SIDEBAR_CLOSED",
  TappedSidebarPanelRow: "SIDEBAR_PANEL_ROW_TAPPED",
  OpenedApprovalsSheet: "APPROVALS_SHEET_OPENED",
  ClosedApprovalsSheet: "APPROVALS_SHEET_CLOSED",
  ResizedApprovalsSheet: "APPROVALS_SHEET_RESIZED",
  PressedRemoveApprovalRule: "APPROVAL_RULE_REMOVE_PRESSED",
  PressedAdd: "ADD_PRESSED",
  PressedVoice: "VOICE_PRESSED",
  ReleasedVoice: "VOICE_RELEASED",
  CancelledVoice: "VOICE_CANCELLED",
  RetriedVoiceMessage: "VOICE_RETRIED",
  ResizedThreadSheet: "THREAD_SHEET_RESIZED",
  ChangedThreadDraft: "THREAD_DRAFT_CHANGED",
  SubmittedThreadDraft: "THREAD_DRAFT_SUBMITTED",
  ToggledThreadToolCall: "THREAD_TOOL_CALL_TOGGLED",
  OpenedAttachmentSheet: "ATTACHMENT_SHEET_OPENED",
  ClosedAttachmentSheet: "ATTACHMENT_SHEET_CLOSED",
  SucceededFetchAttachment: "ATTACHMENT_FETCHED",
  FailedFetchAttachment: "ATTACHMENT_FETCH_FAILED",
} as const satisfies Record<string, AppEventType | AppInternalEventType>;

export type MessageTag = keyof typeof MESSAGE_EVENT_TYPES;

/** A view Message's shape, without importing the view. */
export interface TaggedMessage {
  readonly _tag: string;
  readonly [field: string]: unknown;
}

/** A view Message as the machine event it is. */
export const messageToAppEvent = (
  message: TaggedMessage,
): { readonly type: string; readonly data: Record<string, unknown> } => {
  const { _tag, ...data } = message;
  const type = MESSAGE_EVENT_TYPES[_tag as MessageTag];
  if (type === undefined) {
    throw new Error(`No app machine event for view message "${_tag}"`);
  }
  return { type, data };
};

/** The events the server stream turns into. */
export type ServerStreamEvent = Events[
  | "SERVER_CONNECTION_ESTABLISHED"
  | "SERVER_CONNECTION_LOST"
  | "SERVER_REPLAY_STARTED"
  | "SERVER_INITIALIZED_CLIENT"
  | "MESSAGE_RECEIVED_FROM_SERVER"
  | "AI_THINKING"
  | "AI_STREAMING"
  | "THREAD_EVENT_RECEIVED"
  | "MESSAGE_ACTION_SELECTED"
  | "APPROVALS_CHANGED"];

/**
 * One server event as the machine event it means, or null for events the
 * chat ignores. Missing or malformed fields get defaults.
 */
export const translateServerEvent = (
  serverEvent: ServerEvent,
): ServerStreamEvent | null => {
  const event = serverEvent as {
    readonly type: string;
    readonly id?: string;
    readonly causationId?: string | null;
    readonly data?: Record<string, any>;
  };
  switch (event.type) {
    case "SERVER_CONNECTION_ESTABLISHED":
      return { type: "SERVER_CONNECTION_ESTABLISHED", data: {} };
    case "SERVER_CONNECTION_LOST":
      return { type: "SERVER_CONNECTION_LOST", data: { reason: "connection lost" } };
    case "SERVER_REPLAY_STARTED":
      return {
        type: "SERVER_REPLAY_STARTED",
        data: { total: Number(event.data?.total) || 0 },
      };
    case "SERVER_INITIALIZED_CLIENT":
      return {
        type: "SERVER_INITIALIZED_CLIENT",
        data: {
          serverTimestamp: Number(event.data?.serverTimestamp) || Date.now(),
        },
      };
    case "MESSAGE_RECEIVED_FROM_SERVER": {
      const rawMsg = event.data?.message as LegacyMessage | undefined;
      if (!rawMsg) return null;
      return {
        type: "MESSAGE_RECEIVED_FROM_SERVER",
        data: {
          message: toChatMessage(rawMsg),
          causationId: event.causationId ?? event.id ?? "",
        },
      };
    }
    case "AI_THINKING":
      return {
        type: "AI_THINKING",
        data: {
          thinking:
            typeof event.data?.thinking === "string" ? event.data.thinking : null,
        },
      };
    case "AI_STREAMING":
      return {
        type: "AI_STREAMING",
        data: { text: typeof event.data?.text === "string" ? event.data.text : "" },
      };
    case "THREAD_EVENT_RECEIVED":
      return {
        type: "THREAD_EVENT_RECEIVED",
        data: {
          eventId: String(event.data?.eventId ?? ""),
          eventType: String(event.data?.eventType ?? ""),
          timestamp: Number(event.data?.timestamp) || Date.now(),
          data: event.data?.data ?? null,
        },
      };
    case "APPROVALS_CHANGED":
      return { type: "APPROVALS_CHANGED", data: {} };
    case "MESSAGE_ACTION_SELECTED":
      return {
        type: "MESSAGE_ACTION_SELECTED",
        data: {
          messageId: String(event.data?.messageId ?? ""),
          selected:
            typeof event.data?.selected === "string" ? event.data.selected : null,
          ...(typeof event.data?.text === "string" && event.data.text
            ? { text: event.data.text }
            : {}),
        },
      };
    default:
      return null;
  }
};
