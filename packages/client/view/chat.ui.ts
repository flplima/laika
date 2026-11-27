/**
 * UI-Agnostic Semantic Declarative Algebra (`UiBuilder`)
 *
 * Replaces:
 * - packages/web/src/chat/ChatPane.tsx (React DOM)
 *
 * How Option B works:
 * 1. `UiBuilder<Node, Msg>` defines the semantic primitives of Laika's interface
 *    with zero DOM or React imports.
 * 2. `viewChat(model, ui)` is a pure function that computes the entire declarative
 *    view tree (ordered messages, replay screen, active question options bar,
 *    intention chip rail, and inline-highlighted composer) using `UiBuilder`.
 * 3. Target bindings implement `UiBuilder`:
 *    - `chat.react-binding.ts` implements `UiBuilder<ReactNode, Message>` (React, web).
 *    - `ios-native-binding.ts` implements `UiBuilder<IosNativeNode, Message>`,
 *      emitting a Schema-serializable native view tree with an O(1) handler table
 *      for SwiftUI/UIKit (`UITextView` with native `NSAttributedString` pills).
 */

import {
  autoRoutedCandidate,
  candidateLabel,
  draftSegments,
  type DraftSegment,
} from "../client-core/classify";
import { orderMessagesForDisplay } from "../client-core/order-messages";
import {
  threadCardLine,
  visibleThreadCards,
} from "../client-core/thread-cards";
import type { Message as LegacyMessage } from "../client-core/message";
import {
  INITIAL_MESSAGE_PAGE_SIZE,
  Message,
  type ChatMessage,
  type Model,
} from "./chat.model";

// ── Semantic Primitive Props ──────────────────────────────────────────────

export type ConnectionBadgeStatus =
  | "loading"
  | "connecting"
  | "online"
  | "offline";

export interface ScreenProps<Node> {
  readonly connectionStatus: ConnectionBadgeStatus;
  readonly transcript: Node;
  readonly footer: Node;
  readonly modalSheet?: Node | null;
  /**
   * The node name of the server in use, only when the client holds two or
   * more servers: a small, quiet label. Null with one server.
   */
  readonly serverLabel?: string | null;
}

export interface TranscriptProps<Node, Msg = Message> {
  readonly replayNotice: Node | null;
  readonly emptyNotice: Node | null;
  readonly bubbles: ReadonlyArray<Node>;
  /**
   * Running agent threads, NEWEST first; empty when none. They are pinned
   * at the top of the chat, over the transcript, so they stay in view while
   * scrolling. Two or more pile up like stacked snackbars: the newest in
   * front, the rest peeking out behind, until the pile is fanned out.
   */
  readonly threadCards: ReadonlyArray<Node>;
  /** The pile is fanned out. Always true-ish for a single card. */
  readonly threadStackExpanded: boolean;
  /** Fans the pile out or back; null with fewer than two cards. */
  readonly onToggleThreadStack: Msg | null;
  /** The pile's toggle label: `+2 more` or `Show less`. */
  readonly threadStackToggleLabel: string | null;
  readonly thinkingIndicator: Node | null;
}

export interface ReplayNoticeProps {
  readonly loaded: number;
  readonly total: number;
}

export interface EmptyNoticeProps {
  readonly text: string;
}

export interface BubbleAttachmentItem<Msg = Message> {
  readonly kind: "markdown" | "image" | "audio" | "url";
  readonly url: string;
  readonly filename: string;
  readonly label: string;
  readonly onOpen: Msg | null;
}

export interface BubbleProps<Msg = Message> {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly content: string;
  readonly isPending: boolean;
  readonly isSecret: boolean;
  readonly groupedWithPrev?: boolean;
  readonly groupedWithNext?: boolean;
  readonly attachments?: ReadonlyArray<BubbleAttachmentItem<Msg>>;
}

export interface ModalSheetProps<Msg = Message> {
  readonly title: string;
  readonly status: "loading" | "loaded" | "error";
  readonly content: string | null;
  readonly error: string | null;
  readonly onClose: Msg;
}

export interface ThinkingIndicatorProps {
  readonly text: string;
}

