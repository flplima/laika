# LaikaIOS

The native side of the iPhone app, plus a small Apple Watch app. `LaikaIOS` is a SwiftUI + UIKit app that runs the JS bundle (`laika.ios.bundle.js`) in JavaScriptCore and draws its view tree in SwiftUI. Colors come from the shared design tokens (Gruvbox Dark), and the font is [Paper Mono](https://paper.design/mono).

## structure

| path                  | what it holds                                                                                                                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project.yml`         | the XcodeGen spec: the `LaikaIOS` and `WatchApp` targets, and a pre-build phase that runs `bin/ios-bundle`                                                                                                       |
| `Laika.xcconfig`      | bundle id, team and server host. Put your own values in a gitignored `Laika.local.xcconfig` next to it                                                                                                           |
| `LaikaIOS/`           | the iPhone app. `NativeViewBridge.swift` hosts JavaScriptCore and renders the view; `SSEModule`, `PushModule`, `Signer`, `LogStore`, `BackgroundRefresh`, `WatchBridge` and `LaikaConfig` are the native modules |
| `LaikaIOS/Generated/` | `DesignTokens.swift` and `NativeViewNodes.swift`, written by `npm run gen:swift`. Committed, don't edit by hand                                                                                                  |
| `LaikaIOS/Fonts/`     | Paper Mono                                                                                                                                                                                                       |
| `WatchApp/`           | the watchOS app, plain Swift: it posts to `/api/events` and polls `/api/events/poll`, no JS                                                                                                                      |

`LaikaIOS/laika.ios.bundle.js` is gitignored. `bin/ios-bundle` builds it and copies it there, and Xcode runs that script before every build.

## tools

- [XcodeGen](https://github.com/yonaskolb/XcodeGen) generates `LaikaIOS.xcodeproj` from `project.yml` (`brew install xcodegen`, once).
- Xcode and a Mac, for every build below.

## build

```bash
npm run ios        # from the repo root: embed a fresh bundle, xcodegen, build, install and launch on the attached iPhone
npm run ios:xcode  # the same prep, then open the project in Xcode for ⌘R
bin/sim-build-ios  # build LaikaIOS.app for the iOS Simulator
```
