import type { BaseEventJSON } from "@laika/shared/base-event.class";
import type { CallInvite } from "@laika/shared/call";
import { CallEndedEvent, type CallEndedData } from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import type { SidebarPanelsResponse } from "@laika/shared/sidebar";
import type { ApprovalLogRowWire, ApprovalRuleWire } from "@laika/shared/approvals";

/**
 * Full-app scenarios: a fake Laika server, described as data.
 *
 * These live in `shared` for the same reason the state machine does — BOTH
 * clients run them, so there is one definition of what "mid-conversation" or
 * "catching up" means and neither client can quietly drift away from it:
 *
 *   · ios   — `packages/client-mobile/src/__tests__/scenarios.test.tsx` asserts
 *             on the same ones through the iOS Native runtime.
 *   · web   — `src/testing/mount-scenario.ts` installs one behind the react-dom
 *             app, feeding both `ChatPane.stories.tsx` and
 *             `src/__tests__/scenarios.test.tsx`.
 *
 * A scenario you can eyeball in either Storybook is the one CI asserts on, on
 * both clients. When the two clients disagree about a scenario, that is a real
 * product bug and this is where it shows up.
 *
 * Everything here must stay free of any test framework and of browser-only
 * APIs — it runs in jsdom, in the iOS Native test env, and in two real browsers.
 */

export type WireEvent = BaseEventJSON<Record<string, unknown>>;

/** A message pre-persisted in KV, i.e. history from a previous run. */
export interface SeedMessage {
  content: string;
  role: "user" | "assistant";
  /** `text` (default), `markdown`, …: the message type. */
  type?: string;
  metadata?: Record<string, unknown>;
}

export interface Scenario {
  id: string;
  title: string;
  /** Shown in the Storybook docs blurb and used as the test name. */
  description: string;
  /** Persisted history — renders on cold start with no network at all. */
  seed?: SeedMessage[];
  /**
   * Frames the fake server pushes once it has gone live. A thunk when the
   * frames must carry live ids/timestamps — anything older than the moment we
   * catch up counts as history (see App.tsx `pendingOptions`).
   */
  push?: WireEvent[] | (() => WireEvent[]);
  /**
   * Replay a backlog of this many messages before going live, exercising the
   * catch-up progress screen. The harness sends the `replay` marker, streams
   * that many messages, then the `live` marker — the same sequence the server
   * produces (packages/core/http/routes/events.ts).
   */
  replayBacklog?: number;
  /**
   * Frames the server replays before going live, after the backlog: what
   * happened while the app was closed. A thunk for frames with ids and times
   * of now.
   */
  replay?: WireEvent[] | (() => WireEvent[]);
  /** How the fake server answers a posted user message. */
  onUserMessage?: (userEvent: WireEvent) => WireEvent[];
  /** Delay before `onUserMessage` frames arrive, ms. Default 120. */
  replyDelayMs?: number;
  /** Make the SSE stream fail instead of opening. */
  failStream?: boolean;
  /**
   * Bodies the fake server serves for asset URLs, keyed by a url SUFFIX.
   *
   * An attachment is only half a fixture without one: the clients render the
   * chip from the message's metadata but fetch the document itself when it is
   * opened, so without this a scenario can show an attachment and neither
   * client can be driven as far as reading it.
   */
  documents?: Record<string, string>;
  /** What the fake server answers for `GET /api/sidebar`. Absent: a 404. */
  sidebar?: SidebarPanelsResponse;
  /**
   * What the fake server answers for `GET /api/actions/rules` (`rules`) and
   * `GET /api/actions` (`actions`). Absent: a 404 (an older server).
   */
  approvals?: {
    readonly rules: ReadonlyArray<ApprovalRuleWire>;
    readonly actions: ReadonlyArray<ApprovalLogRowWire>;
  };
}

