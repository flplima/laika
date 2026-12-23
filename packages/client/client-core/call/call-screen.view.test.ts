/**
 * What `viewCall` puts on screen per status: nothing, the choice of mode, the
 * call screen or its pill; and what the screen says and offers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import type {
  CallPillProps,
  CallScreenProps,
  CallUiBuilder,
} from "../../view/call.ui";
import type { CallMessage } from "../../view/call.model";
import { viewCall } from "../../view/call.ui";
import { initialContext } from "./call.actions";
import { REVIEW_MODE, QUICK_MODE } from "./call-audio.fake";
import type { CallModel } from "./call.types";

type Drawn = { readonly kind: string; readonly props: any };

/** Every node as `{ kind, props }`. */
const ui = new Proxy(
  {},
  { get: (_, kind) => (props: unknown) => ({ kind, props }) },
) as CallUiBuilder<Drawn>;

const model = (patch: Partial<CallModel> = {}): CallModel => ({
  ...initialContext,
  modes: [REVIEW_MODE],
  status: "idle",
  voice: "listening",
  ...patch,
});

const screenOf = (m: CallModel): CallScreenProps<CallMessage> => {
  const screen = viewCall(m, ui).screen;
  assert.ok(screen, "a screen");
  return screen.props;
};
const labels = (m: CallModel) => screenOf(m).controls.map((c) => c.label);

test("idle: the Call button, no screen, no pill", () => {
  const chrome = viewCall(model(), ui);
  assert.equal(chrome.button?.kind, "fab");
  assert.equal(chrome.restore, null);
  assert.equal(chrome.screen, null);
  assert.equal(chrome.pill, null);
  assert.deepEqual(chrome.bar, []);
});

test("in a call: the screen, not the old bar; minimized: the pill instead", () => {
  const live = model({
    status: "live",
    mode: REVIEW_MODE,
    remainingSec: 252,
    phase: "wins",
    bookmarks: 2,
  });
  const chrome = viewCall(live, ui);
  assert.equal(chrome.button, null);
  assert.deepEqual(chrome.bar, []);
  assert.equal(chrome.pill, null);
  const screen = screenOf(live);
  assert.equal(screen.title, "Weekly review");
  assert.equal(screen.time, "4:12");
  assert.equal(screen.timeWarning, false);
  assert.equal(screen.details, "What went well · 🔖 2");
  assert.deepEqual(screen.onMinimize, { _tag: "MinimizedCall" });

  const minimized = viewCall({ ...live, minimized: true }, ui);
  assert.equal(minimized.screen, null);
  const pill: CallPillProps<CallMessage> = minimized.pill!.props;
  assert.equal(pill.text, "📞 Weekly review · 4:12");
  assert.deepEqual(pill.onOpen, { _tag: "RestoredCall" });
  // The drawer's live call row restores it too (`viewChat`).
  assert.equal(chrome.restore, null);
  assert.deepEqual(minimized.restore, { _tag: "RestoredCall" });
});

test("the controls: Mute or Unmute, More time where the mode allows, End", () => {
  const live = model({ status: "live", mode: REVIEW_MODE });
  assert.deepEqual(labels(live), ["Mute", "More time", "End"]);
  assert.deepEqual(labels({ ...live, muted: true }), ["Unmute", "More time", "End"]);
  assert.deepEqual(labels({ ...live, mode: QUICK_MODE }), ["Mute", "End"]);
  assert.equal(screenOf({ ...live, muted: true }).details, "muted");
  for (const status of ["connecting", "reconnecting", "ending"] as const) {
    assert.deepEqual(labels({ ...live, status }), ["End"]);
  }
});

test("the figure follows the voice, and is a cloud while not live", () => {
  const live = model({ status: "live", mode: REVIEW_MODE });
  assert.equal(screenOf(live).figure, "listen");
  assert.equal(screenOf({ ...live, voice: "speaking" }).figure, "speak");
  assert.equal(screenOf({ ...live, voice: "thinking" }).figure, "think");
  assert.equal(screenOf({ ...live, status: "connecting" }).figure, "cloud");
});

test("time under 90 s is a warning, on the screen and on the pill", () => {
  const late = model({ status: "live", mode: REVIEW_MODE, remainingSec: 90 });
  assert.equal(screenOf(late).timeWarning, true);
  assert.equal(viewCall({ ...late, minimized: true }, ui).pill!.props.warning, true);
});

test("reconnecting says so, in a warning, with the last known time", () => {
  const screen = screenOf(
    model({ status: "reconnecting", mode: REVIEW_MODE, remainingSec: 512 }),
  );
  assert.equal(screen.details, "Reconnecting…");
  assert.equal(screen.detailsWarning, true);
  assert.equal(screen.time, "8:32");
});

test("failed: the screen says why, with Dismiss and no chevron, even if minimized", () => {
  const failed = model({
    status: "failed",
    mode: REVIEW_MODE,
    failure: "No microphone was found.",
    minimized: true,
  });
  const chrome = viewCall(failed, ui);
  assert.equal(chrome.pill, null);
  const screen = screenOf(failed);
  assert.equal(screen.failure, "No microphone was found.");
  assert.equal(screen.onMinimize, null);
  assert.deepEqual(labels(failed), ["Dismiss"]);
});

test("the lines: Laika's words and its tools, as the screen shows them", () => {
  const screen = screenOf(
    model({
      status: "live",
      mode: REVIEW_MODE,
      lines: [
        { kind: "said", key: "said-0", text: " How did it go? ", final: true },
        { kind: "tool", key: "tool-1", name: "todoist__find_tasks", status: "done" },
        { kind: "tool", key: "tool-2", name: "calendar__list", status: "running" },
        { kind: "tool", key: "tool-3", name: "web_search", status: "failed" },
        { kind: "said", key: "said-1", text: "", final: false },
      ],
    }),
  );
  assert.deepEqual(
    screen.lines.map((l) => [l.kind, l.text]),
    [
      ["said", "How did it go?"],
      ["tool", "todoist · find tasks ✓"],
      ["tool", "calendar · list…"],
      ["tool", "web search ✗"],
    ],
  );
});
