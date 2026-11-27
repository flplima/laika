# packages

The code of Laika itself, one npm workspace per directory. A single
`npm install` at the repo root installs them all into one hoisted
`node_modules`, and every `@laika/*` name is a symlink to its folder.

| Directory                                    | npm name               | What it is                                                                                                                                                          | Built with                              |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| [`server`](./server/README.md)               | `@laika/server`        | The backend: the event log, the router, the plugin runtime and the HTTP API. It also serves the web client and the robot page on the same origin.                   | Effect, SQLite, XState for the gate     |
| [`shared`](./shared/)                        | `@laika/shared`        | What the server and the clients both need: the event types, the [statechart runtime](./shared/statecharts/README.md) and the UUIDv7 helper.                         | Effect Schema, XState                   |
| [`client`](./client/README.md)               | `@laika/client`        | What the three clients share: the app state machine and its Effect services, the view written once (`viewChat`), its React and iOS bindings, and the design tokens. | XState, `@xstate/effect`, Effect, React |
| [`client-web`](./client-web/README.md)       | `@laika/client-web`    | The browser client, served at `/`.                                                                                                                                  | React 19, Vite                          |
| [`client-mobile`](./client-mobile/README.md) | `@laika/client-mobile` | The iPhone client: the shared JS bundle in JavaScriptCore, drawn in SwiftUI.                                                                                        | Vite (library mode), Swift              |
| [`client-macos`](./client-macos/README.md)   | `@laika/client-macos`  | The macOS client. It compiles the iPhone app's Swift code and runs the same bundle.                                                                                 | Swift, `swiftc`                         |
| [`robot`](./robot/README.md)                 | `@laika/robot`         | The robot body: URDF models, docs and a physics sandbox, served at `/robot`.                                                                                        | three.js, Rapier                        |

Each package's README covers its stack and its rules. Read it before you
change anything there, because the stacks are quite different.

`shared` and `client` have no build step: their `exports` point at the `.ts`
sources, and each consumer compiles them with its own toolchain.
