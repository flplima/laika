# @laika/client

What the web, iOS and macOS clients share and the server never imports: the app and voice call state machines, the Effect services that talk to the server, the chat view written once, the React glue and the design tokens. A client only adds its platform seam (which store, which SSE transport) and a renderer. Like `@laika/shared`, it is source-exported, so there is no build step. It depends on `@laika/shared`, never the other way round.

## structure

```
client-core/
  app-machine.ts            startAppHost: runs the app actor on a client's Layers
  app/                      the app machine: app.machine.ts, app.types.ts, app.actions.ts,
                            app.effects.ts, app.events.ts (Msg → event), app.selectors.ts
  call-machine.ts           startCallHost: runs the call actor, beside the app actor
  call/                     the voice call machine: call.machine.ts, call.types.ts,
                            call.actions.ts, call.effects.ts, call.events.ts;
                            call-audio.fake.ts, a scripted call for tests
  app/__tests__/            golden tests that pin the machine step by step
  services/                 the Effect services: LocalDatabase, ServerEvents,
                            ServerDirectory (which server), clientLayer;
                            CallAudio and CallServer, callLayer
  server-events.ts          the /api/events client: SSE stream and POSTs
  local-events.ts           app-internal events, never on the wire
  order-messages.ts, message.ts, markdown.ts, classify.ts
  thread-cards.ts, thread-followups.ts, thread-hashtags.ts
  thread-sidebar.ts         the threads drawer: the cards by group, with a dot and a line
  call-card.ts              the call_ended event → its card in the chat
  message-prompt.ts         a stored message's prompt and answer, and which prompt is active
  call-invite.ts            an invitation to a call: its state, the tap that answers it
  scenarios.ts              a fake server as data, shared by the web and iOS tests
  journey/                  journey.machine.ts: a test model both clients walk
view/
  chat.model.ts             the view's Model and Message types
  chat.ui.ts                viewChat(model, ui), written once over the UiBuilder contract
  call.model.ts, call.ui.ts viewCall(model, ui): the Call button (a fab), the call screen, its pill
  call-figure.shapes.ts     the call screen's dot figure as pure maths (Swift mirrors it)
  call.react-binding.ts, call.ios-binding.ts   the call screen and pill per renderer
  chat.react-binding.ts     UiBuilder → React elements (web)
  chat.ios-binding.ts       UiBuilder → IosNativeNode JSON (iOS and macOS)
  chat.ios-nodes.schema.ts  the node tree as an Effect Schema; the Swift types are generated from it
  chat.ios-runtime.ts       the host the iOS bundle runs in JavaScriptCore
react/
  app.hooks.ts              useAppModel, useChatView, useCallView: a useSyncExternalStore over a host
  call-figure.canvas.ts     the dot figure on a canvas, redrawn each animation frame
design/
  tokens.css                colours and fonts as CSS custom properties
```

## stack

- `xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`: the app machine, built at runtime from a `StatechartSpec` (see [`@laika/shared`](../shared/README.md)).
- `effect@4.1.0`: every side effect, as services and Layers.
- `react@19.3.1`: only in `view/chat.react-binding.ts` and `react/`. No `react-dom` here: mounting is `client-web`'s job.
- Tests: vitest and Node's test runner (through tsx), `fast-check@4.9.0` for property tests, `@xstate/test@2.0.0-beta.1` for the journey model.

## xstate decides, effect does the I/O, the view only renders

