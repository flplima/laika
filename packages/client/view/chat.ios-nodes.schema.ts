/**
 * The iOS Native view tree (`IosNativeNode`), schema-first.
 *
 * `chat.ios-binding.ts` builds these trees as JSON and the iOS and macOS apps
 * draw them in SwiftUI. This file is the one source for both sides:
 *
 * - the TypeScript types below are `Schema.Type` of the schemas;
 * - `npm run gen:swift` (`packages/client-mobile/scripts/swift-gen.main.ts`)
 *   walks the same schemas and writes the Swift `Decodable` types to
 *   `packages/client-mobile/ios/LaikaIOS/Generated/NativeViewNodes.swift`.
 *
 * How a schema maps to Swift: `Schema.Int` is `Int`, `Schema.Number` is
 * `Double`, strings and string literals are `String`, `Schema.NullOr(X)` is
 * `X?`, arrays are `[X]`. A struct with an `identifier` is a Swift `struct`; a
 * union of structs tagged by one literal field (`_tag` or `type`) is a Swift
 * `enum` with one case per variant, named after the tag. A `description`
 * becomes a `///` comment.
 *
 * By default Swift requires every field: a missing key or a value of the
 * wrong type fails the whole tree, and a nullable field may be missing. The
 * `swift*` annotations below relax that per field, so a tree from an older JS
 * bundle still decodes. The JS side never decodes with these schemas; the
 * mobile tests check every rendered tree against them.
 */

import { Schema } from "effect";

// ── Swift decoding annotations ────────────────────────────────────────────

/**
 * The `swift` annotation the generator reads: a fallback Swift expression
 * (it may name fields decoded before this one) and whether a value of the
 * wrong type falls back too.
 */
export interface SwiftFieldAnnotation {
  readonly fallback?: string;
  readonly lenient?: boolean;
}

/** Swift: a missing, null or wrong-typed value decodes as `swiftExpr`. */
const swiftOr = (swiftExpr: string) => ({
  swift: { fallback: swiftExpr, lenient: true } satisfies SwiftFieldAnnotation,
});

/** Swift: a missing or null value decodes as `swiftExpr`; a wrong type still fails. */
const swiftOrIfMissing = (swiftExpr: string) => ({
  swift: {
    fallback: swiftExpr,
    lenient: false,
  } satisfies SwiftFieldAnnotation,
});

/** Swift, on a nullable field: a wrong-typed value decodes as `nil`. */
const swiftNilIfInvalid = {
  swift: { lenient: true } satisfies SwiftFieldAnnotation,
};

/**
 * The `swiftEnum` annotation on a tagged union: whether a single-field case
 * takes its value unlabeled (`.text(String)` rather than `.text(value:)`),
 * and which tag an unknown tag decodes as (without one, it fails).
 */
export interface SwiftEnumAnnotation {
  readonly unlabeledSingleValue?: boolean;
  readonly unknownTagAs?: string;
  /**
   * The name of an extra case, with no fields, that an unknown tag decodes
   * as (a newer bundle on an older app): Swift draws nothing for it. Not
   * with `unknownTagAs`.
   */
  readonly unknownCase?: string;
}

// ── Leaf structs ──────────────────────────────────────────────────────────

export const AttributedHighlightSpan = Schema.Struct({
  location: Schema.Int.annotate({
    description:
      "UTF-16 code unit start offset in `draft` (matches NSString / NSRange).",
  }),
  length: Schema.Int.annotate({ description: "UTF-16 code unit length." }),
  text: Schema.String,
  emoji: Schema.NullOr(Schema.String),
  onTapHandlerId: Schema.Int,
}).annotate({ identifier: "AttributedHighlightSpan" });
export type AttributedHighlightSpan = typeof AttributedHighlightSpan.Type;

export const NativeQuestionOption = Schema.Struct({
  label: Schema.String,
  onSelectHandlerId: Schema.Int,
}).annotate({ identifier: "NativeQuestionOption" });
export type NativeQuestionOption = typeof NativeQuestionOption.Type;

export const NativeIntentChip = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  scorePercent: Schema.Int,
  isPicked: Schema.Boolean,
  isAuto: Schema.Boolean,
  onSelectHandlerId: Schema.Int,
}).annotate({ identifier: "NativeIntentChip" });
export type NativeIntentChip = typeof NativeIntentChip.Type;

export const NativeAttachmentChip = Schema.Struct({
  kind: Schema.Literals(["markdown", "image", "audio", "url"]),
  url: Schema.String,
  filename: Schema.String,
  label: Schema.String,
  onOpenHandlerId: Schema.NullOr(Schema.Int),
  /** An image's size in pixels, or null when unknown. */
  width: Schema.NullOr(Schema.Number),
  height: Schema.NullOr(Schema.Number),
}).annotate({ identifier: "NativeAttachmentChip" });
export type NativeAttachmentChip = typeof NativeAttachmentChip.Type;

export const NativeThreadLink = Schema.Struct({
  name: Schema.String.annotate({ description: "Without the `#`." }),
  onOpenHandlerId: Schema.Int,
}).annotate({ identifier: "NativeThreadLink" });
export type NativeThreadLink = typeof NativeThreadLink.Type;

