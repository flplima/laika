# @laika/client-mobile

The iPhone app. A Vite library build turns `src/mobile.main.ts` into one JavaScriptCore bundle, and a native SwiftUI + UIKit app (`LaikaIOS`) runs it and draws the shared chat view in SwiftUI. The state machine, the services and the view all come from [`@laika/client`](../client/README.md); this package adds the iOS platform seam, the Swift host and a small watchOS app. The macOS app ([`client-macos`](../client-macos/README.md)) compiles the same Swift and runs the same bundle.

Agent and contributor notes (shipping JS to the phone, the JS engine, the Simulator) are in [`AGENTS.md`](./AGENTS.md).

## structure

```
src/
  mobile.main.ts            bundle entry; ios.polyfills.ts must stay its first import
  mobile.app.ts             mounts the app in JavaScriptCore
  state/
    mobile-chat.platform.ts the platform seam: KV store, cursor, client id, the Effect Layer
  platform/                 the bridges to native: ios.kv, ios.sse, ios.push, ios.call-audio,
                            ios.storage, ios.schedules, ios.links, ios.runtime, ios.polyfills,
                            ios.build-info
  testing/mount-scenario.ts installs a fake server behind the real runtime
  __tests__/                scenarios, journey model, chat flow, catch-up, the Swift generator
scripts/
  swift-gen.main.ts         `npm run gen:swift`: writes ios/LaikaIOS/Generated/
  swift-tokens.gen.ts       tokens.css → DesignTokens.swift
  swift-nodes.gen.ts        chat.ios-nodes.schema.ts → NativeViewNodes.swift
  swift-categories.gen.ts   @laika/shared/push.categories → NotificationCategories.swift
ios/
  project.yml               the XcodeGen spec
  Laika.xcconfig            bundle id, team and server (override in Laika.local.xcconfig)
  LaikaIOS/                 the Swift app: NativeViewBridge.swift (JavaScriptCore host + SwiftUI view),
                            SSEModule, PushModule, CallModule, Signer, LogStore, LaikaConfig, …
  LaikaIOS/Generated/       DesignTokens.swift, NativeViewNodes.swift, NotificationCategories.swift
                            (generated, committed)
  WatchApp/                 the watchOS app, plain Swift (POST + poll through the iPhone, no JS)
```

## stack

