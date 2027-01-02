/**
 * iOS Native Binding (`UiBuilder<IosNativeNode, Message>`)
 *
 * Replaces:
 * - legacy mobile UI views
 *
 * How the iOS Native binding works:
 * 1. `IosNativeNode` is a Schema-serializable tagged union of semantic native
 *    views (mapped directly to SwiftUI `ScrollView`, `LazyVStack`, `Button`,
 *    and UIKit `UITextView` with native `NSAttributedString` inline intention pills).
 * 2. Why Option B shines on iOS: Instead of rendering a fragile CSS mirror `<div>`
 *    behind a transparent `<textarea>` (which breaks with iOS dictation, autocorrect
 *    bubbles, and dynamic type), the iOS `composer` builder converts `segments`
 *    directly into UTF-16 `AttributedSpan` ranges so `UITextView` renders native
 *    pill backgrounds and inline emoji attachments!
 * 3. Every interactive callback (`onSelect`, `onDismiss`, `onToggleRail`, `onSubmit`,
 *    `onInput`) is registered into a per-render O(1) handler table (`handlerId: number`).
 *    When the user taps a SwiftUI button or types in `UITextView`, Swift sends
 *    `dispatchTap(handlerId)` or `dispatchInput(handlerId, text)` back into the
 *    XState app actor.
 */

import { Option } from "effect";
import {
  parseMarkdown,
  type BlockNode,
  type InlineNode,
} from "../client-core/markdown";
import {
  linkPlainThreadHashtags,
  linkThreadHashtags,
} from "../client-core/thread-hashtags";
import type {
  AttributedHighlightSpan,
  IosNativeNode,
  NativeAttachmentChip,
  NativeCardBodyPart,
} from "./chat.ios-nodes.schema";
import { CallMessage, type CallModel } from "./call.model";
import { makeIosCallPieces } from "./call.ios-binding";
import { viewCall } from "./call.ui";
import { Message, type Model } from "./chat.model";
import { serverLinkTarget } from "../client-core/server-link";
import { viewChat, VOICE_CANCEL_SLIDE, type UiBuilder } from "./chat.ui";

// ── Markdown Plain-Text Extraction for Native Accessibility & Display ─────

const inlineToPlainText = (nodes: ReadonlyArray<InlineNode>): string =>
  nodes
    .map((node): string => {
      switch (node.type) {
        case "text":
        case "inlineCode":
        case "thread":
          return node.value;
        case "break":
          return "\n";
        case "strong":
        case "emphasis":
        case "delete":
        case "link":
          return inlineToPlainText(node.children);
      }
    })
    .join("");

const blocksToPlainText = (blocks: ReadonlyArray<BlockNode>): string =>
  blocks
    .map((block): string => {
      switch (block.type) {
        case "heading":
        case "paragraph":
          return inlineToPlainText(block.children);
        case "code":
          return block.value;
        case "blockquote":
          return blocksToPlainText(block.children);
        case "list":
          return block.items
            .map(
              (item, idx) =>
                `${block.ordered ? `${(block.start ?? 1) + idx}.` : "•"} ${blocksToPlainText(item)}`,
            )
            .join("\n");
        case "thematicBreak":
          return "---";
      }
    })
    .join("\n\n");

const markdownCache = new Map<
  string,
  {
    readonly markdownBlocks: ReadonlyArray<BlockNode>;
    readonly displayText: string;
  }
>();

const getCachedAssistantMarkdown = (
  content: string,
): {
  readonly markdownBlocks: ReadonlyArray<BlockNode>;
  readonly displayText: string;
} => {
  const existing = markdownCache.get(content);
  if (existing) return existing;
  const markdownBlocks = parseMarkdown(content);
  const displayText = blocksToPlainText(markdownBlocks);
  const entry = { markdownBlocks, displayText };
  if (markdownCache.size > 500) {
    const firstKey = markdownCache.keys().next().value;
    if (firstKey !== undefined) markdownCache.delete(firstKey);
  }
  markdownCache.set(content, entry);
  return entry;
};

// ── Serializable Native View Tree (`IosNativeNode`) ───────────────────────
// The tree's types come from one Effect Schema, which also generates the
// Swift `Decodable` types (`chat.ios-nodes.schema.ts`, `npm run gen:swift`).

