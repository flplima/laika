/**
 * The approval gate, live: an `ask` tool does not run until the user's
 * Approve, which runs it once; `free`, `readOnly` and `never`; the default
 * policy; which presses decide; expiry; a restart in each state; and two
 * servers, asked on one and approved through the other.
 */
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import * as TestClock from "effect/testing/TestClock";
import * as fs from "node:fs";
import {
  ActionDecidedEvent,
  ActionFinishedEvent,
  ActionRequestedEvent,
  ActionRuleRemovedEvent,
  ActionRuleSetEvent,
  ActionStartedEvent,
  MessageActionSelectedEvent,
  MessageCreatedEvent,
  type ActionRequestedData,
  type MessageCreatedData,
} from "@laika/shared/events";
import { messageCardOf } from "@laika/shared/message.card";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { Mcp } from "../core/mcp.service";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { registerPlugin } from "../plugins/make-plugin";
import { bindOwnTools, collectPluginTools, collectRegisteredTools, makePluginToolbox } from "../plugins/plugin-tools";
import { bindPluginTool } from "../plugins/plugin-tool.binding";
import type { HandlerContextBase } from "../plugins/plugins.context";
import { SkillRegistry } from "../plugins/plugins.registry";
import { busLayer, tmpDir } from "../tests/state-harness";
import { ActionGate, argsHashOf } from "./actions.gate";
import { Actions, ActionsLive } from "./actions.service";

const ran: Array<{ tool: string; args: unknown }> = [];

const plugin = registerPlugin(
  "notes",
  {},
  {
    tools: [
      {
        name: "delete_note",
        title: "Delete a note",
        description: "Delete a note.",
        policy: "ask",
        parameters: Schema.Struct({ id: Schema.String, title: Schema.String }),
        execute: async (args) => {
          if ((args as { id: string }).id === "boom") throw new Error("the note is locked");
          ran.push({ tool: "delete_note", args });
          return `deleted ${(args as { id: string }).id}`;
        },
      },
      {
        name: "save_token",
        description: "Save a token.",
        policy: "ask",
        parameters: Schema.Struct({ token: Schema.String }),
        redact: () => ({ token: "••••" }),
        execute: async (args) => {
          ran.push({ tool: "save_token", args });
          return "saved";
        },
      },
      {
        name: "list_notes",
        description: "List the notes.",
        readOnly: true,
        execute: async () => {
          ran.push({ tool: "list_notes", args: {} });
          return ["a"];
        },
      },
      {
        name: "touch",
        description: "Touch a note (no policy).",
        execute: async () => {
          ran.push({ tool: "touch", args: {} });
          return "touched";
        },
      },
      {
        name: "pay",
        title: "Pay a bill",
        description: "Pay a bill (always asks).",
        policy: "always-ask",
        parameters: Schema.Struct({ amount: Schema.Number }),
        execute: async (args) => {
          ran.push({ tool: "pay", args });
          return "paid";
        },
      },
      {
        name: "wipe",
        description: "Wipe everything.",
        policy: "never",
        execute: async () => {
          ran.push({ tool: "wipe", args: {} });
          return "wiped";
        },
      },
    ],
  },
);

const registered = collectRegisteredTools([plugin], []).tools;
const fakeCtx = (p: string) => ({ plugin: p }) as unknown as HandlerContextBase;

const layerFor = (dir: string, node: string, env: Record<string, string> = {}) =>
  ActionsLive.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(SkillRegistry)({
          registeredTools: registered,
          buildBaseContext: fakeCtx,
        } as unknown as typeof SkillRegistry.Service),
        Layer.succeed(Mcp)({} as unknown as typeof Mcp.Service),
      ),
    ),
    Layer.provideMerge(busLayer(dir, { LAIKA_NODE: node, ...env })),
  );

type Runtime = ManagedRuntime.ManagedRuntime<Actions | Events | EventLog, unknown>;

const boot = (dir: string, node = "node-a", env: Record<string, string> = {}, clock = false): Runtime =>
  ManagedRuntime.make(
    clock ? layerFor(dir, node, env).pipe(Layer.provideMerge(TestClock.layer())) : layerFor(dir, node, env),
  ) as Runtime;

