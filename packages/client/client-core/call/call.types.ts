/**
 * The types ./call.machine.ts is checked against, and `CallModel`, what the
 * view draws: the context plus the machine's state as `status`.
 */

import type {
  CallEndReason,
  CallModeView,
  CallSpeaker,
} from "@laika/shared/call";

/** One turn of the conversation; `final: false` while it still grows. */
export interface CallTurn {
  readonly speaker: CallSpeaker;
  readonly text: string;
  readonly final: boolean;
  readonly atSec: number;
}

export interface CallTool {
  readonly id: string;
  readonly name: string;
}

/**
 * A line of the call screen's rising transcript: what Laika said (the user's
 * own words stay out of it), or a tool it used.
 */
export type CallLine =
  | {
      readonly kind: "said";
      readonly key: string;
      readonly text: string;
      /** False while the turn still grows: it updates in place. */
      readonly final: boolean;
    }
  | {
      readonly kind: "tool";
      readonly key: string;
      readonly name: string;
      /** `unknown`: the socket dropped while it ran, and its end was lost. */
      readonly status: "running" | "done" | "failed" | "unknown";
    };

/**
 * What the call is doing now, as the call screen's figure shows it:
 * `thinking` while a tool runs, `speaking` while Laika's audio plays,
 * `listening` otherwise.
 */
export type CallVoice = "listening" | "speaking" | "thinking";

export interface Context {
  /** The kinds of call the server offers; none, no Call button. */
  readonly modes: ReadonlyArray<CallModeView>;
  /** Choosing a mode, when there is more than one. */
  readonly pickerOpen: boolean;
  /** The mode of the call in progress (or of the one that failed). */
  readonly mode: CallModeView | null;
  readonly callId: string | null;
  /**
   * The server owns the clock: these are the last `timer` frame's, null until
   * the first one. The client never counts.
   */
  readonly remainingSec: number | null;
  readonly limitSec: number | null;
  readonly phase: string | null;
  readonly muted: boolean;
  /** The newest `MAX_TURNS` turns, oldest first. */
  readonly turns: ReadonlyArray<CallTurn>;
  /** Tools running now. */
  readonly tools: ReadonlyArray<CallTool>;
  readonly bookmarks: number;
  /** The newest `MAX_LINES` lines of the call screen, oldest first. */
  readonly lines: ReadonlyArray<CallLine>;
  /** How many `said` lines this call has had: the next one's key. */
  readonly lineSeq: number;
  /** Laika's audio is playing now (the driver says when it starts and stops). */
  readonly assistantSpeaking: boolean;
  /** The call screen is hidden: the call goes on behind a pill in the chat. */
  readonly minimized: boolean;
  /**
   * Something to say while the call lasts: the last `error` frame, or the
   * `message` it ended with.
   */
  readonly notice: string | null;
  /** Why the last call ended. */
  readonly endReason: CallEndReason | null;
  /** What the `failed` state shows. */
  readonly failure: string | null;
}

export type CallStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "ending"
  | "failed";

export type CallModel = Context & {
  readonly status: CallStatus;
  readonly voice: CallVoice;
};

export interface CallEventOf<T extends string, D = Record<string, never>> {
  readonly type: T;
  readonly data: D;
}

/** Every event the machine accepts from outside, keyed by its `type`. */
export interface Events {
  // The modes the server offers
  MODES_REQUESTED: CallEventOf<"MODES_REQUESTED">;
  MODES_LOADED: CallEventOf<
    "MODES_LOADED",
    { readonly modes: ReadonlyArray<CallModeView> }
  >;

  // What the user pressed
  PICKER_TOGGLED: CallEventOf<"PICKER_TOGGLED">;
  MODE_SELECTED: CallEventOf<"MODE_SELECTED", { readonly modeId: string }>;
  /** The answer of a call invitation was tapped: start a call in its mode. */
  INVITE_ANSWERED: CallEventOf<
    "INVITE_ANSWERED",
    { readonly modeId: string; readonly title: string }
  >;
  MUTE_TOGGLED: CallEventOf<"MUTE_TOGGLED">;
  EXTEND_REQUESTED: CallEventOf<"EXTEND_REQUESTED">;
  END_REQUESTED: CallEventOf<"END_REQUESTED">;
  FAILURE_DISMISSED: CallEventOf<"FAILURE_DISMISSED">;
  /** The call screen's chevron: back to the chat, the call goes on. */
  CALL_MINIMIZED: CallEventOf<"CALL_MINIMIZED">;
  /** The pill in the chat: the call screen again. */
  CALL_RESTORED: CallEventOf<"CALL_RESTORED">;

  // The server's frames
  CALL_STARTED: CallEventOf<
    "CALL_STARTED",
    {
      readonly callId: string;
      readonly mode: CallModeView;
      readonly limitSec: number;
    }
  >;
  TIMER_TICKED: CallEventOf<
    "TIMER_TICKED",
    {
      readonly remainingSec: number;
      readonly limitSec: number;
      readonly phase: string | null;
    }
  >;
  /** Back on a new socket after `CALL_DROPPED`, with the clock as it is now. */
  CALL_RESUMED: CallEventOf<
    "CALL_RESUMED",
    {
      readonly remainingSec: number;
      readonly limitSec: number;
      readonly phase: string | null;
    }
  >;
  TRANSCRIPT_RECEIVED: CallEventOf<"TRANSCRIPT_RECEIVED", CallTurn>;
  INTERRUPTED: CallEventOf<"INTERRUPTED">;
  TOOL_CHANGED: CallEventOf<
    "TOOL_CHANGED",
    {
      readonly id: string;
      readonly name: string;
      readonly status: "started" | "done" | "failed";
    }
  >;
  BOOKMARK_ADDED: CallEventOf<"BOOKMARK_ADDED">;
  NOTICE_RECEIVED: CallEventOf<
    "NOTICE_RECEIVED",
    { readonly message: string }
  >;
  CALL_ENDED: CallEventOf<
    "CALL_ENDED",
    { readonly reason: CallEndReason; readonly message: string | null }
  >;

  // The audio session itself
  /** Laika's audio started or stopped playing. */
  PLAYBACK_CHANGED: CallEventOf<
    "PLAYBACK_CHANGED",
    { readonly playing: boolean }
  >;
  /** The socket went away mid-call; the audio service is taking it back. */
  CALL_DROPPED: CallEventOf<"CALL_DROPPED">;
  /** Its stream ended: the socket is closed and the last audio played. */
  SESSION_CLOSED: CallEventOf<"SESSION_CLOSED">;
  /** No microphone, no server, no calls here, or a drop it gave up on. */
  SESSION_FAILED: CallEventOf<"SESSION_FAILED", { readonly reason: string }>;
}

/** The machine's own timer. */
export interface InternalEvents {
  END_TIMEOUT: CallEventOf<"END_TIMEOUT">;
}
