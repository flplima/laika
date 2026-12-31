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
import { threadQuestionPrompt } from "@laika/shared/message.prompt";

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
  assert.equal((screen.footer as Rec).props.addButton, null);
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

/** The transcript's rows, without the date separators. */
const rowsOf = (screen: Record<string, any>): ReadonlyArray<Rec> =>
  ((screen.transcript as Rec).props.items as Rec[]).filter(
    (item) => item.kind !== "dateSeparator",
  );

const itemsOf = (model: Partial<Model>): ReadonlyArray<Rec> =>
  rowsOf(screenOf(model));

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
  // The Add button is the composer's: an options bar has none.
  assert.equal(
    (screenOf({ ...asking, composerFocused: true }, call).footer as Rec).props.addButton,
    undefined,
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

test("the Add button is inside the composer's field, and gives way only to a recording", () => {
  const add = composerOf({}).addButton as Rec;
  assert.equal(add.kind, "addButton");
  assert.equal(add.props.label, "Add");
  assert.deepEqual(add.props.onTap, Message.PressedAdd());
  assert.equal((composerOf({ composerFocused: true }).addButton as Rec).kind, "addButton");
  assert.equal(composerOf({ draft: "hi" }).addButton.kind, "addButton");
  assert.equal(composerOf(recordingModel).addButton, null);
  assert.equal("addButton" in screenOf({}), false);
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
    [null, "Active", "Builds", "Settings"],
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
      ["Settings", ["Approvals"]],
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
  const [item] = rowsOf(screen);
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
  const [item] = rowsOf(screen);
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

// ── A thread's question: a card with a text field ────────────────────────

const threadQuestion = (
  options: ReadonlyArray<string>,
  extra: Record<string, unknown> = {},
) => ({
  id: "q1",
  role: "assistant" as const,
  content: "#trip asks: Which dates?",
  createdAt: new Date(ASKED_AT).toISOString(),
  type: "text",
  metadata: JSON.stringify({
    threadId: "t1",
    threadInputId: "r1",
    card: {
      title: "#trip",
      icon: "🧵",
      subtitle: "needs your answer",
      tone: "info",
      body: [{ kind: "text", markdown: "Which dates?" }],
    },
    prompt: threadQuestionPrompt(options, 3_600_000),
    answered: false,
    selected: null,
    ...extra,
  }),
});

test("a thread's question with no options is a card with only a text field", () => {
  const [item] = itemsOf({
    messages: [threadQuestion([])],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(item!.kind, "card");
  assert.equal(item!.props.title, "#trip");
  assert.equal(item!.props.icon, "🧵");
  assert.equal(item!.props.subtitle, "needs your answer");
  assert.deepEqual(item!.props.body, [{ kind: "text", markdown: "Which dates?" }]);
  assert.deepEqual(item!.props.buttons, []);
  const input = item!.props.input as Record<string, any>;
  assert.equal(input.placeholder, "Type an answer");
  assert.equal(input.submitLabel, "Send");
  assert.equal(input.disabled, false);
  assert.deepEqual(
    input.onSubmit("May 3 to 7"),
    Message.SubmittedCardInput({ cardId: "q1", text: "May 3 to 7" }),
  );
  assert.equal(item!.props.status, undefined);
});

test("a thread's question with options has its buttons and the text field", () => {
  const [item] = itemsOf({
    messages: [threadQuestion(["This week", "Next week"])],
    serverInitializedAt: ASKED_AT,
  });
  assert.deepEqual(
    (item!.props.buttons as Rec[]).map((b) => [b.id, b.label, b.style]),
    [
      ["0", "This week", "primary"],
      ["1", "Next week", "secondary"],
    ],
  );
  assert.ok(item!.props.input);
});

test("a question answered by text says the answer, clipped, with no field", () => {
  const [item] = itemsOf({
    messages: [
      threadQuestion(["This week"], {
        answered: true,
        selected: null,
        answeredText: "May 3 to 7",
      }),
    ],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(item!.props.status, "Answered: May 3 to 7");
  assert.equal(item!.props.tone, "success");
  assert.deepEqual(item!.props.buttons, []);
  assert.equal(item!.props.input, undefined);
  const [long] = itemsOf({
    messages: [
      threadQuestion([], { answered: true, answeredText: `${"a".repeat(100)}\nb` }),
    ],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(long!.props.status, `Answered: ${"a".repeat(80)}…`);
});

test("offline, a question's text field is disabled and the card says so", () => {
  const [item] = itemsOf({
    messages: [threadQuestion([])],
    serverInitializedAt: ASKED_AT,
    connection: { _tag: "Disconnected" } as never,
  });
  assert.equal(item!.props.status, "Offline: reconnect to answer");
  assert.equal((item!.props.input as Record<string, any>).disabled, true);
});

// ── A thread that waits for the user ─────────────────────────────────────

const waitingCard = card("trip", "needs_input", 5, {
  run: 0,
  question: {
    requestId: "r1",
    messageId: "q1",
    ask: "question",
    text: "Which dates?",
    expiresAt: ASKED_AT + 3_600_000,
  },
  conversation: {
    brief: "Plan the trip",
    entries: [
      {
        kind: "question",
        id: "r1",
        run: 0,
        ask: "question",
        text: "Which dates?",
        options: ["This week", "Next week"],
      },
    ],
  },
});

test("the drawer puts a thread that needs the user first, under Needs you", () => {
  const threads = [card("busy", "running", 9), waitingCard, card("later", "waiting", 1)];
  const sidebar = screenOf({ threads, sidebarOpen: true }).sidebar as Rec;
  const sections = sidebar.props.sections as ReadonlyArray<{
    title: string | null;
    rows: ReadonlyArray<Record<string, any>>;
  }>;
  assert.deepEqual(
    sections.map((s) => [s.title, s.rows.map((r) => r.title)]),
    [
      [null, ["Laika"]],
      ["Needs you", ["#trip"]],
      ["Active", ["#busy"]],
      ["Waiting", ["#later"]],
      ["Settings", ["Approvals"]],
    ],
  );
  const row = sections[1]!.rows[0]!;
  assert.equal(row.detail, "needs your answer");
  // Orange like a live call, but its row opens the thread's sheet.
  assert.equal(row.dot, "call");
  const withCall = screenOf(
    { threads, sidebarOpen: true },
    { ...call, restore: CallMessage.RestoredCall() },
  ).sidebar as Rec;
  const rowWithCall = (withCall.props.sections as any[])[1].rows[0];
  assert.deepEqual(rowWithCall.onSelect, Message.OpenedThreadSheet({ threadId: "trip" }));
  assert.equal(rowWithCall.onSelectCall, null);
});

test("a waiting thread's card says it needs an answer, keeps ✕ and opens its sheet", () => {
  const [item] = itemsOf({ threads: [waitingCard] });
  assert.equal(item!.kind, "threadCard");
  assert.equal(item!.props.status, "needs_input");
  assert.equal(item!.props.meta, "❓ needs your answer");
  assert.deepEqual(item!.props.onCancel, Message.ClickedCancelThread({ threadId: "trip" }));
  assert.deepEqual(item!.props.onOpen, Message.OpenedThreadSheet({ threadId: "trip" }));
});

test("the sheet of a waiting thread shows the question; its composer answers it", () => {
  const screen = screenOf({
    threads: [waitingCard],
    threadSheet: { threadId: "trip", detent: "half", draft: "", openToolCalls: [] },
  });
  const sheet = screen.threadSheet as Rec;
  const items = sheet.props.items as Rec[];
  assert.deepEqual(
    items.map((i) => [i.kind, i.props.content ?? i.props.text]),
    [
      ["bubble", "Plan the trip"],
      ["bubble", "❓ Which dates?"],
      ["threadNote", "needs your answer: This week · Next week, or write it below"],
    ],
  );
  assert.equal(sheet.props.placeholder, "Type an answer…");
  assert.equal(sheet.props.runningIndicator, null);
  assert.deepEqual(sheet.props.onCancel, Message.ClickedCancelThread({ threadId: "trip" }));
  // Once a run took the answer, the question stays and the note goes.
  const resumed = { ...waitingCard, state: "running" as const };
  delete (resumed as { question?: unknown }).question;
  const after = screenOf({
    threads: [resumed],
    threadSheet: { threadId: "trip", detent: "half", draft: "", openToolCalls: [] },
  }).threadSheet as Rec;
  assert.deepEqual(
    (after.props.items as Rec[]).map((i) => i.kind),
    ["bubble", "bubble"],
  );
  assert.equal(after.props.placeholder, "Write to the thread…");
});

// ── Approvals: Always allow, the drawer's row and the sheet ─────────────

test("an approval card has Approve, Deny and Always allow; answered with it, it says so", () => {
  const three = approvalMeta({
    prompt: {
      ...approvalMeta().prompt,
      buttons: [
        { id: "approve", label: "Approve", role: "approve" },
        { id: "deny", label: "Deny", role: "deny" },
        { id: "always", label: "Always allow", role: "always" },
      ],
    },
  });
  const [open] = itemsOf({ messages: [asked(three)], serverInitializedAt: ASKED_AT });
  assert.deepEqual(
    (open!.props.buttons as Rec[]).map((b) => [b.id, b.label, b.style]),
    [
      ["approve", "Approve", "primary"],
      ["deny", "Deny", "secondary"],
      ["always", "Always allow", "secondary"],
    ],
  );
  assert.deepEqual(
    (open!.props.buttons as Rec[])[2]!.onPress,
    Message.PressedCardButton({ cardId: "m1", buttonId: "always" }),
  );
  const [answered] = itemsOf({
    messages: [asked({ ...three, answered: true, selected: "Always allow" })],
    serverInitializedAt: ASKED_AT,
  });
  assert.equal(answered!.props.status, "Approved, and always allowed from now on");
  assert.equal(answered!.props.tone, "success");
  assert.deepEqual(answered!.props.buttons, []);
});

const SET_AT = new Date(2026, 11, 30, 14, 5).getTime();
const approvals: NonNullable<Model["approvals"]> = {
  rules: [
    { ruleId: "r1", toolId: "notes__delete_note", title: "Delete a note", owner: "notes", setAt: SET_AT },
  ],
  history: [
    {
      id: "a2",
      title: "Delete a note",
      owner: "notes",
      outcome: "rule",
      at: SET_AT,
      args: [{ key: "id", value: "2" }],
    },
    { id: "a1", title: "Pay a bill", owner: "bank", outcome: "denied", at: SET_AT, args: [], messageId: "m9" },
  ],
};

test("the drawer's Approvals row says how many rules hold, and opens the sheet", () => {
  const rowOf = (model: Partial<Model>) => {
    const sections = (screenOf({ sidebarOpen: true, ...model }).sidebar as Rec).props
      .sections as ReadonlyArray<{ title: string | null; rows: ReadonlyArray<Record<string, any>> }>;
    return sections.at(-1)!.rows[0]!;
  };
  assert.equal(rowOf({}).detail, "rules and history");
  assert.deepEqual(rowOf({}).onSelect, Message.OpenedApprovalsSheet());
  assert.equal(rowOf({ approvals }).detail, "1 always allowed");
  assert.equal(rowOf({ approvals: { rules: [], history: [] } }).detail, "nothing always allowed");
});

test("the Approvals sheet: the rules with Remove, then the history, in a sheet without a composer", () => {
  const sheet = screenOf({
    approvals,
    approvalsSheet: { detent: "half", status: "loaded", removing: [] },
  }).threadSheet as Rec;
  assert.equal(sheet.kind, "threadSheet");
  assert.equal(sheet.props.title, "Approvals");
  assert.equal(sheet.props.icon, "🔐");
  assert.equal(sheet.props.composer, false);
  assert.equal(sheet.props.meta, "1 rule · last 2 calls");
  assert.deepEqual(sheet.props.onClose, Message.ClosedApprovalsSheet());
  assert.deepEqual(sheet.props.onExpand, Message.ResizedApprovalsSheet({ detent: "full" }));
  const items = sheet.props.items as Rec[];
  assert.deepEqual(
    items.map((i) => (i.kind === "card" ? `card:${i.props.title}` : `${i.kind}:${i.props.text}`)),
    [
      "threadNote:Always allowed",
      "card:Delete a note",
      "threadNote:History",
      "card:Delete a note",
      "card:Pay a bill",
    ],
  );
  const rule = items[1]!.props;
  assert.equal(rule.subtitle, "notes");
  assert.equal(rule.status, "always allowed since 2026-12-30 14:05");
  assert.deepEqual(rule.buttons, [
    {
      id: "remove",
      label: "Remove",
      style: "destructive",
      disabled: false,
      onPress: Message.PressedRemoveApprovalRule({ ruleId: "r1" }),
    },
  ]);
  const ran = items[3]!.props;
  assert.equal(ran.status, "ran under a rule · 2026-12-30 14:05");
  assert.deepEqual(ran.body, [{ kind: "keyValue", rows: [{ key: "id", value: "2" }] }]);
  assert.deepEqual(ran.buttons, []);
  assert.equal(items[4]!.props.status, "denied · 2026-12-30 14:05");
  assert.deepEqual(items[4]!.props.body, []);
});

test("the Approvals sheet: empty states, a rule being removed, loading and a failure", () => {
  const empty = (screenOf({
    approvals: { rules: [], history: [] },
    approvalsSheet: { detent: "half", status: "loaded", removing: [] },
  }).threadSheet as Rec).props.items as Rec[];
  assert.deepEqual(
    empty.map((i) => i.props.text),
    [
      "Always allowed",
      "Nothing is always allowed: every tool that asks, asks.",
      "History",
      "No tool has asked for approval yet.",
    ],
  );
  const removing = (screenOf({
    approvals,
    approvalsSheet: { detent: "half", status: "loaded", removing: ["r1"] },
  }).threadSheet as Rec).props.items as Rec[];
  assert.equal(removing[1]!.props.buttons[0].label, "Removing…");
  assert.equal(removing[1]!.props.buttons[0].disabled, true);
  const loading = (screenOf({ approvalsSheet: { detent: "half", status: "loading", removing: [] } })
    .threadSheet as Rec).props;
  assert.deepEqual(loading.items, []);
  assert.equal(loading.runningIndicator.props.text, "loading…");
  const failed = (screenOf({ approvalsSheet: { detent: "full", status: "error", removing: [] } })
    .threadSheet as Rec).props;
  assert.equal(failed.items[0].props.tone, "warning");
  assert.equal(failed.detent, "full");
});

// ── Date separators ───────────────────────────────────────────────────────

const local = (y: number, m: number, d: number, h: number, min: number) =>
  new Date(y, m - 1, d, h, min);

const said = (
  id: string,
  role: "user" | "assistant",
  at: Date,
): Model["messages"][number] => ({
  id,
  content: id,
  role,
  createdAt: at.toISOString(),
  type: "text",
});

test("a date separator starts each day, with the day and the time of its first message", () => {
  const now = local(2026, 12, 30, 15, 0).getTime();
  const screen = viewChat(
    {
      ...base,
      messages: [
        said("m1", "user", local(2026, 12, 29, 8, 49)),
        said("m2", "user", local(2026, 12, 29, 8, 50)),
        said("m3", "user", local(2026, 12, 30, 8, 0)),
      ],
    },
    recorder,
    undefined,
    now,
  ).props;
  const items = (screen.transcript as Rec).props.items as Rec[];
  assert.deepEqual(
    items.map((i) => (i.kind === "dateSeparator" ? i.props.label : i.props.id)),
    ["Yesterday 08:49", "m1", "m2", "Today 08:00", "m3"],
  );
  // Bubbles group within a day, never across the separator.
  const [, m1, m2, , m3] = items;
  assert.equal(m1!.props.groupedWithNext, true);
  assert.equal(m2!.props.groupedWithPrev, true);
  assert.equal(m2!.props.groupedWithNext, false);
  assert.equal(m3!.props.groupedWithPrev, false);
});

test("an empty transcript has no date separator", () => {
  assert.deepEqual((screenOf({}).transcript as Rec).props.items, []);
});

// ── The answer while it is written, and the fade of a new message ────────

const drawnBubbles = (model: Partial<Model>) => {
  const transcript = (screenOf(model).transcript as Rec).props;
  return {
    bubbles: (transcript.items as Rec[]).filter((n) => n.kind === "bubble").map((n) => n.props),
    thinking: transcript.thinkingIndicator as Rec | null,
  };
};
const spoken = (id: string, content: string) => ({
  id,
  type: "text" as const,
  content,
  role: "assistant" as const,
  createdAt: "2026-12-30T12:00:00.000Z",
});

test("an answer being written is a bubble after the transcript, in place of the status line", () => {
  const { bubbles, thinking } = drawnBubbles({
    messages: [spoken("m1", "Antes.")],
    thinking: "Thinking...",
    streaming: { text: "Você tem duas", shown: "Você tem".length },
  });
  assert.equal(thinking, null);
  assert.deepEqual(
    bubbles.map((b) => [b.id, b.content, b.reveal]),
    [
      ["m1", "Antes.", undefined],
      ["streaming-draft", "Você tem duas", { settled: 0, from: 2 }],
    ],
  );
});

test("the message that replaces a draft fades in from where the draft was", () => {
  const { bubbles } = drawnBubbles({
    messages: [spoken("m2", "Você tem duas tarefas.")],
    streaming: { text: "Você tem duas", shown: 8 },
    reveal: { messageId: "m2", from: "Você tem duas".length },
  });
  assert.deepEqual(
    bubbles.map((b) => [b.id, b.reveal]),
    [["m2", { settled: 3, from: 3 }]],
  );
});

test("only the message marked fades in; with no draft the status line shows", () => {
  const { bubbles, thinking } = drawnBubbles({
    messages: [spoken("m4", "Nova."), spoken("m3", "Velha.")],
    thinking: "Thinking...",
    reveal: { messageId: "m4", from: 0 },
  });
  assert.equal(thinking?.kind, "thinkingIndicator");
  assert.deepEqual(
    Object.fromEntries(bubbles.map((b) => [b.id, b.reveal])),
    { m3: undefined, m4: { settled: 0, from: 0 } },
  );
});
