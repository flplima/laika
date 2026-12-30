/**
 * Typed client app statechart (`packages/client/client-core/app/app.machine.ts`),
 * defined as a pure TypeScript `StatechartSpec` and interpreted directly at
 * runtime via `createStatechartMachine()` with zero codegen and zero JSON files.
 *
 * It is the clients' only state runtime: the states are the chat Model's
 * `ConnectionState`, every UI `Message` the view emits is an event,
 * and the context holds the rest of the `Model`. Handlers on a state run the
 * connection step and the domain step together; the root handlers are the
 * domain step on its own, for every state that does not override it.
 * `__tests__/app.golden.test.ts` pins it to the `Model` sequence of the
 * MVU `update` it replaced.
 */
import type { AnyActorLogic, InputFrom } from "xstate";
import type { EffectActionArgs } from "@xstate/effect";
import type { Effect } from "effect";
import {
  compileJsonMachine,
  createStatechartMachine,
  type StatechartSpec,
} from "@laika/shared/statecharts/statechart.schema";
import { CLASSIFY_DEBOUNCE_MS } from "../classify";
import type { Context, Events, InternalEvents } from "./app.types";

/** Back to the local database (and then the server) when disconnected. */
export const RECONNECT_DELAY = "3s";
/** Give up on a server connection that has not opened by then. */
export const CONNECT_TIMEOUT_DELAY = "10s";

/** A voice message's clock ticks once a second while it records. */
export const VOICE_TICK_DELAY = "1s";
/** It is sent when it reaches five minutes (`VOICE_MAX_MS`). */
export const VOICE_LIMIT_DELAY = "300s";

/** Release, or the limit: stop the recorder and keep what it recorded. */
const finishVoice = {
  guard: "voiceIsActive",
  exec: [
    { cancel: "voiceTick" },
    { cancel: "voiceLimit" },
    // Before the action clears it, so it still sees which recording.
    { effect: "stopRecorder" },
    { action: "endVoiceRecording" },
  ],
} as const;

/** Classify a draft once typing pauses for this long. */
export const CLASSIFY_DEBOUNCE_DELAY = `${CLASSIFY_DEBOUNCE_MS}ms`;

/**
 * The stream opened: post the message queued while offline (as it was
 * before the flush moves it to the outbox), then put it in flight.
 */
const postQueuedOnConnect = [
  { if: "hasQueuedMessage", then: [{ effect: "postQueuedMessage" }] },
  { action: "flushQueuedMessage" },
] as const;

/**
 * The app left the screen (iPhone): close the stream and hold it closed
 * until the app is back. The server sends a device push only while it has
 * no open stream, so a stream reopened in the background (a reconnect timer
 * firing while a call or a notification's button keeps the app awake) would
 * mute every push after it. The unacknowledged post goes back in the outbox,
 * as on any lost stream.
 */
const toBackgrounded = {
  target: "backgrounded",
  actions: ["recoverOutbox", "syncComposerMode"],
} as const;

/** To `disconnected`: put an unacknowledged post back in the outbox. */
const toDisconnected = {
  target: "disconnected",
  actions: ["recoverOutbox", "syncComposerMode"],
} as const;

export const appMachineSpec: StatechartSpec<
  keyof AppActions & string,
  keyof AppEffects & string,
  keyof AppGuards & string,
  AppStateId,
  keyof AppActorSources & string,
  keyof AppInputs & string,
  keyof Context & string
