import assert from "node:assert/strict";
import { test } from "node:test";

import { messageCardOf } from "./message.card";

test("no card in the metadata: null", () => {
  assert.equal(messageCardOf(null), null);
  assert.equal(messageCardOf({}), null);
  assert.equal(messageCardOf({ card: "x" }), null);
});

test("a card keeps its known fields and parts", () => {
  assert.deepEqual(
    messageCardOf({
      card: {
        title: "Delete a task",
        icon: "🗑️",
        subtitle: "tasks",
        tone: "warning",
        body: [
          { kind: "text", markdown: "**Sure?**" },
          { kind: "code", text: "rm -rf build", language: "sh", maxLines: 4.7 },
          { kind: "diff", text: "-a\n+b" },
          { kind: "keyValue", rows: [{ key: "id", value: "42" }] },
        ],
      },
    }),
    {
      title: "Delete a task",
      icon: "🗑️",
      subtitle: "tasks",
      tone: "warning",
      body: [
        { kind: "text", markdown: "**Sure?**" },
        { kind: "code", text: "rm -rf build", language: "sh", maxLines: 4 },
        { kind: "diff", text: "-a\n+b" },
        { kind: "keyValue", rows: [{ key: "id", value: "42" }] },
      ],
    },
  );
});

test("an unknown part, a bad field and a bad row are left out", () => {
  assert.deepEqual(
    messageCardOf({
      card: {
        title: 7,
        tone: "purple",
        body: [
          { kind: "chart", points: [1, 2] },
          { kind: "text" },
          { kind: "keyValue", rows: [{ key: "a", value: "b" }, { key: 1 }, null] },
        ],
      },
    }),
    { body: [{ kind: "keyValue", rows: [{ key: "a", value: "b" }] }] },
  );
});

test("an empty card is a card with nothing set", () => {
  assert.deepEqual(messageCardOf({ card: {} }), {});
});
