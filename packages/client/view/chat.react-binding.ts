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
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  parseMarkdown,
  type BlockNode,
  type InlineNode,
} from "../client-core/markdown";
import {
  linkPlainThreadHashtags,
  linkThreadHashtags,
} from "../client-core/thread-hashtags";
import { type Reveal, revealDelayMs, revealWords } from "../client-core/reveal";
import type { CallMessage } from "./call.model";
import type { Message, Model } from "./chat.model";
import { VoiceWaveform } from "../react/voice-waveform.canvas";
import {
  viewChat,
  VOICE_CANCEL_SLIDE,
  type CallChrome,
  type CardBodyPart,
  type ComposerVoiceProps,
  type UiBuilder,
} from "./chat.ui";

type Props = Record<string, unknown> | null;

const el = (
  tag: string,
  props: Props,
  ...children: ReadonlyArray<ReactNode>
): ReactNode => createElement(tag, props, ...children);

/** The line icons the chrome draws (24×24, stroked). */
const ICON_PATHS = {
  send: "M12 19V5M5 12l7-7 7 7",
  mic: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3zM19 10v2a7 7 0 0 1-14 0v-2M12 19v3",
  phone:
    "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z",
  menu: "M4 7h16M4 12h16M4 17h16",
  plus: "M12 5v14M5 12h14",
} as const;

const icon = (name: keyof typeof ICON_PATHS): ReactNode =>
  el(
    "svg",
    {
      className: `icon icon--${name}`,
      viewBox: "0 0 24 24",
      "aria-hidden": true,
      focusable: "false",
    },
    el("path", { d: ICON_PATHS[name] }),
  );

/** A press that must not take the focus from the composer. */
const keepFocus = (event: { preventDefault: () => void }) =>
  event.preventDefault();

/** Opens the sheet of the thread a tapped `#name` points at. */
type OpenThread = (name: string) => void;

/**
 * One drawing of a bubble whose words fade in (`BubbleProps.reveal`): the
 * renderers below count the words as they draw them, in reading order.
 */
interface RevealPass {
  readonly reveal: Reveal;
  /** The words of the whole text. */
  readonly total: number;
  /** The words drawn so far. */
  index: number;
}

/**
 * The class and delay of something that takes `words` words: nothing for
 * what was on screen before. A word keeps its class once its fade is over,
 * so drawing the bubble again never starts it over.
 */
const revealProps = (
  pass: RevealPass | undefined,
  words: number,
  className = "",
): { className?: string; style?: CSSProperties } => {
  const base = className ? { className } : {};
  if (!pass) return base;
  const index = pass.index;
  pass.index += words;
  if (index < pass.reveal.settled) return base;
  return {
    className: [className, "reveal-word"].filter(Boolean).join(" "),
    style: {
      animationDelay: `${revealDelayMs(index, pass.reveal, pass.total)}ms`,
    },
  };
};

/** A text leaf, each word in its own span while the bubble is revealed. */
const revealText = (
  value: string,
  pass: RevealPass | undefined,
): ReadonlyArray<ReactNode> =>
  pass
    ? value.split(/(\s+)/).map((token): ReactNode => {
        if (!token || /^\s+$/.test(token)) return token;
        const props = revealProps(pass, 1);
        return props.className ? el("span", props, token) : token;
      })
    : [value];

const renderInlineNodes = (
  nodes: ReadonlyArray<InlineNode>,
  openThread?: OpenThread,
  pass?: RevealPass,
): ReadonlyArray<ReactNode> =>
  nodes.flatMap((node): ReadonlyArray<ReactNode> => {
    switch (node.type) {
      case "text":
        return revealText(node.value, pass);
      case "strong":
        return [
          el(
            "strong",
            null,
            ...renderInlineNodes(node.children, openThread, pass),
          ),
        ];
      case "emphasis":
        return [
          el("em", null, ...renderInlineNodes(node.children, openThread, pass)),
        ];
      case "delete":
        return [
          el(
            "del",
            null,
            ...renderInlineNodes(node.children, openThread, pass),
          ),
        ];
      case "inlineCode":
        return [
          el(
            "code",
            revealProps(
              pass,
              Math.max(revealWords(node.value), 1),
              "md-inline-code",
            ),
            node.value,
          ),
        ];
      case "link":
        return [
          el(
            "a",
            {
              className: "md-link",
              href: node.url,
              target: "_blank",
              rel: "noreferrer noopener",
            },
            ...renderInlineNodes(node.children, openThread, pass),
          ),
        ];
      case "thread":
        return [
          el(
            "button",
            {
              type: "button",
              ...revealProps(pass, 1, "md-thread"),
              title: "Open thread",
              "aria-haspopup": "dialog",
              onClick: () => openThread?.(node.name),
            },
            node.value,
          ),
        ];
      case "break":
        return [el("br", null)];
    }
  });