export type {
  AttributedHighlightSpan,
  IosNativeNode,
  NativeAttachmentChip,
  NativeIntentChip,
  NativeQuestionOption,
} from "./chat.ios-nodes.schema";
export { AttributedHighlightSpan as AttributedHighlightSpanSchema } from "./chat.ios-nodes.schema";

// ── Per-Render Native Tree + O(1) Handler Dispatch Table ──────────────────

export interface IosNativeRenderSnapshot {
  readonly root: IosNativeNode;
  /** Invoked by Swift when a button/pill with `handlerId` is tapped. */
  readonly dispatchTap: (handlerId: number) => Option.Option<Message>;
  /**
   * The same tap, when it is on the call's chrome (the Call button, the call
   * bar): the Msg goes to the call actor. Handler ids are unique across both.
   */
  readonly dispatchCallTap: (handlerId: number) => Option.Option<CallMessage>;
  /** What an app tap sends the call actor after its Msg, if anything. */
  readonly callAfterTap: (handlerId: number) => Option.Option<CallMessage>;
  /** Invoked by Swift `UITextViewDelegate.textViewDidChange` for `onInputHandlerId`. */
  readonly dispatchInput: (
    handlerId: number,
    text: string,
  ) => Option.Option<Message>;
  /** JSON serialization for JavaScriptCore bridge transport. */
  readonly toJSON: () => string;
}


/** What a handler id stands for: a chat Msg or a call Msg. */
type IosTap =
  | {
      readonly target: "app";
      readonly msg: Message;
      /** Sent to the call actor right after (the drawer's live call row). */
      readonly then?: CallMessage;
    }
  | { readonly target: "call"; readonly msg: CallMessage };

/**
 * Draws the chat Model, and the call Model where the client makes calls
 * (`call` absent: no Call button, and Answer on an invitation says why).
 */
export const renderIosNativeTree = (
  model: Model,
  call?: CallModel,
): IosNativeRenderSnapshot => {
  let nextHandlerId = 1;
  const tapHandlers = new Map<number, IosTap>();
  const inputHandlers = new Map<number, (text: string) => Message>();

  const registerRaw = (tap: IosTap): number => {
    const id = nextHandlerId++;
    tapHandlers.set(id, tap);
    return id;
  };

  const registerInput = (fn: (text: string) => Message): number => {
    const id = nextHandlerId++;
    inputHandlers.set(id, fn);
    return id;
  };

  const registerCallTap = (msg: CallMessage) =>
    registerRaw({ target: "call", msg });
  const appUi = makeIosUiBuilder<Message>(
    (msg) => registerRaw({ target: "app", msg }),
    registerInput,
    () => registerRaw({ target: "app", msg: Message.ToggledIntentRail() }),
    (url, title) => {
      // Only a server-relative link is known to be the app's own here; an
      // absolute one is decided when tapped (`openLink` in the runtime).
      const target = serverLinkTarget(url, [], title);
      return target
        ? registerRaw({
            target: "app",
            msg: Message.OpenedAttachmentSheet(target),
          })
        : null;
    },
    (msg, then) => registerRaw({ target: "app", msg, then }),
  );
  const callUi = {
    ...makeIosUiBuilder<CallMessage>(registerCallTap, () => 0, () => 0),
    ...makeIosCallPieces(registerCallTap),
  };

  const root = viewChat(
    model,
    appUi,
    call ? viewCall(call, callUi) : undefined,
  );

  return {
    root,
    dispatchTap: (handlerId) => {
      const tap = tapHandlers.get(handlerId);
      return tap?.target === "app" ? Option.some(tap.msg) : Option.none();
    },
    dispatchCallTap: (handlerId) => {
      const tap = tapHandlers.get(handlerId);
      return tap?.target === "call" ? Option.some(tap.msg) : Option.none();
    },
    callAfterTap: (handlerId) => {
      const tap = tapHandlers.get(handlerId);
      return tap?.target === "app" && tap.then
        ? Option.some(tap.then)
        : Option.none();
    },
    dispatchInput: (handlerId, text) => {
      const fn = inputHandlers.get(handlerId);
      return fn ? Option.some(fn(text)) : Option.none();
    },
    toJSON: () => JSON.stringify(root),
  };
};

/**
 * The `UiBuilder` that makes `IosNativeNode`s, generic in the Msg: the chat
 * and the call each get one, registering into the same handler table.
 * `registerInput` serves the chat only (the call view has no text input).
 */
