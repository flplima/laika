/**
 * The call screen and its pill as `IosNativeNode`s: the two pieces
 * `CallUiBuilder` adds to the chat's builder (`chat.ios-binding.ts`). The
 * iOS and macOS apps draw them in `ios/LaikaIOS/CallScreenView.swift`; the
 * figure's motion and the voice levels are Swift's own.
 */

import type { CallMessage } from "./call.model";
import type { CallUiBuilder } from "./call.ui";
import type { IosNativeNode } from "./chat.ios-nodes.schema";

type CallPieces = Pick<CallUiBuilder<IosNativeNode>, "callScreen" | "callPill">;

export const makeIosCallPieces = (
  registerTap: (msg: CallMessage) => number,
): CallPieces => ({
  callScreen: (props) => ({
    _tag: "CallScreen",
    title: props.title,
    time: props.time,
    timeWarning: props.timeWarning,
    details: props.details,
    detailsWarning: props.detailsWarning,
    figure: props.figure,
    notice: props.notice,
    failure: props.failure,
    lines: props.lines.map((line) => ({
      key: line.key,
      kind: line.kind,
      text: line.text,
    })),
    controls: props.controls.map((control) => ({
      kind: control.kind,
      label: control.label,
      onSelectHandlerId: registerTap(control.onSelect),
    })),
    onMinimizeHandlerId: props.onMinimize
      ? registerTap(props.onMinimize)
      : null,
  }),
  callPill: ({ text, warning, onOpen }) => ({
    _tag: "CallPill",
    text,
    warning,
    onOpenHandlerId: registerTap(onOpen),
  }),
});