/** The stored call behind the `call-ended` scenario's transcript link. */
export const CALL_TRANSCRIPT_DOCUMENT = JSON.stringify(
  {
    callId: "call-3",
    mode: "demo__review",
    reason: "hangup",
    startedAt: Date.UTC(2026, 0, 5, 18, 0),
    durationSec: 512,
    transcript: [
      { speaker: "assistant", text: "How did the week go?", atSec: 2 },
      { speaker: "user", text: "Shipped the release.", atSec: 6 },
    ],
    bookmarks: [],
    toolCalls: [],
  },
  null,
  2,
);

/** Body served for the `attachments` scenario's markdown attachment. */
const REVIEW_DOCUMENT = `# Review — tmuxy

**Working copy** \`~/projects/tmuxy\`  
**Branch** \`main\`

> 2 file(s) changed, 14 insertion(s), 3 deletion(s).

## What the agent said it did

> Counted the Rust sources and tidied two stale imports.

## Diff

\`\`\`diff
--- a/src/main.rs
+++ b/src/main.rs
@@ -1,3 +1,2 @@
-use std::io::Read;
 use std::io::Write;
\`\`\`
`;

// ---------------------------------------------------------------------------
// Deterministic ids.
//
// The client sorts and de-dupes by event id and persists a `since` cursor, so
// ids must be real, increasing UUIDv7s — `Math.random()` here would make test
// assertions flap. This mints them from a fixed base so a given scenario
// produces the same ids on every run, in both consumers.
// ---------------------------------------------------------------------------

const BASE_MS = Date.UTC(2026, 6, 1, 10, 0, 0);

export const scenarioId = (n: number): string => {
  const ms = (BASE_MS + n * 1000).toString(16).padStart(12, "0");
  const tail = n.toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7000-8000-${tail}`;
};

export const scenarioTimestamp = (n: number): number => BASE_MS + n * 1000;

/**
 * A UUIDv7 for the millisecond `ms`, the same every time: `n` tells apart
 * ids of one millisecond. For a frame dated relative to now. `uuidv7()`
 * would mint it at the time of the call instead, and ids minted in one
 * millisecond (a test's frozen clock) are ordered by a counter that starts
 * at random and wraps, so the order of such a frame and a message the user
 * sends would change from run to run.
 */
export const idAt = (ms: number, n: number): string => {
  const hex = Math.floor(ms).toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${n
    .toString(16)
    .padStart(12, "0")}`;
};

/** Build a wire MessageCreatedEvent the way the server would emit one. */
export const wireMessage = (
  n: number,
  data: {
    content: string;
    role: "user" | "assistant";
    type?: string;
    metadata?: Record<string, unknown>;
    /** Action-button labels — these are what put the options bar on screen. */
    actions?: string[];
    /** An invitation to a voice call; `actions` are its labels. */
    callInvite?: CallInvite;
  },
  causationId: string | null = null,
): WireEvent => ({
  id: scenarioId(n),
  type: "MessageCreatedEvent",
  causationId,
  timestamp: scenarioTimestamp(n),
  source: data.role === "user" ? "client" : "server",
  data: {
    content: data.content,
    role: data.role,
    type: data.type ?? "text",
    metadata: data.metadata ? JSON.stringify(data.metadata) : null,
    ...(data.actions ? { actions: data.actions } : {}),
    ...(data.callInvite ? { callInvite: data.callInvite } : {}),
  },
});

/** ThinkingEvent's payload is a bare string, not an object (see server-events.ts). */
export const wireThinking = (
  n: number,
  text: string | null,
  causationId: string | null = null,
): WireEvent => ({
  id: scenarioId(n),
  type: "ThinkingEvent",
  causationId,
  timestamp: scenarioTimestamp(n),
  source: "server",
  data: text as unknown as Record<string, unknown>,
});

/** A server-emitted agent-thread event (see ../events.ts, `Thread*Event`). */
export const wireThread = (
  n: number,
  type: string,
  data: Record<string, unknown>,
): WireEvent => ({
  id: scenarioId(n),
  type,
  causationId: null,
  timestamp: scenarioTimestamp(n),
  source: "server",
  data,
});