const renderBlockNode = (
  node: BlockNode,
  openThread?: OpenThread,
  pass?: RevealPass,
): ReactNode => {
  switch (node.type) {
    case "paragraph":
      return el(
        "p",
        { className: "md-para" },
        ...renderInlineNodes(node.children, openThread, pass),
      );
    case "heading": {
      const level = Math.min(Math.max(node.depth, 1), 6);
      return el(
        `h${level}`,
        { className: `md-heading md-heading--h${level}` },
        ...renderInlineNodes(node.children, openThread, pass),
      );
    }
    case "code":
      return el(
        "pre",
        revealProps(pass, Math.max(revealWords(node.value), 1), "md-code"),
        el("code", null, node.value),
      );
    case "blockquote":
      return el(
        "blockquote",
        { className: "md-quote" },
        ...node.children.map((c) => renderBlockNode(c, openThread, pass)),
      );
    case "list": {
      const items = node.items.map((item) => {
        // The marker comes in with the item's first word.
        const marker = pass ? revealProps({ ...pass }, 0) : {};
        return el(
          "li",
          {
            className: ["md-list-item", marker.className ? "reveal-item" : ""]
              .filter(Boolean)
              .join(" "),
            ...(marker.style ? { style: marker.style } : {}),
          },
          ...item.map((c) => renderBlockNode(c, openThread, pass)),
        );
      });
      return node.ordered
        ? el("ol", { className: "md-list", start: node.start }, ...items)
        : el("ul", { className: "md-list" }, ...items);
    }
    case "thematicBreak":
      return el("hr", revealProps(pass, 0, "md-rule"));
  }
};

const renderAssistantMarkdown = (
  content: string,
  threads?: { readonly names: ReadonlySet<string>; readonly open: OpenThread },
  reveal?: Reveal,
): ReactNode => {
  try {
    const parsed = parseMarkdown(content ?? "");
    const blocks = threads ? linkThreadHashtags(parsed, threads.names) : parsed;
    const pass: RevealPass | undefined = reveal
      ? { reveal, total: revealWords(content ?? ""), index: 0 }
      : undefined;
    return el(
      "div",
      { className: "md" },
      ...blocks.map((b) => renderBlockNode(b, threads?.open, pass)),
    );
  } catch {
    return el("span", null, content);
  }
};

const fileLink = (label: string): ReadonlyArray<ReactNode> => [
  el("span", { className: "msg-file-label" }, label),
  el("span", { className: "msg-file-chevron", "aria-hidden": true }, "▸"),
];

/** How far a drag on the sheet's handle must go to change its height. */
const SHEET_DRAG_THRESHOLD_PX = 60;

/**
 * The drag on a thread sheet's handle, kept on the DOM node it moves (no
 * component state): the panel follows the pointer, and on release the
 * distance decides the Msg (up: full screen; down: half, or closed).
 */
