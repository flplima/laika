/**
 * The call screen and its pill as React elements: the two pieces
 * `CallUiBuilder` adds to the chat's builder (`chat.react-binding.ts`). Only
 * renders; the figure's canvas animates itself (`react/call-figure.canvas.ts`).
 */

import { createElement as el, type ReactNode } from "react";
import type { CallLevels } from "../client-core/call-machine";
import { CallFigure } from "../react/call-figure.canvas";
import type { CallMessage } from "./call.model";
import type { CallControl, CallUiBuilder } from "./call.ui";

type CallPieces = Pick<CallUiBuilder<ReactNode>, "callScreen" | "callPill">;

/** Stroke icons, 24×24, as the design draws them. */
const ICONS: Record<CallControl<CallMessage>["kind"] | "minimize", string> = {
  minimize: "M6 9l6 6 6-6",
  mute: "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3",
  unmute:
    "M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16",
  extend: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16zM12 8v4l3 2",
  end: "M6 6l12 12M18 6L6 18",
  dismiss: "M6 6l12 12M18 6L6 18",
};

const icon = (path: string): ReactNode =>
  el(
    "svg",
    {
      viewBox: "0 0 24 24",
      width: 18,
      height: 18,
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 2,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
    },
    el("path", { d: path }),
  );

export const makeReactCallPieces = (
  dispatch: (message: CallMessage) => void,
  levels: () => CallLevels,
): CallPieces => ({
  callScreen: ({
    title,
    time,
    timeWarning,
    details,
    detailsWarning,
    figure,
    notice,
    failure,
    lines,
    controls,
    onMinimize,
  }) =>
    el(
      "section",
      {
        className: `call-screen call-screen--${figure}`,
        "aria-label": "Voice call",
      },
      el(
        "header",
        { className: "call-screen__top" },
        onMinimize
          ? el(
              "button",
              {
                type: "button",
                className: "call-screen__minimize",
                "aria-label": "Minimize call",
                onClick: () => dispatch(onMinimize),
              },
              icon(ICONS.minimize),
            )
          : el("span", { className: "call-screen__minimize" }),
        el(
          "div",
          { className: "call-screen__heading" },
          el("h2", { className: "call-screen__title" }, title),
          details
            ? el(
                "p",
                {
                  className: `call-screen__details${detailsWarning ? " call-screen__details--warning" : ""}`,
                },
                details,
              )
            : null,
        ),
        el(
          "span",
          {
            className: `call-screen__time${timeWarning ? " call-screen__time--warning" : ""}`,
            "aria-label": time ? `${time} left` : undefined,
          },
          time ?? "",
        ),
      ),
      el(
        "div",
        { className: "call-screen__stage" },
        el(CallFigure, { mode: figure, levels }),
        el(
          "div",
          { className: "call-screen__said", role: "log", "aria-live": "polite" },
          el(
            "div",
            { className: "call-screen__lines" },
            ...lines.map((line) =>
              el(
                "p",
                {
                  key: line.key,
                  className: `call-screen__line call-screen__line--${line.kind}`,
                },
                line.text,
              ),
            ),
          ),
        ),
      ),
      notice || failure
        ? el(
            "p",
            {
              className: `call-screen__notice${failure ? " call-screen__notice--failure" : ""}`,
              role: failure ? "alert" : undefined,
            },
            failure ?? notice,
          )
        : null,
      el(
        "div",
        { className: "call-screen__controls" },
        ...controls.map((control) =>
          el(
            "button",
            {
              key: control.kind,
              type: "button",
              className: `call-screen__control call-screen__control--${control.kind}`,
              "aria-label": control.label,
              onClick: () => dispatch(control.onSelect),
            },
            icon(ICONS[control.kind]),
            el("span", { className: "call-screen__control-label" }, control.label),
          ),
        ),
      ),
    ),

  callPill: ({ text, warning, onOpen }) =>
    el(
      "button",
      {
        type: "button",
        className: `call-pill${warning ? " call-pill--warning" : ""}`,
        "aria-label": `Open the call: ${text.replace(/^📞\s*/, "")}`,
        onClick: () => dispatch(onOpen),
      },
      text,
    ),
});
