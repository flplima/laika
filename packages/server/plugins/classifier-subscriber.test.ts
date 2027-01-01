/**
 * A message with a #name never goes to a skill (classifier-subscriber.ts):
 * existing threads get it, and the names no thread has yet go to the main
 * agent (plugins.dispatcher.ts), told to spawn them, with the tools plugins
 * share in its toolbox.
 */
import { Effect, Layer, Schema } from "effect";
import { Actions } from "../actions/actions.service";
import { approvalPrompt } from "../actions/actions.actions";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  IntentionMatchedEvent,
  IntentionUnknownEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
} from "@laika/shared/events";
import type { AgentRunOptions } from "../core/agent.service";
import { Agent } from "../core/agent.service";
import { Assets } from "../core/assets.service";
import { Classifier } from "../core/classifier.service";
import { LanguageModel } from "../core/language-model.service";
import { Memory } from "../core/memory.service";
import { Router } from "../core/router.service";
import { Thinking } from "../core/thinking.service";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { ConversationGate } from "../gate/gate.service";
import { MessagesRead } from "../projections/messages.read";
import { TestConfigLayer } from "../tests/test-runtime";
import { Threads } from "../threads/threads.service";
import type { OpenQuestion } from "../gate/gate.types";
import {
  answerTarget,
  ClassifierSubscriberLive,
  isSurelyARequest,
} from "./classifier-subscriber";
import { callInvitePrompt, questionPrompt } from "@laika/shared/message.prompt";
import { withCausation } from "../runtime/runtime.causation";
import { registerPlugin } from "./make-plugin";
import { collectPluginTools } from "./plugin-tools";
import type { HandlerContextBase } from "./plugins.context";
import { FallbackResponderLive } from "./plugins.dispatcher";
import { SkillRegistry } from "./plugins.registry";
import { onMessage } from "./triggers";

/** A generic plugin sharing one tool. */
const demo = registerPlugin(
  "demo",
  { find: onMessage(["look at the logs"], async () => "a skill answered") },
  {
    tools: [
      {
        name: "echo",
        description: "Echo a text back.",
        parameters: Schema.Struct({ text: Schema.String }),
        execute: async ({ text }: { text: string }) => ({ echoed: text }),
      },
    ],
  },
);

