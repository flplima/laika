# Agent threads (draft spec)

Status: v1 core built, 2026-11-12.

| part | state | where |
| --- | --- | --- |
| `LanguageModel` / `DecisionModel` (§3) | built | `core/language-model.*.ts`, `core/decision-model.*.ts` |
| thread events (§6) | built | `packages/shared/events.ts` |
| state fold + runner (§5, §9) | built | `threads/threads.service.ts` |
| main-thread tools (§7) | built | `threads/threads.tools.ts`, wired in `plugins/plugins.dispatcher.ts` |
| result → main-thread turn (§7) | built | `FallbackResponderLive` |
| `ctx.threads` for skills (§7) | built | `threads/threads.handle.ts` (late-bound: Threads depends on SkillRegistry), `plugins/plugins.context.ts` |
| UI card (§10) | built | `client/client-core/thread-cards.ts` (fold), `chat.ui.ts` `threadCard`, web and iOS cards with ✕ |
| follow-up messages to a thread (§5, §6, §9) | built 2026-11-28 | `ThreadMessageSentEvent` / `ThreadResumedEvent`, `threads/threads.service.ts` (`threadConversation`, `drain`) |
| thread sheet: conversation + composer (§10) | built 2026-11-28 | `chat.ui.ts` `viewThreadSheet`, `thread-cards.ts` (`threadSheetEntries`), web, iOS and macOS |
| thread names, re-use, `#hashtags` (§4, §7) | built 2026-11-28 (server) | `@laika/shared/thread-names`, `threads/threads.tools.ts` (`list_threads`, `send_to_thread`), `threads/threads.hashtags.ts` |
| plugin tools in the toolbox (§8) | built 2026-11-28 | `registerPlugin(..., { tools })`, `plugins/plugin-tools.ts`, `plugins/plugins.toolbox.ts` |

## 1. The idea

The conversation runs in the **main thread**. When a request is long or
complex ("research X and compare", "go through my notes and find…"), the main
thread does not do it inline. It **spawns an agent thread**: a separate model
loop with its own goal, model, tools and budget. The main thread keeps talking
to the user; the thread reports back when it is done.

Same shape as Claude Code subagents:

- the thread sees only its **goal** (plus any context the main thread chose to
  pass), not the whole chat;
- it gets a **subset of the main thread's tools**, never more;
- the main thread sees only the thread's **final answer**, not its transcript,
  so its own context stays small.

The user can also write to a thread straight, even after it ended (§5): the
thread runs again on its own conversation, and its answer stays in the
thread.

Every thread has a **name** (`#trip-plan`). Laika re-uses a thread whose
description fits a new task instead of spawning another, and a `#name` in a
chat message sends that message to the thread (§7).

## 2. What exists today

| piece | where | gap |
| --- | --- | --- |
| model↔tool loop | `core/agent.service.ts` (`Agent.run`) | 10 steps, 60 s, blocking, in-memory: nothing survives a restart or shows in the log |
| "main thread" | the fallback responder in `plugins/plugins.dispatcher.ts`: `agent.run` over skill-doc tools, last 5 messages | no way to hand work off; a long task blocks the reply until the 60 s timeout |
| status | `core/thinking.service.ts` | one process-wide `Ref`: can't show two things at once |
| skills | `ctx.agent.run(...)` | same blocking loop |

An agent thread is `Agent.run` made **durable, async and observable**: its
lifecycle lives in the event log, it runs on its own fiber, and its result
re-enters the main thread as an event.

## 3. Models: `LanguageModel` and `DecisionModel`

Laika talks to two kinds of model. Each is an **interface**; a vendor is an
**adapter** behind it. Nothing outside the adapters names a vendor.