const sheetDrag = (
  detent: "half" | "full",
  onExpand: () => void,
  onCollapse: () => void,
  onClose: () => void,
) => {
  const panelOf = (event: PointerEvent<HTMLElement>): HTMLElement | null =>
    event.currentTarget.closest<HTMLElement>(".thread-sheet__panel");
  const end = (event: PointerEvent<HTMLElement>, commit: boolean) => {
    const handle = event.currentTarget;
    const start = Number(handle.dataset.dragStartY);
    delete handle.dataset.dragStartY;
    const panel = panelOf(event);
    if (panel) panel.style.transform = "";
    if (!commit || !Number.isFinite(start)) return;
    const dy = event.clientY - start;
    if (dy <= -SHEET_DRAG_THRESHOLD_PX && detent === "half") onExpand();
    else if (dy >= SHEET_DRAG_THRESHOLD_PX) {
      if (detent === "full") onCollapse();
      else onClose();
    }
  };
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      event.currentTarget.dataset.dragStartY = String(event.clientY);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = Number(event.currentTarget.dataset.dragStartY);
      if (!Number.isFinite(start)) return;
      const panel = panelOf(event);
      // Down moves the panel; up only a little, as a hint it will grow.
      const dy = event.clientY - start;
      if (panel) {
        panel.style.transform = `translateY(${dy > 0 ? dy : Math.max(dy, -24)}px)`;
      }
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => end(event, true),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => end(event, false),
  };
};

/** A code part's text, clipped to `maxLines` with an ellipsis line. */
const clipLines = (text: string, maxLines: number | undefined): string => {
  if (maxLines === undefined || maxLines <= 0) return text;
  const lines = text.split("\n");
  return lines.length > maxLines
    ? [...lines.slice(0, maxLines), "…"].join("\n")
    : text;
};

/** A diff line's class: added, removed, a hunk header, or context. */
const diffLineClass = (line: string): string =>
  line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")
    ? "card__diff-line card__diff-line--meta"
    : line.startsWith("+")
      ? "card__diff-line card__diff-line--add"
      : line.startsWith("-")
        ? "card__diff-line card__diff-line--del"
        : "card__diff-line";

/** One part of a card's body; a kind this binding does not know draws nothing. */
const cardPart = (part: CardBodyPart, index: number): ReactNode => {
  switch (part.kind) {
    case "text":
      return el(
        "div",
        { key: index, className: "card__text" },
        renderAssistantMarkdown(part.markdown),
      );
    case "code":
      return el(
        "pre",
        {
          key: index,
          className: "card__code",
          ...(part.language ? { "data-language": part.language } : {}),
        },
        el("code", null, clipLines(part.text, part.maxLines)),
      );
    case "diff":
      return el(
        "pre",
        { key: index, className: "card__code card__diff" },
        ...part.text
          .split("\n")
          .map((line, i) =>
            el("span", { key: i, className: diffLineClass(line) }, `${line}\n`),
          ),
      );
    case "keyValue":
      return el(
        "dl",
        { key: index, className: "card__rows" },
        ...part.rows.flatMap((row, i) => [
          el("dt", { key: `k${i}` }, row.key),
          el("dd", { key: `v${i}` }, row.value),
        ]),
      );
    default:
      return null;
  }
};

