# plugins

The plugins that ship with Laika. A plugin is what teaches Laika something
new: it answers messages and commands, and can run on a schedule or serve its
own HTTP routes. The server loads every plugin here at startup.

## what's here

One folder per plugin, with the code in `<name>/<name>.plugin.ts`.

| Plugin | What it does | Needs, besides an AI key |
| --- | --- | --- |
| `browse` | Opens a page in a headless browser. | `CHROME_URL`, or a local Chromium it launches. |
| `english` | Translates between English and Portuguese. | |
| `laika` | Answers questions about Laika itself. | |
| `memory` | Long-term memory: "remember that...", and recalling it later. | |

A plugin that is missing a setting says so when you use it.

## how they're built

Plain TypeScript against `laika/plugins`: `registerPlugin(name, handlers)`,
with each handler built from a trigger (`onMessage`, `onCommand`, `onEvent`,
`onSchedule`). A handler is a plain async function, and everything it can do
comes in its context (`reply`, `ai`, `browser`, `storage`, ...).

A plugin that needs extra libraries carries its own `package.json`. The root
`npm install` installs it.

A plugin that needs something only one of your servers has (say, the
laptop's apps) declares it: `registerPlugin(name, handlers, { requires:
["mac-apps"] })`. Any server can take the request; one with `mac-apps` in its
`LAIKA_CAPABILITIES` runs it.

A plugin can also share tools with Laika and her threads:
`registerPlugin(name, handlers, { tools: [...] })`. Each is offered as
`<plugin>__<tool>` to the main agent and to every thread it spawns.

How to write one, every trigger and the whole handler context are in
[`packages/server/README.md`](../packages/server/README.md#7-authoring-a-plugin).

## your own plugins

Got a plugin that only makes sense for you? Keep it out of the repo. Put it in
`~/.config/laika/` (`$XDG_CONFIG_HOME/laika`), same layout:
`<name>/<name>.plugin.ts`. It can be a symlink to a private git checkout of
your own. Laika restarts when a plugin there changes. Plugins outside the
repo import `laika/plugins` and `effect` just like these, and share the
server's copy of each library. The details are in
[the server README](../packages/server/README.md#your-own-plugins-configlaika).
