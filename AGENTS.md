# Laika Development Guidelines

## 🚦 Working in a package? Read its README first

This is a monorepo. Every package lives under `packages/` and they have
**substantially different stacks and idioms**:

| Package | Name | What it is |
| --- | --- | --- |
| `packages/server` | `@laika/server` | Effect-TS event-sourced backend. Idiomatic Effect v4 (Layers, services via `Context.Service`, tagged errors, `Context.Reference`, `PubSub`). Loads the plugins. In dev it also runs Vite in-process and serves `@laika/client-web`. Read **[`packages/server/README.md`](./packages/server/README.md)**. |
| `packages/client-mobile` | `@laika/client-mobile` | **The iPhone client**: a JS bundle running in JavaScriptCore inside a native SwiftUI + UIKit app (`ios/LaikaIOS/NativeViewBridge.swift`). Shares XState state management (`@laika/client/client-core/app/app.machine.ts`), the view (`@laika/client/view/chat.ui.ts` + `chat.ios-binding.ts`), and Effect services with `@laika/client-web`. Read **[`packages/client-mobile/AGENTS.md`](./packages/client-mobile/AGENTS.md)**. |
| `packages/client-macos` | `@laika/client-macos` | **The desktop client**: a native SwiftUI macOS app that compiles the iOS app's Swift UI and modules and runs the same JS bundle, so Laika keeps running when its window is closed. No Xcode project: `bin/macos-app` builds it with `swiftc`. Read **[`packages/client-macos/README.md`](./packages/client-macos/README.md)**. |
| `packages/client-web` | `@laika/client-web` | **The browser client**, served at the **origin root**. React 19 (`react-dom`) + Vite. One chat pane, sharing `@laika/client/client-core` (XState v6 + `@xstate/effect`) and the shared view (`UiBuilder` + `viewChat`, drawn through `chat.react-binding.ts`) with the iPhone app. Read **[`packages/client-web/README.md`](./packages/client-web/README.md)**. |
| `packages/robot` | `@laika/robot` | **The robot body**: the URDF models of the body Laika is being built into (now the "two cubes": a wheel module and a head with the phone as its face), its documentation, a dependency-free URDF validator (`tools/check-urdf.mjs`), and a 3D physics sandbox (three.js + Rapier). Nothing is built: core serves the directory verbatim at **`/robot`**. Read **[`packages/robot/README.md`](./packages/robot/README.md)**. |
| `packages/shared` | `@laika/shared` | What the server and the clients both need: the event/wire types, `statecharts/` (zero-codegen `StatechartSpec` runtime + structural transition recording/replay) and the UUIDv7 helper. |
| `packages/client` | `@laika/client` | What the three clients share and the server never imports: `client-core/` (XState v6 + `@xstate/effect` state machine + `/api/events` client), `view/` (UI-agnostic declarative `UiBuilder` + React and iOS Native bindings), `react/` (the React glue: `useChatView`) and `design/` (design tokens). Depends on `@laika/shared`. Read **[`packages/client/README.md`](./packages/client/README.md)**. |

Code plugins live outside `packages/`, in `plugins/<name>/<name>.plugin.ts`
(public) and in your own folder outside the repo, `~/.config/laika/`. Laika
restarts when a plugin or skill there changes.

The READMEs are written for both humans and AI agents. They cover the stack idioms, architecture, where things break, anti-patterns, and authoring guides. The rest of this file is workflow-level (commands, tests, git) that applies to the whole repo.

**Mandatory rule:** Before making non-trivial edits in a package, read its README. The repo conventions there override anything you may infer from training data.

## Project Overview

Laika's backend + web client are served on **one port**. `client-mobile` is
built with Vite in library mode (`npm run build:mobile` / `npm run ios:bundle`)
and embedded into the native iOS and macOS apps.

### Dependencies: one npm workspace

**Every** package is an npm workspace, `client-mobile` included. One root
`npm install` installs them all into the hoisted root `node_modules`, and every
`@laika/*` package is a real symlink, so an edit to `shared` or `client` is visible
immediately to their JS consumers (server, client-web, client-mobile) with no reinstall.

`effect` is declared in the **root** `package.json` as well as in
`packages/server`. That is not redundancy: plugins live in `<repo>/plugins/`
(and `~/.config/laika/`) and are loaded at runtime by absolute path, so Node
resolves their bare `import { Effect } from "effect"` from the repo root upward.

