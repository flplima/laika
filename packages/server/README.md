# @laika/server

Laika's backend: one long-running Node process that keeps the event log, streams it to the clients, loads the plugins and routes every message to one of them. It is event-sourced on [Effect](https://effect.website) v4, with Effect's own HTTP server on Node (no NestJS, no Express). In dev it also runs Vite in-process and serves `@laika/client-web`, so the whole stack answers on one port.

Read this before editing anything in `packages/server/`.

---

## 1. what it does

A long-running Node process that:

1. **Accepts events** over `POST /api/events` (idempotent ingest, JSON body, UUIDv7 ids).
2. **Persists them** to `storage/events.sqlite` (append-only, UUIDv7-keyed, lex-sortable as a sync cursor).
3. **Streams them** via `GET /api/events?since=<id>` (Server-Sent Events: catch-up + live tail).
4. **Folds them** through plugins (small declarative handlers in `<repo>/plugins/<name>/<name>.plugin.ts`) that read events and emit new ones.
5. **Routes user messages** to a plugin handler in two tiers: a local Xenova MiniLM model decides when it is confident, and anything below that escalates to the DecisionModel (Jev or Gemini Decision), which answers a typed Choice over every intent with calibrated confidence. See [the two-tier router](#the-two-tier-router).

The event log is the single source of truth. There is no other database for app state: projections (`projections/`) fold the log into in-memory snapshots, and the conversation gate (`gate/`) is a statechart rebuilt at boot by folding the log.

The wire protocol is two endpoints and a health probe. The other files in `http/routes/` serve features (classification, assets, transcription, push, schedules, live calls, plugin routes):

```
POST /api/events              # ingest a batch
GET  /api/events?since=<id>   # SSE: catch-up from <id> then live-tail
GET  /api/health
```

---

## 2. structure and stack

There is no `src/`. TypeScript sources live directly at the package root, and every file is named `<domain>.<role>.ts` so a glance at the filename tells you what it is (enforced by `laika/filename-convention` in the root `eslint.config.mjs`).

```
packages/server/
├── core.main.ts                    # entrypoint: composes the runtime, calls NodeRuntime.runMain
├── env.ts                          # sources the repo-root .envrc when the shell has not
├── tui.ts                          # terminal chat client (`npm run tui`)
├── core/                           # Effect services that wrap external systems
│   ├── language-model.service.ts   # LanguageModel: text + tool calls; LanguageModels aliases
│   ├── language-model.<vendor>.ts  # adapters: anthropic, gemini, openai, fake (+ shared http helpers)
│   ├── decision-model.service.ts   # DecisionModel: typed questions, calibrated answers
│   ├── decision-model.<vendor>.ts  # adapters: jev (TypeSafe), gemini (Gemini Decision)
│   ├── realtime-voice.service.ts   # RealtimeVoice: a live speech-to-speech session
│   ├── realtime-voice.<vendor>.ts  # adapters: gemini (Gemini Live), fake (offline)
│   ├── transcriber.service.ts      # speech to text (Whisper / Gemini)
│   ├── agent.service.ts            # tool-using agent loop (the routing-miss fallback)
│   ├── agent.written-call.ts       # spots a tool call written as text instead of made; Agent.run nudges once, then fails the run
│   ├── bash.service.ts             # safe `child_process.exec` for plugins
│   ├── browser.service.ts          # browser automation (Stagehand over CDP)
│   ├── classifier.service.ts       # Xenova MiniLM + cosine intent matching
│   ├── router.service.ts           # two-tier routing: MiniLM, then the DecisionModel
│   ├── memory.service.ts           # long-term memory: sqlite + MiniLM semantic recall
│   ├── assets.service.ts           # on-disk attachment store (storage/assets)
│   ├── push.service.ts             # web push (VAPID) + APNs
│   ├── push.policy.ts              # who gets a notification (pure)
│   ├── presence.service.ts         # which clients hold an open SSE stream
│   └── …                           # mcp, http, entities, thinking, secret inbox, …
├── events/                         # the event log + emit/subscribe service
│   ├── events.log.ts               # EventLog service: append/read against storage/events.sqlite
│   ├── events.schema.ts            # tagged Schemas for known events (+ events.schema.registry.ts)
│   ├── events.service.ts           # Events service: emit, subscribe, publish via PubSub
│   └── events.ingest.ts            # EventIngest service: validate + append POSTed events
├── gate/                           # the conversation gate: a Statechart Quartet
│   ├── gate.machine.ts             # pure StatechartSpec + createStatechartMachine
│   ├── gate.types.ts / gate.actions.ts / gate.effects.ts
│   └── gate.service.ts             # folds the log into the machine at boot
├── actions/                        # approvals: calls to `ask` tools, a Statechart Quartet
│   ├── actions.machine.ts          # one parked call: requested → approved → started → finished
│   ├── actions.types.ts / actions.actions.ts / actions.effects.ts
│   ├── actions.gate.ts             # the ActionGate / ToolOrigin References a bound tool reads
│   └── actions.service.ts          # folds the log, decides, runs; fills ActionGate
├── http/
│   ├── http.server.ts              # the HTTP server and router, scoped layer
│   ├── http.mounts.ts              # the path table: / web · /api · /robot · /public
│   ├── http.static.ts              # serves the built web client in prod
│   ├── http.robot.ts               # serves packages/robot at /robot
│   ├── web-app.dev.ts              # dev only: @laika/client-web as in-process Vite middleware
│   └── routes/                     # one file per route (events, classify, assets, mcp, plugins, …)
├── plugins/                        # plugin loader, registry, dispatcher
│   ├── plugins.loader.ts           # discovers <dir>/<name>/<name>.plugin.ts in plugins/ + ~/.config/laika
│   ├── plugins.registry.ts         # SkillRegistry service: parsed plugins + their triggers
│   ├── plugins.dispatcher.ts       # subscribes to events, runs matched handlers
│   ├── plugins.cron.ts             # runs onSchedule handlers
│   ├── plugins.context.ts          # the handler context (reply, ai, bash, emit, logger, …)
│   ├── plugin-docs.ts              # SKILL.md instruction skills
│   ├── plugin-tools.ts             # tools plugins share with the main agent and threads
│   ├── plugins.call.ts             # call modes: the live voice calls plugins define
│   ├── plugins.toolbox.ts          # the main agent's toolbox, so what a thread may get
│   ├── make-plugin.ts              # the `registerPlugin` factory exposed to plugin authors
│   ├── *-subscriber.ts             # classifier, memory, push
│   ├── schedules.service.ts        # the schedules behind /api/schedules
│   ├── storage.service.ts          # the per-plugin key-value store
│   ├── triggers/                   # onMessage / onCommand / onEvent / onSchedule
│   └── index.ts                    # re-exports for the `laika/plugins` import alias
├── threads/                        # agent threads: long tasks the main conversation hands off
│   ├── threads.service.ts          # the Threads service: boot (fold the log, mark interrupted, drain), the public API, the wiring
│   ├── threads.fold.ts             # pure: thread states, the fold of the thread events, isTerminal and the selectors
│   ├── threads.conversation.ts     # pure: a thread's conversation rebuilt from its events, the follow-up context cap
│   ├── threads.prompts.ts          # pure: the preambles and a run's system prompt
│   ├── threads.runner.ts           # one run (one fiber): conversation, toolbox, Agent.run, steps, the terminal event
│   ├── threads.calls.ts            # call threads: startCall / endCall, the call's transcript for later runs
│   ├── threads.followup-timer.ts   # follow-ups' live side: the timer, firing, scheduling, a run's own follow-up tools
│   ├── threads.handle.ts           # ThreadsApi and the late-bound handle skills reach threads through
│   ├── threads.tools.ts            # list_threads / spawn_thread / send_to_thread / thread_status / cancel_thread, the follow-up tools, a run's notify_user / stop_followup and its own follow-up tools
│   ├── threads.followups.ts        # follow-ups: fold, next-fire rule, time parsing, a fired run's header
│   └── threads.hashtags.ts         # a chat message's #names: to those threads, or the main agent spawns them
├── calls/                          # live voice calls (see "live voice calls" in §7)
│   ├── calls.service.ts            # one call at a time; a socket connects here
│   ├── calls.session.ts            # one call: client ⇄ voice model, from start to onEnded, across dropped sockets
│   ├── calls.invites.ts            # pure: an invitation's options, its message, the fold of open ones and snoozes
│   ├── calls.invites.service.ts    # ctx.call.invite, and the timer that brings a snoozed invitation back
│   ├── calls.timer.ts              # pure: phases, warnings, extensions, when time is up
│   ├── calls.transcript.ts         # pure: speech fragments merged into turns
│   └── calls.tools.ts              # what the voice model may call (read-only)
├── projections/                    # event fold → in-memory snapshots
│   ├── messages.projection.ts
│   └── messages.read.ts
├── runtime/
│   ├── runtime.config.ts           # `Config.*` definitions (AppConfig)
│   ├── runtime.causation.ts        # CausationRef (Context.Reference) + helpers
│   ├── runtime.errors.ts           # tagged error classes
│   └── runtime.layer.ts            # composes the MainLive layer
├── tests/                          # the shared test runtime + the wire protocol test
├── tools/                          # route-check, parse-check
└── docs/                           # design notes (agent-threads.md)
```

Tests sit next to source as `<domain>.<role>.test.ts`.

Plugins live one level up at `<repo-root>/plugins/<name>/<name>.plugin.ts`. See [authoring a plugin](#7-authoring-a-plugin).

The stack, pinned in `package.json`:

| what                                             | package                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Effect (services, layers, errors, streams, HTTP) | `effect@4.1.0`, `@effect/platform-node@4.1.0`                                             |
| State machines (the gate)                        | `xstate@6.0.0-beta.3`, `@xstate/effect@1.0.0-beta.2`                                      |
| DecisionModel (Jev)                              | `@effect/ai-typesafe@4.1.0`                                                               |
| Event log and memory (SQLite)                    | `libsql@^0.5.29`                                                                          |
| MiniLM embeddings, run locally                   | `@huggingface/transformers@^4.3.2`                                                        |
| Time expressions                                 | `compromise@^14.16.0`, `compromise-dates@^3.8.1`                                          |
| Live voice calls (Gemini Live)                   | `@google/genai@^2.32.0`                                                                   |
| Schedules                                        | `cron@^4.3.3`                                                                             |
| MCP, browser, push                               | `@modelcontextprotocol/sdk@^1.29.0`, `@browserbasehq/stagehand@^3.4.0`, `web-push@^3.6.7` |
| Run and build                                    | `tsx@^4.22.3`, `typescript@^5.9.3`                                                        |
| Tests                                            | `vitest@^3.2.7`                                                                           |
| Dev only: the web app as middleware              | `vite@^6.0.7`                                                                             |

`dependencies` is the production set: `bin/build` copies it into the deploy bundle, so anything a plugin imports at runtime must be a dependency here, not a devDependency.

---

## 3. running

```bash
# from the repo root: one npm workspace, one hoisted node_modules
npm install

# dev: tsx watch; serves /api AND the web app (Vite middleware) on one port
cd packages/server && npm run start:dev   # or `npm start` from the repo root (pm2 + portless, background)

# prod-style: build then run dist
npm run build
npm run start:prod

# tests (one file at a time, see "quirks")
npx vitest run
```

The dev server listens on `PORT` (default 3000) and serves everything on it: in
development it runs Vite in middleware mode (see `http/web-app.dev.ts`); in
production it serves the built web bundle (`http/http.static.ts`). `AI_PROVIDER` picks the model vendor: `gemini` (the default, `GOOGLE_GENERATIVE_AI_API_KEY`), `openai` (`OPENAI_API_KEY`), `anthropic` (`ANTHROPIC_API_KEY`; or, keyless, `ANTHROPIC_CREDENTIALS=ant` for the `ant` CLI's signed-in profile, or `ANTHROPIC_CREDENTIALS=command` with `ANTHROPIC_TOKEN_COMMAND` printing a token) or `fake` (offline, no key). Without a key for the chosen provider, AI-dependent plugins get a `LanguageModelError` and the FallbackResponder answers with a graceful message.

---

## 4. effect: what you need to know to be productive

This codebase uses [Effect](https://effect.website) v4 (`effect@4.1.0`). If you're new, the patterns below cover most of what's here. Deeper material (`Stream`, `STM`, `Schedule`) is rare in this code.

### 4.1 `Effect<A, E, R>`: the three-channel descriptor

Every Effect program is a _description_ of a computation that, when run, produces `A` (success), can fail with `E` (typed error), and needs `R` (services). Constructing an Effect does nothing: it has to be `runFork`/`runPromise`'d (we do this exactly once, in `core.main.ts`). Compose with `Effect.gen` or `pipe`, run at the edge.

### 4.2 services: `Context.Service` + a `Default` layer

Effect v4 has no `Effect.Service`. A service is a **key** (`Context.Service`) and a **layer** that builds it, written as two halves of one declaration:

```typescript
// 1. the constructor: an Effect returning the implementation
const makeLanguageModel = Effect.gen(function* () {
  const apiKey = yield* AppConfig.apiKey;
  const generateText = (prompt: string): Effect.Effect<string, LanguageModelError> => /* ... */;
  return { generateText };
});

// 2. the key, whose Shape is inferred from that Effect, plus its layer
export class Ai extends Context.Service<Ai, Effect.Success<typeof makeAi>>()(
  "Ai",
) {
  static readonly Default = Layer.effect(Ai)(makeAi);
}
```

Notes, all of them things v3 did differently:

- **`Effect.Success<typeof makeX>`** keeps the shape inferred rather than hand-written, which is what `Effect.Service` used to do for you.
- **Dependencies** are `.pipe(Layer.provide(Other.Default))` on the layer, not a `dependencies:` field. Layers are memoised by identity, so naming the same layer in two places builds it once.
- **`.Default` is a convention here, not a framework feature.** It is a plain static, kept because ~30 call sites already say `Foo.Default`.
- **There are no `accessors`.** `Thinking.clear()` is now `Thinking.use((t) => t.clear())`.
- **Scoped construction** needs no separate key: `Layer.effect` accepts an Effect that requires `Scope`.
- **Subscribers** (layers that run a loop and provide nothing) use `Layer.effectDiscard`, which replaced `Layer.scopedDiscard`.

`Ai.Default` is what `runtime/runtime.layer.ts` composes. Tests that want to swap a dependency build their own layer from the same constructor.

Tag-string convention: `"<ServiceName>"` (kept short; collision-free across the app).

When the service holds a resource that needs cleanup (DB handles, sockets), its constructor uses `Effect.acquireRelease` and `Layer.effect` scopes it (see `EventLog`). The finalizers run when the surrounding scope closes.

### 4.3 generators vs pipe

**Prefer `Effect.gen` for sequential / business logic.** Reads like async/await; supports `if`, `for`, `try/catch`. Use `pipe` for short transformations and combinator chains.

```typescript
// gen: preferred for business logic
const handle = (msg: Message) =>
  Effect.gen(function* () {
    const user = yield* Users.find(msg.userId);
    if (user.banned)
      return yield* Effect.fail(new BannedError({ userId: user.id }));
    const reply = yield* LanguageModel.generateText(msg.text);
    yield* Events.emit({
      type: "MessageCreatedEvent",
      data: { role: "assistant", content: reply },
    });
  });

// pipe: preferred for short transformations
const upper = Effect.succeed("hi").pipe(
  Effect.map((s) => s.toUpperCase()),
  Effect.tap((s) => Effect.log(s)),
);
```

### 4.4 layers: `merge`, `provide`, `provideMerge`

- `Layer.merge(A, B)`: _parallel_ composition; both must be independent (Config + Logger).
- `Layer.mergeAll(A, B, C, …)`: variadic merge.
- `Layer.provide(inner, outer)`: _sequential_; `outer` satisfies `inner`'s `R`. Hides what `outer` provided.
- `Layer.provideMerge(inner, outer)`: same as `provide`, but _also_ re-exposes `outer` downstream.

Layers are **memoized by reference identity**: the same `Layer` instance is built once per runtime. Define them as module-level `const`s (which we do); don't return them from functions.

`MainLive` in `runtime/runtime.layer.ts` is the single composed runtime; `core.main.ts` provides it once and runs `Effect.never` until SIGINT.

### 4.5 errors: `Data.TaggedError` + `catchTag`

All expected failures are tagged classes in `runtime/runtime.errors.ts`:

```typescript
export class LanguageModelError extends Data.TaggedError("LanguageModelError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}
```

Recover by tag, not by `try/catch`:

```typescript
generateReply.pipe(
  Effect.catchTag("LanguageModelError", (e) =>
    Effect.succeed(`fallback: ${e.message}`),
  ),
  // catchTags({ NetworkError: ..., LanguageModelError: ... }) for multiple
  // Effect.catch((e) => ...) only at outer boundaries
);
```

Lift throwing JS with `Effect.try({ try, catch })` or `Effect.tryPromise({ try, catch })`. A raw `throw` becomes a _defect_: outside the typed error channel, only catchable via `Effect.catchCause`.

### 4.6 resources: `acquireRelease` + `Scope`

Anything that needs cleanup (DB handles, sockets, HTTP servers) is acquired via `Effect.acquireRelease` and released when the surrounding `Scope` closes. We tie long-lived resources (the SQLite log, the HTTP server) to **layers**, so they live as long as the app:

```typescript
const HttpServerLive = Layer.effect(HttpServer)(
  Effect.acquireRelease(
    Effect.sync(() => http.createServer(handler).listen(port)),
    (server) =>
      Effect.callback<void>((resume) =>
        server.close(() => resume(Effect.void)),
      ),
  ),
);
```

Finalizers fire **LIFO**, on success, failure, _and_ interruption (Ctrl+C). `Effect.scoped` closes a scope at a clear boundary if you don't want the layer route.

### 4.7 concurrency: `forEach`, `Fiber`, `PubSub`

```typescript
yield * Effect.forEach(events, persist, { concurrency: 8 }); // fan-out cap
yield * Effect.forEach(items, fn, { concurrency: "unbounded" });
const fiber = yield * Effect.fork(longRunning); // background
yield * Fiber.join(fiber);

const hub = yield * PubSub.bounded<ServerEvent>(1024);
const sub = yield * PubSub.subscribe(hub); // scoped → auto-unsub
yield * PubSub.publish(hub, evt);
```

The event bus in `events/events.service.ts` is a `PubSub.bounded`. Each SSE connection scopes its own subscription. `Queue` is point-to-point (one consumer per value); `PubSub` is broadcast, and that's what we use.

### 4.8 `Context.Reference`: fiber-local context (used for causation)

v4 has no `FiberRef`. A value that flows down the fiber tree with a default is a **`Context.Reference`**: a service key that need not be provided. `CausationRef` (`runtime/runtime.causation.ts`) carries the current `causationId` through nested effects without threading a parameter.

Reading is just yielding the key (a Reference _is_ an Effect); writing for a scope is `Effect.provideService`, which is what `Effect.locally` used to do:

```typescript
yield *
  withCausation(
    sourceEvent.id,
    Effect.gen(function* () {
      // Every Events.emit inside here picks up sourceEvent.id as causationId automatically
      yield* pluginHandler();
    }),
  );
// withCausation(id, effect) === Effect.provideService(effect, CausationRef, id)
```

The same shift retires `Effect.runtime` + `Runtime.runPromise`, the bridge plugins use to run Effects from plain async callbacks. Capture `Effect.context<never>()` and run with `Effect.provideContext(effect, ctx)`. A captured Context carries the References with it, so causation still propagates across the bridge.

Plugins never pass `causationId` by hand. To **break** a chain explicitly, emit with `{ causationId: null }`.

### 4.9 logging

`Effect.log`, `Effect.logInfo/Warning/Error`. Add structured context with `Effect.annotateLogs({ key: value })` and measure spans with `Effect.withLogSpan("name")`. The default logger is fine; swap with `Logger.replace(Logger.defaultLogger, Logger.jsonLogger)` at the boundary if you want JSON output.

### 4.10 config

`runtime/runtime.config.ts` declares the server's env vars via `Config.*` (a few plugins also read `process.env` directly; `.envrc.example` at the repo root lists them all). Missing/invalid values fail at startup with a clear `ConfigError`, not at first use.

```typescript
const ServerConfig = Effect.all({
  port: Config.number("PORT").pipe(Config.withDefault(3000)),
  apiKey: Config.redacted("OPENAI_API_KEY").pipe(Config.option),
});
```

`Config.redacted` prints as `<redacted>` and requires `Redacted.value(...)` to unwrap. Use it for any secret.

### 4.11 schema

`effect/Schema` is what we use for event shapes (`events/events.schema.ts`). Discriminated unions of `Schema.TaggedStruct`; decode unknown input with `Schema.decodeUnknown(schema)` returning an Effect with a `ParseError` channel.

```typescript
const MessageCreated = Schema.TaggedStruct("MessageCreatedEvent", {
  content: Schema.String,
  role: Schema.Literal("user", "assistant", "system"),
});
const Event = Schema.Union(MessageCreated, IntentionMatched /* ... */);
const parseEvent = Schema.decodeUnknown(Event); // Effect<Event, ParseError>
```

### 4.12 testing: vitest

Backend tests run under **vitest** (`packages/server/vitest.config.ts`, `npm run test:core`). Effect v4 is ESM-only, and jest resolves modules through its own CommonJS registry, so it can't load Effect at all. The repo-root `tests/` e2e suite runs under vitest too (`tests/vitest.config.ts`): it drives the stack over HTTP with puppeteer and imports no Effect.

`@effect/vitest` (`it.effect(...)`, auto-injected `TestClock`) is **not** installed: its v4 release requires vitest 5 while the rest of the repo is on 3.x.

### 4.13 don't

- **Don't `throw`.** Use `Effect.fail` / `Effect.try` / `Effect.tryPromise`.
- **Don't `Effect.runSync` outside `core.main.ts`.** It throws on async effects. Use `runFork` for long-running, `runPromise` if a caller needs a Promise.
- **Don't write long `.flatMap` / `.andThen` chains.** Use `Effect.gen`.
- **Don't share Layer factories.** Each call produces a new Layer instance → memoization is defeated → one DB pool per call.
- **Don't forget `Effect.scoped`.** A scoped effect without a surrounding scope is a type error; if you force it, resources leak.
- **Don't mix `Effect.runFork` deep in business code.** Run at the outermost boundary only.

Full Effect docs: [effect.website](https://effect.website). The [Myths About Effect](https://effect.website/docs/additional-resources/myths/) page is a good 10-minute primer if you're skeptical.

---

## 5. architecture: the event flow

```
┌─────────────┐  POST /api/events              ┌──────────────────┐
│  Client     │ ──────────────────────────────▶│  EventIngest     │
└─────────────┘                                 │  (validate +     │
       ▲                                        │   allowlist)     │
       │ GET /api/events?since=<id>             └────────┬─────────┘
       │ SSE stream                                      │
       │                                                 ▼
┌──────┴──────┐    PubSub.subscribe        ┌─────────────────────────┐
│  HTTP /     │◀────────────────────────── │  Events service          │
│  routes     │                            │   - append to EventLog   │
└─────────────┘                            │   - publish on PubSub    │
                                           │   - propagate causation  │
                                           └──────┬───────────────────┘
                                                  │
              ┌───────────────────────────────────┼───────────────────────────┐
              ▼                                   ▼                           ▼
   ┌──────────────────┐               ┌──────────────────┐         ┌──────────────────┐
   │ Classifier-      │               │ Plugin Dispatcher│         │  Projections     │
   │ Subscriber       │               │  - match trigger │         │  - messages      │
   │  - matches user  │ emits         │  - run handler   │         │                  │
   │    messages      │ IntentionEvt  │  - reply / emit  │         │                  │
   └──────────────────┘               └──────────────────┘         └──────────────────┘
                                              │
                                              ▼
                                   ┌──────────────────────┐
                                   │ FallbackResponder    │
                                   │  if Unknown intent   │
                                   └──────────────────────┘
```

Causation chains: the user's `MessageCreatedEvent` causes the `IntentionMatchedEvent`, which causes the assistant `MessageCreatedEvent`. Every event carries `causationId` (the id of the event that triggered it) and `null` for client-originated roots.

### several servers

Up to a few Laika servers can run side by side on a private network (a
desktop, a laptop, a VM). Clients hold an ordered list of them and use the
first that answers. Every server keeps the **whole** event log and replicates
the others', so the conversation reads the same on each.

- **origin and seq.** Every stored event has an `origin` (the `LAIKA_NODE`
  that first wrote it) and a `seq` (this server's own arrival order: strictly
  increasing, unique, not comparable across servers). Both travel on every
  event `/api/events` and `/api/events/poll` send. An older log is migrated
  in place at boot: origin = this node, seq in id order.
- **The origin rule.** Only the origin reacts to an event. `Events` has two
  channels: **local** (`subscribe`, `subscribeQueue`,
  `subscribeWithCausation`), for everything that produces new events or side
  effects (classifier, dispatchers, memory, push, threads); and **all**
  (`subscribeAll`, `subscribeAllQueue`), local plus replicated, for readers
  (the SSE route, the viz stream, the messages projection, the gate, the
  schedule projection). `emit` and ingest publish on both; `absorb`, which
  stores an event from a peer, on **all** only. A new subscriber is a
  reaction unless it only reads.
- **Late events.** A replicated event can be older (by id) than events
  already applied. Readers must not depend on arrival order: the messages
  projection is upsert-only and keeps selections in their own table; the gate
  and the schedule projection re-fold from the log in id order when one
  arrives late; the messages projection resumes at boot from the last `seq`
  it applied, not from its newest id. The gate's "no response" timeout is
  fired only by the server that asked the question.
- **Replication** (`events/peers.service.ts`). For each `LAIKA_PEERS`
  origin: read its node name from `/api/health`, then hold
  `GET <peer>/api/events?origin=<its node>&since=<cursor>&peer=1` and
  `absorb` each event. A peer serves only events it wrote, so nothing loops.
  The cursor is this log's newest id from that origin, minus ten minutes of
  slack (an event a client stamped before the peer's newest one can arrive
  there later); `absorb` drops what is already here. Peer streams carry a
  `: ping` every 30 s; 90 s of silence, a drop or a refused connection means
  reconnecting with backoff (1 s doubling to 30 s). A peer being down is
  normal: logged at debug level, and `/api/health` shows it `connected:
  false`. Events of a type this server does not know (a newer peer) are
  stored and forwarded untouched.
- **Ingest is idempotent by id.** A client that POSTs one message to two
  servers (failover, retry) gets `isNew: false` from the second once the id
  is in its log, local or replicated, and nothing reacts to it.
- **One message, one owner** (`events/peers.lookup.ts`). A client that lost
  its server mid-send posts the same id to the next one, which may not have
  it yet: the first stored it but has not replicated it, or the client never
  saw the 2xx. So before ingest owns a client event it does not have, whose
  UUIDv7 time is more than 2 s old (`RETRY_AGE_MS`: a fresh send is never
  that old), it asks every connected peer `GET <peer>/api/events/has?id=…`
  in parallel, 700 ms each, with the peer token when one is set. If one has
  it, the POST gets `isNew: false`, nothing is stored or reacts, and the
  event arrives through replication with its true origin. No answer in time,
  an error or no connected peer means "no one has it": ingest goes on as
  before. A fresh message asks no one, so the normal send path makes no
  network call. Still possible: two replies when the two servers cannot
  reach each other (a real network split, or the peer is not connected yet)
  while both are reachable to the client, or when the client's clock and the
  server's are more than 2 s apart (a client clock ahead makes a retry look
  fresh; one behind only costs a fresh send a round trip to the peers). A message no one reacted to at all cannot happen this way: a peer
  only counts if it already stored the message, and the one that stored it
  reacted.
- **Follow-ups fire on the thread's server**, whatever
  `LAIKA_RUNS_SCHEDULES` says: only the server that runs a thread folds its
  follow-ups, so only it fires them. It also answers a client's
  `ThreadFollowupCancelRequestedEvent` that reached a peer (it reads the
  **all** channel for that one event: it is the only server that can act on
  it). See [`docs/agent-threads.md`](./docs/agent-threads.md), "Follow-ups".
- **Wire contract.** `GET /api/health` → `{ status, node, version,
  nodeVersion, capabilities, runsSchedules, peers: [{ node, url, connected,
  capabilities }] }`. `GET /api/servers` → `{ node, servers }` (from `LAIKA_SERVERS`). On
  `/api/events` (SSE) and `/api/events/poll`: `node=<this node>&after=<seq>`
  replays by arrival order (the cursor that never misses a late event);
  `since=<uuidv7>` is the legacy id cursor and the fallback when `node`
  names another server; with neither, a full replay. `GET
  /api/events/has?id=<uuidv7>` → `{ has, origin }` for this server's log
  (400 for a malformed id). `origin=<node>&peer=1`
  is replication: that origin only, every type, no presence. A peer sends
  `Authorization: Bearer <LAIKA_PEER_TOKEN>` when one is set; a server with
  a token answers a `peer=1` stream without it with 401.
- **Env.** `LAIKA_NODE` (default `local`), `LAIKA_PEERS`, `LAIKA_SERVERS`,
  `LAIKA_CAPABILITIES`, `LAIKA_PEER_TOKEN` (secret), `LAIKA_RUNS_SCHEDULES` (default true; turn it off on
  all but one server, or every schedule fires everywhere; the Cron page keeps
  working), `HOST` (bind address, default every interface). Documented in
  `.envrc.example`.
- **State in the log.** Plugin key-value storage (`SkillStorage`), memory
  (`Memory`) and push subscriptions (`Push`) replicate like everything else:
  every write is an event (`StorageChangedEvent`, `MemoryChangedEvent`,
  `PushSubscriptionChangedEvent`) and each store is a projection of them,
  last write wins by event id, applied for local and replicated events
  (`projections/state.follow.ts`) and caught up from the log at boot. Deletes
  are tombstones, so an older write that arrives late cannot revive a key.
  A local write reads back at once (`ctx.storage` serves it from an overlay
  until its event lands, a few milliseconds later). Rows from before this
  existed are emitted once at boot; the old `push-subscriptions.json` is
  renamed `.migrated` after. Memory events carry the text only; each server
  embeds it with its own MiniLM. Memory extraction and sending a push stay
  reactions of the message's origin, so nothing runs twice.
- **Approvals** are decided and run only by the server that parked them,
  from a press read on the all channel; see
  [tool policy and approvals](#tool-policy-and-approvals).
- **Sensitive events.** `StorageChangedEvent` (OAuth tokens),
  `PushSubscriptionChangedEvent` (device tokens) and `ActionRequestedEvent`
  (a parked tool call's args) are in
  `events/events.sensitive.ts`: they reach a peer only over a stream that
  presented `LAIKA_PEER_TOKEN`, and never a client. **Without the token,
  plugin storage and push subscriptions stay on the server that wrote them.**
- **Assets** stay files. `GET /api/assets/:filename` (and `Assets.locate`)
  asks each `LAIKA_PEERS` origin in order for a file this server lacks, saves
  it, then serves it. The request carries `?peer=1`, which a server answers
  from its own disk only, so a miss never fans out twice.
- **Not replicated**: MCP OAuth state (files under `MCP_STORAGE_DIR`) and the
  in-memory `SecretInbox`. Connect an MCP server on each server that needs it,
  or give every server its token in the environment (`mcpTokenEnv` in
  `registerPlugin`'s options), which needs no sign-in.

#### capabilities

Some servers can do what others cannot (the laptop drives its own apps).
The user talks to whichever server answers first, so a plugin that needs
such a thing runs where it can, or says plainly that it cannot right now.
Implementation: `plugins/plugins.remote-dispatch.ts`.

- **What a server has**: `LAIKA_CAPABILITIES` plus its platform, `macos` or
  `linux`, added on its own. `/api/health` reports them; `Peers` reads each
  peer's on every (re)connect and keeps them with whether it is connected
  (`events/peers.directory.ts`).
- **What a plugin needs**: `registerPlugin(name, triggers, { requires:
  ["mac-apps"] })`, all of them. A SKILL.md says it with a top-level
  `requires: [mac-apps]` or `cap:mac-apps` in `metadata.laika-requires`.
  Every server still loads every plugin and trains the classifier on it, so
  routing is the same everywhere. A SKILL.md this server lacks capabilities
  for is unavailable to its own agent; its `/name` command still routes.
  `SKILL_REMOTE_HOST` / `SKILL_REMOTE_SKILLS` work as before, separately.
  A plugin's shared `tools` (§7) are offered only on a server that meets its
  `requires`; elsewhere the main agent and threads don't see them (no
  remote tool calls yet).
- **Addressed dispatch.** When a server is about to run a handler (message,
  command, event or schedule) whose `requires` it does not meet:
  - a connected peer meets them: it emits `PluginDispatchRequestedEvent {
    target, skill, handler, trigger, eventId }` chained off the triggering
    event, and runs nothing. The first qualifying peer in `LAIKA_SERVERS`
    order wins (then `LAIKA_PEERS` order).
  - a peer meets them but is not connected: it replies from here, naming
    what is missing and the server that has it. No peer meets them: the
    same, saying none offers it. Schedule and event triggers log instead
    (an event handler's reply would be an event too).
- **The one exception to the origin rule.** The target runs a request on
  ABSORBING it, if it is addressed to its own node: the same handler its
  own dispatcher would run, with the triggering event read from its own log
  (it replicates first: same origin, lower id, and `Events.publish` hands an
  event to readers before reactions), under causation = the request. Its
  replies are its own events and replicate back. A request addressed to
  another node is never run; a request runs at most once (only a new absorb
  publishes it, so neither a restart nor a replay re-runs it); one more
  than five minutes old when it arrives (a peer that was asleep) is dropped
  with a logged reason.
- **Thinking.** The asking server shows "Asking <node>…" and clears it when
  the target's reply (or `SkillFailedEvent`) to the request replicates back;
  if none comes, the existing `THINKING_TIMEOUT_MS` watchdog clears it and
  says so. The target's own progress text is not relayed.

---

## 6. event vocabulary

Two layers:

- **Wire events** in `packages/shared/events.ts` (`@laika/shared/events`). These cross the network. `BaseEvent<D>` with `id`, `type`, `causationId`, `timestamp`, `source`, `data`. UUIDv7 ids double as the sync cursor.
- **Plugin-defined events**, declared in each plugin file and registered into the runtime registry at load:

  ```typescript
  class DigestRequestedEvent extends BaseEvent<{ topic?: string }> {
    static readonly type = "DigestRequestedEvent";
  }
  export default registerPlugin("digest", handlers, {
    events: [DigestRequestedEvent],
  });
  ```

The `CLIENT_EMITTABLE` allowlist (`packages/shared/events.ts`) rejects any client-posted event whose type isn't whitelisted. It holds `MessageCreatedEvent`, `AppStateResetRequestedEvent`, `MessageActionSelectedEvent` (a button pressed, in the app or on a notification, or the × that dismisses a question), `ThreadCancelRequestedEvent`, `ThreadMessageSentEvent` and `ThreadFollowupCancelRequestedEvent`; plugins add their own via `registerPlugin(name, handlers, { clientEmittable: [...] })`.

### the answer while it is written

Two event types are broadcast and never stored (`Events.publish`, `EPHEMERAL_TYPES` in `http/routes/events.ts`): `ThinkingEvent`, the status line, and `MessageStreamEvent`, the draft of the answer being written. Only the clients connected to the server that runs the handler get them; nothing is replayed.

- **Where it comes from.** `LanguageModel.chat({ onText })` reads the vendor's stream (Anthropic and Gemini; the other adapters answer at once and never call it) and returns the same response either way. `Agent.run({ onText })` passes each turn's text on, and `""` when a turn went on to call tools: what it wrote before them was no answer.
- **Where it goes.** `Thinking.writer` gives a `DraftWriter` under the caller's causation: `push(text)` broadcasts `{ text }`, the whole text so far, at most once per 50 ms, and `close` stops it. The main agent and a plugin's `ctx.agent.run` (unless `brief: false` or `stream: false`) write through one, and close it before the reply is emitted.
- **How it ends.** The stored `MessageCreatedEvent` is the answer; the apps replace the draft with it and go on from the text they had (`packages/client/README.md`, "words fade in"). A draft nothing replaces goes when the status clears. A client that saw no draft (another server ran the handler, an older app) shows the message alone.

### questions: one prompt, checked in one place

An assistant message that asks something has a **prompt**
(`packages/shared/message.prompt.ts`): its buttons (`{ id, label, role? }`)
and the rules its answer follows. `promptOf(data)` gives it: the message's
explicit `prompt`, else the strict preset from `callInvite`, else the loose
preset from `actions`, else null. Every server site reads these rules, never
the kind of message:

| rule | loose (`actions`) | strict (`callInvite`) | read by |
| --- | --- | --- | --- |
| `match` | `loose`: labels, then the model | `exact`: its own label only; an answer naming no button is rejected | classifier (`answerTarget`), `acceptAnswer` |
| `closedByOtherMessages` | yes: a reply matching no button closes it (`selected: null`) | no: the reply goes on as a message, the prompt stays open | classifier |
| `firstAnswerWins` | no | yes | `acceptAnswer` (ingest) |
| `lateAnswersIgnored` | no | yes | `acceptAnswer` (ingest) |
| `cancelledByHandlerFailure` | yes, by its own plugin's failure | no | dispatcher |
| `timeoutMs` | `answerTimeoutMs`, else 10 min | `answerTimeoutMs`, else 60 min | gate, ingest |
| `pushCategory` | none | `LAIKA_CALL_INVITE` (or `_NO_SNOOZE`); an approval: `LAIKA_APPROVAL` | push (`pushButtonsOf`) |
| `capturesComposer`, `answerableAfterReload` | yes, no | yes, yes | the clients (`activePromptOf`); classifier: a prompt with `capturesComposer: false` is never answered or closed by typing |

- **A typed answer.** A prompt may carry `input: { placeholder }`: the
  clients then show a text field, and its answer is
  `MessageActionSelectedEvent { messageId, selected: null, text }` (no
  `buttonId`). A prompt with `input` may have no buttons at all; any other
  prompt needs one (`promptOf` is null for an explicit prompt with neither,
  and the gate opens no question for it). A thread's question
  (`threadQuestionPrompt`) is the one preset with `input` so far.
- **One check.** `acceptAnswer(prompt, { answered, deadline }, { selected,
  buttonId?, text? }, now)` accepts an answer or rejects it as
  `unknown_button`, `no_input` (typed text to a prompt without `input`),
  `late` or `already_answered`. Ingest runs it on every posted
  `MessageActionSelectedEvent`: `unknown_button` and `no_input` are
  rejected, the other two are taken as a no-op (`isNew: false`). The gate
  runs it too, so an answer naming no button of an exact prompt (or typed to
  one without `input`) never closes it. An accepted typed answer comes back
  as `{ accepted: true, button: null, text }`, trimmed.
- **The gate** (`gate/`) holds every open question, oldest first, with its
  prompt, deadline (`promptDeadline`: the message's timestamp plus
  `timeoutMs`), origin and the plugin that asked it (`askedBy`). Its timer
  waits for the earliest deadline among the questions this server asked,
  and expires each one past due with `selected: null`; another server's
  question is left to that server.
- **Which question a reply answers.** Newest first, by each prompt's rules;
  a reply whose `causationId` names an open question (a button pressed on
  that message) answers that question alone.
- **A failing handler** cancels only the open questions its own plugin
  asked whose prompt is `cancelledByHandlerFailure`.
- **Wire compatibility.** A message with an explicit `prompt` also carries
  `actions` (its labels) and `answerTimeoutMs`, so clients that read only
  those still draw it. `MessageActionSelectedEvent` takes an optional
  `buttonId`; an old client sends `selected` alone, and the button is found
  by its label. Derived button ids: `"0"`, `"1"`, … by position for
  `actions`; `answer`, `snooze`, `decline` for `callInvite`. An approval
  card is the exception: it carries no `actions`, so a client that cannot
  draw its card shows the text and cannot press a button by label (a
  decision needs the button's id).

### tool policy and approvals

A tool that changes something can wait for the user's yes. Its **policy**
says what it may do without asking:

| policy | a call | set by |
| --- | --- | --- |
| `free` | runs | `policy: "free"`, or `readOnly: true` |
| `ask` | is parked: the user gets a card with Approve, Deny and Always allow, and it runs once, with the same args, after Approve; under an "Always allow" rule it runs at once, logged | `policy: "ask"` |
| `always-ask` | as `ask`, every time: its card has no Always allow, and a rule for it is ignored | `policy: "always-ask"` |
| `never` | is refused; the tool is offered to no model, no thread, no `use_tool` and no `ctx.ownTools()` | `policy: "never"` |

A tool with neither `policy` nor `readOnly` gets `LAIKA_TOOL_POLICY_DEFAULT`
(`free` or `ask`; `free` for now, `ask` once every tool is tagged). So do the
tools of an MCP server a handler connects to, except those the server marks
read-only (`annotations.readOnlyHint`), which are `free`; a plugin names the
ones that must ask with `ctx.mcp.connect(urls, { policy: (tool, hints) =>
tool.startsWith("delete") ? "ask" : undefined })`. `registerPlugin` rejects an
unknown policy and `readOnly` with `ask` or `always-ask`; the MCP `policy`
callback may return any of the four. Core's own tools (the instruction
skill tools, the thread tools, introspection) are not gated.

**Enforcement, in one place.** `bindPluginTool` reads the policy when the tool
is called, so every path is covered: the main agent, threads, `use_tool`, a
handler's `ctx.agent.run`, `ctx.ownTools()` and live calls (which take only
`readOnly` tools, so never ask). An `ask` call does not run. The binding
parks it through the `ActionGate` reference (`actions/actions.gate.ts`) and
returns a success at once: `{ status: "waiting_for_approval", actionId,
note }`, the note telling the model the user was asked and that it must not
retry or say it was done. Nothing blocks, so a parked call holds back no other
message. Without the actions service (a test runtime) the gate refuses an
`ask` call: it fails closed. A call can only be parked when it can be run
again after a restart: a registered tool (by id) or an MCP tool (server and
name). A handler's ad-hoc tool marked `ask` is refused, with a hint to
register it.

**The flow** (`actions/`, a Statechart Quartet like the gate):

1. The parking server emits `ActionRequestedEvent` (its id is the action id):
   the tool's id and target, its owner, the exact args encoded through its
   schema, `argsHash` (SHA-256 of their canonical JSON), the policy, the
   origin (`chat`, `thread` with its id, `handler`, `call`), `expiresAt`
   (one hour) and its own node.
2. It posts ONE assistant message caused by the request: `content` is a
   readable fallback (`Approve delete_task? id: 42 · title: Buy milk`),
   `prompt` is the approval prompt (buttons `approve`, `deny` and, unless the
   tool is `always-ask`, `always` ("Always allow"), `exact`,
   first answer wins, late answers ignored, `capturesComposer: false`,
   answerable after a reload, a one-hour timeout), and `metadata.card` is the
   card (`@laika/shared/message.card`): the tool's title, 🔐, its plugin,
   tone `warning`, and one `keyValue` row per top-level arg (nested values as
   JSON; never markdown). `metadata.actionId` names the action. Its prompt
   names `pushCategory: LAIKA_APPROVAL`, so its push has Approve and Deny
   buttons (never Always allow: the category has no `always` role, and
   `pushButtonsOf` pairs each category action with the button of its role) and says what is asked in one line (`content`, clipped): see
   "push notifications" below.
3. The clients draw the card; its buttons post `MessageActionSelectedEvent {
   messageId, selected, buttonId }`. The actions service turns one into
   `ActionDecidedEvent` only when the event's `source` is `client` (ingest
   sets it on everything it lets in; the classifier, the gate's timeout and a
   plugin's `ctx.emit` are all `server`) and it names `approve`, `deny` or
   (not for `always-ask`) `always`.
   Typing never answers the card: the classifier skips a prompt that does not
   capture the composer, and the gate holds nothing back for it. The first
   decision wins; a second is ignored.
4. Approve: `ActionStartedEvent` is written BEFORE it runs. The stored args
   are decoded through the tool's schema again and run verbatim through the
   registered tool's own `execute` (which does not go through the binding:
   nothing a caller sets can skip the gate). Then `ActionFinishedEvent` (`ok`
   or `error`, the result cut to 2,000 characters). Expiry is checked again
   first. A tool that is gone (plugin removed, or reloaded without it) or now
   `never` finishes as `error`.
5. Deny, or no answer within the hour (`ActionExpiredEvent`, a deny): one
   short line says it was not done, so the model reads that too.
6. After a yes: for `chat` the main agent runs a turn with the result (as
   when a thread ends); for `handler` and `call` the result is one short
   assistant message caused by the request, in the main chat. For `thread`
   nothing goes to the main chat: the thread's run ended waiting on the call
   (`needs_input`, see "thread questions" below), and how the call ended
   (ran with its result, failed, denied, expired or unknown) is sent to the
   thread as a `ThreadMessageSentEvent` (`actionId` set, caused by the
   request), which resumes it. Step 5's line is not posted for a thread's
   call either.
7. A restart: a waiting call keeps its deadline; an approved call that had not
   started runs; a started call that never finished becomes `unknown`
   (`ActionFinishedEvent` with outcome `unknown`): the user is told and it is
   never retried.

**The log.** `GET /api/actions?limit=50`: the parked calls, newest first, each
with its status, decision, outcome, card message and `cause` (the message up
its causation chain it came from). Args are the shown ones only. A call a
rule let through is listed too, with `decidedBy: "rule"` and its `ruleId`
(and no card message). The log is served only by `/api` itself, never in an
event: the apps' Approvals screen fetches it.

**Rules ("Always allow").** The card's third button, `always`, approves the
call as Approve does and sets a rule for its tool, whatever the args (no
argument matching). The server that parked the call writes
`ActionRuleSetEvent { ruleId, toolId, title, owner, setBy }` (`setBy` the
action), caused by the decision. From then on the binding asks the gate
(`ruleFor(toolId)`) before parking an `ask` call: under a rule it runs at
once, like `free`, but logged: `ActionRequestedEvent` with `decidedBy:
"rule"` and `ruleId` (the stored args as for any gated call), then
`ActionStartedEvent`, the run, `ActionFinishedEvent`; no card, no outcome
line, no turn (the caller has the result). A rule's call cut off by a
restart before it started finishes as `error`, never run again.

- **Only the user sets one.** Rules are folded from the log at boot like
  Schedules (`rulesOf` in `actions/actions.actions.ts`), and a rule counts
  only when it names the user's own press: a `source: "client"`
  `MessageActionSelectedEvent` with `buttonId: "always"`, the
  `ActionDecidedEvent` it made, and the rule written by the same server as
  that decision. A rule event a plugin emits (`ctx.emit`) or anything with
  `source: "server"` counts for nothing. Neither rule event is
  client-emittable.
- **Removing one.** `DELETE /api/actions/rules/:ruleId` writes
  `ActionRuleRemovedEvent { ruleId }` (404 for no such rule); the tool asks
  again. `GET /api/actions/rules` lists the rules in force, oldest first.
- **Several servers.** Both events replicate (they hold no args, so they are
  not sensitive): a rule set on one server holds on all. The fold is
  order-free: a rule that arrives before the press it names counts once the
  press arrives; a removal that arrives first wins.
- **`always-ask`** ignores a rule set before the tool became `always-ask`.

**Several servers.** Only the server that parked a call decides, runs or
expires it: it hosts the call's live actor. The decision is read from the
**all** channel (a button pressed on a client of another server reaches this
one by replication), like follow-up cancels and snoozed invitations; another
server's fold sees the same events and does nothing. A call's own events all
come from its parking server, so a fold applies them in `seq` order as they
arrive. `ActionRequestedEvent` is a sensitive event (its args may hold a
token or a password the model passed along): it reaches no client, and a
peer only with `LAIKA_PEER_TOKEN`. Without the token a peer has the card, the
decision and the outcome, and its `GET /api/actions` does not list the call.

**Not covered.** Only tool calls are gated. A handler's own code acts without
asking: `ctx.bash`, `fetch`, `ctx.http`, `ctx.emit`, `run_script` of an
instruction skill. A rule allows a whole tool; there is no rule for some of
its arguments only.

---

## 7. authoring a plugin

A plugin is a single TS file at `<repo-root>/plugins/<name>/<name>.plugin.ts`:

```typescript
import {
  registerPlugin,
  onMessage,
  onCommand,
  onSchedule,
} from "laika/plugins";

export default registerPlugin("weather", {
  current: onMessage(
    ["What's the weather?", "How's the weather?", "Is it raining?"],
    async ({ reply, ai, logger }) => {
      const data = await fetchWeather();
      await reply(await ai.generateText(`Summarize: ${JSON.stringify(data)}`));
    },
  ),

  forecast: onCommand("forecast", async ({ args, reply }) => {
    await reply(`Forecast for ${args}: ...`);
  }),

  morningDigest: onSchedule("0 7 * * *", async ({ emit }) => {
    await emit({ type: "DigestRequestedEvent", data: {} });
  }),
});
```

#### picking the model

A handler can name the model alias it runs on. `fast`, `default` and `smart` are set by `LANGUAGE_MODEL_FAST`, `AI_PROVIDER` and `LANGUAGE_MODEL_SMART`; an alias nobody set is the default model.

```typescript
current: onMessage(["What's the weather?"], async ({ reply, ai }) => {
  await reply(await ai.generateText("Phrase this forecast: ..."));
}, { model: "fast" }), // ctx.ai and ctx.agent in this handler use `fast`

plan: onMessage(["Plan my week"], async ({ reply, agent, ownTools }) => {
  const run = await agent.run({ goal: "...", tools: ownTools(), model: "smart" }); // the call wins
  await reply(run.answer);
}),
```

- `onMessage(..., { model })` and `onSchedule({ cron, model }, ...)` set the handler's alias. `ctx.agent.run({ model })` and `ctx.ai.generateText(prompt, { model })` set one call, and win over the handler's.
- A `model` that is not an alias is a model id of the default vendor, as before.
- Pick `fast` for legwork: phrasing a result, polling, one-shot extraction. Leave `default` for everyday questions and tool use. Pick `smart` for hard reasoning and careful writing, where a wrong answer costs more than the tokens.
- Each run logs one line, e.g. `LanguageModel run: alias=fast model=gemini:... plugin=weather.current tokens in=812 out=64`. A `generateText` line has no tokens.
- Under `AI_PROVIDER=fake` every alias is fake.

A plugin that needs something only some servers have (a desktop's apps, a speaker) says so, and every server routes to it but only one that has it runs it (see "capabilities" in §5):

```typescript
export default registerPlugin("safari", handlers, { requires: ["mac-apps"] });
```

#### tools for Laika and her threads

A handler's own `agent.run` tools stay inside that handler. To let the main agent (the conversational fallback) and the threads it spawns use a tool, share it:

```typescript
import { Schema } from "effect";

export default registerPlugin("units", handlers, {
  tools: [
    {
      name: "convert",
      description: "Convert a length between metres and feet.",
      parameters: Schema.Struct({ value: Schema.Number, to: Schema.Literals(["m", "ft"]) }),
      execute: async ({ value, to }, ctx) => {
        ctx.logger.info(`convert ${value} to ${to}`);
        return to === "ft" ? value / 0.3048 : value * 0.3048;
      },
    },
  ],
});
```

- It is offered as `units__convert` (`<plugin>__<tool>`; the tool's own name is `[a-z][a-z0-9_]*`, unique in the plugin), described as `[plugin units] …`. Two plugins whose names collide: the first loaded keeps it.
- `execute(args, ctx)` gets the plugin's capabilities. Return a value for the agent; a throw becomes the tool's error result, which the agent sees and can act on.
- A thread spawned without a `tools` list gets every shared tool; `spawn_thread` accepts their names in `tools`.
- With `requires`, a server that lacks them doesn't offer the tools.
- `readOnly: true` says the tool changes nothing, here or anywhere else. It is your promise; live voice calls take only tools that make it, and it runs without asking.
- `policy: "free" | "ask" | "never"` says what it may do without asking the user; `title` names it on the approval card, and `redact(args)` decides what the card and the log show of its args. See [tool policy and approvals](#tool-policy-and-approvals).
- Past 12 shared tools in a run, they are found (`find_skills`) and called through one `use_tool`, rather than sent with every message. See `plugins/plugin-tools.ts` and `docs/agent-threads.md` §8.
- `visibility: "plugin"` keeps a tool for the plugin itself. It is registered as `<plugin>__<tool>` like the others, but the main agent, threads, `use_tool`, `find_skills` and call modes never see it. The default is `"shared"`.
- `pinned: true` keeps a shared tool a tool of its own when the shared tools are many enough to be found through `find_skills` and called through `use_tool`. It is also offered to every plugin's own agent whose answer is for the chat (`ctx.agent.run` without `brief: false`). For the few a model should reach for unprompted (the `image` plugin's `draw` and `generate`).
- `ctx.ownTools()` gives a handler its plugin's registered tools, both visibilities, under their bare names and already bound to its context, ready for `ctx.agent.run({ goal, tools: ctx.ownTools() })`.

Every tool call goes through one function, `runToolCall` in `core/agent.tool.ts`: it finds the tool, decodes the args against its `parameters` (skipped when it has `inputSchemaJSON`), runs it, and returns an outcome that never fails (`ok` with the output, or a `kind`: `unknown`, `invalid_args` or `failed`). The agent loop, live calls (`calls/calls.tools.ts`, which add a 30 s timeout) and `use_tool` word that outcome their own way. A plugin's tool becomes an agent tool in one place, `bindPluginTool` (`plugins/plugin-tool.binding.ts`), which keeps its `owner` (the plugin) and `readOnly` and enforces its policy; the registry's `registeredTools` lists every registered tool by id, shared or not.

A plugin that needs its own npm packages ships a `package.json` in its folder (no `main` needed: the plugin is still `<name>.plugin.ts`). The root `npm install` installs it (`scripts/install-plugins.sh`, for `plugins/` and `~/.config/laika/`), and Node resolves the plugin's imports from its own folder first, then `NODE_PATH`, then the root tree.

#### routes and request headers

A plugin can serve HTTP: an OAuth callback, a webhook, an endpoint another service calls. Declare it in the options and the plugin owns it end to end, with nothing added to core:

```typescript
export default registerPlugin("myservice", handlers, {
  routes: [
    {
      method: "POST",
      path: "/public/myservice/webhook", // or /api/…, behind the auth proxy
      handler: async (request, ctx) => {
        const raw = await request.text(); // verify a signature over the raw body first
        await ctx.emit({ type: MyEvent.type, data: { ... } });
        return Response.json({ ok: true });
      },
    },
  ],
  // Sees the (lower-cased) headers of every request, e.g. a token an auth proxy forwards.
  onRequest: (headers) => { /* … */ },
});
```

- `path` must start with `/api/` or `/public/`, and is matched exactly. Core's own routes are static paths and always win; between plugins, the first to load keeps a path.
- `handler` gets a web-standard `Request` and the usual handler context (`emit`, `reply`, `ai`, `storage`, `logger`, …) and returns a `Response`. Events it emits start a new causation chain. A throw becomes a 500.
- `/public/*` is the carve-out the auth proxy leaves open, so a route there must authenticate its caller itself (a signature, a shared secret) before acting.
- `onRequest` must be fast and must not throw; it runs before every handler (`http/routes/plugins.ts`).

#### drawer panels

A plugin can add a panel to the apps' drawer, under the conversation and its threads. `sidebar` is a provider the server calls on demand, each time `GET /api/sidebar` is asked (when a drawer opens), so the panel shows how things are now:

```typescript
export default registerPlugin("ci", handlers, {
  sidebar: async () => ({
    title: "Builds",
    rows: [{ id: "42", title: "main", detail: "failed 3 min ago", dot: "failed", send: "why did build 42 fail?" }],
  }),
});
```

- It answers one `SidebarPanelContent`, a list of them, or `null` (types in `@laika/shared/sidebar`, re-exported by `laika/plugins`). A row's `dot` is `running`, `waiting`, `failed` or `idle`; `send`, when set, is what a tap sends as the user's message.
- The route calls every provider at once, 3 seconds each. One that throws, times out or answers something malformed contributes no panel and is logged; the route still answers 200 with the rest, in plugin order, each panel tagged with its `plugin`.
- It sanitizes the answer: rows without a string `id`/`title` are dropped, `detail` defaults to `""`, an unknown `dot` becomes `idle`, `send` is kept only if non-empty (2000 characters at most), a panel keeps at most `SIDEBAR_PANEL_MAX_ROWS` rows, and a panel without a title is dropped.
- A plugin whose `requires` this server lacks is not called (`plugins/plugin-sidebar.ts`, `http/routes/sidebar.ts`).

#### live voice calls

A plugin can define a kind of live voice call, a **call mode**. The user talks to a realtime voice model; the server owns the clock, the transcript and the tools (`calls/`). The mode says what the call is about:

```typescript
export default registerPlugin("standup", handlers, {
  calls: [
    {
      id: "daily", // clients see "standup__daily"
      title: "Daily standup",
      language: "en-US",
      durationSec: 8 * 60,
      maxExtendSec: 240, // the user may add time, 2 minutes at a go
      phases: [
        { id: "done", title: "What got done", at: 0, nudge: "Ask what got done." },
        { id: "next", title: "What is next", at: 0.6, nudge: "Move on to what is next." },
      ],
      tools: ["issues__list"], // full names, readOnly tools only
      briefing: async ({ storage }) => ({
        system: "You run a short standup. One question at a time.",
        context: storage.get<string>("yesterday") ?? undefined,
      }),
      onEnded: async (call, { reply }) => {
        await reply(call.bookmarks.map((b) => `- ${b.summary}`).join("\n"));
      },
    },
  ],
});
```

- **A call only reads.** Speech gets misheard and nothing is confirmed on a call. A mode that lists a tool not marked `readOnly` is refused when plugins load (its own tool: `registerPlugin` throws; another plugin's: the mode is left out, with an error in the boot log). When a call starts, its tools are filtered again, and a name no plugin offers is logged and skipped.
- **Every call also has** `get_call_timer` and `bookmark_insight(category, summary)`, which keeps a line for `onEnded`.
- **`briefing`** runs before each call (30 s at most) with a handler's usual context, minus `reply`. **`onEnded`** runs after it however it ended, with `reply` too; check `call.reason`. A throw there is logged.
- **Phases**: `at` is a fraction of the limit; `title` is what a person reads (default: the id), sent to clients with the mode. The model is told each `nudge` silently as its phase begins; the opening one goes with the greeting. It is also told to wrap up at 90 s left and to say goodbye at 30 s.
- **The end**: at the limit the call ends once the model stops talking, or 35 s later at most.
- **A dropped connection** does not end the call at once: the client has 30 s to take it back, with the clock running. After that `call.reason` is `dropped`, and `durationSec` counts up to the drop.
- **A call is a thread while it lasts** (`docs/agent-threads.md` §14). As it goes live, the server logs a `ThreadStartedEvent` with `kind: "call"`, a `#name` made from the mode's title, and the call's id; `call_started` and `call_ended` carry it as `threadId`. No agent runs for it and it takes no `THREADS_MAX` slot. The call's end ends it: completed with one line (`Call ended after 12:04 · 2 bookmarks`), or failed for `reason: "error"`, never as a turn in the main conversation. Stopping the thread (`ThreadCancelRequestedEvent`, from any device) hangs up like the client's End. A message to it waits for the call to end, then runs as a text thread that reads the call's transcript while its asset lasts; the transcript itself never goes into the log.

**Inviting the user.** A plugin can ask the user to a call, from any handler or tool, with `ctx.call.invite(mode, options?)`. `mode` is one of the plugin's own modes, by its short id; another plugin's mode, or one this server doesn't offer, rejects with a `CallInviteError`.

```typescript
standup: onSchedule({ cron: "0 9 * * 1-5" }, async ({ call, logger }) => {
  const result = await call.invite("daily"); // or { text, answer, snooze, decline, snoozeMinutes, maxSnoozes, expiresMinutes, snoozeReply }
  if (!result.sent) logger.info(`no invitation: ${result.reason}`);
}),
```

- It sends one assistant message with `callInvite` set (`packages/shared/call.ts`) and three buttons: answer, snooze, decline (defaults "Answer", "Later", "Not now"; pass your own labels in another language). The usual push for assistant messages notifies the user; there is no quiet-hours gate, so pick the schedule's hours yourself. On the iPhone its notification has the buttons Answer, Later (while a snooze is left) and Not now: the push carries an APNs category (`LAIKA_CALL_INVITE`, or `LAIKA_CALL_INVITE_NO_SNOOZE`) and, in `data`, the message id, the node that sent it, `buttons` and the three labels under `callInvite` (`pushPayloadFor`, `plugins/push-subscriber.ts`; see "push notifications"). It is still an ordinary alert, marked time-sensitive.
- **An open invitation never takes the composer.** Only its exact label (trimmed, any case) answers it; anything else the user types goes on as an ordinary message (commands, classifier, plugins), or to an ordinary question beneath it, and the invitation stays open. A question asked after it is answered first, as usual, and the invitation is back on top once that one closes (`answerTarget`, `plugins/classifier-subscriber.ts`). A failing handler withdraws its own plugin's ordinary questions, never an invitation. These are the strict prompt's rules: see [questions](#questions-one-prompt-checked-in-one-place).
- **Answer**: the client starts the call. **Not now**, or no answer within `expiresMinutes` (default 60): nothing more. Laika never invites again on her own.
- **Later**: Laika says when she'll ask again (`snoozeReply`, `{when}` is "at 18:45" when `TZ` is set, else "in 15 minutes"; `null` says nothing) and the invitation comes back after `snoozeMinutes` (default 15) as a new message, with one snooze less. `maxSnoozes` (default 2) is how many; the last one has no snooze button (`callInvite.snooze: null`); 0 means none at all.
- It resolves `{ sent: true, messageId }`, or `{ sent: false, reason }` without sending: `call_live` (a call is on this server), `open` (an invitation to this mode is unanswered) or `snoozed` (one will come back by itself).

The rest, for working on core:

- **Invitations** (`calls/calls.invites*.ts`) are a projection of the log, no event type of their own: the invitation's state rides on its message (`metadata.callInviteState`), a snooze is the user's `MessageActionSelectedEvent`, and the message that brings it back names it (`snoozedFrom`). The **server that sent the invitation** brings it back, wherever the user answered: it ran the plugin, so it has the mode, and its gate expires the invitation. Other servers fold the same snooze and leave it. After a restart the fold re-arms pending snoozes; one that fell due while the server was down comes back at boot if less than an hour late, and is dropped otherwise. While a call is on, a due snooze waits for it to end.
- **The first answer counts.** A client's answer to an invitation that already has one, or is past its deadline, is accepted as a no-op at ingest (`events/events.ingest.ts`): a notification button pressed late changes nothing, on the server or on any client's card.
- **Protocol.** `packages/shared/call.ts`: one WebSocket at `/api/call`, binary frames for audio, JSON for the rest. `GET /api/call/modes` lists the modes. Browsers don't apply CORS to WebSockets, so the route checks `Origin` itself: its own host, `PUBLIC_URL`, `LAIKA_SERVERS`, loopback, or none (a native app).
- **One call at a time per server.** A second `start` gets an `error` frame and is closed. So does one while a call waits for its client to come back.
- **Resume.** When the socket goes away the call stays for `CALL_RESUME_GRACE_SEC`. The clock runs and can end it, the model is cut and told to wait, its audio is dropped, and tool results are held, since it would answer them aloud. A new socket whose first frame is `resume` with the call's id and token (from `started`) becomes the client: it gets `resumed`, then the `tool` and `bookmark` frames it missed. Transcript turns are not sent again. A refused `resume` gets `ended` with a `message`. A drop before `started` abandons the call.
- **Takeover.** A valid `resume` also wins over a socket that still looks open, as a network change leaves it. The old socket is closed without an `ended`, and nothing it sends later counts, its closing included: every client input on the queue says which client it is `from`.
- **One queue, one fiber.** Everything that happens to a call is an input on its queue (`calls.session.ts`), so its state needs no locks. The fiber belongs to `Calls`, not to the request, and so outlives the socket.
- **The model.** `RealtimeVoice` has two adapters: Gemini Live (`CALL_VOICE_MODEL`, `CALL_VOICE_NAME`, the `GOOGLE_GENERATIVE_AI_API_KEY`, whatever `AI_PROVIDER` is) and an offline one with `AI_PROVIDER=fake`. Reconnecting when Google ends a connection happens inside the Gemini adapter.
- **Events.** `call_started` and `call_ended`, emitted by the server holding the socket and sent to clients like any other event. Both carry the mode's `title`; calls logged before that field existed lack it, so a reader falls back to `mode`. The transcript is not in the log: `call_ended.transcriptAssetId` names a JSON asset with the whole call.
- **Retention.** `CALL_TRANSCRIPT_DAYS` (a positive integer; unset, empty, `0` or anything else keeps transcripts forever). When set, `call_ended` carries `transcriptKeptUntil` (epoch ms), and the call card hides its Transcript link from then on (worked out when the card is built; an older event without the field keeps its link). `calls/calls.retention.service.ts` runs on every server, 30 seconds after boot and then daily: it deletes its own copy of the asset named by each `call_ended.transcriptAssetId` older than that, and nothing else in the assets folder. It is housekeeping, not a reaction: no event, no fetch from a peer. `Assets.expire` also remembers the name until restart, so a read does not bring the file back from a peer that has not swept yet (after a restart the next sweep removes it again).

### your own plugins: `~/.config/laika`

Plugins and skills that only make sense for you don't live in this repo. The loader reads `plugins/` first, then your folder: `~/.config/laika/` (`$XDG_CONFIG_HOME/laika` when that is set). Same layout as `plugins/`: `<name>/<name>.plugin.ts` for a code plugin, `<name>/SKILL.md` (and its `scripts/`) for an instruction skill. A symlink to a checkout of your own works, so the folder can be its own git repo.

- To point Laika at another folder (a test, a second install), set `XDG_CONFIG_HOME`: the folder is then `$XDG_CONFIG_HOME/laika`. A missing folder is skipped.
- **Reload on change.** Editing, adding or removing a plugin or skill there restarts Laika (`plugins/plugins.watcher.ts`): the main program ends, every layer shuts down, the process exits 75, and `dist/start.sh` starts it again, re-reading `.envrc`. Files directly in the folder (a README, notes), `node_modules` and dot-paths don't count. Under `npm start`, `tsx watch` watches the folder and restarts instead. `PLUGIN_RELOAD=false` turns it off.
- The `laika/*` aliases resolve from any file, and `npm start` / `npm run start:dev` / `dist/start.sh` set `NODE_PATH` to Laika's `node_modules`, so a plugin's bare imports find the very copy core uses (one `effect`, not two).
- The first directory to define a name keeps it, so a local plugin can't shadow a repo one.

Triggers available (`plugins/triggers/`):

- `onMessage(examples, handler)`: embeddings + cosine match against `examples`. The classifier trains on `examples` at boot. Two features keep a leading imperative from being diluted by trailing content (see `core/classifier.service.ts`): it also scores the message's first few words (a "head window", `CLASSIFIER_HEAD_WORDS`, default 6), and an example ending in `...` is a **prefix anchor**. `"create a note ..."` embeds only `"create a note"` and matches it against the input's leading words, so anything the user types after still routes here. Use `...` anchors for verb-led intents; keep the anchor specific enough not to steal other plugins (`"create a note ..."`, not `"create ..."`).
- `onCommand(verb, handler, { slashOnly? })`: matches `"/<verb> <args>"` literally, and the bare verb too unless `slashOnly`.
- `onEvent(EventClass, handler)`: runs on every event of that type.
- `onSchedule(cron, handler)`: a cron expression.

Handler context (`plugins/plugins.context.ts`):

- `reply(text, opts?)`: emits a `MessageCreatedEvent` with role `"assistant"`, causation auto-propagated. `opts.attachments` sends files below the message (build descriptors with `assets`). `opts.actions` (+ `opts.answerTimeoutMs`) asks a loose question; `opts.prompt` asks one with its own rules (see [questions](#questions-one-prompt-checked-in-one-place)). The answer arrives as `MessageActionSelectedEvent` (`selected`: the label, or `null` for no response).
- `emit(event)`: emits any event.
- `ai.generateText(prompt)`: a completion from the configured `AI_PROVIDER`. Throws `LanguageModelError` on a missing key; handle it or let FallbackResponder cover.
- `bash.run(cmd)`: safe shell execution; throws `BashError` on non-zero exit.
- `memory.remember/recall/list/forget`: long-term memory (`core/memory.service.ts`). Short natural-language facts, embedded with MiniLM for semantic recall, deduped on write. Facts are also auto-extracted from user messages by `plugins/memory-subscriber.ts`, and the FallbackResponder injects relevant memories into general conversation.
- `assets.store(bytes, {mimeType, filename})` / `assets.storeMarkdown(content, filename)`: persist an attachment under `storage/assets` and get its `Attachment` descriptor back (served by `GET /api/assets/:filename`); pass it to `reply(..., { attachments })`.
- `logger.info/warn/error(...)`: structured log with plugin+handler annotated automatically.
- `eventLog.getById(id)`: read one event back, e.g. to walk a reply's causation chain to the message that started it.
- `call.invite(mode, options?)`: invite the user to a call in one of the plugin's own modes (see "live voice calls" above).
- Also there: `http`, `browser`, `agent`, `mcp`, `secret`, `storage` (a per-plugin KV) and `thinking(text)`. Their shapes are in `plugins/plugins.context.ts`.
- `agent.run` shows its answer in the chat while the model writes it (see "the answer while it is written"). Pass `stream: false` when the handler replies with something other than that answer as it comes.

### instruction skills: SKILL.md

An instruction skill is a folder in the [agentskills.io](https://agentskills.io/specification)
format: a `SKILL.md` (frontmatter `name` + `description`, then Markdown
instructions) with optional `scripts/`, `references/` and `assets/`. Laika reads
them from `plugins/`, then `~/.config/laika/`, then every directory in
`USER_SKILL_DIRS`. The repo comes first, and the first directory to define a
name keeps it. Code (`*.plugin.ts`) is imported from `plugins/` and
`~/.config/laika/` only, never from `USER_SKILL_DIRS`. Implementation:
`plugins/plugin-docs.ts`.

- **The routing-miss agent.** When the router matches nothing,
  `FallbackResponderLive` runs an agent instead of a plain reply. It sees the 5
  skills whose descriptions are closest to the message (MiniLM cosine) and has
  `find_skills`, `load_skill`, `read_skill_file` and `run_script`. If there are
  no instruction skills, it falls back to the old plain reply.
- **Scripts are the only thing a skill can run.** `run_script` executes a file
  from the loaded skill's own `scripts/`, with argv and no shell, cwd set to the
  skill folder, and a 60 s limit. There is no general shell, even when a skill
  written for a coding agent asks for one. The agent is told it isn't one.
  A thread runs a long script as a **background job** instead (`start_job`,
  see "agent threads"): the same file, resolved the same way
  (`resolveSkillScript`), with a 2 h limit and its output in a file.
- **`/<name>` commands.** A folder with no code becomes a slash-only command:
  - `/name` shows the description and the scripts.
  - `/name <script> args…` runs that script directly, with no model.
  - `/name <request>` runs the agent with the skill already loaded.
- **Remote skills.** The skills listed in `SKILL_REMOTE_SKILLS` run their
  scripts on `SKILL_REMOTE_HOST`, an SSH alias, instead of on the server. This
  is for skills that drive the apps of one specific machine, like a desktop
  browser.
  - The request goes as JSON on stdin (`{skill, args}`). The key on the far end
    is pinned to a forced command, and that end decides what runs.
  - A refusal comes back as an ordinary failed result, with the reason in
    `stderr`.
  - If the host is unreachable within 5 s, the result says so.
- **Readiness.** `metadata.laika-requires: "env:FOO bin:jq"` marks the skill
  unavailable, with the reason, when a variable or an executable is missing.
  An unavailable skill never reaches the agent, and its command says why.
- **Capabilities.** `requires: [mac-apps]` (or `cap:mac-apps` in
  `laika-requires`) keeps the skill to servers that have it: elsewhere the
  agent does not see it, and `/name` runs on a connected peer that has it
  (see "capabilities" in §5).

### push notifications: built from the message's prompt

Every assistant message this server wrote becomes a push
(`plugins/push-subscriber.ts`, local channel: a message is pushed by its
origin only, so two servers never notify it twice). Three parts, each on
its own:

| part | where | what |
| --- | --- | --- |
| payload | `pushPayloadFor` (`plugins/push-subscriber.ts`), pure | what the notification says, from the prompt |
| who | `notificationPolicy` (`core/push.policy.ts`), pure | which devices get it |
| transport | `Push` (`core/push.service.ts`) + `core/apns.ts` | APNs and web push (VAPID) |

**The payload contract** (the apps read it; don't change it). Every
notification: title `Laika`, the message's `content` clipped to 100
characters, `data.messageId`. A message with a prompt (`promptOf`) has its
body on one line. When the prompt's category has a button for each of its
actions (`pushButtonsOf(prompt)` from `@laika/shared/push.categories` is not
null), it also carries:

- `category`: `prompt.pushCategory`;
- `data.node`: the server to post the answer to;
- `data.buttons`: exactly `pushButtonsOf(prompt)`,
  `[{ actionId, buttonId, label, role }]`;
- for a call invitation, also `data.callInvite: { answer, snooze, decline }`
  (the labels; `snooze` null when none is left), which installed apps read.

When `pushButtonsOf` is null the notification is plain: no category, no
buttons. The app answers a tap by posting `MessageActionSelectedEvent {
messageId, selected: label, buttonId }` to `data.node`. There is no branch
per kind of message: a new category is a row in `push.categories.ts` and a
`pushCategory` on its prompt.

**Who gets it** is `notificationPolicy({ devices, isPresent, message })`:
one push per device (a device holding several clientIds gets it on the
newest), and none to a device with an open stream (see below). That holds
for approvals too. The message is an input so a later rule (a delivery
field, quiet hours) changes this function alone; today's rule does not read
it.

**APNs fields** (`apnsHeaders`, `apnsBody` in `core/apns.ts`):

| field | value |
| --- | --- |
| `apns-collapse-id` | the message id: a resend replaces the notification |
| `aps.thread-id` | `main` for the conversation; the thread's id for a message of an agent thread (`metadata.threadId`) |
| `aps.interruption-level` | `time-sensitive` for a message with a prompt. iOS treats it as `active` unless the app has the Time Sensitive Notifications entitlement |
| `apns-expiration` | a prompt's deadline (`promptDeadline`, epoch seconds): APNs drops it undelivered after that. Absent otherwise, as before |
| `aps.category` | as above |

Web push maps what has an equivalent (`webPushOptions`): `TTL` to the
prompt's deadline, `topic` (the message id without dashes, 32 characters)
so a resend replaces, `urgency: high` for a prompt. Thread and interruption
level have none. The JSON body is the same payload, `collapseId` included,
which a service worker can use as its `tag`.

**Withdraw when answered.** When a prompt is answered or expires (a
`MessageActionSelectedEvent`, on the all channel: the answer may come
through a peer), the server that notified it sends each APNs device it
reached a background push:

- headers `apns-push-type: background`, `apns-priority: 5`, no collapse id;
- body `{ "aps": { "content-available": 1 }, "data": { "withdraw": "<messageId>" } }`.

Only the server that sent the notification withdraws it: it remembers, in
memory, the APNs devices each prompt's push went to, until an hour past the
prompt's deadline. A restart forgets them (the notification then stays
until the app clears it), and a second answer withdraws nothing more. Web
push gets no withdraw: a browser must show something for every push
(`userVisibleOnly`), so a silent one would draw a generic notification.

What the app must do (iOS):

- enable the Background Modes capability, *Remote notifications*
  (`UIBackgroundModes: remote-notification`), or iOS never wakes it;
- in `application(_:didReceiveRemoteNotification:fetchCompletionHandler:)`,
  read `userInfo["data"]["withdraw"]`, and remove the delivered
  notifications whose `userInfo["data"]["messageId"]` is that id
  (`getDeliveredNotifications`, then `removeDeliveredNotifications`). The
  request identifier of a delivered notification is its `apns-collapse-id`
  (the message id) too, but matching on `messageId` does not rely on it;
- expect it to be late or dropped: iOS throttles background pushes and
  delivers none to an app the user force-quit.

### push notifications stop at the app you are looking at

`core/presence.service.ts` tracks which clients hold an open `/api/events` SSE
stream, and `notificationPolicy` (called by `Push.sendToAll`) skips those
clients. The definition of "using the
app" is that stream, which is a better signal than it sounds: while it is open
the client is rendering every message as it arrives, so a notification would be
announcing something already on screen.

On iOS it tracks the app lifecycle for free. Backgrounding suspends the JS,
the stream drops, the request scope closes, and push resumes; reopening the app
reconnects and silences it again. No foreground/background reporting, no
heartbeat, no native surface to keep in sync.

Two properties worth preserving if you touch it:

- **Per `clientId`, not global.** It is the same id the client registers its
  push subscription under, so each device decides for itself: a browser tab
  left open mutes that tab's web push and nothing else. Global presence would
  let one forgotten tab silence every device you own.
- **Refcounted, not a boolean.** Reconnects overlap on purpose (the client
  opens the new stream before the old one closes), and a boolean would be
  cleared by the departing connection, leaving a connected client marked
  absent and quietly un-notifiable.

`/api/events/poll` deliberately does _not_ mark presence: it is what the iOS
background-refresh fallback polls, and a background poll is not someone
reading.

### the two-tier router

`onMessage` routing is not the classifier alone any more. `core/router.service.ts`
puts two tiers in front of the dispatcher:

| tier              | what it is                                                                                                                         | when it decides                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| **MiniLM**        | the local embedder in `core/classifier.service.ts`                                                                                 | its top cosine is ≥ `ROUTER_FAST_PATH` (0.85) |
| **DecisionModel** | a remote _decision_ model (Jev or Gemini Decision, `DECISION_MODEL`): typed questions, calibrated probabilities, no generated text | everything below that                         |

The split is about what each tier can actually do. MiniLM compares sentence
_shapes_. That is why "write me a haiku about rain" scored 0.56 against the
weather examples, why a Portuguese sentence lands nowhere in particular, and
why every workaround in the classifier (the `<DATE>` normaliser, the head
window, the `...` anchors) exists to patch that from the outside. Jev reads the
message and answers a **Choice** over every registered intent plus a `none`
option, with a confidence that means what it says: 0.45 really is "I can't tell
these two apart", which a cosine score never was.

Measured with `npx tsx tools/route-check.ts`, which prints both tiers side
by side over 49 cases (the original 26, plus paraphrases, messages that must
_not_ route, and Portuguese):

```
MiniLM alone: 38/49   ·   router: 49/49
```

Four things worth knowing before changing any of it:

- **The fast path is the common case and costs nothing.** Above 0.85 no request
  is made at all, so a confident message is as fast and as offline as it always
  was. Only the uncertain middle band pays ~280ms.
- **Jev wins when confident; when it is not, both must agree.** Below
  `ROUTER_MIN_CONFIDENCE` (0.5) Jev cannot tell, and a weak MiniLM match is
  then a guess: it runs only when Jev's own pick is the same handler, and
  otherwise the message goes to the conversational responder. When Jev is off
  or fails, the classifier's own threshold decides. Above it Jev's answer replaces
  MiniLM's, _including_ when it answers `none` over a weak match. That override
  is what stops the haiku reaching the weather plugin.
- **Every tier degrades to the one below it.** No key, `TYPESAFE_ENABLED=false`,
  `AI_PROVIDER=fake`, a timeout, a 429: all of them land on "MiniLM decides".
  The e2e suite runs under `AI_PROVIDER=fake` and therefore never touches the
  network.
- **The intention chip still comes from MiniLM.** `POST /api/classify` answers
  the composer as you type and needs the per-word occlusion in
  `Classifier.attribute` (one embedding per word, which is only affordable
  locally). The chip is a local judgement; routing the sent message is the
  two-tier one, so the chip can differ from where the message ends up.

**Questions are batched, so speculative ones are free.** Everything in one
request is evaluated in parallel against the same state and in isolation, so
adding a question barely moves the response time and cannot cause context rot.
The escalation therefore also asks whether the message stands on its own. When
the remote tier did not run, the keyword list in `plugins/resolve-references.ts`
(`DEPENDENT_MARKERS`) still answers that.

The same trick pays for `plugins/memory-subscriber.ts`: fact extraction used to
run an LLM call on _every_ user message, and its own prompt says "most messages
have nothing; be strict". A Noul now gates it at about a thousandth of the cost.
The LLM still does the extraction itself: turning a message into a third-person
statement is generation, and Jev cannot generate.

**What must not go to Jev:** anything that generates text (replies, rewrites,
summaries) and anything code can compute exactly. Arithmetic, date comparison
and counting are documented failure modes of the model, not edge cases. The
date parsing in `core/entities.ts` stays exactly where it is.

`core/decision-model.service.ts` is the interface; each vendor is an adapter
picked by `DECISION_MODEL`:

- `jev` (default): `@effect/ai-typesafe`, used directly. `decision-model.jev.ts`
  flattens its `AiError` reasons into `DecisionModelError`.
- `gemini`: Gemini Decision (`gemini-decision-1`) over Google's Decisions API,
  with the `GOOGLE_GENERATIVE_AI_API_KEY`. Same three question types and answer
  shape; `decision-model.gemini.ts` renders the named state as labelled text
  sections, since that API takes text input, not JSON.
- `off`: routing and gating stay local.

The notes above were measured with Jev; re-run `npx tsx tools/route-check.ts`
before trusting the thresholds on another adapter.

### time expressions are normalised before classification

`core/entities.ts` replaces time expressions with placeholder tokens, on **both**
the registered examples and the incoming message, before either is embedded:

```
"remind me to buy milk tomorrow"        ->  "remind me to buy milk <DATE>"
"notify me to take medication at 8pm"   ->  "notify me … <TIME>"
"set a reminder for tomorrow at 9am …"  ->  "set a reminder for <DATETIME> …"
"remind me to drink water every hour"   ->  "remind me … <EVERY>"
"add a task to buy milk"                ->  unchanged
```

The problem it solves: to a sentence embedder, _"remind me to buy milk
tomorrow"_ and _"add a task to buy milk"_ are nearly the same sentence (short,
imperative, about milk). They were separated by **0.02 of cosine, on the wrong
side**, so a dated reminder routed to a task plugin. What actually
distinguishes them is that one carries a time. Normalising makes that the most
distinctive token in the sentence: the margin became **+0.054 the right way**,
and `tools/route-check.ts` went from 1/26 mis-routed to 0.

Three things to understand before changing it:

- **MiniLM has no idea what `<DATE>` means.** It tokenises as a couple of rare
  subwords with no learned meaning. This works because it makes the example
  sets _lexically consistent_ (every reminder example carries a placeholder
  and no task example does), not because the model understands the token. So
  the normaliser must run over the examples and the message, through the same
  function. **Normalise one side only and routing gets worse, not better.**
- **`Classifier.attribute` deliberately does NOT normalise.** It returns
  character offsets the composer marks up, and offsets into
  `"remind me to buy milk <DATE>"` address nothing the user can see. The cost is
  that it scores raw text against normalised examples, which makes a date look
  uninformative. Arguably correct, since the date is not what routed the
  message, `"remind me"` is.
- **compromise, not a regex.** It replaced a hand-rolled `HAS_DATE` whose month
  alternative `(jan|feb|mar|…)[a-z]*` has an unbounded tail, so `mar` matched
  **"mark"** (also `may`→"maybe", `dec`→"decide", `jan`→"janitor",
  `apr`→"apron"). Over 17 phrasings that regex gave **7 false positives** and
  compromise gave none. Separating `.times()` from `.dates()` is also what makes
  `<TIME>` distinguishable from `<DATE>` instead of one blunt flag.

The same grammar backs three parsers exported from `laika/plugins` for plugins
that need the **value** rather than a placeholder: `parseClockTime`,
`extractWhenPhrase`, `parseIsoDate`. They are **English-only**, so every caller
uses one as a first pass with its own parser behind it:
`parseClockTime(t) ?? parseTimeLoosely(t)`. A first-number regex reads
_"alarm at 7 in the evening"_ as 07:00; `parseClockTime` reads 19:00, and the
loose scan behind it still answers in Portuguese.

`tools/parse-check.ts` covers them, and asserts that Portuguese returns
**null**. The fallbacks are only correct while the parser declines instead of
guessing, so that property is the one worth pinning.

`plugins/resolve-references.ts` shares the same parse through
`hasTimeExpression`, so slot-filling and classification cannot disagree about
whether a message carries a time. That matters most in the direction the old
regex got wrong: a false positive there meant a reminder with **no** date was
handed to the handler as though it had one, and the user got a reminder for a
day they never named.

A failed parser load is reported at ERROR with 🚨 rather than degrading
quietly. A silent no-op here reverts routing to the bug this fixes while every
test that does not assert on a date keeps passing.

### the intention chip is drawn on the composer

`POST /api/classify` answers a draft with its ranked candidates, and the winner
also carries **`match`** (the character offsets, into the trimmed text, of the
words that actually carried the routing) plus the plugin's optional `emoji`:

```typescript
export default registerPlugin("weather", handlers, { emoji: "🌦️" });
//  composer shows:  what's the [weather 🌦️] in my town?
```

`emoji` defaults to none, and a plugin without one still gets the highlight:
the emoji is decoration on a finding, not the finding.

`match` comes from `Classifier.attribute`, which answers "why this plugin?" two
ways depending on how the intent was matched:

- A **`...` prefix anchor** is not a question. `"create a note ..."` matched on
  those three words alone, by construction, so the anchor's own width _is_ the
  span.
- Anything else is **occlusion**: drop one word, re-embed, see how far the score
  falls. The word whose absence costs most is the one doing the work, and the
  contiguous run of words that cost nearly as much is the phrase. "weather"
  scores against the weather examples and "my town" barely moves, so only the
  first is underlined.

Occlusion costs one embedding per word, so it runs **only for a winner above
the threshold** (80 to 150 ms for a 2 to 15 word draft, inside the 300 ms
debounce) and is skipped past `ATTRIBUTION_MAX_WORDS`: removing one word from
thirty changes nothing, and a long message has no crisp trigger phrase anyway.
When it declines, the client falls back to the old rail of `plugin · handler`
chips.

### agent threads

When the fallback agent (the **main thread**) meets a task that needs many
steps, it calls `spawn_thread` instead of doing it inline. The thread runs its
own agent loop on its own fiber, with its own model (`default`, `fast` or
`smart`, see `LanguageModels`), a subset of the main thread's tools (skills
and the tools plugins share, §7), and a
bigger budget (`THREAD_MAX_STEPS`, `THREAD_TIMEOUT_MS`). Its lifecycle is in
the log (`ThreadStartedEvent` → `ThreadStepEvent`s → completed | failed |
cancelled | interrupted); when it ends, the main thread runs again with the
result and tells the user. A thread the log shows running at boot is marked
interrupted and announced, never resumed. The user can also write to a thread
straight (`ThreadMessageSentEvent`, client-emittable), even after it ended:
the message queues while a run is going, then a `ThreadResumedEvent` starts
another run on the thread's whole conversation rebuilt from the log, and its
answer stays in the thread.

Every thread has a **name**, written `#trip-plan` (rules in
`@laika/shared/thread-names`), unique over every thread ever, and a one-line
description. Before spawning, the main agent calls `list_threads` and
re-uses a thread whose description fits with `send_to_thread`, even one
that ended long ago; it spawns only for a new topic. A message with a
`#name` never goes to a skill: a `#name` of an existing thread sends the
message to that thread (`threads/threads.hashtags.ts`, called from the
classifier before any skill routing) and Laika answers `→ #name`; a name no
thread has goes to the main agent, told to spawn a thread by that name. A run the main conversation started
(the first one, `send_to_thread`, a `#name`) reports back to it; a run that
answers the thread's own sheet does not.

A **follow-up** wakes a thread later, once or every few minutes
(`schedule_followup`, `list_followups`, `cancel_followup`): the thread's
server fires it as a message (`from: "schedule"`). A repeating one is quiet
by default: its runs speak to the chat only through `notify_user`, a tool
only threads get, and the thread may end it with `stop_followup`. A thread
run can schedule, list and cancel its own follow-ups too (at most 3 active).
A run that called `notify_user` gets no main-thread turn at its end, so its
news is posted once. Every run's system prompt starts with the local time
(`TZ`).
A job only for later is spawned with `run: "later"`: the thread is
`waiting` and its first run comes when a follow-up fires or a message
arrives. Spec and decisions:
[`docs/agent-threads.md`](./docs/agent-threads.md).

A thread can **ask the user** (`ask_user`): it does not block, it ends its
run in the state `needs_input`, and the question is a card in the main chat.
The answer (a button, typed text, a message in the thread's sheet), or the
end of the wait (12 h by default, at most 24 h), starts the next run, which
reads the answer and the note the thread left itself. A tool call a thread
makes that needs approval ends the run the same way, and the call's end
resumes it. The contract the apps draw from is below.

**Long runs** (`docs/agent-threads.md` §16):

- **Messages mid-run.** A message sent to a running thread is handed to its
  run at the next step (after a tool round, before the next model call:
  `Agent.run`'s `moreInput`). A `ThreadResumedEvent` with `continued: true`
  takes it, so it leaves the queue and is never delivered again; the run
  goes on under the next run number. One sent after the last step starts a
  new run, as before.
- **Background jobs.** `start_job({ kind: "script", skill, script, args,
  title })` starts a loaded skill's script in the background and returns a
  job id; `wait_for_job({ jobId, handoff })` ends the run (`needs_input`,
  no slot, no model turn) until the job ends, and its result (exit code,
  the tail of its output, the files it wrote to `$JOB_OUTPUT_DIR`) comes as
  a `ThreadMessageSentEvent` with `jobId`. A job is killed after
  `THREAD_JOB_TIMEOUT_MS` (2 h) or when its thread is cancelled; its
  output goes to a file under `THREAD_JOBS_DIR`; progress (the last stdout
  line, at most every 10 s) is a `ThreadJobProgressEvent` and the thread's
  `lastProgress`. The apps get the wait (`ThreadJobAwaitedEvent`, with the
  job's `title` and last `line`) and the progress lines, and draw
  `⏳ <title> · <line>` on the thread's card; the job's start and end hold
  paths and output, so they are `clientVisible = false` (peers only). Jobs are the server's that started them: at boot one it
  shows running ends `unknown` and its thread is told.
- **Next steps.** `offer_next_steps({ steps })` (up to 3 labels) puts
  `nextSteps` on the run's `ThreadCompletedEvent`; when the run reports to
  main, its report is a card with one `threadNext` button per step, and a
  tap sends that label to the thread (as a hand-off from main).
- **Limits.** `THREADS_MAX` (5) running at once, waiting ones not counted.
  `THREAD_WORK_LIMIT_MS` (4 h) of work per thread over all its runs,
  waiting not counted: at the limit the thread asks "I have used my 4
  hours; continue?" (Continue / Stop) instead of dying.
  `THREAD_TOKEN_LIMIT` (2,000,000; 0 = off) tokens per thread over all its
  runs, the same way: "I have used my token budget (N tokens); continue?".
  Every adapter's `chat` reports `usage` (in and out tokens; the fake one
  counts a token per 4 chars), `Agent.run` sums it and stops before the
  next model call once its `tokenBudget` is spent (`token_limit`), and the
  event that ends a run carries its `tokens`. `thread_status` and
  `list_threads` show `tokensUsed`.

### Thread questions: the contract with the apps

Everything a client needs to draw a thread that waits for the user, and to
answer it. Server side: `threads/threads.runner.ts` (asking),
`threads/threads.service.ts` (answers, expiry), `threads/threads.fold.ts`
(the state).

**1. The state.** A thread's states are `waiting`, `running`,
`needs_input`, `completed`, `failed`, `cancelled`, `interrupted`.
`needs_input` is NOT terminal: the thread is not done, it holds no run slot,
it is not marked interrupted at a restart, follow-ups do not fire while it
is in it, and ✕ (`ThreadCancelRequestedEvent`) still cancels it. There is
no `/api/…` route that serves thread state: the clients fold it from the
thread events, and `needs_input` comes from this one event.

**2. `ThreadInputRequestedEvent`** (a thread event: in `THREAD_EVENT_TYPES`,
on SSE like the others, server-emitted). It ends a run instead of
`ThreadCompletedEvent`; state `running` → `needs_input`.

```ts
{
  threadId: string;
  run: number;              // the run that asked (the thread's current run)
  kind: "question" | "approval";
  question: string;         // for an approval: "Approve <tool title>?"
  options: string[];        // 2 to 4 button labels in order (ids "0", "1", …); [] = typed answer only
  assumption: string;       // what it will do if no answer comes; "" for an approval
  handoff: string;          // the thread's note to itself; may be ""
  expiresAt: number;        // epoch ms
  messageId: string;        // the card the user answers (see 3)
  actionId?: string;        // kind "approval": the parked call
}
```

Apply it only when the card is `running` and `run` is the card's run. The
thread leaves `needs_input` with the next `ThreadResumedEvent` (state →
`running`, as today), or with `ThreadCancelledEvent` (→ `cancelled`).

**3. The card.** `kind: "question"`: one assistant `MessageCreatedEvent` in
the main chat, logged right after the request, `causationId` = the request's
id, its id = the request's `messageId`:

```ts
{
  content: "#<name> asks: <question>",   // the readable fallback
  role: "assistant",
  type: "text",
  metadata: {
    threadId: string,
    threadInputId: string,               // the ThreadInputRequestedEvent's id
    card: {
      title: "#<name>", icon: "🧵", subtitle: "needs your answer", tone: "info",
      body: [{ kind: "text", markdown: <question> }],
    },
  },
  prompt: {
    kind: "threadQuestion",
    buttons: [{ id: "0", label: <options[0]> }, …],  // may be []
    match: "exact",
    closedByOtherMessages: false,
    firstAnswerWins: true,
    lateAnswersIgnored: true,
    cancelledByHandlerFailure: false,
    capturesComposer: false,             // a card: typing in the chat never answers it
    answerableAfterReload: true,
    timeoutMs: <expiresAt − now>,        // 12 h by default, at most 24 h
    pushCategory: null,                  // its push is plain, no buttons
    input: { placeholder: "Type an answer" },  // always: a text field on the card
  },
}
```

It carries no `actions`, like an approval card. `kind: "approval"`: no card
of its own; `messageId` is the approval card (§6, "tool policy and
approvals"), answered as today.

**4. Answering.** POST `/api/events` a `MessageActionSelectedEvent`:

- a button: `{ messageId, selected: <label>, buttonId: "<i>" }`;
- typed text: `{ messageId, selected: null, text: "<non-empty>" }` (no
  `buttonId`);
- dismissed (the ✕ on a question): `{ messageId, selected: null }`; the
  thread goes on with its assumption.

Ingest rejects a `buttonId` the card lacks (`unknown_button`) and text on a
prompt without `input` (`no_input`); an answer after the first one, or at
or after the deadline, is accepted as a no-op (`isNew: false`). Only a
client's answer counts; it may be posted to any server. A message typed in
the thread's sheet (`ThreadMessageSentEvent`, as today) answers it too: the
server then closes the card with its own `MessageActionSelectedEvent {
messageId, selected: null, text: <that message> }` (`source: "server"`), so
every client shows it answered. At the deadline the server closes an
unanswered card with `{ messageId, selected: null }` (the gate's usual
expiry); a cancel closes it the same way.

**5. What the thread is sent.** The answer becomes a server
`ThreadMessageSentEvent` on the thread, which the sheet shows like any
message:

```ts
{
  threadId,
  content: string,   // the button's label, the text, or a note (dismissed / expired)
  answer: { requestId: string, how: "button" | "text" | "dismissed" | "expired" },
}
```

A sheet message is just itself (no `answer`). A parked call's end is
`{ threadId, content: <how it ended>, actionId }`. Then the usual
`ThreadResumedEvent`, now with `answers: <requestId>`, and
`reportsToMain: true` when the run that asked reported to the main
conversation.

**Next-step cards.** A finished thread's report to the main chat, when it
offers next steps, is an assistant `MessageCreatedEvent` with
`metadata: { threadId, card: { title: "#<name>", icon: "🧵", subtitle:
<title>, tone: "info", body: [{ kind: "text", markdown: <the reply> }] } }`
and `prompt: threadNextPrompt(steps)`: `kind: "threadNext"`, buttons
`{ id: "<i>", label }`, `match: "exact"`, `capturesComposer: false`,
`answerableAfterReload: true`, `closedByOtherMessages: false`,
`firstAnswerWins: true`, `lateAnswersIgnored: true`, `timeoutMs` 7 days,
`pushCategory: null`, no `input`. A tap is the usual
`MessageActionSelectedEvent { messageId, selected: <label>, buttonId }`,
to any server; the thread's server sends `ThreadMessageSentEvent { content:
<label>, from: "main", messageId: <the card> }`, and the thread runs again.
At the deadline the gate closes it, and nothing else happens. A thread
waiting for its own background job (`ThreadJobAwaitedEvent`, not a thread
event on the wire) shows to the apps as `running` until its result resumes
it; its job's progress is server-side only (`thread_status`,
`list_threads`).

**6. Old clients.** An app from before this contract ignores
`ThreadInputRequestedEvent` (an unknown thread event changes no card), so
the thread's card stays `running`, its status the step count and
`ask_user`, until the resume (→ `running`, run N+1) and its end. The
question card with options is drawn like an approval card (`metadata.card`
and its buttons, no text field: `input` is not read), and its buttons work.
One with no options is not a prompt to such an app (its prompt check wants
a button): it shows as a plain assistant message, `#<name> asks: …`, and the
user answers in the thread's sheet. Nothing breaks; the thread only looks
busy while it waits.

---

## 8. quirks worth knowing

- **Server tests run one file at a time.** `classifier.service.test.ts` loads `@huggingface/transformers`, and parallel workers get OOM-killed, so `vitest.config.ts` sets `fileParallelism: false`.
- **`tsconfig.json` has no `rootDir`.** Build emits at `dist/core.main.js`, which is what `start:prod` runs; don't add `rootDir` without updating the start script.
- **The SQLite event log is append-only.** Don't add `UPDATE` or `DELETE`; refactor by emitting a corrective event.

---

## 9. code style

- **Effect:** named imports from `"effect"` (`import { Effect, Layer } from "effect"`). `Effect.gen` for business logic; `pipe` for transforms.
- **No DI framework.** Services are plain Effect `Layer`s.
- **Service injection naming:** when introducing a service into a generator, drop the `Service` suffix: `const llm = yield* LanguageModel` (not `languageModelService`).
- **Template strings** that span lines: start on a new line, indent contents to match surrounding code. See [`AGENTS.md`](./AGENTS.md) (this dir) for the canonical example.
- **Always `npm`** to add/remove packages (not yarn/pnpm).

---

## 10. pointers

- Root [`AGENTS.md`](../../AGENTS.md): workflow, git conventions, the architecture rules.
- [`../shared/README.md`](../shared/README.md): the wire events and the statechart runtime.
- [`../client/README.md`](../client/README.md): the client side of the wire protocol.
- [`docs/ai-models.md`](./docs/ai-models.md): which model does what, from the local embedder to the smart model, and how that is decided.

External:

- [Effect official docs](https://effect.website/)
- [Effect API reference](https://effect-ts.github.io/effect/)
