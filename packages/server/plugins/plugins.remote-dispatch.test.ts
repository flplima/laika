/**
 * Capabilities: where a handler whose plugin `requires` something runs.
 * The decision (pure), then the service against a real event log: it asks a
 * capable connected peer, answers in plain words when none can, and runs a
 * request addressed to it once and only once.
 */
import { Effect, Layer, Ref, Stream } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MessageCreatedEvent,
  PluginDispatchRequestedEvent,
  type PluginDispatchRequestedData,
} from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { PeerDirectory, findCapable, type PeerStatus } from "../events/peers.directory";
import { Thinking } from "../core/thinking.service";
import { TestConfigLayer } from "../tests/test-runtime";
import {
  RemoteDispatch,
  STALE_REQUEST_MS,
  acceptRequest,
  place,
  unavailableText,
} from "./plugins.remote-dispatch";

const peer = (p: Partial<PeerStatus> & { url: string }): PeerStatus => ({
  node: null,
  connected: false,
  capabilities: [],
  ...p,
});

describe("findCapable", () => {
  const b = peer({ url: "http://b", node: "node-b", capabilities: ["mac-apps"] });
  const c = peer({ url: "http://c", node: "node-c", capabilities: ["mac-apps", "x"], connected: true });

  it("prefers LAIKA_SERVERS order, then LAIKA_PEERS order", () => {
    const both = [{ ...b, connected: true }, c];
    expect(findCapable(both, [], ["mac-apps"]).connected?.node).toBe("node-b");
    expect(findCapable(both, ["http://c", "http://b"], ["mac-apps"]).connected?.node).toBe("node-c");
  });

  it("needs every capability, and a known node", () => {
    expect(findCapable([b, c], [], ["mac-apps", "x"]).known?.node).toBe("node-c");
    expect(findCapable([peer({ url: "http://d", capabilities: ["x"] })], [], ["x"]).known).toBeNull();
  });

  it("tells a connected peer from one only known", () => {
    const r = findCapable([b], [], ["mac-apps"]);
    expect(r.connected).toBeNull();
    expect(r.known?.node).toBe("node-b");
  });
});

describe("place", () => {
  const none = { connected: null, known: null };
  it("runs here when this server has them all", () => {
    expect(place(["a"], ["a", "macos"], none)).toEqual({ _tag: "here" });
  });
  it("names the connected peer", () => {
    const b = peer({ url: "u", node: "node-b", connected: true });
    expect(place(["a"], [], { connected: b, known: b })).toEqual({ _tag: "peer", target: "node-b" });
  });
  it("explains an unreachable peer, or no peer at all", () => {
    const b = peer({ url: "u", node: "node-b" });
    const unreachable = place(["a", "z"], ["z"], { connected: null, known: b });
    expect(unreachable).toEqual({ _tag: "unreachable", missing: ["a"], node: "node-b" });
    expect(unavailableText("safari", unreachable as never)).toBe(
      `I can't run "safari" right now: it needs a, which only server "node-b" has, and I can't reach it.`,
    );
    const nowhere = place(["a"], [], none);
    expect(unavailableText("safari", nowhere as never)).toMatch(/none of the servers I can reach offers it/);
  });
});

describe("acceptRequest", () => {
  const req = (target: string, origin: string, ageMs = 0) => ({
    data: { target } as PluginDispatchRequestedData,
    origin,
    timestamp: 1_000_000 - ageMs,
  });
  it("runs a fresh request addressed here from a peer", () => {
    expect(acceptRequest(req("node-a", "node-b"), "node-a", 1_000_000)._tag).toBe("run");
  });
  it("ignores one addressed to another node, or written here", () => {
    expect(acceptRequest(req("node-c", "node-b"), "node-a", 1_000_000)._tag).toBe("ignore");
    expect(acceptRequest(req("node-a", "node-a"), "node-a", 1_000_000)._tag).toBe("ignore");
  });
  it("drops one that arrives too late", () => {
    expect(acceptRequest(req("node-a", "node-b", STALE_REQUEST_MS + 1), "node-a", 1_000_000)._tag).toBe("stale");
  });
});

// ── The service, on a real log ───────────────────────────────────────────

const PEER_URL = "http://node-b.test";

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    RemoteDispatch | Events | EventLog | PeerDirectory | import("effect/Scope").Scope
  >,
): Promise<A> => {
  const tmp = path.join(os.tmpdir(), `laika-remote-${Date.now()}-${Math.random()}.sqlite`);
  const layer = RemoteDispatch.Default.pipe(
    Layer.provideMerge(Thinking.Default),
    Layer.provideMerge(PeerDirectory.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provide(
      TestConfigLayer({
        EVENTS_DB_PATH: tmp,
        LAIKA_NODE: "node-a",
        LAIKA_PEERS: PEER_URL,
        LAIKA_SERVERS: "",
        LAIKA_CAPABILITIES: "speaker",
      }),
    ),
  );
  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.ensuring(Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    ),
  );
};

/** Every event on the readers' channel from here on. */
const record = Effect.gen(function* () {
  const events = yield* Events;
  const seen = yield* Ref.make<ServerEvent[]>([]);
  const q = yield* events.subscribeAllQueue;
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(q), (e) => Ref.update(seen, (xs) => [...xs, e])),
  );
  return Effect.andThen(Effect.sleep("30 millis"), Ref.get(seen));
});