> = {
  id: "app",
  description:
    "Client connection, message queue, composer and UI state, shared by @laika/client-web and @laika/client-mobile.",
  module: "../packages/client/client-core/app",
  types: "./app.types",
  contextKeys: [
    "connectionPhase",
    "outbox",
    "composerMode",
    "draftIntent",
    "messages",
    "pendingMessages",
    "lastMessageId",
    "thinking",
    "streaming",
    "reveal",
    "serverInitializedAt",
    "replay",
    "queuedMessage",
    "draft",
    "nextDraftId",
    "classifyResult",
    "intentOverride",
    "railOpen",
    "visibleCount",
    "loadingOlderMessages",
    "exhaustedOlderMessages",
    "activeSheet",
    "threads",
    "threadSheet",
    "serverNode",
    "composerFocused",
    "sidebarOpen",
    "sidebarPanels",
    "approvals",
    "approvalsSheet",
    "voiceAvailable",
    "voiceRecording",
    "voiceMessages",
    "voiceNotice",
  ],
  initial: "connectingToLocalDatabase",
  // Whether this platform records voice messages (no recorder: no event).
  entry: [{ effect: "checkVoiceRecorder" }],
  // The server directory, for the actor's whole life: each change of
  // choice arrives as SERVER_CHANGED. Without a directory it ends at once.
  invoke: { id: "serverDirectory", src: "serverDirectory" },
  on: {
    // Server directory: remember the node; the states that hold a
    // connection also reconnect when the server moved.
    SERVER_CHANGED: { actions: ["storeServer"] },
    APP_FOREGROUNDED: { effects: ["chooseServer"] },

    // Local database
    MESSAGES_LOADED: {
      actions: ["storeLoadedMessages"],
      effects: ["watchInviteDeadlines"],
    },
    MESSAGE_SAVED_ON_DATABASE: {
      actions: ["addSavedMessage"],
      effects: ["watchInviteDeadlines"],
    },
    // A call invitation's time is up; then wait for the next one's.
    CALL_INVITES_DUE: {
      actions: ["expireInvites"],
      effects: ["watchInviteDeadlines"],
    },
    OLDER_MESSAGES_REQUESTED: {
      exec: [
        {
          if: "needsOlderFromDatabase",
          then: [{ effect: "loadOlderMessages" }],
        },
        { action: "showOlderMessages" },
      ],
    },
    OLDER_MESSAGES_LOADED: { actions: ["storeOlderMessages"] },
    RESET_DATABASE: {
      target: "resettingDatabase",
      actions: ["enterResettingDatabase", "syncComposerMode"],
      effects: ["resetDatabase"],
    },

    // Connection: outside the states that handle them, only the composer
    // mode is recomputed. A "connected" with no stream to connect (offline,
    // resetting) leaves the outbox alone: only `online` posts the queue.
    SERVER_CONNECTION_LOST: { actions: ["syncComposerMode"] },
    CONNECT_TIMEOUT: { actions: ["syncComposerMode"] },
    ERROR_OCCURRED: { actions: ["syncComposerMode"] },

    // Server protocol. The replay and live markers move the catch-up only
    // while connected (`connected` handles them); a message is saved anyway.
    MESSAGE_RECEIVED_FROM_SERVER: { effects: ["saveIncomingMessage"] },
    AI_THINKING: { actions: ["setThinking"] },
    AI_STREAMING: { actions: ["setStreaming"] },
    THREAD_EVENT_RECEIVED: {
      actions: ["applyThreadEvent"],
      effects: ["saveThreadCards"],
    },
    MESSAGE_ACTION_SELECTED: {
      actions: ["markQuestionAnswered"],
      effects: ["saveTouchedMessage"],
    },

    // Posts the server acknowledged
    MESSAGE_POSTED: {
      guard: "postedIsInFlight",
      actions: ["clearPostedOutbox"],
    },

    // Composer and UI
    // Classified once typing pauses; the timer restarts on every keystroke.
    DRAFT_CHANGED: {
      exec: [
        { action: "changeDraft" },
        { cancel: "classifyDebounce" },
        {
          if: "draftNeedsClassifying",
          then: [
            {
              send: "DRAFT_PAUSED",
              delay: CLASSIFY_DEBOUNCE_DELAY,
              id: "classifyDebounce",
            },
          ],
        },
      ],
    },
    DRAFT_PAUSED: {
      guard: "draftNeedsClassifying",
      effects: ["classifyDraft"],
    },
    // Only the answer for the draft on screen lands: an older one (or one
    // for a draft already sent) is dropped.
    DRAFT_CLASSIFIED: {
      guard: "classifiedIsCurrentDraft",
      actions: ["storeClassifyResult"],
    },
    INTENT_CANDIDATE_SELECTED: { actions: ["selectIntentCandidate"] },
    INTENT_RAIL_TOGGLED: { actions: ["toggleIntentRail"] },
    DRAFT_SUBMITTED: {
      guard: "canSubmitDraft",
      actions: ["queueDraftOffline"],
    },
    // A button of an exact prompt (an invitation) is answered by name, as
    // an answer to that message, never as a message of its own. Offline, it
    // is queued as its label, like a loose answer.
    QUESTION_OPTION_TAPPED: { actions: ["queueAnswerOffline"] },
    // A card's button is a tap on its prompt's button, by id: the same
    // actions and effects as the options bar's. A press for a card or a
    // button the transcript does not have open is ignored.
    CARD_BUTTON_PRESSED: {
      guard: "pressedOpenLooseCard",
      actions: ["queueAnswerOffline"],
    },
    // A typed answer goes only while connected (`connected` takes it): the
    // server counts it only as text on the prompt, never as a message, so
    // offline it is not queued and the field is disabled.
    CARD_INPUT_SUBMITTED: {},
    // Answer, on a device that cannot make calls: nothing goes to the
    // server (the invitation stays open), the card says why.
    CALL_INVITE_UNAVAILABLE: { actions: ["markCallUnavailable"] },
    CANCEL_PENDING_QUESTION: {
      actions: ["markQuestionAnswered"],
      effects: ["saveTouchedMessage", "postCancellation"],
    },
    CANCEL_THREAD: {
      actions: ["markThreadCancelling"],
      effects: ["postThreadCancel"],
    },
    CANCEL_FOLLOWUP: {
      actions: ["markFollowupCancelling"],
      effects: ["postFollowupCancel"],
    },
    THREAD_SHEET_OPENED: { actions: ["openThreadSheet"] },
    THREAD_SHEET_CLOSED: { actions: ["closeThreadSheet"] },
    COMPOSER_FOCUSED: { actions: ["focusComposer"] },
    COMPOSER_BLURRED: { actions: ["blurComposer"] },
    // Each opening asks for the plugins' panels; the last ones stay on
    // screen until the answer lands.
    SIDEBAR_OPENED: {
      actions: ["openSidebar"],
      effects: ["fetchSidebarPanels", "fetchApprovals"],
    },
    // The Approvals sheet: asked for on opening, again on every action or
    // rule event while it is open, and after a Remove.
    APPROVALS_SHEET_OPENED: {
      actions: ["openApprovalsSheet"],
      effects: ["fetchApprovals"],
    },
    APPROVALS_SHEET_CLOSED: { actions: ["closeApprovalsSheet"] },
    APPROVALS_SHEET_RESIZED: { actions: ["resizeApprovalsSheet"] },
    APPROVALS_LOADED: { actions: ["storeApprovals"] },
    APPROVALS_CHANGED: {
      guard: "approvalsSheetIsOpen",
      effects: ["fetchApprovals"],
    },
    APPROVAL_RULE_REMOVE_PRESSED: {
      guard: "canRemoveApprovalRule",
      actions: ["markApprovalRuleRemoving"],
      effects: ["removeApprovalRule"],
    },
    APPROVAL_RULE_REMOVED: {
      actions: ["finishApprovalRuleRemoval"],
      effects: ["fetchApprovals"],
    },
    SIDEBAR_CLOSED: { actions: ["closeSidebar"] },
    SIDEBAR_PANELS_LOADED: { actions: ["storeSidebarPanels"] },
    // A panel row's text, sent like a typed message; the drawer closes.
    SIDEBAR_PANEL_ROW_TAPPED: {
      guard: "canSendPanelRow",
      actions: ["closeSidebar", "queuePanelRowOffline"],
    },
    // The + button: wired, and nothing to do yet.
    ADD_PRESSED: {},

    // Voice messages. The recording phase is context (`voiceRecording`),
    // like the composer's focus: it goes on whatever the connection does.
    VOICE_AVAILABLE: { actions: ["markVoiceAvailable"] },
    VOICE_PRESSED: {
      guard: "canStartVoice",
      actions: ["beginVoiceRecording"],
      effects: ["startRecorder"],
    },
    VOICE_STARTED: {
      guard: "voiceIsStarting",
      exec: [
        { action: "markVoiceRecording" },
        { send: "VOICE_TICK", delay: VOICE_TICK_DELAY, id: "voiceTick" },
        { send: "VOICE_LIMIT", delay: VOICE_LIMIT_DELAY, id: "voiceLimit" },
      ],
    },
    VOICE_START_FAILED: {
      guard: "voiceStartIsCurrent",
      actions: ["failVoiceStart"],
    },
    VOICE_TICK: {
      guard: "voiceIsRecording",
      exec: [
        { action: "tickVoice" },
        { send: "VOICE_TICK", delay: VOICE_TICK_DELAY, id: "voiceTick" },
      ],
    },
    VOICE_RELEASED: finishVoice,
    VOICE_LIMIT: finishVoice,
    VOICE_CANCELLED: {
      guard: "voiceIsActive",
      exec: [
        { cancel: "voiceTick" },
        { cancel: "voiceLimit" },
        { effect: "cancelRecorder" },
        { action: "endVoiceRecording" },
      ],
    },
    // Under a second it is dropped without a word; else it uploads.
    VOICE_RECORDED: [
      {
        guard: "voiceIsLongEnough",
        actions: ["addVoiceMessage"],
        effects: ["uploadVoiceMessage"],
      },
      { effects: ["discardVoiceClip"] },
    ],
    // Transcribed while not connected: queued like a typed message.
    VOICE_TRANSCRIBED: {
      guard: "voiceMessageIsPending",
      actions: ["queueVoiceOffline"],
      effects: ["discardVoiceClip"],
    },
    VOICE_UPLOAD_FAILED: { actions: ["failVoiceMessage"] },
    VOICE_RETRIED: {
      guard: "voiceMessageFailed",
      actions: ["retryVoiceMessage"],
      effects: ["uploadVoiceMessage"],
    },
    THREAD_SHEET_RESIZED: { actions: ["resizeThreadSheet"] },
    THREAD_DRAFT_CHANGED: { actions: ["changeThreadDraft"] },
    // In every state, ended threads included: the server resumes them.
    THREAD_DRAFT_SUBMITTED: {
      guard: "canSubmitThreadDraft",
      actions: ["addPendingThreadMessage"],
      effects: ["postThreadMessage", "saveThreadCards"],
    },
    THREAD_TOOL_CALL_TOGGLED: { actions: ["toggleThreadToolCall"] },
    ATTACHMENT_SHEET_OPENED: {
      actions: ["openAttachmentSheet"],
      effects: ["fetchAttachment"],
    },
    ATTACHMENT_SHEET_CLOSED: { actions: ["closeAttachmentSheet"] },
    ATTACHMENT_FETCHED: { actions: ["storeAttachment"] },
    ATTACHMENT_FETCH_FAILED: { actions: ["storeAttachmentError"] },
  },
  states: {
    connectingToLocalDatabase: {
      entry: [{ effect: "loadMessages" }],
      on: {
        MESSAGES_LOADED: {
          target: "online",
          actions: ["enterConnectingToServer", "storeLoadedMessages"],
          effects: ["watchInviteDeadlines"],
        },
        MESSAGES_LOAD_FAILED: toDisconnected,
        ERROR_OCCURRED: toDisconnected,
        // The messages still load (the root handler stores them); the
        // stream waits for the foreground.
        APP_BACKGROUNDED: toBackgrounded,
      },
    },
    online: {
      initial: "connectingToServer",
      invoke: {
        id: "serverEvents",
        src: "serverEvents",
        input: "serverEventsInput",
        onError: toDisconnected,
      },
      on: {
        SERVER_CONNECTION_LOST: toDisconnected,
        ERROR_OCCURRED: toDisconnected,
        APP_BACKGROUNDED: toBackgrounded,
        // Another server: drop this stream and connect to the new one.
        SERVER_CHANGED: {
          guard: "serverMoved",
          target: "connectingToLocalDatabase",
          actions: [
            "storeServer",
            "recoverOutbox",
            "enterConnectingToLocalDatabase",
            "syncComposerMode",
          ],
        },
      },
      states: {
        connectingToServer: {
          entry: [
            {
              send: "CONNECT_TIMEOUT",
              delay: CONNECT_TIMEOUT_DELAY,
              id: "connectTimeout",
            },
          ],
          exit: [{ cancel: "connectTimeout" }],
          on: {
            SERVER_CONNECTION_ESTABLISHED: {
              target: "connected",
              exec: [{ action: "enterConnected" }, ...postQueuedOnConnect],
            },
            CONNECT_TIMEOUT: toDisconnected,
          },
        },
        connected: {
          initial: "catchingUp",
          on: {
            // Another "connected" does what the first one did with the queue.
            SERVER_CONNECTION_ESTABLISHED: { exec: [...postQueuedOnConnect] },
            SERVER_INITIALIZED_CLIENT: {
              actions: ["markLive"],
              effects: ["watchInviteDeadlines"],
            },
            MESSAGE_RECEIVED_FROM_SERVER: {
              actions: ["countReplayed", "revealIncoming"],
              effects: ["saveIncomingMessage"],
            },
            DRAFT_SUBMITTED: {
              guard: "canSubmitDraft",
              actions: ["postDraftOnline"],
              effects: ["postInFlightMessage"],
            },
            SIDEBAR_PANEL_ROW_TAPPED: {
              guard: "canSendPanelRow",
              actions: ["closeSidebar", "postPanelRowOnline"],
              effects: ["postInFlightMessage"],
            },
            QUESTION_OPTION_TAPPED: [
              {
                guard: "tappedExactPrompt",
                actions: ["selectPromptButton"],
                effects: ["saveTouchedMessage", "postSelection"],
              },
              {
                actions: ["postAnswerOnline"],
                effects: ["saveTouchedMessage", "postInFlightMessage"],
              },
            ],
            CARD_BUTTON_PRESSED: [
              {
                guard: "pressedExactCard",
                actions: ["selectPromptButton"],
                effects: ["saveTouchedMessage", "postSelection"],
              },
              {
                guard: "pressedOpenCard",
                actions: ["postAnswerOnline"],
                effects: ["saveTouchedMessage", "postInFlightMessage"],
              },
            ],
            // A card's typed answer, answered by name like an exact button:
            // `{ messageId, selected: null, text }`, no message with it.
            CARD_INPUT_SUBMITTED: {
              guard: "submittedOpenInput",
              actions: ["answerCardInput"],
              effects: ["saveTouchedMessage", "postSelection"],
            },
            // The transcript, sent as the message with its recording.
            VOICE_TRANSCRIBED: {
              guard: "voiceMessageIsPending",
              actions: ["postVoiceOnline"],
              effects: ["postInFlightMessage", "discardVoiceClip"],
            },
          },
          states: {
            catchingUp: {
              on: {
                SERVER_REPLAY_STARTED: { actions: ["startReplay"] },
                SERVER_INITIALIZED_CLIENT: {
                  target: "live",
                  actions: ["markLive"],
                  effects: ["watchInviteDeadlines"],
                },
              },
            },
            live: {
              on: {
                SERVER_REPLAY_STARTED: {
                  target: "catchingUp",
                  actions: ["startReplay"],
                },
              },
            },
          },
        },
      },
    },
    resettingDatabase: {
      on: {
        DATABASE_RESET_COMPLETED: {
          target: "connectingToLocalDatabase",
          actions: ["resetChat"],
        },
        ERROR_OCCURRED: toDisconnected,
      },
    },
    disconnected: {
      entry: [
        {
          send: "RECONNECT",
          delay: RECONNECT_DELAY,
          id: "reconnect",
        },
        // Lost the server: look for the best one that answers.
        { effect: "chooseServer" },
      ],
      exit: [{ cancel: "reconnect" }],
      on: {
        // A server answered elsewhere: no need to wait for the retry timer.
        SERVER_CHANGED: {
          guard: "serverMoved",
          target: "connectingToLocalDatabase",
          actions: ["storeServer", "enterConnectingToLocalDatabase"],
        },
        RECONNECT: {
          target: "connectingToLocalDatabase",
          actions: ["enterConnectingToLocalDatabase"],
        },
        APP_FOREGROUNDED: {
          target: "connectingToLocalDatabase",
          actions: ["enterConnectingToLocalDatabase"],
        },
        APP_BACKGROUNDED: toBackgrounded,
      },
    },
    // Off screen (iPhone): no stream and no retry timer, so the server sees
    // the device away and pushes to it. A reset in progress is left to
    // finish (`resettingDatabase` does not leave for here).
    backgrounded: {
      on: {
        APP_FOREGROUNDED: {
          target: "connectingToLocalDatabase",
          actions: ["enterConnectingToLocalDatabase"],
          effects: ["chooseServer"],
        },
      },
    },
  },
};