- JS: `xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2` (state), `effect@4.1.0` (side effects), built with `vite@^6.4.3` and `typescript@~5.9.3`, tested with `vitest@^3.2.4`.
- Native: Swift, SwiftUI + UIKit, Apple's JavaScriptCore, [XcodeGen](https://github.com/yonaskolb/XcodeGen).
- No React here. `chat.ios-binding.ts` turns the view into `IosNativeNode` JSON, and `NativeViewBridge.swift` draws it. A new kind of card needs no Swift: it is the generic `Card` node, drawn by one `CardView` (see [`@laika/client`](../client/README.md#one-card-made-of-parts)). A node or card part this app does not know decodes as `.unknown` and draws nothing.

You need Xcode and `brew install xcodegen`.

## getting started

```bash
npm run build:mobile   # vite build of src/mobile.main.ts → dist/laika.ios.bundle.js
npm run ios:bundle     # refresh ios/LaikaIOS/laika.ios.bundle.js
bin/sim-build-ios      # generate LaikaIOS.xcodeproj and build for the iOS Simulator
npm run ios            # build, install and launch on the attached iPhone
```

## your bundle id, team and server

The apps read their identity and servers from build settings in
[`ios/Laika.xcconfig`](./ios/Laika.xcconfig). Its defaults build for the
Simulator against a local server (`http://localhost:3000/api`). For your own
build, put your values in `ios/Laika.local.xcconfig`, which is gitignored (a
symlink works) and overrides any line of the defaults:

```
LAIKA_BUNDLE_ID = com.you.laika      // Watch: <id>.watchkitapp, macOS: <id>.macos
LAIKA_TEAM_ID = ABCDE12345           // your Apple Developer Team ID
LAIKA_API_HOSTS = laika-a.example.ts.net,laika-b.example.ts.net:8450
LAIKA_AUTH_DOMAIN =                  // optional, see below
```

`LAIKA_API_HOSTS` is an ordered, comma-separated list of `host[:port]` (at
most three, priority first; an xcconfig cannot hold `//`, so no scheme). Each
becomes `https://<host>/api`, or `http://` for `localhost` and `127.0.0.1`.
The apps start from this list and, like the web client, ask those servers
for the others (`GET /api/servers`), keeping the list as the fallback. With
one server that names no others, the apps behave as they always did. With
more, they use the
highest-priority one that answers `/api/health`, look for a better one every
30 seconds while on a lower one, and choose again when the connection drops
or the app comes back to the foreground; the chat shows the server's node
name. The iPhone and macOS apps decide in JS (the server directory in
`@laika/client`) and share the choice with Swift through the KV store
(`laika.currentApiBase`, read by `LaikaConfig.apiBase`, which accepts it
when it is in the build-time list or in `laika.knownApiBases`, the list
the JS side knows now); the Watch
sends its calls through the iPhone (`WatchBridge.swift`), which makes them
against the server in use, so the Watch works on a private network only the
iPhone has joined. With the iPhone out of reach it tries the servers itself,
in priority order. The old single
`LAIKA_API_HOST` still works and wins while your local file sets it: delete
it to use the list.

Then regenerate the project (`npm run ios` does it). The iPhone, Watch and
macOS apps (`bin/macos-app` reads the same files) all follow. If you send
push notifications, set the server's `APNS_TOPIC` to the same bundle id.

`LAIKA_AUTH_DOMAIN` is for an auth proxy that accepts SSH-signed requests in
place of an interactive login. With it set, every request to that domain or a
subdomain carries `X-Signature-Timestamp` and `X-Signature`, an SSHSIG over
`"<host> <ts>"` in that namespace, signed by a key held in the Keychain
(`ios/LaikaIOS/Signer.swift`). The app logs the key's public half at launch,
for you to register with the proxy. Empty, the default: nothing is signed.

## voice calls

The iPhone and the Mac make the same calls as the web: the Call button, the
call screen (mode, time left, phase, the dot figure, Laika's lines rising,
Mute, More time, End, "Reconnecting…") and its pill when minimized, the
30-second reconnect, the call card afterwards, and Answer on an invitation
starting the call. `ios/LaikaIOS/CallScreenView.swift` draws the screen: a
full-screen cover on the iPhone, an overlay filling the window on the Mac. Its
figure (`TimelineView` + `Canvas`) mirrors
`@laika/client/view/call-figure.shapes.ts` and reads the voice levels straight
from `CallManager`, never through JS; with Reduce Motion it holds one still
shape per state. `CallManager` also tells JS when Laika's audio starts and
stops (`playback`), which is what makes the figure speak. The call machine, the view and the
session rules are shared ([`@laika/client`](../client/README.md#voice-calls));
this package adds the driver, `src/platform/ios.call-audio.ts`, over a native
module.

**`CallModule.swift`** (`CallManager`, compiled into both apps) owns the
call's WebSockets (`URLSessionWebSocketTask`, signed like native `fetch`), the
microphone and the speaker. Audio never crosses into JavaScript: microphone
audio goes up the newest socket as PCM16 mono 16 kHz while sending is on, and
the 24 kHz frames that come down play there. `AVAudioEngine` runs with voice
processing (echo cancellation) on; an `AVAudioConverter` resamples the
microphone, the engine's mixer resamples playback, and a flush drops what is
queued at once. On iOS the audio session is `playAndRecord` / `voiceChat`,
speaker by default, Bluetooth allowed; an interruption (a phone call) or a
route change restarts the engine, and the screen does not dim during a call.
The `audio` background mode keeps a call going with the screen locked, and the
call's sockets live on their own `URLSession`, so `SSEModule` closing its
streams in the background never touches them.

JS sees it as `NativeModules.Call`:

| Method | What it does |
| --- | --- |
| `open(socketId, url)` / `send(socketId, text)` / `close(socketId)` | a call socket; text frames only |
| `startAudio(done)` | asks for the microphone and starts the engine; `done(null)`, or `done(reason)` with a sentence the user can act on |
| `stopAudio()` | microphone off; what is queued still plays |
| `setSending(on)` / `setPlaying(on)` | microphone audio up the newest socket; its audio played or dropped |
| `flush()` / `whenIdle(then)` | drop queued sound; `then()` once nothing is left to play |
| `release()` | every socket, the engine and the audio session go |
| `addListener(fn)` / `removeListener(fn)` | `fn(socketId, kind, payload)`: `open`, `text`, `close`, and `audio-failed`, `network-back` with an empty id |

Where the module is missing (the tests, unless they pass a scripted
`CallAudio`), calls are unavailable: no Call button, and Answer on an
invitation says why.

### a prompt's notification

On the iPhone, a prompt's push can carry buttons: an invitation to a call has
**Answer**, **Later** (while a snooze is left) and **Not now**; an approval
has **Approve** and **Deny**. Which buttons a category has is written once,
in `PUSH_CATEGORIES` (`@laika/shared/push.categories`): the server names the
category and sends, in `data`, the message id, its node and its buttons
(`data.buttons`: each action paired with the prompt's button it answers).
`NotificationActions.swift` registers the categories from the generated
`Generated/NotificationCategories.swift` and hands each press to JS, where
`src/platform/ios.notification-actions.ts` decides:

- A **foreground** action (Answer) opens the app and, once the prompt is in
  the chat, answers it as a tap on the card does (for an invitation the call
  starts). On a cold start the press waits in Swift until the app has
  mounted. Already answered or missed: the app just opens on the chat.
- **Any other** action (Later, Not now, Approve, Deny) answers without
  opening the app: a `MessageActionSelectedEvent` with the prompt's button
  id and label, posted to the server it came from (the node in the push,
  when the app has seen that node; else the server in use). With the app not
  running, Swift evaluates the bundle headless (`__LAIKA_HEADLESS__`), asks
  `__laikaNotificationRequest` for the request and sends it signed. No
  action asks for the phone to be unlocked, an approval's included.
- A post that fails (no network, not 2xx) shows a local notification,
  "Couldn't send your answer", with the question; it opens the app on the
  chat, where the prompt is still open. The server keeps the first answer.

An invitation from an old server has no `data.buttons`, only its labels by
role (`data.callInvite`): those are posted, with the role as the button id.

**Adding a category**: add it to `PUSH_CATEGORIES`, run `npm run gen:swift`
and commit the generated file. No Swift is written by hand; an action id
means one button everywhere (the generator fails otherwise). A new button
role needs the prompt to have a button of that role, or the server sends
the notification without buttons.

**Withdrawn notifications.** When a prompt is answered elsewhere, the server
sends a background push (`content-available`) with `data.withdraw: <message
id>`; `AppDelegate` removes the delivered notifications of that message
(`DeliveredNotifications` in `PushModule.swift`: the notification's
identifier, which is the APNs collapse id, or its `data.messageId`). This
needs the `remote-notification` background mode (`Info.plist`), and no
entitlement beyond `aps-environment`. While the app runs, every prompt it
sees answered (after a catch-up too) goes the same way
(`__laikaWithdrawNotifications`).

**Presence.** The server pushes to a device only while that device has no
open `/api/events` stream. So the app closes its stream when it leaves the
screen (`APP_BACKGROUNDED`, the app machine's `backgrounded` state: no
stream, no retry timer) and opens it again only on `APP_FOREGROUNDED`. A
call keeps going in the background: its sockets are its own.

Tapping the notification's body opens the app on the chat. macOS has no push.

## links to the server

A link to one of the app's servers (the call card's "🔗 Transcript", a url
chip, a markdown link) opens inside the app, in the sheet a markdown
attachment uses, fetched with the signed native `fetch`: behind an auth proxy
the system browser would only get its login page. A call transcript reads as
turns, under its mode, date and length; markdown and text as they are; other
JSON pretty-printed. Links to other sites, and files that are not text (an
image, a PDF), open outside the app. Swift hands every tap to JS
(`openLink` in `chat.ios-runtime.ts`); the decision and the formatting are in
`@laika/client/client-core/server-link.ts`.

## tests

`src/__tests__/scenarios.test.tsx` runs the full iOS runtime against the shared `@laika/client/client-core/scenarios` fixtures (in-memory KV, scripted SSE, stubbed fetch). The suite also fails while a generated Swift file is stale.

```bash
npm test                     # in packages/client-mobile
npm run test:mobile          # from the repo root
```
