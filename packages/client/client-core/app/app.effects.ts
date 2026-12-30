/**
 * Everything the app machine does to the outside world, as Effect programs
 * over the client services in `../services/` (`LocalDatabase`,
 * `ServerEvents`). A client supplies them as a Layer (`clientLayer`) —
 * IndexedDB or the iOS key-value store, streaming fetch or the Swift SSE
 * module — and nothing in here knows which.
 *
 * Each effect runs, then sends the machine the event for its outcome. None
 * fails: an error becomes an event too (`ERROR_OCCURRED`, or the effect's
 * own failure event).
 */

import { Clock, Duration, Effect, Option, Stream } from "effect";
import { createEffectEventStreamLogic } from "@xstate/effect";
import type { AnyActorRef } from "xstate";

import {
  EMPTY_CLASSIFY_RESULT,
  type ChatMessage,
} from "../services/chat-data.schema";
import { LocalDatabase } from "../services/local-database.service";
import { ServerDirectory } from "../services/server-directory.service";
import { ServerEvents } from "../services/server-events.service";
import { VoiceRecorder } from "../services/voice-recorder.service";
import {
  buttonLabelled,
  messagePromptOf,
  openPromptDeadlines,
} from "../message-prompt";
import { lastPendingThreadMessage } from "../thread-cards";
import { olderPageRequest, promptTapMessageId, type PromptTap } from "./app.actions";
import { translateServerEvent, type ServerStreamEvent } from "./app.events";
import type { AppEffects, AppEvent } from "./app.machine";

/**
 * A card's press as the selection it posts: the button looked up by id on
 * the prompt alone, not through `promptTapOf`'s open check, which the
 * action that marks it answered would fail.
 */
const cardSelection = (
  context: { readonly messages: ReadonlyArray<ChatMessage> },
  cardId: string,
  buttonId: string,
): PromptTap | null => {
  const target = context.messages.find((m) => m.id === cardId);
  const button = target
    ? messagePromptOf(target)?.prompt.buttons.find((b) => b.id === buttonId)
    : undefined;
  return button ? { messageId: cardId, option: button.label, buttonId } : null;
};

const send = (self: AnyActorRef, event: AppEvent) =>
  Effect.sync(() => self.send(event));

/** An I/O failure as the event the old MVU commands answered with. */
const reportingTo =
  (self: AnyActorRef) =>
  <R>(effect: Effect.Effect<void, Error, R>): Effect.Effect<void, never, R> =>
    Effect.catch(effect, (e) =>
      send(self, { type: "ERROR_OCCURRED", data: { error: e.message } }),
    );

/**
 * Latest wins, like the old MVU's `interrupt: true` commands: a result is sent
 * only if no newer run of the same effect started on the same actor since.
 */
const latestRun = new Map<string, number>();
const latestOnly =
  (self: AnyActorRef, name: string) =>
  <A, R>(
    effect: Effect.Effect<A, never, R>,
    deliver: (a: A) => AppEvent,
  ): Effect.Effect<void, never, R> => {
    // The process-unique id of this actor run (not `id`/`address`, which
    // every root app actor shares).
    const session = (self as { readonly sessionId?: string }).sessionId;
    const key = `${session}:${name}`;
    const run = (latestRun.get(key) ?? 0) + 1;
    latestRun.set(key, run);
    return effect.pipe(
      Effect.flatMap((a) =>
        latestRun.get(key) === run ? send(self, deliver(a)) : Effect.void,
      ),
    );
  };

const saveAndAnnounce = (self: AnyActorRef, message: ChatMessage) =>
  LocalDatabase.use((db) => db.save(message)).pipe(
    Effect.flatMap((saved) =>
      send(self, {
        type: "MESSAGE_SAVED_ON_DATABASE",
        data: { message: saved },
      }),
    ),
    reportingTo(self),
  );

// ── Invoked actors ───────────────────────────────────────────────────────

export const actors = {
  /** The SSE connection for the `online` state; each event goes to the machine. */
  serverEvents: createEffectEventStreamLogic(
    ({ input }: { input: { lastMessageId: string | null } }) =>
      // `.use`, not Effect.gen: client-core avoids generator syntax, which the
      // Strict type-check rejects for `yield*` on a service.
      Stream.unwrap(
        ServerEvents.use((server) =>
          Effect.succeed(server.events(input.lastMessageId)),
        ),
      ).pipe(
        Stream.map(translateServerEvent),
        Stream.filter((e): e is ServerStreamEvent => e !== null),
      ),
  ),

  /** Every change of server the directory makes, as SERVER_CHANGED. */
  serverDirectory: createEffectEventStreamLogic(() =>
    Stream.unwrap(
      Effect.serviceOption(ServerDirectory).pipe(
        Effect.map(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (directory) => directory.watch,
          }),
        ),
      ),
    ).pipe(
      Stream.map(
        (change): AppEvent => ({
          type: "SERVER_CHANGED",
          data: {
            baseUrl: change.baseUrl,
            node: change.node,
            multiple: change.multiple,
            moved: change.moved,
          },
        }),
      ),
    ),
  ),
};

