// Minimal markdown parser producing an mdast-shaped mini-AST.
//
// Why not micromark/remark: its tokenizer uses `\p{…}` unicode-property
// regexes, which older JS engines reject at
// bytecode-compile time. This covers the subset Laika messages actually use:
// headings, paragraphs, fenced code, blockquotes, lists, hr, bold, italic,
// strikethrough, inline code, links, hard breaks.

export type InlineNode =
  | { type: "text"; value: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "emphasis"; children: InlineNode[] }
  | { type: "delete"; children: InlineNode[] }
  | { type: "inlineCode"; value: string }
  | { type: "link"; url: string; children: InlineNode[] }
  /** A known thread's `#name`; added by `thread-hashtags.ts`, not parsed. */
  | { type: "thread"; name: string; value: string }
  | { type: "break" };

export type BlockNode =
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "heading"; depth: number; children: InlineNode[] }
  | { type: "code"; value: string; lang: string | null }
  | { type: "blockquote"; children: BlockNode[] }
  | { type: "list"; ordered: boolean; start: number; items: BlockNode[][] }
  | { type: "thematicBreak" };

// --- inline ---------------------------------------------------------------

// The last alternative — a bare http(s) URL — is load-bearing, not a nicety.
// Without it `?response_type=code&client_id=x` is read as EMPHASIS: the run
// between the two underscores becomes italic and the underscores are deleted,
// silently corrupting the URL. OAuth links are exactly the case, so a URL has
// to be consumed whole before the emphasis rules can see inside it.
//
// Position in the alternation doesn't decide that — JS regex is leftmost-first,
// and the URL starts before its own underscores, so it wins on position. It is
// appended at the end purely to keep the existing capture-group numbers stable.
const INLINE_TOKEN =
  /(`+)([^`]*?)\1|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*?)\*|_([^_\s][^_]*?)_|~~([^~]+)~~|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+)/;

export function parseInline(
  text: string,
  options?: { readonly insideLink?: boolean },
): InlineNode[] {
  const out: InlineNode[] = [];
  let rest = text;
  while (rest.length > 0) {
    const match = INLINE_TOKEN.exec(rest);
    if (!match || match.index === undefined) {
      pushText(out, rest);
      break;
    }
    if (match.index > 0) pushText(out, rest.slice(0, match.index));
    let consumed = match[0].length;
    if (match[2] !== undefined) {
      out.push({ type: "inlineCode", value: match[2] });
    } else if (match[3] !== undefined || match[4] !== undefined) {
      out.push({
        type: "strong",
        children: parseInline(match[3] ?? match[4]!, options),
      });
    } else if (match[5] !== undefined || match[6] !== undefined) {
      out.push({
        type: "emphasis",
        children: parseInline(match[5] ?? match[6]!, options),
      });
    } else if (match[7] !== undefined) {
      out.push({ type: "delete", children: parseInline(match[7], options) });
    } else if (match[8] !== undefined && match[9] !== undefined) {
      out.push({
        type: "link",
        url: match[9],
        children: parseInline(match[8], { insideLink: true }),
      });
    } else if (match[10] !== undefined) {
      // Bare URL → autolink. Trailing sentence punctuation belongs to the
      // sentence, not the address ("see https://x.dev." must not link the dot),
      // so it is trimmed and handed back to the text run.
      const url = match[10].replace(/[.,;:!?]+$/, "");
      if (options?.insideLink) {
        pushText(out, url);
      } else {
        out.push({
          type: "link",
          url,
          children: [{ type: "text", value: url }],
        });
      }
      consumed = url.length;
    }
    rest = rest.slice(match.index + consumed);
  }
  return out;
}

// Single newlines inside a paragraph render as hard breaks (remark-breaks
// parity — chat messages treat every newline as a line break).
function pushText(out: InlineNode[], value: string): void {
  const lines = value.split("\n");
  lines.forEach((line, i) => {
    if (i > 0) out.push({ type: "break" });
    if (line.length > 0) out.push({ type: "text", value: line });
  });
}

// --- blocks ---------------------------------------------------------------

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const FENCE_RE = /^```(\w*)\s*$/;
const HR_RE = /^(?:-{3,}|\*{3,}|_{3,})\s*$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*(\d+)[.)]\s+(.*)$/;
const QUOTE_RE = /^>\s?(.*)$/;

export function parseMarkdown(source: string): BlockNode[] {
  const lines = (source ?? "").replace(/\r\n/g, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === "") {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const lang = fence[1] || null;
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE_RE.test(lines[i]!)) {
        body.push(lines[i]!);
        i++;
      }
      i++; // closing fence
      blocks.push({ type: "code", value: body.join("\n"), lang });
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        depth: heading[1]!.length,
        children: parseInline(heading[2]!),
      });
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      blocks.push({ type: "thematicBreak" });
      i++;
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        inner.push(QUOTE_RE.exec(lines[i]!)![1]!);
        i++;
      }
      blocks.push({
        type: "blockquote",
        children: parseMarkdown(inner.join("\n")),
      });
      continue;
    }

    const ol = OL_RE.exec(line);
    const ul = ol ? null : UL_RE.exec(line);
    if (ol || ul) {
      const ordered = Boolean(ol);
      const start = ol ? parseInt(ol[1]!, 10) : 1;
      const items: BlockNode[][] = [];
      while (i < lines.length) {
        const m = ordered ? OL_RE.exec(lines[i]!) : UL_RE.exec(lines[i]!);
        if (!m) break;
        const content = ordered ? m[2]! : m[1]!;
        items.push([{ type: "paragraph", children: parseInline(content) }]);
        i++;
      }
      blocks.push({ type: "list", ordered, start, items });
      continue;
    }

    // Paragraph: consume until a blank line or a block starter.
    const para: string[] = [line];
    i++;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !HEADING_RE.test(lines[i]!) &&
      !FENCE_RE.test(lines[i]!) &&
      !HR_RE.test(lines[i]!) &&
      !QUOTE_RE.test(lines[i]!) &&
      !UL_RE.test(lines[i]!) &&
      !OL_RE.test(lines[i]!)
    ) {
      para.push(lines[i]!);
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
  }

  return blocks;
}
