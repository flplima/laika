# How Laika uses AI models

Laika does not send everything to one big model. A message climbs a ladder,
and stops at the first step that can handle it. Lower steps are faster,
cheaper and work offline; higher steps are slower and better at hard things.

```
0  code            dates, counts, exact matches          no model
1  local embedder  "which handler does this look like?"  on this machine
2  decision model  typed questions, calibrated answers   remote, ~300 ms
3  language model  writes text, calls tools              remote, 1 s and up
   · fast            simple legwork
   · default         the everyday model
   · smart           hard reasoning
4  special models  speech to text, live voice, files
```

The rule behind every choice below: **use the lowest step that gets it
right**, and let every step fall back to the one under it when it is off or
fails.

## 0. Code

Anything code can compute exactly is never asked of a model: parsing a date
(`core/entities.ts`), comparing two dates, counting items, matching a
`#thread-name`. Models get arithmetic and counting wrong often enough that
this is a rule, not an optimisation. A tool should return the number (`total:
109`), not a list for the model to count.

## 1. The local embedder (MiniLM)

`core/classifier.service.ts` runs a small sentence-embedding model
(`all-MiniLM-L6-v2`) inside the server. It turns text into a vector and
compares vectors. Nothing leaves the machine, and it costs nothing.

It is used for:

- **Routing**: each plugin handler lists example phrases (`onMessage([...])`).
  A message whose vector is very close to an example (cosine ≥
  `ROUTER_FAST_PATH`, 0.85) goes straight to that handler.
- **The intention chip** the composer shows while you type
  (`POST /api/classify`).
- **Memory recall** (`core/memory.service.ts`) and ranking skill documents.

Its limit: it compares the _shape_ of sentences, not their meaning. A
paraphrase, another language or a tricky negative lands in the uncertain
middle. That is what the next step is for.

## 2. The decision model

`core/decision-model.service.ts` talks to a model that does not write text.
It answers typed questions about a state, each with a calibrated probability:

| question | answer                 | example                              |
| -------- | ---------------------- | ------------------------------------ |
| `choice` | one option of a list   | which handler, or `none`             |
| `score`  | one level of a scale   | how urgent is this                   |
| `noul`   | how likely it is true  | does this message stand on its own   |

Adapters: Jev (`DECISION_MODEL=jev`, the default) and Gemini Decision
(`gemini`); `off` keeps everything local.

It is used for:

- **Routing the uncertain messages** (`core/router.service.ts`): below the
  fast path, it chooses among every handler plus `none`. Confident, its
  answer wins. Not confident, a handler runs only when the embedder agrees.
- **Gates in front of a language model**: "is there a fact worth remembering
  here?" (`plugins/memory-subscriber.ts`) runs on every message at about a
  thousandth of the cost of asking a language model.

Several questions in one request cost about the same as one, so a caller can
ask speculative questions for free.

It must not be asked to write, rewrite or summarise (it cannot), nor to
count or compare dates (step 0).

## 3. Language models

`core/language-model.service.ts` is the one interface to the models that
write text and call tools (OpenAI, Gemini, Anthropic, or `fake` for tests).
`AI_PROVIDER` and its `*_MODEL` pick the **default** model. Two more aliases
can point at other models, each as `vendor:model`:

| alias     | setting                | meant for                                     |
| --------- | ---------------------- | --------------------------------------------- |
| `fast`    | `LANGUAGE_MODEL_FAST`  | simple legwork, polling, phrasing a result    |
| `default` | `AI_PROVIDER` + model  | everyday questions and tool use               |
| `smart`   | `LANGUAGE_MODEL_SMART` | hard reasoning, long tasks, careful writing   |

An unset alias is the default model, so one key is enough to start.

A thinking model thinks before every answer, and an agent pays that on each
of its rounds: a mid Gemini model took about 6 s a call at its default and
under 3 s with `GEMINI_THINKING_LEVEL=low`. The setting goes with
`GEMINI_MODEL`; unset is the model's default.