| interface | answers | adapters | replaces |
| --- | --- | --- | --- |
| `LanguageModel` | text, and tool calls in a loop | `anthropic`, `gemini`, `openai`, `fake` | `Ai` (`core/ai.service.ts`, one service with a `switch (provider)` in every method) |
| `DecisionModel` | typed questions (choice, score, yes/no) with calibrated confidence | `jev` (TypeSafe), `gemini` (Gemini Decision, `gemini-decision-1`) | `TypeSafe` (`core/typesafe.service.ts`) |

```ts
interface LanguageModel {
  readonly id: string; // "anthropic:claude-sonnet-5-5"
  readonly generateText: (
    prompt: string | Prompt,
    opts?: GenerateOptions,
  ) => Effect<string, LanguageModelError>;
  readonly chat: (opts: ChatOptions) => Effect<ChatResponse, LanguageModelError>;
  readonly analyzeFile: (
    bytes: Uint8Array,
    prompt: string,
    opts: AnalyzeFileOptions,
  ) => Effect<string, LanguageModelError>;
}

interface DecisionModel {
  readonly id: string; // "jev:<pinned model>"
  readonly available: boolean;
  readonly ask: (
    state: unknown,
    questions: Record<string, Question>,
  ) => Effect<Answers, DecisionModelError>;
}
```

- **Files**: `core/language-model.service.ts` (interface, error, the
  `LanguageModel` tag, `fromConfig` layer) and one file per adapter:
  `language-model.anthropic.ts`, `language-model.gemini.ts`,
  `language-model.openai.ts`, `language-model.fake.ts`. Same for
  `decision-model.service.ts` + `decision-model.jev.ts` +
  `decision-model.gemini.ts`. `DECISION_MODEL=jev|gemini|off` picks one.
- **Today's `switch (provider)`** becomes one layer per adapter.
  `AI_PROVIDER` picks the default one, as it does now.
- **`transcribe` leaves `LanguageModel`**: speech-to-text is a different
  capability, with its own fallback rule (Anthropic has none). It becomes a
  `Transcriber` interface, out of scope here.
- **Who uses which**:
  - `DecisionModel`: the router, memory-subscriber's yes/no gates.
  - `LanguageModel`: `Agent.run`, the fallback responder, `resolveReferences`,
    `fillSlots`, `matchAction`, `ctx.ai` in skills, and **every agent thread**.

### Several models at once

A thread chooses its model, so one `LanguageModel` per process is not enough.
A **`LanguageModels`** registry holds every configured adapter under an alias:

```ts
interface LanguageModels {
  readonly get: (alias: ModelAlias) => LanguageModel; // "default" | "fast" | "smart"
}
```

Aliases map to `adapter:model` in config (`LANGUAGE_MODEL_FAST=gemini:…`). The
`LanguageModel` tag stays, provided as `models.get("default")`, so callers that
don't care keep working.

## 4. Concepts

- **Thread**: one agent run. Id = the id of its `ThreadStartedEvent`
  (UUIDv7, like every event).