const harness = (
  content: string,
  existing: ReadonlyArray<string>,
  /** Open questions, oldest first, as the gate holds them. */
  open: ReadonlyArray<OpenQuestion> = [],
  /** The user message's causationId: the question whose button was pressed. */
  causedBy: string | null = null,
) => {
  const db = path.join(os.tmpdir(), `laika-hashtags-${Date.now()}-${Math.random()}.sqlite`);
  const sent: Array<{ threadId: string; content: string }> = [];
  const runs: AgentRunOptions[] = [];
  let lastUser = { id: "pending", role: "user", content };

  const view = (name: string) => ({ id: `thread-${name}`, name, title: name, state: "completed" });
  const ThreadsStub = Layer.succeed(Threads)({
    byName: (name: string) =>
      existing.includes(name.replace(/^#/, "").toLowerCase()) ? view(name.toLowerCase()) : null,
    send: (threadId: string, text: string) =>
      Effect.sync(() => void sent.push({ threadId, content: text })),
    get: () => null,
    list: () => [],
    toolNames: [],
    interruptedAtBoot: [],
  } as unknown as typeof Threads.Service);

  const entry = {
    id: "demo.find",
    skill: "demo",
    handler: "find",
    trigger: demo.handlers.find!,
  };
  const exported = collectPluginTools([demo], []).tools;
  const Registry = Layer.succeed(SkillRegistry)({
    messageEntries: [entry],
    commandEntries: [],
    findById: (id: string) => (id === entry.id ? entry : undefined),
    docs: [],
    rankDocs: () => Effect.succeed([]),
    searchDocs: () => () => Promise.resolve([]),
    pluginTools: exported,
    buildBaseContext: () => ({}) as HandlerContextBase,
  } as unknown as typeof SkillRegistry.Service);

  // The router matches the skill for anything: a #name must still win.
  const RouterStub = Layer.succeed(Router)({
    clear: () => Effect.void,
    register: () => Effect.void,
    route: () =>
      Effect.succeed({
        id: "demo.find",
        confidence: 0.99,
        via: "minilm",
        candidates: [{ id: "demo.find", score: 0.99 }],
        selfContained: true,
      }),
    available: false,
    fastPath: 0.8,
  } as unknown as typeof Router.Service);
  const ClassifierStub = Layer.succeed(Classifier)({
    available: false,
    clear: () => Effect.void,
    register: () => Effect.void,
    classify: () => Effect.succeed([]),
    threshold: 0.5,
  } as unknown as typeof Classifier.Service);
  const Gate = Layer.succeed(ConversationGate)({
    pendingSecret: () => Effect.succeed(null),
    pendingQuestion: () => Effect.succeed(open.at(-1) ?? null),
    openQuestions: () => Effect.succeed([...open].reverse()),
  } as unknown as typeof ConversationGate.Service);
  const Reads = Layer.succeed(MessagesRead)({
    recent: () => Effect.sync(() => [lastUser]),
    getById: () => Effect.succeed(null),
  } as unknown as typeof MessagesRead.Service);
  const MemoryStub = Layer.succeed(Memory)({
    recall: () => Effect.succeed([]),
  } as unknown as typeof Memory.Service);
  const AssetsStub = Layer.succeed(Assets)({} as unknown as typeof Assets.Service);
  const ThinkingStub = Layer.succeed(Thinking)({
    set: () => Effect.void,
    begin: () => Effect.void,
    clear: () => Effect.void,
      writer: Effect.succeed({ push: () => {}, close: Effect.void }),
  } as unknown as typeof Thinking.Service);
  const AgentStub = Layer.succeed(Agent)({
    run: (opts: AgentRunOptions) =>
      Effect.gen(function* () {
        runs.push(opts);
        const echo = opts.tools.find((t) => t.name === "demo__echo");
        const r = echo ? yield* Effect.result(echo.execute({ text: "hi" })) : null;
        return {
          answer: r && r._tag === "Success" ? JSON.stringify(r.success) : "no tool",
          steps: [],
          stopReason: "completed" as const,
        };
      }),
    description: "stub",
  } as unknown as typeof Agent.Service);

  const ActionsStub = Layer.succeed(Actions)({
    get: () => undefined,
  } as unknown as typeof Actions.Service);
  const Deps = Layer.mergeAll(
    ActionsStub,
    ThreadsStub,
    Registry,
    RouterStub,
    ClassifierStub,
    Gate,
    Reads,
    MemoryStub,
    AssetsStub,
    ThinkingStub,
    AgentStub,
  );
  const TestLayer = Layer.mergeAll(ClassifierSubscriberLive, FallbackResponderLive).pipe(
    Layer.provideMerge(Deps),
    Layer.provideMerge(LanguageModel.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provide(TestConfigLayer({ EVENTS_DB_PATH: db, AI_PROVIDER: "fake" })),
  );

  const go = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const events = yield* Events;
        const log = yield* EventLog;
        // The layers fork their subscriptions: let them register first.
        yield* Effect.sleep("50 millis");
        const msg = yield* withCausation(
          causedBy,
          events.emit({
            type: MessageCreatedEvent.type,
            data: { content, role: "user", type: "text", metadata: null },
          }),
        );
        lastUser = { ...lastUser, id: msg.id };
        // Settled: an intention, a thread hand-off, or a main-agent reply.
        for (let i = 0; i < 400; i++) {
          const all = yield* log.all();
          const replied = all.some(
            (e) =>
              e.type === MessageCreatedEvent.type &&
              (e.data as { role: string }).role === "assistant" &&
              !(e.data as { content: string }).content.startsWith("→"),
          );
          const unknown = all.some((e) => e.type === IntentionUnknownEvent.type);
          const matched = all.some((e) => e.type === IntentionMatchedEvent.type);
          const answered = all.some(
            (e) =>
              e.type === MessageActionSelectedEvent.type &&
              (e.data as { selected: string | null }).selected !== null,
          );
          if (matched || answered || replied || (!unknown && sent.length > 0 && i > 20)) break;
          yield* Effect.sleep("5 millis");
        }
        return yield* log.all();
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
    ).finally(() => {
      for (const f of [db, `${db}-wal`, `${db}-shm`]) fs.rmSync(f, { force: true });
    });

  return { go, sent, runs };
};

const types = (all: ReadonlyArray<{ type: string }>) => all.map((e) => e.type);
const assistant = (all: ReadonlyArray<{ type: string; data: unknown }>) =>
  all
    .filter((e) => e.type === MessageCreatedEvent.type)
    .map((e) => e.data as { role: string; content: string })
    .filter((d) => d.role === "assistant")
    .map((d) => d.content);

describe("#names in a chat message", () => {
  it("routes a message without one to the matching skill", async () => {
    const h = harness("look at the logs", []);
    const all = await h.go();
    expect(types(all)).toContain(IntentionMatchedEvent.type);
    expect(h.runs).toHaveLength(0);
  });

  it("sends an unknown #name to the main agent, told to spawn it, never to the skill", async () => {
    const h = harness("make a thread #Log-Watch and look at the logs around 23:20", []);
    const all = await h.go();
    expect(types(all)).not.toContain(IntentionMatchedEvent.type);
    expect(types(all)).toContain(IntentionUnknownEvent.type);
    expect(h.sent).toEqual([]);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]!.goal).toContain("no thread has that name yet");
    expect(h.runs[0]!.goal).toContain('exactly that name ("log-watch")');
    // The main agent has the plugin's shared tool, and it works.
    const names = h.runs[0]!.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["demo__echo", "spawn_thread"]));
    expect(assistant(all)).toEqual(['{"echoed":"hi"}']);
  });

  it("hands a known #name to its thread, without the skill or the main agent", async () => {
    const h = harness("summarize #notes-review and look at the logs", ["notes-review"]);
    const all = await h.go();
    expect(types(all)).not.toContain(IntentionMatchedEvent.type);
    expect(types(all)).not.toContain(IntentionUnknownEvent.type);
    expect(h.sent).toEqual([
      { threadId: "thread-notes-review", content: "summarize #notes-review and look at the logs" },
    ]);
    expect(assistant(all)).toEqual(["→ #notes-review"]);
    expect(h.runs).toHaveLength(0);
  });

  it("with known and unknown names, hands over to the known and has the main agent spawn the rest", async () => {
    const h = harness("compare #notes-review with a new #log-watch", ["notes-review"]);
    const all = await h.go();
    expect(types(all)).not.toContain(IntentionMatchedEvent.type);
    expect(h.sent.map((s) => s.threadId)).toEqual(["thread-notes-review"]);
    expect(types(all)).toContain(IntentionUnknownEvent.type);
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]!.goal).toContain("the user named #log-watch");
    expect(h.runs[0]!.goal).toContain("#notes-review already has this message");
  });
});

