/**
 * A live voice call as the server and the clients exchange it: one WebSocket
 * at `/api/call` (server: packages/server/http/routes/call.ts).
 *
 * Two kinds of frame travel on it:
 *  - binary: raw audio, PCM16 little-endian mono. Up (client → server) at
 *    `CALL_INPUT_SAMPLE_RATE`, down at `CALL_OUTPUT_SAMPLE_RATE`.
 *  - text: one JSON object, a `CallClientFrame` up or a `CallServerFrame` down.
 *
 * The server owns the clock, the transcript and the tools. A client captures
 * and plays audio, and renders what the server frames say.
 */
export const CALL_INPUT_SAMPLE_RATE = 16000;
export const CALL_OUTPUT_SAMPLE_RATE = 24000;

/** A kind of call a plugin registered, as `GET /api/call/modes` lists it. */
export interface CallModeView {
  /** `<plugin>__<mode>`: what `start` names. */
  readonly id: string;
  readonly plugin: string;
  readonly title: string;
  /** BCP-47: "en-US", "pt-BR". */
  readonly language: string;
  readonly durationSec: number;
  /** How far `extend` can push the limit in total; 0 when it cannot. */
  readonly maxExtendSec: number;
  /** The parts of the call, in order: `timer.phase` names one by its id. */
  readonly phases?: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export interface CallModesResponse {
  readonly modes: ReadonlyArray<CallModeView>;
}

/**
 * An invitation to a call, carried by the assistant message that makes it
 * (`MessageCreatedData.callInvite`). The message's `actions` are these labels,
 * in this order: `answer`, `snooze` when there is one, `decline`. A client
 * that can make calls starts one in `mode` when the user picks `answer`; the
 * server brings the invitation back later when they pick `snooze`.
 */
export interface CallInvite {
  /** `<plugin>__<mode>`: what the call's `start` names. */
  readonly mode: string;
  /** The mode's title, to draw the invitation without asking for the modes. */
  readonly title: string;
  readonly answer: string;
  /** Null when the invitation cannot be put off (any more). */
  readonly snooze: string | null;
  readonly decline: string;
}

/**
 * How long the server keeps a call whose socket went away, waiting for a
 * `resume`. The clock keeps running meanwhile. A client gives up after it too.
 */
export const CALL_RESUME_GRACE_SEC = 30;

/** Why a call ended. `dropped`: the client went away and never came back. */
export type CallEndReason = "user" | "timer" | "cap" | "error" | "dropped";

export type CallSpeaker = "user" | "assistant";

export type CallClientFrame =
  /** First frame of a new call. */
  | { readonly type: "start"; readonly mode: string }
  /**
   * First frame of a socket that takes a call back after a drop, within
   * `CALL_RESUME_GRACE_SEC`. The server answers `resumed`, or `ended` when the
   * call is gone or the token is wrong.
   */
  | { readonly type: "resume"; readonly callId: string; readonly token: string }
  /** The microphone was muted or unmuted: no audio frames come while muted. */
  | { readonly type: "mute"; readonly muted: boolean }
  /** Ask for more time. The server answers with the next `timer`. */
  | { readonly type: "extend" }
  | { readonly type: "end" };

export type CallServerFrame =
  | {
      readonly type: "started";
      readonly callId: string;
      /** Proves a later `resume` comes from the client that started the call. */
      readonly resumeToken: string;
      readonly mode: CallModeView;
      /** Epoch ms. */
      readonly startedAt: number;
      readonly limitSec: number;
    }
  /**
   * Answers `resume`: the call goes on, on this socket. The client kept its
   * own transcript; turns it missed while away are not sent again.
   */
  | {
      readonly type: "resumed";
      readonly callId: string;
      readonly elapsedSec: number;
      readonly remainingSec: number;
      readonly limitSec: number;
      readonly phase: string | null;
      /** What the server holds: the client sends `mute` again if it differs. */
      readonly muted: boolean;
    }
  /** Once a second. `phase` is the mode's current phase id, if it has phases. */
  | {
      readonly type: "timer";
      readonly elapsedSec: number;
      readonly remainingSec: number;
      readonly limitSec: number;
      readonly phase: string | null;
    }
  /** A turn as it grows (`final: false`) and once it is complete. */
  | {
      readonly type: "transcript";
      readonly speaker: CallSpeaker;
      readonly text: string;
      readonly final: boolean;
      readonly atSec: number;
    }
  /** The user spoke over the assistant: drop any audio not played yet. */
  | { readonly type: "interrupted" }
  | {
      readonly type: "tool";
      readonly id: string;
      readonly name: string;
      readonly status: "started" | "done" | "failed";
    }
  | { readonly type: "bookmark"; readonly category: string; readonly summary: string }
  /**
   * Last frame; the server closes the socket after it. `message` says why in
   * words a person can read, when the reason alone would not (`error`, a
   * `resume` that came too late).
   */
  | {
      readonly type: "ended";
      readonly reason: CallEndReason;
      readonly durationSec: number;
      readonly message?: string;
    }
  /** Something went wrong that does not end the call by itself. */
  | { readonly type: "error"; readonly message: string };

const CLIENT_FRAME_TYPES = new Set(["start", "resume", "mute", "extend", "end"]);

/** A text frame from a client, or null when it is not one. */
export function parseCallClientFrame(raw: string): CallClientFrame | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const frame = value as Record<string, unknown>;
  if (typeof frame.type !== "string" || !CLIENT_FRAME_TYPES.has(frame.type)) return null;
  if (frame.type === "start" && typeof frame.mode !== "string") return null;
  if (frame.type === "resume" && (typeof frame.callId !== "string" || typeof frame.token !== "string"))
    return null;
  if (frame.type === "mute" && typeof frame.muted !== "boolean") return null;
  return frame as unknown as CallClientFrame;
}
