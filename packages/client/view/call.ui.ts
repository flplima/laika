/**
 * The voice call's view, written once over `UiBuilder` like `chat.ui.ts`:
 *
 * - the Call button is a `fab`, a round floating button with a phone,
 *   and the choice of mode is `threadNote`s and a `questionOptionsBar`
 *   above the footer;
 * - a call in progress is the call screen (`callScreen`), over the chat: the
 *   title, the time left and the phase on top, the dot figure in the middle
 *   (`call-figure.shapes.ts`), Laika's words and tools rising from the
 *   bottom, then the controls. Its chevron minimizes it to a pill above the
 *   composer (`callPill`); the pill opens it again.
 *
 * `viewCall` returns the pieces; `viewChat` places them on its screen.
 */

import { formatCallTime } from "../client-core/call-card";
import { CallMessage, type CallModel } from "./call.model";
import { figureModeOf, type FigureMode } from "./call-figure.shapes";
import type { CallChrome, UiBuilder } from "./chat.ui";

/** From here on the time left is shown as a warning. */
export const TIME_WARNING_SEC = 90;
/** A long turn shows its end: that is the part being said. */
const MAX_LINE_CHARS = 280;

/** One line of the rising transcript. */
export interface CallScreenLine {
  readonly key: string;
  readonly kind: "said" | "tool";
  readonly text: string;
}

/** A round button at the bottom of the call screen. */
export interface CallControl<Msg> {
  /** Which one, so a binding can pick its icon. */
  readonly kind: "mute" | "unmute" | "extend" | "end" | "dismiss";
  readonly label: string;
  readonly onSelect: Msg;
}

export interface CallScreenProps<Msg> {
  readonly title: string;
  /** The time left, `4:12`; null before the server's first `timer`. */
  readonly time: string | null;
  /** Under `TIME_WARNING_SEC`: the time is shown as a warning. */
  readonly timeWarning: boolean;
  /** `connecting…`, the phase, `muted`, `🔖 2`, joined by ` · `. */
  readonly details: string;
  /** Reconnecting or failed: the details are a warning. */
  readonly detailsWarning: boolean;
  readonly figure: FigureMode;
  /** The server's last `error`, said under the header. */
  readonly notice: string | null;
  /** Why the call failed: the screen says it, and offers Dismiss. */
  readonly failure: string | null;
  /** Laika's words and its tools, oldest first, newest at the bottom. */
  readonly lines: ReadonlyArray<CallScreenLine>;
  readonly controls: ReadonlyArray<CallControl<Msg>>;
  /** The chevron; null when there is nothing to go back to (failed). */
  readonly onMinimize: Msg | null;
}

export interface CallPillProps<Msg> {
  /** `📞 Weekly review · 4:12`. */
  readonly text: string;
  readonly warning: boolean;
  readonly onOpen: Msg;
}

/** The chat's builder, plus the two pieces only a call has. */
export interface CallUiBuilder<Node> extends UiBuilder<Node, CallMessage> {
  readonly callScreen: (props: CallScreenProps<CallMessage>) => Node;
  readonly callPill: (props: CallPillProps<CallMessage>) => Node;
}

/** `todoist__complete_task` → `todoist · complete task`. */
export const toolLabel = (name: string): string => {
  const [head, ...rest] = name.split("__");
  const words = (s: string) => s.replace(/[_-]+/g, " ").trim();
  return rest.length > 0
    ? `${words(head ?? "")} · ${words(rest.join(" "))}`
    : words(name);
};

const screenLines = (model: CallModel): ReadonlyArray<CallScreenLine> =>
  model.lines.flatMap((line): ReadonlyArray<CallScreenLine> => {
    if (line.kind === "tool") {
      const mark =
        line.status === "running"
          ? "…"
          : line.status === "done"
            ? " ✓"
            : line.status === "failed"
              ? " ✗"
              : "";
      return [{ key: line.key, kind: "tool", text: `${toolLabel(line.name)}${mark}` }];
    }
    const text = line.text.trim();
    if (!text) return [];
    return [
      {
        key: line.key,
        kind: "said",
        text:
          text.length > MAX_LINE_CHARS ? `…${text.slice(-MAX_LINE_CHARS)}` : text,
      },
    ];
  });

/** The title of the phase the call is in; null for a mode without phases. */
const phaseTitle = (model: CallModel): string | null =>
  model.mode?.phases?.find((p) => p.id === model.phase)?.title ?? null;

/** What the call is doing, in a word: null while it simply goes on. */
const statusWord = (model: CallModel): string | null => {
  switch (model.status) {
    case "connecting":
      return "connecting…";
    case "ending":
      return "ending…";
    case "reconnecting":
      return "Reconnecting…";
    case "failed":
      return "failed";
    default:
      return null;
  }
};