/** The `call_ended` a finished voice call leaves in the log. */
export const wireCallEnded = (
  n: number,
  data: Partial<CallEndedData> & { readonly title?: string } = {},
): WireEvent => ({
  id: scenarioId(n),
  type: CallEndedEvent.type,
  causationId: null,
  timestamp: scenarioTimestamp(n),
  source: "server",
  data: {
    callId: `call-${n}`,
    mode: "demo__review",
    reason: "user",
    durationSec: 512,
    bookmarks: [],
    ...data,
  },
});

/**
 * Live-id variants, for frames minted in **reply to** a user message.
 *
 * The fixed ids above are deliberate for scripted pushes, but they're wrong for
 * a reply: the user's event id is a real `uuidv7()` from *now*, and the client
 * orders messages by id. A reply carrying a baked-in id from the fixture epoch
 * sorts BEFORE the message it answers, so the conversation renders inside out.
 * These mint at reply time, which is both correct and what the server does.
 */
export const liveMessage = (
  data: Parameters<typeof wireMessage>[1],
  causationId: string | null = null,
): WireEvent => ({
  ...wireMessage(0, data, causationId),
  id: uuidv7(),
  timestamp: Date.now(),
});

/** A draft of the answer being written: its whole text so far. */
export const liveStreaming = (
  text: string,
  causationId: string | null = null,
): WireEvent => ({
  id: uuidv7(),
  type: "MessageStreamEvent",
  causationId,
  timestamp: Date.now(),
  source: "server",
  data: { text },
});

export const liveThinking = (
  text: string | null,
  causationId: string | null = null,
): WireEvent => ({
  ...wireThinking(0, text, causationId),
  id: uuidv7(),
  timestamp: Date.now(),
});

// ---------------------------------------------------------------------------
// The scenarios.
// ---------------------------------------------------------------------------

const ASSISTANT_REPLY =
  "Rio de Janeiro is **28°C** and sunny right now.\n\n- feels like 31°C\n- humidity 62%";

/** Frames of a scenario's `replay`, its thunk called. */
export const replayFrames = (scenario: Scenario): WireEvent[] =>
  typeof scenario.replay === "function"
    ? scenario.replay()
    : (scenario.replay ?? []);

/** An invitation replayed from `agoMs` before now. */
/**
 * An invitation from `agoMs` before now, with an id of that time: it sorts
 * before anything the user sends now, on every run.
 */
const pastInvite = (
  agoMs: number,
  n: number,
  content: string,
  extra: Record<string, unknown> = {},
): WireEvent => {
  const at = Date.now() - agoMs;
  const frame = wireMessage(0, {
    content,
    role: "assistant",
    actions: [CALL_INVITE.answer, CALL_INVITE.snooze!, CALL_INVITE.decline],
    callInvite: CALL_INVITE,
  });
  return {
    ...frame,
    id: idAt(at, n),
    timestamp: at,
    data: { ...frame.data, ...extra },
  };
};

/** The invitation of the `call-invite` scenario. */
export const CALL_INVITE: CallInvite = {
  mode: "demo__review",
  title: "Weekly review",
  answer: "Answer",
  snooze: "In 10 min",
  decline: "Not now",
};

