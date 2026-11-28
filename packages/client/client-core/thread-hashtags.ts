/**
 * `#name` in the chat: which hashtags point at a known agent thread, where
 * they become tappable, and the names the composer offers while one is typed.
 * The syntax is `@laika/shared/thread-names`'; a name no thread has stays
 * plain text.
 */

import { parseThreadHashtags } from "@laika/shared/thread-names";

import type { BlockNode, InlineNode } from "./markdown";
import type { ThreadCard } from "./thread-cards";

/** The known names `text` mentions, each once, in order. Only syntax and
 *  membership: one inside a code span is still listed (it isn't linked). */
export const mentionedThreadNames = (
  text: string,
  known: { has(name: string): boolean },
): ReadonlyArray<string> => [
  ...new Set(
    parseThreadHashtags(text)
      .map((tag) => tag.name)
      .filter((name) => known.has(name)),
  ),
];

/** `value` as text and thread nodes; `parsed` is what to look for tags in. */
const splitText = (
  value: string,
  known: ReadonlySet<string>,
  parsed: string = value,
): InlineNode[] => {
  const out: InlineNode[] = [];
  let from = 0;
  for (const tag of parseThreadHashtags(parsed)) {
    if (!known.has(tag.name)) continue;
    if (tag.index > from) {
      out.push({ type: "text", value: value.slice(from, tag.index) });
    }
    from = tag.index + tag.length;
    out.push({
      type: "thread",
      name: tag.name,
      value: value.slice(tag.index, from),
    });
  }
  if (from < value.length) {
    out.push({ type: "text", value: value.slice(from) });
  }
  return out;
};

const linkInline = (
  node: InlineNode,
  known: ReadonlySet<string>,
): InlineNode[] => {
  switch (node.type) {
    case "text":
      return splitText(node.value, known);
    case "strong":
    case "emphasis":
    case "delete":
      return [
        {
          ...node,
          children: node.children.flatMap((c) => linkInline(c, known)),
        },
      ];
    // Code stays code, and a link already goes somewhere.
    default:
      return [node];
  }
};

/** Parsed markdown with the known threads' hashtags as `thread` nodes. */
export const linkThreadHashtags = (
  blocks: ReadonlyArray<BlockNode>,
  known: ReadonlySet<string>,
): BlockNode[] =>
  blocks.map((block): BlockNode => {
    switch (block.type) {
      case "paragraph":
      case "heading":
        return {
          ...block,
          children: block.children.flatMap((c) => linkInline(c, known)),
        };
      case "blockquote":
        return { ...block, children: linkThreadHashtags(block.children, known) };
      case "list":
        return {
          ...block,
          items: block.items.map((item) => linkThreadHashtags(item, known)),
        };
      default:
        return block;
    }
  });

/** Backtick spans and fences, the closing one optional for a fence. */
const CODE_RE = /```[\s\S]*?(?:```|$)|(`+)[^`]*?\1/g;

/**
 * The same for text shown as written (a user bubble with no markdown):
 * the characters stay, backticks included, and a hashtag between them is not
 * linked. Null when nothing is, so the caller keeps the plain string.
 */
export const linkPlainThreadHashtags = (
  text: string,
  known: ReadonlySet<string>,
): ReadonlyArray<InlineNode> | null => {
  // Same length, so the tags' positions hold in the original.
  const masked = text.replace(CODE_RE, (code) => "_".repeat(code.length));
  const nodes = splitText(text, known, masked);
  if (!nodes.some((n) => n.type === "thread")) return null;
  // Newlines as breaks, as the markdown parser gives them.
  return nodes.flatMap((node): InlineNode[] =>
    node.type !== "text"
      ? [node]
      : node.value.split("\n").flatMap((line, i): InlineNode[] => [
          ...(i > 0 ? [{ type: "break" as const }] : []),
          ...(line ? [{ type: "text" as const, value: line }] : []),
        ]),
  );
};

/** How many names the composer offers at once. */
export const MAX_THREAD_SUGGESTIONS = 5;

export interface ThreadSuggestion {
  readonly name: string;
  readonly title: string;
  /** The draft with the hashtag being typed completed to this name. */
  readonly draft: string;
}

const TYPING_RE = /(?:^|\s)#([a-z0-9-]*)$/i;

/**
 * The threads whose name starts with the `#…` at the end of `draft`, newest
 * first. None unless a hashtag is being typed, or once it is a full name that
 * no other one continues.
 */
export const threadSuggestions = (
  draft: string,
  cards: ReadonlyArray<ThreadCard>,
): ReadonlyArray<ThreadSuggestion> => {
  const typed = TYPING_RE.exec(draft)?.[1];
  if (typed === undefined) return [];
  const prefix = typed.toLowerCase();
  const head = draft.slice(0, draft.length - typed.length);
  const matches = cards
    .filter((c) => c.name?.startsWith(prefix))
    .sort((a, b) => b.startedAt - a.startedAt);
  if (matches.length === 1 && matches[0]!.name === prefix) return [];
  return matches.slice(0, MAX_THREAD_SUGGESTIONS).map((c) => ({
    name: c.name!,
    title: c.title,
    draft: `${head}${c.name} `,
  }));
};
