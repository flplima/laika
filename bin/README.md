# bin

The commands that run, build and check Laika. They are bash scripts, and most
have an `npm run` alias in the root `package.json`. Every script explains its
options in the comment at the top of the file.

## run and build

| Script | npm alias | What it does |
| --- | --- | --- |
| `start` | `npm start` | Starts the whole stack in the background with pm2, behind one portless hostname. |
| `stop` | `npm run stop` | Stops what `start` started. |
| `smoke` | | Checks a running stack: `/api/health`, `/` and `/robot` must answer. |
| `build` | `npm run build` | Builds the self-contained `dist/` that runs in production. |

## iPhone and Mac

These need a Mac with Xcode or the Command Line Tools.

| Script | npm alias | What it does |
| --- | --- | --- |
| `ios-bundle` | `npm run ios:bundle` | Regenerates the Swift files (`npm run gen:swift`), builds the JS bundle and embeds it in the iOS app. |
| `ios-device` | `npm run ios` | Builds the iOS app and runs it on an attached iPhone, without opening Xcode. |
| `ios-xcode` | `npm run ios:xcode` | The same preparation (bundle, then `xcodegen`), then opens Xcode. |
| `macos-app` | `npm run build:macos`, `npm run macos` | Builds the macOS app with `swiftc`. `npm run macos` also launches it. |
| `macos-ctl` | | Drives a running macOS app from a shell: send a message, tap a button, read the screen. |

## simulator and devcontainer

| Script | npm alias | What it does |
| --- | --- | --- |
| `devcontainer` | `npm run devcontainer` | Starts the [devcontainer](../.devcontainer/README.md) with a shell or a command. |
| `sim-build-ios` | | Builds the iOS app for the iOS Simulator. |
| `sim` | | Drives the iOS Simulator on the Mac host from inside the container: screenshots, taps, typing. |
| `sim-tunnel` | | Opens the SSH tunnels between the container and the Mac that `sim` needs. |

Running several checkouts at once (each with its own pm2 name and hostname) is
in the [worktrees skill](../.agents/skills/worktrees/SKILL.md).
