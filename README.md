> [!WARNING]
> _Laika is a personal project, built around one person's routine. It changes fast, so expect rough edges._

# Laika

A personal AI assistant you talk to in a chat.

You send a message, Laika picks the **plugin** that should handle it (memory, a
browser, a translator, or your own), and the answer shows up on
every device you have open. The web app, the iPhone app and the macOS app
share one brain and one history. (There is a small Apple Watch app too. It
talks through the phone.)

The coolest part is still the one from the first version: a plugin is one
TypeScript file with a few example sentences.

## how it works

Everything that happens is an **event** in one append-only log. Clients write
events into it and read the log back as a live stream. Nothing is overwritten.

```mermaid
flowchart LR
  clients["web, iPhone and macOS apps<br/>one state machine, one view"]

  subgraph server["@laika/server (Effect)"]
    api["/api/events"]
    log[("event log<br/>events.sqlite")]
    router{"router<br/>which plugin?"}
    plugins["plugins<br/>memory · browse · english · …"]
  end

  clients -- "1 · you send a message" --> api
  api -- "2 · append" --> log
  log -- "3 · new event" --> router
  router -- "4 · best match" --> plugins
  plugins -- "5 · reply, as a new event" --> log
  log -. "6 · live stream to every open client" .-> clients
```

Before routing, the server asks the **conversation gate**, a state machine that
knows if a message answers a question with buttons or is a secret a plugin
asked for. The router tries a local model first (MiniLM) and asks a remote one
only when it is unsure. More in the
[server README](./packages/server/README.md#the-two-tier-router).

All three clients run the same code from
[`@laika/client`](./packages/client/README.md). An XState machine decides,
Effect does every side effect, and the view is written once against a small
`UiBuilder` contract. React draws it on the web. The iPhone and macOS apps run
the same JS in JavaScriptCore and draw it in SwiftUI.

Every state machine is a pure-data `StatechartSpec`, built at runtime with no
codegen. Transitions can be recorded (structure only, never message text) and
replayed against the current machines. See the
[statechart runtime](./packages/shared/statecharts/README.md).

## project structure

| Path | What it is |
| --- | --- |
| [`packages/`](./packages/README.md) | The code, one npm workspace each: `server`, `shared`, `client`, `client-web`, `client-mobile`, `client-macos` and `robot`. |
| [`plugins/`](./plugins/README.md) | The plugins that ship with Laika, one folder each. |
| [`bin/`](./bin/README.md) | The commands that run, build and check the stack, and build the native apps. |
| [`scripts/`](./scripts/README.md) | Setup that `npm install` runs: git hooks and plugin dependencies. |
| [`tests/`](./tests/README.md) | End-to-end tests: the real stack in a real browser. |
| [`.agents/`](./.agents/README.md) | Skills for AI coding agents. |
| [`.claude/`](./.claude/README.md) | Claude Code's settings for this repo. |
| [`.devcontainer/`](./.devcontainer/README.md) | A container to develop in, away from your machine. |
| `.github/` | CI, issue and PR templates, and [how to contribute](./.github/CONTRIBUTING.md). |

Repo-wide workflow and conventions are in [`AGENTS.md`](./AGENTS.md). Each
package's README covers its own stack. Read it before you change anything
there, because the stacks are quite different.

## getting started

You need:

- **Node.js 22.12 or newer** (CI runs 24).
- **[portless](https://www.npmjs.com/package/portless)**, installed globally.
  `npm start` refuses to start without it. Two one-time steps per machine:

  ```bash
  npm i -g portless
  sudo portless trust           # trust its local CA
  sudo portless service install # keep the proxy on :443 across reboots
  ```

- **Xcode**, only for the iPhone and macOS apps (plus `brew install xcodegen`
  for the iPhone one).

Then:

```bash
npm install
cp .envrc.example .envrc   # AI_PROVIDER=fake: runs offline, no key needed
npm start                  # the whole stack in the background, at https://laika.dev.local
npm run stop
```

One origin serves the API (`/api`), the web app (`/`) and the robot page
(`/robot`). With `AI_PROVIDER=fake` Laika echoes instead of thinking. For real
answers, set one provider and its key in `.envrc`:

| `AI_PROVIDER` | Key |
| --- | --- |
| `gemini` (the default when unset) | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |

Everything else in [`.envrc.example`](./.envrc.example) is optional and
explained inline. `npm run ios` and `npm run macos` build and launch the native
apps.

## testing

```bash
npm test           # lint, then the shared, client, core, mobile and web suites
npm run test:e2e   # the real stack in a real browser (not part of npm test)
```

## plugins

A plugin listens for messages that look like its examples, for a command, for
an event or for a schedule:

```ts
import { registerPlugin, onMessage } from "laika/plugins";

export default registerPlugin("greet", {
  greet: onMessage(["Hello", "Hi there", "Good morning"], async ({ reply }) => {
    await reply("Hello! I'm Laika, your AI assistant.");
  }),
});
```

The ones that ship are in [`plugins/`](./plugins/README.md), with what each
needs to run. Your own go in `~/.config/laika/`, and Laika restarts when one
changes there. Writing one is covered in
[`packages/server/README.md`](./packages/server/README.md#7-authoring-a-plugin).

## production

```bash
npm run build                 # dist/: compiled server, the built web app, plugins
PORT=5095 bash dist/start.sh  # one port serves everything
```

Set `PUBLIC_URL` to the origin users reach, and the storage paths in
`.envrc.example` to a persistent volume.

### several servers

One server is enough. But a laptop sleeps, and a cloud VM can't open the apps
on your Mac. So Laika can run on a few machines at once:

```bash
# on each machine, in .envrc
export LAIKA_NODE=laptop
export LAIKA_PEERS=https://laika-b.example.ts.net:8454
export LAIKA_SERVERS=https://laika-a.example.ts.net:8454,https://laika-b.example.ts.net:8454
```

- **One conversation**: every server keeps the whole event log and copies the
  others' events. Plugin storage, memory and push subscriptions travel in it.
- **One reply**: only the server that received a message answers it.
- **Failover**: the apps take up to three servers, in priority order, and use
  the first that answers. They go back when a better one returns.
- **Capabilities**: a plugin can ask for something only one server has
  (`requires: ["mac-apps"]`). Whichever server gets the message hands it over,
  or tells you that server is asleep.
- **Schedules** fire on the one server you pick (`LAIKA_RUNS_SCHEDULES`).

It was built for a private network (I use Tailscale), where the servers need
no login of their own. Set `LAIKA_PEER_TOKEN` so stored sign-ins only travel
between your servers. The details are in the
[server README](./packages/server/README.md#several-servers).

### security

- **The server has no auth of its own.** Anyone who can reach it can read your
  history and talk to Laika as you. Put it behind an auth proxy (OAuth2 Proxy,
  for example) and leave only `/public/*` open. That path holds the OAuth
  callbacks and any webhook a plugin serves, so a route there must check its
  caller itself.
- **Laika runs tools.** Plugins can run shell commands, drive a browser and
  run scripts over SSH. Treat access to it like access to the machine it runs
  on.

Out of the box, Laika calls only your AI provider, TypeSafe (optional, as the
second routing tier), Hugging Face (once, to download MiniLM), the MCP servers
a plugin declares, web push and APNs when you set their keys, and a Chrome for
the browser plugins. Anything else comes from a plugin you add.

## history

This repo replaces the first Laika, from 2020 (NestJS, React and MongoDB),
still available at the [`v1-nestjs`](https://github.com/flplima/laika/tree/v1-nestjs) tag.

## license

[MIT](./LICENSE). The Paper Mono fonts are under the
[SIL Open Font License](./packages/client-web/public/fonts/LICENSE-PaperMono.txt).