/** Under the title: `Reconnecting… · Opening · muted · 🔖 2`. */
const details = (model: CallModel): string =>
  [
    statusWord(model),
    model.status === "live" || model.status === "reconnecting"
      ? phaseTitle(model)
      : null,
    model.status === "live" && model.muted ? "muted" : null,
    model.bookmarks > 0 ? `🔖 ${model.bookmarks}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

const timeLeft = (model: CallModel): string | null =>
  model.remainingSec === null ||
  model.status === "connecting" ||
  model.status === "failed"
    ? null
    : formatCallTime(model.remainingSec);

const viewButton = <Node>(
  model: CallModel,
  ui: UiBuilder<Node, CallMessage>,
): Node | null => {
  const [first, ...others] = model.modes;
  if (model.status !== "idle" || !first) return null;
  // One mode: the tap starts it. Several: it opens the choice.
  return ui.fab({
    id: "call-button",
    icon: "phone",
    label: "Call",
    expanded: model.pickerOpen,
    onTap:
      others.length > 0
        ? CallMessage.ToggledCallPicker()
        : CallMessage.SelectedCallMode({ modeId: first.id }),
  });
};

const viewBar = <Node>(
  model: CallModel,
  ui: UiBuilder<Node, CallMessage>,
): ReadonlyArray<Node> => {
  if (model.status !== "idle" || !model.pickerOpen || model.modes.length === 0)
    return [];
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
};

const controlsOf = (model: CallModel): ReadonlyArray<CallControl<CallMessage>> => {
  if (model.status === "failed") {
    return [
      {
        kind: "dismiss",
        label: "Dismiss",
        onSelect: CallMessage.DismissedCallFailure(),
      },
    ];
  }
  const end: CallControl<CallMessage> = {
    kind: "end",
    label: "End",
    onSelect: CallMessage.ClickedEndCall(),
  };
  if (model.status !== "live") return [end];
  return [
    model.muted
      ? {
          kind: "unmute",
          label: "Unmute",
          onSelect: CallMessage.ToggledCallMute(),
        }
      : { kind: "mute", label: "Mute", onSelect: CallMessage.ToggledCallMute() },
    ...(model.mode && model.mode.maxExtendSec > 0
      ? [
          {
            kind: "extend" as const,
            label: "More time",
            onSelect: CallMessage.ClickedExtendCall(),
          },
        ]
      : []),
    end,
  ];
};

/** Whether the time left is a warning now. */
const runningOut = (model: CallModel): boolean =>
  model.status === "live" &&
  model.remainingSec !== null &&
  model.remainingSec <= TIME_WARNING_SEC;

/** The call screen, while a call is on (or failed) and not minimized. */
const viewScreen = <Node>(
  model: CallModel,
  ui: CallUiBuilder<Node>,
): Node | null => {
  if (model.status === "idle") return null;
  if (model.minimized && model.status !== "failed") return null;
  const failed = model.status === "failed";
  return ui.callScreen({
    title: model.mode?.title ?? "Call",
    time: timeLeft(model),
    timeWarning: runningOut(model),
    details: details(model),
    detailsWarning: failed || model.status === "reconnecting",
    figure: figureModeOf(model.status, model.voice),
    notice: failed ? null : model.notice,
    failure: failed ? (model.failure ?? "The call failed.") : null,
    lines: failed ? [] : screenLines(model),
    controls: controlsOf(model),
    onMinimize: failed ? null : CallMessage.MinimizedCall(),
  });
};

/** A call is on and its screen is minimized to the pill. */
const isMinimized = (model: CallModel): boolean =>
  model.minimized && model.status !== "idle" && model.status !== "failed";

/** The pill above the composer, while the screen is minimized. */
const viewPill = <Node>(
  model: CallModel,
  ui: CallUiBuilder<Node>,
): Node | null => {
  if (!isMinimized(model)) return null;
  return ui.callPill({
    text: [
      `📞 ${model.mode?.title ?? "Call"}`,
      statusWord(model) ?? timeLeft(model),
    ]
      .filter(Boolean)
      .join(" · "),
    warning: runningOut(model) || model.status === "reconnecting",
    onOpen: CallMessage.RestoredCall(),
  });
};

/**
 * The Call button, the choice of mode, the call screen and its pill, for
 * `viewChat` to place.
 */
export const viewCall = <Node>(
  model: CallModel,
  ui: CallUiBuilder<Node>,
): CallChrome<Node> => ({
  button: viewButton(model, ui),
  bar: viewBar(model, ui),
  screen: viewScreen(model, ui),
  pill: viewPill(model, ui),
  restore: isMinimized(model) ? CallMessage.RestoredCall() : null,
  busy: model.status !== "idle",
});