export const NativeThreadSuggestion = Schema.Struct({
  name: Schema.String.annotate({ description: "Without the `#`." }),
  title: Schema.String,
  onSelectHandlerId: Schema.Int,
}).annotate({ identifier: "NativeThreadSuggestion" });
export type NativeThreadSuggestion = typeof NativeThreadSuggestion.Type;

export const NativeBubbleRetry = Schema.Struct({
  label: Schema.String,
  onRetryHandlerId: Schema.Int,
}).annotate({
  identifier: "NativeBubbleRetry",
  description: "Retry on a voice message that failed to send.",
});
export type NativeBubbleRetry = typeof NativeBubbleRetry.Type;

export const NativeBubbleReveal = Schema.Struct({
  settled: Schema.Int,
  from: Schema.Int,
}).annotate({
  identifier: "NativeBubbleReveal",
  description:
    "The bubble's words fade in one after another: `settled` were on screen before it was drawn, `from` have already started.",
});
export type NativeBubbleReveal = typeof NativeBubbleReveal.Type;

export const NativeComposerRecording = Schema.Struct({
  elapsed: Schema.String.annotate({ description: "`0:07`." }),
  starting: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "Still waiting for the microphone.",
  }),
  cancelHint: Schema.String.annotate({ description: "`‹ cancel`." }),
}).annotate({
  identifier: "NativeComposerRecording",
  description: "What the field shows while a voice message records.",
});
export type NativeComposerRecording = typeof NativeComposerRecording.Type;

export const NativeComposerVoice = Schema.Struct({
  label: Schema.String.annotate({ description: "What VoiceOver calls it." }),
  onPressHandlerId: Schema.Int.annotate({
    description: "Pressed: start recording (a haptic on the iPhone).",
  }),
  onReleaseHandlerId: Schema.Int.annotate({
    ...swiftOr("0"),
    description: "Let go: send it.",
  }),
  onCancelHandlerId: Schema.Int.annotate({
    ...swiftOr("0"),
    description: "Slid left past `cancelSlide` points: drop it.",
  }),
  cancelSlide: Schema.Number.annotate(swiftOr("80")),
  recording: Schema.NullOr(NativeComposerRecording).annotate(swiftNilIfInvalid),
}).annotate({
  identifier: "NativeComposerVoice",
  description: "The microphone in the empty composer.",
});
export type NativeComposerVoice = typeof NativeComposerVoice.Type;

export const NativeSidebarRow = Schema.Struct({
  id: Schema.String,
  title: Schema.String.annotate({ description: "`Laika`, `#trip-plan`." }),
  detail: Schema.String.annotate({
    description: "One muted line: `running · step 6`, `call · live`.",
  }),
  dot: Schema.Literals(["running", "call", "failed", "idle"]).annotate({
    description: "Running green, a live call accent, failed red, else grey.",
  }),
  selected: Schema.Boolean,
  onSelectHandlerId: Schema.NullOr(Schema.Int).annotate({
    description:
      "Null: the row is only read (a plugin panel's row without `send`).",
  }),
}).annotate({ identifier: "NativeSidebarRow" });
export type NativeSidebarRow = typeof NativeSidebarRow.Type;

export const NativeSidebarSection = Schema.Struct({
  title: Schema.NullOr(Schema.String).annotate({
    description:
      "`Active`, `Waiting`, `Ended` or a plugin panel's title; null for the main conversation.",
  }),
  rows: Schema.Array(NativeSidebarRow),
}).annotate({ identifier: "NativeSidebarSection" });
export type NativeSidebarSection = typeof NativeSidebarSection.Type;

export const NativeThreadToolCall = Schema.Struct({
  key: Schema.String,
  label: Schema.String.annotate({ description: "`find_skills ✓`" }),
  failed: Schema.Boolean,
  isOpen: Schema.Boolean,
  detail: Schema.NullOr(Schema.String).annotate({
    description: "Only when open: the args, then the result or the error.",
  }),
  onToggleHandlerId: Schema.Int,
}).annotate({ identifier: "NativeThreadToolCall" });
export type NativeThreadToolCall = typeof NativeThreadToolCall.Type;

export const NativeCallLine = Schema.Struct({
  key: Schema.String,
  kind: Schema.Literals(["said", "tool"]).annotate({
    description: "`said`: Laika's words; `tool`: `todoist · done ✓`, quieter.",
  }),
  text: Schema.String,
}).annotate({ identifier: "NativeCallLine" });
export type NativeCallLine = typeof NativeCallLine.Type;

export const NativeCallControl = Schema.Struct({
  kind: Schema.Literals([
    "mute",
    "unmute",
    "extend",
    "end",
    "dismiss",
  ]).annotate({ description: "Which button, for its icon; `end` is red." }),
  label: Schema.String,
  onSelectHandlerId: Schema.Int,
}).annotate({ identifier: "NativeCallControl" });
export type NativeCallControl = typeof NativeCallControl.Type;