The app machine (`client-core/app/`) is the state runtime of the chat; every client also runs the [call machine](#voice-calls) beside it. Every side effect is Effect. The view (`viewChat` in `view/chat.ui.ts`) is written once and only renders: React draws it on the web, and the iOS and macOS apps draw the same tree in SwiftUI through `chat.ios-binding.ts`.

- `startAppHost(layer)` (`client-core/app-machine.ts`) starts the actor on a client's Layers and gives a renderer the chat `Model` (`toChatModel(snapshot)`, `app/app.selectors.ts`) and a `send` for UI Msgs. The web hosts it in React (`react/app.hooks.ts`, mounted by `client-web/src/web.app.ts`), iOS in `view/chat.ios-runtime.ts`.
- The machine's states are the `Model`'s `ConnectionState`, and its context holds the rest of it, UI state included (draft, intent rail, sheets, thread cards).
- Every Msg the view emits is an event (`MESSAGE_EVENT_TYPES` and `messageToAppEvent` in `app/app.events.ts`, the one mapping both clients use). User input also shows in the same frame: `startAppHost` applies it with XState's pure `transition` until the actor has applied it itself.
- Every side effect is an effect in `app/app.effects.ts`. The timers are delayed sends in the spec (10 s connect timeout, 3 s reconnect, the 300 ms classify debounce), and foregrounding is a platform event (`APP_FOREGROUNDED`).
- Only the latest answer lands: a classify result counts only for the draft on screen (so a late one never brings the chip back after a send), and an attachment only for the newest fetch of the open sheet.
- Agent threads: `thread-cards.ts` folds the `Thread*Event`s into cards, each with its conversation for the sheet a card opens (`threadSheet` in the context: which thread, half or full height, its own draft, the tool calls opened). The sheet's composer posts a `ThreadMessageSentEvent` (`postThreadMessage`) under the id of the pending message it shows at once; the server's copy clears the pending mark. The fold drops a replayed event (by event id, step index and run number), clips tool args and results to 500 characters, keeps 60 entries per card and the conversation of the newest 20 cards only. A card also keeps the thread's follow-ups (`thread-followups.ts`): its status line says when the next one is, the sheet lists them with a ✕ (`postFollowupCancel`) and heads each message one sent with `⏰ check N · HH:MM`. A thread whose run asked the user (`ThreadInputRequestedEvent`, applied only to the running card's own run) is `needs_input` until a `ThreadResumedEvent` (back to `running`) or a cancel: meanwhile the card keeps `question` (the request, the card the user answers, the question), is never pruned, says `❓ needs your answer` and keeps its ✕; a restart does not interrupt it. Its sheet shows the question (a `question` entry, kept after the answer) and, while it waits, how to answer; a message typed there answers it (`Type an answer…`), and the server closes the card itself. A tap on the thread's card or its drawer row opens that sheet. A thread whose run ended to wait for a background job (`ThreadJobAwaitedEvent`, with the job's `title` and its `line` so far) stays `running` (the user has nothing to do, so it is not in Needs you, is never pruned and keeps its ✕, which also kills the job) with a `job` on the card (`{ id, title, line }`): the card and the sheet's working line say `⏳ <title> · <last line>`, a `ThreadJobProgressEvent` for that job replaces the line (one line, at most 200 chars, at most one per 10 s from the server), and the `ThreadResumedEvent` the job's end starts, an end or a cancel drop it. Those two job events reach the apps (`THREAD_APP_JOB_EVENT_TYPES`); the job's start and end (paths, output) never do. A job's end message is no reply in the card's count. Each card has a `#name` and a description; `thread-hashtags.ts` links the known names in chat bubbles (a `thread` markdown node, which the parser never makes itself) and completes one being typed in the composer. See [`agent-threads.md` §10](../server/docs/agent-threads.md#10-ui).

The chrome around the chat is app-machine state too, so the three clients follow one rule:

- **Words fade in** (`streaming`, `reveal`; `client-core/reveal.ts`): a message from Laika that arrives live is drawn word by word, each fading in a moment after the one before (`BubbleProps.reveal`, in words: `settled` were on screen before the bubble was drawn, `from` have started). History, a replayed message and the user's own are drawn at once. While a model writes the answer, the server broadcasts its text so far (`MessageStreamEvent` → `AI_STREAMING`): `streaming` holds it and how much of it the draft before had, and `viewChat` draws it as one more bubble (`STREAMING_BUBBLE_ID`) in place of the status line. The message that ends it takes its place and goes on from the text the draft had shown (`revealFromDraft`); the draft stays until that message is on screen, and goes with the status when nothing replaces it. Only the newest such message is marked. The fade itself is the renderer's: CSS on the web (`.reveal-word`, a delay per word from `revealDelayMs`), a clock per bubble in Swift (`RevealClock`, the same numbers).
- **The composer's focus** (`composerFocused`): the platform reports it (`FocusedComposer`, `BlurredComposer`); the composer never takes it on open. Focused, it takes the whole width, still one line high (it grows only with its text), and the Call button beside it hides (so does it while a voice message records). The send button is inside the field only while there is text; the empty field has a microphone slot (`ComposerProps.voice`), drawn only when set.
- **The threads drawer** (`sidebarOpen`, `OpenedSidebar` / `ClosedSidebar`): the round menu button floating at the top left, over the transcript, opens it (on the iPhone, a swipe from the left edge too); it stays up while the composer has the focus, since it no longer shares the dock row. `thread-sidebar.ts` groups the cards: Needs you (a thread that waits for the user's answer, first), Active (running, stopping, a live call), Waiting (started for later), Ended, each newest first, with a dot and one line (orange for a live call and for Needs you). A row opens its thread's sheet, which closes the drawer, except the live call's on the client in it while minimized: that row closes the drawer and sends the call actor `RestoredCall` (`CallChrome.restore`, the row's `onSelectCall`; on iOS one handler carries both, so the re-render after the first can't stale the second); the "Laika" row, the scrim and Escape close it. The menu button has a dot while a thread is active.
- **Plugin panels in the drawer** (`sidebarPanels`): each opening of the drawer runs `fetchSidebarPanels` (`ServerEvents.fetchSidebarPanels`, `GET <base>/sidebar`, `SidebarPanelsResponse` from `@laika/shared/sidebar`; an error, a 404 from an older server or a malformed panel is no panels, silently) and `SIDEBAR_PANELS_LOADED` stores the newest answer. The last panels stay on screen while the next ones load; a move to another server and a reset clear them. `viewChat` draws one section per panel after the thread groups (an empty panel draws none), its rows as drawer rows; a `waiting` dot is the orange `call` dot. A row with `send` emits `TappedSidebarPanelRow`, which closes the drawer and sends the text as the user's message (like a typed one, with no intent, never while a secret is asked for, and the draft on screen stays); a row without it is only read (`onSelect: null`, not a button).
- **The Add button** (`ComposerProps.addButton`): a + inside the composer's field, at its start, as the microphone is at its end; only a recording voice message takes its place. It emits `PressedAdd`, which the machine accepts and ignores; later it will attach files. The field and the Call button beside it are as high as a native text field: 40 px on the web, 44 pt on the iPhone, 38 pt on the Mac (`DockMetrics` in Swift).

The services in `client-core/services/` carry no UI: `LocalDatabase` (`load`, `loadOlder`, `save`, `loadThreads`, `saveThreads`, `reset`; thread cards are stored through `ThreadCardSchema`, only by an adapter that keeps a cursor across restarts, so iOS and macOS but not the web), `ServerEvents` (the SSE stream as domain events, the posts (messages, cancellations, a thread's ✕, its sheet's messages and a follow-up's ✕), draft classification, attachment documents, the drawer's plugin panels), and `clientLayer({ database, serverEvents })` that builds both.

## voice calls

A live voice call has its own machine (`client-core/call/`) and its own host
(`startCallHost`, `client-core/call-machine.ts`). It is not a region of the
app machine, for two reasons: a call lives on its own socket, on the server
where it started, while the app machine reconnects, resets and moves between
servers; and the app machine's golden file stays about the chat. These two are
the clients' only state runtimes.

```
idle → inCall { connecting → live ⇄ reconnecting, live → ending } → idle
          └─ no microphone, no server, gave up, gone → failed → (dismissed) idle
```

- **`CallAudio` owns the socket and the sound**
  (`services/call-audio.service.ts`; the protocol is `@laika/shared/call`).
  `inCall` invokes `start(base, mode)`, a stream of the server's text frames;
  audio samples never reach the machine or the view. Leaving `inCall` by any
  path closes the stream, and that releases the microphone. The stream ends
  only once the last audio has played, which is what `ending` waits for (12 s
  at most).
- **The session rules are written once** (`services/call-session.ts`):
  `callAudioOver(platform)` builds the `CallAudio` from a platform's
  `CallDriver`, its sockets, microphone and speaker. The session decides what
  goes on the socket and when, takes dropped calls back, and tells the driver
  whether microphone audio goes up (`setSending`), whether received audio
  plays (`setPlaying`) and when to drop what is queued (`flushPlayback`).
  Samples stay in the driver. The browser's driver is
  `client-web/src/call/web-call-audio.layer.ts`; the native apps' is
  `client-mobile/src/platform/ios.call-audio.ts`, over Swift's `CallModule`.
- **A dropped socket is taken back.** `CallAudio` streams `reconnecting`, then
  opens new sockets whose first frame is `resume`: after 0.5 s, 1 s, 2 s, then
  every 2 s, and at once when the network returns. `resumed` puts the call back
  to `live`. An `ended` in answer means the call is gone (`failed`, with the
  server's `message`), and after `CALL_RESUME_GRACE_SEC` it gives up. The
  microphone stays on but sends nothing meanwhile. End while reconnecting just
  leaves: there is no socket to tell the server on.
- **The resume token stays in `CallAudio`.** `frameToCallEvent` drops it, so it
  is never in the machine, the view model or a recording.
- **The server owns the clock.** `remainingSec` is the last `timer` (or
  `resumed`) frame's; the client never counts, so it stands still while
  reconnecting. The bar shows the phase by its title in `mode.phases`.
- **`unlock()` runs inside the tap.** The actor takes its events after the
  tap is over, too late for a browser to allow sound, so `CallHost.send` calls
  it when the Msg is about to start a call.
- **The modes** (`CallServer`, `GET <base>/call/modes`) load each time the chat
  connects (`refreshModesOnConnect`). No modes, or an `available: false`
  audio, and there is no Call button. A host where the native call module is
  missing (the mobile tests, unless they pass a fake) uses
  `unavailableCallAudio`, and the iOS runtime then starts no call host.
- **A call has its own screen** (`viewCall` in `view/call.ui.ts`, over a
  `CallUiBuilder`: the chat's builder plus `callScreen` and `callPill`).
  While a call is on it covers the chat: the title, time left (a warning under
  90 s), phase and 🔖 on top, the dot figure in the middle, Laika's lines
  rising and fading before the figure, then Mute, More time and End. The
  chevron minimizes it (`minimized`, call-machine state) to a pill above the
  composer, which opens it again; a new call and a failure always show it.
  The Call button is a `fab`, a round floating button with a phone above
  the composer at the right (one mode: the tap starts it; several: it opens
  the choice); it hides while a call is not idle, while the composer has the
  focus and while a question's options are up. The choice of mode keeps the
  chat's node kinds.
  `viewChat` takes the result as a third argument and places it: the button
  over the transcript, the choice of mode and the pill above the footer, the screen
  over everything. The iOS binding puts them on the `Screen` node
  (`callButton`; `callBar` holds the choice, a `CallPill` and a `CallScreen`)
  and registers their taps in the same handler table, marked for the call
  actor (`dispatchCallTap`); `extractIosScreenText` and
  `findIosTapHandlerByLabel` (so `bin/macos-ctl`) read and tap them like the
  rest.
- **The voice is state, the level is not.** `voice` is `thinking` while a
  tool runs, `speaking` while Laika's audio plays (the driver's `playback`
  signal, passed on by the session as a `playback` frame once it has stopped
  for 300 ms), `listening` otherwise. The figure follows it: a loose ring,
  fast shapes, a tight spiral, and a dim cloud while not live. How loud each
  side is (`CallHost.levels()`) is read by the figure every frame and never
  goes through the machine. The screen's lines (`lines`) are only Laika's
  turns and its tools (`todoist · done ✓`), the newest 6.
- **A finished call is a chat message.** `call-card.ts` turns the `call_ended`
  event into a message of type `call`: markdown for the title, the time, an
  unusual reason and the bookmarks, and a link chip for the transcript. So it
  belongs to the app machine, is stored and replayed like any message, and iOS
  and macOS draw it as a bubble with no Swift change.
- **A question is a prompt.** What an assistant message asks is one typed
  `MessagePrompt` (`@laika/shared/message.prompt`: buttons `{ id, label,
role? }` and the rules its answer follows). `ServerEvents` keeps in the
  message's metadata what `promptOf` needs (`actions`, `prompt`,
  `callInvite`, `answerTimeoutMs`) beside its answer (`answered`,
  `selected`), and `messagePromptOf(message)` (`message-prompt.ts`) reads
  it back: the prompt, whether it is answered and with which button, its
  deadline. A message from an old server or an old log has no `prompt`: it
  is derived from `callInvite` or `actions`. Nothing else parses a
  question's metadata.
- **One rule for which prompt is active.** `activePromptOf(ordered,
serverInitializedAt)`: the newest unanswered prompt that
  `capturesComposer`, asked in this session unless it is
  `answerableAfterReload`. `computeComposerMode` (the machine's
  `AnsweringQuestion`) and the view's `findActiveQuestion` both read it.
- **An answer follows the prompt's `match`.** A button of a `loose` prompt
  (a question) is posted as its label, a user message whose `causationId` is
  the question's id, so the server answers the question tapped. A button of
  an `exact` prompt (an invitation) is answered by name: the machine marks
  it answered and posts `MessageActionSelectedEvent { messageId, selected,
buttonId }` (`postSelection`), and no message goes with it. Offline, an
  exact answer is queued as its label, like a loose one. The iPhone's
  notification buttons post the same event, with `buttonId` `answer`,
  `snooze` or `decline`.
- **An invitation is a question that can start a call.** An assistant message
  with `callInvite` (`@laika/shared/call`) carries it in its metadata beside
  its `actions`; its prompt's buttons have the roles `answer`, `snooze` (when
  there is one) and `decline`, and every call-specific step reads the role,
  never the label. `call-invite.ts` reads it; `viewChat` draws it as a bubble
  (📞, the mode's title, the text, then how it ended: answered, snoozed,
  declined or missed) and titles the options bar with it. The server handles
  snooze, decline and expiry.
- **Answer starts the call at the host seam.** `linkCallInvites(app, call)`
  wraps the app host: a tap on the button of an open invitation whose role
  is `answer` goes to the app actor as any answer (posted by name) and, in the same
  tap, to the call actor as `AnsweredCallInvite` (`INVITE_ANSWERED`). That
  starts a call in the invitation's mode by id, even one the modes list
  lacks (a failure is the usual `failed`); in a call it does nothing. Only
  a tap does this: a replayed invitation never starts a call.
- **An invitation from history stays answerable while it is open.** The app
  is usually opened from the push of one, so unlike other questions
  (its prompt is `answerableAfterReload`) it is
  not cut off at the session's first catch-up: the newest open invitation
  owns the options bar, replayed or not. It is open until an answer event
  for it or its deadline: its time plus `answerTimeoutMs` (60 min without
  one). `watchInviteDeadlines` (an effect, on the app's Effect `Clock`)
  sends `CALL_INVITES_DUE` once one passes, and `expireInvites` marks it
  missed. A replay can bring an invitation and its answer back to back,
  the answer arriving before the invitation is stored; `ServerEvents` then
  sends the invitation again, answered, so the answer is not lost.
- **Where there are no calls** (no call module, or an insecure page), `viewChat` has
  no `call` chrome, so Answer sends `TappedUnavailableCall` instead: nothing
  goes to the server, the invitation stays open (snooze and decline work),
  and the card says `Calls aren't available on this device yet.`

## one card made of parts

`UiBuilder.card` (`view/chat.ui.ts`) is the one card every client draws
with one view: React on the web (`card` in `chat.react-binding.ts`, styled
in `client-web/src/index.css`), the `Card` node on iOS and macOS
(`chat.ios-binding.ts`, drawn by `CardView` in `NativeViewBridge.swift`).
**A new card needs no Swift**: it is a new use of `CardProps` in `viewChat`.

- **The props**: `id` (stable, its React key and SwiftUI identity), `tone`
  (`neutral`, `info`, `success`, `warning`, `danger`: the edge and icon
  colour, from `design/tokens.css`), `icon`, `title`, `subtitle`, `status`
  (a short line: `Answered: Yes`), `body`, `buttons` (`{ id, label, style:
primary | secondary | destructive, disabled, onPress }`), an optional
  one-line `input` (`{ placeholder, submitLabel, onSubmit(text) }`) and
  `busy` (a spinner; buttons and input disabled).
- **The body is parts** (`CardBodyPart`): `text` (markdown, drawn like a
  bubble's), `code` (monospaced, `language`, clipped to `maxLines`), `diff`
  (a unified diff, `+` lines green and `-` lines red) and `keyValue` (rows of
  a muted key and a value). A binding skips a kind it does not know: the web
  draws nothing for it, and Swift decodes it as `NativeCardBodyPart.unknown`.
- **Two Msgs**: `PressedCardButton { cardId, buttonId }` and
  `SubmittedCardInput { cardId, text }`. The input's text while it is typed
  lives in the field itself (the DOM input, the SwiftUI `TextField`); only
  the submit is a Msg.
- **A message can describe its card.** An assistant message whose prompt
  leaves the message field alone may carry `metadata.card`
  (`@laika/shared/message.card`: `title`, `icon`, `subtitle`, `tone`,
  `body` parts); `promptCardOf` draws it, and without a `body` the message's
  `content` is the body. A server-side feature (an approval, say) therefore
  needs no client code. `CardTone` and `CardBodyPart` are the shared
  `MessageCardTone` and `MessageCardPart`. Button styles come from roles
  (`approve`/`answer` primary, `deny`/`decline`… secondary), a card answered
  with `approve` or `deny` says `Approved` / `Denied`, and while the app is
  offline the buttons of an `exact` prompt are disabled (the server counts
  such an answer only as a button id), so nothing is queued as its label.
- **Add a part, not a node.** Something new inside a card (a progress bar,
  a list of files) is a new `CardBodyPart` kind, and an old app skips it.
  A new node type is for what is not a card at all: chrome, a sheet, a new
  place on the screen. A node an app does not know decodes as
  `IosNativeNode.unknown` and draws nothing, so an old app on a new bundle
  keeps rendering the rest of the screen (`swiftEnum: { unknownCase }` in
  `chat.ios-nodes.schema.ts`).
- **Its first user: a prompt that leaves the message field alone.** A
  message whose prompt has `capturesComposer: false` is drawn as a card at
  its place in the transcript, not as a bubble (`promptCardOf`): the
  message's content as `text` (the content stays the readable fallback),
  the prompt's buttons while it is open (`isPromptOpen`, the rule
  `activePromptOf` reads too; the first button `primary` unless its role
  declines), then `Answered: <label>` or `No answer`. A prompt that
  captures the composer keeps the options bar.
- **The machine answers it as the options bar would.** `CARD_BUTTON_PRESSED`
  resolves the button by id (`promptTapOf`) and runs the options bar's own
  actions and effects: an exact prompt is answered by name
  (`selectPromptButton` + `postSelection`, with the `buttonId`), a loose one
  posts the label caused by the message (`postAnswerOnline`), offline it is
  queued (`queueAnswerOffline`). A press for a card that is no open prompt,
  or a button it lacks, is ignored.
- **A card with a text field.** A prompt with `input: { placeholder }`
  (possibly no buttons: `messagePromptOf` takes one with a field alone)
  gets `CardProps.input` (submit label `Send`). Its Msg
  `SubmittedCardInput { cardId, text }` (`CARD_INPUT_SUBMITTED`) is
  answered by name, only while connected (`submittedOpenInput`: the prompt
  is open, takes text, and the text is not blank): `answerCardInput` marks
  it answered (`selected: null`, `answeredText`), and `postSelection` posts
  `MessageActionSelectedEvent { messageId, selected: null, text }`, no
  `buttonId` and no message. Offline it is ignored and the field disabled
  (`CardInputProps.disabled`, `NativeCardInput.disabled`): the server
  takes a typed answer only as text on the prompt, so nothing is queued.
  The card then says `Answered: <text>` (one line, 80 characters).
  `ServerEvents` keeps the `text` of an answer from the stream (the
  server's own, when the answer came from a thread's sheet) as the
  message's `answeredText`, in a replay too.
- **A thread's question** is such a card, described by the message
  (`metadata.card`: `#name`, 🧵, `needs your answer`, the question), its
  options as buttons and always a field. See [the server's contract with
  the apps](../server/README.md#thread-questions-the-contract-with-the-apps).
- **On the server** the prompt is an open question like any other: the
  gate does not read `capturesComposer`. A loose prompt takes the next
  typed message as its answer (or closes on it), so a card that should not
  swallow typed chat asks with an `exact` prompt and
  `closedByOtherMessages: false`.

## the Approvals screen

A tool with `policy: "ask"` sends a card with Approve, Deny and Always allow
(button ids `approve`, `deny`, `always`; an `always-ask` tool has no third
one). Answered with Always allow, the card says "Approved, and always
allowed from now on". The lock-screen notification keeps Approve and Deny.

The drawer's last section, **Settings**, has one row, **Approvals**: its
detail is how many rules hold (`1 always allowed`, `nothing always
allowed`, or `rules and history` before the first answer). It opens a sheet
drawn with the thread sheet (`UiBuilder.threadSheet` with `icon: "🔐"` and
`composer: false`; on iOS and macOS the `ThreadSheet` node's `icon` and
`hasComposer`), so there is no third kind of overlay. Its items are existing
nodes: `threadNote`s for the two headings and the empty states, and one
`card` per row.

- **Always allowed**: each rule as a card (title, plugin, `always allowed
since <date>`) with a destructive **Remove**. None: "Nothing is always
  allowed".
- **History**: the action log, newest first, the last 50: title, plugin,
  outcome (`approved`, `denied`, `expired`, `ran under a rule`, `failed`,
  `unknown`, or `waiting`) with when, and the args as the approval card
  showed them, as `keyValue` rows clipped to 80 characters and 6 rows
  (`@laika/shared/approvals`). A row does not scroll the chat to its card:
  the view has no scroll-to-message yet.

**State and data.** `approvals` (the last answer) and `approvalsSheet`
(`detent`, `status`, the rules being removed) are app machine context. The
data comes over HTTP only (`ServerEvents.fetchApprovals`: `GET
/api/actions/rules` and `GET /api/actions?limit=50`; null on any failure,
an older server's 404 included): when the drawer opens, when the sheet
opens, after a Remove, and whenever an action or rule event passes on the
stream while the sheet is open (`APPROVALS_CHANGED`, from
`APPROVAL_STREAM_EVENT_TYPES`: the events carry no args, they only say
"ask again"). Only the newest answer lands. A failure keeps the last data
and the sheet says it failed. Remove (`PressedRemoveApprovalRule`) sends
`DELETE /api/actions/rules/:ruleId` once and takes the row off when it went.

## several servers

A client may hold an ordered list of up to three servers (priority order).
`ServerDirectory` (`client-core/services/server-directory.service.ts`, built
with `makeServerDirectory`) holds it and the current choice:

- it uses the highest-priority server that answers `GET <base>/health` within
  1.5 s, not the fastest; none answers, it keeps the current one;
- while on a lower-priority server it probes the better ones every 30 s and
  moves back; the app machine also asks it to choose again when the
  connection drops (entering `disconnected`) and on `APP_FOREGROUNDED`;
- it remembers each server's `node` name; with `discover` it first adopts
  `GET <base>/servers` when that names two or more. The web client asks the
  server it was served by; the native apps (`keepGiven`) ask their
  build-time servers in turn and keep them after the discovered ones, as
  the fallback.

The machine invokes it at the root (`serverDirectory`) and gets each change
as `SERVER_CHANGED`. A move to another server drops the stream and goes
straight back through `connectingToLocalDatabase` (from `online` or
`disconnected`, no `RECONNECT_DELAY` wait); any change stores `serverNode`,
which the view shows only with two or more servers. A platform reads the
choice synchronously (`snapshot()`) in its `ServerEventsDeps.apiBaseUrl`
getter, and gives `currentNode()`. The directory is optional: without one
(the golden tests' fakes, or one server) nothing probes and the client
behaves as it did with a single server.

Events carry `origin` and `seq` (both optional, so an old server still
works). Beside the id cursor, `ServerEvents` keeps a `{ node → seq }` cursor
(`ServerEventsDeps.seqCursor`; iOS persists it in KV, the web keeps it in
memory) and connects with `?node=<node>&after=<seq>` when it knows one, plus
`since` as the fallback. After a switch, a connection to a server it has no
`seq` for rewinds `since` by 10 minutes (late-replicated events carry older
ids), and drops every event id it already delivered.

## swift is generated from here

`design/tokens.css` and `view/chat.ios-nodes.schema.ts` are the sources of the two generated Swift files in `packages/client-mobile/ios/LaikaIOS/Generated/` (`DesignTokens.swift`, `NativeViewNodes.swift`). Change them here, then run `npm run gen:swift`. See [`client-mobile/AGENTS.md`](../client-mobile/AGENTS.md#generated-swift).

## tests

```sh
npm run test:client   # from the repo root
```

`app/__tests__/app.golden.test.ts` drives the actor on fake services and fails at the first step where its `Model` (or what it did to the fakes) differs from `app.golden.json`. That file was recorded from the MVU `update` this machine replaced. It covers every scenario in `client-core/scenarios.ts`, the flows of the old web and mobile tests, and a fast-check property over random sequences (fixed seed). After an intended behaviour change, re-record and review the diff:

```sh
GOLDEN_UPDATE=1 npx vitest run packages/client/client-core/app/__tests__/app.golden.test.ts
```

`app/__tests__/app.oddities.test.ts` pins five oddities the old `update` had, fixed on purpose.

The voice call: `call/call.actions.test.ts` (pure logic) and
`call/call.statechart.test.ts` (the machine on its real host, every way in and
out, the voice and minimize, over `makeFakeCallAudio`);
`call/call-screen.view.test.ts` (screen, pill or nothing per status) and
`call/call-figure.shapes.test.ts` (the figure's maths). The session (reconnect, grace, drain) is
tested through both drivers: `client-web/src/__tests__/web-call-audio.layer.test.ts`
on fake Web Audio and sockets, `client-mobile/src/__tests__/call.platform.test.ts`
on a fake native module; `client-mobile/src/__tests__/call.app.test.tsx` runs
a call through the iOS runtime and its node tree. The card in
`call-card.test.ts` and the `call-ended` scenario. Invitations:
`message-prompt.test.ts` (the active prompt), `app/__tests__/app.prompt.test.ts`
(an answer by name or by label), `call-invite.test.ts` (the outcome, the tap, the seam), the `call-invite`
scenario, `client-web/src/__tests__/call.view.test.tsx`, the mobile
`call.app.test.tsx` (Answer starts the call) and `scenarios.test.tsx` (no
calls on the device: Answer says why).

The card: `view/chat.ui.test.ts` (open, answered and closed prompts, and
the options bar for one that captures the composer), `app/__tests__/app.prompt.test.ts`
(a card's press, exact and loose, ignored when unknown or answered), a
golden flow, `client-web/src/__tests__/card.view.test.tsx` and
`client-mobile/src/__tests__/card.app.test.ts`. A thread's question:
`chat.ui.test.ts` (a field alone, buttons and a field, answered by text,
offline; the drawer's Needs you, the waiting card and its sheet),
`app.prompt.test.ts` (a typed answer online, offline, empty, already
answered, and one from the sheet), `message-prompt.test.ts`,
`thread-cards.test.ts` and `thread-sidebar.test.ts` (`needs_input`), and
the scenarios `client-web/src/__tests__/thread-question.view.test.tsx` and
`client-mobile/src/__tests__/thread-question.app.test.ts`.

Several servers: `app/__tests__/server-directory.service.test.ts` (the
directory's choice, on a fake fetch and a TestClock),
`server-events.cursor.test.ts` (the per-server cursor and dedup) and
`app.server-switch.test.ts` (the machine's `SERVER_CHANGED`).
