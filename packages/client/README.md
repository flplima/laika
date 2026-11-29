# @laika/client

What the web, iOS and macOS clients share and the server never imports: the app state machine, the Effect services that talk to the server, the chat view written once, the React glue and the design tokens. A client only adds its platform seam (which store, which SSE transport) and a renderer. Like `@laika/shared`, it is source-exported, so there is no build step. It depends on `@laika/shared`, never the other way round.

## structure

```
client-core/
  app-machine.ts            startAppHost: runs the app actor on a client's Layers
  app/                      the app machine: app.machine.ts, app.types.ts, app.actions.ts,
                            app.effects.ts, app.events.ts (Msg → event), app.selectors.ts
  app/__tests__/            golden tests that pin the machine step by step
  services/                 the Effect services: LocalDatabase, ServerEvents,
                            ServerDirectory (which server), clientLayer
  server-events.ts          the /api/events client: SSE stream and POSTs
  local-events.ts           app-internal events, never on the wire
  order-messages.ts, message.ts, markdown.ts, classify.ts
  thread-cards.ts, thread-followups.ts, thread-hashtags.ts
  scenarios.ts              a fake server as data, shared by the web and iOS tests
  journey/                  journey.machine.ts: a test model both clients walk
view/
  chat.model.ts             the view's Model and Message types
  chat.ui.ts                viewChat(model, ui), written once over the UiBuilder contract
  chat.react-binding.ts     UiBuilder → React elements (web)
  chat.ios-binding.ts       UiBuilder → IosNativeNode JSON (iOS and macOS)
  chat.ios-nodes.schema.ts  the node tree as an Effect Schema; the Swift types are generated from it
  chat.ios-runtime.ts       the host the iOS bundle runs in JavaScriptCore
react/
  app.hooks.ts              useAppModel, useChatView: a useSyncExternalStore over the host
design/
  tokens.css                colours and fonts as CSS custom properties
```

## stack

- `xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`: the app machine, built at runtime from a `StatechartSpec` (see [`@laika/shared`](../shared/README.md)).
- `effect@4.1.0`: every side effect, as services and Layers.
- `react@19.3.1`: only in `view/chat.react-binding.ts` and `react/`. No `react-dom` here: mounting is `client-web`'s job.
- Tests: vitest and Node's test runner (through tsx), `fast-check@4.9.0` for property tests, `@xstate/test@2.0.0-beta.1` for the journey model.

## xstate decides, effect does the I/O, the view only renders

The app machine (`client-core/app/`) is the only state runtime the web and iOS apps run. Every side effect is Effect. The view (`viewChat` in `view/chat.ui.ts`) is written once and only renders: React draws it on the web, and the iOS and macOS apps draw the same tree in SwiftUI through `chat.ios-binding.ts`.

- `startAppHost(layer)` (`client-core/app-machine.ts`) starts the actor on a client's Layers and gives a renderer the chat `Model` (`toChatModel(snapshot)`, `app/app.selectors.ts`) and a `send` for UI Msgs. The web hosts it in React (`react/app.hooks.ts`, mounted by `client-web/src/web.app.ts`), iOS in `view/chat.ios-runtime.ts`.
- The machine's states are the `Model`'s `ConnectionState`, and its context holds the rest of it, UI state included (draft, intent rail, sheets, thread cards).
- Every Msg the view emits is an event (`MESSAGE_EVENT_TYPES` and `messageToAppEvent` in `app/app.events.ts`, the one mapping both clients use). User input also shows in the same frame: `startAppHost` applies it with XState's pure `transition` until the actor has applied it itself.
- Every side effect is an effect in `app/app.effects.ts`. The timers are delayed sends in the spec (10 s connect timeout, 3 s reconnect, the 300 ms classify debounce), and foregrounding is a platform event (`APP_FOREGROUNDED`).
- Only the latest answer lands: a classify result counts only for the draft on screen (so a late one never brings the chip back after a send), and an attachment only for the newest fetch of the open sheet.
- Agent threads: `thread-cards.ts` folds the `Thread*Event`s into cards, each with its conversation for the sheet a card opens (`threadSheet` in the context: which thread, half or full height, its own draft, the tool calls opened). The sheet's composer posts a `ThreadMessageSentEvent` (`postThreadMessage`) under the id of the pending message it shows at once; the server's copy clears the pending mark. The fold drops a replayed event (by event id, step index and run number), clips tool args and results to 500 characters, keeps 60 entries per card and the conversation of the newest 20 cards only. A card also keeps the thread's follow-ups (`thread-followups.ts`): its status line says when the next one is, the sheet lists them with a ✕ (`postFollowupCancel`) and heads each message one sent with `⏰ check N · HH:MM`. Each card has a `#name` and a description; `thread-hashtags.ts` links the known names in chat bubbles (a `thread` markdown node, which the parser never makes itself) and completes one being typed in the composer. See [`agent-threads.md` §10](../server/docs/agent-threads.md#10-ui).

The services in `client-core/services/` carry no UI: `LocalDatabase` (`load`, `loadOlder`, `save`, `loadThreads`, `saveThreads`, `reset`; thread cards are stored through `ThreadCardSchema`, only by an adapter that keeps a cursor across restarts, so iOS and macOS but not the web), `ServerEvents` (the SSE stream as domain events, the posts (messages, cancellations, a thread's ✕, its sheet's messages and a follow-up's ✕), draft classification, attachment documents), and `clientLayer({ database, serverEvents })` that builds both.

## several servers

A client may hold an ordered list of up to three servers (priority order).
`ServerDirectory` (`client-core/services/server-directory.service.ts`, built
with `makeServerDirectory`) holds it and the current choice:

- it uses the highest-priority server that answers `GET <base>/health` within
  1.5 s, not the fastest; none answers, it keeps the current one;
- while on a lower-priority server it probes the better ones every 30 s and
  moves back; the app machine also asks it to choose again when the
  connection drops (entering `disconnected`) and on `APP_FOREGROUNDED`;
- it remembers each server's `node` name; with `discover` (the web client) it
  first adopts `GET <base>/servers` when that names two or more.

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

Several servers: `app/__tests__/server-directory.service.test.ts` (the
directory's choice, on a fake fetch and a TestClock),
`server-events.cursor.test.ts` (the per-server cursor and dedup) and
`app.server-switch.test.ts` (the machine's `SERVER_CHANGED`).