export const NativeThreadFollowup = Schema.Struct({
  id: Schema.String,
  label: Schema.String.annotate({
    description: "`⏰ every 5 min until 23:30 · next 23:15 · 3 checks`",
  }),
  cancelLabel: Schema.String.annotate({
    description: "What VoiceOver calls its ✕.",
  }),
  onCancelHandlerId: Schema.NullOr(Schema.Int).annotate({
    description: "Null once ✕ was pressed.",
  }),
}).annotate({ identifier: "NativeThreadFollowup" });
export type NativeThreadFollowup = typeof NativeThreadFollowup.Type;

// ── Markdown (`../client-core/markdown.ts` parses into these shapes) ──────

const inlines: Schema.Codec<ReadonlyArray<NativeMarkdownInline>> = Schema.Array(
  Schema.suspend(
    (): Schema.Codec<NativeMarkdownInline> => NativeMarkdownInline,
  ),
);

const MarkdownText = Schema.Struct({
  type: Schema.tag("text"),
  value: Schema.String.annotate(swiftOr('""')),
});
const MarkdownStrong = Schema.Struct({
  type: Schema.tag("strong"),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownEmphasis = Schema.Struct({
  type: Schema.tag("emphasis"),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownDelete = Schema.Struct({
  type: Schema.tag("delete"),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownInlineCode = Schema.Struct({
  type: Schema.tag("inlineCode"),
  value: Schema.String.annotate(swiftOr('""')),
});
const MarkdownLink = Schema.Struct({
  type: Schema.tag("link"),
  url: Schema.String.annotate(swiftOr('""')),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownThread = Schema.Struct({
  type: Schema.tag("thread"),
  name: Schema.String.annotate(swiftOr('""')),
  value: Schema.String.annotate(swiftOr('""')),
});
const MarkdownBreak = Schema.Struct({ type: Schema.tag("break") }).annotate({
  swiftCase: "lineBreak",
});

export interface NativeMarkdownText extends Schema.Struct.Type<
  typeof MarkdownText.fields
> {}
export interface NativeMarkdownStrong extends Schema.Struct.Type<
  typeof MarkdownStrong.fields
> {}
export interface NativeMarkdownEmphasis extends Schema.Struct.Type<
  typeof MarkdownEmphasis.fields
> {}
export interface NativeMarkdownDelete extends Schema.Struct.Type<
  typeof MarkdownDelete.fields
> {}
export interface NativeMarkdownInlineCode extends Schema.Struct.Type<
  typeof MarkdownInlineCode.fields
> {}
export interface NativeMarkdownLink extends Schema.Struct.Type<
  typeof MarkdownLink.fields
> {}
export interface NativeMarkdownThread extends Schema.Struct.Type<
  typeof MarkdownThread.fields
> {}
export interface NativeMarkdownBreak extends Schema.Struct.Type<
  typeof MarkdownBreak.fields
> {}

export type NativeMarkdownInline =
  | NativeMarkdownText
  | NativeMarkdownStrong
  | NativeMarkdownEmphasis
  | NativeMarkdownDelete
  | NativeMarkdownInlineCode
  | NativeMarkdownLink
  | NativeMarkdownThread
  | NativeMarkdownBreak;

export const NativeMarkdownInline: Schema.Codec<NativeMarkdownInline> =
  Schema.Union([
    MarkdownText,
    MarkdownStrong,
    MarkdownEmphasis,
    MarkdownDelete,
    MarkdownInlineCode,
    MarkdownLink,
    MarkdownThread,
    MarkdownBreak,
  ]).annotate({
    identifier: "NativeMarkdownInline",
    swiftEnum: {
      unlabeledSingleValue: true,
      unknownTagAs: "break",
    } satisfies SwiftEnumAnnotation,
  });

const blocks: Schema.Codec<ReadonlyArray<NativeMarkdownBlock>> = Schema.Array(
  Schema.suspend((): Schema.Codec<NativeMarkdownBlock> => NativeMarkdownBlock),
);

const MarkdownParagraph = Schema.Struct({
  type: Schema.tag("paragraph"),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownHeading = Schema.Struct({
  type: Schema.tag("heading"),
  depth: Schema.Int.annotate(swiftOr("1")),
  children: inlines.annotate(swiftOr("[]")),
});
const MarkdownCode = Schema.Struct({
  type: Schema.tag("code"),
  value: Schema.String.annotate(swiftOr('""')),
  lang: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
});
const MarkdownBlockquote = Schema.Struct({
  type: Schema.tag("blockquote"),
  children: blocks.annotate(swiftOr("[]")),
});
const MarkdownList = Schema.Struct({
  type: Schema.tag("list"),
  ordered: Schema.Boolean.annotate(swiftOr("false")),
  start: Schema.Int.annotate(swiftOr("1")),
  items: Schema.Array(blocks).annotate(swiftOr("[]")),
});
const MarkdownThematicBreak = Schema.Struct({
  type: Schema.tag("thematicBreak"),
});

export interface NativeMarkdownParagraph extends Schema.Struct.Type<
  typeof MarkdownParagraph.fields
> {}
export interface NativeMarkdownHeading extends Schema.Struct.Type<
  typeof MarkdownHeading.fields
> {}
export interface NativeMarkdownCode extends Schema.Struct.Type<
  typeof MarkdownCode.fields
> {}
export interface NativeMarkdownBlockquote extends Schema.Struct.Type<
  typeof MarkdownBlockquote.fields
> {}
export interface NativeMarkdownList extends Schema.Struct.Type<
  typeof MarkdownList.fields
> {}
export interface NativeMarkdownThematicBreak extends Schema.Struct.Type<
  typeof MarkdownThematicBreak.fields
> {}

export type NativeMarkdownBlock =
  | NativeMarkdownParagraph
  | NativeMarkdownHeading
  | NativeMarkdownCode
  | NativeMarkdownBlockquote
  | NativeMarkdownList
  | NativeMarkdownThematicBreak;

export const NativeMarkdownBlock: Schema.Codec<NativeMarkdownBlock> =
  Schema.Union([
    MarkdownParagraph,
    MarkdownHeading,
    MarkdownCode,
    MarkdownBlockquote,
    MarkdownList,
    MarkdownThematicBreak,
  ]).annotate({
    identifier: "NativeMarkdownBlock",
    swiftEnum: {
      unlabeledSingleValue: true,
      unknownTagAs: "thematicBreak",
    } satisfies SwiftEnumAnnotation,
  });

// ── The generic card's parts ──────────────────────────────────────────────

export const NativeCardRow = Schema.Struct({
  key: Schema.String.annotate(swiftOr('""')),
  value: Schema.String.annotate(swiftOr('""')),
}).annotate({ identifier: "NativeCardRow" });
export type NativeCardRow = typeof NativeCardRow.Type;

const CardText = Schema.Struct({
  kind: Schema.tag("text"),
  markdownBlocks: Schema.Array(NativeMarkdownBlock).annotate(swiftOr("[]")),
  displayText: Schema.String.annotate(swiftOr('""')),
}).annotate({
  description: "Markdown, parsed by the bundle as a bubble's is.",
});
const CardCode = Schema.Struct({
  kind: Schema.tag("code"),
  text: Schema.String.annotate(swiftOr('""')),
  language: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  maxLines: Schema.NullOr(Schema.Int).annotate({
    ...swiftNilIfInvalid,
    description: "Clip it to this many lines; null: all of it.",
  }),
}).annotate({ description: "Monospaced text." });
const CardDiff = Schema.Struct({
  kind: Schema.tag("diff"),
  text: Schema.String.annotate(swiftOr('""')),
}).annotate({ description: "A unified diff: `+` lines green, `-` lines red." });
const CardKeyValue = Schema.Struct({
  kind: Schema.tag("keyValue"),
  rows: Schema.Array(NativeCardRow).annotate(swiftOr("[]")),
}).annotate({ description: "Rows of a muted key and its value." });

export interface NativeCardText extends Schema.Struct.Type<
  typeof CardText.fields
> {}
export interface NativeCardCode extends Schema.Struct.Type<
  typeof CardCode.fields
> {}
export interface NativeCardDiff extends Schema.Struct.Type<
  typeof CardDiff.fields
> {}
export interface NativeCardKeyValue extends Schema.Struct.Type<
  typeof CardKeyValue.fields
> {}
export type NativeCardBodyPart =
  NativeCardText | NativeCardCode | NativeCardDiff | NativeCardKeyValue;

export const NativeCardBodyPart: Schema.Codec<NativeCardBodyPart> =
  Schema.Union([CardText, CardCode, CardDiff, CardKeyValue]).annotate({
    identifier: "NativeCardBodyPart",
    description:
      "One part of a card's body. A kind this app does not know draws nothing.",
    swiftEnum: { unknownCase: "unknown" } satisfies SwiftEnumAnnotation,
  });

export const NativeCardButton = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  style: Schema.Literals(["primary", "secondary", "destructive"]).annotate({
    ...swiftOr('"secondary"'),
    description: "`primary` filled with the accent, `destructive` red.",
  }),
  disabled: Schema.Boolean.annotate(swiftOr("false")),
  onPressHandlerId: Schema.Int,
}).annotate({ identifier: "NativeCardButton" });
export type NativeCardButton = typeof NativeCardButton.Type;

export const NativeCardInput = Schema.Struct({
  placeholder: Schema.String.annotate(swiftOr('""')),
  submitLabel: Schema.String.annotate(swiftOr('"Send"')),
  disabled: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "The field and its submit can't be used (offline).",
  }),
  onSubmitHandlerId: Schema.Int.annotate({
    description: "An input handler: Swift sends it the field's text.",
  }),
}).annotate({
  identifier: "NativeCardInput",
  description: "A one-line field; Swift keeps its text until the submit.",
});
export type NativeCardInput = typeof NativeCardInput.Type;

// ── The node tree ─────────────────────────────────────────────────────────

const node: Schema.Codec<IosNativeNode> = Schema.suspend(
  (): Schema.Codec<IosNativeNode> => IosNativeNode,
);

const Screen = Schema.Struct({
  _tag: Schema.tag("Screen"),
  connectionStatus: Schema.Literals([
    "loading",
    "connecting",
    "online",
    "offline",
  ]),
  isReplaying: Schema.Boolean.annotate(swiftOr("false")),
  transcript: node,
  footer: node,
  modalSheet: Schema.NullOr(node),
  threadSheet: Schema.NullOr(node).annotate(swiftNilIfInvalid),
  /** The server's node name, only with two or more servers. */
  serverLabel: Schema.NullOr(Schema.String),
  callButton: Schema.NullOr(node).annotate({
    ...swiftNilIfInvalid,
    description:
      "The Call button (a `Fab`), where calls work and none is on; null while the composer has the focus or a question's options are up.",
  }),
  callBar: Schema.Array(node).annotate({
    ...swiftOr("[]"),
    description:
      "The call's nodes: the choice of mode above the footer (`ThreadNote`s and a `QuestionOptionsBar`), a minimized call's `CallPill` above the footer, and the `CallScreen` that covers the chat. Empty with no call.",
  }),
  menuButton: Schema.NullOr(node).annotate({
    ...swiftNilIfInvalid,
    description:
      "The round `MenuButton` floating at the top left, over the transcript.",
  }),
  sidebar: Schema.NullOr(node).annotate({
    ...swiftNilIfInvalid,
    description: "The threads drawer (`Sidebar`), only while open.",
  }),
});

const Fab = Schema.Struct({
  _tag: Schema.tag("Fab"),
  id: Schema.String,
  icon: Schema.Literal("phone").annotate({
    description: "Which icon: `phone` (an SF Symbol in Swift).",
  }),
  label: Schema.String,
  isExpanded: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "What it opens is open (the call picker).",
  }),
  onTapHandlerId: Schema.Int,
}).annotate({
  description:
    "A round floating button over the transcript, above the composer at the right.",
});

const MenuButton = Schema.Struct({
  _tag: Schema.tag("MenuButton"),
  label: Schema.String,
  badge: Schema.Boolean.annotate({
    description: "A small accent dot: a thread is active.",
  }),
  onTapHandlerId: Schema.Int.annotate({
    description: "Opens the drawer (a swipe from the left edge too).",
  }),
});

const AddButton = Schema.Struct({
  _tag: Schema.tag("AddButton"),
  label: Schema.String,
  onTapHandlerId: Schema.Int.annotate({
    description: "Nothing yet; later it attaches files to a message.",
  }),
});

const Sidebar = Schema.Struct({
  _tag: Schema.tag("Sidebar"),
  sections: Schema.Array(NativeSidebarSection),
  onCloseHandlerId: Schema.Int.annotate({
    description: "The scrim, a swipe back, Escape.",
  }),
}).annotate({
  description: "The threads drawer, from the left over the chat.",
});

const Transcript = Schema.Struct({
  _tag: Schema.tag("Transcript"),
  replayNotice: Schema.NullOr(node),
  emptyNotice: Schema.NullOr(node),
  items: Schema.Array(node).annotate({
    description:
      "Bubbles and thread cards, oldest first, in time order, with a `DateSeparator` before the first of each day.",
  }),
  thinkingIndicator: Schema.NullOr(node),
});

const ReplayNotice = Schema.Struct({
  _tag: Schema.tag("ReplayNotice"),
  loaded: Schema.Int,
  total: Schema.Int,
  remaining: Schema.Int.annotate(swiftOr("max(0, total - loaded)")),
  label: Schema.String.annotate(
    swiftOr('"catching up — \\(loaded)/\\(total)"'),
  ),
  fractionCompleted: Schema.Number,
});

const EmptyNotice = Schema.Struct({
  _tag: Schema.tag("EmptyNotice"),
  text: Schema.String,
});

const Bubble = Schema.Struct({
  _tag: Schema.tag("Bubble"),
  id: Schema.String,
  role: Schema.Literals(["user", "assistant"]),
  content: Schema.String,
  displayText: Schema.String.annotate(swiftOr("content")),
  markdownBlocks: Schema.Array(NativeMarkdownBlock).annotate(swiftOr("[]")),
  isPending: Schema.Boolean,
  isSecret: Schema.Boolean,
  groupedWithPrev: Schema.Boolean.annotate(swiftOr("false")),
  groupedWithNext: Schema.Boolean.annotate(swiftOr("false")),
  attachments: Schema.Array(NativeAttachmentChip).annotate(swiftOr("[]")),
  threadLinks: Schema.Array(NativeThreadLink).annotate({
    ...swiftOr("[]"),
    description:
      "The threads the content mentions: a `thread` markdown node's name taps its handler.",
  }),
  retry: Schema.NullOr(NativeBubbleRetry).annotate(swiftNilIfInvalid),
  reveal: Schema.NullOr(NativeBubbleReveal).annotate(swiftNilIfInvalid),
});

const ModalSheet = Schema.Struct({
  _tag: Schema.tag("ModalSheet"),
  title: Schema.String,
  status: Schema.Literals(["loading", "loaded", "error"]),
  content: Schema.NullOr(Schema.String),
  displayText: Schema.String.annotate(swiftOr('""')),
  markdownBlocks: Schema.Array(NativeMarkdownBlock).annotate(swiftOr("[]")),
  error: Schema.NullOr(Schema.String),
  onCloseHandlerId: Schema.Int,
});

const ThinkingIndicator = Schema.Struct({
  _tag: Schema.tag("ThinkingIndicator"),
  text: Schema.String,
});

const ThreadCard = Schema.Struct({
  _tag: Schema.tag("ThreadCard"),
  id: Schema.String,
  name: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  title: Schema.String,
  meta: Schema.String.annotate({
    ...swiftOr('""'),
    description:
      "`3 steps · find_skills`, `stopping…` after ✕, or how it ended.",
  }),
  isStopping: Schema.Boolean.annotate(swiftOr("false")),
  status: Schema.Literals([
    "waiting",
    "running",
    "needs_input",
    "cancelling",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  ]).annotate({
    ...swiftOr('"running"'),
    description:
      "How the thread stands; `failed` colours the meta line, `needs_input` (it waits for the user's answer) accents it.",
  }),
  onCancelHandlerId: Schema.NullOr(Schema.Int).annotate({
    description:
      "Only while running or waiting for an answer: no ✕ once pressed or ended.",
  }),
  onOpenHandlerId: Schema.Int.annotate({
    description: "Tapping the card opens its conversation (`ThreadSheet`).",
  }),
}).annotate({
  description:
    "An agent thread, running or ended (packages/server/docs/agent-threads.md).",
});

const ThreadSheet = Schema.Struct({
  _tag: Schema.tag("ThreadSheet"),
  threadId: Schema.String,
  name: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  title: Schema.String,
  description: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  meta: Schema.String.annotate({
    ...swiftOr('""'),
    description: "The same status line as the card.",
  }),
  isFull: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "Full screen; otherwise half height.",
  }),
  followups: Schema.Array(NativeThreadFollowup).annotate({
    ...swiftOr("[]"),
    description: "The active follow-ups, under the header.",
  }),
  followupsEnded: Schema.NullOr(Schema.String).annotate({
    ...swiftNilIfInvalid,
    description: "With none active: how the last one ended, muted.",
  }),
  items: Schema.Array(node).annotate({
    ...swiftOr("[]"),
    description:
      "Bubbles, `ThreadStep`s and `ThreadNote`s, oldest first: the brief, the steps, each run's answer and the user's follow-ups.",
  }),
  runningIndicator: Schema.NullOr(node),
  draft: Schema.String.annotate(swiftOr('""')),
  placeholder: Schema.String.annotate(swiftOr('""')),
  canSubmit: Schema.Boolean.annotate(swiftOr("false")),
  onInputHandlerId: Schema.Int,
  onSubmitHandlerId: Schema.Int,
  onCancelHandlerId: Schema.NullOr(Schema.Int).annotate({
    description: "The ✕ that stops the thread, only while it runs.",
  }),
  onCloseHandlerId: Schema.Int,
  onExpandHandlerId: Schema.Int.annotate({
    description: "Dragged up from half height.",
  }),
  onCollapseHandlerId: Schema.Int.annotate({
    description: "Dragged down from full screen.",
  }),
  icon: Schema.String.annotate({
    ...swiftOr('"🧵"'),
    description:
      "Before the title: `🧵` for a thread, `🔐` for the Approvals sheet.",
  }),
  hasComposer: Schema.Boolean.annotate({
    ...swiftOr("true"),
    description:
      "False: no composer (the Approvals sheet); the draft fields are unused.",
  }),
}).annotate({
  description:
    "The conversation of the thread card the user opened, with its own composer; also the Approvals sheet, without one.",
});

const ThreadStep = Schema.Struct({
  _tag: Schema.tag("ThreadStep"),
  id: Schema.String,
  markdownBlocks: Schema.Array(NativeMarkdownBlock).annotate({
    ...swiftOr("[]"),
    description: "What the model said, as a bubble renders it; empty for none.",
  }),
  displayText: Schema.String.annotate(swiftOr('""')),
  toolCalls: Schema.Array(NativeThreadToolCall).annotate(swiftOr("[]")),
}).annotate({ description: "One step of a thread, in its sheet." });

const DateSeparator = Schema.Struct({
  _tag: Schema.tag("DateSeparator"),
  id: Schema.String.annotate({
    description: "One per day: stable while messages arrive.",
  }),
  label: Schema.String.annotate({
    description: "The day and the time of its first entry: `Yesterday 08:49`.",
  }),
}).annotate({
  description: "The line that starts a day in the transcript.",
});

const ThreadNote = Schema.Struct({
  _tag: Schema.tag("ThreadNote"),
  text: Schema.String,
  role: Schema.Literals(["user", "assistant", "system"]).annotate({
    description: "Which side it sits on; `system` in the middle.",
  }),
  tone: Schema.NullOr(Schema.Literal("warning")).annotate({
    ...swiftNilIfInvalid,
    description:
      "`warning` stands out: a call running out of time, or what broke it.",
  }),
});

const Card = Schema.Struct({
  _tag: Schema.tag("Card"),
  id: Schema.String.annotate({ description: "Stable: the view's identity." }),
  tone: Schema.Literals([
    "neutral",
    "info",
    "success",
    "warning",
    "danger",
  ]).annotate({
    ...swiftOr('"neutral"'),
    description: "The colour of its edge and icon.",
  }),
  icon: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  title: Schema.String,
  subtitle: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  status: Schema.NullOr(Schema.String).annotate({
    ...swiftNilIfInvalid,
    description: "A short line under the body: `Answered: Yes`.",
  }),
  parts: Schema.Array(NativeCardBodyPart).annotate({
    ...swiftOr("[]"),
    description: "The body, in order.",
  }),
  buttons: Schema.Array(NativeCardButton).annotate(swiftOr("[]")),
  input: Schema.NullOr(NativeCardInput).annotate(swiftNilIfInvalid),
  busy: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "A spinner; the buttons and the input are disabled.",
  }),
}).annotate({
  description:
    "One card made of parts (`UiBuilder.card`): a new card is new props, not new Swift.",
});