const compiledAppMachine = compileJsonMachine(
  appMachineSpec,
  "packages/client/client-core/app/app.machine.ts",
);

export const appMachineId = compiledAppMachine.name;
export const appMachineVersion = compiledAppMachine.version;

export type AppStateId =
  | "connectingToLocalDatabase"
  | "online"
  | "connectingToServer"
  | "connected"
  | "catchingUp"
  | "live"
  | "resettingDatabase"
  | "disconnected"
  | "backgrounded";

export type AppStatePath =
  | "connectingToLocalDatabase"
  | "online"
  | "online.connectingToServer"
  | "online.connected"
  | "online.connected.catchingUp"
  | "online.connected.live"
  | "resettingDatabase"
  | "disconnected"
  | "backgrounded";

export const appStatePaths = [
  "connectingToLocalDatabase",
  "online",
  "online.connectingToServer",
  "online.connected",
  "online.connected.catchingUp",
  "online.connected.live",
  "resettingDatabase",
  "disconnected",
  "backgrounded",
] as const;

export type AppLeafStatePath =
  | "connectingToLocalDatabase"
  | "online.connectingToServer"
  | "online.connected.catchingUp"
  | "online.connected.live"
  | "resettingDatabase"
  | "disconnected"
  | "backgrounded";

export type AppEventType = keyof Events & string;
export type AppInternalEventType = keyof InternalEvents & string;