const makeIosUiBuilder = <Msg>(
  registerTap: (msg: Msg) => number,
  registerInput: (fn: (text: string) => Msg) => number,
  registerRailClose: () => number,
  /**
   * A link chip with no handler of its own: the tap that opens it in the
   * sheet when it is a server-relative link (a call's transcript), or null.
   */
  registerServerLink: (url: string, title: string) => number | null = () =>
    null,
  /**
   * One tap that sends `msg`, then `call` to the call actor (the drawer's
   * live call row). One id, so the re-render after the first can't stale it.
   */
  registerTapThenCall: (msg: Msg, call: CallMessage) => number = (msg) =>
    registerTap(msg),
): UiBuilder<IosNativeNode, Msg> => {
  const ui: UiBuilder<IosNativeNode, Msg> = {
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
    }) => ({
      _tag: "Screen",
      connectionStatus,
      isReplaying:
        transcript._tag === "Transcript" && transcript.replayNotice !== null,
      transcript,
      footer,
      modalSheet: modalSheet ?? null,
      threadSheet: threadSheet ?? null,
      serverLabel: serverLabel ?? null,
      callButton: call?.button ?? null,
      callBar: [
        ...(call?.bar ?? []),
        ...(call?.pill ? [call.pill] : []),
        ...(call?.screen ? [call.screen] : []),
      ],
      menuButton: menuButton ?? null,
      sidebar: sidebar ?? null,
    }),

    fab: ({ id, icon, label, expanded, onTap }) => ({
      _tag: "Fab",
      id,
      icon,
      label,
      isExpanded: expanded,
      onTapHandlerId: registerTap(onTap),
    }),

    menuButton: ({ label, badge, onTap }) => ({
      _tag: "MenuButton",
      label,
      badge,
      onTapHandlerId: registerTap(onTap),
    }),

    addButton: ({ label, onTap }) => ({
      _tag: "AddButton",
      label,
      onTapHandlerId: registerTap(onTap),
    }),

    sidebar: ({ sections, onClose }) => ({
      _tag: "Sidebar",
      sections: sections.map((section) => ({
        title: section.title,
        rows: section.rows.map((row) => ({
          id: row.id,
          title: row.title,
          detail: row.detail,
          dot: row.dot,
          selected: row.selected,
          onSelectHandlerId:
            row.onSelect === null
              ? null
              : row.onSelectCall
                ? registerTapThenCall(row.onSelect, row.onSelectCall)
                : registerTap(row.onSelect),
        })),
      })),
      onCloseHandlerId: registerTap(onClose),
    }),

    transcript: ({
      replayNotice,
      emptyNotice,
      items,
      thinkingIndicator,
    }) => ({
      _tag: "Transcript",
      replayNotice,
      emptyNotice: replayNotice ? null : emptyNotice,
      // iOS holds back the message list while replaying a large backlog so
      // cold start shows the progress screen rather than painting row-by-row.
      items: replayNotice ? [] : items,
      thinkingIndicator: replayNotice ? null : thinkingIndicator,
    }),

    replayNotice: ({ loaded, total }) => {
      const remaining = Math.max(0, total - loaded);
      return {
        _tag: "ReplayNotice",
        loaded,
        total,
        remaining,
        label: `Loading messages… (${remaining} left)`,
        fractionCompleted: total > 0 ? Math.min(1, loaded / total) : 0,
      };
    },

    emptyNotice: ({ text }) => ({
      _tag: "EmptyNotice",
      text,
    }),

    dateSeparator: ({ id, label }) => ({
      _tag: "DateSeparator",
      id,
      label,
    }),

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
      const nativeRetry = retry
        ? { label: retry.label, onRetryHandlerId: registerTap(retry.onRetry) }
        : null;
      const names = new Set((threadLinks ?? []).map((l) => l.name));
      const nativeThreadLinks = (threadLinks ?? []).map((l) => ({
        name: l.name,
        onOpenHandlerId: registerTap(l.onOpen),
      }));
      const linked = (blocks: ReadonlyArray<BlockNode>) =>
        names.size > 0 ? linkThreadHashtags(blocks, names) : blocks;
      const nativeAttachments: ReadonlyArray<NativeAttachmentChip> = (
        attachments ?? []
      ).map((att) => ({
        kind: att.kind,
        url: att.url,
        filename: att.filename,
        label: att.label,
        onOpenHandlerId: att.onOpen
          ? registerTap(att.onOpen)
          : registerServerLink(att.url, att.filename),
        width: att.width ?? null,
        height: att.height ?? null,
      }));
      const prevGrouped = Boolean(groupedWithPrev);
      const nextGrouped = Boolean(groupedWithNext);

      if (isSecret) {
        return {
          _tag: "Bubble",
          id,
          role,
          content,
          displayText: "••••••",
          markdownBlocks: [],
          isPending,
          isSecret,
          groupedWithPrev: prevGrouped,
          groupedWithNext: nextGrouped,
          attachments: nativeAttachments,
          threadLinks: [],
          retry: nativeRetry,
          reveal: null,
        };
      }
      if (role === "assistant") {
        const { markdownBlocks, displayText } = getCachedAssistantMarkdown(
          content ?? "",
        );
        return {
          _tag: "Bubble",
          id,
          role,
          content,
          displayText,
          markdownBlocks: linked(markdownBlocks),
          isPending,
          isSecret,
          groupedWithPrev: prevGrouped,
          groupedWithNext: nextGrouped,
          attachments: nativeAttachments,
          threadLinks: nativeThreadLinks,
          retry: nativeRetry,
          reveal: reveal ? { settled: reveal.settled, from: reveal.from } : null,
        };
      }
      // The user's text shows as written unless it holds a link; one with a
      // hashtag goes as a single paragraph, so the tag can be tapped.
      const plain =
        names.size > 0 ? linkPlainThreadHashtags(content ?? "", names) : null;
      const userMarkdown = /https?:\/\/|\[[^\]]+\]\([^)\s]+\)/.test(
        content ?? "",
      )
        ? linked(getCachedAssistantMarkdown(content ?? "").markdownBlocks)
        : plain
          ? [{ type: "paragraph" as const, children: plain }]
          : [];
      return {
        _tag: "Bubble",
        id,
        role,
        content,
        displayText: content,
        markdownBlocks: userMarkdown,
        isPending,
        isSecret,
        groupedWithPrev: prevGrouped,
        groupedWithNext: nextGrouped,
        attachments: nativeAttachments,
        threadLinks: nativeThreadLinks,
        retry: nativeRetry,
        reveal: null,
      };
    },

    modalSheet: ({ title, status, content, error, onClose }) => {
      const parsed =
        status === "loaded" && content !== null
          ? getCachedAssistantMarkdown(content)
          : {
              markdownBlocks: [],
              displayText:
                status === "loading"
                  ? "Loading…"
                  : status === "error"
                    ? `Couldn't load it: ${error ?? "Unknown error"}`
                    : "",
            };
      return {
        _tag: "ModalSheet",
        title,
        status,
        content,
        displayText: parsed.displayText,
        markdownBlocks: parsed.markdownBlocks,
        error,
        onCloseHandlerId: registerTap(onClose),
      };
    },

    thinkingIndicator: ({ text }) => ({
      _tag: "ThinkingIndicator",
      text,
    }),

    threadCard: ({ id, name, title, status, meta, onCancel, onOpen }) => ({
      _tag: "ThreadCard",
      id,
      name,
      title,
      meta,
      isStopping: status === "cancelling",
      status,
      onCancelHandlerId: onCancel ? registerTap(onCancel) : null,
      onOpenHandlerId: registerTap(onOpen),
    }),

    threadSheet: ({
      threadId,
      icon,
      composer,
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
    }) => ({
      _tag: "ThreadSheet",
      threadId,
      name,
      title,
      description,
      meta,
      isFull: detent === "full",
      followups: followups.map((f) => ({
        id: f.id,
        label: f.label,
        cancelLabel: f.cancelLabel,
        onCancelHandlerId: f.onCancel ? registerTap(f.onCancel) : null,
      })),
      followupsEnded,
      items,
      runningIndicator,
      draft,
      placeholder,
      canSubmit,
      onInputHandlerId: registerInput(onInput),
      onSubmitHandlerId: registerTap(onSubmit),
      onCancelHandlerId: onCancel ? registerTap(onCancel) : null,
      onCloseHandlerId: registerTap(onClose),
      onExpandHandlerId: registerTap(onExpand),
      onCollapseHandlerId: registerTap(onCollapse),
      icon: icon ?? "🧵",
      hasComposer: composer ?? true,
    }),

    threadStep: ({ id, text, toolCalls }) => {
      const parsed = text
        ? getCachedAssistantMarkdown(text)
        : { markdownBlocks: [], displayText: "" };
      return {
        _tag: "ThreadStep",
        id,
        markdownBlocks: parsed.markdownBlocks,
        displayText: parsed.displayText,
        toolCalls: toolCalls.map((call) => ({
          key: call.key,
          label: call.label,
          failed: call.failed,
          isOpen: call.open,
          detail: call.detail,
          onToggleHandlerId: registerTap(call.onToggle),
        })),
      };
    },

    card: ({ id, tone, icon, title, subtitle, status, body, buttons, input, busy }) => ({
      _tag: "Card",
      id,
      tone,
      icon: icon ?? null,
      title,
      subtitle: subtitle ?? null,
      status: status ?? null,
      parts: body.flatMap((part): ReadonlyArray<NativeCardBodyPart> => {
        switch (part.kind) {
          case "text": {
            const parsed = getCachedAssistantMarkdown(part.markdown);
            return [
              {
                kind: "text",
                markdownBlocks: parsed.markdownBlocks,
                displayText: parsed.displayText,
              },
            ];
          }
          case "code":
            return [
              {
                kind: "code",
                text: part.text,
                language: part.language ?? null,
                maxLines: part.maxLines ?? null,
              },
            ];
          case "diff":
            return [{ kind: "diff", text: part.text }];
          case "keyValue":
            return [{ kind: "keyValue", rows: part.rows }];
          default:
            return [];
        }
      }),
      buttons: buttons.map((b) => ({
        id: b.id,
        label: b.label,
        style: b.style,
        disabled: busy || b.disabled,
        onPressHandlerId: registerTap(b.onPress),
      })),
      input: input
        ? {
            placeholder: input.placeholder,
            submitLabel: input.submitLabel,
            disabled: input.disabled === true,
            onSubmitHandlerId: registerInput(input.onSubmit),
          }
        : null,
      busy,
    }),

    threadNote: ({ text, role, tone }) => ({
      _tag: "ThreadNote",
      text,
      role,
      tone: tone ?? null,
    }),

    questionOptionsBar: ({
      messageId,
      prompt,
      options,
      dismissText,
      onDismiss,
    }) => ({
      _tag: "QuestionOptionsBar",
      messageId,
      prompt,
      options: options.map((opt) => ({
        label: opt.label,
        onSelectHandlerId: registerTap(opt.onSelect),
      })),
      dismissText: dismissText ?? null,
      onDismissHandlerId: registerTap(onDismiss),
    }),

    intentRail: ({ candidates, onClose }) => ({
      _tag: "IntentRail",
      candidates: candidates.map((c) => ({
        id: c.id,
        label: c.label,
        scorePercent: c.scorePercent,
        isPicked: c.isPicked,
        isAuto: c.isAuto,
        onSelectHandlerId: registerTap(c.onSelect),
      })),
      onCloseHandlerId: onClose ? registerTap(onClose) : registerRailClose(),
    }),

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
      const toggleHandlerId = registerTap(onToggleRail);
      const highlightSpans: AttributedHighlightSpan[] = [];

      if (segments) {
        let cursor = 0;
        for (const seg of segments) {
          const length = seg.text.length; // JS string length is UTF-16 code units, matching NSRange!
          if (seg.matched) {
            highlightSpans.push({
              location: cursor,
              length,
              text: seg.text,
              emoji: matchedEmoji,
              onTapHandlerId: toggleHandlerId,
            });
          }
          cursor += length;
        }
      }

      return {
        _tag: "AttributedComposer",
        draft,
        placeholder,
        highlightSpans,
        predictedIntentSkill: predictedIntent?.skill ?? null,
        predictedIntentLabel: predictedIntent?.label ?? null,
        predictedIntentScorePercent: predictedIntent?.scorePercent ?? null,
        predictedIntentIsPicked: Boolean(predictedIntent?.isPicked),
        intentRail,
        showRailToggle,
        onToggleRailHandlerId: toggleHandlerId,
        onInputHandlerId: registerInput(onInput),
        onSubmitHandlerId: registerTap(onSubmit),
        canSubmit,
        threadSuggestions: (threadSuggestions ?? []).map((s) => ({
          name: s.name,
          title: s.title,
          onSelectHandlerId: registerTap(s.onSelect),
        })),
        showSend,
        focused,
        onFocusHandlerId: registerTap(onFocus),
        onBlurHandlerId: registerTap(onBlur),
        voice: voice
          ? {
              label: voice.label,
              onPressHandlerId: registerTap(voice.onPress),
              onReleaseHandlerId: registerTap(voice.onRelease),
              onCancelHandlerId: registerTap(voice.onCancel),
              cancelSlide: VOICE_CANCEL_SLIDE,
              recording: voice.recording
                ? {
                    elapsed: voice.recording.elapsed,
                    starting: voice.recording.starting,
                    cancelHint: voice.recording.cancelHint,
                  }
                : null,
            }
          : null,
        addButton: addButton ?? null,
      };
    },
  };

  return ui;
};

