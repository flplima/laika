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
import type {
  AttributedHighlightSpan,
  IosNativeNode,
  NativeAttachmentChip,
} from "./chat.ios-nodes.schema";
import { Message, type Model } from "./chat.model";
import { viewChat, type UiBuilder } from "./chat.ui";

// ── Markdown Plain-Text Extraction for Native Accessibility & Display ─────

const inlineToPlainText = (nodes: ReadonlyArray<InlineNode>): string =>
  nodes
    .map((node): string => {
      switch (node.type) {
        case "text":
        case "inlineCode":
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
  /** Invoked by Swift `UITextViewDelegate.textViewDidChange` for `onInputHandlerId`. */
  readonly dispatchInput: (
    handlerId: number,
    text: string,
  ) => Option.Option<Message>;
  /** JSON serialization for JavaScriptCore bridge transport. */
  readonly toJSON: () => string;
}


export const renderIosNativeTree = (model: Model): IosNativeRenderSnapshot => {
  let nextHandlerId = 1;
  const tapHandlers = new Map<number, Message>();
  const inputHandlers = new Map<number, (text: string) => Message>();

  const registerTap = (msg: Message): number => {
    const id = nextHandlerId++;
    tapHandlers.set(id, msg);
    return id;
  };

  const registerInput = (fn: (text: string) => Message): number => {
    const id = nextHandlerId++;
    inputHandlers.set(id, fn);
    return id;
  };

  const ui: UiBuilder<IosNativeNode, Message> = {
    screen: ({ connectionStatus, transcript, footer, modalSheet, serverLabel }) => ({
      _tag: "Screen",
      connectionStatus,
      isReplaying:
        transcript._tag === "Transcript" && transcript.replayNotice !== null,
      transcript,
      footer,
      modalSheet: modalSheet ?? null,
      serverLabel: serverLabel ?? null,
    }),

    transcript: ({
      replayNotice,
      emptyNotice,
      bubbles,
      threadCards,
      threadStackExpanded,
      onToggleThreadStack,
      threadStackToggleLabel,
      thinkingIndicator,
    }) => ({
      _tag: "Transcript",
      replayNotice,
      emptyNotice: replayNotice ? null : emptyNotice,
      // iOS holds back the message list while replaying a large backlog so
      // cold start shows the progress screen rather than painting row-by-row.
      bubbles: replayNotice ? [] : bubbles,
      threadCards: replayNotice ? [] : threadCards,
      threadStackExpanded,
      onToggleThreadStackHandlerId: onToggleThreadStack
        ? registerTap(onToggleThreadStack)
        : null,
      threadStackToggleLabel,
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
      const nativeAttachments: ReadonlyArray<NativeAttachmentChip> = (
        attachments ?? []
      ).map((att) => ({
        kind: att.kind,
        url: att.url,
        filename: att.filename,
        label: att.label,
        onOpenHandlerId: att.onOpen ? registerTap(att.onOpen) : null,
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
          markdownBlocks,
          isPending,
          isSecret,
          groupedWithPrev: prevGrouped,
          groupedWithNext: nextGrouped,
          attachments: nativeAttachments,
        };
      }
      const userMarkdown = /https?:\/\/|\[[^\]]+\]\([^)\s]+\)/.test(
        content ?? "",
      )
        ? getCachedAssistantMarkdown(content ?? "").markdownBlocks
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

    threadCard: ({
      id,
      title,
      status,
      steps,
      progress,
      onCancel,
      expanded,
      stepLines,
      onToggle,
    }) => ({
      _tag: "ThreadCard",
      id,
      title,
      meta: [
        status === "stopping"
          ? "stopping…"
          : steps === 1
            ? "1 step"
            : `${steps} steps`,
        progress,
      ]
        .filter(Boolean)
        .join(" · "),
      isStopping: status === "stopping",
      onCancelHandlerId: onCancel ? registerTap(onCancel) : null,
      isExpanded: expanded,
      stepLines,
      onToggleHandlerId: registerTap(onToggle),
    }),

    questionOptionsBar: ({ messageId, prompt, options, onDismiss }) => ({
      _tag: "QuestionOptionsBar",
      messageId,
      prompt,
      options: options.map((opt) => ({
        label: opt.label,
        onSelectHandlerId: registerTap(opt.onSelect),
      })),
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
      onCloseHandlerId: registerTap(onClose ?? Message.ToggledIntentRail()),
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
      };
    },
  };

  const root = viewChat(model, ui);

  return {
    root,
    dispatchTap: (handlerId) => Option.fromNullishOr(tapHandlers.get(handlerId)),
    dispatchInput: (handlerId, text) => {
      const fn = inputHandlers.get(handlerId);
      return fn ? Option.some(fn(text)) : Option.none();
    },
    toJSON: () => JSON.stringify(root),
  };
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
    const bubbles = options?.invertedTranscript
      ? [...root.transcript.bubbles].reverse()
      : root.transcript.bubbles;
    for (const b of bubbles) {
      if (b._tag === "Bubble") {
        parts.push(b.displayText);
        for (const att of b.attachments) {
          parts.push(att.label);
        }
      }
    }
    // A piled-up stack shows only its front card (the rest peek out).
    const shownCards = root.transcript.threadStackExpanded
      ? root.transcript.threadCards
      : root.transcript.threadCards.slice(0, 1);
    for (const card of shownCards) {
      if (card._tag === "ThreadCard") {
        parts.push(`🧵 ${card.title}`, card.meta);
        if (card.isExpanded) parts.push(...card.stepLines);
      }
    }
    if (root.transcript.threadStackToggleLabel) {
      parts.push(root.transcript.threadStackToggleLabel);
    }
    if (root.transcript.thinkingIndicator?._tag === "ThinkingIndicator") {
      parts.push(root.transcript.thinkingIndicator.text);
    }
  }

  if (root.footer._tag === "QuestionOptionsBar") {
    parts.push(root.footer.prompt);
    for (const opt of root.footer.options) {
      parts.push(opt.label);
    }
    parts.push("✕");
  }

  if (root.modalSheet?._tag === "ModalSheet") {
    parts.push(root.modalSheet.title);
    if (root.modalSheet.displayText) {
      parts.push(root.modalSheet.displayText);
    }
  }

  return parts.join("\n");
};

export const isIosComposerVisible = (root: IosNativeNode): boolean =>
  root._tag === "Screen" &&
  !root.isReplaying &&
  root.footer._tag === "AttributedComposer";

export const findIosTapHandlerByLabel = (
  root: IosNativeNode,
  label: string,
): number | null => {
  if (root._tag !== "Screen" || root.isReplaying) return null;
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
    for (const b of root.transcript.bubbles) {
      if (b._tag === "Bubble") {
        for (const att of b.attachments) {
          if (
            att.onOpenHandlerId !== null &&
            (att.label === label ||
              att.filename === label ||
              att.url === label)
          ) {
            return att.onOpenHandlerId;
          }
        }
      }
    }
    if (
      root.transcript.onToggleThreadStackHandlerId !== null &&
      label === root.transcript.threadStackToggleLabel
    ) {
      return root.transcript.onToggleThreadStackHandlerId;
    }
    // A thread card: its ✕ by the label VoiceOver reads (`Stop <title>`),
    // and the card itself by its title (opens or closes its steps). Only the
    // front card of a pile can be tapped.
    const tappable = root.transcript.threadStackExpanded
      ? root.transcript.threadCards
      : root.transcript.threadCards.slice(0, 1);
    for (const card of tappable) {
      if (card._tag !== "ThreadCard") continue;
      if (card.onCancelHandlerId !== null && label === `Stop ${card.title}`) {
        return card.onCancelHandlerId;
      }
      if (label === `🧵 ${card.title}`) return card.onToggleHandlerId;
    }
  }
  if (root.footer._tag === "QuestionOptionsBar") {
    if (label === "✕" || label === "Dismiss question") {
      return root.footer.onDismissHandlerId;
    }
    const match = root.footer.options.find((o) => o.label === label);
    if (match) return match.onSelectHandlerId;
  }
  if (root.footer._tag === "AttributedComposer") {
    if (label === "Send") return root.footer.onSubmitHandlerId;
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
