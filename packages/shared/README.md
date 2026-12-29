# @laika/shared

What the server and every client need alike: the events that cross the wire, the statechart runtime every state machine is built on, and a UUIDv7 helper. The server, the web app and the iOS bundle all import it, so it holds no UI and no I/O. Code only the clients share lives in [`@laika/client`](../client/README.md).

## structure

| path                  | what it holds                                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events.ts`           | the wire events (`MessageCreatedEvent`, `IntentionMatchedEvent`, …), imported as `@laika/shared/events`                                                        |
| `base-event.class.ts` | `BaseEvent<D>` (`id`, `type`, `causationId`, `timestamp`, `source`, `data`) and the `EventRegistry`                                                            |
| `message.class.ts`    | message roles and types, and the projected message shape                                                                                                       |
| `attachment.ts`       | what a `MessageCreatedEvent` can carry: an image, a markdown document, audio or a link                                                                         |
| `message.prompt.ts`   | what an assistant message asks: `MessagePrompt` (buttons and the rules its answer follows), `promptOf` and the one answer check, `acceptAnswer` |
| `schedules.ts`        | schedules as `/api/schedules` hands them to the clients                                                                                                        |
| `uuid-v7.ts`          | `uuidv7()` and `isUuidV7()`. Event ids are UUIDv7, so they sort by time and double as the sync cursor                                                          |
| `statecharts/`        | the `StatechartSpec` schema and runtime, transition recording and replay, and the tests that guard the ESLint rules. See [its README](./statecharts/README.md) |

## stack

- `effect@4.1.0`: `Effect.Schema` validates every `StatechartSpec`.
- `xstate@6.0.0-beta.3` and `@xstate/effect@1.0.0-beta.2`: `createStatechartMachine(spec, impl)` builds the XState machine at runtime, with no codegen.
- Plain TypeScript, no build. `exports` maps `./*` to `./*.ts`, and each consumer compiles the source with its own toolchain (tsx/tsc for the server, Vite for the web and iOS bundles).

## rules

- **It runs everywhere.** The browser, Node and JavaScriptCore on the phone all load these files, so no top-level `node:` imports and no DOM. `uuid-v7.ts` looks up its random source lazily for that reason.
- **No `type` field in `package.json`, on purpose.** The server's tsc/tsx then treat these files as CommonJS, while the bundlers read them as ESM anyway.
- **The server compiles it in.** `packages/server/tsconfig.json` maps `@laika/shared/*` to `../shared/*`, so tsc emits it into `dist/` with the server for the deploy bundle.
- **One-way dependency.** `@laika/client` and `@laika/server` depend on this package, never the other way round.

## tests

```bash
npm run test:shared   # from the repo root: the statechart runtime, the ESLint guard tests and the prompt rules
```

They run on Node's test runner through `tsx --test`.