/** Generic in the Msg: the chat's view and the call's each have their own. */
export const makeReactUiBuilder = <Msg = Message>(
  dispatch: (message: Msg) => void,
  /** The call actor's, for the drawer's live call row. */
  dispatchCall?: (message: CallMessage) => void,
  /** The recorder's level, 0..1, read by the waveform each frame. */
  voiceLevel?: () => number,
): UiBuilder<ReactNode, Msg> => {
  const on = (message: Msg) => () => dispatch(message);

  /**
   * The microphone: press and hold records, release sends, sliding left
   * drops it; Space or Enter starts and stops it. Where the press started
   * is kept on the button itself (`data-press-x`), not in React state. It
   * stays the same element while recording, so it keeps the pointer.
   */
  const micButton = (voice: ComposerVoiceProps<Msg>): ReactNode =>
    el(
      "button",
      {
        key: "voice",
        type: "button",
        className: voice.recording
          ? "composer__voice composer__voice--recording"
          : "composer__voice",
        "aria-label": voice.recording ? "Send the voice message" : voice.label,
        "aria-pressed": voice.recording !== null,
        title: voice.recording ? undefined : "Hold to record",
        onMouseDown: keepFocus,
        onContextMenu: keepFocus,
        onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
          if (event.button !== 0) return;
          event.preventDefault();
          const button = event.currentTarget;
          button.setPointerCapture?.(event.pointerId);
          button.dataset.pressX = String(event.clientX);
          delete button.dataset.slid;
          dispatch(voice.onPress);
        },
        onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
          const button = event.currentTarget;
          const from = button.dataset.pressX;
          if (from === undefined || button.dataset.slid) return;
          if (event.clientX - Number(from) < -VOICE_CANCEL_SLIDE) {
            button.dataset.slid = "1";
            dispatch(voice.onCancel);
          }
        },
        onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
          const button = event.currentTarget;
          if (button.dataset.pressX === undefined) return;
          delete button.dataset.pressX;
          if (button.dataset.slid) {
            delete button.dataset.slid;
            return;
          }
          dispatch(voice.onRelease);
        },
        onPointerCancel: (event: PointerEvent<HTMLButtonElement>) => {
          const button = event.currentTarget;
          if (button.dataset.pressX === undefined) return;
          delete button.dataset.pressX;
          if (!button.dataset.slid) dispatch(voice.onCancel);
          delete button.dataset.slid;
        },
        onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
          if ((event.key !== " " && event.key !== "Enter") || event.repeat) {
            return;
          }
          event.preventDefault();
          dispatch(voice.recording ? voice.onRelease : voice.onPress);
        },
        // Space fires its click on keyup: already handled on keydown.
        onKeyUp: (event: KeyboardEvent<HTMLButtonElement>) => {
          if (event.key === " ") event.preventDefault();
        },
      },
      icon("mic"),
    );

  return {
    screen: ({
      connectionStatus,
      transcript,
      footer,
      modalSheet,
      threadSheet,
      serverLabel,
      call,
      menuButton,
      sidebar,
    }) =>
      el(
        "div",
        {
          className: `chat chat--${connectionStatus}${
            call && call.bar.length > 0 ? " chat--in-call" : ""
          }`,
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
        // The drawer's button floats at the top left, over the transcript.
        menuButton
          ? el("div", { className: "chat__top-left" }, menuButton)
          : null,
        // Always there, so a call starting never remounts the composer.
        el(
          "div",
          { className: "chat__dock" },
          call && call.bar.length > 0
            ? el(
                "section",
                { className: "call-bar", "aria-label": "Voice call" },
                ...call.bar,
              )
            : null,
          call?.pill ?? null,
          el(
            "div",
            { className: "chat__dock-row" },
            footer,
            call?.button ?? null,
          ),
        ),
        sidebar ?? null,
        modalSheet ?? null,
        threadSheet ?? null,
        call?.screen ?? null,
      ),

    fab: ({ id, icon: name, label, expanded, onTap }) =>
      el(
        "button",
        {
          type: "button",
          className: "chat__fab",
          "data-fab-id": id,
          "aria-label": label,
          "aria-expanded": expanded,
          onClick: on(onTap),
        },
        icon(name),
      ),

    menuButton: ({ label, badge, onTap }) =>
      el(
        "button",
        {
          type: "button",
          className: "chat__menu",
          "aria-label": label,
          "aria-haspopup": "dialog",
          onClick: on(onTap),
        },
        icon("menu"),
        badge
          ? el("span", {
              className: "chat__menu-badge",
              "data-testid": "menu-badge",
            })
          : null,
      ),

    addButton: ({ label, onTap }) =>
      el(
        "button",
        {
          type: "button",
          className: "composer__add",
          "aria-label": label,
          // A click on it must not take the focus from the field.
          onMouseDown: keepFocus,
          onClick: on(onTap),
        },
        icon("plus"),
      ),

    sidebar: ({ sections, onClose }) =>
      el(
        "div",
        {
          className: "sidebar",
          role: "dialog",
          "aria-modal": true,
          "aria-label": "Threads",
        },
        el("div", {
          className: "sidebar__scrim",
          "aria-hidden": true,
          onClick: on(onClose),
        }),
        el(
          "nav",
          { className: "sidebar__panel" },
          ...sections.map((section, i) =>
            el(
              "div",
              {
                key: `${i}:${section.title ?? "main"}`,
                className: "sidebar__section",
                role: "group",
                "aria-label": section.title ?? "Main conversation",
              },
              section.title
                ? el("div", { className: "sidebar__heading" }, section.title)
                : null,
              ...section.rows.map((row) => {
                const content = [
                  el("span", {
                    key: "dot",
                    className: `sidebar__dot sidebar__dot--${row.dot}`,
                    "aria-hidden": true,
                  }),
                  el(
                    "span",
                    { key: "text", className: "sidebar__text" },
                    el("span", { className: "sidebar__title" }, row.title),
                    el("span", { className: "sidebar__detail" }, row.detail),
                  ),
                ];
                const onSelect = row.onSelect;
                // A row with nothing to do is only read: no button.
                if (onSelect === null) {
                  return el(
                    "div",
                    {
                      key: row.id,
                      className: "sidebar__row sidebar__row--static",
                      "data-thread-id": row.id,
                    },
                    ...content,
                  );
                }
                return el(
                  "button",
                  {
                    key: row.id,
                    type: "button",
                    className: row.selected
                      ? "sidebar__row sidebar__row--selected"
                      : "sidebar__row",
                    "aria-current": row.selected ? "page" : undefined,
                    "data-thread-id": row.id,
                    onClick: () => {
                      dispatch(onSelect);
                      if (row.onSelectCall) dispatchCall?.(row.onSelectCall);
                    },
                  },
                  ...content,
                );
              }),
            ),
          ),
        ),
      ),

    transcript: ({ replayNotice, emptyNotice, items, thinkingIndicator }) =>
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
            ...items,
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
      ),

    replayNotice: ({ loaded, total }) =>
      el(
        "div",
        { className: "chat__notice", role: "status" },
        `catching up — ${loaded}/${total}`,
      ),

    emptyNotice: ({ text }) => el("p", { className: "chat__empty" }, text),

    dateSeparator: ({ id, label }) =>
      el(
        "div",
        { key: id, className: "chat__date", role: "separator" },
        el("span", { className: "chat__date-label" }, label),
      ),

    bubble: ({
      id,
      role,
      content,
      isPending,
      isSecret,
      groupedWithPrev,
      groupedWithNext,
      attachments,
      threadLinks,
      retry,
      reveal,
    }) => {
      const mine = role === "user";
      const threads = threadLinks
        ? {
            names: new Set(threadLinks.map((l) => l.name)),
            open: (name: string) => {
              const link = threadLinks.find((l) => l.name === name);
              if (link) dispatch(link.onOpen);
            },
          }
        : undefined;
      // The user's text shows as written unless it holds a link.
      const plain = (): ReadonlyArray<ReactNode> => {
        const nodes = threads
          ? linkPlainThreadHashtags(content, threads.names)
          : null;
        return nodes ? renderInlineNodes(nodes, threads!.open) : [content];
      };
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
                att.kind === "image"
                  ? el(
                      "a",
                      {
                        key: att.url,
                        className: "msg-image-link",
                        href: att.url,
                        target: "_blank",
                        rel: "noreferrer noopener",
                      },
                      el("img", {
                        className: "msg-image",
                        src: att.url,
                        alt: att.filename,
                        loading: "lazy",
                        ...(att.width && att.height
                          ? { width: att.width, height: att.height }
                          : {}),
                      }),
                    )
                  : att.onOpen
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
          ...(isSecret
            ? [content]
            : mine && !/https?:\/\/|\[[^\]]+\]\([^)\s]+\)/.test(content)
              ? plain()
              : [renderAssistantMarkdown(content, threads, reveal)]),
          attachmentNodes,
          retry
            ? el(
                "button",
                {
                  type: "button",
                  className: "bubble__retry",
                  onClick: on(retry.onRetry),
                },
                retry.label,
              )
            : null,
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

    threadCard: ({ id, name, title, status, meta, line, onCancel, onOpen }) =>
      el(
        "div",
        {
          key: id,
          className: `thread-card thread-card--${status}`,
          "data-thread-id": id,
        },
        el(
          "div",
          { className: "thread-card__head" },
          el(
            "button",
            {
              className: "thread-card__text",
              type: "button",
              "aria-haspopup": "dialog",
              "aria-label": line,
              onClick: on(onOpen),
            },
            el(
              "div",
              { className: "thread-card__title" },
              `🧵 ${name ? `#${name}` : title}`,
              name
                ? el("span", { className: "thread-card__subtitle" }, title)
                : null,
            ),
            el("div", { className: "thread-card__meta" }, meta),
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
      ),

    threadSheet: ({
      threadId,
      icon = "🧵",
      composer = true,
      name,
      title,
      description,
      meta,
      detent,
      followups,
      followupsEnded,
      items,
      runningIndicator,
      draft,
      placeholder,
      canSubmit,
      onInput,
      onSubmit,
      onCancel,
      onClose,
      onExpand,
      onCollapse,
    }) =>
      el(
        "div",
        {
          className: `sheet-scrim thread-sheet thread-sheet--${detent}`,
          role: "dialog",
          "aria-modal": true,
          "aria-label": `${icon} ${name ? `#${name} ` : ""}${title}`,
          "data-testid": "thread-sheet",
          "data-thread-id": threadId,
          "data-detent": detent,
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              dispatch(onClose);
            }
          },
        },
        el("div", {
          className: "sheet-backdrop",
          "aria-label": "Close thread",
          onClick: on(onClose),
        }),
        el(
          "div",
          { className: "sheet-panel thread-sheet__panel" },
          el(
            "div",
            {
              className: "sheet-header thread-sheet__header",
              ...sheetDrag(detent, on(onExpand), on(onCollapse), on(onClose)),
            },
            el(
              "div",
              {
                className: "sheet-grabber-row",
                "data-testid": "thread-sheet-handle",
              },
              el("div", { className: "sheet-grabber" }),
            ),
            el(
              "div",
              { className: "thread-sheet__head" },
              el(
                "div",
                { className: "thread-sheet__heading" },
                el(
                  "div",
                  { className: "sheet-title" },
                  `${icon} ${name ? `#${name}` : title}`,
                ),
                name
                  ? el("div", { className: "thread-sheet__title" }, title)
                  : null,
                description
                  ? el(
                      "div",
                      { className: "thread-sheet__description" },
                      description,
                    )
                  : null,
                el("div", { className: "thread-sheet__meta" }, meta),
              ),
              onCancel
                ? el(
                    "button",
                    {
                      type: "button",
                      className: "thread-sheet__stop",
                      "aria-label": `Stop "${title}"`,
                      onClick: on(onCancel),
                    },
                    "✕ stop",
                  )
                : null,
              el(
                "button",
                {
                  type: "button",
                  className: "thread-sheet__close",
                  "aria-label": "Close thread",
                  onClick: on(onClose),
                },
                "Close",
              ),
            ),
          ),
          followups.length > 0 || followupsEnded
            ? el(
                "div",
                { className: "thread-followups" },
                ...followups.map((f) =>
                  el(
                    "div",
                    {
                      key: f.id,
                      className: "thread-followup",
                      "data-followup-id": f.id,
                    },
                    el(
                      "span",
                      { className: "thread-followup__label" },
                      f.label,
                    ),
                    f.onCancel
                      ? el(
                          "button",
                          {
                            type: "button",
                            className: "thread-followup__cancel",
                            "aria-label": f.cancelLabel,
                            onClick: on(f.onCancel),
                          },
                          "✕",
                        )
                      : null,
                  ),
                ),
                followupsEnded
                  ? el(
                      "div",
                      { className: "thread-followup thread-followup--ended" },
                      followupsEnded,
                    )
                  : null,
              )
            : null,
          el(
            "div",
            { className: "sheet-body thread-sheet__body", role: "log" },
            ...items,
            runningIndicator,
          ),
          !composer
            ? null
            : el(
                "form",
                {
                  className: "composer thread-sheet__composer",
                  "aria-label": "Write to the thread",
                  onSubmit: (event: FormEvent) => {
                    event.preventDefault();
                    dispatch(onSubmit);
                  },
                },
                el(
                  "div",
                  { className: "composer__box" },
                  el(
                    "div",
                    { className: "composer__field" },
                    el("textarea", {
                      className: "composer__input composer__typography",
                      rows: 1,
                      autoFocus: true,
                      placeholder,
                      "aria-label": "Message to the thread",
                      value: draft,
                      onChange: (event: FormEvent<HTMLTextAreaElement>) =>
                        dispatch(onInput(event.currentTarget.value)),
                      onKeyDown: (
                        event: KeyboardEvent<HTMLTextAreaElement>,
                      ) => {
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          dispatch(onSubmit);
                        }
                      },
                    }),
                  ),
                  el(
                    "button",
                    {
                      type: "submit",
                      className: "composer__send",
                      disabled: !canSubmit,
                      "aria-label": "Send to the thread",
                    },
                    "➤",
                  ),
                ),
              ),
        ),
      ),

    threadStep: ({ id, text, toolCalls }) =>
      el(
        "div",
        { key: id, className: "thread-step", "data-step-id": id },
        text
          ? el(
              "div",
              { className: "bubble-row bubble-row--theirs" },
              el(
                "div",
                { className: "bubble bubble--theirs" },
                renderAssistantMarkdown(text),
              ),
            )
          : null,
        ...toolCalls.map((call) =>
          el(
            "div",
            {
              key: call.key,
              className: `thread-tool${call.failed ? " thread-tool--failed" : ""}${call.open ? " thread-tool--open" : ""}`,
            },
            el(
              "button",
              {
                type: "button",
                className: "thread-tool__row",
                "aria-expanded": call.open,
                onClick: on(call.onToggle),
              },
              call.label,
            ),
            call.detail !== null
              ? el("pre", { className: "thread-tool__detail" }, call.detail)
              : null,
          ),
        ),
      ),

    card: ({
      id,
      tone,
      icon,
      title,
      subtitle,
      status,
      body,
      buttons,
      input,
      busy,
    }) =>
      el(
        "section",
        {
          key: id,
          className: `card card--${tone}${busy ? " card--busy" : ""}`,
          "data-card-id": id,
          "aria-label": title,
          "aria-busy": busy || undefined,
        },
        el(
          "div",
          { className: "card__head" },
          icon
            ? el("span", { className: "card__icon", "aria-hidden": true }, icon)
            : null,
          el(
            "div",
            { className: "card__titles" },
            el("div", { className: "card__title" }, title),
            subtitle
              ? el("div", { className: "card__subtitle" }, subtitle)
              : null,
          ),
          busy
            ? el("span", {
                className: "card__spinner",
                role: "status",
                "aria-label": "Working",
              })
            : null,
        ),
        ...body.map((part, i) => cardPart(part, i)),
        status ? el("div", { className: "card__status" }, status) : null,
        buttons.length > 0
          ? el(
              "div",
              { className: "card__buttons" },
              ...buttons.map((b) =>
                el(
                  "button",
                  {
                    key: b.id,
                    type: "button",
                    className: `card__button card__button--${b.style}`,
                    "data-button-id": b.id,
                    disabled: busy || b.disabled,
                    onClick: on(b.onPress),
                  },
                  b.label,
                ),
              ),
            )
          : null,
        input
          ? el(
              "form",
              {
                className: "card__input",
                // The field keeps its own text; only the submit is a Msg.
                onSubmit: (event: FormEvent<HTMLFormElement>) => {
                  event.preventDefault();
                  const field = event.currentTarget.elements.namedItem("text");
                  if (!(field instanceof HTMLInputElement)) return;
                  const text = field.value;
                  if (busy || input.disabled === true || text.trim() === "")
                    return;
                  dispatch(input.onSubmit(text));
                  field.value = "";
                },
              },
              el("input", {
                name: "text",
                type: "text",
                className: "card__field",
                placeholder: input.placeholder,
                "aria-label": input.placeholder,
                disabled: busy || input.disabled === true,
              }),
              el(
                "button",
                {
                  type: "submit",
                  className: "card__button card__button--primary",
                  disabled: busy || input.disabled === true,
                },
                input.submitLabel,
              ),
            )
          : null,
      ),

    threadNote: ({ text, role, tone }) =>
      el(
        "div",
        {
          className: `thread-note thread-note--${
            role === "user" ? "mine" : role === "system" ? "system" : "theirs"
          }${tone ? ` thread-note--${tone}` : ""}`,
        },
        text,
      ),

    questionOptionsBar: ({
      messageId,
      prompt,
      options,
      dismissText,
      onDismiss,
    }) =>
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
              ...(dismissText
                ? {}
                : {
                    "aria-label": "Dismiss question",
                    title: "Dismiss without answering",
                  }),
              onClick: on(onDismiss),
            },
            dismissText ?? "×",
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
      showSend,
      threadSuggestions,
      focused,
      onFocus,
      onBlur,
      voice,
      addButton,
    }) => {
      const recording = voice?.recording ?? null;
      return el(
        "form",
        {
          className: focused ? "composer composer--focused" : "composer",
          "aria-label": "Message composer",
          onSubmit: (event: FormEvent) => {
            event.preventDefault();
            dispatch(onSubmit);
          },
        },
        intentRail,
        threadSuggestions
          ? el(
              "div",
              {
                className: "composer__threads",
                role: "group",
                "aria-label": "Threads",
              },
              ...threadSuggestions.map((item) =>
                el(
                  "button",
                  {
                    key: item.name,
                    type: "button",
                    className: "chip composer__thread",
                    title: item.title,
                    // The composer keeps the focus.
                    onMouseDown: keepFocus,
                    onClick: on(item.onSelect),
                  },
                  `#${item.name}`,
                ),
              ),
            )
          : null,
        el(
          "div",
          { className: "composer__row" },
          el(
            "div",
            {
              className: recording
                ? "composer__box composer__box--recording"
                : "composer__box",
            },
            addButton ?? null,
            recording
              ? el(
                  "div",
                  {
                    key: "field",
                    className: "composer__recording",
                    role: "status",
                    "aria-label": `Recording ${recording.elapsed}`,
                  },
                  el("span", {
                    className: recording.starting
                      ? "composer__rec-dot composer__rec-dot--starting"
                      : "composer__rec-dot",
                    "aria-hidden": true,
                  }),
                  el(
                    "span",
                    { className: "composer__rec-time" },
                    recording.elapsed,
                  ),
                  voiceLevel
                    ? createElement(VoiceWaveform, { level: voiceLevel })
                    : el("span", { className: "composer__rec-wave" }),
                  el(
                    "span",
                    { className: "composer__rec-cancel", "aria-hidden": true },
                    recording.cancelHint,
                  ),
                )
              : el(
                  "div",
                  {
                    key: "field",
                    className: segments
                      ? "composer__field composer__field--highlighted"
                      : "composer__field",
                    // What gives the field its height (see `.composer__field`).
                    "data-draft": draft,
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
                    // Never on open; only when the model says it had the focus
                    // (the composer coming back after an options bar).
                    autoFocus: focused,
                    placeholder,
                    "aria-label": "Message",
                    value: draft,
                    onFocus: on(onFocus),
                    onBlur: on(onBlur),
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
            showSend
              ? el(
                  "button",
                  {
                    type: "submit",
                    className: "composer__send",
                    disabled: !canSubmit,
                    "aria-label": "Send",
                    // A click on it must not blur the field first: the
                    // layout would change under the pointer.
                    onMouseDown: keepFocus,
                  },
                  icon("send"),
                )
              : voice
                ? micButton(voice)
                : null,
          ),
        ),
      );
    },
  };
};

/** The whole chat as React elements: `viewChat` drawn with the React binding. */
export const reactView = (
  model: Model,
  dispatch: (message: Message) => void,
  call?: CallChrome<ReactNode>,
  dispatchCall?: (message: CallMessage) => void,
  voiceLevel?: () => number,
): ReactNode =>
  viewChat(model, makeReactUiBuilder(dispatch, dispatchCall, voiceLevel), call);
