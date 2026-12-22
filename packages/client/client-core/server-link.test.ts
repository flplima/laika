import { test } from "node:test";
import assert from "node:assert/strict";

import {
  NOT_TEXT_MESSAGE,
  documentForSheet,
  formatCallDate,
  serverLinkTarget,
  sheetErrorText,
} from "./server-link";

const BASES = ["https://a.example.test/api", "https://b.example.test:8450/api"];

test("a server-relative link opens in the sheet, on the server in use", () => {
  assert.deepEqual(serverLinkTarget("/api/assets/x.json", BASES, "Transcript"), {
    url: "https://a.example.test/api/assets/x.json",
    title: "Transcript",
  });
  assert.deepEqual(serverLinkTarget(" /api/assets/review%20one.md ", BASES), {
    url: "https://a.example.test/api/assets/review%20one.md",
    title: "review one.md",
  });
});

test("without a base a relative link stays relative", () => {
  assert.deepEqual(serverLinkTarget("/api/assets/x.json", [], "Transcript"), {
    url: "/api/assets/x.json",
    title: "Transcript",
  });
  assert.equal(serverLinkTarget("https://a.example.test/api/x", []), null);
});

test("an absolute link to any of the app's servers opens in the sheet", () => {
  assert.equal(
    serverLinkTarget("https://B.example.test:8450/api/assets/t.json", BASES)?.url,
    "https://B.example.test:8450/api/assets/t.json",
  );
});

test("other sites, the web app's pages and files that are not text open outside", () => {
  for (const raw of [
    "https://ci.example.com/run/1",
    "https://a.example.test.evil.test/api/x",
    "http://a.example.test/api/x",
    "//a.example.test/api/x",
    "https://a.example.test/",
    "https://a.example.test/robot",
    "/api/assets/photo.PNG",
    "/api/assets/scan.pdf?x=1",
    "/api/assets/voice.m4a",
    "mailto:someone@example.com",
    "",
  ]) {
    assert.equal(serverLinkTarget(raw, BASES), null, raw);
  }
});

const STORED_CALL = {
  callId: "c1",
  mode: "coach__weekly-review",
  reason: "hangup",
  startedAt: Date.UTC(2026, 11, 22, 21, 40),
  durationSec: 95.4,
  transcript: [
    { speaker: "assistant", text: "Hi! How was\nthe week?", atSec: 1 },
    { speaker: "user", text: "Good, shipped calls.", atSec: 4 },
    { speaker: "user", text: "   ", atSec: 6 },
  ],
  bookmarks: [],
  toolCalls: [],
};

test("a call transcript reads as turns, under its mode, date and length", () => {
  const shown = documentForSheet(
    JSON.stringify(STORED_CALL, null, 2),
    "application/json; charset=utf-8",
  );
  assert.equal(
    shown,
    [
      `📞 weekly-review · ${formatCallDate(STORED_CALL.startedAt)} · 1:35`,
      "**Laika:** Hi! How was the week?",
      "**You:** Good, shipped calls.",
    ].join("\n\n"),
  );
});

test("a transcript is recognised by its shape when the server says text/plain", () => {
  const shown = documentForSheet(JSON.stringify(STORED_CALL), "text/plain;charset=UTF-8");
  assert.ok(typeof shown === "string" && shown.includes("**You:** Good, shipped calls."));
});

test("other JSON is pretty-printed in a code block", () => {
  assert.equal(
    documentForSheet('{"a":1,"b":[true]}', "application/json"),
    '```json\n{\n  "a": 1,\n  "b": [\n    true\n  ]\n}\n```',
  );
  assert.equal(documentForSheet("{not json}", "application/json"), "{not json}");
});

test("markdown and plain text are shown as they are", () => {
  assert.equal(documentForSheet("# Review\n\n- one", "text/markdown"), "# Review\n\n- one");
  assert.equal(documentForSheet("just text", null), "just text");
  assert.equal(documentForSheet("[1] is a footnote", "text/plain"), "[1] is a footnote");
});

test("an image or a PDF that came back cannot be shown", () => {
  for (const type of ["image/png", "application/pdf", "audio/mpeg", "application/octet-stream"]) {
    const shown = documentForSheet("\u0000", type);
    assert.ok(shown instanceof Error, type);
    assert.equal(shown.message, NOT_TEXT_MESSAGE);
  }
});

test("a failed fetch is one plain sentence; a gone transcript says it is gone", () => {
  assert.equal(sheetErrorText(404), "This is no longer on the server.");
  assert.match(sheetErrorText(500), /HTTP 500/);
  assert.match(sheetErrorText(403), /would not let/);
});
