/**
 * The voice call's view, written once over `UiBuilder` like `chat.ui.ts` and
 * from the node kinds the chat already has, so a binding that draws the chat
 * draws a call too:
 *
 * - the Call button is a `threadStep` with one row (a labelled button that
 *   knows if what it opens is open);
 * - the call bar is `threadNote` lines, a `thinkingIndicator` while a tool
 *   runs, and a `questionOptionsBar` for the buttons.
 *
 * `viewCall` returns the pieces; `viewChat` places them on its screen.
 */

import { formatCallTime } from "../client-core/call-card";
import { CallMessage, type CallModel, type CallTurn } from "./call.model";
import type { CallChrome, UiBuilder } from "./chat.ui";

/** From here on the time left is shown as a warning. */
export const TIME_WARNING_SEC = 90;
/** A long turn shows its end: that is the part being said. */
const MAX_LINE_CHARS = 160;

const turnLine = (turn: CallTurn): string => {
  const text = turn.text.trim();
  const shown =
    text.length > MAX_LINE_CHARS ? `…${text.slice(-MAX_LINE_CHARS)}` : text;
  return `${turn.speaker === "user" ? "You" : "Laika"}: ${shown}`;
};

/** The title of the phase the call is in; null for a mode without phases. */
const phaseTitle = (model: CallModel): string | null =>
  model.mode?.phases?.find((p) => p.id === model.phase)?.title ?? null;

/** `Weekly review · 8:32 · Opening · 🔖 2`. */
const headline = (model: CallModel): string =>
  [
    model.mode?.title ?? "Call",
    ...(model.status === "connecting"
      ? ["connecting…"]
      : model.status === "ending"
        ? ["ending…"]
        : [
            model.status === "reconnecting" ? "Reconnecting…" : null,
            model.remainingSec === null
              ? null
              : formatCallTime(model.remainingSec),
            phaseTitle(model),
            model.muted ? "muted" : null,
          ]),
    model.bookmarks > 0 ? `🔖 ${model.bookmarks}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

const viewButton = <Node>(
  model: CallModel,
  ui: UiBuilder<Node, CallMessage>,
): Node | null => {
  const [first, ...others] = model.modes;
  if (model.status !== "idle" || !first) return null;
  return ui.threadStep({
    id: "call-button",
    text: null,
    toolCalls: [
      {
        key: "call",
        label: "📞 Call",
        failed: false,
        open: model.pickerOpen,
        detail: null,
        onToggle:
          others.length > 0
            ? CallMessage.ToggledCallPicker()
            : CallMessage.SelectedCallMode({ modeId: first.id }),
      },
    ],
  });
};

const viewBar = <Node>(
  model: CallModel,
  ui: UiBuilder<Node, CallMessage>,
): ReadonlyArray<Node> => {
  const title = model.mode?.title ?? "Call";
  if (model.status === "idle") {
    if (!model.pickerOpen || model.modes.length === 0) return [];
    return [
      ui.threadNote({ text: "Which call?", role: "system" }),
      ui.questionOptionsBar({
        messageId: "call-picker",
        prompt: "Which call?",
        options: model.modes.map((mode) => ({
          label: mode.title,
          onSelect: CallMessage.SelectedCallMode({ modeId: mode.id }),
        })),
        dismissText: "Cancel",
        onDismiss: CallMessage.ToggledCallPicker(),
      }),
    ];
  }
  if (model.status === "failed") {
    return [
      ui.threadNote({
        text: `${title} · ${model.failure ?? "The call failed."}`,
        role: "system",
        tone: "warning",
      }),
      ui.questionOptionsBar({
        messageId: "call-failed",
        prompt: `${title} failed`,
        options: [],
        dismissText: "Dismiss",
        onDismiss: CallMessage.DismissedCallFailure(),
      }),
    ];
  }

  const live = model.status === "live";
  const lastTurn = model.turns.at(-1);
  const reconnecting = model.status === "reconnecting";
  const runningOut =
    live &&
    model.remainingSec !== null &&
    model.remainingSec <= TIME_WARNING_SEC;
  return [
    ui.threadNote({
      text: headline(model),
      role: "system",
      ...(runningOut || reconnecting ? { tone: "warning" as const } : {}),
    }),
    ...(model.notice
      ? [
          ui.threadNote({
            text: model.notice,
            role: "system",
            tone: "warning",
          }),
        ]
      : []),
    ...(lastTurn
      ? [ui.threadNote({ text: turnLine(lastTurn), role: lastTurn.speaker })]
      : []),
    ...(model.tools.length > 0
      ? [
          ui.thinkingIndicator({
            text: `using ${model.tools.map((t) => t.name).join(", ")}…`,
          }),
        ]
      : []),
    ui.questionOptionsBar({
      messageId: "call-controls",
      prompt: `Call: ${title}`,
      options: live
        ? [
            {
              label: model.muted ? "Unmute" : "Mute",
              onSelect: CallMessage.ToggledCallMute(),
            },
            ...(model.mode && model.mode.maxExtendSec > 0
              ? [
                  {
                    label: "More time",
                    onSelect: CallMessage.ClickedExtendCall(),
                  },
                ]
              : []),
          ]
        : [],
      dismissText: "End",
      onDismiss: CallMessage.ClickedEndCall(),
    }),
  ];
};

/** The Call button and the call bar, for `viewChat` to place. */
export const viewCall = <Node>(
  model: CallModel,
  ui: UiBuilder<Node, CallMessage>,
): CallChrome<Node> => ({
  button: viewButton(model, ui),
  bar: viewBar(model, ui),
});