const QuestionOptionsBar = Schema.Struct({
  _tag: Schema.tag("QuestionOptionsBar"),
  messageId: Schema.String,
  prompt: Schema.String,
  options: Schema.Array(NativeQuestionOption),
  dismissText: Schema.NullOr(Schema.String).annotate({
    ...swiftNilIfInvalid,
    description:
      'What the dismiss button says instead of "×" (a call\'s "End").',
  }),
  onDismissHandlerId: Schema.Int,
});

const IntentRail = Schema.Struct({
  _tag: Schema.tag("IntentRail"),
  candidates: Schema.Array(NativeIntentChip),
  onCloseHandlerId: Schema.Int.annotate(swiftOr("0")),
});

const CallScreen = Schema.Struct({
  _tag: Schema.tag("CallScreen"),
  title: Schema.String,
  time: Schema.NullOr(Schema.String).annotate({
    ...swiftNilIfInvalid,
    description: "The time left, `4:12`.",
  }),
  timeWarning: Schema.Boolean.annotate(swiftOr("false")),
  details: Schema.String.annotate({
    ...swiftOr('""'),
    description: "`Reconnecting… · Opening · muted · 🔖 2`.",
  }),
  detailsWarning: Schema.Boolean.annotate(swiftOr("false")),
  figure: Schema.Literals(["listen", "speak", "think", "cloud"]).annotate({
    ...swiftOr('"cloud"'),
    description: "What the dot figure shows (`call-figure.shapes.ts`).",
  }),
  notice: Schema.NullOr(Schema.String).annotate(swiftNilIfInvalid),
  failure: Schema.NullOr(Schema.String).annotate({
    ...swiftNilIfInvalid,
    description: "Why the call failed; its only control is Dismiss.",
  }),
  lines: Schema.Array(NativeCallLine).annotate({
    ...swiftOr("[]"),
    description: "Oldest first; the newest sits at the bottom.",
  }),
  controls: Schema.Array(NativeCallControl).annotate(swiftOr("[]")),
  onMinimizeHandlerId: Schema.NullOr(Schema.Int).annotate({
    ...swiftNilIfInvalid,
    description: "The chevron; null when the call failed.",
  }),
}).annotate({ description: "A call in progress, over the whole chat." });