/**
 * The server directory, when the client has one. Optional on purpose: a
 * client (or a test) without it talks to one server and never probes.
 */
const withDirectory = <A>(
  f: (directory: ServerDirectory["Service"]) => Effect.Effect<A>,
): Effect.Effect<void> =>
  Effect.serviceOption(ServerDirectory).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (directory) => Effect.asVoid(f(directory)),
      }),
    ),
  );

/** The recorder, when the platform has one (the golden fakes have none). */
const withRecorder = <R = never>(
  f: (recorder: VoiceRecorder["Service"]) => Effect.Effect<void, never, R>,
): Effect.Effect<void, never, R> =>
  Effect.serviceOption(VoiceRecorder).pipe(
    Effect.flatMap(
      Option.match({ onNone: () => Effect.void, onSome: f }),
    ),
  );

// ── Effects (fire-and-forget actions) ────────────────────────────────────

export const effects = {
  loadMessages: ({ self }) =>
    LocalDatabase.use((db) =>
      Effect.all([db.load, db.loadThreads], { concurrency: "unbounded" }),
    ).pipe(
      Effect.flatMap(([{ messages, maxMessageId }, threads]) =>
        send(self, {
          type: "MESSAGES_LOADED",
          data: {
            messages: [...messages],
            maxMessageId,
            ...(threads.length > 0 ? { threads } : {}),
          },
        }),
      ),
      Effect.catch((e) =>
        send(self, { type: "MESSAGES_LOAD_FAILED", data: { error: e.message } }),
      ),
    ),

  // Runs before `showOlderMessages`, so it sees the window as it was.
  loadOlderMessages: ({ context, self }) => {
    const page = olderPageRequest(context);
    if (!page) return Effect.void;
    return LocalDatabase.use((db) => db.loadOlder(page.beforeId, page.limit)).pipe(
      Effect.flatMap((messages) =>
        send(self, {
          type: "OLDER_MESSAGES_LOADED",
          data: { messages: [...messages] },
        }),
      ),
      reportingTo(self),
    );
  },

  saveIncomingMessage: ({ event, self }) =>
    saveAndAnnounce(self, event.data.message),

  // The cards the preceding action folded, so a restart that replays only
  // newer events still shows them. A cache: a failed write is not a lost
  // connection.
  saveThreadCards: ({ context }) => {
    const threads = context.threads;
    return threads
      ? LocalDatabase.use((db) => db.saveThreads(threads)).pipe(Effect.ignore)
      : Effect.void;
  },

  // Persist the message the preceding action just updated, so a resolved
  // question stays resolved across reloads (the save upserts).
  saveTouchedMessage: ({ context, event, self }) => {
    const id =
      event.type === "CARD_BUTTON_PRESSED"
        ? promptTapMessageId(event)
        : event.type === "CARD_INPUT_SUBMITTED"
          ? event.data.cardId
          : event.data.messageId;
    const touched = context.messages.find((m) => m.id === id);
    return touched ? saveAndAnnounce(self, touched) : Effect.void;
  },

  // The clock of the open prompts that outlive a reload (call invitations):
  // `CALL_INVITES_DUE` at once for those past their time, else once the
  // next one's is. Only the newest watch delivers. A saved message with no
  // such prompt changes nothing.
  watchInviteDeadlines: ({ context, event, self }) => {
    if (
      event.type === "MESSAGE_SAVED_ON_DATABASE" &&
      messagePromptOf(event.data.message)?.prompt.answerableAfterReload !== true
    ) {
      return Effect.void;
    }
    const deadlines = openPromptDeadlines(context.messages);
    if (deadlines.length === 0) return Effect.void;
    const next = Math.min(...deadlines.map((d) => d.deadline));
    return latestOnly(self, "inviteDeadlines")(
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          next <= now
            ? Effect.succeed(now)
            : Effect.sleep(Duration.millis(next - now)).pipe(
                Effect.andThen(Clock.currentTimeMillis),
              ),
        ),
      ),
      (now) => ({ type: "CALL_INVITES_DUE", data: { now } }),
    );
  },

  // On connect: the message queued while offline, before the flush moves it.
  postQueuedMessage: ({ context, self }) => {
    const queued = context.queuedMessage;
    if (!queued) return Effect.void;
    return ServerEvents.use((server) => server.postMessage(queued)).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "MESSAGE_POSTED",
          data: { messageId: queued.messageId },
        }),
      ),
      reportingTo(self),
    );
  },

  // While connected: the message the preceding action just put in flight.
  postInFlightMessage: ({ context, self }) => {
    if (context.outbox._tag !== "InFlight") return Effect.void;
    const queued = context.outbox.message;
    return ServerEvents.use((server) => server.postMessage(queued)).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "MESSAGE_POSTED",
          data: { messageId: queued.messageId },
        }),
      ),
      reportingTo(self),
    );
  },

  // Tell the server to cancel its pending question (posted as selected: null).
  postCancellation: ({ event, self }) =>
    ServerEvents.use((server) =>
      server.postCancellation(event.data.messageId),
    ).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "CANCELLATION_POSTED",
          data: { messageId: event.data.messageId },
        }),
      ),
      reportingTo(self),
    ),

  // A button of an exact prompt, answered by name: a
  // `MessageActionSelectedEvent` with its label and its id.
  // The options bar's tap names the label; a card's press names the id.
  postSelection: ({ context, event, self }) => {
    // A card's typed answer: `{ messageId, selected: null, text }`.
    if (event.type === "CARD_INPUT_SUBMITTED") {
      const text = event.data.text.trim();
      if (!text) return Effect.void;
      return ServerEvents.use((server) =>
        server.postSelection({ messageId: event.data.cardId, selected: null, text }),
      ).pipe(reportingTo(self));
    }
    const tap: PromptTap | null =
      event.type === "CARD_BUTTON_PRESSED"
        ? cardSelection(context, event.data.cardId, event.data.buttonId)
        : event.data;
    if (!tap) return Effect.void;
    const { messageId, option } = tap;
    const target = context.messages.find((m) => m.id === messageId);
    const state = target ? messagePromptOf(target) : null;
    const button =
      tap.buttonId !== undefined
        ? { id: tap.buttonId }
        : state
          ? buttonLabelled(state.prompt, option)
          : null;
    return ServerEvents.use((server) =>
      server.postSelection({
        messageId,
        selected: option,
        ...(button ? { buttonId: button.id } : {}),
      }),
    ).pipe(reportingTo(self));
  },

  postThreadCancel: ({ event, self }) =>
    ServerEvents.use((server) =>
      server.postThreadCancel(event.data.threadId),
    ).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "THREAD_CANCEL_POSTED",
          data: { threadId: event.data.threadId },
        }),
      ),
      reportingTo(self),
    ),

  postFollowupCancel: ({ event, self }) =>
    ServerEvents.use((server) =>
      server.postFollowupCancel(event.data.followupId),
    ).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "FOLLOWUP_CANCEL_POSTED",
          data: { followupId: event.data.followupId },
        }),
      ),
      reportingTo(self),
    ),

  // The message the preceding action just added as pending, under its id:
  // the server sends it back as the same ThreadMessageSentEvent.
  postThreadMessage: ({ context, self }) => {
    const threadId = context.threadSheet?.threadId;
    const pending = threadId
      ? lastPendingThreadMessage(context.threads ?? [], threadId)
      : null;
    if (!threadId || !pending) return Effect.void;
    return ServerEvents.use((server) =>
      server.postThreadMessage({
        messageId: pending.id,
        threadId,
        content: pending.content,
      }),
    ).pipe(
      Effect.flatMap(() =>
        send(self, {
          type: "THREAD_MESSAGE_POSTED",
          data: { threadId, messageId: pending.id },
        }),
      ),
      reportingTo(self),
    );
  },

  resetDatabase: ({ self }) =>
    LocalDatabase.use((db) => db.reset).pipe(
      Effect.flatMap(() =>
        send(self, { type: "DATABASE_RESET_COMPLETED", data: {} }),
      ),
      reportingTo(self),
    ),

  // The draft as it is when typing paused (the machine debounces). The
  // answer always names the text it is about, which is how the machine drops
  // a stale one; a failed classification routes nowhere.
  classifyDraft: ({ context, self }) => {
    const text = context.draft.trim();
    return latestOnly(self, "classifyDraft")(
      ServerEvents.use((server) => server.classifyDraft(text)).pipe(
        Effect.catch(() => Effect.succeed(EMPTY_CLASSIFY_RESULT)),
        Effect.map((result) => ({ ...result, text })),
      ),
      (result) => ({ type: "DRAFT_CLASSIFIED", data: { result } }),
    );
  },

  fetchAttachment: ({ event, self }) => {
    const { url } = event.data;
    return latestOnly(self, "fetchAttachment")(
      ServerEvents.use((server) => server.fetchDocument(url)).pipe(
        Effect.map(
          (content): AppEvent => ({
            type: "ATTACHMENT_FETCHED",
            data: { url, content },
          }),
        ),
        Effect.catch((e) =>
          Effect.succeed<AppEvent>({
            type: "ATTACHMENT_FETCH_FAILED",
            data: { url, error: e.message },
          }),
        ),
      ),
      (reply) => reply,
    );
  },
  // The plugins' panels for the drawer; only the newest answer lands. The
  // service never fails: an older server (404) or an error is no panels.
  fetchSidebarPanels: ({ self }) =>
    latestOnly(self, "fetchSidebarPanels")(
      ServerEvents.use((server) => server.fetchSidebarPanels()),
      (panels): AppEvent => ({
        type: "SIDEBAR_PANELS_LOADED",
        data: { panels },
      }),
    ),

  // The Approvals screen's data; only the newest answer lands. Never fails:
  // null is a failure (an older server's 404 included).
  fetchApprovals: ({ self }) =>
    latestOnly(self, "fetchApprovals")(
      ServerEvents.use((server) => server.fetchApprovals()),
      (approvals): AppEvent => ({ type: "APPROVALS_LOADED", data: { approvals } }),
    ),
  removeApprovalRule: ({ self, event }) =>
    ServerEvents.use((server) => server.removeApprovalRule(event.data.ruleId)).pipe(
      Effect.flatMap((removed) =>
        send(self, {
          type: "APPROVAL_RULE_REMOVED",
          data: { ruleId: event.data.ruleId, removed },
        }),
      ),
    ),

  // Connection lost or app foregrounded: the best server that answers. A
  // change arrives through the `serverDirectory` actor.
  chooseServer: () => withDirectory((directory) => directory.choose),

  // ── Voice messages ─────────────────────────────────────────────────────

  checkVoiceRecorder: ({ self }) =>
    withRecorder((recorder) =>
      recorder.available
        ? send(self, { type: "VOICE_AVAILABLE", data: {} })
        : Effect.void,
    ),

  // The id the preceding action gave the recording.
  startRecorder: ({ context, self }) => {
    const id = context.voiceRecording?.id;
    if (!id) return Effect.void;
    return withRecorder((recorder) =>
      recorder.start(id).pipe(
        Effect.flatMap(() =>
          send(self, { type: "VOICE_STARTED", data: { id } }),
        ),
        Effect.catch((e) =>
          send(self, {
            type: "VOICE_START_FAILED",
            data: { id, reason: e.reason },
          }),
        ),
      ),
    );
  },

  // Runs before the action clears the recording, so it sees its id.
  stopRecorder: ({ context, self }) => {
    const id = context.voiceRecording?.id;
    if (!id) return Effect.void;
    return withRecorder((recorder) =>
      recorder.stop(id).pipe(
        Effect.flatMap((clip) =>
          clip
            ? send(self, {
                type: "VOICE_RECORDED",
                data: { id, durationMs: clip.durationMs },
              })
            : Effect.void,
        ),
      ),
    );
  },

  cancelRecorder: ({ context }) => {
    const id = context.voiceRecording?.id;
    if (!id) return Effect.void;
    return withRecorder((recorder) => recorder.cancel(id));
  },

  uploadVoiceMessage: ({ event, self }) => {
    const { id } = event.data;
    return withRecorder((recorder) =>
      ServerEvents.use((server) => Effect.succeed(server.apiBaseUrl())).pipe(
        Effect.flatMap((base) => recorder.upload(id, base)),
        Effect.flatMap((reply) =>
          send(self, {
            type: "VOICE_TRANSCRIBED",
            data: {
              id,
              transcript: reply.transcript,
              attachment: reply.attachment,
            },
          }),
        ),
        Effect.catch((e) =>
          send(self, {
            type: "VOICE_UPLOAD_FAILED",
            data: { id, error: e.reason },
          }),
        ),
      ),
    );
  },

  discardVoiceClip: ({ event }) =>
    withRecorder((recorder) => recorder.discard(event.data.id)),
} satisfies AppEffects;