export interface ThreadCardProps<Msg> {
  readonly id: string;
  readonly title: string;
  /** `stopping` after ✕, until the server confirms. */
  readonly status: "running" | "stopping";
  readonly steps: number;
  readonly progress: string | null;
  /** One line with all of the above, for text-only surfaces. */
  readonly line: string;
  /** Null while stopping: the ✕ was already pressed. */
  readonly onCancel: Msg | null;
  /** Open: the card lists its steps. */
  readonly expanded: boolean;
  /** The latest steps, oldest first, one line each. */
  readonly stepLines: ReadonlyArray<string>;
  /** Tapping the card opens or closes its steps. */
  readonly onToggle: Msg;
}

export interface QuestionOptionItem<Msg> {
  readonly label: string;
  readonly onSelect: Msg;
}

export interface QuestionOptionsBarProps<Msg> {
  readonly messageId: string;
  readonly prompt: string;
  readonly options: ReadonlyArray<QuestionOptionItem<Msg>>;
  readonly onDismiss: Msg;
}

export interface IntentChipItem<Msg> {
  readonly id: string;
  readonly label: string;
  readonly scorePercent: number;
  readonly isPicked: boolean;
  readonly isAuto: boolean;
  readonly onSelect: Msg;
}

export interface IntentRailProps<Msg> {
  readonly candidates: ReadonlyArray<IntentChipItem<Msg>>;
  readonly onClose?: Msg;
}

export interface PredictedIntentBadge {
  readonly id: string;
  readonly skill: string;
  readonly label: string;
  readonly scorePercent: number;
  readonly isPicked: boolean;
  readonly isAuto: boolean;
}

export interface ComposerProps<Node, Msg> {
  readonly draft: string;
  readonly placeholder: string;
  /** Non-null when inline intention highlighting applies (`what's the [weather 🌦️]`). */
  readonly segments: ReadonlyArray<DraftSegment> | null;
  readonly matchedEmoji: string | null;
  /** Single predicted/active intent shown on the left side of the Send button (`todoist`). */
  readonly predictedIntent?: PredictedIntentBadge | null;
  readonly intentRail: Node | null;
  readonly showRailToggle: boolean;
  readonly onToggleRail: Msg;
  readonly onInput: (value: string) => Msg;
  readonly onSubmit: Msg;
  readonly canSubmit: boolean;
}

// ── The UI-Agnostic Builder Contract (Tagless Final) ──────────────────────

export interface UiBuilder<Node, Msg> {
  readonly screen: (props: ScreenProps<Node>) => Node;
  readonly transcript: (props: TranscriptProps<Node, Msg>) => Node;
  readonly replayNotice: (props: ReplayNoticeProps) => Node;
  readonly emptyNotice: (props: EmptyNoticeProps) => Node;
  readonly bubble: (props: BubbleProps<Msg>) => Node;
  readonly thinkingIndicator: (props: ThinkingIndicatorProps) => Node;
  readonly threadCard: (props: ThreadCardProps<Msg>) => Node;
  readonly questionOptionsBar: (props: QuestionOptionsBarProps<Msg>) => Node;
  readonly intentRail: (props: IntentRailProps<Msg>) => Node;
  readonly composer: (props: ComposerProps<Node, Msg>) => Node;
  readonly modalSheet?: (props: ModalSheetProps<Msg>) => Node;
}

// ── Shared View Helpers ───────────────────────────────────────────────────

/** The thread pile's state: fanned out or not, and its toggle. */
const threadStackProps = (model: Model) => {
  const count = visibleThreadCards(model.threads ?? []).length;
  if (count < 2) {
    return {
      threadStackExpanded: true,
      onToggleThreadStack: null,
      threadStackToggleLabel: null,
    };
  }
  const open = Boolean(model.threadStackOpen);
  return {
    threadStackExpanded: open,
    onToggleThreadStack: Message.ToggledThreadStack(),
    threadStackToggleLabel: open ? "Show less" : `+${count - 1} more`,
  };
};

interface ActiveQuestion {
  readonly messageId: string;
  readonly prompt: string;
  readonly actions: ReadonlyArray<string>;
}

/**
 * Finds the newest unanswered question asked AFTER `serverInitializedAt`.
 * Historical questions from before this session caught up never hijack the
 * composer (enforcing the invariant discovered by `statecharts/chat-journey.machine.json`).
 */