// ── Semantic Inspection Helpers for Tests & Accessibility ─────────────────

/**
 * Extracts the visible text of an `IosNativeNode` screen in visual order.
 * On iOS, the transcript is inverted (newest message first in document order
 * when using the inverted scroll view, or chronological in standard scroll view).
 * Here we emit bubbles newest-first when `inverted` is true (matching the iOS
 * inverted transcript convention) or chronological by default.
 */
export const extractIosScreenText = (
  root: IosNativeNode,
  options?: { readonly invertedTranscript?: boolean },
): string => {
  if (root._tag !== "Screen") return "";
  if (root.isReplaying) {
    if (
      root.transcript._tag === "Transcript" &&
      root.transcript.replayNotice?._tag === "ReplayNotice"
    ) {
      return root.transcript.replayNotice.label;
    }
    return "";
  }

  const parts: string[] = [];
  if (root.transcript._tag === "Transcript") {
    if (root.transcript.emptyNotice?._tag === "EmptyNotice") {
      parts.push(root.transcript.emptyNotice.text);
    }
    const items = options?.invertedTranscript
      ? [...root.transcript.items].reverse()
      : root.transcript.items;
    for (const item of items) {
      if (item._tag === "Bubble") {
        parts.push(item.displayText);
        for (const att of item.attachments) {
          parts.push(att.label);
        }
        if (item.retry) parts.push(item.retry.label);
      } else if (item._tag === "ThreadCard") {
        if (item.name) parts.push(`🧵 #${item.name}`, item.title, item.meta);
        else parts.push(`🧵 ${item.title}`, item.meta);
      } else if (item._tag === "ThreadNote") {
        // A note in the chat itself (the microphone was refused).
        parts.push(item.text);
      } else if (item._tag === "Card") {
        parts.push(...cardText(item));
      }
    }
    if (root.transcript.thinkingIndicator?._tag === "ThinkingIndicator") {
      parts.push(root.transcript.thinkingIndicator.text);
    }
  }

  parts.push(...callChromeText(root));

  if (root.footer._tag === "QuestionOptionsBar") {
    parts.push(root.footer.prompt);
    for (const opt of root.footer.options) {
      parts.push(opt.label);
    }
    parts.push(root.footer.dismissText ?? "✕");
  }

  if (root.sidebar?._tag === "Sidebar") {
    for (const section of root.sidebar.sections) {
      if (section.title !== null) parts.push(section.title);
      for (const row of section.rows) parts.push(row.title, row.detail);
    }
  }

  if (root.threadSheet?._tag === "ThreadSheet") {
    parts.push(...threadSheetText(root.threadSheet));
  }

  if (root.modalSheet?._tag === "ModalSheet") {
    parts.push(root.modalSheet.title);
    if (root.modalSheet.displayText) {
      parts.push(root.modalSheet.displayText);
    }
  }

  return parts.join("\n");
};