const invitation: OpenQuestion = {
  id: "invite-1",
  actions: ["Answer", "Later", "Not now"],
  deadline: Date.now() + 3_600_000,
  prompt: callInvitePrompt({ mode: "p__t", title: "T", answer: "Answer", snooze: "Later", decline: "Not now" }),
};
const question: OpenQuestion = {
  id: "question-1",
  actions: ["Yes", "No"],
  deadline: Date.now() + 600_000,
  prompt: questionPrompt(["Yes", "No"]),
};
const selections = (all: ReadonlyArray<{ type: string; data: unknown }>) =>
  all.filter((e) => e.type === MessageActionSelectedEvent.type).map((e) => e.data);

describe("a reply while a question is open", () => {
  it("with a call invitation open, an unrelated message is classified and the invitation stays open", async () => {
    const h = harness("look at the logs", [], [invitation]);
    const all = await h.go();
    expect(types(all)).toContain(IntentionMatchedEvent.type);
    expect(selections(all)).toEqual([]);
  });

  it("the invitation's exact label (any case, spaces around) answers it, without the classifier", async () => {
    const h = harness("  later ", [], [invitation]);
    const all = await h.go();
    expect(selections(all)).toEqual([{ messageId: "invite-1", selected: "Later" }]);
    expect(types(all)).not.toContain(IntentionMatchedEvent.type);
  });

  it("a reply that picks a button answers the question, without the classifier", async () => {
    const h = harness("yes", [], [question]);
    const all = await h.go();
    expect(selections(all)).toEqual([{ messageId: "question-1", selected: "Yes" }]);
    expect(types(all)).not.toContain(IntentionMatchedEvent.type);
  });

  it("a message the local classifier is sure about is not checked against the buttons by a model", () => {
    expect(isSurelyARequest([{ score: 0.93 }, { score: 0.4 }], 0.85)).toBe(true);
    expect(isSurelyARequest([{ score: 0.7 }], 0.85)).toBe(false);
    expect(isSurelyARequest([], 0.85)).toBe(false);
  });

  it("a reply that picks no button closes the question unanswered and still gets routed", async () => {
    const h = harness("look at the logs", [], [question]);
    const all = await h.go();
    expect(selections(all)).toEqual([{ messageId: "question-1", selected: null }]);
    expect(types(all)).toContain(IntentionMatchedEvent.type);
  });

  it("a reply caused by the invitation answers it, though a question was asked after it", async () => {
    const h = harness("Later", [], [invitation, question], "invite-1");
    const all = await h.go();
    expect(selections(all)).toEqual([{ messageId: "invite-1", selected: "Later" }]);
  });

  it("a question asked after the invitation is answered first; the invitation waits under it", async () => {
    const h = harness("Answer", [], [invitation, question]);
    const all = await h.go();
    expect((selections(all)[0] as { messageId: string }).messageId).toBe("question-1");
  });
});