Who runs on a language model:

- **A plugin handler**, through `ctx.agent.run` (a loop: the model calls
  tools until it has an answer) or `ctx.ai.generateText` (one call).
- **The fallback agent** (`plugins/plugins.dispatcher.ts`): the message
  matched no handler, so an agent answers it with the skills and the tools
  plugins share.
- **Agent threads** (`threads/`, see [agent-threads.md](./agent-threads.md)):
  long or many-step work in the background, each thread on its own alias.
- **Small jobs**: extracting a memory, rewriting a message so it stands on
  its own (`plugins/resolve-references.ts`).

### How the alias is decided today

| who                         | alias                                             |
| --------------------------- | ------------------------------------------------- |
| a plugin handler            | `default`, or what it asks: `model` on `onMessage` / `onSchedule` for the handler, or on one `ctx.agent.run` / `ctx.ai.generateText` call (the call wins) |
| the fallback agent          | `default`                                         |
| a thread                    | what its spawner asked: the main agent picks `fast`, `default` or `smart` when it calls `spawn_thread`; a plugin passes `model` to `ctx.threads.spawn` |
| a thread run woken only by a follow-up (polling) | `fast`, unless the thread asked for a model of its own |

A message reaches `smart` when a thread asks for it, or when a handler or
one of its calls names it. A `model` that is not an alias is still a model
id of the default vendor. Every run through a plugin logs one line with the
alias, the model and the tokens (`LanguageModel run: alias=...`), so spend
per alias can be read from the log.

### Limits that keep a run in check

`maxSteps` and `timeoutMs` per run, and for threads `THREAD_TOKEN_LIMIT`,
`THREAD_WORK_LIMIT_MS` and `THREADS_MAX`. At a limit a thread asks whether to
go on; it does not die and it does not run forever.

## 4. Special models

- **Speech to text** (`core/transcriber.service.ts`): voice messages.
- **Live voice calls** (`core/realtime-voice.service.ts`,
  `CALL_VOICE_MODEL`): one model that listens and speaks.
- **Reading files** (`analyzeFile`): PDFs and images.

## The path of one message

```
message
  │  has a #thread-name ─────────────────────────────► that thread
  ▼
embedder: very close to a handler's example? ── yes ──► handler
  │ no
  ▼
decision model: which handler, or none?  ── a handler ► handler
  │ none (or the model is off and the embedder is unsure)
  ▼
fallback agent (default model)
  │  short answer ───────────────────────────────────► reply
  │  long or many-step ──► spawn_thread(fast | default | smart)
```

## Choosing a step for new work

Ask these in order, and stop at the first yes:

1. Can code compute it? Write the code.
2. Is it "which of these" or "yes or no" about a message? Ask the decision
   model, and put a cheap gate in front of anything that runs on every
   message.
3. Is it phrasing a result code already has, or a check every few minutes?
   `fast`.
4. Does it need tools, a few steps and a short answer? `default`.
5. Does a wrong answer cost more than a slow one (writing that goes out,
   planning, research, anything that changes data from a vague request)?
   `smart`, in a thread when it takes more than a few seconds.

Two more rules that hold at every step:

- **Speed is for conversation, quality is for the background.** Nobody waits
  for a scheduled run, so it can use a slower model than a chat reply.
- **Escalate on evidence, not on a guess.** An empty result, a tool error, a
  run that hit its step limit or a "try again" from the user are reasons to
  run once more a step higher. A tool that finds nothing should say what it
  searched and what else exists, so the model does not read "found nothing"
  as "there is nothing".

## Not built yet

- The router telling the fallback agent how hard a message is, so easy ones
  go to `fast` and hard ones start on `smart`.
- Running again one alias higher after a failed or empty run.
- A set of real questions with known answers, run against each alias, the
  way `tools/route-check.ts` checks routing.