const input = (requires: string[]) => ({
  skill: "safari",
  handler: "open",
  requires,
  trigger: "message" as const,
  eventId: uuidv7(),
});

const request = (
  target: string,
  timestamp = Date.now(),
): ServerEvent<PluginDispatchRequestedData> & { origin: string } => ({
  id: uuidv7(),
  type: PluginDispatchRequestedEvent.type,
  causationId: null,
  timestamp,
  source: "server",
  data: { target, skill: "safari", handler: "open", trigger: "message", eventId: uuidv7() },
  origin: "node-b",
});

describe("RemoteDispatch", () => {
  it("runs here when this server meets the requires, and emits nothing", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const read = yield* record;
        expect(yield* remote.route(input(["speaker"]))).toBe("here");
        expect(yield* remote.route(input([]))).toBe("here");
        return yield* read;
      }),
    );
    expect(seen.filter((e) => e.type !== "ThinkingEvent")).toEqual([]);
  });

  it("asks the capable connected peer instead of running, and clears thinking on its reply", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const directory = yield* PeerDirectory;
        const events = yield* Events;
        yield* directory.update(PEER_URL, { node: "node-b", connected: true, capabilities: ["mac-apps"] });
        const read = yield* record;
        const i = input(["mac-apps"]);
        expect(yield* remote.route(i)).toBe("elsewhere");
        const asked = (yield* read).find((e) => e.type === PluginDispatchRequestedEvent.type)!;
        expect(asked.data).toEqual({
          target: "node-b",
          skill: "safari",
          handler: "open",
          trigger: "message",
          eventId: i.eventId,
        });
        // node-b's reply, chained off the request, replicates back.
        yield* events.absorb({
          id: uuidv7(),
          type: MessageCreatedEvent.type,
          causationId: asked.id,
          timestamp: Date.now(),
          source: "server",
          data: { content: "done", role: "assistant", type: "text", metadata: null },
          origin: "node-b",
        });
        return yield* read;
      }),
    );
    const thinking = seen.filter((e) => e.type === "ThinkingEvent").map((e) => e.data);
    expect(thinking).toEqual(["Asking node-b…", null]);
    expect(seen.filter((e) => e.type === MessageCreatedEvent.type && e.origin === "node-a")).toEqual([]);
  });

  it("answers in plain words when the capable peer is not connected", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const directory = yield* PeerDirectory;
        yield* directory.update(PEER_URL, { node: "node-b", connected: false, capabilities: ["mac-apps"] });
        const read = yield* record;
        expect(yield* remote.route(input(["mac-apps"]))).toBe("refused");
        return yield* read;
      }),
    );
    const replies = seen.filter((e) => e.type === MessageCreatedEvent.type);
    expect(replies).toHaveLength(1);
    expect((replies[0]!.data as { content: string }).content).toMatch(/only server "node-b" has, and I can't reach it/);
    expect(seen.some((e) => e.type === PluginDispatchRequestedEvent.type)).toBe(false);
  });

  it("answers in plain words when no server offers it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const read = yield* record;
        expect(yield* remote.route(input(["mac-apps"]))).toBe("refused");
        // A schedule only logs.
        expect(yield* remote.route({ ...input(["mac-apps"]), trigger: "schedule" })).toBe("refused");
        return yield* read;
      }),
    );
    const replies = seen.filter((e) => e.type === MessageCreatedEvent.type);
    expect(replies).toHaveLength(1);
    expect((replies[0]!.data as { content: string }).content).toMatch(/needs mac-apps, and none of the servers/);
  });

  it("runs a request addressed here once, ignores others, and drops a stale one", async () => {
    const ran = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const events = yield* Events;
        const ran = yield* Ref.make<string[]>([]);
        yield* remote.onRequest(["message"], (r) => Ref.update(ran, (xs) => [...xs, r.id]));
        const mine = request("node-a");
        yield* events.absorb(mine);
        // Replayed after a reconnect: not new, not run again.
        yield* events.absorb(mine);
        yield* events.absorb(request("node-c"));
        yield* events.absorb(request("node-a", Date.now() - STALE_REQUEST_MS - 1_000));
        // A trigger kind this handler did not ask for.
        yield* events.absorb({ ...request("node-a"), data: { ...mine.data, trigger: "event" } });
        yield* Effect.sleep("50 millis");
        return { ids: yield* Ref.get(ran), mine: mine.id };
      }),
    );
    expect(ran.ids).toEqual([ran.mine]);
  });

  it("never runs a request this server wrote itself", async () => {
    const ran = await run(
      Effect.gen(function* () {
        const remote = yield* RemoteDispatch;
        const events = yield* Events;
        const ran = yield* Ref.make(0);
        yield* remote.onRequest(["message"], () => Ref.update(ran, (n) => n + 1));
        yield* events.emit({ type: PluginDispatchRequestedEvent.type, data: request("node-a").data });
        yield* Effect.sleep("50 millis");
        return yield* Ref.get(ran);
      }),
    );
    expect(ran).toBe(0);
  });
});