/** A card's visible text: its header, body, status and buttons. */
const cardText = (
  card: Extract<IosNativeNode, { readonly _tag: "Card" }>,
): ReadonlyArray<string> => {
  const parts = [card.icon ? `${card.icon} ${card.title}` : card.title];
  if (card.subtitle) parts.push(card.subtitle);
  for (const part of card.parts) {
    if (part.kind === "text") parts.push(part.displayText);
    else if (part.kind === "code" || part.kind === "diff") parts.push(part.text);
    else for (const row of part.rows) parts.push(`${row.key}: ${row.value}`);
  }
  if (card.status) parts.push(card.status);
  for (const button of card.buttons) parts.push(button.label);
  return parts;
};

/** The Call button's label, then the call bar's lines and buttons. */
const callChromeText = (
  root: Extract<IosNativeNode, { readonly _tag: "Screen" }>,
): ReadonlyArray<string> => {
  const parts: string[] = [];
  if (root.callButton?._tag === "Fab") parts.push(root.callButton.label);
  for (const node of root.callBar) {
    if (node._tag === "ThreadNote") parts.push(node.text);
    else if (node._tag === "ThinkingIndicator") parts.push(node.text);
    else if (node._tag === "QuestionOptionsBar") {
      for (const opt of node.options) parts.push(opt.label);
      parts.push(node.dismissText ?? "✕");
    } else if (node._tag === "CallPill") parts.push(node.text);
    else if (node._tag === "CallScreen") {
      parts.push(
        [node.title, node.time, node.details].filter(Boolean).join(" · "),
      );
      if (node.notice) parts.push(node.notice);
      if (node.failure) parts.push(node.failure);
      for (const line of node.lines) parts.push(line.text);
      for (const control of node.controls) parts.push(control.label);
    }
  }
  return parts;
};