`@laika/shared` is a **source-exported** package: its `exports` map points at raw
`.ts`, so there is no build step and no `dist/` to keep in sync. Each consumer's
own toolchain compiles it (tsc/tsx for `core`, Vite for `web` and
`client-mobile`), which avoids needing dual CJS+ESM output. `core`
additionally maps `@laika/shared/*` to `../shared/*` in its `tsconfig.json` paths
so tsc pulls it into the same program and emits it to `dist/shared` for the
deploy bundle.

`client/client-core/` is the platform-agnostic client: the app state machine,
the local event types, and the `/api/events` SSE + POST client. It is plain TS
with no renderer imports, which is what lets the iOS Native app and the web app run
the same state and the same wire protocol. Anything platform-specific belongs in
the consumer's own `*-chat.platform.ts` seam, not here. A client contributes only Effect
Layers (which store, which SSE transport).

**Three-Pillar Division of Responsibilities (enforced by [`eslint.config.mjs`](./eslint.config.mjs) via `npm run lint`):**

XState owns state, Effect owns side effects, and React (web) plus the native binding (iOS and macOS) only render.

1. **XState (`xstate@6.0.0-beta.3` + `@xstate/effect@1.0.0-beta.2`) → State Management (Backend & Frontend):**
   Every state machine is defined as a pure, serializable TypeScript `StatechartSpec` (`*MachineSpec`) validated by `Effect.Schema` (`packages/shared/statecharts/statechart.schema.ts`): the client app machine (`packages/client/client-core/app/app.machine.ts`), the voice call machine (`packages/client/client-core/call/call.machine.ts`) and the server's conversation gate (`packages/server/gate/gate.machine.ts`). **No `.scxml` / `.machine.json` files and no `*.machine.gen.ts` code generation**: each `<domain>.machine.ts` (`app.machine.ts`, `call.machine.ts`, `gate.machine.ts`, `journey.machine.ts`) calls `createStatechartMachine(spec, impl)` directly at runtime, beside its `<domain>.actions.ts` (pure context updates and guards) and `<domain>.effects.ts` (Effect services). The ESLint rule `laika/pure-statechart-spec` guarantees `*MachineSpec` objects contain zero inline functions. Server-side machines are **projections of the event log**, rebuilt at boot by folding the log; never persist a snapshot. Transitions can be recorded structurally and replayed against the current machines (`packages/shared/statecharts/statechart.recording.ts`). The clients have **two state runtimes**, the app machine and the call machine. The app machine holds everything about the chat, UI state and timers included: the web and iOS apps start it with `startAppHost` (`packages/client/client-core/app-machine.ts`), render its snapshot (React on the web, the native binding on iOS), and send it every Msg the view emits (`messageToAppEvent`). `client-core/app/__tests__/app.golden.test.ts` pins it, step by step, to the `Model` sequence of the MVU `update` it replaced (see `packages/client/README.md`). The call machine (`startCallHost`, `packages/client/client-core/call-machine.ts`) holds a live voice call and nothing else (`connecting`, `live`, `reconnecting` after a dropped socket, `ending`; the finished call's card in the chat is a message, so it is the app machine's). It is apart because a call lives and dies on its own socket while the chat reconnects, resets and switches servers under it, and because that keeps the app machine's golden file about the chat. The web and the native apps (iOS, macOS) run it; the session rules (reconnect, resume, drain) are written once in `client-core/services/call-session.ts`, and each platform supplies only its socket and audio. Don't add a third: new state belongs in one of these two. `packages/client/client-core/journey/journey.machine.ts` is a **test model**: model-based tests in `test:web` and `test:mobile` take all 12 of its transitions against both clients.
2. **React (`react@19.3.1`) on the web, the native binding on iOS → Rendering only (`packages/client/view/chat.ui.ts`, `call.ui.ts`, `chat.react-binding.ts`, `chat.ios-binding.ts`, `packages/client/react/app.hooks.ts`, `packages/client-web/src/web.app.ts`, `packages/client-mobile/src/mobile.app.ts`):**
   The view only renders; no component state, reducer or effect owns state. Shared chat UI is expressed once against the UI-agnostic `UiBuilder<Node, Msg>` contract (`viewChat(model, ui)`), with `chat.react-binding.ts` emitting React elements (the web host mounts them with `react-dom/client`; `useChatView(host)` is a `useSyncExternalStore` over the actor, and every Msg goes to `host.send`) and `chat.ios-binding.ts` emitting `IosNativeNode` trees for native SwiftUI + UIKit `UITextView` (`packages/client-mobile/ios/LaikaIOS/NativeViewBridge.swift`). Pure view modules are statically forbidden by ESLint (`no-restricted-syntax`) from executing side effects (`fetch`, `setTimeout`, `Effect.run*`).
