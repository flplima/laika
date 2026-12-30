# Agent threads (draft spec)

Status: v1 core built, 2026-11-12.

| part | state | where |
| --- | --- | --- |
| `LanguageModel` / `DecisionModel` (§3) | built | `core/language-model.*.ts`, `core/decision-model.*.ts` |
| thread events (§6) | built | `packages/shared/events.ts` |
| state fold + runner (§5, §9) | built | `threads/threads.fold.ts` (fold), `threads/threads.runner.ts` (one run), `threads/threads.prompts.ts` (preambles), `threads/threads.service.ts` (boot, API, wiring) |
| main-thread tools (§7) | built | `threads/threads.tools.ts`, wired in `plugins/plugins.dispatcher.ts` |
| result → main-thread turn (§7) | built | `FallbackResponderLive` |
| `ctx.threads` for skills (§7) | built | `threads/threads.handle.ts` (late-bound: Threads depends on SkillRegistry), `plugins/plugins.context.ts` |
| UI card (§10) | built | `client/client-core/thread-cards.ts` (fold), `chat.ui.ts` `threadCard`, web and iOS cards with ✕ |
| follow-up messages to a thread (§5, §6, §9) | built 2026-11-28 | `ThreadMessageSentEvent` / `ThreadResumedEvent`, `threads/threads.conversation.ts` (`threadConversation`), `threads/threads.service.ts` (`drain`) |
| thread sheet: conversation + composer (§10) | built 2026-11-28 | `chat.ui.ts` `viewThreadSheet`, `thread-cards.ts` (`threadSheetEntries`), web, iOS and macOS |
| thread names, re-use, `#hashtags` (§4, §7) | built 2026-11-28 (server) | `@laika/shared/thread-names`, `threads/threads.tools.ts` (`list_threads`, `send_to_thread`), `threads/threads.hashtags.ts` |
| plugin tools in the toolbox (§8) | built 2026-11-28 | `registerPlugin(..., { tools })`, `plugins/plugin-tools.ts`, `plugins/plugins.toolbox.ts` |
| threads started for later (`waiting`), a thread's own follow-ups (§5, §13) | built 2026-11-28 | `ThreadStartedData.deferred`, `threads/threads.fold.ts`, `threads/threads.service.ts`, `threads/threads.tools.ts` (`makeThreadRunTools`), `client-core/thread-cards.ts` |
| a voice call is a thread while it lasts (§14) | built 2026-12-22 (server, client-core) | `threads/threads.calls.ts` (`startCall`, `endCall`), `calls/calls.session.ts`, `calls/calls.service.ts`, `client-core/thread-cards.ts` |
| long runs: messages mid-run, background jobs, next steps, limits (§16) | built 2026-12-30 (server) | `core/agent.service.ts` (`moreInput`), `threads/threads.jobs.ts`, `threads/threads.runner.ts`, `threads/threads.service.ts`, `plugins/plugins.dispatcher.ts` (`nextStepsMessage`) |
| job progress on the thread card (§10, §16) | built 2026-12-30 | `@laika/shared/events` (`THREAD_APP_JOB_EVENT_TYPES`), `threads/threads.runner.ts` (the wait's `title`, `line`), `client-core/thread-cards.ts` (`job`, `threadJobLine`) |
| token usage per model call, token cap per thread (§3, §16) | built 2026-12-30 (server) | `core/language-model.types.ts` (`AiUsage`), the adapters, `core/agent.service.ts` (`tokenBudget`), `threads/threads.fold.ts` (`tokens`), `threads/threads.runner.ts` (`threadBudgets`) |
| follow-ups: wake a thread at a time, once or every N (§13) | built 2026-11-28 (server) | `threads/threads.followups.ts` (fold, next fire, time parsing), `threads/threads.followup-timer.ts` (timer, firing), `threads/threads.tools.ts` (`schedule_followup`, `list_followups`, `cancel_followup`, `notify_user`, `stop_followup`) |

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

A **follow-up** wakes a thread later, at a time or every few minutes, by
sending it a message ("check the deploy at 23:20", "every 5 min, tell me if
the build is stuck"). A repeating one is quiet: the thread speaks to the
user only when something needs them (§13).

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
  `language-model.openai.ts`, `language-model.fake.ts`. Each adapter's
  `chat` returns the call's `usage` (`AiUsage`: input and output tokens)
  mapped from its vendor's response: Anthropic `usage` (cached prompt
  tokens count as input), OpenAI `usage.prompt_tokens` /
  `completion_tokens`, Gemini `usageMetadata` (thoughts count as output);
  the fake counts one token per 4 chars of what it was sent and wrote.
  A response without the field reports none, and counts as zero. Same for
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
  a time. A thread **started for later** (`spawn_thread({ run: "later" })`)
  is `waiting`: it has no run until a follow-up fires or a message comes,
  and that first run, started by a `ThreadResumedEvent { run: 0 }`, is run 0.
- **Reports to main**: whether a run's end becomes a main-thread turn (§7).
  Run 0 of a thread the main thread spawned does; so does a later run the
  main conversation started (`ThreadResumedData.reportsToMain`), and one a
  non-quiet follow-up woke (§13). A run that answers only sheet messages, or
  only quiet follow-ups, does not. Run 0 of a thread started for later
  reports by the same rule as a resume: a hand-off or a loud fire woke it,
  yes; a quiet fire or a sheet message, no.
- **Follow-up**: a timer on a thread: at a time, once or every N, it sends
  the thread a message (§13). Id = the id of its
  `ThreadFollowupScheduledEvent`.

## 5. Lifecycle

```
     spawn (run: "later")
 (none) ──────────────▶ waiting ── cancel ──▶ cancelled
   │                       │
   │                       │ a follow-up fires or a message comes:
   │                       │ resumed, run 0
   │        spawn          ▼                tool calls…
   └─────────────────▶ running ◀───────────────────────────┐
                       │  │                               │
             cancel    │  │ answer / max_steps /          │ resumed
         ┌─────────────┘  │ timeout / tool_error          │ (a user message
         ▼                ▼                               │  was queued)
     cancelled        completed | failed  ────────────────┤
                                                          │
   server restart while running ──▶ interrupted ──────────┘

   running ── ask_user, a call parked for approval, wait_for_job,
              or the work limit ──▶ needs_input
   needs_input ── an answer / the wait ends / the call or the job ends ──▶ running (resumed)
   needs_input ── cancel ──▶ cancelled
   running ── a message between two steps ──▶ running (continued, run N + 1)
```

`foldThreads` / `applyThreadEvent` (`threads/threads.fold.ts`) fold these
events into a table. Like the gate, it is a projection of the log, rebuilt at
boot; no snapshot is stored. A plain fold, not a statechart: seven states, and
an ended run stays ended (a late cancel can't relabel it). The only way out of
an end state is a `ThreadResumedEvent`, which starts the next run.

**Waiting** (`ThreadStartedData.deferred`): a thread spawned with
`run: "later"`, for a job at a later time ("at 23:20", "in an hour", "every
5 min"). It is neither running nor ended, takes no `THREADS_MAX` slot, and
runs for the first time when a follow-up fires or any message comes: the
drain emits `ThreadResumedEvent { run: 0 }` and run 0 reads the brief and
what woke it as one user turn, on the thread's own model (a follow-up round
after it runs on `fast`, §13). It reports to main when what woke it does
(§4). Cancelling a waiting thread ends it (`cancelled`, "cancelled before it
ever ran") **and cancels its follow-ups** (`by: "main"`, or `"user"` for a
client's request): it lived only for them. Cancelling a running thread
stops that run only and keeps them (§12, decision 13).

On boot, any thread with a run going (no terminal event since its start or
its last resume) is `interrupted`: the server emits `ThreadInterruptedEvent`,
and for a first run the main thread tells the user. An interrupted run is
never picked up where it stopped (§11). A waiting thread has no run going: it
stays waiting, and so does a `needs_input` one (§15).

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
- **Waiting thread**: the same, as its first run (`run: 0`).
- **Running thread**: nothing interrupts the run, but the message reaches
  it at its next step (§16): after the tool round under way, before the
  next model call, as a user turn. A `ThreadResumedEvent { continued: true
  }` takes it, so the run's end delivers it no second time. One that comes
  after the last step (the model already answered) starts the next run when
  this one ends, on everything that queued up meanwhile (one run for
  several messages, joined into one user turn).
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
  server can write `from: "main"` (or `"schedule"`, a follow-up's fire,
  §13): on a client-posted event either counts as the user's.
- **Unknown thread id, blank content**: ignored and logged; the fold skips
  them, so they never reach a queue. (`ingest` accepts the event: it does not
  know threads.)

A resumed run uses the thread's own model, toolset and a fresh budget. Its
model context is the thread's **whole conversation, rebuilt from the log**
(`threadConversation`): one user turn per run (goal and context for run 0,
the messages taken for each resume) and one assistant turn per ended run
(what the model said, then the answer or how the run ended), and last the
new messages. **Past tool calls are not replayed as calls.** Structured ones
are refused without their continuation token (Gemini's thought signature),
and calls written as text get copied: a resumed run once answered
`[called schedule_followup{…}] I'll check again in 5 min` as plain text,
nothing was scheduled, and main confirmed it. So the earlier runs' tool
activity goes in prose, in one labelled block at the head of the last user
turn:

```
What earlier runs found (these tool calls already ran; results may be cut short; to run one again, call the tool):
Run 1:
- `search` (q: nas) returned: 3 hits
- `read` failed: gone

The new message:
…
```

A step whose text was itself a written call is replayed as "(Here I wrote a
tool call as text instead of making it; nothing ran.)". A run cut by the
context cap (§13) loses its lines. Tool results are the truncated ones from
`ThreadStepEvent`; the model is told to call the tool again for the full
result.

**A written call is no answer** (`core/agent.written-call.ts`, in `Agent.run`,
so the main agent has it too): a step with no tool call whose text has a
known tool name right before `(` or `{`, or the old `[called ` form, is
recorded but not taken as the answer. The model gets one user turn, "You
wrote a tool call as text; nothing ran. Call the tool itself…", and the loop
goes on. A second one ends the run with `stopReason: "tool_error"` and an
answer saying it failed and nothing ran, so main reports a failure instead
of a confirmation. Prose that only names a tool ("I used notify_user") is
not a call.

## 6. Events (`@laika/shared/events`)

All server-emitted except the three the client may post: cancel, a
message to the thread, and a follow-up's cancel request.

| event | data | notes |
| --- | --- | --- |
| `ThreadStartedEvent` | `parentId`, `goal`, `context?`, `tools: string[]`, `model`, `budget`, `title`, `name?`, `description?`, `deferred?` | `causationId` = the message that triggered it. `title` is a 3–6 word label for the UI. `name`, `description`: always on new threads; absent in older logs (§4 gives them). `deferred: true`: started for later, `waiting` (§5); absent = false |
| `ThreadStepEvent` | `threadId`, `index`, `assistantText?`, `toolCalls: {name, args, result?, error?}[]` | one per loop turn (today's `AgentStep`). Results truncated to N KB |
| `ThreadCompletedEvent` | `threadId`, `answer`, `stopReason`, `run?`, `notified?`, `nextSteps?`, `tokens?` | `stopReason`: `completed`, `max_steps`, `timeout`, `tool_error` (also: wrote a tool call as text twice, §5). `run`: which run ended (absent = 0, in older logs). `notified: true`: the run called `notify_user`, so its end gets no main-thread turn (§13) |
| `ThreadFailedEvent` | `threadId`, `error`, `run?`, `notified?`, `tokens?` | provider error, crash. `tokens: { input, output }` on this and every event that ends a run (completed, failed, asked, waiting on a job): what the run spent (§16); absent in older logs = 0 |
| `ThreadCancelRequestedEvent` | `threadId` | client-emittable (a ✕ in the UI) or from the main thread |
| `ThreadCancelledEvent` | `threadId` | the fiber was interrupted |
| `ThreadInterruptedEvent` | `threadId` | emitted at boot for orphans |
| `ThreadMessageSentEvent` | `threadId`, `content`, `clientId?`, `from?: "user" \| "main" \| "schedule"`, `messageId?`, `followupId?`, `answer?`, `actionId?` | **client-emittable**: the user writing to the thread (`from` absent = `"user"`). Server-emitted with `from: "main"` for a hand-off from the main conversation; `messageId` = the chat message that sent it. With `from: "schedule"`, a follow-up fired: `messageId` = the `ThreadFollowupFiredEvent`, `followupId` = the follow-up. Server-only `answer: { requestId, how }`: it answers a question (§15); `actionId`: how a parked call ended. Queued (§5) |
| `ThreadResumedEvent` | `threadId`, `run`, `messageIds: string[]`, `reportsToMain?`, `quiet?`, `answers?` | an ended thread runs again (`running`), answering those messages, oldest first. `run` = 1, 2, …; `0` for a waiting thread's first run; `causationId` = the last message. `reportsToMain`: one of them is `from: "main"` or a non-quiet follow-up's fire, so this run's end gets a main-thread turn. `quiet`: every one of them is a quiet follow-up's fire. `answers`: the `ThreadInputRequestedEvent` this run answers (§15) |
| `ThreadInputRequestedEvent` | `threadId`, `run`, `kind: "question" \| "approval"`, `question`, `options`, `assumption`, `handoff`, `expiresAt`, `messageId`, `actionId?`, `limit?: "work" \| "tokens"`, `tokens?` | the run ended to wait for the user (`needs_input`, §15), in place of `ThreadCompletedEvent`. `messageId`: the card the user answers (the question card, logged next and caused by this event; or the approval card) |
| `ThreadJobStartedEvent` | `threadId`, `run`, `kind: "script"`, `skill`, `script`, `args`, `title`, `outputPath`, `filesDir`, `timeoutMs` | a background job (§16); its id is the job id. Not in `THREAD_EVENT_TYPES` (nor are the three below). This one and `ThreadJobFinishedEvent` hold paths and output: `clientVisible = false`, peers only. The wait and the progress go to the apps too (`THREAD_APP_JOB_EVENT_TYPES`), for the card |
| `ThreadJobProgressEvent` | `jobId`, `threadId`, `line` | the last non-empty stdout line, at most one per job every `THREAD_JOB_PROGRESS_MS` (10 s) |
| `ThreadJobAwaitedEvent` | `threadId`, `run`, `jobId`, `handoff`, `title?`, `line?`, `tokens?` | the run ended to wait for its job (`wait_for_job`): `needs_input` on the server, in place of a terminal event. `title`: the job's; `line`: its last progress line so far (absent from older servers) |
| `ThreadJobFinishedEvent` | `jobId`, `threadId`, `outcome: "ok" \| "failed" \| "timeout" \| "cancelled" \| "unknown"`, `exitCode?`, `tail`, `files`, `durationMs`, `error?` | how it ended; then (not for `cancelled`) a `ThreadMessageSentEvent` with `jobId` tells the thread |
| `ThreadDescribedEvent` | `threadId`, `description` | Laika gave a re-used thread a new one-line description; emitted just before the message it hands over |
| `ThreadFollowupScheduledEvent` | `threadId`, `message`, `at`, `everyMs?`, `until?`, `maxRuns?`, `quiet`, `by: "user" \| "main" \| "thread"` | a follow-up (§13); its id is the follow-up id. Times are epoch ms; `everyMs` absent = a one-off. `by: "thread"`: the thread scheduled it itself |
| `ThreadFollowupFiredEvent` | `followupId`, `threadId`, `n`, `scheduledAt`, `lateMs?` | the n-th fire (1-based), due at `scheduledAt`; `lateMs` when it went more than 30 s late (the server was down). The `ThreadMessageSentEvent` (`from: "schedule"`) follows, caused by it |
| `ThreadFollowupCancelledEvent` | `followupId`, `threadId`, `by` | it ended: `user`, `main`, `thread` (someone stopped it), `until`, `cap`, `max_runs`. A one-off that fired ends without one |
| `ThreadFollowupCancelRequestedEvent` | `followupId` | **client-emittable** (✕ in the sheet); the thread's server answers with `ThreadFollowupCancelledEvent` (`by: "user"`) |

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

The main agent gets five thread tools (`threads/threads.tools.ts`), plus
the three follow-up tools of §13:

```ts
list_threads({ query?: string })
  → { threads: { name, description, title, state, steps, lastActivity,
                 nextFollowup? }[],
      totalThreads? }   // newest activity first, ≤ 50; ended ones too

spawn_thread({
  name: string,          // short, specific: "trip-plan"; free text is slugified
  description: string,   // one line on what it is about
  title: string,
  goal: string,          // self-contained: the thread can't see the chat
  context?: string,      // facts from the chat the thread needs
  tools?: string[],      // names, ⊆ the main thread's tools; default all
  model?: "default" | "fast" | "smart",  // LanguageModels aliases (§3)
  run?: "now" | "later", // later: created waiting, runs when a follow-up fires (§5)
}) → { name, threadId, status: "started" | "waiting" }

send_to_thread({ name: string, message: string, description?: string })
  → { name, status: "sent" | "queued" }

thread_status({ name? , threadId? }) → { name, state, steps, lastProgress,
                                         nextFollowup?, … }
  // neither: every running or waiting thread
cancel_thread({ name?, threadId? }) → { name, threadId, stopped }
  // running: stops this run, keeps its follow-ups;
  // waiting: ends it and cancels its follow-ups
```

`state` is one of `waiting`, `running`, `completed`, `failed`, `cancelled`,
`interrupted`; `nextFollowup` is the soonest active follow-up's next fire, in
the user's time zone.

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
sees the terminal event and runs a main-thread turn with the result injected
(for a run that reports to main, §4):

```
system: thread #nas-compare ("Compare NAS options") completed. Its answer:
…
```

The main model decides what to tell the user: relay it, summarize it, or
follow up with another thread. The thread posts to the chat itself only
through `notify_user` (§13), a quiet follow-up's only voice; a run that did
gets no main-thread turn at its end, so the user hears the news once.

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
- every thread run also gets tools the main thread never has:
  `notify_user`, `stop_followup`, and its own `schedule_followup`,
  `list_followups` and `cancel_followup`, which act on that thread only
  (§13);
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

`Threads` service (`threads/threads.service.ts`; one run is `threads/threads.runner.ts`):

- subscribes to `ThreadStartedEvent`, forks a fiber running the
  `Agent.run` loop on `LanguageModels.get(thread.model)` with `brief: false` (the answer goes to a model, not the
  user) and the thread's budget;
- `onStep` → emits `ThreadStepEvent`;
- keeps `Map<threadId, Fiber>` for cancel; `ThreadCancelRequestedEvent` →
  `Fiber.interrupt` → `ThreadCancelledEvent`, logged by the cancel path (a
  fiber interrupted before it starts runs no finalizer of its own);
- `spawn`, `cancel` and terminal events apply to the table at once, so
  `wait` right after `spawn` works; the bus copy is skipped;
- caps concurrency (`THREADS_MAX`, 5); a spawn past it is refused, a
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
  and a preamble picked by who woke it (`FOLLOW_UP_PREAMBLE`,
  `MAIN_FOLLOW_UP_PREAMBLE`, `SCHEDULED_PREAMBLE`, …) as the system prompt;
- every run's system prompt starts with the current local time, 24 h, in
  `TZ` (`nowLine`: `Now: Saturday 2026-11-28 23:24 (Asia/Tokyo).`), so a
  thread can say "I'll check again at 23:29" and be right;
- `ThreadsApi.send(threadId, content, { from?, messageId? })` writes to a
  thread as the user or (`from: "main"`) as the main conversation;
  `describe` logs a `ThreadDescribedEvent`; `byName("#trip-plan")` finds a
  thread; `wait` resolves when the current run ends;
- the fold is over this server's own threads, but names are folded over
  every server's (`threadNames` over the whole log, plus a peer's new
  starts as they replicate), so a new name is checked against all of them.

- follow-ups (§13): the fold of `ThreadFollowup*` events over this server's
  threads, one timer fiber that fires them as `from: "schedule"` messages,
  and `scheduleFollowup` / `cancelFollowup` / `followups` /
  `fireDueFollowups(now)` (the timer's step, which tests drive with a
  chosen `now`) on `ThreadsApi`.

`Agent.run` takes a `languageModel` now (`LanguageModels.get(alias)`).
Budget: `THREAD_MAX_STEPS` (40), `THREAD_TIMEOUT_MS` (15 min), per run;
`THREAD_WORK_LIMIT_MS` (4 h) and `THREAD_TOKEN_LIMIT` (2,000,000) per
thread over all its runs (§16).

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
- A thread whose run waits for a **background job** stays running and reads
  `⏳ <job title> · <its last line>` until the job's end resumes it (§16).
- A thread **started for later** (`ThreadStartedData.deferred`) folds to
  `waiting`: the card reads `⏰ waiting · 23:20` (its soonest follow-up's
  next fire, local time; `⏰ waiting` with none), has no ✕, and is never
  pruned. Its sheet's header says the same and its composer writes to it
  (which runs it). The first `ThreadResumedEvent` (run 0) makes it running;
  a cancel makes it `stopped`, noted "cancelled before it ran".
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

### Follow-ups in the apps

A **follow-up** wakes a thread at a time, once or every N, by sending it a
message. The clients read its events and can cancel one
(`client-core/thread-followups.ts`):

- **Fold**: each card keeps its follow-ups (message, `at`, `everyMs`,
  `until`, `maxRuns`, `quiet`, how many times it fired, when last, and who or
  what cancelled it) and the newest 60 fires. A one-off that fired and a
  cancelled one are no longer active. The next fire is worked out from the
  events: `at`, then the first `at + k × everyMs` after the last fire, none
  past `until` or after `maxRuns`. A card keeps its newest 20 ended
  follow-ups, and a card with an active one is never pruned. Replays change
  nothing; cards stored before follow-ups existed still load.
- **Card**: the status line adds `⏰ 23:20` or `⏰ every 5 min` for the
  active one due soonest (`+1` for each other).
- **Sheet**: under the header, a row per active follow-up,
  `⏰ every 5 min until 23:30 · next 23:15 · 3 checks` (or `⏰ at 23:20`),
  with ✕: `ClickedCancelFollowup` → `postFollowupCancel` → wire
  `ThreadFollowupCancelRequestedEvent { followupId }`. The row says
  "cancelling…" until `ThreadFollowupCancelledEvent` arrives. With none
  active, one muted line says how the last one ended:
  `⏰ ended (cancelled by you)`, `(until)`, `(cap)`, …
- **Conversation**: a `ThreadMessageSentEvent` with `from: "schedule"` is no
  user bubble and no reply, only a centred line, `⏰ check 3 · 23:15` (the
  time it was due), plus `· late 12 min` when it fired late. A quiet run's
  answer stays in the sheet like any other; what `notify_user` posts is an
  ordinary chat message whose `#name` opens the sheet.
- Times are the device's local time, 24 h.

## 11. Not in v1

- threads spawning threads (depth > 1);
- picking an interrupted run up where it stopped (a follow-up message runs
  the thread again on its logged conversation, but nothing resumes a run on
  its own);
- interrupting a model call for a message: it waits for the step under way
  (§16);
- a thread asking mid-run and waiting inside the run: it asks by ending the
  run instead (§15);
- several questions at once from one thread, or a thread asking a peer's
  user: one question per run, on the thread's own server;
- per-thread cost accounting;
- `#name` routing in a thread's own sheet (a sheet message is the thread's,
  whatever it names), and threads talking to each other by name;
- a plugin tool whose `requires` only a peer meets: this server doesn't
  offer it; an addressed remote tool call (like addressed dispatch) would;
- `list_threads` over a peer server's threads: each server lists, re-uses
  and routes to the threads it runs (names are still unique over all of
  them);
- follow-ups: cron-like rules ("weekdays at 9"; that is a custom schedule's job), editing a
  follow-up (cancel it and schedule another), and moving a follow-up to
  another server when its thread's server is gone for good.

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
10. **Follow-ups are messages.** A fire is a `ThreadMessageSentEvent`
    (`from: "schedule"`), so it queues, waits for a slot and rebuilds the
    conversation like any message; no second runner. Quiet by default when
    repeating: a thread woken every 5 min that reported every round would
    flood the chat, so it speaks through `notify_user` only.
11. **Who fires.** The thread's server, not the `LAIKA_RUNS_SCHEDULES`
    one: the thread runs there, and the fold of follow-ups is over that
    server's threads only, so no two servers can fire the same one.
12. **Missed fires.** One late fire after a downtime, then the interval
    resumes on its grid: the thread wants to know the state now, not to
    replay every round it slept through.
13. **Cancelling a thread keeps its follow-ups.** ✕ stops the current run;
    the next fire runs the thread again. Stopping the watch is
    `cancel_followup`, the follow-up's own ✕, or the thread's
    `stop_followup`. Except a **waiting** thread (started for later): it
    never ran and lives only for its follow-ups, so cancelling it ends it
    and cancels them.
14. **A job for later doesn't run now.** `spawn_thread({ run: "later" })`
    creates the thread waiting; its first run is run 0 whenever a fire or a
    message wakes it. A job for now and also later is `run: "now"` plus a
    follow-up.
15. **A thread schedules its own checks** only on itself (no `thread`
    argument), at most 3 active follow-ups per thread, whoever scheduled
    them. A `#name` hand-off ("check again in 5 min") lands in a run that
    reports to main, so its confirmation reaches the chat.

## 13. Follow-ups

A **follow-up** wakes a named thread at a time, once or every N, by sending
it a message. "Check the deploy at 23:20" is a thread with the facts in its
context plus a one-off follow-up; "every 5 min, tell me if the build is
stuck" is the same with a quiet repeating one. Code:
`threads/threads.followups.ts` (pure: fold, next fire, time parsing, the
header a fired run reads), the timer and firing in `threads/threads.followup-timer.ts`,
the tools in `threads/threads.tools.ts`. Events: §6.

### The main agent's tools

```ts
schedule_followup({
  thread: string,        // its #name
  message: string,       // what to do at every fire; must stand on its own
  at?: string,           // "23:20" (the next one) or ISO; the user's TZ
  in?: string,           // "10m", "1h30m"
  every?: string,        // "5m"; at least 1 min
  until?: string,        // a time ("23:00", ISO) or a duration ("2h")
  max_runs?: number,
  quiet?: boolean,       // default: true when `every` is set, false for a one-off
}) → { id, thread, message, state, next, first, every?, until?, maxRuns?,
       fired, quiet, timeZone, note }

list_followups({ thread? }) → { followups: [same shape] }   // the active ones
cancel_followup({ id } | { thread }) → { cancelled: string[] }
```

- `at` or `in`, not both. A repeating one with neither starts one interval
  from now. A one-off can't take `until` or `max_runs`.
- Every reason a follow-up is refused comes back as the tool's error, with
  the reason ("`every` must be at least 1 min.", "That time has already
  passed.", "No thread #x.").
- Times the user says are in the user's time zone (`TZ`, default UTC);
  the tools show them back in it (`2026-11-28 23:20`).
- `THREADS_PROMPT` tells the main agent: spawn or re-use the thread with the
  facts in its context, then schedule; confirm in one line with the time(s).
  A job only for later ("at 23:20", "in an hour", "every 5 min") is spawned
  with `run: "later"` (the thread waits, §5), then scheduled; a job for now
  and also later is `run: "now"` plus the schedule.
- A skill can do the same through `ThreadsApi.scheduleFollowup` (epoch ms,
  not words).

### A thread run's tools

Every thread run gets tools the main agent never has:

- `notify_user({ text })` posts an assistant `MessageCreatedEvent` in the
  main chat: content `#<thread-name> <text>`, `metadata: { threadId,
  followupId? }` (`followupId` when a follow-up woke the run). It is a quiet
  run's only way to speak. **One message per run**: a run that called it
  has `notified: true` on its terminal event, and that end gets no
  main-thread turn (`endReportsToMain`), even when the run reports to main
  (a loud fire, a hand-off); the event is still logged and the sheet shows
  it. A run that did not call it reports as before. A loud follow-up run's
  system prompt says its answer reaches the user anyway, so `notify_user`
  is for quiet runs (`LOUD_RUN_NOTE`, `QUIET_RUN_NOTE`).
- `stop_followup({ id? })` ends one of the thread's follow-ups
  (`by: "thread"`); default, the one that woke this run. The thread calls it
  when the job is done ("the build is green, nothing left to watch").
- `schedule_followup({ message, at?, in?, every?, until?, max_runs?,
  quiet? })`, `list_followups({})`, `cancel_followup({ id? })`: the main
  agent's tools, scoped to this thread (no `thread` argument; `by:
  "thread"`; `cancel_followup` without `id` cancels all of the thread's).
  At most 3 active follow-ups per thread (`MAX_THREAD_FOLLOWUPS`), whoever
  scheduled them; the 1 min interval and the 6 h cap apply. A refusal is
  the tool's error, with the reason. Every run's system prompt says it may
  schedule its own checks when asked ("check again in 5 min") and should
  say the time(s) in its answer as absolute local times, 24 h ("I'll check
  again at 23:29"), worked out from the `Now:` line (§9); the tool's result
  carries them already, in `TZ`. "`#build-watch` check again in 5 min" is a
  hand-off (§7): that run reports to main, so the confirmation reaches the
  chat; the one-off it schedules is loud, so its fire reports too.

### Firing

- The fold (`foldFollowups`) gives each follow-up its fires so far and the
  last one's time. **Next fire** (`nextFire`): a one-off fires at `at`;
  repeating fires sit on a grid, `at + k·everyMs`, and the next one is the
  first slot after the last fire went.
- One timer fiber sleeps until the soonest next fire (a minute at most), or
  until a follow-up changes. A fire logs `ThreadFollowupFiredEvent { n,
  scheduledAt, lateMs? }`, then `ThreadMessageSentEvent { from: "schedule",
  messageId: <the fired event>, followupId }`, caused by it. From there it is
  a message like any other (§5): it runs the thread at once if it ended,
  after the current run if it is running, when a slot frees past
  `THREADS_MAX`.
- **No pile-up**: a fire whose follow-up still has a fire queued (the thread
  is still busy with the last one) is skipped and logged; the schedule moves
  on to the next slot.
- **Quiet**: a run whose messages are all quiet fires has
  `ThreadResumedData.quiet: true` and does not report to main; nobody reads
  its answer unless they open the sheet. A non-quiet fire reports to main,
  like a hand-off. A run mixing a fire with the user's sheet message is
  neither quiet nor reported, as a sheet run.
- **What the run reads**: before the message, a header:
  `[Follow-up <id> fired (fire 3, every 5 min, stops 2026-11-29 05:20). Quiet: nobody reads this answer. Call notify_user only when something needs the user's attention; otherwise just answer briefly for the record. Call stop_followup when there is nothing left to watch.]`,
  and a system prompt for follow-up runs (`SCHEDULED_PREAMBLE`).
- **Model**: a run woken only by follow-ups uses the `fast` model, unless
  the thread was spawned with a model of its own (`fast` or `smart`); a
  thread on `default` runs its follow-up rounds on `fast` (`runModel`). The first
  run of a thread started for later is its real job, not a round: it uses
  the thread's own model.

### Which server fires

**The server that runs the thread**, whatever `LAIKA_RUNS_SCHEDULES` says
(that flag is for skills' cron jobs and custom schedules). The fold of
follow-ups is over this server's own threads only, so no two servers fire
the same follow-up, and a follow-up keeps firing where its thread lives.
The client's `ThreadFollowupCancelRequestedEvent` may reach any server: the
thread's server answers it even when it came replicated from a peer (it
reads that one event on the **all** channel; no other server can act on
it). One left unanswered while the server was down is answered at boot.

**After a downtime**: a follow-up whose fire time passed while the server
was down fires **once** at boot, with `lateMs`, then resumes its interval at
the next grid slot after that late fire: no burst of the missed fires. A
fire more than 30 s late carries `lateMs`. A follow-up whose `until` (or
cap) passed while the server was down ends without firing.

### Ending

| how | `ThreadFollowupCancelledEvent.by` |
| --- | --- |
| past `until`: the next slot is after it | `until` |
| fired `maxRuns` times (said right after the last fire) | `max_runs` |
| repeating with neither `until` nor `maxRuns`: the next slot is more than 6 h after `at` | `cap` |
| the thread's `stop_followup` or its own `cancel_followup` | `thread` |
| cancelling a waiting thread (§5) | `main` (or `user` for a client's request) |
| the main agent's `cancel_followup` | `main` |
| the client's `ThreadFollowupCancelRequestedEvent` (✕ in the sheet) | `user` |

A one-off that fired is done (`FollowupView.state: "done"`) with no event.
**Cancelling a running thread (✕ on its card) does not cancel its
follow-ups**: it stops the current run only, and the next fire runs the
thread again. Cancelling a waiting one does (§5).

Limits, enforced by the server whoever schedules: `everyMs` ≥ 60 000;
`at` not in the past; `until` after `at`; `maxRuns` a whole number ≥ 1; the
6 h cap above. A thread scheduling its own: at most 3 active per thread.

### Context cap

A thread woken every 5 min grows fast. When a run's conversation is rebuilt
(`threadConversation`, option `rounds`), a **round** is a run all of whose
messages are follow-up fires. The brief, every other run, and the newest 6
rounds (`FOLLOWUP_ROUNDS_KEPT`) stay whole; each older round becomes one line,
`- <time in the user's TZ>: <the round's answer, 160 chars>`, gathered under
`[Earlier follow-up rounds, one line each …]` onto the turn just before
them. The run being answered is never cut.

## 14. Voice calls

Every live voice call (`calls/`) is a thread for as long as it lasts, and
stays in the thread list afterwards.

- **Start.** As the call goes live, `Threads.startCall` logs a
  `ThreadStartedEvent` with `kind: "call"`, `callId`, `parentId:
  "call:<mode id>"`, the mode's title, a unique `#name` made from it (over
  every thread, peers' included, as `spawn` does), a one-line goal saying it
  is a voice call in that mode, the main thread's tools and `model:
  "default"`. `call_started` and `call_ended` carry its id as `threadId`.
  Calls reaches Threads through `ThreadsHandle`: Threads is built after
  Calls.
- **Run 0 is the call.** No agent runs for the start, and a live call takes
  no slot under `THREADS_MAX` (`isLiveCall`).
- **End.** The call ends its thread (`Threads.endCall`):
  `ThreadCompletedEvent` with one line (`Call ended after 12:04 · 2
  bookmarks`) for a hang-up, the timer, the cap or a drop;
  `ThreadFailedEvent` for `reason: "error"`. Both carry `notified: true` and
  the parent is not `main`, so there is no main-conversation turn.
- **Stop.** A `ThreadCancelRequestedEvent` for a live call's thread is left
  to Calls, which hangs up as the client's End does; the thread then ends
  through the call, with no `ThreadCancelledEvent`.
- **Restart.** A server that stops during a call finds the thread running at
  boot and marks it `interrupted`, like any other.
- **Messages.** While the call is on, a `ThreadMessageSentEvent` queues. After
  it, the drain runs it as a text run of the same thread. That run reads the
  call's transcript in the call's own turn, when the asset named by
  `call_ended.transcriptAssetId` is still there (`Assets.read`); without it,
  only the one-line result. The transcript is read for the run and never
  logged: it is an asset so it can expire (`CALL_TRANSCRIPT_DAYS`).
- **Several servers.** Only the server holding the call emits these, with
  `Events.emit`. Threads and Calls follow local events only, so nothing a
  peer absorbs starts, runs or ends anything.
- **Clients.** A call thread's card has `kind: "call"` and `callId`. It stays
  in `model.threads` (`#name` links, `#` suggestions, its sheet) but is not
  placed in the transcript (`interleaveThreadCards`): the call bar shows it
  live and the call's card afterwards.

## 15. Asking the user

A thread can ask the user, and wait for the answer, without blocking: a run
that waits would die at a restart and hold a slot. So asking **ends the
run** and the answer starts the next one. The wire contract the apps draw
from is in [`../README.md`](../README.md#thread-questions-the-contract-with-the-apps).

**`ask_user({ question, options?, assumption, handoff, wait? })`**, a tool
only thread runs get. `options`: 2 to 4 short labels (at most 40 chars), or
none for an open question; the user can always type instead. `assumption`:
what the thread does if no answer comes (required). `handoff`: what it knows
and what it will do with each answer; the next run reads it, since the
rebuilt conversation cuts tool results to 2,000 chars. `wait`: a duration,
at least 1 min, at most 24 h; default 12 h. One question per run: a second
call is refused. The tool returns `endRun(…)` (`core/agent.tool.ts`): a
typed outcome, not an exception. `Agent.run` finishes the round (the other
calls of that turn run too), records it, and returns with stop reason
`needs_input` without asking the model again.

**A call parked for approval is the same path.** The runner wraps every
toolbox tool of a thread run: a result `{ status: "waiting_for_approval" }`
ends the run too. If a run both asked and parked a call, the question wins;
the call's end comes to the thread as a message anyway.

**When the run ends waiting**, the runner logs `ThreadInputRequestedEvent`
(state → `needs_input`) and, for a question, posts the card: one assistant
message in the main chat, `#name asks: …`, caused by the request, with the
`threadQuestion` prompt (`threadQuestionPrompt`: exact, first answer wins,
late answers ignored, a card that typing in the chat never answers, a text
field, a plain push). An approval posts nothing more: the approval card is
the question.

**`needs_input` is not an end.** `wait()` does not resolve; it holds no
`THREADS_MAX` slot (the drain runs as soon as it starts waiting); it is not
marked interrupted at boot; ✕ cancels it (and closes its card); and a
follow-up does not fire while it waits (a repeating one skips its slots, a
one-off waits and fires once the thread goes on). A follow-up's message
queued before the run asked does not resume it either: only an answer does.

**What answers it** (`threads/threads.service.ts`):

- a press on the card or its text field (`MessageActionSelectedEvent`), read
  from **every** server's events, since the user may answer through a peer;
  only the thread's own server has it in its table, so only it acts, once.
  Only `source: "client"` counts. A button becomes its label, text the text,
  a dismissal (`selected: null`, no text) a note to go on with the
  assumption;
- a message in the thread's sheet, or a hand-off from the main
  conversation: it answers as it is, and the server closes the card with
  that text so every client shows it answered;
- the end of the wait: the follow-up timer also expires questions (rebuilt
  from the log at boot, like the follow-ups); the thread is sent "No answer
  came … go on with your assumption (…) and say in your answer that you
  assumed it". The gate closes the card at the same deadline;
- for an approval: the call's end. The actions service sends the thread how
  it ended (ran with its result, failed, denied, expired, unknown) instead
  of a line in the main chat.

The answer is a `ThreadMessageSentEvent` like any other (server-only
`answer: { requestId, how }`), so it queues, waits for a slot and rebuilds
the conversation as every message does. The first one marks the question
answered in the fold (`PendingInput.answeredBy`): a second answer, a late
press, or a press another server replicated twice does nothing. The resume
says `answers: <requestId>`; it reports to the main conversation when the
run that asked did, and it reads `ANSWERED_PREAMBLE`: go on from where you
stopped, with your note and the answer, or with your assumption, said out
loud.

**In the rebuilt conversation** the asking run's assistant turn ends with
the question, the options, the assumption and the handoff note, and the
answer is the next user turn, headed `[The user's answer to your question]`
(or `[Your question went unanswered]`, `[The tool call you waited on]`).

**Decisions** (2026-12-30):

1. Default wait 12 h, at most 24 h, at least 1 min; when it passes the
   thread goes on with its assumption and must say it assumed. Never
   silently.
2. A dismissal (✕ on the card) is an answer: the thread goes on with its
   assumption at once, rather than waiting out the 12 h for nothing.
3. Any non-follow-up message while it waits answers it (a sheet message, a
   hand-off), not only the card.
4. An approval in a thread waits on the call; its end goes to the thread,
   never to the main chat. A call a cancelled thread parked still runs if
   approved later; its result then starts a new run of that thread.
5. The question card's push is plain (`pushCategory: null`): its buttons
   change with every question, and a notification category has fixed ones.

## 16. Long runs

Built 2026-12-30 on the server; the apps draw a job wait on the thread's
card (below, "Background jobs"). Everything else reuses what the wire
already had.

### Messages mid-run

`Agent.run` takes `moreInput: () => Effect<string[]>`, called after every
tool round that did not end the run, before the next model call (never
after the final answer, never at the last step). What it returns is one
more user turn. A thread run passes a hook that takes the thread's queue:

- under the drain's lock, if the thread is running this run and has queued
  messages, the server logs `ThreadResumedEvent { run: N + 1, messageIds,
  continued: true, reportsToMain? }` (it reports to main if run N did, or a
  message is a hand-off or a loud fire);
- the fold takes those messages off the queue and renumbers the run; the
  runner goes on as run N + 1, so its steps, its end and any question carry
  the new number. The fiber is not restarted.

**Which messages a run consumed** is in the log: every message is in the
`messageIds` of exactly one `ThreadResumedEvent`, a `continued` one when a
run took it mid-way. The drain at the run's end finds an empty queue, so
nothing is delivered twice. The model reads each one headed
`[A message that came while you were working]`. In a later rebuilt
conversation a `continued` resume is a run boundary like any other: the
steps before it, then the message as a user turn, then the steps after.
Old and new clients place the message there too (they place messages by
`ThreadResumedEvent.messageIds`, and run N + 1 is newer than run N).

The per-run cap stays 15 minutes: a mid-run message is useful well within
it, and the work limit below is what a long task is held to.

### Background jobs

Two thread-run tools, offered when the run has `run_script`:

- `start_job({ kind: "script", skill, script, args, title })` starts a
  script of a skill **loaded in this run** (the `run_script` rule) and
  returns `{ jobId, outputPath, filesDir, … }` at once. The script is
  resolved as `run_script` resolves it (`resolveSkillScript`: confined to
  the skill's `scripts/`, an interpreter for a non-executable file), run
  with `args` as its argv and no shell, cwd the skill folder, `SKILL_DIR`
  and `JOB_OUTPUT_DIR` in its env, in its own process group. A remote
  skill's scripts can't be jobs. At most 3 running per thread.
- `wait_for_job({ jobId, handoff })` ends the run (`endRun`): the runner
  logs `ThreadJobAwaitedEvent`, and the thread is `needs_input` with a
  pending input of kind `job` in the server-side fold (the wire's
  `ThreadInputKind` is unchanged). It holds no slot and spends no model
  turn while it waits. A job that has already ended returns its result
  at once instead. If a run both asks and waits, the question wins.

The runner (`threads/threads.jobs.ts`):

- output, stdout and stderr as they come, goes to
  `<THREAD_JOBS_DIR>/<jobId>/output.log`; the event has the path, never the
  content. Files go to `<jobId>/files/` (`JOB_OUTPUT_DIR`); only those are
  listed as "the files it wrote".
- progress: every `THREAD_JOB_PROGRESS_MS` (10 s), the last non-empty
  stdout line, if it changed, as `ThreadJobProgressEvent`. The server fold
  shows it as the thread's `lastProgress` (`thread_status`,
  `list_threads`). The line is clipped to 200 chars; it is script output
  the user asked for, never the output file's content or path.
- the apps (`client-core/thread-cards.ts`): `ThreadJobAwaitedEvent` (with
  the job's `title` and its `line` so far) and `ThreadJobProgressEvent`
  reach them (`THREAD_APP_JOB_EVENT_TYPES`; the start and the end, which
  hold paths and output, are `clientVisible = false`). The card stays
  `running`, not `needs_input`: the user has nothing to do, so it is not in
  the drawer's Needs you, it is never pruned, and ✕ cancels the thread
  (and kills the job). It keeps `job: { id, title, line }` and says
  `⏳ <title> · <line>` (the line made one line and clipped) on the card,
  the sheet's header and its working line; a progress event of that job
  replaces the line, another job's is not drawn. Progress is not a step:
  steps stay the model's rounds. The `ThreadResumedEvent` the job's end
  starts (or an end, or a cancel) drops it, so a reload that replays a
  long-finished job's events shows nothing of it. An older app ignores both
  events (its translate passes only `THREAD_EVENT_TYPES`, and the fold's
  default branch drops what it does not know); an older server sends no
  `title` (the card says `⏳ background job`) and no `line`.
- the end: `ThreadJobFinishedEvent`, then a `ThreadMessageSentEvent {
  jobId }` to the thread with the outcome, the exit code, the files, the
  output's path and its last 4,000 characters. That message answers a wait
  on that job (and only that: a job's end never answers a question); if
  the job ended before the run logged its wait, the queued result answers
  the wait as soon as it is logged. Without a wait it is an ordinary
  message: it reaches a running run at its next step, or runs an ended
  thread again. It reports to main when the run that started the job did.
- limits: killed (TERM to the group, KILL 5 s later) after
  `THREAD_JOB_TIMEOUT_MS` (2 h), outcome `timeout`. ✕ on the thread kills
  its jobs, outcome `cancelled`, and the thread is not told (it was
  cancelled).
- several servers: a job is the server's that started it. The jobs fold
  reads only its own events, so a peer's job is never touched. At shutdown
  the server kills its jobs' processes; at boot a job its log shows running
  ends `unknown` and the thread is told ("the server restarted while it
  ran … it was not started again"), never retried silently.

### Next steps

`offer_next_steps({ steps })`: 1 to 3 distinct labels, at most 40 chars.
The run's `ThreadCompletedEvent` carries them as `nextSteps` (only when it
completed normally). When that end gets a main-thread turn, the turn's
system line says so, and its reply is posted as a card
(`nextStepsMessage`): `metadata.card` with the thread's `#name` as title,
its title as subtitle and the reply as body, `metadata.threadId`, and the
`threadNext` prompt (`threadNextPrompt`: exact, first tap wins, late taps
ignored, `capturesComposer: false`, `answerableAfterReload: true`,
`closedByOtherMessages: false`, 7 days, then the gate closes it and nothing
else happens; plain push). Without next steps the reply is posted exactly
as before. A run that called `notify_user` gets no turn, so no card.

A tap (a client's `MessageActionSelectedEvent`, to any server: the thread's
server reads every server's) sends the label to the thread as
`ThreadMessageSentEvent { from: "main", messageId: <the card> }`, so the run
it starts reports back to the main conversation; a completed thread simply
runs again (the fold has always allowed a resume of an ended thread). The
card counts as answered once a message names it as `messageId`, so a
second tap, a replay or a restart sends nothing more. The body is the main
turn's reply rather than the raw answer: it is what the user is told.

### Limits

| limit | env | default | at the limit |
| --- | --- | --- | --- |
| running threads | `THREADS_MAX` | 5 (was 3) | a spawn is refused, a message waits; waiting threads (for the user, a job, a later time) hold no slot |
| one run | `THREAD_TIMEOUT_MS` | 15 min | the run ends `timeout`, as before |
| work per thread | `THREAD_WORK_LIMIT_MS` | 4 h | the thread asks |
| tokens per thread | `THREAD_TOKEN_LIMIT` | 2,000,000 (0 = off) | the thread asks |
| a job | `THREAD_JOB_TIMEOUT_MS` | 2 h | killed, reported |

**Work time** is folded from the log (`ThreadView.workMs`): from a run's
start (the thread's start, or a resume that is not `continued`) to its end
(a terminal event, a `ThreadInputRequestedEvent`, a
`ThreadJobAwaitedEvent`). Waiting is not work. A run cut off by a restart
counts up to its last event. A run is given `min(its cap, what is left)`;
when what is left ran out, the runner does not log `timeout` but asks, on
the `ask_user` path: `ThreadInputRequestedEvent { kind: "question", limit:
"work", question: "I have used my 4 hours; continue?", options: ["Continue",
"Stop"], assumption: "Stop here and report what I have" }` and its card.
The answer resumes it:

- **Continue** (or "yes", "go on", typed): the fold counts a grant
  (`workGrants`), and the thread may work as long again.
- **Stop**, a dismissal or no answer: one last run with no tools, one step
  and 2 minutes, told to give its final answer with what it has. It ends
  `completed` and reports as the run that asked did.

**Tokens** are folded the same way (`ThreadView.tokens`, `tokensUsed`):
the sum of `tokens: { input, output }` on the events that end runs
(`ThreadCompletedEvent`, `ThreadFailedEvent`, `ThreadInputRequestedEvent`,
`ThreadJobAwaitedEvent`), each what its run spent over every model call
(§3: `AiChatResponse.usage`; a call whose vendor did not say counts as
zero). A `continued` resume carries none: the run goes on, and its end
counts both parts. Events from before carry none and count as zero. A
cancelled or interrupted run's tokens are not counted (its fiber is gone
before it can say).

A run gets `tokenBudget` = what is left; `Agent.run` checks it before every
model call after the first and stops with `token_limit` once it is spent.
The runner then asks as at the work limit, with `limit: "tokens"` and
"I have used my token budget (2,000,000 tokens); continue?". A thread
already past it when a run would start asks before any model call.
Continue grants another budget of the same size (`tokenGrants`); Stop, no
answer or a dismissal gives the same last, tool-less answer. Both budgets
are one mechanism (`threadBudgets` in `threads.runner.ts`): whichever runs
out first asks, and Continue grants only that one. `0` turns a budget off.
`thread_status` and `list_threads` show `tokensUsed`.

