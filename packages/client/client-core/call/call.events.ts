/**
 * The call machine's events and where they come from: the view's Msgs
 * (`messageToCallEvent`) and the server's frames (`frameToCallEvent`). Pure.
 */

import type { TaggedMessage } from "../app/app.events";
import type { CallSessionFrame } from "../services/call-audio.service";
import type { CallEvent, CallEventType } from "./call.machine";
import type {
  CallModel,
  CallStatus,
  CallVoice,
  Context,
} from "./call.types";

/** Every call Msg the view emits, and the machine event it is. */
export const CALL_MESSAGE_EVENT_TYPES = {
  ToggledCallPicker: "PICKER_TOGGLED",
  SelectedCallMode: "MODE_SELECTED",
  AnsweredCallInvite: "INVITE_ANSWERED",
  ToggledCallMute: "MUTE_TOGGLED",
  ClickedExtendCall: "EXTEND_REQUESTED",
  ClickedEndCall: "END_REQUESTED",
  DismissedCallFailure: "FAILURE_DISMISSED",
  MinimizedCall: "CALL_MINIMIZED",
  RestoredCall: "CALL_RESTORED",
} as const satisfies Record<string, CallEventType>;

/** A view Msg as the machine event it is. */
export const messageToCallEvent = (
  message: TaggedMessage,
): { readonly type: string; readonly data: Record<string, unknown> } => {
  const { _tag, ...data } = message;
  const type =
    CALL_MESSAGE_EVENT_TYPES[_tag as keyof typeof CALL_MESSAGE_EVENT_TYPES];
  if (type === undefined) {
    throw new Error(`No call machine event for view message "${_tag}"`);
  }
  return { type, data };
};

/**
 * A frame of the session as a machine event, or null for one this client does
 * not know. `started` also carries the resume token: it is a credential only
 * the audio service needs, so it stays out of the machine (and with it out of
 * the view model and any recording).
 */
export const frameToCallEvent = (frame: CallSessionFrame): CallEvent | null => {
  switch (frame.type) {
    case "started":
      return {
        type: "CALL_STARTED",
        data: {
          callId: frame.callId,
          mode: frame.mode,
          limitSec: frame.limitSec,
        },
      };
    case "timer":
      return {
        type: "TIMER_TICKED",
        data: {
          remainingSec: frame.remainingSec,
          limitSec: frame.limitSec,
          phase: frame.phase,
        },
      };
    case "reconnecting":
      return { type: "CALL_DROPPED", data: {} };
    case "resumed":
      return {
        type: "CALL_RESUMED",
        data: {
          remainingSec: frame.remainingSec,
          limitSec: frame.limitSec,
          phase: frame.phase,
        },
      };
    case "transcript":
      return {
        type: "TRANSCRIPT_RECEIVED",
        data: {
          speaker: frame.speaker,
          text: frame.text,
          final: frame.final,
          atSec: frame.atSec,
        },
      };
    case "interrupted":
      return { type: "INTERRUPTED", data: {} };
    case "tool":
      return {
        type: "TOOL_CHANGED",
        data: { id: frame.id, name: frame.name, status: frame.status },
      };
    case "bookmark":
      return { type: "BOOKMARK_ADDED", data: {} };
    case "ended":
      return {
        type: "CALL_ENDED",
        data: { reason: frame.reason, message: frame.message || null },
      };
    case "error":
      return { type: "NOTICE_RECEIVED", data: { message: frame.message } };
    case "playback":
      return { type: "PLAYBACK_CHANGED", data: { playing: frame.playing } };
    default:
      return null;
  }
};

const statusOf = (value: unknown): CallStatus => {
  const leaf =
    value !== null && typeof value === "object"
      ? (value as { readonly inCall?: unknown }).inCall
      : value;
  switch (leaf) {
    case "idle":
    case "connecting":
    case "live":
    case "reconnecting":
    case "ending":
    case "failed":
      return leaf;
    default:
      throw new Error(`Unknown call machine state ${JSON.stringify(value)}`);
  }
};

/** A tool running wins over audio playing: Laika is busy, not talking. */
export const voiceOf = (context: Context): CallVoice =>
  context.tools.length > 0
    ? "thinking"
    : context.assistantSpeaking
      ? "speaking"
      : "listening";

/** The actor's snapshot as what the view draws. */
export const toCallModel = (snapshot: {
  readonly value: unknown;
  readonly context: Context;
}): CallModel => ({
  ...snapshot.context,
  status: statusOf(snapshot.value),
  voice: voiceOf(snapshot.context),
});