3. **Effect (`effect@4.1.0`) → Any Side Effect (`*.effects.ts`, `*.service.ts`, `*.layer.ts`):**
   Every side effect (local storage, SSE streams, HTTP POSTs, draft classification) is an `Effect` or `Stream` over `Context.Service` and wired via `Layer`. Effect I/O modules are statically forbidden by ESLint from importing UI rendering modules.
4. **Deterministic ESLint Safeguards (`npm run lint` & [`eslint.config.mjs`](./eslint.config.mjs)):**
   `eslint.config.mjs` (tested in `packages/shared/statecharts/architecture.test.ts`) verifies on every commit and test run that:
   - All workspaces pin the exact same `xstate` (`6.0.0-beta.3`), `@xstate/effect` (`1.0.0-beta.2`), `effect` (`4.1.0`), `react` and `react-dom` (`19.3.1`) versions, and only `@laika/client` and `@laika/client-web` depend on React (`laika/directory-topology`).
   - Pure state modules (`gate.actions.ts`, `gate.machine.ts`, `app.actions.ts`, `app.machine.ts`, `call.actions.ts`, `call.machine.ts`, `journey.machine.ts`, `chat.model.ts`, `call.model.ts`) contain zero UI imports, zero side effects, and pure serializable `*MachineSpec` objects (`laika/pure-statechart-spec`, `no-restricted-imports`, `no-restricted-syntax`).
   - XState actor hosts (`packages/client/client-core/app-machine.ts`, `packages/client/client-core/call-machine.ts`, `packages/server/gate/gate.service.ts`) wire their machines through `@xstate/effect` (`laika/xstate-effect-host`).
   - The platform-agnostic view and the iOS modules (`chat.ui.ts`, `call.ui.ts`, `chat.ios-binding.ts`, `mobile.app.ts`) contain zero React imports; the React binding and glue in `@laika/client` (`chat.react-binding.ts`, `react/`) import React but never `react-dom` (mounting is `client-web`'s); the four pure view modules (`chat.ui.ts`, `call.ui.ts`, `chat.react-binding.ts`, `chat.ios-binding.ts`) contain zero raw I/O or `Effect.run*` calls.
   - Effect I/O modules (`gate.effects.ts`, `app.effects.ts`, `call.effects.ts`, the client services in `client-core/services/`, `web-call-audio.layer.ts`, `ios.call-audio.ts`) import from `"effect"` (`laika/effect-io-requires-effect`) and contain zero UI imports.
   - Core's runtime code (`core.main.ts`, `gate/`, `events/`, `projections/`, `runtime/`, `plugins/`, `http/`) never calls `Effect.run*` or raw `throw`, outside a short allowlist.
   - Directory structures and self-contained `<domain>.<role>.ts` filenames conform across backend, shared, and frontend (`laika/filename-convention`, `laika/directory-topology`).

### Self-Contained Directory & Filename Conventions (`<domain>.<role>.ts`)

Every filename across `packages/server`, `packages/shared`, `packages/client`, `packages/client-web`, and `packages/client-mobile` MUST be **self-contained (`<domain>.<role>.ts`)** so it is immediately understood in a fuzzy finder (`Cmd+P`) or stack trace without needing its parent directory path. Ambiguous generic basenames (`machine.ts`, `model.ts`, `ui.ts`, `commands.ts`, `subscriptions.ts`, `layer.ts`, `actions.ts`, `effects.ts`, `types.ts`, `layout.ts`, `platform.ts`, `App.ts`, `main.ts`, …) and generated `*.machine.gen.ts` files are banned by `laika/filename-convention` in [`eslint.config.mjs`](./eslint.config.mjs). `laika/directory-topology` additionally requires every file of a Quartet or view feature to exist.

| Architectural Role | Canonical Directory | Self-Contained `<domain>.<role>.ts` Filenames | ESLint rule |
| :--- | :--- | :--- | :--- |
| **Statechart Quartet** (Backend & Frontend) | `packages/server/gate/`, `packages/client/client-core/app/`, `packages/client/client-core/call/` | `gate.machine.ts` / `app.machine.ts` / `call.machine.ts` (`StatechartSpec` + `createStatechartMachine`)<br>`gate.types.ts` / `app.types.ts` / `call.types.ts`<br>`gate.actions.ts` / `app.actions.ts` / `call.actions.ts` (100% pure state)<br>`gate.effects.ts` / `app.effects.ts` / `call.effects.ts` (100% Effect I/O) | `laika/directory-topology`, `laika/pure-statechart-spec`, `laika/filename-convention` |
| **View Feature** | `packages/client/view/` | `chat.model.ts` (the view's `Model` and `Message` types), `chat.ui.ts`; the voice call's `call.model.ts`, `call.ui.ts` | `laika/directory-topology`, `laika/filename-convention` |
| **View Target Bindings** | `packages/client/view/` | `chat.react-binding.ts`, `chat.ios-binding.ts`, `chat.ios-runtime.ts` | `laika/filename-convention` |
| **React Glue** | `packages/client/react/` | `app.hooks.ts` (`useAppModel`, `useChatView`, `useCallView`) | `laika/filename-convention`, `no-restricted-imports` |
| **Frontend Surface Entries** (Web & iOS) | `packages/client-web/src/`, `packages/client-mobile/src/` | `web.main.ts` / `mobile.main.ts`<br>`web.app.ts` / `mobile.app.ts`<br>`chat/web-chat.platform.ts` / `state/mobile-chat.platform.ts` | `laika/filename-convention` |
| **Backend Effect Services** | `packages/server/<dir>/` | `<domain>.service.ts` (`core/language-model.service.ts`, `core/classifier.service.ts`, `events/events.service.ts`, `gate/gate.service.ts`, `plugins/schedules.service.ts`, `plugins/storage.service.ts`) | `laika/filename-convention` |
| **Backend Event Bus Subscribers** | `packages/server/plugins/` | `<domain>-subscriber.ts` (`classifier-subscriber.ts`, `memory-subscriber.ts`, `push-subscriber.ts`) | `laika/filename-convention` |
| **Backend HTTP Routes** | `packages/server/http/routes/` | `<domain>.ts` (`events.ts`, `classify.ts`, `assets.ts`, `transcribe.ts`, `push.ts`, `schedules.ts`, `plugins.ts`, `health.ts`, …) | `laika/filename-convention` |
| **Tests** | Colocated in `server`, `shared` & `client`; `src/__tests__/` in `client-web` & `client-mobile` | `<domain>.<role>.test.ts` (`app.actions.test.ts`, `events.service.test.ts`, `journey.model.test.tsx`) | `laika/filename-convention` |

Plugins may optionally carry their own `<name>/package.json` + `node_modules` (installed by the root `npm install`, for `plugins/` and `~/.config/laika/`); Node resolves a plugin's imports from its own folder upward, then `NODE_PATH`, falling back to the root tree. A plugin can also serve its own HTTP routes under `/api/` or `/public/` (`registerPlugin(..., { routes })`), so an OAuth callback or a webhook belongs in the plugin, not in core.

## Development Commands

### Development

`npm start` needs [portless](https://www.npmjs.com/package/portless) installed
globally (`npm i -g portless`). `bin/start` exits if it is missing.

```bash
# Install dependencies (single root node_modules)
npm install

# Start the WHOLE stack in the background via pm2, behind ONE hostname.
# Same paths as production, see "URL Structure" below.
npm start            # → https://laika.dev.local
                     #     /           web (the React browser client)
                     #     /api        core
                     #     /robot      the robot body: URDF, docs, 3D sandbox
npm run stop         # stop this checkout's process
bin/smoke            # check a running stack (/api/health, /, /robot)

# Individual dev / build commands:
npm run dev:web      # → http://localhost:3400/  (proxies /api to LAIKA_URL)
npm run build:web    # → packages/client-web/dist
npm run build:mobile # → packages/client-mobile/dist/laika.ios.bundle.js
npm run ios          # ship JS to the attached iPhone: embed fresh bundle + xcodegen +
                     # build + install + launch, no Xcode.
npm run ios:xcode    # the same prep, then open Xcode for ⌘R instead
npm run ios:bundle   # only refresh the embedded JS bundle (Xcode runs this pre-build)
npm run macos        # build and launch the macOS app

# Or run core in the foreground, without pm2 or portless:
cd packages/server && npm run start:dev   # http://localhost:3000 (PORT to override)
```

Under `npm start`, one port (picked by portless) serves `/api`, the web app,
and the Vite HMR WebSocket. pm2 is a dev dependency, so use
`npx pm2 logs <name>` for output and `npx pm2 ls` to see running instances.

### Bundled / production-style run

```bash
npm run build                  # produces /dist (gitignored): prebuilt web + compiled core
PORT=5095 bash dist/start.sh   # serves /api AND the static web bundle on one port
```

> ⚠️ **Gotcha: bundled instances don't pick up source edits.** A pm2 process
> launched in this bundled mode runs `bash dist/start.sh` (compiled code in
> `dist/`), **not** the live `tsx` source. Editing files under
> `packages/server/` then just restarting will keep running the _old_ code:
> you must `npm run build` and then `npx pm2 restart <name>` for changes to take
> effect. (Only the dev runner, `npm start` / `cd packages/server && npm run start:dev`,
> uses `tsx watch` and hot-reloads source.) Check which mode a process is in
> with `npx pm2 describe <name>`.

### Running several checkouts at once

- **Parallel instances from git worktrees** → the `worktrees` skill.

## Architecture

Laika uses a unified event-sourced architecture with real-time capabilities.

### URL Structure: one origin, identical in dev and prod

The whole stack lives behind a single hostname, and **the paths are the same in
both environments**. That's the point: a relative `fetch("/api/…")` in a client
bundle works everywhere, and nothing has to know a port number.

| Path | Serves | Dev | Prod |
| --- | --- | --- | --- |
| `/` | `@laika/client-web`, the browser client (React) | Vite middleware, in-process | static bundle |
| `/api/*` | `@laika/server` (`/api/health`, `/api/events`, …) | the same server | the same server |
| `/robot` | `@laika/robot`: URDF, docs, 3D physics sandbox | the package directory, verbatim | the same directory, staged by `bin/build` |
| `/public/*` | the few routes that must answer without auth (the MCP OAuth callback, and any webhook a plugin serves) | the same server | the same server |

- **Development**: `https://laika.dev.local`. [portless](https://www.npmjs.com/package/portless)
  fronts the app's port on :443 with a locally-trusted cert, reachable from
  other devices on the LAN. `npm start` registers the route.

  Two things `npm start` cannot do for you, both **one-time, per machine**:

  ```bash
  sudo portless trust           # add the local CA to the system trust store
  sudo portless service install # start the proxy on boot, so :443 is always up
  ```

- **Production**: whatever `PUBLIC_URL` says, behind an auth proxy.
- **Real-time Events**: `/api/events` (Server-Sent Events / SSE).

The mount table lives in `packages/server/http/http.mounts.ts`. Change it
there, not in scattered string literals. `@laika/client-web` is built with `base: "/"`
because it owns the root.

### Several servers

Laika can run on several machines at once (`LAIKA_NODE`, `LAIKA_PEERS`,
`LAIKA_SERVERS`). Three rules hold everywhere, and a change that breaks one
shows up as a double reply or a lost message:

- **Every server stores every event; only its origin reacts.** `Events.emit`
  is a local event (reactions and readers). `Events.absorb` is one replicated
  from a peer (readers only). A new subscriber that produces events or side
  effects subscribes to the local channel; a projection subscribes to all.
- **Order of arrival is not order of id.** A replicated event can be older
  than the newest one already stored, so a projection folds by `seq` or
  re-folds, and a client keeps one `seq` cursor per server.
- **State lives in the log.** Plugin storage, memory and push subscriptions
  are projections of events. An event type that holds credentials goes in
  `events/events.sensitive.ts`, and leaves a server only to a peer that
  presents `LAIKA_PEER_TOKEN`.

A plugin's `requires` routes it to a server with that capability
(`LAIKA_CAPABILITIES`). The apps hold an ordered server list
(`LAIKA_API_HOSTS`) and fail over. The full contract is in
[`packages/server/README.md`](./packages/server/README.md#several-servers);
the client side is in [`packages/client/README.md`](./packages/client/README.md).

## Testing

| Command | What it runs |
| --- | --- |
| `npm test` | everything below except e2e: `npm run lint`, then `test:shared`, `test:client`, `test:core`, `test:mobile`, `test:web` |
| `npm run lint` | ESLint v9 (`eslint.config.mjs`): 3-pillar AST boundaries + `<domain>.<role>.ts` conventions |
| `npm run test:shared` | `@laika/shared`: `StatechartSpec` schema/runtime and the ESLint guard tests |
| `npm run test:client` | `@laika/client`: the app machine and its recording/replay, pure app logic, the message window, and the golden tests that pin the app machine step by step |
| `npm run test:core` | `@laika/server`: Effect services, the event log, the wire protocol |
| `npm run test:mobile` | `@laika/client-mobile`: iOS Native runtime + model-based journey tests |
| `npm run test:web` | `@laika/client-web`: the web app (React + jsdom), fake server |
| `npm run test:e2e` | the real stack in a real browser, see [`tests/`](./tests/README.md) |

`test:e2e` is **not** part of `npm test`: it boots core and the web client on throwaway ports and a throwaway database, then drives them with puppeteer. The only thing it fakes is the model. `AI_PROVIDER=fake` answers offline, so a full run exercises ingest → classifier → plugin dispatch → SSE without spending anything. On a machine that is busy with something else, `E2E_TIMEOUT_SCALE=3 npm run test:e2e` buys headroom without making a genuine hang take an hour to report.

### Environment Variables

The environment comes from `.envrc` (untracked) at the repo root, sourced by
`packages/server/env.ts` whether or not direnv is hooked into the shell. Copy
`.envrc.example` to `.envrc` and fill in the keys you need. That file is the
authoritative list and documents each variable inline. Machine-specific settings
(ports, paths, a local Chrome) go in `.envrc.local`, sourced last.

**Auth:** the Laika server has no auth of its own. In development the app
connects directly to it; in production put it behind an auth proxy (OAuth2
Proxy, for example) and leave only `/public/*` open.

## Subproject Guidelines

Subproject conventions, stack idioms, and authoring guides live in the per-subproject READMEs:

- **`packages/server/README.md`**: Effect-TS service patterns, layer composition, error handling, plugin authoring, the event bus, causation propagation.
- **`packages/client-web/README.md`**: the browser client (React), the shared `UiBuilder` contract, the platform seam, and the shared design tokens.
- **`packages/client-mobile/AGENTS.md`**: native device dev, iOS Simulator automation, native naming rules.
- **`packages/robot/README.md`**: the robot body: the URDF, what the physics sandbox does and does not model, and the hardware decisions behind the numbers.

Don't duplicate that material here. If you find a guideline that belongs to one subproject, put it in its README, not in this file.

## Event-Driven Architecture

The event log is the single source of truth. All wire events are defined in
`packages/shared/events.ts` (imported as `@laika/shared/events`) and shared
between client and server.

- Server events persist to `packages/server/storage/events.sqlite`
  (UUIDv7-keyed, lex-sortable).
- Clients keep no event log of their own. The web app holds messages in memory
  and replays from the server on every load; the iOS app caches messages in
  its native key-value storage.
- All events carry `causationId` for tracing chains.

## Git Conventions & Commit Workflow

### Workflow

When a task is done:

1. Run the relevant tests (`npm test`, or the per-package script for the area
   you touched).
2. Commit with a gitmoji message (below).

### Pre-Commit Hook

`npm install` installs a pre-commit hook that bumps the root version, then runs
format + lint. If it fails: read the errors, fix them, `git add .`, then retry
the commit. Tests are not gated by the hook; CI gates them.

### Commit Message Format

- Always use gitmoji standard for commit messages
- Keep commits concise: just a gitmoji and a short commit message
- No commit message descriptions needed

Common gitmojis:

- `✨` - New feature
- `🐛` - Bug fix
- `♻️` - Refactor
- `📝` - Documentation
- `🔧` - Configuration
- `✅` - Tests
- `🎨` - Code style/formatting

Example: `✨ Add message search feature`

## Private add-ons

If `CLAUDE.private.md` exists (gitignored, often a symlink), it holds the
checkout owner's own instructions: their workflow, accounts and deploy. It is
imported below; the import is harmless when the file is missing.

@CLAUDE.private.md