export type AppEvent = Events[AppEventType];
export type AppInternalEvent = InternalEvents[AppInternalEventType];
export type AppErrorEvent = {
  readonly type: "xstate.error.actor";
  readonly actorId: string;
  readonly error: unknown;
};
export type AppAnyEvent = AppEvent | AppInternalEvent | AppErrorEvent;

type Exact<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never]
  ? true
  : {
      readonly onlyInStatechart: Exclude<A, B>;
      readonly onlyInTypeScript: Exclude<B, A>;
    };
type LiteralTypes = {
  [K in AppEventType]: Events[K] extends { readonly type: K }
    ? true
    : { readonly typeIsNotTheLiteral: K };
}[AppEventType];

/** The context keys the spec declares, as a type, so `appContract` can check them. */
type SpecContextKey = (typeof appMachineSpec.contextKeys & {})[number];

export const appContract: {
  readonly eventTypesAreLiterals: LiteralTypes;
  readonly datamodel: Exact<SpecContextKey, keyof Context>;
} = {
  eventTypesAreLiterals: true,
  datamodel: true,
};

export type AppActorSources = {
  readonly serverEvents: AnyActorLogic;
  readonly serverDirectory: AnyActorLogic;
};

type Args<E> = { readonly context: Context; readonly event: E };
export type AppContextPatch = Partial<Context> | void;
type On<K extends AppEventType> = (args: Args<Events[K]>) => AppContextPatch;
type OnAny = (args: Args<AppAnyEvent>) => AppContextPatch;
/** A press on a prompt's button: the options bar's, or a card's. */
export type PromptTapEvent =
  | Events["QUESTION_OPTION_TAPPED"]
  | Events["CARD_BUTTON_PRESSED"];