- **Name**: what the user and Laika call a thread, written `#name`:
  `a-z0-9` with single dashes, at most 40 characters, unique over every
  thread ever (ended ones and a peer server's included), so a `#name` always
  means one thread. Case-insensitive (`#Trip-Plan` is `trip-plan`). The
  rules are one module, `@laika/shared/thread-names`, shared by the server
  and the clients. A thread from before names gets its title made into one
  (`assignThreadNames` over the starts in log order, `-2`, `-3`… on a
  clash); server and clients compute the same names.
- **Description**: one line on what the thread is about, for choosing it
  again. Set at spawn; Laika may widen it when re-using the thread
  (`ThreadDescribedEvent`). A thread from before names: its title.
- **Main thread**: the conversation itself. Id `"main"`. Not a row anywhere;
  it is the parent every first-level thread points to.
- **Parent**: the thread that spawned it. v1: always `"main"` (depth 1, threads
  can't spawn threads).
- **Toolset**: the tools a thread may call, named by string. Resolved at run
  time against the parent's tools. A name the parent doesn't have is rejected
  at spawn.
- **Budget**: `maxSteps`, `timeoutMs`, optional `maxTokens`. Defaults much
  larger than `Agent.run`'s (say 40 steps, 15 min). Per run: a follow-up
  run gets the whole budget again.
- **Run**: one pass of the agent loop over a thread. Run 0 starts with the
  thread; run N with its N-th `ThreadResumedEvent`. A thread is in one run at
  a time.
- **Reports to main**: whether a run's end becomes a main-thread turn (§7).
  Run 0 of a thread the main thread spawned does; so does a later run the
  main conversation started (`ThreadResumedData.reportsToMain`). A run that
  answers only sheet messages does not.

## 5. Lifecycle

```
            spawn                      tool calls…
 (none) ───────────▶ running ◀───────────────────────────┐
                       │  │                               │
             cancel    │  │ answer / max_steps /          │ resumed
         ┌─────────────┘  │ timeout / tool_error          │ (a user message
         ▼                ▼                               │  was queued)
     cancelled        completed | failed  ────────────────┤
                                                          │
   server restart while running ──▶ interrupted ──────────┘
```

`foldThreads` / `applyThreadEvent` (`threads/threads.service.ts`) fold these
events into a table. Like the gate, it is a projection of the log, rebuilt at
boot; no snapshot is stored. A plain fold, not a statechart: five states, and
an ended run stays ended (a late cancel can't relabel it). The only way out of
an end state is a `ThreadResumedEvent`, which starts the next run.

On boot, any thread with a run going (no terminal event since its start or
its last resume) is `interrupted`: the server emits `ThreadInterruptedEvent`,
and for a first run the main thread tells the user. An interrupted run is
never picked up where it stopped (§11).

### Follow-up messages

The user can write to a thread straight (`ThreadMessageSentEvent`, from the
sheet its card opens, §10), whatever its state. So can the main
conversation (`from: "main"`: `send_to_thread`, or a `#name` in a chat
message, §7); everything below holds for both. Every message goes into the thread's **queue**,
which is part of the fold (`ThreadView.queued`): the messages no
`ThreadResumedEvent` has taken yet.

- **Ended thread** (completed, failed, cancelled, interrupted): it runs again
  at once. The server emits `ThreadResumedEvent { run, messageIds }`, taking
  every queued message, and the thread is `running` again.
- **Running thread**: the message waits. Nothing interrupts the run; when it
  ends, the next run starts on everything that queued up meanwhile (one run
  for several messages, joined into one user turn).
- **Cap**: a resumed run counts against `THREADS_MAX` like any other. Past the
  cap the follow-up **waits** (it is not refused): the thread keeps its queue
  and resumes when a slot frees, oldest message first.
- **✕ on a running thread** stops the current run only; messages already
  queued are then answered by the next run. To drop them, cancel that run too.
- **Restart**: the queue is in the log, so a message no run took is answered
  after boot, even one sent to a run the restart cut off.
- **Who sent it**: a run that takes at least one `from: "main"` message
  reports to main (`reportsToMain: true` on its resume) and runs with a
  preamble saying its answer goes to the main conversation; one that takes
  only sheet messages answers in the thread. In the rebuilt conversation a
  hand-off from main is a user turn like a sheet message, headed
  `[From Laika's main conversation, on the user's behalf]`. Only the
  server can write `from: "main"`: on a client-posted event it counts as the
  user's.
- **Unknown thread id, blank content**: ignored and logged; the fold skips
  them, so they never reach a queue. (`ingest` accepts the event: it does not
  know threads.)

A resumed run uses the thread's own model, toolset and a fresh budget. Its
model context is the thread's **whole conversation, rebuilt from the log**
(`threadConversation`): one user turn per run (goal and context for run 0,
the messages taken for each resume) and one assistant turn per ended run
(what the model said, each tool call with its stored result or error, then
the answer or how the run ended), and last the new messages. Past tool calls
are replayed as bracketed text, not as structured tool calls: every provider
takes that, where a replayed call without its continuation token (Gemini's
thought signature) is refused. Tool results are the truncated ones from
`ThreadStepEvent`; the model is told to call the tool again for the full
result.

## 6. Events (`@laika/shared/events`)

All server-emitted except the two the client may post: cancel and a
follow-up message.

| event | data | notes |
| --- | --- | --- |
| `ThreadStartedEvent` | `parentId`, `goal`, `context?`, `tools: string[]`, `model`, `budget`, `title`, `name?`, `description?` | `causationId` = the message that triggered it. `title` is a 3–6 word label for the UI. `name`, `description`: always on new threads; absent in older logs (§4 gives them) |
| `ThreadStepEvent` | `threadId`, `index`, `assistantText?`, `toolCalls: {name, args, result?, error?}[]` | one per loop turn (today's `AgentStep`). Results truncated to N KB |
| `ThreadCompletedEvent` | `threadId`, `answer`, `stopReason`, `run?` | `stopReason`: `completed`, `max_steps`, `timeout`, `tool_error`. `run`: which run ended (absent = 0, in older logs) |
| `ThreadFailedEvent` | `threadId`, `error`, `run?` | provider error, crash |
| `ThreadCancelRequestedEvent` | `threadId` | client-emittable (a ✕ in the UI) or from the main thread |
| `ThreadCancelledEvent` | `threadId` | the fiber was interrupted |
| `ThreadInterruptedEvent` | `threadId` | emitted at boot for orphans |
| `ThreadMessageSentEvent` | `threadId`, `content`, `clientId?`, `from?: "user" \| "main"`, `messageId?` | **client-emittable**: the user writing to the thread (`from` absent = `"user"`). Server-emitted with `from: "main"` for a hand-off from the main conversation; `messageId` = the chat message that sent it. Queued (§5) |
| `ThreadResumedEvent` | `threadId`, `run`, `messageIds: string[]`, `reportsToMain?` | an ended thread runs again (`running`), answering those messages, oldest first. `run` = 1, 2, …; `causationId` = the last message. `reportsToMain`: one of them is `from: "main"`, so this run's end gets a main-thread turn |
| `ThreadDescribedEvent` | `threadId`, `description` | Laika gave a re-used thread a new one-line description; emitted just before the message it hands over |

**Reading a thread's conversation from the events** (what a UI needs): the
goal and context are on `ThreadStartedEvent`; each user follow-up is a
`ThreadMessageSentEvent` (its run is the `ThreadResumedEvent` whose
`messageIds` holds it; one still queued is in none); each step's assistant
text and tool calls (name, args, result or error) are on `ThreadStepEvent`,
`index` counting on across runs; each run's answer is on its
`ThreadCompletedEvent` (`run`). Steps and the terminal event of a run come
between its `ThreadResumedEvent` (or the start, for run 0) and the next one.
Only tool **results** are truncated (2 000 chars, `MAX_STEP_RESULT_CHARS`):
`assistantText`, `answer` and the message `content` are stored whole. A
message's id is made by the client, so place it by `messageIds`, not by id
order.

Every event a thread's tools emit carries the `ThreadStartedEvent` as its
causation root, so a chain reads: user message → thread started → steps →
completed → main-thread reply.

Progress text (`"reading 12 notes…"`) stays broadcast-only, like
`ThinkingEvent`, but keyed by `threadId`.

## 7. The main thread's side

The main agent gets five tools (`threads/threads.tools.ts`):

```ts
list_threads({ query?: string })
  → { threads: { name, description, title, state, steps, lastActivity }[],
      totalThreads? }   // newest activity first, ≤ 50; ended ones too

spawn_thread({
  name: string,          // short, specific: "trip-plan"; free text is slugified
  description: string,   // one line on what it is about
  title: string,
  goal: string,          // self-contained: the thread can't see the chat
  context?: string,      // facts from the chat the thread needs
  tools?: string[],      // names, ⊆ the main thread's tools; default all
  model?: "default" | "fast" | "smart",  // LanguageModels aliases (§3)
}) → { name, threadId, status: "started" }

send_to_thread({ name: string, message: string, description?: string })
  → { name, status: "sent" | "queued" }

thread_status({ name? , threadId? }) → { name, state, steps, lastProgress, … }
  // neither: every running thread
cancel_thread({ name?, threadId? }) → { name, threadId, stopped }
```

- **Re-use or new.** `THREADS_PROMPT` tells the main agent to call
  `list_threads` before spawning, re-use with `send_to_thread` a thread
  whose description fits, even one that ended long ago (it keeps its whole
  conversation), and spawn only for a new topic, with a short specific name
  and a one-line description. Replies name threads as `#name`.
- **`list_threads`' query** keeps threads matching any of its words (a word
  of the name, description or title starting with it), most words matched
  first, then newest activity.
- **A taken name** fails `spawn_thread` with a tool error that names the
  thread holding it and says `send_to_thread` re-uses it, or to pick
  another name. An invalid one is slugified (`Trip Plan!` → `trip-plan`). A
  skill's `ctx.threads.spawn` may leave `name` out: it gets the title
  slugified, made unique.
- **`send_to_thread`** works in any state: a `ThreadDescribedEvent` first
  when `description` is given, then a `ThreadMessageSentEvent` with
  `from: "main"` and `messageId` = the chat message this turn answers. The
  run it starts (at once, after the current run, or when a slot frees, §5)
  reports to main.

`spawn_thread` and `send_to_thread` return at once. The main thread then
answers the user in the same turn ("on it, I'll look through your notes"),
and the turn ends.

When the thread ends, a **thread-subscriber** (like `classifier-subscriber`)
sees the terminal event and runs a main-thread turn with the result injected:

```
system: thread #nas-compare ("Compare NAS options") completed. Its answer:
…
```

The main model decides what to tell the user: relay it, summarize it, or
follow up with another thread. The thread never posts to the chat itself.

A run **reports to the main thread** (`reportsToMain`) when the main
conversation started it: a thread's first run, and a run that took a
`from: "main"` message. A run that answers only messages the user wrote in
the thread's sheet keeps its answer in the thread, and the main
conversation gets no turn for it. The same holds for the "I restarted"
notice: it names only runs that report to main.

### Hashtags

A `#name` in a chat message (`parseThreadHashtags`) is routed in
`classifier-subscriber.ts`, after the pending-secret and pending-question
gates and the command prefix, before the intent chip and the router
(`threads/threads.hashtags.ts`):

- **names of existing threads**: the message goes to each of them, once per
  thread however often it is named: a `ThreadMessageSentEvent`
  (`from: "main"`, `messageId` = the chat message, content = the message
  text). No skill is classified, no `Intention*` event is emitted. Laika
  answers with one assistant line, `→ #trip-plan, #nas`, chained off the
  message. Each thread's answer comes back through the main thread like a
  first run's, so "summarize #trip-plan" puts the summary in the chat.
- **a `#name` no thread has**: the message never goes to a skill, however
  well the router would match it. It goes to the main agent
  (`IntentionUnknownEvent` with no candidates), whose transcript gets a
  system line (`hashtagHint`): the user named `#x`, no thread has that name
  yet, and they want the work done there: `spawn_thread` once per name,
  with exactly that name (normalized: `#Log-Watch` → `log-watch`), and a
  goal and context that stand on their own.
- **both kinds**: the existing threads get the message as above, and the
  main agent runs too, told that those threads already have it and to
  spawn the unknown ones.
- if no named thread could take the message (a send failed), the main
  agent answers it.

So a `#name` always reaches a thread, never a skill handler. Only the
secret and question gates and a command prefix (`/notes #x`) come first.
Anything `parseThreadHashtags` reads counts, `#1` included.

Skills get the same power without the main agent:

```ts
const { threadId } = await ctx.threads.spawn({ goal, tools, model });
const result = await ctx.threads.wait(threadId);  // optional
```

## 8. Tools: "provided by the main thread"

`AgentTool` objects hold closures, so they can't go in an event. Threads name
tools; the **toolbox** (`plugins/plugins.toolbox.ts`, `makeToolbox`) builds
the `AgentTool`s for one run from those names, fresh each time:

- the main thread's toolbox = the instruction-skill tools (`find_skills`,
  `load_skill`, `read_skill_file`, `run_script`) + the tools code plugins
  share (below). The fallback responder and the thread runner build it the
  same way; the main agent adds the thread tools (§7) on top;
- `spawn_thread` validates `tools ⊆ main toolbox` (`toolboxNames`, plugin
  tool names included); a thread spawned without `tools` gets all of them;
  the runner resolves the names when the fiber starts;
- the thread's own toolbox never contains `spawn_thread` (v1, depth 1);
- a tool that disappeared between spawn and run (plugin removed) is just
  missing from that run; a tool that throws becomes that call's error
  result, it doesn't crash the thread.

**Plugin tools.** A code plugin shares tools with
`registerPlugin(name, triggers, { tools })` (`plugins/plugin-tools.ts`):

- each is offered as `<plugin>__<tool>`, its description prefixed with
  `[plugin <name>]`. Not `<plugin>.<tool>`: Anthropic and OpenAI accept only
  `[a-zA-Z0-9_-]` in a tool name. Two plugins claiming the same full name:
  the first loaded keeps it, the other is logged and skipped;
- `execute(args, ctx)` gets the plugin's own capabilities (`bash`, `http`,
  `storage`, …, as a handler has them, minus the message);
- a plugin whose `requires` this server lacks offers no tools here (logged
  at boot). Calling such a tool on the peer that has it is not done (§11);
- up to `PLUGIN_TOOLS_INLINE` (12) go to the model as tools of their own.
  Past that, the run gets one `use_tool({ name, args })` instead, and
  `find_skills` also returns the plugin tools matching its query, with their
  parameters: dozens of schemas in every turn would cost tokens on every
  message. A thread given a few of them by name gets those inline.

## 9. Runner

`Threads` service (`threads/threads.service.ts`):

- subscribes to `ThreadStartedEvent`, forks a fiber running the
  `Agent.run` loop on `LanguageModels.get(thread.model)` with `brief: false` (the answer goes to a model, not the
  user) and the thread's budget;
- `onStep` → emits `ThreadStepEvent`;
- keeps `Map<threadId, Fiber>` for cancel; `ThreadCancelRequestedEvent` →
  `Fiber.interrupt` → `ThreadCancelledEvent`, logged by the cancel path (a
  fiber interrupted before it starts runs no finalizer of its own);
- `spawn`, `cancel` and terminal events apply to the table at once, so
  `wait` right after `spawn` works; the bus copy is skipped;
- caps concurrency (`THREADS_MAX`, 3); a spawn past it is refused, a
  follow-up past it waits (§5);
- wraps run 0 in `withCausation(threadStartedEvent.id)`, a resumed run in
  `withCausation(threadResumedEvent.id)`;
- on a `ThreadMessageSentEvent` for an ended thread, or on any run's end,
  `drain` resumes the ended threads with queued messages while there is
  room. One drain at a time (a semaphore), so a thread can't resume twice;
- a resumed run reads the thread's events back from the log
  (`log.streamFrom(threadId)`, plus `getById` for a message whose
  client-made id sorts earlier), folds them with `threadConversation` and
  passes them to `Agent.run` as `history`, with the new messages as `goal`
  and `FOLLOW_UP_PREAMBLE` as the system prompt;
- `ThreadsApi.send(threadId, content, { from?, messageId? })` writes to a
  thread as the user or (`from: "main"`) as the main conversation;
  `describe` logs a `ThreadDescribedEvent`; `byName("#trip-plan")` finds a
  thread; `wait` resolves when the current run ends;
- the fold is over this server's own threads, but names are folded over
  every server's (`threadNames` over the whole log, plus a peer's new
  starts as they replicate), so a new name is checked against all of them.

