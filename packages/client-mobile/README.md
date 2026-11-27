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
  platform/                 the bridges to native: ios.kv, ios.sse, ios.push, ios.storage,
                            ios.schedules, ios.links, ios.runtime, ios.polyfills, ios.build-info
  testing/mount-scenario.ts installs a fake server behind the real runtime
  __tests__/                scenarios, journey model, chat flow, catch-up, the Swift generator
scripts/
  swift-gen.main.ts         `npm run gen:swift`: writes ios/LaikaIOS/Generated/
  swift-tokens.gen.ts       tokens.css → DesignTokens.swift
  swift-nodes.gen.ts        chat.ios-nodes.schema.ts → NativeViewNodes.swift
ios/
  project.yml               the XcodeGen spec
  Laika.xcconfig            bundle id, team and server (override in Laika.local.xcconfig)
  LaikaIOS/                 the Swift app: NativeViewBridge.swift (JavaScriptCore host + SwiftUI view),
                            SSEModule, PushModule, Signer, LogStore, LaikaConfig, …
  LaikaIOS/Generated/       DesignTokens.swift, NativeViewNodes.swift (generated, committed)
  WatchApp/                 the watchOS app, plain Swift (POST + poll through the iPhone, no JS)
```

## stack

- JS: `xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2` (state), `effect@4.1.0` (side effects), built with `vite@^6.4.3` and `typescript@~5.9.3`, tested with `vitest@^3.2.4`.
- Native: Swift, SwiftUI + UIKit, Apple's JavaScriptCore, [XcodeGen](https://github.com/yonaskolb/XcodeGen).
- No React here. `chat.ios-binding.ts` turns the view into `IosNativeNode` JSON, and `NativeViewBridge.swift` draws it.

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
With one server the apps behave as they always did. With more, they use the
highest-priority one that answers `/api/health`, look for a better one every
30 seconds while on a lower one, and choose again when the connection drops
or the app comes back to the foreground; the chat shows the server's node
name. The iPhone and macOS apps decide in JS (the server directory in
`@laika/client`) and share the choice with Swift through the KV store
(`laika.currentApiBase`, read by `LaikaConfig.apiBase`); the Watch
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

## tests

`src/__tests__/scenarios.test.tsx` runs the full iOS runtime against the shared `@laika/client/client-core/scenarios` fixtures (in-memory KV, scripted SSE, stubbed fetch). The suite also fails while a generated Swift file is stale.

```bash
npm test                     # in packages/client-mobile
npm run test:mobile          # from the repo root
```