type OnPromptTap = (args: Args<PromptTapEvent>) => AppContextPatch;
/** An answer to a prompt by name: a button's press, or a card's typed text. */
export type PromptAnswerEvent = PromptTapEvent | Events["CARD_INPUT_SUBMITTED"];

export type AppActions = {
  // The connection step (the old `foldConnection`)
  readonly enterResettingDatabase: On<"RESET_DATABASE">;
  readonly resetChat: On<"DATABASE_RESET_COMPLETED">;
  readonly enterConnectingToServer: On<"MESSAGES_LOADED">;
  readonly enterConnected: On<"SERVER_CONNECTION_ESTABLISHED">;
  readonly enterConnectingToLocalDatabase: OnAny;
  readonly recoverOutbox: OnAny;
  readonly storeServer: On<"SERVER_CHANGED">;
  // The domain step (the old `applyDomainReduction`)
  readonly syncComposerMode: OnAny;
  readonly storeLoadedMessages: On<"MESSAGES_LOADED">;
  readonly addSavedMessage: On<"MESSAGE_SAVED_ON_DATABASE">;
  readonly showOlderMessages: On<"OLDER_MESSAGES_REQUESTED">;
  readonly storeOlderMessages: On<"OLDER_MESSAGES_LOADED">;
  readonly flushQueuedMessage: On<"SERVER_CONNECTION_ESTABLISHED">;
  readonly startReplay: On<"SERVER_REPLAY_STARTED">;
  readonly markLive: On<"SERVER_INITIALIZED_CLIENT">;
  readonly countReplayed: On<"MESSAGE_RECEIVED_FROM_SERVER">;
  readonly revealIncoming: On<"MESSAGE_RECEIVED_FROM_SERVER">;
  readonly setThinking: On<"AI_THINKING">;
  readonly setStreaming: On<"AI_STREAMING">;
  readonly applyThreadEvent: On<"THREAD_EVENT_RECEIVED">;
  readonly markCallUnavailable: On<"CALL_INVITE_UNAVAILABLE">;
  readonly expireInvites: On<"CALL_INVITES_DUE">;
  readonly markQuestionAnswered: (
    args: Args<
      Events["MESSAGE_ACTION_SELECTED"] | Events["CANCEL_PENDING_QUESTION"]
    >,
  ) => AppContextPatch;
  readonly clearPostedOutbox: On<"MESSAGE_POSTED">;
  readonly changeDraft: On<"DRAFT_CHANGED">;
  readonly storeClassifyResult: On<"DRAFT_CLASSIFIED">;
  readonly selectIntentCandidate: On<"INTENT_CANDIDATE_SELECTED">;
  readonly toggleIntentRail: On<"INTENT_RAIL_TOGGLED">;
  readonly queueDraftOffline: On<"DRAFT_SUBMITTED">;
  readonly postDraftOnline: On<"DRAFT_SUBMITTED">;
  readonly queueAnswerOffline: OnPromptTap;
  readonly postAnswerOnline: OnPromptTap;
  readonly selectPromptButton: OnPromptTap;
  readonly answerCardInput: On<"CARD_INPUT_SUBMITTED">;
  readonly markThreadCancelling: On<"CANCEL_THREAD">;
  readonly markFollowupCancelling: On<"CANCEL_FOLLOWUP">;
  readonly openThreadSheet: On<"THREAD_SHEET_OPENED">;
  readonly closeThreadSheet: On<"THREAD_SHEET_CLOSED">;
  readonly focusComposer: On<"COMPOSER_FOCUSED">;
  readonly blurComposer: On<"COMPOSER_BLURRED">;
  readonly openSidebar: On<"SIDEBAR_OPENED">;
  readonly closeSidebar: OnAny;
  readonly storeSidebarPanels: On<"SIDEBAR_PANELS_LOADED">;
  readonly queuePanelRowOffline: On<"SIDEBAR_PANEL_ROW_TAPPED">;
  readonly openApprovalsSheet: On<"APPROVALS_SHEET_OPENED">;
  readonly closeApprovalsSheet: On<"APPROVALS_SHEET_CLOSED">;
  readonly resizeApprovalsSheet: On<"APPROVALS_SHEET_RESIZED">;
  readonly storeApprovals: On<"APPROVALS_LOADED">;
  readonly markApprovalRuleRemoving: On<"APPROVAL_RULE_REMOVE_PRESSED">;
  readonly finishApprovalRuleRemoval: On<"APPROVAL_RULE_REMOVED">;
  readonly postPanelRowOnline: On<"SIDEBAR_PANEL_ROW_TAPPED">;
  readonly markVoiceAvailable: On<"VOICE_AVAILABLE">;
  readonly beginVoiceRecording: On<"VOICE_PRESSED">;
  readonly markVoiceRecording: On<"VOICE_STARTED">;
  readonly failVoiceStart: On<"VOICE_START_FAILED">;
  readonly tickVoice: (args: Args<InternalEvents["VOICE_TICK"]>) => AppContextPatch;
  readonly endVoiceRecording: OnAny;
  readonly addVoiceMessage: On<"VOICE_RECORDED">;
  readonly queueVoiceOffline: On<"VOICE_TRANSCRIBED">;
  readonly postVoiceOnline: On<"VOICE_TRANSCRIBED">;
  readonly failVoiceMessage: On<"VOICE_UPLOAD_FAILED">;
  readonly retryVoiceMessage: On<"VOICE_RETRIED">;
  readonly resizeThreadSheet: On<"THREAD_SHEET_RESIZED">;
  readonly changeThreadDraft: On<"THREAD_DRAFT_CHANGED">;
  readonly addPendingThreadMessage: On<"THREAD_DRAFT_SUBMITTED">;
  readonly toggleThreadToolCall: On<"THREAD_TOOL_CALL_TOGGLED">;
  readonly openAttachmentSheet: On<"ATTACHMENT_SHEET_OPENED">;
  readonly closeAttachmentSheet: On<"ATTACHMENT_SHEET_CLOSED">;
  readonly storeAttachment: On<"ATTACHMENT_FETCHED">;
  readonly storeAttachmentError: On<"ATTACHMENT_FETCH_FAILED">;
};