`Agent.run` takes a `languageModel` now (`LanguageModels.get(alias)`).
Budget: `THREAD_MAX_STEPS` (40), `THREAD_TIMEOUT_MS` (15 min), per run.

## 10. UI

- A thread shows as a **card in the transcript**, among the message bubbles at
  the time it started (after the message that set it off), and scrolls with the
  history: `🧵 #name` with the title beside it, then a status line, and ✕ to
  cancel.
- **Names**: the card takes `ThreadStartedEvent.name`. A thread from an older
  log has none, so the fold gives it the one `assignThreadNames` makes over
  the started events in log order (`@laika/shared/thread-names`); cards an app
  stored before names existed are named when loaded. A name once made is kept,
  so pruning old cards renames nothing.
- **`#name` in the chat**: in a user or assistant bubble, the `#name` of a
  known thread is a chip (a tappable run on iOS and macOS) that opens its
  sheet (`client-core/thread-hashtags.ts`, syntax from `parseThreadHashtags`).
  Unknown names stay plain text, and nothing is linked inside code or a link.
- While a `#…` is typed at the end of the chat's draft, the composer offers up
  to 5 matching names, newest thread first.
- It **stays after the thread ends**, saying how: `✓ done · N steps`,
  `✗ failed`, `stopped` (cancelled) or `interrupted`. While running it reads
  `N steps · <latest progress>`; only then is there a ✕.
