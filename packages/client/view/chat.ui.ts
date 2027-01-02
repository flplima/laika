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
import {
  messageCardOf,
  type MessageCardPart,
  type MessageCardTone,
} from "@laika/shared/message.card";
import type { CallMessage } from "./call.model";
import { isCallCard } from "../client-core/call-card";
import {
  CALLS_UNAVAILABLE,
  callInviteOf,
  callInviteStatus,
  type CallInviteState,
} from "../client-core/call-invite";
import {
  activePromptOf,
  buttonLabelled,
  isPromptOpen,
  messagePromptOf,
} from "../client-core/message-prompt";
import { orderMessagesForDisplay } from "../client-core/order-messages";
import {
  interleaveThreadCards,
  threadCardLine,
  threadCardMeta,
  threadJobLine,
  threadSheetEntries,
  type ThreadCard,
  type ThreadCardState,
} from "../client-core/thread-cards";
import {
  hasActiveThread,
  sidebarGroups,
  type SidebarDot,
} from "../client-core/thread-sidebar";
import {
  followupEndedLine,
  followupLine,
  followupSchedule,
  isFollowupActive,
} from "../client-core/thread-followups";
import {
  mentionedThreadNames,
  threadSuggestions,
} from "../client-core/thread-hashtags";
import { dateSeparators } from "../client-core/date-separators";
import { type Reveal, revealWordsBefore } from "../client-core/reveal";
import type { Message as LegacyMessage } from "../client-core/message";
import { formatVoiceDuration } from "../client-core/services/voice-recorder.service";
import {
  APPROVAL_OUTCOME_LABELS,
  type ApprovalOutcome,
} from "@laika/shared/approvals";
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
  /** The conversation of the thread card the user opened. */
  readonly threadSheet?: Node | null;
  /**
   * The node name of the server in use, only when the client holds two or
   * more servers: a small, quiet label. Null with one server.
   */
  readonly serverLabel?: string | null;
  /** Only where the client makes calls. */
  readonly call?: CallChrome<Node>;
  /**
   * The round menu button floating at the top left, over the transcript,
   * which opens the threads drawer.
   */
  readonly menuButton?: Node | null;
  /** The threads drawer, over the chat with a scrim. Null when closed. */
  readonly sidebar?: Node | null;
}

/**
 * What a live voice call puts on the chat's screen (`viewCall` in
 * `call.ui.ts`), on the clients that make calls.
 */
export interface CallChrome<Node> {
  /**
   * The Call button, a round floating button above the composer at the
   * right. Null: no call to offer, or in one.
   */
  readonly button: Node | null;
  /** The choice of mode, above the footer. Empty unless it is open. */
  readonly bar: ReadonlyArray<Node>;
  /** The call screen, over the whole chat. Null: no call, or minimized. */
  readonly screen?: Node | null;
  /** A minimized call's pill, above the footer; it opens the screen again. */
  readonly pill?: Node | null;
  /**
   * What opens a minimized call's screen again, for the drawer's live call
   * row. Null: no call on this client, or its screen is already up.
   */
  readonly restore?: CallMessage | null;
  /** A call is not idle: the composer has no microphone meanwhile. */
  readonly busy?: boolean;
}

export interface TranscriptProps<Node> {
  readonly replayNotice: Node | null;
  readonly emptyNotice: Node | null;
  /**
   * Message bubbles and agent-thread cards, oldest first, in time order
   * (a card sits where its thread started), with a date separator before
   * the first of each day.
   */
  readonly items: ReadonlyArray<Node>;
  readonly thinkingIndicator: Node | null;
}

export interface ReplayNoticeProps {
  readonly loaded: number;
  readonly total: number;
}

export interface EmptyNoticeProps {
  readonly text: string;
}

/** The line that starts a day in the transcript: `Yesterday 08:49`. */
export interface DateSeparatorProps {
  /** One per day: stable while messages arrive. */
  readonly id: string;
  readonly label: string;
}

export interface BubbleAttachmentItem<Msg = Message> {
  readonly kind: "markdown" | "image" | "audio" | "url";
  readonly url: string;
  readonly filename: string;
  readonly label: string;
  readonly onOpen: Msg | null;
  /** An image's size in pixels, when the server said: its shape before it loads. */
  readonly width?: number;
  readonly height?: number;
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
  /**
   * The known threads the content mentions: each `#name` (outside code and
   * links) opens its thread's sheet.
   */
  readonly threadLinks?: ReadonlyArray<ThreadLinkItem<Msg>>;
  /** A voice message that failed to send: its Retry button. */
  readonly retry?: BubbleRetryItem<Msg> | null;
  /**
   * The text is appearing: its words fade in one after another. Absent: it
   * is drawn at once, as history is.
   */
  readonly reveal?: Reveal;
}

export interface BubbleRetryItem<Msg> {
  readonly label: string;
  readonly onRetry: Msg;
}

export interface ThreadLinkItem<Msg> {
  readonly name: string;
  readonly onOpen: Msg;
}

/** A name offered while a `#…` is typed in the composer. */
export interface ThreadSuggestionItem<Msg> {
  readonly name: string;
  readonly title: string;
  readonly onSelect: Msg;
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
  /** Without the `#`; null for a card with none, headed by its title. */
  readonly name: string | null;
  readonly title: string;
  /** `cancelling` after ✕, until the server confirms. */
  readonly status: ThreadCardState;
  /** Under the title: `3 steps · find_skills`, `✓ done · 3 steps`, … */
  readonly meta: string;
  /** Title and meta in one line, for screen readers. */
  readonly line: string;
  /** Only while running: null once ✕ was pressed or the thread ended. */
  readonly onCancel: Msg | null;
  /** Tapping the card opens its conversation in a sheet. */
  readonly onOpen: Msg;
}