const CallPill = Schema.Struct({
  _tag: Schema.tag("CallPill"),
  text: Schema.String.annotate({ description: "`📞 Weekly review · 4:12`" }),
  warning: Schema.Boolean.annotate(swiftOr("false")),
  onOpenHandlerId: Schema.Int,
}).annotate({ description: "A minimized call, above the footer." });

const AttributedComposer = Schema.Struct({
  _tag: Schema.tag("AttributedComposer"),
  draft: Schema.String,
  placeholder: Schema.String,
  highlightSpans: Schema.Array(AttributedHighlightSpan).annotate({
    description:
      "Native `NSRange` highlight spans for `UITextView.attributedText`.",
  }),
  predictedIntentSkill: Schema.NullOr(Schema.String).annotate(
    swiftNilIfInvalid,
  ),
  predictedIntentLabel: Schema.NullOr(Schema.String).annotate(
    swiftNilIfInvalid,
  ),
  predictedIntentScorePercent: Schema.NullOr(Schema.Int).annotate(
    swiftNilIfInvalid,
  ),
  predictedIntentIsPicked: Schema.Boolean.annotate(swiftOr("false")),
  intentRail: Schema.NullOr(node),
  showRailToggle: Schema.Boolean,
  onToggleRailHandlerId: Schema.Int,
  onInputHandlerId: Schema.Int,
  onSubmitHandlerId: Schema.Int,
  canSubmit: Schema.Boolean,
  threadSuggestions: Schema.Array(NativeThreadSuggestion).annotate({
    ...swiftOr("[]"),
    description: "Names offered while a `#…` is typed.",
  }),
  showSend: Schema.Boolean.annotate({
    ...swiftOr("true"),
    description:
      "The send button inside the field: only while there is text. Without it, the microphone when `voice` is set.",
  }),
  focused: Schema.Boolean.annotate({
    ...swiftOr("false"),
    description: "The model's focus: the field takes the whole width.",
  }),
  onFocusHandlerId: Schema.Int.annotate({
    ...swiftOr("0"),
    description: "Tapped when the field takes the focus (0: none).",
  }),
  onBlurHandlerId: Schema.Int.annotate({
    ...swiftOr("0"),
    description: "Tapped when it loses it (0: none).",
  }),
  voice: Schema.NullOr(NativeComposerVoice).annotate(swiftNilIfInvalid),
  addButton: Schema.NullOr(node).annotate({
    ...swiftNilIfInvalid,
    description:
      "The `AddButton` inside the field, at its start; null while a voice message records.",
  }),
});

