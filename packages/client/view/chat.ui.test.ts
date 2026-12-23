/**
 * The chat's chrome as `viewChat` decides it, on a builder that records
 * every node: what the composer, the buttons around it and the drawer show
 * for a given Model. The bindings only draw these props.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { initialContext } from "../client-core/app/app.actions";
import type { ThreadCard } from "../client-core/thread-cards";
import { Message, type Model } from "./chat.model";
import { viewChat, type CallChrome, type UiBuilder } from "./chat.ui";

/** A node: which builder made it, and with what. */
interface Rec {
  readonly kind: string;
  readonly props: Record<string, any>;
}

const recorder = new Proxy({} as UiBuilder<Rec, unknown>, {
  get: (_, kind: string) => (props: Record<string, any>) => ({ kind, props }),
});

const base: Model = {
  ...initialContext,
  connection: { _tag: "Connected" },
};

const screenOf = (model: Partial<Model>, call?: CallChrome<Rec>) =>
  viewChat({ ...base, ...model }, recorder, call).props;

const composerOf = (model: Partial<Model>) => {
  const footer = screenOf(model).footer as Rec;
  assert.equal(footer.kind, "composer");
  return footer.props;
};

test("the composer reports focus, and is drawn focused only by the model", () => {
  const rest = composerOf({});
  assert.equal(rest.focused, false);
  assert.deepEqual(rest.onFocus, Message.FocusedComposer());
  assert.deepEqual(rest.onBlur, Message.BlurredComposer());
  assert.equal(composerOf({ composerFocused: true }).focused, true);
});

test("the send button shows only with text; the voice slot is unset for now", () => {
  assert.equal(composerOf({ draft: "" }).showSend, false);
  const spaces = composerOf({ draft: "  " });
  assert.equal(spaces.showSend, true);
  assert.equal(spaces.canSubmit, false);
  assert.equal(composerOf({ draft: "hi" }).showSend, true);
  assert.equal(composerOf({}).voice, undefined);
});

const fab: Rec = { kind: "fab", props: { id: "call-button" } };
const call: CallChrome<Rec> = { button: fab, bar: [] };

test("the Call button steps aside while the composer has the focus", () => {
  assert.equal(screenOf({}, call).call.button, fab);
  assert.equal(screenOf({ composerFocused: true }, call).call.button, null);
});

const card = (
  id: string,
  state: ThreadCard["state"],
  startedAt: number,
  extra: Partial<ThreadCard> = {},
): ThreadCard => ({
  id,
  title: `Title ${id}`,
  name: id,
  state,
  steps: 2,
  progress: null,
  startedAt,
  ...extra,
});

test("the menu button: hidden while the composer has the focus, a dot while a thread runs", () => {
  const menu = screenOf({}).menuButton as Rec;
  assert.equal(menu.kind, "menuButton");
  assert.equal(menu.props.badge, false);
  assert.deepEqual(menu.props.onTap, Message.OpenedSidebar());
  assert.equal(screenOf({ composerFocused: true }).menuButton, null);
  const busy = screenOf({ threads: [card("a", "running", 1)] });
  assert.equal((busy.menuButton as Rec).props.badge, true);
});

test("the drawer: only while open; Laika first, then the threads by group", () => {
  assert.equal(screenOf({}).sidebar, null);
  const threads = [
    card("done", "completed", 1),
    card("call", "running", 3, { kind: "call" }),
    card("later", "waiting", 2),
    card("trip", "running", 2),
  ];
  const sidebar = screenOf({ threads, sidebarOpen: true }).sidebar as Rec;
  assert.equal(sidebar.kind, "sidebar");
  assert.deepEqual(sidebar.props.onClose, Message.ClosedSidebar());
  const sections = sidebar.props.sections as ReadonlyArray<{
    title: string | null;
    rows: ReadonlyArray<Record<string, any>>;
  }>;
  assert.deepEqual(
    sections.map((s) => [s.title, s.rows.map((r) => r.title)]),
    [
      [null, ["Laika"]],
      ["Active", ["#call", "#trip"]],
      ["Waiting", ["#later"]],
      ["Ended", ["#done"]],
    ],
  );
  const laika = sections[0]!.rows[0]!;
  assert.equal(laika.selected, true);
  assert.equal(laika.detail, "main conversation");
  assert.deepEqual(laika.onSelect, Message.ClosedSidebar());
  assert.deepEqual(
    sections[1]!.rows[0]!.onSelect,
    Message.OpenedThreadSheet({ threadId: "call" }),
  );
  assert.equal(sections[1]!.rows[0]!.detail, "call · live");
  assert.equal(sections[1]!.rows[0]!.dot, "call");
});
