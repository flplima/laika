import { test } from "node:test";
import assert from "node:assert/strict";

import { parseMarkdown, type BlockNode, type InlineNode } from "./markdown";
import type { ThreadCard } from "./thread-cards";
import {
  linkPlainThreadHashtags,
  linkThreadHashtags,
  mentionedThreadNames,
  threadSuggestions,
} from "./thread-hashtags";

const known = new Set(["nas", "trip-plan"]);

/** The linked tags, as written, wherever they are in the tree. */
const linked = (nodes: ReadonlyArray<BlockNode | InlineNode>): string[] =>
  nodes.flatMap((n): string[] => {
    if (n.type === "thread") return [n.value];
    if (n.type === "list") return n.items.flatMap(linked);
    return "children" in n ? linked(n.children) : [];
  });

const inMarkdown = (text: string): string[] =>
  linked(linkThreadHashtags(parseMarkdown(text), known));

test("a known name is linked wherever markdown shows text", () => {
  assert.deepEqual(
    inMarkdown(
      "# About #nas\n\nsee **#Trip-Plan**, #nas.\n\n- #nas\n\n> *#trip-plan*",
    ),
    ["#nas", "#Trip-Plan", "#nas", "#nas", "#trip-plan"],
  );
});

test("unknown names, code, links and URLs stay as they were", () => {
  for (const text of [
    "#other and #nas-2",
    "`#nas`",
    "```\n#nas\n```",
    "[#nas](https://example.com)",
    "https://example.com/page#nas",
    "https://example.com/?#nas",
    "issue/#nas a#nas",
  ]) {
    assert.deepEqual(inMarkdown(text), [], text);
    const blocks = parseMarkdown(text);
    assert.deepEqual(linkThreadHashtags(blocks, known), blocks, text);
  }
});

test("plain text keeps every character, and skips backtick spans", () => {
  const text = "ask `#nas` **not bold** #nas\nand #other";
  const nodes = linkPlainThreadHashtags(text, known)!;
  assert.deepEqual(linked(nodes), ["#nas"]);
  assert.equal(
    nodes
      .map((n) =>
        n.type === "break" ? "\n" : "value" in n ? n.value : "?",
      )
      .join(""),
    text,
  );
  assert.equal(linkPlainThreadHashtags("`#nas` #other", known), null);
  assert.equal(linkPlainThreadHashtags("```\n#nas", known), null);
});

test("mentions are the known names, once each", () => {
  assert.deepEqual(mentionedThreadNames("#NAS #nas #x #trip-plan", known), [
    "nas",
    "trip-plan",
  ]);
});

const card = (name: string, startedAt: number): ThreadCard => ({
  id: name,
  name,
  title: name,
  state: "completed",
  steps: 0,
  progress: null,
  startedAt,
});

test("typing a # offers the matching names, newest first", () => {
  const cards = [card("nas", 1), card("nas-backup", 2), card("trip", 3)];
  assert.deepEqual(
    threadSuggestions("ask #na", cards).map((s) => [s.name, s.draft]),
    [
      ["nas-backup", "ask #nas-backup "],
      ["nas", "ask #nas "],
    ],
  );
  assert.equal(threadSuggestions("#", cards).length, 3);
  for (const draft of ["ask na", "a#na", "#trip", "#nas done", "#zzz"]) {
    assert.deepEqual(threadSuggestions(draft, cards), [], draft);
  }
});