export interface IosNativeScreen extends Schema.Struct.Type<
  typeof Screen.fields
> {}
export interface IosNativeTranscript extends Schema.Struct.Type<
  typeof Transcript.fields
> {}
export interface IosNativeReplayNotice extends Schema.Struct.Type<
  typeof ReplayNotice.fields
> {}
export interface IosNativeEmptyNotice extends Schema.Struct.Type<
  typeof EmptyNotice.fields
> {}
export interface IosNativeBubble extends Schema.Struct.Type<
  typeof Bubble.fields
> {}
export interface IosNativeModalSheet extends Schema.Struct.Type<
  typeof ModalSheet.fields
> {}
export interface IosNativeThinkingIndicator extends Schema.Struct.Type<
  typeof ThinkingIndicator.fields
> {}
export interface IosNativeThreadCard extends Schema.Struct.Type<
  typeof ThreadCard.fields
> {}
export interface IosNativeThreadSheet extends Schema.Struct.Type<
  typeof ThreadSheet.fields
> {}
export interface IosNativeThreadStep extends Schema.Struct.Type<
  typeof ThreadStep.fields
> {}
export interface IosNativeThreadNote extends Schema.Struct.Type<
  typeof ThreadNote.fields
> {}
export interface IosNativeDateSeparator extends Schema.Struct.Type<
  typeof DateSeparator.fields
