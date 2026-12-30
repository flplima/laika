# client-mobile: iOS Native client dev

## Architecture (XState + native binding + Effect)

`@laika/client-mobile` runs the shared 3-pillar architecture enforced by `eslint.config.mjs`:

1. **XState (`xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`)**: the state runtime (`@laika/client/client-core/app/app.machine.ts`, zero codegen), timers included. `@laika/client/view/chat.ios-runtime.ts` starts the actor (`startAppHost`), sends it every tap and keystroke, and foregrounding (`APP_FOREGROUNDED`).
2. **The view (`@laika/client/view/chat.ui.ts` + `chat.ios-binding.ts`)**: rendering only, emitting `IosNativeNode` JSON trees (with UTF-16 `NSRange` spans for native `UITextView` inline intention pills) rendered by SwiftUI in `ios/LaikaIOS/NativeViewBridge.swift`.
3. **Effect (the services in `@laika/client/client-core/services/`, run by the machine's effects, + `src/state/mobile-chat.platform.ts`)**: all side effects (`KVStorage`, `SSEModule`, push registration, a scoped Layer in `src/platform/ios.push.ts`, voice calls, `src/platform/ios.call-audio.ts` over `CallModule.swift`, and voice messages, `src/platform/ios.voice-recorder.ts` over `RecorderModule.swift`).

The call actor (`startCallHost`) runs beside the app actor where the native call module exists; see [`README.md`](./README.md#voice-calls).

`ios/LaikaIOS/NativeViewBridge.swift` is the native bridge the app (and `bin/macos-app`) compiles.

### Generated Swift

`ios/LaikaIOS/Generated/` holds three committed files nobody edits by hand:
`NotificationCategories.swift` (the notification categories and their
buttons, from `PUSH_CATEGORIES` in `@laika/shared/push.categories`: add a
category there and regenerate, never in Swift; see
[`README.md`](./README.md#a-prompts-notification) for the withdraw push and
the presence rule),
`DesignTokens.swift` (the `Gruvbox` colours Swift uses, listed in
`scripts/swift-tokens.gen.ts`, and the Paper Mono face names, from
`@laika/client/design/tokens.css`) and `NativeViewNodes.swift` (the
`Decodable` `IosNativeNode` tree, from the Effect Schema in
`@laika/client/view/chat.ios-nodes.schema.ts`, which also gives
`chat.ios-binding.ts` its types). Change the source, then run
`npm run gen:swift`; `bin/ios-bundle` runs it too, so Xcode and
`bin/macos-app` always build fresh ones, and `test:mobile` fails while a
committed file is stale. Swift-only code (font registration, `Identifiable`,
`nsRange`) stays in `NativeViewBridge.swift`. Prefer a new `Card` body part
(`NativeCardBodyPart`) over a new node: a union annotated
`swiftEnum: { unknownCase: "unknown" }` (`IosNativeNode`,
`NativeCardBodyPart`) decodes an unknown tag as `.unknown`, which draws
nothing, so an older app survives a newer bundle. To decode real trees without a
Mac, `SWIFT_GEN_DUMP_DIR=<dir> npx vitest run src/__tests__/ios-nodes.schema.test.ts`
writes every tree the scenarios render as JSON, for a `swiftc` build of
`NativeViewNodes.swift` (the `swift` Docker image works).

## Shipping JS to the phone (read before debugging "the fix didn't work")

The installed app runs `laika.ios.bundle.js` **embedded at Xcode build time**.
A JS change reaches the phone via:

```bash
npm run ios          # embed fresh bundle + xcodegen, then build + install + launch on the attached phone
npm run ios:xcode    # the same prep, then open Xcode → ⌘R
npm run ios:bundle   # just refresh ios/LaikaIOS/laika.ios.bundle.js (Xcode also does this pre-build)
```

Never copy `dist/laika.ios.bundle.js` by hand. `bin/ios-bundle` is the only
writer, and Xcode runs it before every build. It stamps the build with
`git describe`.

A deploy of the server ships nothing to the phone: a change to this package
only reaches it through one of the commands above.

## The device's JS engine

The iOS app evaluates `laika.ios.bundle.js` inside Apple's native `JavaScriptCore` (`JSContext`) and bridges `setTimeout`, `clearTimeout`, `fetch` (signed natively, see `Signer.swift`), `KVStorage`, `SSE`, `Push`, `Call` (`CallModule.swift`: call sockets, microphone and speaker) and `Device` via `NativeViewBridge.swift`. `src/platform/ios.polyfills.ts` polyfills `TextEncoder`, `TextDecoder`, `Promise.allSettled`, `URLSearchParams`, and `AbortController` and must stay the first import of `src/mobile.main.ts`.

## Bundle id, team and server

They come from `ios/Laika.xcconfig`, overridden by the gitignored
`ios/Laika.local.xcconfig`, and reach the code through Info.plist
(`LaikaAPIHosts`, the ordered `LAIKA_API_HOSTS` list, plus `LaikaAPIHost`
for the old single `LAIKA_API_HOST` and `LaikaAuthDomain`, read by
`ios/LaikaIOS/LaikaConfig.swift`). `LaikaConfig.apiBase` is the server in use
now; native code that calls the API must read it on every call, not cache it.
Never hard-code a host, bundle id or team in Swift, TS or `project.yml`. See
[`README.md`](./README.md#your-bundle-id-team-and-server).

## iOS Simulator CLI & host automation

`bin/sim-build-ios` runs on the Mac. `bin/sim` runs inside the devcontainer
and drives the Simulator on the Mac host over SSH (`bin/sim` alone prints
every command):

```bash
bin/sim-build-ios      # Build LaikaIOS.app for the iOS Simulator
bin/sim shot [out.png] # Capture screenshot of booted simulator
bin/sim tap <x> <y>    # Tap at normalized 0..1 coordinates
bin/sim type <text>    # Type text into focused input
bin/sim button [name]  # Trigger hardware button (e.g. home)
```

To point a Debug build in the Simulator at a local stack instead of the
Info.plist server, pass `LAIKA_API_BASE` through the launch environment
(`LaikaConfig.launchAPIBase`; release builds ignore it):

```bash
SIMCTL_CHILD_LAIKA_API_BASE=http://localhost:3000/api xcrun simctl launch booted <bundle id>
```

## Native Code Guidelines

- **Native Naming Rule:** Keep native module names clean and concise (`SSEModule`, `PushModule`, `CallModule`, `RecorderModule`, `NativeModules.SSE`, `NativeModules.Push`, `NativeModules.Call`, `NativeModules.Recorder`).