export const findActiveQuestion = (
  orderedMessages: ReadonlyArray<ChatMessage>,
  serverInitializedAt: number | null,
): ActiveQuestion | null => {
  if (serverInitializedAt === null) return null;

  for (let i = orderedMessages.length - 1; i >= 0; i--) {
    const msg = orderedMessages[i];
    if (!msg || msg.role !== "assistant" || !msg.metadata) continue;
    const createdMs = Date.parse(msg.createdAt);
    if (Number.isFinite(createdMs) && createdMs < serverInitializedAt) {
      continue;
    }
    try {
      const meta = JSON.parse(msg.metadata) as {
        actions?: unknown;
        answered?: boolean;
      };
      if (
        !meta.answered &&
        Array.isArray(meta.actions) &&
        meta.actions.length > 0 &&
        meta.actions.every((a): a is string => typeof a === "string")
      ) {
        return {
          messageId: msg.id,
          prompt: msg.content,
          actions: meta.actions,
        };
      }
    } catch {
      continue;
    }
  }
  return null;
};

const toConnectionBadge = (
  connection: Model["connection"],
): ConnectionBadgeStatus => {
  switch (connection._tag) {
    case "ConnectingToLocalDatabase":
    case "ResettingDatabase":
      return "loading";
    case "ConnectingToServer":
      return "connecting";
    case "Connected":
      return "online";
    case "Disconnected":
      return "offline";
  }
};

const parseBubbleAttachments = (
  metadata: string | null | undefined,
): ReadonlyArray<BubbleAttachmentItem<Message>> => {
  if (!metadata) return [];
  try {
    const parsed = JSON.parse(metadata) as {
      attachments?: ReadonlyArray<{
        kind?: string;
        url?: string;
        filename?: string;
        title?: string;
      }>;
    };
    if (!Array.isArray(parsed.attachments)) return [];
    const items: BubbleAttachmentItem<Message>[] = [];
    for (const raw of parsed.attachments) {
      if (!raw || typeof raw.url !== "string" || !raw.url) continue;
      const kind =
        raw.kind === "markdown" ||
        raw.kind === "image" ||
        raw.kind === "audio" ||
        raw.kind === "url"
          ? raw.kind
          : "url";
      const filename =
        typeof raw.filename === "string" && raw.filename
          ? raw.filename
          : typeof raw.title === "string" && raw.title
            ? raw.title
            : kind === "markdown"
              ? "document.md"
              : raw.url;
      const label =
        kind === "markdown"
          ? `📄 ${filename}`
          : kind === "audio"
            ? `🎙 ${filename}`
            : `🔗 ${filename}`;
      items.push({
        kind,
        url: raw.url,
        filename,
        label,
        onOpen:
          kind === "markdown"
            ? Message.OpenedAttachmentSheet({
                url: raw.url,
                title: filename,
              })
            : null,
      });
    }
    return items;
  } catch {
    return [];
  }
};

// ── The Single Declarative View Function (100% Shared by Web & iOS) ───────