/** A tool call in a thread's sheet: `name ✓`, tapped open for the details. */
export interface ThreadToolCallItem<Msg> {
  readonly key: string;
  /** `find_skills ✓` or `run_script ✗`. */
  readonly label: string;
  readonly failed: boolean;
  readonly open: boolean;
  /** Only when open: the args, then the result or the error. */
  readonly detail: string | null;
  readonly onToggle: Msg;
}

/** One step of a thread: what the model said (markdown) and its tool calls. */
export interface ThreadStepProps<Msg> {
  readonly id: string;
  readonly text: string | null;
  readonly toolCalls: ReadonlyArray<ThreadToolCallItem<Msg>>;
}

/** A short line under a bubble or between runs: `queued`, `stopped`. */
export interface ThreadNoteProps {
  readonly text: string;
  /**
   * Which side it sits on: under the user's bubble, or the thread's.
   * `system` (a follow-up's check) sits in the middle.
   */
  readonly role: "user" | "assistant" | "system";
  /** `warning` stands out: a call running out of time, or what broke it. */
  readonly tone?: "warning";
}

/** A follow-up of a thread, in its sheet. */
export interface ThreadFollowupItem<Msg> {
  readonly id: string;
  /** `⏰ every 5 min until 23:30 · next 23:15 · 3 checks`. */
  readonly label: string;
  /** What a screen reader calls its ✕. */
  readonly cancelLabel: string;
  /** Null once ✕ was pressed. */
  readonly onCancel: Msg | null;
}

export interface ThreadSheetProps<Node, Msg> {
  readonly threadId: string;
  /** Before the title: `🧵` for a thread (absent), `🔐` for the Approvals sheet. */
  readonly icon?: string;
  /**
   * The sheet has its own composer (a thread's). False: none (the Approvals
   * sheet), and the draft fields are unused. Absent: true.
   */
  readonly composer?: boolean;
  readonly name: string | null;
  readonly title: string;
  /** What the thread is about, when it says more than the title. */
  readonly description: string | null;
  /** The same status line as the card. */
  readonly meta: string;
  readonly detent: "half" | "full";
  /** The active follow-ups, under the header. */
  readonly followups: ReadonlyArray<ThreadFollowupItem<Msg>>;
  /** With none active: `⏰ ended (cancelled by you)`, muted. */
  readonly followupsEnded: string | null;
  /** Bubbles, steps and notes, oldest first. */
  readonly items: ReadonlyArray<Node>;
  /** While the thread runs. */
  readonly runningIndicator: Node | null;
  readonly draft: string;
  readonly placeholder: string;
  readonly canSubmit: boolean;
  readonly onInput: (value: string) => Msg;
  readonly onSubmit: Msg;
  /** The ✕ that stops the thread, only while it runs. */
  readonly onCancel: Msg | null;
  readonly onClose: Msg;
  /** Dragged up: full screen. */
  readonly onExpand: Msg;
  /** Dragged down from full screen: back to half. */
  readonly onCollapse: Msg;
}

export interface QuestionOptionItem<Msg> {
  readonly label: string;
  readonly onSelect: Msg;
}