export const SCENARIOS: Scenario[] = [
  {
    id: "empty",
    title: "Empty inbox",
    description:
      "Cold start with no history and nothing on the wire — just the composer.",
  },

  {
    id: "conversation",
    title: "Conversation",
    description:
      "Cold start rehydrated from persisted KV history, including markdown. No network needed to render it.",
    seed: [
      { content: "what is the weather in rio?", role: "user" },
      { content: ASSISTANT_REPLY, role: "assistant" },
      { content: "and tomorrow?", role: "user" },
      {
        content:
          "Tomorrow looks similar — **27°C**, a chance of rain at night.",
        role: "assistant",
      },
    ],
  },

  {
    id: "inherited-context",
    title: "Inherited context",
    description:
      "Turn 2 is a NEW intent (reminders, not weather) that still cannot be read on its own — the date it needs was only ever said in turn 1. The reply states the resolved date back, which is what makes a wrong inference correctable. See packages/core/skills/resolve-references.ts.",
    seed: [
      { content: "how is the weather tomorrow?", role: "user" },
      { content: "Tomorrow looks sunny — **32°C**.", role: "assistant" },
      { content: "make a reminder to wash clothes", role: "user" },
      {
        content: "Reminder created to wash clothes tomorrow, 30 Aug.",
        role: "assistant",
      },
    ],
  },

  {
    id: "inherited-context-ambiguous",
    title: "Inherited context (nothing to inherit)",
    description:
      "The same shape, with no date anywhere in the conversation. Resolution must NOT invent one — the assistant asks instead. This is the scenario that fails if the rewrite step starts hallucinating referents rather than leaving the message alone.",
    seed: [
      { content: "remind me to wash clothes", role: "user" },
      { content: "When would you like that reminder?", role: "assistant" },
    ],
  },

  {
    id: "thinking",
    title: "Thinking",
    description:
      "The server has acknowledged the message and is working: a ThinkingEvent is live and no reply has landed yet.",
    seed: [{ content: "summarise my week", role: "user" }],
    push: [wireThinking(10, "Reading your calendar…")],
  },

  {
    id: "thread-running",
    title: "Agent thread running",
    description:
      "The main conversation handed a long task to an agent thread, which has taken one step. Its card sits in the transcript between the request and the reply, with a ✕ that posts a ThreadCancelRequestedEvent.",
    seed: [
      { content: "compare the 3 best NAS options for me", role: "user" },
    ],
    push: [
      wireThread(10, "ThreadStartedEvent", {
        parentId: "main",
        title: "Compare NAS options",
        goal: "Compare the three best NAS options for a home lab",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(11, "ThreadStepEvent", {
        threadId: scenarioId(10),
        index: 0,
        toolCalls: [{ name: "find_skills", args: { query: "nas" } }],
      }),
      wireMessage(12, {
        content: "On it, I'll compare them in the background.",
        role: "assistant",
      }),
    ],
  },

  {
    id: "thread-follow-up",
    title: "Writing to an agent thread",
    description:
      "A thread answered, the user wrote to it from its sheet, and it ran again: the follow-up sits where its run starts, and a second one, sent while that run is going, waits as queued.",
    seed: [{ content: "which NAS should I buy?", role: "user" }],
    push: [
      wireThread(10, "ThreadStartedEvent", {
        parentId: "main",
        title: "Compare NAS options",
        goal: "Compare the three best NAS options for a home lab",
        context: "Budget: 500",
        tools: ["web_search"],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(11, "ThreadStepEvent", {
        threadId: scenarioId(10),
        index: 0,
        assistantText: "Searching for **current** prices.",
        toolCalls: [
          {
            name: "web_search",
            args: { query: "best home NAS" },
            result: "DS224+, TS-264, AS5402T",
          },
          { name: "read_page", args: { url: "/nas" }, error: "HTTP 404" },
        ],
      }),
      wireThread(12, "ThreadCompletedEvent", {
        threadId: scenarioId(10),
        answer: "The **DS224+** fits the budget.",
        stopReason: "completed",
      }),
      wireThread(13, "ThreadMessageSentEvent", {
        threadId: scenarioId(10),
        content: "and the power draw?",
      }),
      wireThread(14, "ThreadResumedEvent", {
        threadId: scenarioId(10),
        run: 1,
        messageIds: [scenarioId(13)],
      }),
      wireThread(15, "ThreadStepEvent", {
        threadId: scenarioId(10),
        index: 1,
        toolCalls: [{ name: "web_search", args: { query: "DS224+ watts" } }],
      }),
      wireThread(16, "ThreadMessageSentEvent", {
        threadId: scenarioId(10),
        content: "and noise?",
      }),
    ],
  },

  {
    id: "thread-hashtags",
    title: "A thread by its #name",
    description:
      "A named thread that Laika re-used for a broader task: its card and sheet show #name, title and the new description, the hand-off sits as Laika's, and #name in a chat bubble opens the sheet. An unknown name, or one in a code span or a URL, stays plain.",
    seed: [
      { content: "research NAS options", role: "user" },
    ],
    push: [
      wireThread(10, "ThreadStartedEvent", {
        parentId: "main",
        name: "nas-options",
        title: "Compare NAS options",
        description: "Which home NAS to buy",
        goal: "Compare the three best NAS options for a home lab",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(11, "ThreadCompletedEvent", {
        threadId: scenarioId(10),
        answer: "The DS224+ fits.",
        stopReason: "completed",
      }),
      wireThread(12, "ThreadDescribedEvent", {
        threadId: scenarioId(10),
        description: "Home NAS and backup options",
      }),
      wireMessage(13, {
        content: "ask #NAS-Options about backups, not #unknown or `#nas-options`",
        role: "user",
      }),
      wireThread(14, "ThreadMessageSentEvent", {
        threadId: scenarioId(10),
        content: "Compare backup tools too",
        from: "main",
        messageId: scenarioId(13),
      }),
      wireThread(15, "ThreadResumedEvent", {
        threadId: scenarioId(10),
        run: 1,
        messageIds: [scenarioId(14)],
        reportsToMain: true,
      }),
      wireMessage(16, {
        content:
          "Handed to **#nas-options**. See https://example.com/#nas-options and `#nas-options`.",
        role: "assistant",
      }),
    ],
  },

  {
    id: "thread-followups",
    title: "A thread's follow-ups",
    description:
      "A thread checks a build every 5 minutes: its card says so, its sheet lists the follow-up with a ✕ and heads the check it sent. A one-off was cancelled, and notify_user put a #name line in the chat.",
    seed: [{ content: "watch the build until it passes", role: "user" }],
    push: [
      wireThread(10, "ThreadStartedEvent", {
        parentId: "main",
        name: "build-watch",
        title: "Watch the build",
        goal: "Watch the build until it passes",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(11, "ThreadFollowupScheduledEvent", {
        threadId: scenarioId(10),
        message: "Check the build",
        at: scenarioTimestamp(300),
        everyMs: 300_000,
        until: scenarioTimestamp(3600),
        quiet: true,
        by: "thread",
      }),
      wireThread(12, "ThreadFollowupScheduledEvent", {
        threadId: scenarioId(10),
        message: "Sum up the day",
        at: scenarioTimestamp(7200),
        quiet: false,
        by: "user",
      }),
      wireThread(13, "ThreadFollowupCancelledEvent", {
        followupId: scenarioId(12),
        threadId: scenarioId(10),
        by: "user",
      }),
      wireThread(14, "ThreadCompletedEvent", {
        threadId: scenarioId(10),
        answer: "I'll check every 5 minutes.",
        stopReason: "completed",
      }),
      wireThread(15, "ThreadFollowupFiredEvent", {
        followupId: scenarioId(11),
        threadId: scenarioId(10),
        n: 1,
        scheduledAt: scenarioTimestamp(300),
        lateMs: 720_000,
      }),
      wireThread(16, "ThreadMessageSentEvent", {
        threadId: scenarioId(10),
        content: "Check the build",
        from: "schedule",
        messageId: scenarioId(15),
      }),
      wireThread(17, "ThreadResumedEvent", {
        threadId: scenarioId(10),
        run: 1,
        messageIds: [scenarioId(16)],
        quiet: true,
      }),
      wireThread(18, "ThreadCompletedEvent", {
        threadId: scenarioId(10),
        answer: "The build passed.",
        stopReason: "completed",
        run: 1,
      }),
      wireMessage(19, {
        content: "#build-watch: the build passed",
        role: "assistant",
        metadata: { threadId: scenarioId(10), followupId: scenarioId(11) },
      }),
    ],
  },

  {
    id: "threads-parallel",
    title: "Three agent threads",
    description:
      "Three threads start at once and one has already finished. Each keeps its own card in the transcript, in the order they started; only the running ones carry a ✕.",
    seed: [
      { content: "compare NAS options, read my travel notes, and plan the robot BOM", role: "user" },
      { content: "On it: three threads.", role: "assistant" },
    ],
    push: [
      wireThread(10, "ThreadStartedEvent", {
        parentId: "main",
        title: "Compare NAS options",
        goal: "Compare NAS options",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(11, "ThreadStartedEvent", {
        parentId: "main",
        title: "Read my travel notes",
        goal: "Read my travel notes",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(12, "ThreadStartedEvent", {
        parentId: "main",
        title: "Plan the robot BOM",
        goal: "Plan the robot BOM",
        tools: [],
        model: "default",
        budget: { maxSteps: 40, timeoutMs: 900000 },
      }),
      wireThread(13, "ThreadStepEvent", {
        threadId: scenarioId(12),
        index: 0,
        toolCalls: [{ name: "load_skill", args: {} }],
      }),
      wireThread(14, "ThreadCompletedEvent", { threadId: scenarioId(10) }),
    ],
  },

  {
    id: "pending-question",
    title: "Pending question",
    description:
      "An unanswered assistant message carrying action buttons. The options bar takes over from the composer until it is answered or dismissed.",
    seed: [{ content: "set an alarm for 7am", role: "user" }],
    // A thunk with LIVE ids: this question is being asked now, not replayed
    // from history — that distinction is exactly what decides whether the
    // options bar or the composer is on screen.
    push: () => [
      liveMessage({
        content: "Your alarm is going off. Stop it or snooze?",
        role: "assistant",
        actions: ["stop", "snooze"],
      }),
    ],
  },

  {
    id: "round-trip",
    title: "Round trip (interactive)",
    description:
      "A live fake server: send a message and it echoes your event back over SSE, shows a thinking pulse, then replies. Type in the composer to drive it.",
    replyDelayMs: 400,
    onUserMessage: (user) => [
      // Echo the user's own event back, the way the log tail does.
      user,
      liveThinking("Checking the forecast…", user.id),
      liveMessage({ content: ASSISTANT_REPLY, role: "assistant" }, user.id),
      // Clearing the status is a separate frame: nothing in the client clears
      // `thinking` when a message lands, so without this the indicator sticks
      // under the reply forever — exactly as the real server would leave it.
      liveThinking(null, user.id),
    ],
  },

  {
    id: "catching-up",
    title: "Catching up (large backlog)",
    description:
      "A cold start against a long history. The list is held back and a progress bar counts the backlog down; the composer — not any stale action buttons — is what appears when it finishes.",
    replayBacklog: 120,
  },

  {
    id: "stale-question",
    title: "Stale question from history",
    description:
      "History ends on an unanswered question. After catch-up the composer must be on screen, not those buttons — the alarm rang yesterday.",
    seed: [
      { content: "set an alarm for 7am", role: "user" },
      {
        content: "Your alarm is going off. Stop it or snooze?",
        role: "assistant",
        metadata: {
          actions: ["stop", "snooze"],
          answered: false,
          selected: null,
        },
      },
    ],
  },

  {
    id: "attachments",
    title: "A reply with a document and a link",
    description:
      "An assistant reply carrying a markdown attachment and an inline link. Tapping the document opens it — a sheet on iOS, in place on web — and tapping the link leaves the app. Both were dead ends before: the link was styled and did nothing, and the document was an inert filename.",
    seed: [
      { content: "review what the agent did on tmuxy", role: "user" },
      {
        content:
          "Attached the review for **tmuxy** — 2 files changed. The run is at [ci.example.com](https://ci.example.com) if you want the logs.",
        role: "assistant",
        metadata: {
          attachments: [
            {
              kind: "markdown",
              url: "/api/assets/review-tmuxy.md",
              filename: "review-tmuxy.md",
              mimeType: "text/markdown",
              preview: "# Review — tmuxy",
            },
          ],
        },
      },
    ],
    documents: {
      "/api/assets/review-tmuxy.md": REVIEW_DOCUMENT,
    },
  },

  {
    id: "call-ended",
    title: "Finished voice calls",
    description:
      "Two calls among the messages, each a card where it ended: its title, how long it lasted, what was bookmarked and its transcript. Only the one that broke says why. A call that starts draws nothing.",
    push: [
      wireMessage(1, { content: "call me at ten", role: "user" }),
      {
        ...wireCallEnded(2),
        type: "call_started",
        data: { callId: "call-3", mode: "demo__review", startedAt: 0 },
      },
      wireCallEnded(3, {
        title: "Weekly review",
        bookmarks: [
          { category: "win", summary: "shipped the release", atSec: 40 },
          { category: "next", summary: "call the bank", atSec: 300 },
        ],
        transcriptAssetId: "transcript-3.json",
      }),
      wireMessage(4, { content: "Good talk.", role: "assistant" }),
      wireCallEnded(5, { reason: "dropped", durationSec: 65 }),
    ],
    documents: {
      "/api/assets/transcript-3.json": CALL_TRANSCRIPT_DOCUMENT,
    },
  },

  {
    id: "call-invite",
    title: "An invitation to a voice call",
    description:
      "Laika invites the user to a call: a card with 📞, the call's title and the message, and its buttons in the options bar. Answer starts the call where calls work and says why not where they don't; an older invitation from history has settled (missed) and starts nothing.",
    seed: [
      { content: "remind me to do the weekly review", role: "user" },
      {
        content: "Time for the weekly review?",
        role: "assistant",
        metadata: {
          actions: ["Answer", "Not now"],
          answered: true,
          selected: null,
          callInvite: { ...CALL_INVITE, snooze: null },
        },
      },
    ],
    // A second old: it sorts before what the user sends next, every run.
    push: () => [
      pastInvite(1000, 1, "Shall we do the weekly review now?"),
    ],
  },

  {
    id: "call-invite-replayed",
    title: "Invitations that came while the app was closed",
    description:
      "Three invitations replayed on opening the app: one answered (it says so), one past its time (missed) and one still open, which owns the options bar and can be answered as if it had just arrived. Replaying them starts no call.",
    replay: () => {
      const answered = pastInvite(3 * 3600_000, 1, "Review before lunch?");
      return [
        answered,
        {
          ...answered,
          id: idAt(answered.timestamp + 1000, 2),
          timestamp: answered.timestamp + 1000,
          type: "MessageActionSelectedEvent",
          data: { messageId: answered.id, selected: CALL_INVITE.answer },
        },
        pastInvite(2 * 3600_000, 3, "Review this morning?"),
        pastInvite(5 * 60_000, 4, "Shall we do the weekly review now?", {
          answerTimeoutMs: 30 * 60_000,
        }),
      ];
    },
  },

  {
    id: "stream-down",
    title: "Stream down",
    description:
      "The SSE stream fails to connect. Persisted history still renders — the client is offline-first — and the connection dot reflects the failure.",
    seed: [
      { content: "are you there?", role: "user" },
      { content: "Always.", role: "assistant" },
    ],
    failStream: true,
  },

  {
    id: "grouped-bubbles",
    title: "Grouped consecutive bubbles",
    description:
      "Consecutive messages from the same sender drop the rounded corners between them, while keeping sharp outer tail corners (bottom-right for user, bottom-left for assistant).",
    seed: [
      { content: "hey laika", role: "user" },
      { content: "check those three logs for me", role: "user" },
      { content: "First log is clean — 0 errors.", role: "assistant" },
      {
        content: "Second log has 2 retries on the webhook worker.",
        role: "assistant",
      },
      { content: "Third log finished in 140ms.", role: "assistant" },
    ],
  },
];

export const SCENARIOS_BY_ID: Record<string, Scenario> = Object.fromEntries(
  SCENARIOS.map((s) => [s.id, s]),
);

export const SCENARIO_IDS = SCENARIOS.map((s) => s.id);
