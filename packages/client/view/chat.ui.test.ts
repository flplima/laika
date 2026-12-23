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
