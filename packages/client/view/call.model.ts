/**
 * What the call view draws and the Msgs it emits. The Model is the call
 * machine's (`client-core/call/call.types.ts`); every Msg is one of its
 * events (`CALL_MESSAGE_EVENT_TYPES`).
 */

import { Schema } from "effect";
import { taggedUnion } from "./chat.model";

export type {
  CallLine,
  CallModel,
  CallTurn,
  CallVoice,
} from "../client-core/call/call.types";

export const CallMessage = taggedUnion({
  /** The Call button with several modes, and the ✕ of the choice it opens. */
  ToggledCallPicker: {},
  /** Start a call. */
  SelectedCallMode: { modeId: Schema.String },
  /** The answer of a call invitation in the chat (sent by the host seam). */
  AnsweredCallInvite: { modeId: Schema.String, title: Schema.String },
  ToggledCallMute: {},
  ClickedExtendCall: {},
  ClickedEndCall: {},
  DismissedCallFailure: {},
  /** The call screen's chevron: back to the chat; the call goes on. */
  MinimizedCall: {},
  /** The pill above the composer: the call screen again. */
  RestoredCall: {},
});
export type CallMessage = typeof CallMessage.Type;
