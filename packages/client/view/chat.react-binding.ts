/**
 * React binding of the `UiBuilder` contract (`UiBuilder<ReactNode, Message>`).
 *
 * Maps the UI-agnostic `UiBuilder` contract from `chat.ui.ts` to React
 * elements, with the DOM structure, classes, attributes and event wiring the
 * web CSS (`packages/client-web/src/index.css`, `design/tokens.css`) and the
 * web's DOM-level tests rely on. Markdown goes through the shared pure parser
 * (`@laika/client/client-core/markdown`).
 *
 * Plain `createElement` rather than JSX, so the file stays a `.ts` module
 * under the repo's `<domain>.<role>.ts` lint rules. Children are always
 * passed spread (never as one array), so only the lists that really are
 * keyed (bubbles, intent options) carry React keys.
 *
 * Pure: it builds elements and nothing else. Every handler hands its Msg to
 * `dispatch`, which the host (`packages/client/react/app.hooks.ts`) wires to
 * the XState app actor.
 */

import {
  createElement,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  parseMarkdown,
  type BlockNode,
  type InlineNode,
} from "../client-core/markdown";
import type { Message, Model } from "./chat.model";
import { viewChat, type UiBuilder } from "./chat.ui";

type Props = Record<string, unknown> | null;

const el = (
  tag: string,
  props: Props,
  ...children: ReadonlyArray<ReactNode>
): ReactNode => createElement(tag, props, ...children);

const renderInlineNodes = (
  nodes: ReadonlyArray<InlineNode>,
): ReadonlyArray<ReactNode> =>
  nodes.map((node): ReactNode => {
    switch (node.type) {
      case "text":
        return node.value;
      case "strong":
        return el("strong", null, ...renderInlineNodes(node.children));
      case "emphasis":
        return el("em", null, ...renderInlineNodes(node.children));
      case "delete":
        return el("del", null, ...renderInlineNodes(node.children));
      case "inlineCode":
        return el("code", { className: "md-inline-code" }, node.value);
      case "link":
        return el(
          "a",
          {
            className: "md-link",
            href: node.url,
            target: "_blank",
            rel: "noreferrer noopener",
          },
          ...renderInlineNodes(node.children),
        );
      case "break":
        return el("br", null);
    }
  });

const renderBlockNode = (node: BlockNode): ReactNode => {
  switch (node.type) {
    case "paragraph":
      return el(
        "p",
        { className: "md-para" },
        ...renderInlineNodes(node.children),
      );
    case "heading": {
      const level = Math.min(Math.max(node.depth, 1), 6);
      return el(
        `h${level}`,
        { className: `md-heading md-heading--h${level}` },
        ...renderInlineNodes(node.children),
      );
    }
    case "code":
      return el("pre", { className: "md-code" }, el("code", null, node.value));
    case "blockquote":
      return el(
        "blockquote",
        { className: "md-quote" },
        ...node.children.map(renderBlockNode),
      );
    case "list": {
      const items = node.items.map((item) =>
        el("li", { className: "md-list-item" }, ...item.map(renderBlockNode)),
      );
      return node.ordered
        ? el("ol", { className: "md-list", start: node.start }, ...items)
        : el("ul", { className: "md-list" }, ...items);
    }
    case "thematicBreak":
      return el("hr", { className: "md-rule" });
  }
};

const renderAssistantMarkdown = (content: string): ReactNode => {
  try {
    const blocks = parseMarkdown(content ?? "");
    return el("div", { className: "md" }, ...blocks.map(renderBlockNode));
  } catch {
    return el("span", null, content);
  }
};

/**
 * Thread cards pinned over the top of the chat. Fanned out they stack in a
 * column; piled up, the newest stays in front and up to two peek out behind
 * it (`--depth-1`, `--depth-2`; deeper ones hide), with a pill to fan out.
 * Cards behind the front one are hidden from assistive tech until fanned out.
 */