/** The call chrome's handler for `label`: a button the call bar draws. */
const findCallChromeHandler = (
  root: Extract<IosNativeNode, { readonly _tag: "Screen" }>,
  label: string,
): number | null => {
  if (root.callButton?._tag === "Fab" && root.callButton.label === label) {
    return root.callButton.onTapHandlerId;
  }
  for (const node of root.callBar) {
    if (node._tag === "CallPill" && label === node.text) {
      return node.onOpenHandlerId;
    }
    if (node._tag === "CallScreen") {
      const control = node.controls.find((c) => c.label === label);
      if (control) return control.onSelectHandlerId;
      if (label === "Minimize" && node.onMinimizeHandlerId !== null) {
        return node.onMinimizeHandlerId;
      }
    }
    if (node._tag !== "QuestionOptionsBar") continue;
    const option = node.options.find((o) => o.label === label);
    if (option) return option.onSelectHandlerId;
    if (node.dismissText !== null && node.dismissText === label) {
      return node.onDismissHandlerId;
    }
  }
  return null;
};

/** A thread sheet's visible text, in order (the header, then its items). */
const threadSheetText = (
  sheet: Extract<IosNativeNode, { readonly _tag: "ThreadSheet" }>,
): ReadonlyArray<string> => {
  const parts = sheet.name
    ? [`🧵 #${sheet.name}`, sheet.title]
    : [`🧵 ${sheet.title}`];
  if (sheet.description) parts.push(sheet.description);
  parts.push(sheet.meta);
  for (const followup of sheet.followups) parts.push(followup.label);
  if (sheet.followupsEnded !== null) parts.push(sheet.followupsEnded);
  for (const item of sheet.items) {
    if (item._tag === "Bubble") parts.push(item.displayText);
    else if (item._tag === "ThreadNote") parts.push(item.text);
    else if (item._tag === "ThreadStep") {
      if (item.displayText) parts.push(item.displayText);
      for (const call of item.toolCalls) {
        parts.push(call.label);
        if (call.detail !== null) parts.push(call.detail);
      }
    }
  }
  if (sheet.runningIndicator?._tag === "ThinkingIndicator") {
    parts.push(sheet.runningIndicator.text);
  }
  return parts;
};