export interface QuestionOptionsBarProps<Msg> {
  readonly messageId: string;
  readonly prompt: string;
  readonly options: ReadonlyArray<QuestionOptionItem<Msg>>;
  /** What the dismiss button says instead of "×" (a call's "End"). */
  readonly dismissText?: string;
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

/**
 * The microphone in the empty composer, where the client can send a voice
 * message. Drawn inside the field, at the right, while there is no text.
 */
export interface ComposerVoiceProps<Msg> {
  /** What a screen reader calls it. */
  readonly label: string;
  /**
   * Pressed (pointer down, a long press, or Space/Enter while not
   * recording): start recording.
   */
  readonly onPress: Msg;
  /** Let go (or Space/Enter while recording): send it. */
  readonly onRelease: Msg;
  /** Slid left past the threshold: drop it. */
  readonly onCancel: Msg;
  /**
   * While recording, the field shows it instead of the text: a red dot,
   * the time, the live level, `‹ cancel`, and the microphone grows under
   * the finger. Null: not recording.
   */
  readonly recording: ComposerRecordingProps | null;
}

export interface ComposerRecordingProps {
  /** `0:07`. */
  readonly elapsed: string;
  /** Still waiting for the microphone to open. */
  readonly starting: boolean;
  /** `‹ cancel`: slide left to drop it. */
  readonly cancelHint: string;
}

/** How far left, in points, the finger slides to drop a recording. */
export const VOICE_CANCEL_SLIDE = 80;

export interface ComposerProps<Node, Msg> {
  readonly draft: string;
  readonly placeholder: string;
  /** Non-null when inline intention highlighting applies (`what's the [weather 🌦️]`). */
  readonly segments: ReadonlyArray<DraftSegment> | null;
  readonly matchedEmoji: string | null;
  /** Single predicted/active intent shown on the left side of the Send button (`todoist`). */
  readonly predictedIntent?: PredictedIntentBadge | null;
  readonly intentRail: Node | null;
  /**
   * The + inside the field, at its start, as the microphone is at its end.
   * Null while a voice message records (the field shows the recording).
   */
  readonly addButton?: Node | null;
  readonly showRailToggle: boolean;
  readonly onToggleRail: Msg;
  readonly onInput: (value: string) => Msg;
  readonly onSubmit: Msg;
  readonly canSubmit: boolean;
  /**
   * The send button, inside the field at the right: only while there is
   * text (disabled while it is only spaces). Without it, the microphone.
   */
  readonly showSend: boolean;
  /** Only while a `#…` that matches a thread is being typed. */
  readonly threadSuggestions?: ReadonlyArray<ThreadSuggestionItem<Msg>>;
  /**
   * It has the focus: the field takes the whole width and at least two
   * lines. The binding reports focus changes with `onFocus` / `onBlur`.
   */
  readonly focused: boolean;
  readonly onFocus: Msg;
  readonly onBlur: Msg;
  /**
   * The microphone slot, drawn where the send button is while `showSend` is
   * false. Absent: no microphone (the platform cannot record, a call is
   * on, or a secret is asked for).
   */
  readonly voice?: ComposerVoiceProps<Msg> | null;
}

/** A round floating button over the transcript (the Call button). */
export interface FabProps<Msg> {
  readonly id: string;
  readonly icon: "phone";
  /** What a screen reader calls it. */
  readonly label: string;
  /** What it opens is open (the call picker). */
  readonly expanded: boolean;
  readonly onTap: Msg;
}

export interface MenuButtonProps<Msg> {
  /** What a screen reader calls it. */
  readonly label: string;
  /** A small accent dot: a thread is active. */
  readonly badge: boolean;
  readonly onTap: Msg;
}

/** A plugin panel row's dot in the drawer's colours: waiting is orange. */
const panelDot = (dot: "running" | "waiting" | "failed" | "idle"): SidebarDot =>
  dot === "waiting" ? "call" : dot;

/** The + button inside the composer's field (later: attach files). */
export interface AddButtonProps<Msg> {
  /** What a screen reader calls it. */
  readonly label: string;
  readonly onTap: Msg;
}

export type { SidebarDot } from "../client-core/thread-sidebar";

/** A row of the threads drawer. */
export interface SidebarRowItem<Msg> {
  readonly id: string;
  /** `Laika`, `#trip-plan`, or a title. */
  readonly title: string;
  /** One muted line: `main conversation`, `running · step 6`, `call · live`. */
  readonly detail: string;
  readonly dot: SidebarDot;
  /** The conversation on screen (the main one). */
  readonly selected: boolean;
  /** Null: the row is only read (a plugin panel's row without `send`). */
  readonly onSelect: Msg | null;
  /**
   * For the live call's row on the client that is in it: what goes to the
   * call actor too (the screen comes back), after `onSelect` closes the drawer.
   */
  readonly onSelectCall?: CallMessage | null;
}

export interface SidebarSectionItem<Msg> {
  /**
   * `Active`, `Waiting`, `Ended`, or a plugin panel's title; null for the
   * main conversation's.
   */
  readonly title: string | null;
  readonly rows: ReadonlyArray<SidebarRowItem<Msg>>;
}

export interface SidebarProps<Msg> {
  readonly sections: ReadonlyArray<SidebarSectionItem<Msg>>;
  /** The scrim, Escape, a swipe back. */
  readonly onClose: Msg;
}

// ── The generic card ──────────────────────────────────────────────────────

/** A card's colour: its edge and its icon (one definition, shared with the server). */
export type CardTone = MessageCardTone;

/**
 * One part of a card's body. A binding draws the kinds it knows and skips
 * any other (an older app, a newer bundle). The definition is
 * `@laika/shared/message.card`, so a message can describe its own card.
 */
export type CardBodyPart = MessageCardPart;

export interface CardButtonItem<Msg> {
  /** Stable within its card. */
  readonly id: string;
  readonly label: string;
  readonly style: "primary" | "secondary" | "destructive";
  readonly disabled: boolean;
  readonly onPress: Msg;
}

export interface CardInputProps<Msg> {
  readonly placeholder: string;
  readonly submitLabel: string;
  /** The field and its submit can't be used (offline). Absent = false. */
  readonly disabled?: boolean;
  /**
   * The text typed in the field. The field keeps it while it is typed (the
   * DOM input, the native text field); only the submit is a Msg.
   */
  readonly onSubmit: (text: string) => Msg;
}

/**
 * One card made of parts: a header (icon, title, subtitle), a status line, a
 * body of parts, buttons and an optional one-line input. Every client draws
 * it with one view, so a new kind of card is a new use of these props.
 */
export interface CardProps<Msg> {
  /** Stable: the card's identity in React and SwiftUI. */
  readonly id: string;
  readonly tone: CardTone;
  /** An emoji or a short glyph. */
  readonly icon?: string;
  readonly title: string;
  readonly subtitle?: string;
  /** A short line under the body: `Answered: Yes`. */
  readonly status?: string;
  readonly body: ReadonlyArray<CardBodyPart>;
  readonly buttons: ReadonlyArray<CardButtonItem<Msg>>;
  readonly input?: CardInputProps<Msg>;
  /** A spinner; the buttons and the input are disabled. */
  readonly busy: boolean;
}

/** The id of the bubble that shows an answer while it is written. */
export const STREAMING_BUBBLE_ID = "streaming-draft";

/** A message's reveal: nothing a draft already showed fades in again. */
const revealOf = (content: string, fromChars: number): Reveal => {
  const words = revealWordsBefore(content, fromChars);
  return { settled: words, from: words };
};

// ── The UI-Agnostic Builder Contract (Tagless Final) ──────────────────────

export interface UiBuilder<Node, Msg> {
  readonly screen: (props: ScreenProps<Node>) => Node;
  readonly transcript: (props: TranscriptProps<Node>) => Node;
  readonly replayNotice: (props: ReplayNoticeProps) => Node;
  readonly emptyNotice: (props: EmptyNoticeProps) => Node;
  readonly dateSeparator: (props: DateSeparatorProps) => Node;
  readonly bubble: (props: BubbleProps<Msg>) => Node;
  readonly thinkingIndicator: (props: ThinkingIndicatorProps) => Node;
  readonly threadCard: (props: ThreadCardProps<Msg>) => Node;
  readonly threadSheet: (props: ThreadSheetProps<Node, Msg>) => Node;
  readonly threadStep: (props: ThreadStepProps<Msg>) => Node;
  readonly threadNote: (props: ThreadNoteProps) => Node;
  readonly card: (props: CardProps<Msg>) => Node;
  readonly questionOptionsBar: (props: QuestionOptionsBarProps<Msg>) => Node;
  readonly intentRail: (props: IntentRailProps<Msg>) => Node;
  readonly composer: (props: ComposerProps<Node, Msg>) => Node;
  readonly menuButton: (props: MenuButtonProps<Msg>) => Node;
  readonly addButton: (props: AddButtonProps<Msg>) => Node;
  readonly fab: (props: FabProps<Msg>) => Node;
  readonly sidebar: (props: SidebarProps<Msg>) => Node;
  readonly modalSheet?: (props: ModalSheetProps<Msg>) => Node;
}

// ── Shared View Helpers ───────────────────────────────────────────────────

interface ActiveQuestion {
  readonly messageId: string;
  readonly prompt: string;
  readonly actions: ReadonlyArray<string>;
}

/**
 * The question that owns the options bar: the app machine's one rule
 * (`activePromptOf`, as `computeComposerMode` reads it).
 */
export const findActiveQuestion = (
  orderedMessages: ReadonlyArray<ChatMessage>,
  serverInitializedAt: number | null,
): ActiveQuestion | null => {
  const active = activePromptOf(orderedMessages, serverInitializedAt);
  return active
    ? { messageId: active.messageId, prompt: active.text, actions: active.labels }
    : null;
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
        width?: number;
        height?: number;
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
            : kind === "image"
              ? `🖼 ${filename}`
              : `🔗 ${filename}`;
      const sized =
        kind === "image" &&
        typeof raw.width === "number" &&
        typeof raw.height === "number" &&
        raw.width > 0 &&
        raw.height > 0;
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
        ...(sized ? { width: raw.width, height: raw.height } : {}),
      });
    }
    return items;
  } catch {
    return [];
  }
};