describe("answerTarget", () => {
  it("passes an invitation by for anything but its exact label", () => {
    expect(answerTarget("sure, call me", [invitation])).toEqual({ kind: "none" });
    expect(answerTarget("not now", [invitation])).toEqual({ kind: "exact", id: "invite-1", label: "Not now" });
  });
  it("newest first: an ordinary question on top takes the reply", () => {
    expect(answerTarget("Later", [question, invitation])).toMatchObject({ kind: "match", id: "question-1" });
  });
  it("an ordinary question under an invitation gets what the invitation passes by", () => {
    expect(answerTarget("yes", [invitation, question])).toMatchObject({ kind: "match", id: "question-1" });
  });
  it("a reply caused by an open question answers that one, not the newest", () => {
    expect(answerTarget("Later", [question, invitation], "invite-1")).toEqual({
      kind: "exact",
      id: "invite-1",
      label: "Later",
    });
    // Named, it is the only one asked: what it passes by goes nowhere.
    expect(answerTarget("hello", [question, invitation], "invite-1")).toEqual({ kind: "none" });
    expect(answerTarget("No", [question, invitation], "unknown-id")).toMatchObject({ kind: "match", id: "question-1" });
  });
  it("an exact prompt closed by other messages is dismissed by a reply naming none of its buttons", () => {
    const strictClosing: OpenQuestion = {
      ...question,
      id: "approval-1",
      prompt: { ...questionPrompt(["Approve", "Reject"]), match: "exact" },
      actions: ["Approve", "Reject"],
    };
    expect(answerTarget("what is this?", [strictClosing])).toEqual({ kind: "dismiss", id: "approval-1" });
    expect(answerTarget("approve", [strictClosing])).toEqual({ kind: "exact", id: "approval-1", label: "Approve" });
  });
  it("an approval card (it leaves the message field alone) is never answered or closed by typing", () => {
    const approval: OpenQuestion = {
      ...question,
      id: "card-1",
      prompt: approvalPrompt(),
      actions: ["Approve", "Deny"],
    };
    for (const typed of ["Approve", "approve", "sure", "Deny"]) {
      expect(answerTarget(typed, [approval])).toEqual({ kind: "none" });
      expect(answerTarget(typed, [approval], "card-1")).toEqual({ kind: "none" });
    }
    // A question under it still gets the reply.
    expect(answerTarget("yes", [question, approval])).toMatchObject({ kind: "match", id: "question-1" });
  });
});