- A card older than the messages on screen shows once the user scrolls up to
  its time. The app keeps the last 200 finished cards.
- The fold is `client-core/thread-cards.ts`, shared by web and iOS. The ✕ goes
  `ClickedCancelThread` → `PostThreadCancel` → wire
  `ThreadCancelRequestedEvent`, and the card says "stopping…" at once.
- iOS and macOS: the same card as a native `ThreadCard` node
  (`chat.ios-binding.ts` → `NativeViewBridge.swift`), ✕ included, and the
  sheet as `ThreadSheet` with `ThreadStep` and `ThreadNote` items.
- **Tapping a card opens its conversation in a sheet** (`viewThreadSheet`
  in `chat.ui.ts`, one view for the three clients), oldest first:
  - the brief (goal, then context) as the user's first bubble;
  - a message Laika handed over from the main conversation
    (`ThreadMessageSentEvent.from: "main"`) as `Laika: <text>` on the
    thread's side; it does not count as a reply;
  - each step: what the model said, as a bubble renders markdown, and its
    tool calls as compact rows (`name ✓` / `name ✗`); a tapped row shows
    the args and the result or error, clipped to 500 characters;
  - each run's answer as an assistant bubble (`✗ failed: …` for a failed
    run), and a short note for a stop or an interruption;
  - each follow-up as a user bubble, placed where the run that took it
    starts (the `ThreadResumedEvent` whose `messageIds` holds it; a resume
    that arrives first still places it); one no run took yet sits last,
    marked "queued"; one just sent is pending ("sending…") until the server
    sends it back under the same id;
  - "working · <progress>" while the thread runs.

  Its header has 🧵 `#name`, the title, the description (when it says more
  than the title; a `ThreadDescribedEvent` updates it, the newest one wins),
  the card's status line, ✕ stop while running and Close. At the bottom a composer writes to the thread in any state, ended
  included: `SubmittedThreadDraft` → `postThreadMessage` → wire
  `ThreadMessageSentEvent { threadId, content, clientId }`.