/** Call a shared tool as the main agent would. */
const call = (rt: Runtime, name: string, args: unknown) =>
  rt.runPromise(
    Effect.gen(function* () {
      const box = makePluginToolbox(collectPluginTools([plugin], []).tools, fakeCtx);
      const tool = box.tools.find((t) => t.name === name);
      if (!tool) return { missing: true };
      return yield* Effect.result(tool.execute(args));
    }),
  );

const all = (rt: Runtime) =>
  rt.runPromise(Effect.flatMap(EventLog.use(Effect.succeed), (log) => Effect.orDie(log.all())));

const ofType = (events: ServerEvent[], type: string) => events.filter((e) => e.type === type);

const waitFor = async (rt: Runtime, pred: (events: ServerEvent[]) => boolean, ms = 3000) => {
  const until = Date.now() + ms;
  for (;;) {
    const events = await all(rt);
    if (pred(events)) return events;
    if (Date.now() > until) return events;
    await new Promise((r) => setTimeout(r, 15));
  }
};

const settle = () => new Promise((r) => setTimeout(r, 80));

/** What ingest does with a client's POST: store it as `source: "client"` and publish it. */
const clientPost = (rt: Runtime, type: string, data: unknown) =>
  rt.runPromise(
    Effect.gen(function* () {
      const log = yield* EventLog;
      const events = yield* Events;
      const event = { id: uuidv7(), type, causationId: null, timestamp: Date.now(), source: "client" as const, data };
      const { seq, origin } = yield* Effect.orDie(log.append(event));
      yield* events.publish({ ...event, seq, origin });
      return event.id;
    }),
  );

/** A server-emitted event, as the classifier or a plugin's ctx.emit would. */
const serverEmit = (rt: Runtime, type: string, data: unknown) =>
  rt.runPromise(Effect.flatMap(Events.use(Effect.succeed), (events) => Effect.orDie(events.emit({ type, data }))));

const cardOf = (events: ServerEvent[]) =>
  events.find(
    (e) => e.type === MessageCreatedEvent.type && (e.data as MessageCreatedData).prompt?.kind === "approval",
  ) as ServerEvent<MessageCreatedData> | undefined;

const press = (rt: Runtime, messageId: string, buttonId?: string, selected: string | null = "Approve") =>
  clientPost(rt, MessageActionSelectedEvent.type, {
    messageId,
    selected,
    ...(buttonId !== undefined ? { buttonId } : {}),
  });

