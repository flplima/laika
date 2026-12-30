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
import { initialContext as callInitialContext } from "../client-core/call/call.actions";
import { CallMessage } from "./call.model";
import { viewCall } from "./call.ui";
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

test("the send button shows only with text; the microphone only where the platform records", () => {
  assert.equal(composerOf({ draft: "" }).showSend, false);
  const spaces = composerOf({ draft: "  " });
  assert.equal(spaces.showSend, true);
  assert.equal(spaces.canSubmit, false);
  assert.equal(composerOf({ draft: "hi" }).showSend, true);
  assert.equal(composerOf({}).voice, undefined);
  const idle = composerOf({ voiceAvailable: true }).voice;
  assert.deepEqual(idle, {
    label: "Record a voice message",
    onPress: Message.PressedVoice(),
    onRelease: Message.ReleasedVoice(),
    onCancel: Message.CancelledVoice(),
    recording: null,
  });
  // A secret is asked for: no microphone.
  const secret = composerOf({
    voiceAvailable: true,
    composerMode: { _tag: "AwaitingSecret", messageId: "s" } as Model["composerMode"],
  });
  assert.equal(secret.voice, undefined);
});

const recordingModel: Partial<Model> = {
  voiceAvailable: true,
  voiceRecording: { id: "v1", phase: "recording", elapsedSec: 7 },
};

test("while recording: the field shows the time and the hint, the buttons around it hide", () => {
  const screen = screenOf(recordingModel, call);
  const voice = (screen.footer as Rec).props.voice;
  assert.deepEqual(voice.recording, {
    elapsed: "0:07",
    starting: false,
    cancelHint: "‹ cancel",
  });
  assert.equal(screen.addButton, null);
  assert.equal(screen.call.button, null);
  // The drawer's button is at the top, out of the dock's way: it stays.
  assert.equal(screen.menuButton.kind, "menuButton");
  // Waiting for the microphone: the clock has not started.
  const starting = composerOf({
    voiceAvailable: true,
    voiceRecording: { id: "v1", phase: "starting", elapsedSec: 0 },
  }).voice.recording;
  assert.equal(starting.starting, true);
  assert.equal(starting.elapsed, "0:00");
  assert.equal(
    composerOf({ ...recordingModel, voiceRecording: { id: "v", phase: "recording", elapsedSec: 75 } })
      .voice.recording.elapsed,
    "1:15",
  );
});

test("a call in progress hides the microphone", () => {
  const busy: CallChrome<Rec> = { button: null, bar: [], busy: true };
  const footer = screenOf({ voiceAvailable: true }, busy).footer as Rec;
  assert.equal(footer.props.voice, undefined);
  const idle = screenOf({ voiceAvailable: true }, { ...call, busy: false })
    .footer as Rec;
  assert.ok(idle.props.voice);
});

const itemsOf = (model: Partial<Model>): ReadonlyArray<Rec> =>
  (screenOf(model).transcript as Rec).props.items;

test("a voice message on its way is a pending bubble; a failed one has Retry", () => {
  const [uploading] = itemsOf({
    voiceMessages: [{ id: "v1", durationMs: 7400, status: "uploading" }],
  });
  assert.equal(uploading!.kind, "bubble");
  assert.equal(uploading!.props.content, "🎙 0:07 · transcribing…");
  assert.equal(uploading!.props.isPending, true);
  assert.equal(uploading!.props.retry, null);
  const [failed] = itemsOf({
    voiceMessages: [
      { id: "v1", durationMs: 7400, status: "failed", error: "502" },
    ],
  });
  assert.equal(failed!.props.content, "🎙 0:07 · failed to send");
  assert.deepEqual(failed!.props.retry, {
    label: "Retry",
    onRetry: Message.RetriedVoiceMessage({ id: "v1" }),
  });
});

test("a refused microphone is a note in the chat", () => {
  const items = itemsOf({ voiceNotice: "Microphone access is off for Laika." });
  assert.deepEqual(items.at(-1), {
    kind: "threadNote",
    props: {
      text: "Microphone access is off for Laika.",
      role: "system",
      tone: "warning",
    },
  });
});

const fab: Rec = { kind: "fab", props: { id: "call-button" } };
const call: CallChrome<Rec> = { button: fab, bar: [] };

