# plugins

The plugins that ship with Laika. A plugin is what teaches Laika something
new: it answers messages and commands, and can run on a schedule or serve its
own HTTP routes. The server loads every plugin here at startup.

## what's here

One folder per plugin, with the code in `<name>/<name>.plugin.ts`.

| Plugin | What it does | Needs, besides an AI key |
| --- | --- | --- |
| `browse` | Opens a page in a headless browser. | `CHROME_URL`, or a local Chromium it launches. |
| `call` | Live voice calls with Laika: `talk`, five minutes. | `GOOGLE_GENERATIVE_AI_API_KEY`, whatever the AI provider. |
| `english` | Translates between English and Portuguese. | |
| `image` | Answers with a picture: `draw` renders HTML or SVG the model writes (charts, diagrams, maps, timelines); `generate` asks an image model. | `draw`: `CHROME_URL`, or a local Chromium it launches. `generate`: `GOOGLE_GENERATIVE_AI_API_KEY`; `IMAGE_MODEL` picks the model. |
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
`<plugin>__<tool>` to the main agent and to every thread it spawns. A tool
with `visibility: "plugin"` is kept for the plugin itself: no one else is
offered it, and the plugin's handlers get it, with its shared tools, from
`ctx.ownTools()` (bare names, bound to the handler's context) to pass to
`ctx.agent.run({ tools })`. Every call of every tool, shared or not, goes
through one function (`runToolCall`, see the server README).

A tool that changes something can ask first: `policy: "ask"` on it, and a
call does not run; the user gets a card with Approve, Deny and Always allow,
and it runs once, with the same args, after Approve. Always allow also lets
every later call of the tool run at once (logged, and removable in the apps'
Approvals screen). `policy: "always-ask"` asks every time: no Always allow,
and no rule lets it run. `readOnly: true` runs without asking;
`policy: "never"` is offered to no model. A tool with neither runs
under the server's default (`LAIKA_TOOL_POLICY_DEFAULT`, `free` for now). Give
it a `title` for the card, and a `redact(args)` when its args hold something
the card must not show. See "tool policy and approvals" in the server README.

And it can add a panel to the apps' drawer, under the conversation and its
threads: `registerPlugin(name, handlers, { sidebar })`, where `sidebar` is an
async function answering `{ title, rows }` (or a list of those, or `null`).
Each row is `{ id, title, detail, dot, send? }`; tapping a row with `send`
sends that text as the user's message. The apps call it each time the drawer
opens, with 3 seconds to answer; a throw or a timeout only hides the panel.

```ts
registerPlugin("ci", handlers, {
  sidebar: async () => ({
    title: "Builds",
    rows: (await latestBuilds()).map((b) => ({
      id: b.id, title: b.branch, detail: b.status,
      dot: b.ok ? "idle" : "failed", send: `why did build ${b.id} fail?`,
    })),
  }),
});
```

And it can define a kind of live voice call:
`registerPlugin(name, handlers, { calls: [...] })`. It writes the briefing,
lists the tools the voice model may use (only ones marked `readOnly: true`)
and decides what to do when the call ends. A call can have phases, each with
a `title` for the person and a `nudge` for the model. If the connection drops,
the user has 30 seconds to come back before the call ends. `call` is the smallest example.

A plugin can also invite the user to one of its own calls, from any handler
or tool, with `ctx.call.invite(mode, options?)`. A schedule is the usual
place:

```typescript
export default registerPlugin(
  "practice",
  {
    invite: onSchedule({ cron: "0 18 * * 1-5" }, async ({ call }) => {
      await call.invite("speaking", { snoozeMinutes: 30 });
    }),
  },
  { calls: [{ id: "speaking", title: "Speaking practice", /* ... */ }] },
);
```

The user gets one message with three buttons: Answer starts the call, Later
brings the invitation back after `snoozeMinutes` (15 by default, twice at
most: `maxSnoozes`), and Not now, or no answer within `expiresMinutes` (60),
ends it. Laika never asks again on her own. Labels and text are options, for
plugins in another language. No invitation goes out while a call is on or
another one to the same mode is still open or snoozed; the result says so
(`{ sent: false, reason }`). There are no quiet hours: the schedule decides
when.

A plugin can ask the user something with buttons. `ctx.reply(text, {
actions: ["Yes", "No"] })` asks a loose question: a typed reply is matched to
a label (exactly, then by the model), and a reply that matches none closes
it. For other rules, pass a `prompt`: start from `questionPrompt(labels)`
(from `"laika/plugins"`) and change what differs.

```typescript
await reply("Deploy to production?", {
  prompt: { ...questionPrompt(["Deploy", "Cancel"]), match: "exact", firstAnswerWins: true },
});
```

The answer arrives as `MessageActionSelectedEvent`: listen with
`onEvent(MessageActionSelectedEvent, ...)` (also from `"laika/plugins"`);
`selected` is the label, or
`null` when the user did not answer in time (`timeoutMs`, 10 minutes by
default) or your handler failed. Every rule is listed in
[the server README](../packages/server/README.md#questions-one-prompt-checked-in-one-place).

A plugin can keep its own copy of a call's transcript: import `CallEndedEvent`
from `"laika/plugins"`, listen with `onEvent(CallEndedEvent, ...)`, and read the
JSON with `ctx.assets.read(event.data.transcriptAssetId)` (bytes, or `null` when
it is gone). With `CALL_TRANSCRIPT_DAYS` set, the server deletes its own copy
after that many days, so copy it at the end of the call.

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