const threadStack = (
  cards: ReadonlyArray<ReactNode>,
  expanded: boolean,
  onToggle: (() => void) | null,
  toggleLabel: string | null,
): ReactNode =>
  el(
    "div",
    {
      className: `thread-stack thread-stack--${expanded ? "expanded" : "collapsed"}`,
    },
    el(
      "div",
      { className: "thread-stack__pile" },
      ...cards.map((card, depth) =>
        el(
          "div",
          {
            className: `thread-stack__item thread-stack__item--depth-${expanded ? 0 : Math.min(depth, 3)}`,
            ...(!expanded && depth > 0 ? { "aria-hidden": true } : {}),
          },
          card,
        ),
      ),
    ),
    onToggle && toggleLabel
      ? el(
          "button",
          {
            className: "thread-stack__toggle",
            type: "button",
            "aria-expanded": expanded,
            onClick: onToggle,
          },
          toggleLabel,
        )
      : null,
  );

const fileLink = (label: string): ReadonlyArray<ReactNode> => [
  el("span", { className: "msg-file-label" }, label),
  el("span", { className: "msg-file-chevron", "aria-hidden": true }, "▸"),
];

export const makeReactUiBuilder = (
  dispatch: (message: Message) => void,
): UiBuilder<ReactNode, Message> => {
  const on = (message: Message) => () => dispatch(message);

  return {
    screen: ({ connectionStatus, transcript, footer, modalSheet, serverLabel }) =>
      el(
        "div",
        {
          className: `chat chat--${connectionStatus}`,
          "data-connection": connectionStatus,
        },
        serverLabel
          ? el(
              "div",
              { className: "chat__server", title: "Server in use" },
              serverLabel,
            )
          : null,
        transcript,
        footer,
        modalSheet ?? null,
      ),

    transcript: ({
      replayNotice,
      emptyNotice,
      bubbles,
      threadCards,
      threadStackExpanded,
      onToggleThreadStack,
      threadStackToggleLabel,
      thinkingIndicator,
    }) =>
      el(
        "div",
        { className: "chat__body" },
        el(
          "div",
          { className: "chat__scroll" },
          el(
            "div",
            { className: "chat__transcript", role: "log" },
            replayNotice,
            emptyNotice,
            ...bubbles,
            thinkingIndicator,
          ),
        ),
        el("div", {
          className: "chat__fade chat__fade--top",
          "aria-hidden": true,
        }),
        el("div", {
          className: "chat__fade chat__fade--bottom",
          "aria-hidden": true,
        }),
        threadCards.length > 0
          ? threadStack(
              threadCards,
              threadStackExpanded,
              onToggleThreadStack ? on(onToggleThreadStack) : null,
              threadStackToggleLabel,
            )
          : null,
      ),

    replayNotice: ({ loaded, total }) =>
      el(
        "div",
        { className: "chat__notice", role: "status" },
        `catching up — ${loaded}/${total}`,
      ),

    emptyNotice: ({ text }) => el("p", { className: "chat__empty" }, text),

    bubble: ({
      id,
      role,
      content,
      isPending,
      isSecret,
      groupedWithPrev,
      groupedWithNext,
      attachments,
    }) => {
      const mine = role === "user";
      const rowClass = [
        "bubble-row",
        mine ? "bubble-row--mine" : "bubble-row--theirs",
        groupedWithPrev ? "bubble-row--grouped-prev" : "",
        groupedWithNext ? "bubble-row--grouped-next" : "",
      ]
        .filter(Boolean)
        .join(" ");
      const bubbleClasses = [
        "bubble",
        mine ? "bubble--mine" : "bubble--theirs",
        groupedWithPrev ? "bubble--grouped-prev" : "",
        groupedWithNext ? "bubble--grouped-next" : "",
        isPending ? "bubble--pending" : "",
        isSecret ? "bubble--secret" : "",
      ]
        .filter(Boolean)
        .join(" ");

      const attachmentNodes =
        attachments && attachments.length > 0
          ? el(
              "div",
              { className: "msg-attachments" },
              ...attachments.map((att) =>
                att.onOpen
                  ? el(
                      "button",
                      {
                        type: "button",
                        className: "msg-file",
                        "data-attachment-url": att.url,
                        onClick: on(att.onOpen),
                      },
                      ...fileLink(att.label),
                    )
                  : el(
                      "a",
                      {
                        className: "msg-file",
                        href: att.url,
                        target: "_blank",
                        rel: "noreferrer noopener",
                      },
                      ...fileLink(att.label),
                    ),
              ),
            )
          : null;

      return el(
        "div",
        { key: id, className: rowClass, "data-message-id": id },
        el(
          "div",
          { className: bubbleClasses },
          isSecret
            ? content
            : mine && !/https?:\/\/|\[[^\]]+\]\([^)\s]+\)/.test(content)
              ? content
              : renderAssistantMarkdown(content),
          attachmentNodes,
        ),
      );
    },

    modalSheet: ({ title, status, content, error, onClose }) =>
      el(
        "div",
        {
          className: "sheet-scrim",
          role: "dialog",
          "aria-label": title,
          "data-testid": "modal-sheet",
        },
        el("div", {
          className: "sheet-backdrop",
          "aria-label": "Close sheet",
          onClick: on(onClose),
        }),
        el(
          "div",
          { className: "sheet-panel" },
          el(
            "div",
            { className: "sheet-header" },
            el(
              "div",
              { className: "sheet-grabber-row", onClick: on(onClose) },
              el("div", { className: "sheet-grabber" }),
            ),
            el("div", { className: "sheet-title" }, title),
          ),
          el(
            "div",
            { className: "sheet-body" },
            status === "loading"
              ? el("p", { className: "sheet-loading" }, "Loading…")
              : status === "error"
                ? el(
                    "p",
                    { className: "sheet-error" },
                    `Couldn't load it: ${error ?? "Unknown error"}`,
                  )
                : content !== null
                  ? renderAssistantMarkdown(content)
                  : null,
          ),
        ),
      ),

    thinkingIndicator: ({ text }) =>
      el("div", { className: "chat__thinking", role: "status" }, text),

    threadCard: ({
      id,
      title,
      status,
      steps,
      progress,
      line,
      onCancel,
      expanded,
      stepLines,
      onToggle,
    }) =>
      el(
        "div",
        {
          className: `thread-card thread-card--${status}${expanded ? " thread-card--expanded" : ""}`,
          "data-thread-id": id,
          role: "status",
        },
        el(
          "div",
          { className: "thread-card__head" },
          el(
            "button",
            {
              className: "thread-card__text",
              type: "button",
              "aria-expanded": expanded,
              "aria-label": line,
              onClick: on(onToggle),
            },
            el("div", { className: "thread-card__title" }, `🧵 ${title}`),
            el(
              "div",
              { className: "thread-card__meta" },
              [
                status === "stopping"
                  ? "stopping…"
                  : steps === 1
                    ? "1 step"
                    : `${steps} steps`,
                progress,
              ]
                .filter(Boolean)
                .join(" · "),
            ),
          ),
          onCancel
            ? el(
                "button",
                {
                  className: "thread-card__cancel",
                  type: "button",
                  "aria-label": `Stop "${title}"`,
                  onClick: on(onCancel),
                },
                "✕",
              )
            : null,
        ),
        expanded
          ? el(
              "ol",
              { className: "thread-card__steps" },
              ...(stepLines.length > 0
                ? stepLines.map((l) => el("li", null, l))
                : [el("li", null, "No steps yet.")]),
            )
          : null,
      ),

    questionOptionsBar: ({ messageId, prompt, options, onDismiss }) =>
      el(
        "div",
        {
          className: "composer question-options",
          role: "group",
          "aria-label": prompt,
          "data-question-id": messageId,
        },
        el(
          "div",
          { className: "composer__box question-options__buttons" },
          ...options.map((opt) =>
            el(
              "button",
              {
                type: "button",
                className: "chip chip--picked question-options__btn",
                onClick: on(opt.onSelect),
              },
              opt.label,
            ),
          ),
          el(
            "button",
            {
              type: "button",
              className: "composer__rail-toggle question-options__dismiss",
              "aria-label": "Dismiss question",
              title: "Dismiss without answering",
              onClick: on(onDismiss),
            },
            "×",
          ),
        ),
      ),

    intentRail: ({ candidates, onClose }) =>
      el(
        "div",
        {
          className: "sheet-scrim sheet-scrim--intents",
          role: "dialog",
          "aria-label": "Predicted intent",
          "data-testid": "intent-sheet",
        },
        onClose
          ? el("div", {
              className: "sheet-backdrop",
              "aria-label": "Close intent sheet",
              onClick: on(onClose),
            })
          : null,
        el(
          "div",
          { className: "sheet-panel" },
          el(
            "div",
            { className: "sheet-header" },
            el(
              "div",
              {
                className: "sheet-grabber-row",
                ...(onClose ? { onClick: on(onClose) } : {}),
              },
              el("div", { className: "sheet-grabber" }),
            ),
            el("div", { className: "sheet-title" }, "Predicted intent"),
          ),
          el(
            "div",
            {
              className: "sheet-body intent-sheet__list",
              role: "listbox",
              "aria-label": "Suggested intentions",
            },
            ...candidates.map((item) => {
              const active = item.isPicked || item.isAuto;
              const classes = [
                "intent-sheet__option",
                item.isPicked ? "intent-sheet__option--picked" : "",
                item.isAuto ? "intent-sheet__option--auto" : "",
              ]
                .filter(Boolean)
                .join(" ");

              return el(
                "button",
                {
                  key: item.id,
                  type: "button",
                  role: "option",
                  "aria-selected": active,
                  title: `${item.scorePercent}% match`,
                  className: classes,
                  onClick: on(item.onSelect),
                },
                el("span", { className: "intent-sheet__label" }, item.label),
                el(
                  "span",
                  { className: "intent-sheet__score" },
                  `${item.scorePercent}%`,
                ),
              );
            }),
          ),
        ),
      ),

    composer: ({
      draft,
      placeholder,
      segments,
      matchedEmoji,
      predictedIntent,
      intentRail,
      showRailToggle,
      onToggleRail,
      onInput,
      onSubmit,
      canSubmit,
    }) =>
      el(
        "form",
        {
          className: "composer",
          "aria-label": "Message composer",
          onSubmit: (event: FormEvent) => {
            event.preventDefault();
            dispatch(onSubmit);
          },
        },
        intentRail,
        el(
          "div",
          { className: "composer__box" },
          el(
            "div",
            {
              className: segments
                ? "composer__field composer__field--highlighted"
                : "composer__field",
            },
            // Web-specific mirror div for inline intention pill (`weather 🌦️`)
            segments
              ? el(
                  "div",
                  {
                    className: "composer__mirror composer__typography",
                    "aria-hidden": true,
                    "data-testid": "composer-mirror",
                  },
                  ...segments.map((seg) =>
                    seg.matched
                      ? el(
                          "mark",
                          {
                            className: "composer__match",
                            onClick: on(onToggleRail),
                            title: "Matched intention — click to change",
                          },
                          seg.text,
                          matchedEmoji
                            ? el(
                                "span",
                                { className: "composer__match-emoji" },
                                matchedEmoji,
                              )
                            : null,
                        )
                      : el("span", null, seg.text),
                  ),
                  "\n",
                )
              : null,
            el("textarea", {
              id: "composer-input",
              className: "composer__input composer__typography",
              rows: 1,
              autoFocus: true,
              placeholder,
              value: draft,
              onChange: (event: FormEvent<HTMLTextAreaElement>) =>
                dispatch(onInput(event.currentTarget.value)),
              onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  dispatch(onSubmit);
                }
              },
            }),
          ),
          predictedIntent || showRailToggle
            ? el(
                "button",
                {
                  type: "button",
                  className: predictedIntent?.isPicked
                    ? "composer__intent-btn composer__intent-btn--picked"
                    : "composer__intent-btn",
                  "aria-label": "Change intention",
                  title: predictedIntent
                    ? `${predictedIntent.label} (${predictedIntent.scorePercent}%) — press and hold to change`
                    : "Press and hold to change intention",
                  "data-intent-skill": predictedIntent?.skill ?? "",
                  onClick: on(onToggleRail),
                },
                predictedIntent?.skill ?? "⋯",
              )
            : null,
          el(
            "button",
            {
              type: "submit",
              className: "composer__send",
              disabled: !canSubmit,
              "aria-label": "Send",
            },
            "➤",
          ),
        ),
      ),
  };
};

/** The whole chat as React elements: `viewChat` drawn with the React binding. */
export const reactView = (
  model: Model,
  dispatch: (message: Message) => void,
): ReactNode => viewChat(model, makeReactUiBuilder(dispatch));