test("the Call button steps aside while the composer has the focus or a question is up", () => {
  assert.equal(screenOf({}, call).call.button, fab);
  assert.equal(screenOf({ composerFocused: true }, call).call.button, null);
  const asking: Partial<Model> = {
    composerMode: {
      _tag: "AnsweringQuestion",
      messageId: "q",
      prompt: "Stop it or snooze?",
      actions: ["stop", "snooze"],
    } as Model["composerMode"],
  };
  assert.equal(screenOf(asking, call).footer.kind, "questionOptionsBar");
  assert.equal(screenOf(asking, call).call.button, null);
  // Focus counts only while the composer is drawn.
  assert.equal(
    screenOf({ ...asking, composerFocused: true }, call).addButton.kind,
    "addButton",
  );
});

test("the Call button is a fab: one mode starts it, several open the choice", () => {
  const mode = (id: string) => ({ id, title: id }) as never;
  const idle = {
    ...callInitialContext,
    status: "idle",
    modes: [mode("review")],
  } as never;
  const one = viewCall(idle, recorder).button!;
  assert.equal(one.kind, "fab");
  assert.equal(one.props.icon, "phone");
  assert.equal(one.props.label, "Call");
  assert.deepEqual(
    one.props.onTap,
    CallMessage.SelectedCallMode({ modeId: "review" }),
  );
  const several = viewCall(
    { ...(idle as object), modes: [mode("a"), mode("b")], pickerOpen: true } as never,
    recorder,
  ).button!;
  assert.deepEqual(several.props.onTap, CallMessage.ToggledCallPicker());
  assert.equal(several.props.expanded, true);
  assert.equal(
    viewCall({ ...(idle as object), status: "live" } as never, recorder).button,
    null,
  );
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

test("the menu button sits at the top: up even while the composer has the focus, a dot while a thread runs", () => {
  const menu = screenOf({}).menuButton as Rec;
  assert.equal(menu.kind, "menuButton");
  assert.equal(menu.props.label, "Threads");
  assert.equal(menu.props.badge, false);
  assert.deepEqual(menu.props.onTap, Message.OpenedSidebar());
  assert.equal(
    (screenOf({ composerFocused: true }).menuButton as Rec).kind,
    "menuButton",
  );
  const busy = screenOf({ threads: [card("a", "running", 1)] });
  assert.equal((busy.menuButton as Rec).props.badge, true);
});

test("the Add button takes the menu's place in the dock, and hides as it did", () => {
  const add = screenOf({}).addButton as Rec;
  assert.equal(add.kind, "addButton");
  assert.equal(add.props.label, "Add");
  assert.deepEqual(add.props.onTap, Message.PressedAdd());
  assert.equal(screenOf({ composerFocused: true }).addButton, null);
  assert.equal(screenOf(recordingModel).addButton, null);
});

test("the drawer: one section per plugin panel after the threads; a row with text sends it", () => {
  const sidebar = screenOf({
    sidebarOpen: true,
    threads: [card("a", "running", 1)],
    sidebarPanels: [
      {
        plugin: "builds",
        title: "Builds",
        rows: [
          { id: "web", title: "web", detail: "running", dot: "running", send: "show web" },
          { id: "docs", title: "docs", detail: "queued", dot: "waiting" },
          { id: "api", title: "api", detail: "broke", dot: "failed", send: "  " },
        ],
      },
      { plugin: "empty", title: "Nothing", rows: [] },
    ],
  }).sidebar as Rec;
  const sections = sidebar.props.sections as ReadonlyArray<{
    title: string | null;
    rows: ReadonlyArray<Record<string, any>>;
  }>;
  // An empty panel draws no section.
  assert.deepEqual(
    sections.map((s) => s.title),
    [null, "Active", "Builds"],
  );
  const [web, docs, api] = sections[2]!.rows;
  assert.deepEqual(
    [web!.title, web!.detail, web!.dot, web!.selected],
    ["web", "running", "running", false],
  );
  assert.deepEqual(web!.onSelect, Message.TappedSidebarPanelRow({ text: "show web" }));
  // Waiting is the orange dot; a row with nothing to send is only read.
  assert.equal(docs!.dot, "call");
  assert.equal(docs!.onSelect, null);
  assert.equal(api!.dot, "failed");
  assert.equal(api!.onSelect, null);
  // Ids stay unique across panels.
  assert.equal(web!.id, "builds:Builds:web");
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

test("the drawer's live call row brings a minimized call's screen back", () => {
  const threads = [card("call", "running", 3, { kind: "call" })];
  const rowOf = (chrome?: CallChrome<Rec>) => {
    const sidebar = screenOf({ threads, sidebarOpen: true }, chrome)
      .sidebar as Rec;
    const sections = sidebar.props.sections as ReadonlyArray<{
      rows: ReadonlyArray<Record<string, any>>;
    }>;
    return sections[1]!.rows[0]!;
  };
  // Minimized here: the row closes the drawer and restores the screen.
  const minimized = rowOf({ ...call, restore: CallMessage.RestoredCall() });
  assert.deepEqual(minimized.onSelect, Message.ClosedSidebar());
  assert.deepEqual(minimized.onSelectCall, CallMessage.RestoredCall());
  // Not this client's call (or none): the thread's sheet, as for any row.
  for (const chrome of [undefined, call]) {
    const row = rowOf(chrome);
    assert.deepEqual(row.onSelect, Message.OpenedThreadSheet({ threadId: "call" }));
    assert.equal(row.onSelectCall, null);
  }
  // viewCall offers the restore only while the screen is minimized.
  const live = { ...callInitialContext, status: "live" } as never;
  assert.equal(viewCall(live, recorder).restore, null);
  assert.deepEqual(
    viewCall({ ...(live as object), minimized: true } as never, recorder).restore,
    CallMessage.RestoredCall(),
  );
  assert.equal(
    viewCall({ ...(live as object), status: "failed", minimized: true } as never, recorder).restore,
    null,
  );
});

// ── A prompt that leaves the message field alone: a card ─────────────────

const ASKED_AT = Date.UTC(2026, 6, 2, 12, 0, 0);

const approvalPrompt = (capturesComposer: boolean) => ({
  kind: "approval",
  buttons: [
    { id: "ok", label: "Approve" },
    { id: "no", label: "Decline", role: "decline" },
  ],
  match: "exact",
  closedByOtherMessages: false,
  firstAnswerWins: true,
  lateAnswersIgnored: true,
  cancelledByHandlerFailure: false,
  capturesComposer,
  answerableAfterReload: false,
  timeoutMs: 600_000,
  pushCategory: null,
});

const asked = (
  meta: Record<string, unknown>,
  capturesComposer = false,
  createdAt = ASKED_AT,
) => ({
  id: "m1",
  role: "assistant" as const,
  content: "Deploy **web** now?",
  createdAt: new Date(createdAt).toISOString(),
  type: "text",
  metadata: JSON.stringify({
    actions: ["Approve", "Decline"],
    prompt: approvalPrompt(capturesComposer),
    ...meta,
  }),
});

test("an open prompt that leaves the message field alone is a card with its buttons", () => {
  const screen = screenOf({ messages: [asked({})], serverInitializedAt: ASKED_AT });
  assert.equal((screen.footer as Rec).kind, "composer");
  const [item] = (screen.transcript as Rec).props.items as Rec[];
  assert.equal(item!.kind, "card");
  assert.deepEqual(item!.props, {
    id: "m1",
    tone: "info",
    icon: "❓",
    title: "Approval",
    body: [{ kind: "text", markdown: "Deploy **web** now?" }],
    buttons: [
      {
        id: "ok",
        label: "Approve",
        style: "primary",
        disabled: false,
        onPress: Message.PressedCardButton({ cardId: "m1", buttonId: "ok" }),
      },
      {
        id: "no",
        label: "Decline",
        style: "secondary",
        disabled: false,
        onPress: Message.PressedCardButton({ cardId: "m1", buttonId: "no" }),
      },
    ],
    busy: false,
  });
});

test("an answered card has no buttons and says the answer", () => {
  const [item] = itemsOf({
    messages: [asked({ answered: true, selected: "Decline" })],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(item!.kind, "card");
  assert.deepEqual(item!.props.buttons, []);
  assert.equal(item!.props.status, "Answered: Decline");
  assert.equal(item!.props.tone, "success");
});

test("a card closed with no answer, or from before this session, says No answer", () => {
  for (const model of [
    // The server closed it at its deadline (`selected: null`).
    { messages: [asked({ answered: true, selected: null })], serverInitializedAt: ASKED_AT },
    // Asked before this session's first catch-up, and not answerable after a reload.
    { messages: [asked({})], serverInitializedAt: ASKED_AT + 1 },
  ]) {
    const [item] = itemsOf(model);
    assert.equal(item!.kind, "card");
    assert.deepEqual(item!.props.buttons, []);
    assert.equal(item!.props.status, "No answer");
    assert.equal(item!.props.tone, "neutral");
  }
});

test("a prompt that takes the message field still gets the options bar, and no card", () => {
  const screen = screenOf({
    messages: [asked({}, true)],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal((screen.footer as Rec).kind, "questionOptionsBar");
  const [item] = (screen.transcript as Rec).props.items as Rec[];
  assert.equal(item!.kind, "bubble");
});

// ── A card the message describes ─────────────────────────────────────────

const approvalMeta = (extra: Record<string, unknown> = {}) => ({
  prompt: {
    ...approvalPrompt(false),
    buttons: [
      { id: "approve", label: "Approve", role: "approve" },
      { id: "deny", label: "Deny", role: "deny" },
    ],
    answerableAfterReload: true,
    timeoutMs: 3_600_000,
  },
  card: {
    title: "Run a tool?",
    icon: "🔐",
    subtitle: "bash wants to run",
    tone: "warning",
    body: [{ kind: "keyValue", rows: [{ key: "command", value: "ls -la" }] }],
  },
  ...extra,
});

test("a message that describes its card is drawn as described", () => {
  const [item] = itemsOf({
    messages: [asked(approvalMeta())],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(item!.kind, "card");
  assert.equal(item!.props.title, "Run a tool?");
  assert.equal(item!.props.icon, "🔐");
  assert.equal(item!.props.subtitle, "bash wants to run");
  assert.equal(item!.props.tone, "warning");
  assert.deepEqual(item!.props.body, [
    { kind: "keyValue", rows: [{ key: "command", value: "ls -la" }] },
  ]);
  assert.deepEqual(
    (item!.props.buttons as Rec[]).map((b) => [b.id, b.style]),
    [
      ["approve", "primary"],
      ["deny", "secondary"],
    ],
  );
});

test("without a described body the content is the body; without card the kind titles it", () => {
  const [described] = itemsOf({
    messages: [asked(approvalMeta({ card: { title: "Hi" } }))],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(described!.props.title, "Hi");
  assert.equal(described!.props.icon, "❓");
  assert.deepEqual(described!.props.body, [
    { kind: "text", markdown: "Deploy **web** now?" },
  ]);
  const [plain] = itemsOf({
    messages: [asked(approvalMeta({ card: undefined }))],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(plain!.props.title, "Approval");
  assert.equal(plain!.props.tone, "info");
});

test("roles decide the styles: a deny first is secondary, approve is primary", () => {
  const [item] = itemsOf({
    messages: [
      asked({
        ...approvalMeta(),
        prompt: {
          ...approvalMeta().prompt,
          buttons: [
            { id: "deny", label: "Deny", role: "deny" },
            { id: "approve", label: "Approve", role: "approve" },
          ],
        },
      }),
    ],
    serverInitializedAt: ASKED_AT,
  });
  assert.deepEqual(
    (item!.props.buttons as Rec[]).map((b) => b.style),
    ["secondary", "primary"],
  );
});

test("an answered approval says Approved or Denied, with its tone", () => {
  for (const [selected, status, tone] of [
    ["Approve", "Approved", "success"],
    ["Deny", "Denied", "neutral"],
  ] as const) {
    const [item] = itemsOf({
      messages: [asked(approvalMeta({ answered: true, selected }))],
      serverInitializedAt: ASKED_AT,
    });
    assert.equal(item!.props.status, status);
    assert.equal(item!.props.tone, tone);
    assert.deepEqual(item!.props.buttons, []);
  }
});

test("offline, the buttons of an exact prompt are disabled and the card says so", () => {
  const [item] = itemsOf({
    messages: [asked(approvalMeta())],
    serverInitializedAt: ASKED_AT,
    connection: { _tag: "Disconnected" } as never,
  });
  assert.equal(item!.props.status, "Offline: reconnect to answer");
  assert.deepEqual(
    (item!.props.buttons as Rec[]).map((b) => b.disabled),
    [true, true],
  );
});

test("offline, the buttons of a loose prompt stay enabled", () => {
  const [item] = itemsOf({
    messages: [
      asked(approvalMeta({ prompt: { ...approvalMeta().prompt, match: "loose" } })),
    ],
    serverInitializedAt: ASKED_AT,
    connection: { _tag: "Disconnected" } as never,
  });
  assert.equal(item!.props.status, undefined);
  assert.deepEqual(
    (item!.props.buttons as Rec[]).map((b) => b.disabled),
    [false, false],
  );
});