> {}
export interface IosNativeCard extends Schema.Struct.Type<typeof Card.fields> {}
export interface IosNativeQuestionOptionsBar extends Schema.Struct.Type<
  typeof QuestionOptionsBar.fields
> {}
export interface IosNativeIntentRail extends Schema.Struct.Type<
  typeof IntentRail.fields
> {}
export interface IosNativeCallScreen extends Schema.Struct.Type<
  typeof CallScreen.fields
> {}
export interface IosNativeCallPill extends Schema.Struct.Type<
  typeof CallPill.fields
> {}
export interface IosNativeAttributedComposer extends Schema.Struct.Type<
  typeof AttributedComposer.fields
> {}
export interface IosNativeFab extends Schema.Struct.Type<typeof Fab.fields> {}
export interface IosNativeMenuButton extends Schema.Struct.Type<
  typeof MenuButton.fields
> {}
export interface IosNativeAddButton extends Schema.Struct.Type<
  typeof AddButton.fields
> {}
export interface IosNativeSidebar extends Schema.Struct.Type<
  typeof Sidebar.fields
> {}

export type IosNativeNode =
  | IosNativeScreen
  | IosNativeTranscript
  | IosNativeReplayNotice
  | IosNativeEmptyNotice
  | IosNativeBubble
  | IosNativeModalSheet
  | IosNativeThinkingIndicator
  | IosNativeThreadCard
  | IosNativeThreadSheet
  | IosNativeThreadStep
  | IosNativeThreadNote
  | IosNativeDateSeparator
  | IosNativeCard
  | IosNativeQuestionOptionsBar
  | IosNativeIntentRail
  | IosNativeAttributedComposer
  | IosNativeCallScreen
  | IosNativeCallPill
  | IosNativeMenuButton
  | IosNativeAddButton
  | IosNativeSidebar
  | IosNativeFab;

