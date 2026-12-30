import { test } from "node:test";
import assert from "node:assert/strict";

import {
  nextStreamingDraft,
  REVEAL_SPREAD_MS,
  REVEAL_STEP_MS,
  revealDelayMs,
  revealFromDraft,
  revealWords,
  revealWordsBefore,
} from "./reveal";

test("words are counted as drawn: a heading's, a list's and a fence's marks are none", () => {
  assert.equal(revealWords("Olá, tudo bem?"), 3);
  assert.equal(revealWords("## Plano\n\n- comprar **pão**\n- 2 litros\n1. um"), 6);
  assert.equal(revealWords("```ts\nconst a = 1\n```"), 4);
  assert.equal(revealWords("  \n "), 0);
});

test("the words before a character count are those of that much text", () => {
  const text = "Você tem duas tarefas hoje.";
  assert.equal(revealWordsBefore(text, 0), 0);
  assert.equal(revealWordsBefore(text, "Você tem ".length), 2);
  assert.equal(revealWordsBefore(text, 999), 5);
});

test("words start one step apart, and what had started starts at once", () => {
  const reveal = { settled: 0, from: 2 };
  assert.equal(revealDelayMs(0, reveal, 6), 0);
  assert.equal(revealDelayMs(2, reveal, 6), 0);
  assert.equal(revealDelayMs(3, reveal, 6), REVEAL_STEP_MS);
  assert.equal(revealDelayMs(5, reveal, 6), 3 * REVEAL_STEP_MS);
});

test("a long text takes no longer than the spread", () => {
  const reveal = { settled: 0, from: 0 };
  const last = revealDelayMs(999, reveal, 1000);
  assert.ok(last <= REVEAL_SPREAD_MS, String(last));
  assert.ok(last > REVEAL_SPREAD_MS * 0.9, String(last));
});

test("a draft remembers how much of it the one before held", () => {
  const first = nextStreamingDraft(null, "Olá");
  assert.deepEqual(first, { text: "Olá", shown: 0 });
  assert.deepEqual(nextStreamingDraft(first, "Olá, tudo"), { text: "Olá, tudo", shown: 3 });
  // A new turn's text is not a longer one: nothing of it was on screen.
  assert.deepEqual(nextStreamingDraft(first, "Pronto"), { text: "Pronto", shown: 0 });
  assert.equal(nextStreamingDraft(first, ""), null);
});

test("a message goes on from the draft it starts with, else from its start", () => {
  const draft = { text: "Você tem duas ", shown: 0 };
  assert.equal(revealFromDraft(draft, "Você tem duas tarefas."), "Você tem duas".length);
  assert.equal(revealFromDraft(draft, "Outra resposta."), 0);
  assert.equal(revealFromDraft(null, "Qualquer."), 0);
});