- The sheet opens at half height. Dragging its handle up makes it full
  screen; dragging down goes back to half, or closes it from half. The web
  also closes on Esc and on a backdrop click; iOS and macOS on a tap outside
  (macOS: Esc too). The height is model state (`threadSheet.detent`); only
  the drag in progress lives in the renderer. iOS and macOS share one
  SwiftUI overlay (`ThreadSheetView`), since macOS has no sheet detents.
- The card's status line adds `· N replies` once the user wrote to the
  thread, and a follow-up's resume shows it running again.
- The fold (`thread-cards.ts`) keeps a per-card conversation
  (`ThreadCard.conversation`, optional, so cards saved before it still
  load). Replay-safe: an event whose id is already there, a step index
  already counted, a resume or an end of an older run change nothing. It
  keeps the newest 60 entries of a card, and the conversation of the
  newest 20 cards only (an older card's sheet says its steps were not kept).
- The web stores no cards: it replays the whole log, so a reload restores
  them.
- The iOS and macOS apps ask only for what is newer than their cursor, so they
  save the cards beside the cached messages (`LocalDatabase.saveThreads`, on
  every thread event) and load them at boot. A reset clears them; a stored
  value that no longer matches `ThreadCardSchema` is dropped. A step sent
  again is counted once (`ThreadStepData.index`).

## 11. Not in v1

- threads spawning threads (depth > 1);
- picking an interrupted run up where it stopped (a follow-up message runs
  the thread again on its logged conversation, but nothing resumes a run on
  its own);
- answering a follow-up in the middle of a run: it waits for the run to end
  (§5);
- a thread asking the user a question mid-run (would route through the gate:
  thread → `awaitingUser` → the answer goes to the thread, not the classifier);
- per-thread cost accounting;
- `#name` routing in a thread's own sheet (a sheet message is the thread's,
  whatever it names), and threads talking to each other by name;