// ── A call invitation ─────────────────────────────────────────────────────

/** One line of markdown: an invitation's text cannot break its card. */
const inline = (text: string): string => text.replace(/\s+/g, " ").trim();

/**
 * The card of a call invitation: a bubble (every client draws one in the
 * transcript) with 📞, the mode's title, the message, and where it stands.
 * Its buttons are the options bar's, as for any question.
 */
const inviteContent = (state: CallInviteState, text: string): string => {
  const status = callInviteStatus(state);
  return [
    `📞 **${inline(state.invite.title)}**`,
    text.trim(),
    status ? `*${inline(status)}*` : null,
    state.outcome === "open" && state.unavailableHere
      ? `⚠️ ${CALLS_UNAVAILABLE}`
      : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");
};

// ── A prompt that leaves the message field alone ──────────────────────────

/** A role that says no: its button is never the primary one. */
const DECLINE_ROLES = new Set(["decline", "deny", "reject", "cancel", "dismiss", "no"]);

/** A typed answer, as the card's status shows it: one line, clipped. */
export const MAX_ANSWER_STATUS_CHARS = 80;
const clipAnswer = (text: string): string => {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > MAX_ANSWER_STATUS_CHARS
    ? `${line.slice(0, MAX_ANSWER_STATUS_CHARS)}…`
    : line;
};

/** `approval` → `Approval`: the card's title, from the prompt's kind. */
const kindTitle = (kind: string): string =>
  kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : "Question";

const parsedMetadata = (metadata: string | null | undefined): unknown => {
  if (!metadata) return null;
  try {
    return JSON.parse(metadata) as unknown;
  } catch {
    return null;
  }
};

/**
 * The card of a message whose prompt does not take the message field
 * (`capturesComposer: false`), or null for any other message. The message
 * may describe it (`metadata.card`: title, icon, subtitle, tone, body);
 * without that, the title comes from the prompt's kind and the body is the
 * message's content, which stays the readable fallback. Its buttons are the
 * prompt's while it is open (`isPromptOpen`), and a text field when the
 * prompt takes a typed answer (`input`); then its status says how it ended
 * (`Answered: <label or text>`). `connected` is false while the app cannot reach the server: the
 * buttons of an `exact` prompt are then disabled, because the server counts
 * such an answer only as a button id, never as typed text.
 */
export const promptCardOf = (
  message: ChatMessage,
  serverInitializedAt: number | null,
  connected = true,
): CardProps<Message> | null => {
  const state = messagePromptOf(message);
  if (!state || state.prompt.capturesComposer) return null;
  const described = messageCardOf(parsedMetadata(message.metadata));
  const open = isPromptOpen(message, state, serverInitializedAt);
  // A button's label, or the typed answer (`input`), clipped.
  const answeredWith = state.answered
    ? (state.selected ?? (state.text !== null ? clipAnswer(state.text) : null))
    : null;
  const role = state.button?.role;
  const approved = role === "approve";
  const denied = role === "deny";
  const offlineExact = open && !connected && state.prompt.match === "exact";
  // A typed answer is never queued (the server counts it only as text on
  // the prompt), so offline the field is disabled whatever the match.
  const offlineInput = open && !connected && state.prompt.input !== undefined;
  const status = open
    ? offlineExact || offlineInput
      ? "Offline: reconnect to answer"
      : undefined
    : answeredWith !== null
      ? approved
        ? "Approved"
        : role === "always"
          ? "Approved, and always allowed from now on"
          : denied
          ? "Denied"
          : `Answered: ${answeredWith}`
      : state.answered || serverInitializedAt !== null
        ? "No answer"
        : undefined;
  const isDecline = (r: string | undefined): boolean =>
    r !== undefined && DECLINE_ROLES.has(r);
  const buttonStyle = (
    b: { readonly role?: string | undefined },
    i: number,
  ): "primary" | "secondary" => {
    if (b.role === "approve" || b.role === "answer") return "primary";
    if (isDecline(b.role)) return "secondary";
    const first = state.prompt.buttons.findIndex(
      (x) => !isDecline(x.role) && x.role !== "approve" && x.role !== "answer",
    );
    const hasRoleLed = state.prompt.buttons.some(
      (x) => x.role === "approve" || x.role === "answer",
    );
    return !hasRoleLed && i === first ? "primary" : "secondary";
  };
  const tone: CardTone = open
    ? (described?.tone ?? "info")
    : approved
      ? "success"
      : denied
        ? "neutral"
        : answeredWith !== null
          ? "success"
          : "neutral";
  return {
    id: message.id,
    tone,
    icon: described?.icon ?? "❓",
    title: described?.title ?? kindTitle(state.prompt.kind),
    ...(described?.subtitle ? { subtitle: described.subtitle } : {}),
    ...(status ? { status } : {}),
    body: described?.body
      ? described.body
      : message.content.trim()
        ? [{ kind: "text", markdown: message.content }]
        : [],
    buttons: open
      ? state.prompt.buttons.map((b, i) => ({
          id: b.id,
          label: b.label,
          style: buttonStyle(b, i),
          disabled: offlineExact,
          onPress: Message.PressedCardButton({ cardId: message.id, buttonId: b.id }),
        }))
      : [],
    ...(open && state.prompt.input
      ? {
          input: {
            placeholder: state.prompt.input.placeholder,
            submitLabel: "Send",
            disabled: offlineInput,
            onSubmit: (text: string) =>
              Message.SubmittedCardInput({ cardId: message.id, text }),
          },
        }
      : {}),
    busy: false,
  };
};

// ── A thread's conversation, in its sheet ─────────────────────────────────

const toolCallDetail = (call: {
  readonly args: string;
  readonly result: string | null;
  readonly error: string | null;
}): string =>
  [
    call.args ? `args: ${call.args}` : "no args",
    call.error !== null
      ? `error: ${call.error}`
      : call.result !== null
        ? `result: ${call.result}`
        : null,
  ]
    .filter(Boolean)
    .join("\n");

/**
 * The sheet a thread card opens: the brief as the user's first bubble, each
 * step's text and tool calls, each run's answer, the follow-ups (pending,
 * then queued, then placed where their run starts) and a running line.
 */
export const viewThreadSheet = <Node>(
  card: ThreadCard,
  sheet: NonNullable<Model["threadSheet"]>,
  ui: UiBuilder<Node, Message>,
): Node => {
  const open = new Set(sheet.openToolCalls);
  const items: Node[] = [];
  const bubble = (
    id: string,
    role: "user" | "assistant",
    content: string,
    isPending = false,
  ): Node =>
    ui.bubble({ id, role, content, isPending, isSecret: false });
  if (!card.conversation) {
    items.push(
      ui.threadNote({
        text: "This thread's steps were not kept on this device.",
        role: "assistant",
      }),
    );
  }
  for (const entry of threadSheetEntries(card)) {
    switch (entry.kind) {
      case "brief":
        items.push(bubble(`${card.id}:brief`, "user", entry.text));
        break;
      case "step":
        items.push(
          ui.threadStep({
            id: entry.id,
            text: entry.text,
            toolCalls: entry.toolCalls.map((call, i) => {
              const key = `${entry.id}:${i}`;
              const failed = call.error !== null;
              return {
                key,
                label: `${call.name} ${failed ? "✗" : "✓"}`,
                failed,
                open: open.has(key),
                detail: open.has(key) ? toolCallDetail(call) : null,
                onToggle: Message.ToggledThreadToolCall({ key }),
              };
            }),
          }),
        );
        break;
      case "answer":
        items.push(bubble(entry.id, "assistant", entry.text));
        break;
      case "ended":
        items.push(ui.threadNote({ text: entry.text, role: "assistant" }));
        break;
      case "question": {
        // What the run asked the user; while it waits, how to answer.
        items.push(bubble(entry.id, "assistant", `❓ ${entry.text}`));
        if (card.question?.requestId === entry.id) {
          items.push(
            ui.threadNote({
              text:
                entry.ask === "approval"
                  ? "waiting for your approval in the chat"
                  : entry.options.length > 0
                    ? `needs your answer: ${entry.options.join(" · ")}, or write it below`
                    : "needs your answer: write it below",
              role: "assistant",
              tone: "warning",
            }),
          );
        }
        break;
      }
      case "check":
        items.push(
          ui.threadNote({
            text:
              entry.status === "queued" ? `${entry.text} · queued` : entry.text,
            role: "system",
          }),
        );
        break;
      case "message": {
        // Laika's hand-offs sit on the other side from what the user wrote.
        const role = entry.from === "main" ? "assistant" : "user";
        items.push(
          bubble(
            entry.id,
            role,
            entry.from === "main" ? `Laika: ${entry.text}` : entry.text,
            entry.status === "pending",
          ),
        );
        if (entry.status !== "taken") {
          items.push(
            ui.threadNote({
              text: entry.status === "pending" ? "sending…" : "queued",
              role,
            }),
          );
        }
        break;
      }
    }
  }
  const running = card.state === "running" || card.state === "cancelling";
  return ui.threadSheet({
    threadId: card.id,
    name: card.name ?? null,
    title: card.title,
    description:
      card.description && card.description !== card.title
        ? card.description
        : null,
    meta: threadCardMeta(card),
    detent: sheet.detent,
    followups: (card.followups ?? []).filter(isFollowupActive).map((f) => ({
      id: f.id,
      label: followupLine(f),
      cancelLabel: `Cancel follow-up ${followupSchedule(f)}`,
      onCancel: f.cancelling
        ? null
        : Message.ClickedCancelFollowup({ followupId: f.id }),
    })),
    followupsEnded: followupEndedLine(card),
    items,
    runningIndicator: running
      ? ui.thinkingIndicator({
          text:
            card.state === "cancelling"
              ? "stopping…"
              : card.job
                ? threadJobLine(card.job)
                : card.progress
                ? `working · ${card.progress}`
                : "working…",
        })
      : null,
    draft: sheet.draft,
    // While it runs, a message waits for the run to end ("queued"); while
    // it waits for the user, a message answers its question.
    placeholder:
      card.state === "needs_input" && card.question?.ask === "question"
        ? "Type an answer…"
        : "Write to the thread…",
    canSubmit: sheet.draft.trim().length > 0,
    onInput: (value) => Message.ChangedThreadDraft({ value }),
    onSubmit: Message.SubmittedThreadDraft(),
    onCancel:
      card.state === "running" || card.state === "needs_input"
        ? Message.ClickedCancelThread({ threadId: card.id })
        : null,
    onClose: Message.ClosedThreadSheet(),
    onExpand: Message.ResizedThreadSheet({ detent: "full" }),
    onCollapse: Message.ResizedThreadSheet({ detent: "half" }),
  });
};

// ── The Approvals sheet ───────────────────────────────────────────────────

/** `2026-12-30 14:05`, local time: when a rule was set or a call moved. */
export const approvalWhen = (at: number): string => {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const OUTCOME_TONES: Readonly<Record<ApprovalOutcome, CardTone>> = {
  waiting: "warning",
  approved: "success",
  denied: "neutral",
  expired: "neutral",
  rule: "info",
  failed: "danger",
  unknown: "warning",
};

const OUTCOME_ICONS: Readonly<Record<ApprovalOutcome, string>> = {
  waiting: "⏳",
  approved: "✅",
  denied: "🚫",
  expired: "⌛",
  rule: "🔁",
  failed: "❌",
  unknown: "❔",
};

/** What the drawer's Approvals row says under its title. */
export const approvalsRowDetail = (model: Model): string => {
  const n = model.approvals?.rules.length;
  if (n === undefined) return "rules and history";
  return n === 0 ? "nothing always allowed" : `${n} always allowed`;
};

/**
 * The Approvals sheet, drawn as a thread's sheet without a composer: the
 * "Always allow" rules, each a card with Remove, then the action log, newest
 * first, each call a card with its outcome and its args as the approval
 * card showed them.
 */
export const viewApprovalsSheet = <Node>(
  model: Model,
  sheet: NonNullable<Model["approvalsSheet"]>,
  ui: UiBuilder<Node, Message>,
): Node => {
  const data = model.approvals;
  const items: Node[] = [];
  const heading = (text: string) => ui.threadNote({ text, role: "system" });
  if (sheet.status === "error") {
    items.push(
      ui.threadNote({
        text: "Could not load the approvals. They load again when you reopen this.",
        role: "system",
        tone: "warning",
      }),
    );
  }
  if (data) {
    items.push(heading("Always allowed"));
    if (data.rules.length === 0) {
      items.push(
        ui.threadNote({
          text: "Nothing is always allowed: every tool that asks, asks.",
          role: "assistant",
        }),
      );
    }
    for (const rule of data.rules) {
      const removing = sheet.removing.includes(rule.ruleId);
      items.push(
        ui.card({
          id: `approval-rule:${rule.ruleId}`,
          tone: "info",
          icon: "🔓",
          title: rule.title,
          subtitle: rule.owner,
          status: `always allowed since ${approvalWhen(rule.setAt)}`,
          body: [],
          buttons: [
            {
              id: "remove",
              label: removing ? "Removing…" : "Remove",
              style: "destructive",
              disabled: removing,
              onPress: Message.PressedRemoveApprovalRule({ ruleId: rule.ruleId }),
            },
          ],
          busy: removing,
        }),
      );
    }
    items.push(heading("History"));
    if (data.history.length === 0) {
      items.push(
        ui.threadNote({ text: "No tool has asked for approval yet.", role: "assistant" }),
      );
    }
    for (const row of data.history) {
      items.push(
        ui.card({
          id: `approval-action:${row.id}`,
          tone: OUTCOME_TONES[row.outcome],
          icon: OUTCOME_ICONS[row.outcome],
          title: row.title,
          subtitle: row.owner,
          status: `${APPROVAL_OUTCOME_LABELS[row.outcome]} · ${approvalWhen(row.at)}`,
          body: row.args.length > 0 ? [{ kind: "keyValue", rows: row.args }] : [],
          buttons: [],
          busy: false,
        }),
      );
    }
  }
  const rules = data?.rules.length ?? 0;
  return ui.threadSheet({
    threadId: "approvals",
    icon: "🔐",
    composer: false,
    name: null,
    title: "Approvals",
    description: null,
    meta: data
      ? `${rules === 1 ? "1 rule" : `${rules} rules`} · last ${data.history.length} calls`
      : "loading…",
    detent: sheet.detent,
    followups: [],
    followupsEnded: null,
    items,
    runningIndicator:
      sheet.status === "loading" ? ui.thinkingIndicator({ text: "loading…" }) : null,
    draft: "",
    placeholder: "",
    canSubmit: false,
    onInput: () => Message.ClosedApprovalsSheet(),
    onSubmit: Message.ClosedApprovalsSheet(),
    onCancel: null,
    onClose: Message.ClosedApprovalsSheet(),
    onExpand: Message.ResizedApprovalsSheet({ detent: "full" }),
    onCollapse: Message.ResizedApprovalsSheet({ detent: "half" }),
  });
};

// ── The Single Declarative View Function (100% Shared by Web & iOS) ───────

export const viewChat = <Node>(
  model: Model,
  ui: UiBuilder<Node, Message>,
  call?: CallChrome<Node>,
  /** The clock the date separators read (`Today`, `Yesterday`). */
  now: number = Date.now(),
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

  const threads = model.threads ?? [];
  const threadIds = new Map(
    threads.flatMap((c) => (c.name ? [[c.name, c.id] as const] : [])),
  );
  const suggestions =
    model.composerMode._tag === "AwaitingSecret"
      ? []
      : threadSuggestions(model.draft, threads);

  // A call invitation's bar says what it is. Its answer starts a call where
  // this client makes calls (the host seam sees the tap); elsewhere it only
  // says why not, and the invitation stays open.
  const questionMessage = activeQuestion
    ? ordered.find((m) => m.id === activeQuestion.messageId)
    : undefined;
  const questionInvite = questionMessage ? callInviteOf(questionMessage) : null;
  const questionPrompt = questionMessage ? messagePromptOf(questionMessage) : null;

  // Focus counts only while the composer is drawn: the options bar takes
  // its place, and its focus with it.
  const composerFocused = !activeQuestion && model.composerFocused === true;

  // The microphone: where the platform records, outside a call and a
  // secret. While it records, the buttons around the field hide.
  const recording = activeQuestion ? null : (model.voiceRecording ?? null);
  const voice: ComposerVoiceProps<Message> | null =
    recording ||
    (model.voiceAvailable === true &&
      call?.busy !== true &&
      model.composerMode._tag === "ComposingText")
      ? {
          label: "Record a voice message",
          onPress: Message.PressedVoice(),
          onRelease: Message.ReleasedVoice(),
          onCancel: Message.CancelledVoice(),
          recording: recording
            ? {
                elapsed: formatVoiceDuration(recording.elapsedSec * 1000),
                starting: recording.phase === "starting",
                cancelHint: "‹ cancel",
              }
            : null,
        }
      : null;
  const chromeHidden = composerFocused || recording !== null;

  // Footer: either the active Question Options Bar or the Composer
  const footerNode = activeQuestion
    ? ui.questionOptionsBar({
        messageId: activeQuestion.messageId,
        prompt: questionInvite
          ? `📞 ${questionInvite.invite.title}: ${activeQuestion.prompt}`
          : activeQuestion.prompt,
        options: activeQuestion.actions.map((option) => ({
          label: option,
          onSelect:
            questionInvite &&
            !call &&
            questionPrompt &&
            buttonLabelled(questionPrompt.prompt, option)?.role === "answer"
              ? Message.TappedUnavailableCall({
                  messageId: activeQuestion.messageId,
                })
              : Message.TappedQuestionOption({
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
        addButton:
          recording !== null
            ? null
            : ui.addButton({ label: "Add", onTap: Message.PressedAdd() }),
        showRailToggle: predictedIntent !== null,
        onToggleRail: Message.ToggledIntentRail(),
        onInput: (value) => Message.ChangedDraft({ value }),
        onSubmit: Message.SubmittedDraft(),
        canSubmit: model.draft.trim().length > 0,
        showSend: model.draft.length > 0,
        focused: composerFocused,
        onFocus: Message.FocusedComposer(),
        onBlur: Message.BlurredComposer(),
        ...(voice ? { voice } : {}),
        ...(suggestions.length > 0
          ? {
              threadSuggestions: suggestions.map((s) => ({
                name: s.name,
                title: s.title,
                onSelect: Message.ChangedDraft({ value: s.draft }),
              })),
            }
          : {}),
      });

  const entries = interleaveThreadCards(
    visibleOrdered,
    model.threads ?? [],
    ordered.length > visibleOrdered.length,
  );
  // One separator before the first entry of each day.
  const separators = dateSeparators(
    entries.map((entry) =>
      entry.kind === "thread"
        ? entry.card.startedAt
        : Date.parse(entry.message.createdAt),
    ),
    now,
  );
  const entryNodes = entries.map((entry, idx) => {
    if (entry.kind === "thread") {
      const { card } = entry;
      return ui.threadCard({
        id: card.id,
        name: card.name ?? null,
        title: card.title,
        status: card.state,
        meta: threadCardMeta(card),
        line: threadCardLine(card),
        // ✕ also stops a thread that waits for the user's answer.
        onCancel:
          card.state === "running" || card.state === "needs_input"
            ? Message.ClickedCancelThread({ threadId: card.id })
            : null,
        onOpen: Message.OpenedThreadSheet({ threadId: card.id }),
      });
    }
    // Bubbles group only with an adjacent bubble: a card between two breaks
    // the run, a thread's or a call's.
    const m = entry.message;
    const card = promptCardOf(
      m,
      model.serverInitializedAt,
      model.connection._tag === "Connected",
    );
    if (card) return ui.card(card);
    const invite = callInviteOf(m);
    const standsAlone = (message: ChatMessage): boolean =>
      isCallCard(message) ||
      callInviteOf(message) !== null ||
      promptCardOf(message, null) !== null;
    const groupsWith = (other: (typeof entries)[number] | undefined): boolean =>
      other?.kind === "message" &&
      other.message.role === m.role &&
      !standsAlone(m) &&
      !standsAlone(other.message);
    // A date separator between two bubbles breaks the run too.
    const prev = separators[idx] ? undefined : entries[idx - 1];
    const next = separators[idx + 1] ? undefined : entries[idx + 1];
    const attachments = parseBubbleAttachments(m.metadata);
    const threadLinks =
      m.type === "secret"
        ? []
        : mentionedThreadNames(m.content, threadIds).map((name) => ({
            name,
            onOpen: Message.OpenedThreadSheet({
              threadId: threadIds.get(name)!,
            }),
          }));
    return ui.bubble({
      id: m.id,
      role: m.role,
      content: invite ? inviteContent(invite, m.content) : m.content,
      isPending: Boolean(m.pending),
      isSecret: m.type === "secret",
      groupedWithPrev: groupsWith(prev),
      groupedWithNext: groupsWith(next),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(threadLinks.length > 0 ? { threadLinks } : {}),
      ...(model.reveal?.messageId === m.id && m.type !== "secret" && !invite
        ? { reveal: revealOf(m.content, model.reveal.from) }
        : {}),
    });
  });
  const items = entryNodes.flatMap((node, idx) => {
    const separator = separators[idx];
    return separator ? [ui.dateSeparator(separator), node] : [node];
  });

  // The answer being written, until its message takes its place.
  const streaming = model.streaming ?? null;
  const replaced =
    streaming !== null &&
    visibleOrdered.some((m) => m.id === model.reveal?.messageId);
  if (streaming && !replaced) {
    items.push(
      ui.bubble({
        id: STREAMING_BUBBLE_ID,
        role: "assistant",
        content: streaming.text,
        isPending: false,
        isSecret: false,
        reveal: {
          settled: 0,
          from: revealWordsBefore(streaming.text, streaming.shown),
        },
      }),
    );
  }

  // Recorded voice messages on their way, then why the microphone did
  // nothing, after everything else.
  for (const v of model.voiceMessages ?? []) {
    const failed = v.status === "failed";
    items.push(
      ui.bubble({
        id: v.id,
        role: "user",
        content: `🎙 ${formatVoiceDuration(v.durationMs)} · ${
          failed ? "failed to send" : "transcribing…"
        }`,
        isPending: !failed,
        isSecret: false,
        retry: failed
          ? {
              label: "Retry",
              onRetry: Message.RetriedVoiceMessage({ id: v.id }),
            }
          : null,
      }),
    );
  }
  if (model.voiceNotice) {
    items.push(
      ui.threadNote({ text: model.voiceNotice, role: "system", tone: "warning" }),
    );
  }

  const transcriptNode = ui.transcript({
    replayNotice: model.replay
      ? ui.replayNotice({
          loaded: model.replay.loaded,
          total: model.replay.total,
        })
      : null,
    emptyNotice:
      ordered.length === 0 && items.length === 0 && !model.replay
        ? ui.emptyNotice({ text: "Nothing here yet. Say something." })
        : null,
    items,
    // The draft shows the work: the status line gives way to it.
    thinkingIndicator:
      model.thinking && !(streaming && !replaced)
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

  const sheetCard = model.threadSheet
    ? (model.threads ?? []).find((c) => c.id === model.threadSheet!.threadId)
    : undefined;
  // One sheet at a time: a thread's, else the Approvals sheet.
  const threadSheetNode =
    model.threadSheet && sheetCard
      ? viewThreadSheet(sheetCard, model.threadSheet, ui)
      : model.approvalsSheet
        ? viewApprovalsSheet(model, model.approvalsSheet, ui)
        : null;

  // The threads drawer: the main conversation, then the threads by group.
  const sidebarNode = model.sidebarOpen
    ? ui.sidebar({
        sections: [
          {
            title: null,
            rows: [
              {
                id: "main",
                title: "Laika",
                detail: "main conversation",
                dot: model.thinking ? "running" : "idle",
                selected: true,
                onSelect: Message.ClosedSidebar(),
              },
            ],
          },
          ...sidebarGroups(threads).map((group) => ({
            title: group.title,
            rows: group.rows.map((row) => {
              // The live call's row brings its screen back, not the sheet
              // (a thread that needs the user has the orange dot too).
              const restore =
                row.card.kind === "call" && row.dot === "call"
                  ? (call?.restore ?? null)
                  : null;
              return {
                id: row.card.id,
                title: row.title,
                detail: row.detail,
                dot: row.dot,
                selected: false,
                onSelect: restore
                  ? Message.ClosedSidebar()
                  : Message.OpenedThreadSheet({ threadId: row.card.id }),
                onSelectCall: restore,
              };
            }),
          })),
          // Then one section per plugin panel, as the server last sent them.
          ...(model.sidebarPanels ?? [])
            .filter((panel) => panel.rows.length > 0)
            .map((panel) => ({
            title: panel.title,
            rows: panel.rows.map((row) => ({
              id: `${panel.plugin}:${panel.title}:${row.id}`,
              title: row.title,
              detail: row.detail,
              dot: panelDot(row.dot),
              selected: false,
              onSelect:
                row.send !== undefined && row.send.trim() !== ""
                  ? Message.TappedSidebarPanelRow({ text: row.send })
                  : null,
            })),
          })),
          // Last, Laika's own settings: what tools may do without asking.
          {
            title: "Settings",
            rows: [
              {
                id: "approvals",
                title: "Approvals",
                detail: approvalsRowDetail(model),
                dot: "idle",
                selected: false,
                onSelect: Message.OpenedApprovalsSheet(),
              },
            ],
          },
        ],
        onClose: Message.ClosedSidebar(),
      })
    : null;

  return ui.screen({
    connectionStatus: toConnectionBadge(model.connection),
    transcript: transcriptNode,
    footer: footerNode,
    modalSheet: modalSheetNode,
    threadSheet: threadSheetNode,
    serverLabel: model.serverNode ?? null,
    // At the top left, it stays up while the composer has the focus or a
    // voice message records: those only crowd the dock row.
    menuButton: ui.menuButton({
      label: "Threads",
      badge: hasActiveThread(threads),
      onTap: Message.OpenedSidebar(),
    }),
    sidebar: sidebarNode,
    // The Call button steps aside while the composer has the focus, while
    // a voice message records and while a question's options are up.
    ...(call
      ? {
          call:
            chromeHidden || activeQuestion
              ? { ...call, button: null }
              : call,
        }
      : {}),
  });
};