export const viewChat = <Node>(
  model: Model,
  ui: UiBuilder<Node, Message>,
): Node => {
  const ordered = orderMessagesForDisplay(
    model.messages as unknown as LegacyMessage[],
    model.pendingMessages as unknown as LegacyMessage[],
  ) as unknown as ReadonlyArray<ChatMessage>;
  const visibleLimit = model.visibleCount ?? INITIAL_MESSAGE_PAGE_SIZE;
  const visibleOrdered =
    ordered.length > visibleLimit ? ordered.slice(-visibleLimit) : ordered;

  const activeQuestion: ActiveQuestion | null =
    model.composerMode._tag === "AnsweringQuestion"
      ? {
          messageId: model.composerMode.messageId,
          prompt: model.composerMode.prompt,
          actions: model.composerMode.actions,
        }
      : model.replay
        ? null
        : findActiveQuestion(ordered, model.serverInitializedAt);

  // Intention classification & inline highlight calculation
  const autoCandidate = autoRoutedCandidate(model.classifyResult);
  const segments = model.intentOverride
    ? null
    : draftSegments(model.draft, model.classifyResult, autoCandidate);
  const matchedEmoji =
    segments && autoCandidate?.emoji ? autoCandidate.emoji : null;

  const hasCandidates =
    model.classifyResult.available &&
    model.classifyResult.candidates.length > 0;
  const activeCandidate =
    model.intentOverride ??
    autoCandidate ??
    (hasCandidates ? (model.classifyResult.candidates[0] ?? null) : null);
  const predictedIntent: PredictedIntentBadge | null = activeCandidate
    ? {
        id: activeCandidate.id,
        skill: activeCandidate.skill,
        label: candidateLabel(activeCandidate),
        scorePercent: Math.round(activeCandidate.score * 100),
        isPicked: model.intentOverride?.id === activeCandidate.id,
        isAuto:
          model.intentOverride === null &&
          autoCandidate?.id === activeCandidate.id,
      }
    : null;
  const showRail = hasCandidates && model.railOpen;

  const intentRailNode = showRail
    ? ui.intentRail({
        candidates: model.classifyResult.candidates.map((candidate) => ({
          id: candidate.id,
          label: candidateLabel(candidate),
          scorePercent: Math.round(candidate.score * 100),
          isPicked: model.intentOverride?.id === candidate.id,
          isAuto:
            model.intentOverride === null && autoCandidate?.id === candidate.id,
          onSelect: Message.SelectedIntentCandidate({ candidate }),
        })),
        onClose: Message.ToggledIntentRail(),
      })
    : null;

  // Footer: either the active Question Options Bar or the Composer
  const footerNode = activeQuestion
    ? ui.questionOptionsBar({
        messageId: activeQuestion.messageId,
        prompt: activeQuestion.prompt,
        options: activeQuestion.actions.map((option) => ({
          label: option,
          onSelect: Message.TappedQuestionOption({
            messageId: activeQuestion.messageId,
            option,
          }),
        })),
        onDismiss: Message.DismissedQuestion({
          messageId: activeQuestion.messageId,
        }),
      })
    : ui.composer({
        draft: model.draft,
        placeholder:
          model.composerMode._tag === "AwaitingSecret"
            ? "Enter secret..."
            : "Type a message...",
        segments,
        matchedEmoji,
        predictedIntent,
        intentRail: intentRailNode,
        showRailToggle: predictedIntent !== null,
        onToggleRail: Message.ToggledIntentRail(),
        onInput: (value) => Message.ChangedDraft({ value }),
        onSubmit: Message.SubmittedDraft(),
        canSubmit: model.draft.trim().length > 0,
      });

  const transcriptNode = ui.transcript({
    replayNotice: model.replay
      ? ui.replayNotice({
          loaded: model.replay.loaded,
          total: model.replay.total,
        })
      : null,
    emptyNotice:
      ordered.length === 0 && !model.replay
        ? ui.emptyNotice({ text: "Nothing here yet. Say something." })
        : null,
    bubbles: visibleOrdered.map((m, idx) => {
      const prev = idx > 0 ? visibleOrdered[idx - 1] : undefined;
      const next =
        idx < visibleOrdered.length - 1 ? visibleOrdered[idx + 1] : undefined;
      const groupedWithPrev = prev !== undefined && prev.role === m.role;
      const groupedWithNext = next !== undefined && next.role === m.role;
      const attachments = parseBubbleAttachments(m.metadata);
      return ui.bubble({
        id: m.id,
        role: m.role,
        content: m.content,
        isPending: Boolean(m.pending),
        isSecret: m.type === "secret",
        groupedWithPrev,
        groupedWithNext,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    }),
    ...threadStackProps(model),
    threadCards: [...visibleThreadCards(model.threads ?? [])].reverse().map((card) =>
      ui.threadCard({
        id: card.id,
        title: card.title,
        status: card.state === "cancelling" ? "stopping" : "running",
        steps: card.steps,
        progress: card.progress,
        line: threadCardLine(card),
        onCancel:
          card.state === "running"
            ? Message.ClickedCancelThread({ threadId: card.id })
            : null,
        expanded: (model.expandedThreadIds ?? []).includes(card.id),
        stepLines: card.stepLines,
        onToggle: Message.ToggledThreadCard({ threadId: card.id }),
      }),
    ),
    thinkingIndicator: model.thinking
      ? ui.thinkingIndicator({ text: model.thinking })
      : null,
  });

  const modalSheetNode =
    model.activeSheet && ui.modalSheet
      ? ui.modalSheet({
          title: model.activeSheet.title,
          status: model.activeSheet.status,
          content: model.activeSheet.content,
          error: model.activeSheet.error,
          onClose: Message.ClosedAttachmentSheet(),
        })
      : null;

  return ui.screen({
    connectionStatus: toConnectionBadge(model.connection),
    transcript: transcriptNode,
    footer: footerNode,
    modalSheet: modalSheetNode,
    serverLabel: model.serverNode ?? null,
  });
};