let dir: string;
let rt: Runtime | undefined;
beforeEach(() => {
  ran.length = 0;
  dir = tmpDir("actions");
});
afterEach(async () => {
  await rt?.dispose();
  rt = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the gate on a tool's policy", () => {
  it("an ask tool does not run: it is parked, the card is posted, and the model is told to wait", async () => {
    rt = boot(dir);
    const out = await call(rt, "notes__delete_note", { id: "42", title: "Buy milk" });
    expect(out).toMatchObject({ _tag: "Success", success: { status: "waiting_for_approval" } });
    const result = (out as { success: { actionId: string; note: string } }).success;
    expect(result.note).toMatch(/not.*call it again/);
    await settle();
    expect(ran).toEqual([]);

    const events = await all(rt);
    const [request] = ofType(events, ActionRequestedEvent.type) as Array<ServerEvent<ActionRequestedData>>;
    expect(request!.id).toBe(result.actionId);
    expect(request!.data).toMatchObject({
      tool: "notes__delete_note",
      target: { kind: "plugin", id: "notes__delete_note" },
      title: "Delete a note",
      owner: "notes",
      args: { id: "42", title: "Buy milk" },
      argsHash: argsHashOf({ id: "42", title: "Buy milk" }),
      policy: "ask",
      origin: { kind: "handler" },
      node: "node-a",
    });
    const card = cardOf(events)!;
    expect(card.causationId).toBe(request!.id);
    expect(card.data.content).toBe("Approve Delete a note? id: 42 · title: Buy milk");
    expect(card.data.prompt?.capturesComposer).toBe(false);
    expect(card.data.actions).toBeUndefined();
    expect(messageCardOf(card.data.metadata)).toEqual({
      title: "Delete a note",
      icon: "🔐",
      subtitle: "notes",
      tone: "warning",
      body: [{ kind: "keyValue", rows: [{ key: "id", value: "42" }, { key: "title", value: "Buy milk" }] }],
    });

    // The user's Approve: it runs, once, with the same args.
    await press(rt, card.id, "approve");
    const after = await waitFor(rt, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    expect(ran).toEqual([{ tool: "delete_note", args: { id: "42", title: "Buy milk" } }]);
    const types = after.map((e) => e.type);
    expect(types.indexOf(ActionStartedEvent.type)).toBeGreaterThan(types.indexOf(ActionDecidedEvent.type));
    expect(types.indexOf(ActionFinishedEvent.type)).toBeGreaterThan(types.indexOf(ActionStartedEvent.type));
    expect(ofType(after, ActionFinishedEvent.type)[0]!.data).toMatchObject({ outcome: "ok", result: "deleted 42" });
    // A handler's call ends in one line, caused by the request.
    const line = await waitFor(rt, (es) =>
      es.some((e) => (e.data as MessageCreatedData)?.content?.startsWith("Done: Delete a note")),
    );
    expect(line.find((e) => (e.data as MessageCreatedData)?.content?.startsWith("Done:"))!.causationId).toBe(
      request!.id,
    );
    const view = (await rt.runPromise(Actions.use((a) => Effect.succeed(a.list(10)))))[0]!;
    expect(view).toMatchObject({ id: request!.id, status: "finished", outcome: "ok", messageId: card.id });
    expect("args" in view).toBe(false);
  });

  it("redact decides what the card and the log show; the tool still gets the real args", async () => {
    rt = boot(dir);
    const out = await call(rt, "notes__save_token", { token: "s3cret" });
    expect(out).toMatchObject({ _tag: "Success" });
    const events = await waitFor(rt, (es) => cardOf(es) !== undefined);
    const card = cardOf(events)!;
    expect(card.data.content).not.toContain("s3cret");
    expect(JSON.stringify(card.data.metadata)).not.toContain("s3cret");
    await settle();
    const view = (await rt.runPromise(Actions.use((a) => Effect.succeed(a.list(10)))))[0]!;
    expect(JSON.stringify(view)).not.toContain("s3cret");
    await press(rt, card.id, "approve");
    await waitFor(rt, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    expect(ran).toEqual([{ tool: "save_token", args: { token: "s3cret" } }]);
  });

  it("free (readOnly) and untagged tools run at once under the free default", async () => {
    rt = boot(dir);
    expect(await call(rt, "notes__list_notes", {})).toMatchObject({ _tag: "Success", success: ["a"] });
    expect(await call(rt, "notes__touch", {})).toMatchObject({ _tag: "Success", success: "touched" });
    expect(ran.map((r) => r.tool)).toEqual(["list_notes", "touch"]);
    expect(ofType(await all(rt), ActionRequestedEvent.type)).toHaveLength(0);
  });

  it("LAIKA_TOOL_POLICY_DEFAULT=ask parks an untagged tool, never a readOnly one", async () => {
    rt = boot(dir, "node-a", { LAIKA_TOOL_POLICY_DEFAULT: "ask" });
    expect(await call(rt, "notes__touch", {})).toMatchObject({ success: { status: "waiting_for_approval" } });
    expect(await call(rt, "notes__list_notes", {})).toMatchObject({ success: ["a"] });
    expect(ran.map((r) => r.tool)).toEqual(["list_notes"]);
  });

  it("never: not offered to anyone, and refused when called", async () => {
    rt = boot(dir);
    expect(registered.map((t) => t.name)).not.toContain("notes__wipe");
    expect(await call(rt, "notes__wipe", {})).toEqual({ missing: true });
    const own = bindOwnTools("notes", plugin.tools!, fakeCtx("notes"), (e) => rt!.runPromise(e));
    expect(own.map((t) => t.name)).not.toContain("wipe");
    // A handler's ad-hoc tool marked never, called anyway, is refused.
    const adhoc = bindPluginTool("notes", {
      name: "adhoc",
      description: "x",
      policy: "never",
      execute: async () => ran.push({ tool: "adhoc", args: {} }),
    });
    const r = await rt.runPromise(Effect.result(adhoc.execute({})));
    expect(r._tag).toBe("Failure");
    expect(ran).toEqual([]);
  });

  it("ctx.ownTools() is gated too: an ask tool called by a handler is parked", async () => {
    rt = boot(dir);
    const own = bindOwnTools("notes", plugin.tools!, fakeCtx("notes"), (e) => rt!.runPromise(e));
    const out = await own.find((t) => t.name === "delete_note")!.execute({ id: "1", title: "x" });
    expect(out).toMatchObject({ status: "waiting_for_approval" });
    expect(ran).toEqual([]);
  });

  it("without the actions service, an ask tool is refused, never run", async () => {
    const box = makePluginToolbox(collectPluginTools([plugin], []).tools, fakeCtx);
    const tool = box.tools.find((t) => t.name === "notes__delete_note")!;
    const r = await Effect.runPromise(Effect.result(tool.execute({ id: "1", title: "x" })));
    expect(r._tag).toBe("Failure");
    expect(ran).toEqual([]);
  });

  it("registerPlugin checks the policy", () => {
    const bad = (tool: Record<string, unknown>) => () =>
      registerPlugin("p", {}, { tools: [{ name: "t", description: "d", execute: async () => 1, ...tool } as never] });
    expect(bad({ policy: "maybe" })).toThrow(/policy/);
    expect(bad({ readOnly: true, policy: "ask" })).toThrow(/readOnly/);
    expect(bad({ redact: "no" })).toThrow(/redact/);
    expect(bad({ policy: "never" })).not.toThrow();
  });
});

describe("which press decides", () => {
  const parked = async () => {
    rt = boot(dir);
    await call(rt, "notes__delete_note", { id: "42", title: "Buy milk" });
    const events = await waitFor(rt, (es) => cardOf(es) !== undefined);
    return cardOf(events)!;
  };

  it("not a server's selection (a typed 'approve' or 'sure' the classifier matched, a plugin's emit)", async () => {
    const card = await parked();
    await serverEmit(rt!, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Approve", buttonId: "approve" });
    await serverEmit(rt!, MessageActionSelectedEvent.type, { messageId: card.id, selected: "sure" });
    await settle();
    const events = await all(rt!);
    expect(ofType(events, ActionDecidedEvent.type)).toHaveLength(0);
    expect(ran).toEqual([]);
  });

  it("not a client's answer without a button id", async () => {
    const card = await parked();
    await press(rt!, card.id, undefined, "Approve");
    await press(rt!, card.id, undefined, null);
    await settle();
    expect(ofType(await all(rt!), ActionDecidedEvent.type)).toHaveLength(0);
    expect(ran).toEqual([]);
  });

  it("Deny: not done, and one line says so", async () => {
    const card = await parked();
    await press(rt!, card.id, "deny", "Deny");
    const events = await waitFor(rt!, (es) =>
      es.some((e) => (e.data as MessageCreatedData)?.content === "Denied: Delete a note was not done."),
    );
    expect(ofType(events, ActionDecidedEvent.type)[0]!.data).toMatchObject({ decision: "reject", buttonId: "deny" });
    expect(ran).toEqual([]);
  });

  it("the first decision wins: a second press is ignored", async () => {
    const card = await parked();
    await press(rt!, card.id, "approve");
    await press(rt!, card.id, "deny", "Deny");
    await press(rt!, card.id, "approve");
    const events = await waitFor(rt!, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    await settle();
    expect(ofType(await all(rt!), ActionDecidedEvent.type)).toHaveLength(1);
    expect(ofType(events, ActionDecidedEvent.type)[0]!.data).toMatchObject({ decision: "approve" });
    expect(ran).toHaveLength(1);
  });
});

describe("time and restarts", () => {
  it("unanswered for an hour, it expires: not done, as a deny", async () => {
    rt = boot(dir, "node-a", {}, true);
    await rt.runPromise(TestClock.setTime(Date.now()));
    await call(rt, "notes__delete_note", { id: "42", title: "Buy milk" });
    await waitFor(rt, (es) => cardOf(es) !== undefined);
    await settle();
    await rt.runPromise(TestClock.adjust("61 minutes"));
    const events = await waitFor(rt, (es) => es.some((e) => e.type === "ActionExpiredEvent"));
    expect(events.some((e) => e.type === "ActionExpiredEvent")).toBe(true);
    await waitFor(rt, (es) => es.some((e) => (e.data as MessageCreatedData)?.content?.startsWith("No answer in time")));
    const view = (await rt.runPromise(Actions.use((a) => Effect.succeed(a.list(1)))))[0]!;
    expect(view.status).toBe("expired");
    expect(ran).toEqual([]);
  });

  /** Park a call on a first boot, then stop the server. */
  const parkAndStop = async () => {
    const first = boot(dir);
    await call(first, "notes__delete_note", { id: "7", title: "Old" });
    const events = await waitFor(first, (es) => cardOf(es) !== undefined);
    await first.dispose();
    return events;
  };

  const seed = (events: ReadonlyArray<{ type: string; data: unknown; causationId: string }>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const log = yield* EventLog;
        for (const e of events) {
          yield* Effect.orDie(
            log.append({ id: uuidv7(), type: e.type, causationId: e.causationId, timestamp: Date.now(), source: "server", data: e.data }),
          );
        }
      }).pipe(Effect.provide(busLayer(dir))),
    );

  it("a call still waiting after a restart can be approved, and runs once", async () => {
    const events = await parkAndStop();
    rt = boot(dir);
    await press(rt, cardOf(events)!.id, "approve");
    await waitFor(rt, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    expect(ran).toHaveLength(1);
  });

  it("started but never finished: unknown at boot, the user is told, it never runs again", async () => {
    const events = await parkAndStop();
    const request = ofType(events, ActionRequestedEvent.type)[0] as ServerEvent<ActionRequestedData>;
    await seed([
      {
        type: ActionDecidedEvent.type,
        causationId: request.id,
        data: { actionId: request.id, decision: "approve", argsHash: request.data.argsHash, messageId: "m", buttonId: "approve", selectionId: "s" },
      },
      { type: ActionStartedEvent.type, causationId: request.id, data: { actionId: request.id, tool: request.data.tool } },
    ]);
    rt = boot(dir);
    const after = await waitFor(rt, (es) =>
      es.some((e) => (e.data as MessageCreatedData)?.content?.includes("won't run it again")),
    );
    expect(ofType(after, ActionFinishedEvent.type)[0]!.data).toMatchObject({ outcome: "unknown" });
    await settle();
    expect(ran).toEqual([]);
    const view = (await rt.runPromise(Actions.use((a) => Effect.succeed(a.get(request.id)))))!;
    expect(view.status).toBe("unknown");
  });

  it("approved but not started (a restart in between): it runs at boot", async () => {
    const events = await parkAndStop();
    const request = ofType(events, ActionRequestedEvent.type)[0] as ServerEvent<ActionRequestedData>;
    await seed([
      {
        type: ActionDecidedEvent.type,
        causationId: request.id,
        data: { actionId: request.id, decision: "approve", argsHash: request.data.argsHash, messageId: "m", buttonId: "approve", selectionId: "s" },
      },
    ]);
    rt = boot(dir);
    await waitFor(rt, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    expect(ran).toEqual([{ tool: "delete_note", args: { id: "7", title: "Old" } }]);
  });

  it("a tool that no longer exists finishes as an error", async () => {
    const events = await parkAndStop();
    const card = cardOf(events)!;
    // Booted with a registry that has no tools (the plugin was removed).
    rt = ManagedRuntime.make(
      ActionsLive.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(SkillRegistry)({ registeredTools: [], buildBaseContext: fakeCtx } as unknown as typeof SkillRegistry.Service),
            Layer.succeed(Mcp)({} as unknown as typeof Mcp.Service),
          ),
        ),
        Layer.provideMerge(busLayer(dir)),
      ),
    ) as Runtime;
    await press(rt, card.id, "approve");
    const after = await waitFor(rt, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
    expect(ofType(after, ActionFinishedEvent.type)[0]!.data).toMatchObject({ outcome: "error" });
    expect((ofType(after, ActionFinishedEvent.type)[0]!.data as { error: string }).error).toMatch(/no longer exists/);
  });
});

describe("two servers", () => {
  it("asked on A, approved through B: A runs it once, B never", async () => {
    const dirB = tmpDir("actions-b");
    const a = boot(dir, "node-a");
    const b = boot(dirB, "node-b");
    try {
      /** Replicate every event `from` wrote that `to` lacks (peer streams, by hand). */
      const replicate = async (from: Runtime, to: Runtime, fromNode: string) => {
        const events = (await all(from)).filter((e) => e.origin === fromNode);
        await to.runPromise(
          Effect.forEach(events, (e) =>
            Effect.flatMap(Events.use(Effect.succeed), (bus) => Effect.orDie(bus.absorb(e as ServerEvent & { origin: string }))),
          ),
        );
      };
      await call(a, "notes__delete_note", { id: "42", title: "Buy milk" });
      await waitFor(a, (es) => cardOf(es) !== undefined);
      // With the peer token: B has the request too, and still never runs it.
      await replicate(a, b, "node-a");
      await settle();
      const card = cardOf(await all(b))!;
      await press(b, card.id, "approve");
      await settle();
      expect(ofType(await all(b), ActionDecidedEvent.type)).toHaveLength(0);
      await replicate(b, a, "node-b");
      await waitFor(a, (es) => ofType(es, ActionFinishedEvent.type).length > 0);
      // A second press, on A, after B's: ignored.
      await press(a, card.id, "approve");
      await settle();
      expect(ofType(await all(a), ActionDecidedEvent.type)).toHaveLength(1);
      expect(ran).toEqual([{ tool: "delete_note", args: { id: "42", title: "Buy milk" } }]);
      // B follows along by replication, and runs nothing.
      await replicate(a, b, "node-a");
      await settle();
      const onB = await b.runPromise(Actions.use((x) => Effect.succeed(x.list(1))));
      expect(onB[0]!.status).toBe("finished");
      expect(ran).toHaveLength(1);
    } finally {
      await a.dispose();
      await b.dispose();
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe("Always allow", () => {
  const rulesOf = (r: Runtime) => r.runPromise(Actions.use((a) => Effect.succeed(a.rules())));
  const listOf = (r: Runtime, n = 10) => r.runPromise(Actions.use((a) => Effect.succeed(a.list(n))));

  /** Park a delete_note call on `r` and press Always allow on its card. */
  const alwaysAllow = async (r: Runtime) => {
    await call(r, "notes__delete_note", { id: "1", title: "First" });
    const card = cardOf(await waitFor(r, (es) => cardOf(es) !== undefined))!;
    expect(card.data.prompt?.buttons.map((b) => b.id)).toEqual(["approve", "deny", "always"]);
    await press(r, card.id, "always", "Always allow");
    await waitFor(r, (es) => ofType(es, ActionRuleSetEvent.type).length > 0 && ofType(es, ActionFinishedEvent.type).length > 0);
    return card;
  };

  it("the always button approves this call and sets a rule; the next call runs at once, logged as under a rule", async () => {
    rt = boot(dir);
    await alwaysAllow(rt);
    expect(ran).toEqual([{ tool: "delete_note", args: { id: "1", title: "First" } }]);
    const [decided] = ofType(await all(rt), ActionDecidedEvent.type);
    expect(decided!.data).toMatchObject({ decision: "approve", buttonId: "always" });
    const [rule] = await rulesOf(rt);
    expect(rule).toMatchObject({ toolId: "notes__delete_note", title: "Delete a note", owner: "notes" });
    const [ruleEvent] = ofType(await all(rt), ActionRuleSetEvent.type);
    expect(ruleEvent!.causationId).toBe(decided!.id);
    expect(JSON.stringify(ruleEvent!.data)).not.toContain("First");

    // The next call: it runs now, with no card, and the model gets its result.
    const out = await call(rt, "notes__delete_note", { id: "2", title: "Second" });
    expect(out).toMatchObject({ _tag: "Success", success: "deleted 2" });
    expect(ran).toHaveLength(2);
    await settle();
    const events = await all(rt);
    expect(events.filter((e) => cardOf([e])).length).toBe(1);
    const view = (await listOf(rt))[0]!;
    expect(view).toMatchObject({ decidedBy: "rule", ruleId: rule!.ruleId, status: "finished", outcome: "ok", result: "deleted 2" });
    expect(view.shownArgs).toEqual({ id: "2", title: "Second" });
    // No outcome line for it: its caller has the result.
    expect(events.some((e) => (e.data as MessageCreatedData)?.content?.startsWith("Done: Delete a note."))).toBe(true);
    expect(events.filter((e) => (e.data as MessageCreatedData)?.content?.startsWith("Done:")).length).toBe(1);
    // Only one rule, whatever more presses come.
    expect(await rulesOf(rt)).toHaveLength(1);
  });

  it("a failing call under a rule is logged as failed, and its error reaches the caller", async () => {
    rt = boot(dir);
    await alwaysAllow(rt);
    const out = await call(rt, "notes__delete_note", { id: "boom", title: "x" });
    expect(out).toMatchObject({ _tag: "Failure", failure: { message: "the note is locked" } });
    await settle();
    expect((await listOf(rt))[0]).toMatchObject({ decidedBy: "rule", outcome: "error", error: "the note is locked" });
  });

  it("a rule a plugin emits, or a server-made always press, sets nothing", async () => {
    rt = boot(dir);
    await call(rt, "notes__delete_note", { id: "1", title: "First" });
    const card = cardOf(await waitFor(rt, (es) => cardOf(es) !== undefined))!;
    const request = ofType(await all(rt), ActionRequestedEvent.type)[0]!;
    // A plugin's (or the classifier's) always press: not the user's.
    await serverEmit(rt, MessageActionSelectedEvent.type, { messageId: card.id, selected: "Always allow", buttonId: "always" });
    // A rule event straight from a plugin's ctx.emit, naming the parked call.
    await serverEmit(rt, ActionRuleSetEvent.type, {
      ruleId: "forged",
      toolId: "notes__delete_note",
      title: "Delete a note",
      owner: "notes",
      setBy: request.id,
    });
    // And a decision it forged too, still without the user's press.
    await serverEmit(rt, ActionDecidedEvent.type, {
      actionId: request.id,
      decision: "approve",
      argsHash: "x",
      messageId: card.id,
      buttonId: "always",
      selectionId: "nope",
    });
    await settle();
    expect(await rulesOf(rt)).toEqual([]);
    expect(await call(rt, "notes__delete_note", { id: "2", title: "x" })).toMatchObject({
      success: { status: "waiting_for_approval" },
    });
    expect(ran).toEqual([]);
  });

  it("removed: the next call asks again", async () => {
    rt = boot(dir);
    await alwaysAllow(rt);
    const [rule] = await rulesOf(rt);
    await rt.runPromise(Actions.use((a) => a.removeRule(rule!.ruleId)));
    expect(await rulesOf(rt)).toEqual([]);
    expect(ofType(await all(rt), ActionRuleRemovedEvent.type)).toHaveLength(1);
    expect(await call(rt, "notes__delete_note", { id: "2", title: "x" })).toMatchObject({
      success: { status: "waiting_for_approval" },
    });
    const missing = await rt.runPromise(Effect.result(Actions.use((a) => a.removeRule("nope"))));
    expect(missing).toMatchObject({ _tag: "Failure", failure: { _tag: "ActionRuleNotFound" } });
  });

  it("always-ask: two buttons, an always press decides nothing, and a rule for it is ignored", async () => {
    rt = boot(dir);
    await call(rt, "notes__pay", { amount: 5 });
    const card = cardOf(await waitFor(rt, (es) => cardOf(es) !== undefined))!;
    expect(card.data.prompt?.buttons.map((b) => b.id)).toEqual(["approve", "deny"]);
    await press(rt, card.id, "always", "Always allow");
    await settle();
    expect(ofType(await all(rt), ActionDecidedEvent.type)).toHaveLength(0);
    expect(await rulesOf(rt)).toEqual([]);

    // A rule for it set while it was `ask`: the binding ignores it.
    const box = makePluginToolbox(collectPluginTools([plugin], []).tools, fakeCtx);
    const pay = box.tools.find((t) => t.name === "notes__pay")!;
    const gate = await rt.runPromise(Actions.use((a) => Effect.succeed(a.gate)));
    const asked = await rt.runPromise(
      Effect.provideService(pay.execute({ amount: 6 }), ActionGate, {
        ...gate,
        ruleFor: () => ({ ruleId: "r", toolId: "notes__pay", title: "Pay", owner: "notes", setBy: "a", setAt: 0 }),
      }),
    );
    expect(asked).toMatchObject({ status: "waiting_for_approval" });
    expect(ran).toEqual([]);
  });

  it("rebuilt from the log at boot, a removal too", async () => {
    const first = boot(dir);
    await alwaysAllow(first);
    await first.dispose();
    rt = boot(dir);
    const [rule] = await rulesOf(rt);
    expect(rule).toMatchObject({ toolId: "notes__delete_note" });
    expect(await call(rt, "notes__delete_note", { id: "2", title: "x" })).toMatchObject({ success: "deleted 2" });
    await rt.runPromise(Actions.use((a) => a.removeRule(rule!.ruleId)));
    await rt.dispose();
    rt = boot(dir);
    expect(await rulesOf(rt)).toEqual([]);
  });

  it("two servers: set through B for a call parked on A; a call on B then runs under the rule", async () => {
    const dirB = tmpDir("actions-rules-b");
    const a = boot(dir, "node-a");
    const b = boot(dirB, "node-b");
    try {
      const replicate = async (from: Runtime, to: Runtime, fromNode: string) => {
        const have = new Set((await all(to)).map((e) => e.id));
        const events = (await all(from)).filter((e) => e.origin === fromNode && !have.has(e.id));
        await to.runPromise(
          Effect.forEach(events, (e) =>
            Effect.flatMap(Events.use(Effect.succeed), (bus) => Effect.orDie(bus.absorb(e as ServerEvent & { origin: string }))),
          ),
        );
      };
      await call(a, "notes__delete_note", { id: "42", title: "Buy milk" });
      await waitFor(a, (es) => cardOf(es) !== undefined);
      // B without the peer token: the card, not the request.
      const have = new Set<string>();
      const fromA = (await all(a)).filter((e) => e.type !== ActionRequestedEvent.type);
      await b.runPromise(
        Effect.forEach(fromA, (e) =>
          Effect.flatMap(Events.use(Effect.succeed), (bus) => Effect.orDie(bus.absorb(e as ServerEvent & { origin: string }))),
        ),
      );
      fromA.forEach((e) => have.add(e.id));
      const card = cardOf(await all(b))!;
      await press(b, card.id, "always", "Always allow");
      await replicate(b, a, "node-b");
      await waitFor(a, (es) => ofType(es, ActionRuleSetEvent.type).length > 0 && ofType(es, ActionFinishedEvent.type).length > 0);
      expect(ran).toHaveLength(1);
      // A's decision and rule reach B (the request still does not).
      const later = (await all(a)).filter((e) => !have.has(e.id) && e.origin === "node-a" && e.type !== ActionRequestedEvent.type);
      await b.runPromise(
        Effect.forEach(later, (e) =>
          Effect.flatMap(Events.use(Effect.succeed), (bus) => Effect.orDie(bus.absorb(e as ServerEvent & { origin: string }))),
        ),
      );
      await settle();
      expect((await rulesOf(b)).map((r) => r.toolId)).toEqual(["notes__delete_note"]);
      expect(await call(b, "notes__delete_note", { id: "7", title: "On B" })).toMatchObject({ success: "deleted 7" });
      expect(ran).toHaveLength(2);
      const onB = (await listOf(b, 1))[0]!;
      expect(onB).toMatchObject({ decidedBy: "rule", node: "node-b", status: "finished" });
    } finally {
      await a.dispose();
      await b.dispose();
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});