- a plugin tool whose `requires` only a peer meets: this server doesn't
  offer it; an addressed remote tool call (like addressed dispatch) would;
- `list_threads` over a peer server's threads: each server lists, re-uses
  and routes to the threads it runs (names are still unique over all of
  them).

## 12. Decisions

Taken as recommended for v1 (2026-11-12); revisit any of them.

1. **Does the main thread ever wait?** Recommend: never in chat. `spawn` is
   always async; only skills may `wait`.
2. **Who tells the user the result?** Recommend: the main thread, in a new
   turn (§7). Alternative: the thread posts its answer directly (cheaper, one
   less model call, but the voice and context are off).
3. **Persist steps?** Recommend: yes, `ThreadStepEvent` in the log, results
   truncated. Gives the UI, debugging and v2 resume. Cost: log growth.
4. **Restart policy?** Recommend: `interrupted` + tell the user in v1; resume
   in v2.
5. **Where does the main thread live?** Today it is the fallback responder,
   which only runs when no skill matched. Should a matched skill's reply also
   be able to spawn (via `ctx.threads`), or only the fallback agent?
6. **Names: who picks them?** The main agent, at spawn (`name` required,
   a taken one refused, so it either re-uses or picks another). Not
   auto-suffixed for the agent: a silent `trip-plan-2` would hide that a
   fitting thread already exists. Skills get the suffix (`name` optional).
7. **Re-use or new?** The main agent decides, from `list_threads`
   (description, state, last activity). No embedding match on the server:
   the model reads the descriptions; the list is capped at 50 and filtered
   by words.
8. **Does a re-used run report to main?** Yes, when the main conversation
   sent the message (`from: "main"`, `reportsToMain` on the resume); a sheet
   message still does not. A batch mixing both reports.
9. **Hashtag routing.** Before the intent chip and the router, and without
   an `Intention*` event: the gate and the clients need none, and the
   `→ #name` line is the reply. Only the server writes `from: "main"`; a
   client posting it is counted as the user.