export type AppGuards = {
  readonly hasQueuedMessage: (args: Args<AppAnyEvent>) => boolean;
  readonly serverMoved: (args: Args<Events["SERVER_CHANGED"]>) => boolean;
  readonly postedIsInFlight: (args: Args<Events["MESSAGE_POSTED"]>) => boolean;
  readonly classifiedIsCurrentDraft: (
    args: Args<Events["DRAFT_CLASSIFIED"]>,
  ) => boolean;
  readonly needsOlderFromDatabase: (args: Args<AppAnyEvent>) => boolean;
  readonly draftNeedsClassifying: (args: Args<AppAnyEvent>) => boolean;
  readonly canSubmitDraft: (args: Args<AppAnyEvent>) => boolean;
  readonly canSubmitThreadDraft: (args: Args<AppAnyEvent>) => boolean;
  readonly tappedExactPrompt: (
    args: Args<Events["QUESTION_OPTION_TAPPED"]>,
  ) => boolean;
  readonly pressedOpenCard: (
    args: Args<Events["CARD_BUTTON_PRESSED"]>,
  ) => boolean;
  readonly pressedOpenLooseCard: (
    args: Args<Events["CARD_BUTTON_PRESSED"]>,
  ) => boolean;
  readonly pressedExactCard: (
    args: Args<Events["CARD_BUTTON_PRESSED"]>,
  ) => boolean;
  readonly submittedOpenInput: (
    args: Args<Events["CARD_INPUT_SUBMITTED"]>,
  ) => boolean;
  readonly canSendPanelRow: (
    args: Args<Events["SIDEBAR_PANEL_ROW_TAPPED"]>,
  ) => boolean;
  readonly approvalsSheetIsOpen: (args: Args<AppAnyEvent>) => boolean;
  readonly canRemoveApprovalRule: (
    args: Args<Events["APPROVAL_RULE_REMOVE_PRESSED"]>,
  ) => boolean;
  readonly canStartVoice: (args: Args<AppAnyEvent>) => boolean;
  readonly voiceIsStarting: (args: Args<Events["VOICE_STARTED"]>) => boolean;
  readonly voiceStartIsCurrent: (
    args: Args<Events["VOICE_START_FAILED"]>,
  ) => boolean;
  readonly voiceIsRecording: (args: Args<AppAnyEvent>) => boolean;
  readonly voiceIsActive: (args: Args<AppAnyEvent>) => boolean;
  readonly voiceIsLongEnough: (args: Args<Events["VOICE_RECORDED"]>) => boolean;
  readonly voiceMessageIsPending: (
    args: Args<Events["VOICE_TRANSCRIBED"]>,
  ) => boolean;
  readonly voiceMessageFailed: (args: Args<Events["VOICE_RETRIED"]>) => boolean;
};

