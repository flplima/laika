# @laika/client-macos

The desktop app: a native SwiftUI macOS app that compiles the iOS app's Swift straight from `packages/client-mobile/ios/LaikaIOS` and runs the same `laika.ios.bundle.js` in JavaScriptCore. It is not a web view. Closing the window hides it instead of quitting, so the XState app machine and the `/api/events` stream stay alive in the background, one click away in the Dock. The pin button at the top right of the window (or Window → `Keep on Top`, ⌥⌘T) keeps it above other windows, and the choice is remembered across launches.

## structure

| Path                                    | What it is                                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `Sources/main.swift`                    | Entry point (`NSApplication` setup without a nib)                                               |
| `Sources/AppDelegate.swift`             | Lifecycle, main menu, log copy actions, key provisioning                                        |
| `Sources/BrowserWindowController.swift` | `NSWindow` hosting `NativeChatViewController` (`NSHostingController<NativeChatView>`)           |
| `Sources/DebugControl.swift`            | Development control from a shell (`bin/macos-ctl`), on only with `LAIKA_DEBUG_CONTROL=1`        |
| `Resources/Info.plist`                  | Template `bin/macos-app` stamps with the version, git commit, bundle id, server and auth domain |

Everything else comes from the iOS app: `NativeChatView`, `NativeChatRuntime`, `IosNativeNode`, `SSEModule`, `CallModule` (voice calls), `Signer`, `LogStore`, the generated `DesignTokens.swift` and `NativeViewNodes.swift`, and the Paper Mono fonts.

## stack

- Swift with SwiftUI and AppKit, plus Apple's JavaScriptCore for the shared JS bundle (XState, Effect and the view, see [`client-mobile`](../client-mobile/README.md)).
- `swiftc` from the Command Line Tools (`xcode-select --install`). There is no Xcode project.
- No npm dependencies. The package is a workspace only so `npm run <script> -w @laika/client-macos` works like everywhere else.

## build and run

```bash
npm run macos          # build and launch
npm run build:macos    # build only → packages/client-macos/build/Laika.app
npm run macos:dev      # build, launch, and reload on every save
```

`npm run macos:dev` (`bin/macos-dev`, `--local` or `--url URL` to pick the server) watches the sources and reloads the app when one changes: a JS change (the shared view, `client-core`, `shared`, `client-mobile/src`) rebuilds only the bundle, about 3 s; a Swift change recompiles a debug build, about 8 s. The app relaunches in the background, so the editor keeps focus, and its window reopens where it was. Run it in a terminal you can see: a failed build prints there, and the app keeps the last good one.

`bin/macos-app` bundles `laika.ios.bundle.js` via `bin/ios-bundle`, compiles `Sources/*.swift` together with the shared Swift files in `packages/client-mobile/ios/LaikaIOS/` using `swiftc`, embeds the Paper Mono fonts, and signs `Laika.app` ad-hoc.

Its bundle id (`<LAIKA_BUNDLE_ID>.macos`), server and auth domain come from the iOS app's `Laika.xcconfig` and your gitignored `Laika.local.xcconfig`, which `bin/macos-app` reads; see the [mobile app's README](../client-mobile/README.md#your-bundle-id-team-and-server). `--local` or `LAIKA_MACOS_URL` (below) point a build somewhere else at launch.

## voice calls

The Mac makes the same voice calls as the iPhone and the web (see the [mobile app's README](../client-mobile/README.md#voice-calls)). `Info.plist` carries `NSMicrophoneUsageDescription`, and the app is ad-hoc signed without the hardened runtime, so no entitlement is needed: the first call shows macOS's microphone prompt, which only the person at the Mac can answer. Refused, the call fails with a sentence pointing at System Settings › Privacy & Security › Microphone. If voice processing (echo cancellation) cannot start on the current devices, the call goes on without it, and the log says so.

## authentication

With `LAIKA_AUTH_DOMAIN` set, `Signer` signs every request to that domain with an Ed25519 SSH key (`X-Signature-Timestamp`, `X-Signature`), like the iPhone app. It provisions the key from:

1. a bundled `laika-signing-seed.txt`, if present,
2. your unencrypted Ed25519 OpenSSH key in `~/.ssh/` (`IdentityFile` in `~/.ssh/config` is honoured), or
3. a generated keypair stored in the Keychain.

The public half is logged at startup; View → `Copy Last Run Logs` copies it.

## pointing at a local stack

```bash
bin/macos-app --run --local
```

Or pass `LAIKA_MACOS_URL` explicitly:

```bash
open -n packages/client-macos/build/Laika.app --env "LAIKA_MACOS_URL=http://localhost:3000"
```

## driving it from a shell

`bin/macos-ctl` talks to the running app: an agent or a script can send
messages, tap buttons, read the screen and pin the window without clicking.

The app listens only when launched with `LAIKA_DEBUG_CONTROL=1`:

- Control is **on** for `npm run macos` / `bin/macos-app --run` and
  `bin/macos-ctl start`.
- Control is **off** when the app is opened any other way (Finder, Dock,
  `open`).

```bash
bin/macos-ctl start --url http://localhost:3000   # or --local; --build rebuilds first
bin/macos-ctl send "hello"        # as if typed in the composer and sent
bin/macos-ctl tap "+2 more"       # a button, by the label VoiceOver reads
bin/macos-ctl state               # the screen as text; --json adds the model
bin/macos-ctl pin on              # keep on top; off, toggle (default), status
bin/macos-ctl logs 40             # this run's log (~/Documents/laika_app_logs.txt)
bin/macos-ctl stop
```

Commands travel as a macOS distributed notification
(`app.laika.debug.command`); the app runs them in the JS runtime
(`__laikaDebug` in `client/view/chat.ios-runtime.ts`), except `pin`, which it
handles natively, and writes each answer to
`~/Library/Caches/laika/debug/<id>.json`. Any local process can post a
distributed notification, which is why control is opt-in at launch.