/** The input handler of the open thread sheet's composer, if any. */
export const findIosThreadSheetInputHandler = (
  root: IosNativeNode,
): number | null =>
  root._tag === "Screen" && root.threadSheet?._tag === "ThreadSheet"
    ? root.threadSheet.onInputHandlerId
    : null;

export const isIosComposerVisible = (root: IosNativeNode): boolean =>
  root._tag === "Screen" &&
  !root.isReplaying &&
  root.footer._tag === "AttributedComposer";

export const findIosTapHandlerByLabel = (
  root: IosNativeNode,
  label: string,
): number | null => {
  if (root._tag !== "Screen" || root.isReplaying) return null;
  const sheet = root.threadSheet;
  if (sheet?._tag === "ThreadSheet") {
    // The open sheet covers the chat: only its own controls answer.
    if (label === "Close thread" || label === "Close") {
      return sheet.onCloseHandlerId;
    }
    if (label === "Send to the thread") return sheet.onSubmitHandlerId;
    if (label === "Expand thread") return sheet.onExpandHandlerId;
    if (label === "Collapse thread") return sheet.onCollapseHandlerId;
    if (sheet.onCancelHandlerId !== null && label === `Stop ${sheet.title}`) {
      return sheet.onCancelHandlerId;
    }
    const followup = sheet.followups.find((f) => f.cancelLabel === label);
    if (followup) return followup.onCancelHandlerId;
    for (const item of sheet.items) {
      if (item._tag !== "ThreadStep") continue;
      const call = item.toolCalls.find((c) => c.label === label);
      if (call) return call.onToggleHandlerId;
    }
    return null;
  }
  if (root.sidebar?._tag === "Sidebar") {
    // The open drawer covers the chat: its rows, or its scrim to close it.
    if (label === "Close threads" || label === "Close") {
      return root.sidebar.onCloseHandlerId;
    }
    for (const section of root.sidebar.sections) {
      const row = section.rows.find((r) => r.title === label);
      if (row) return row.onSelectHandlerId;
    }
    return null;
  }
  if (
    root.menuButton?._tag === "MenuButton" &&
    label === root.menuButton.label
  ) {
    return root.menuButton.onTapHandlerId;
  }
  if (
    root.footer._tag === "AttributedComposer" &&
    root.footer.addButton?._tag === "AddButton" &&
    label === root.footer.addButton.label
  ) {
    return root.footer.addButton.onTapHandlerId;
  }
  if (root.modalSheet?._tag === "ModalSheet") {
    if (
      label === "Close" ||
      label === "Close sheet" ||
      label === root.modalSheet.title
    ) {
      return root.modalSheet.onCloseHandlerId;
    }
  }
  if (root.transcript._tag === "Transcript") {
    for (const item of root.transcript.items) {
      if (item._tag === "Bubble") {
        const tag = item.threadLinks.find((l) => `#${l.name}` === label);
        if (tag) return tag.onOpenHandlerId;
        if (item.retry && item.retry.label === label) {
          return item.retry.onRetryHandlerId;
        }
        for (const att of item.attachments) {
          if (
            att.onOpenHandlerId !== null &&
            (att.label === label ||
              att.filename === label ||
              att.url === label)
          ) {
            return att.onOpenHandlerId;
          }
        }
      } else if (item._tag === "Card") {
        const button = item.buttons.find((b) => b.label === label && !b.disabled);
        if (button) return button.onPressHandlerId;
      } else if (item._tag === "ThreadCard") {
        // A thread card: its ✕ by the label VoiceOver reads (`Stop <title>`),
        // and the card itself by its title or `🧵 #name` (opens its sheet).
        if (item.onCancelHandlerId !== null && label === `Stop ${item.title}`) {
          return item.onCancelHandlerId;
        }
        if (
          label === `🧵 ${item.title}` ||
          (item.name !== null && label === `🧵 #${item.name}`)
        ) {
          return item.onOpenHandlerId;
        }
      }
    }
  }
  const callHandler = findCallChromeHandler(root, label);
  if (callHandler !== null) return callHandler;
  if (root.footer._tag === "QuestionOptionsBar") {
    if (
      label === "✕" ||
      label === "Dismiss question" ||
      (root.footer.dismissText !== null && label === root.footer.dismissText)
    ) {
      return root.footer.onDismissHandlerId;
    }
    const match = root.footer.options.find((o) => o.label === label);
    if (match) return match.onSelectHandlerId;
  }
  if (root.footer._tag === "AttributedComposer") {
    if (label === "Send") return root.footer.onSubmitHandlerId;
    const suggestion = root.footer.threadSuggestions.find(
      (s) => label === `Insert #${s.name}`,
    );
    if (suggestion) return suggestion.onSelectHandlerId;
    if (
      label === "Change intention" ||
      (root.footer.predictedIntentSkill !== null &&
        label === root.footer.predictedIntentSkill) ||
      (root.footer.predictedIntentLabel !== null &&
        label === root.footer.predictedIntentLabel)
    ) {
      return root.footer.onToggleRailHandlerId;
    }
    if (root.footer.intentRail?._tag === "IntentRail") {
      if (
        label === "Close" ||
        label === "Close sheet" ||
        label === "Close intent sheet"
      ) {
        return root.footer.intentRail.onCloseHandlerId;
      }
      const chip = root.footer.intentRail.candidates.find(
        (c) =>
          c.label === label ||
          c.id === label ||
          `${c.label} ${c.scorePercent}%` === label,
      );
      if (chip) return chip.onSelectHandlerId;
    }
  }
  return null;
};