export type AppInputs<A extends AppActorSources = AppActorSources> = {
  readonly serverEventsInput: (
    args: Args<AppAnyEvent>,
  ) => InputFrom<A["serverEvents"]>;
};

type Fx<E extends { readonly type: string }> = (
  args: EffectActionArgs<Context, E>,
) => Effect.Effect<void, never, any>;

export type AppEffects = {
  readonly loadMessages: Fx<AppAnyEvent>;
  readonly loadOlderMessages: Fx<AppAnyEvent>;
  readonly saveIncomingMessage: Fx<Events["MESSAGE_RECEIVED_FROM_SERVER"]>;
  readonly saveTouchedMessage: Fx<
    | Events["MESSAGE_ACTION_SELECTED"]
    | Events["CANCEL_PENDING_QUESTION"]
    | PromptAnswerEvent
  >;
  readonly watchInviteDeadlines: Fx<AppAnyEvent>;
  readonly postQueuedMessage: Fx<AppAnyEvent>;
  readonly postInFlightMessage: Fx<AppAnyEvent>;
  readonly postCancellation: Fx<Events["CANCEL_PENDING_QUESTION"]>;
  readonly postSelection: Fx<PromptAnswerEvent>;
  readonly postThreadCancel: Fx<Events["CANCEL_THREAD"]>;
  readonly postFollowupCancel: Fx<Events["CANCEL_FOLLOWUP"]>;
  readonly postThreadMessage: Fx<Events["THREAD_DRAFT_SUBMITTED"]>;
  readonly saveThreadCards: Fx<
    Events["THREAD_EVENT_RECEIVED"] | Events["THREAD_DRAFT_SUBMITTED"]
  >;
  readonly resetDatabase: Fx<Events["RESET_DATABASE"]>;
  readonly classifyDraft: Fx<AppAnyEvent>;
  readonly fetchAttachment: Fx<Events["ATTACHMENT_SHEET_OPENED"]>;
  readonly fetchSidebarPanels: Fx<Events["SIDEBAR_OPENED"]>;
  readonly fetchApprovals: Fx<AppAnyEvent>;
  readonly removeApprovalRule: Fx<Events["APPROVAL_RULE_REMOVE_PRESSED"]>;
  readonly chooseServer: Fx<AppAnyEvent>;
  readonly checkVoiceRecorder: Fx<AppAnyEvent>;
  readonly startRecorder: Fx<Events["VOICE_PRESSED"]>;
  readonly stopRecorder: Fx<AppAnyEvent>;
  readonly cancelRecorder: Fx<AppAnyEvent>;
  readonly uploadVoiceMessage: Fx<
    Events["VOICE_RECORDED"] | Events["VOICE_RETRIED"]
  >;
  readonly discardVoiceClip: Fx<
    Events["VOICE_RECORDED"] | Events["VOICE_TRANSCRIBED"]
  >;
};

export interface AppImplementation<
  A extends AppActorSources,
  X extends AppEffects,
> {
  readonly context: Context;
  readonly actors: A;
  readonly actions: AppActions;
  readonly guards: AppGuards;
  readonly inputs: AppInputs<A>;
  readonly effects: X;
}

export function createAppMachine<
  const A extends AppActorSources,
  const X extends AppEffects,
>(impl: AppImplementation<A, X>) {
  return createStatechartMachine<
    Context,
    Events,
    void,
    A,
    X,
    AppActions,
    AppGuards,
    AppInputs<A>
  >(appMachineSpec, impl, "packages/client/client-core/app/app.machine.ts");
}