export const IosNativeNode: Schema.Codec<IosNativeNode> = Schema.Union([
  Screen,
  Transcript,
  ReplayNotice,
  EmptyNotice,
  Bubble,
  ModalSheet,
  ThinkingIndicator,
  ThreadCard,
  ThreadSheet,
  ThreadStep,
  ThreadNote,
  DateSeparator,
  Card,
  QuestionOptionsBar,
  IntentRail,
  AttributedComposer,
  CallScreen,
  CallPill,
  MenuButton,
  AddButton,
  Sidebar,
  Fab,
]).annotate({
  identifier: "IosNativeNode",
  // A node this app does not know (a newer bundle) draws nothing, instead
  // of failing the whole tree and freezing the screen on its last state.
  swiftEnum: { unknownCase: "unknown" } satisfies SwiftEnumAnnotation,
});

/** The named types the Swift generator writes, in file order. */
export const SWIFT_NODE_TYPES: ReadonlyArray<Schema.Top> = [
  AttributedHighlightSpan,
  NativeQuestionOption,
  NativeIntentChip,
  NativeAttachmentChip,
  NativeThreadLink,
  NativeThreadSuggestion,
  NativeComposerVoice,
  NativeComposerRecording,
  NativeBubbleRetry,
  NativeBubbleReveal,
  NativeSidebarRow,
  NativeSidebarSection,
  NativeThreadToolCall,
  NativeThreadFollowup,
  NativeCallLine,
  NativeCallControl,
  NativeCardRow,
  NativeCardButton,
  NativeCardInput,
  NativeMarkdownInline,
  NativeMarkdownBlock,
  NativeCardBodyPart,
  IosNativeNode,
];
