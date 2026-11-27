/**
 * The server directory's choice: highest priority that answers (not the
 * fastest), keep the current one when none answers, move back to a better
 * server once it answers again, adopt `/api/servers`, and never probe with
 * one server. A fake fetch and an Effect TestClock; nothing touches the
 * network.
 */
import { afterEach, expect, test } from "vitest";
import {
  Effect,
  Exit,
  Fiber,
  Layer,
  Scope,
  Stream,
  type Context,
} from "effect";
import { TestClock } from "effect/testing";

import {
  makeServerDirectory,
  type DirectoryFetch,
  type ServerChange,
} from "../../services/server-directory.service";

const A = "https://laika-a.example.ts.net/api";
const B = "https://laika-b.example.ts.net/api";
const C = "https://laika-c.example.ts.net/api";
const NODES: Record<string, string> = {
  [A]: "node-a",
  [B]: "node-b",
  [C]: "node-c",
};

/** A fake network: `up` answers /health (B first, to prove speed does not matter). */
const fakeNetwork = (up: Set<string>, servers?: unknown) => {
  const calls: string[] = [];
  const fetch: DirectoryFetch = async (url) => {
    calls.push(url);
    if (url.endsWith("/servers")) {
      return { ok: true, status: 200, json: async () => servers ?? {} };
    }
    const base = url.replace(/\/health$/, "");
    if (!up.has(base) && !(base === "/api" && up.has("/api"))) {
      throw new Error("down");
    }
    // The lower-priority server answers sooner.
    if (base === A) await new Promise((r) => setTimeout(r, 5));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        node: NODES[base] ?? "node-a",
        capabilities: ["chat"],
      }),
    };
  };
  return { fetch, calls };
};

/** Real ticks, so the fake fetch's promises settle. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 2));
};

let scope: Scope.Closeable | null = null;
afterEach(async () => {
  if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
  scope = null;
});

/** Run `watch` on a TestClock; returns the changes seen and a clock handle. */
const start = (directory: ReturnType<typeof makeServerDirectory>) => {
  scope = Effect.runSync(Scope.make());
  const clock: Context.Context<TestClock.TestClock> = Effect.runSync(
    Layer.buildWithScope(TestClock.layer(), scope),
  );
  const changes: ServerChange[] = [];
  const fiber = Effect.runFork(
    Stream.runForEach(directory.watch, (c) =>
      Effect.sync(() => changes.push(c)),
    ).pipe(Effect.provideContext(clock)),
  );
  const s = scope;
  Effect.runSync(Scope.addFinalizer(s, Fiber.interrupt(fiber)));
  return {
    changes,
    advance: async (ms: number) => {
      await Effect.runPromise(
        TestClock.adjust(ms).pipe(Effect.provideContext(clock)),
      );
      await settle();
    },
    run: <X>(effect: Effect.Effect<X>) =>
      Effect.runPromise(effect.pipe(Effect.provideContext(clock))),
  };
};

test("one server: nothing probes, ever", async () => {
  const net = fakeNetwork(new Set([A]));
  const directory = makeServerDirectory({ servers: [A], fetch: net.fetch });
  const h = start(directory);
  await settle();
  await h.advance(120_000);
  const chosen = await h.run(directory.choose);
  expect(chosen.baseUrl).toBe(A);
  expect(chosen.multiple).toBe(false);
  expect(net.calls).toEqual([]);
  expect(h.changes).toEqual([]);
});

test("picks the highest priority that answers, not the fastest", async () => {
  const net = fakeNetwork(new Set([A, B, C]));
  const directory = makeServerDirectory({
    servers: [A, B, C],
    fetch: net.fetch,
  });
  const h = start(directory);
  await settle();
  expect(directory.snapshot()).toMatchObject({ baseUrl: A, node: "node-a" });
  // Learning the node is a change, but not a move.
  expect(h.changes).toEqual([
    {
      baseUrl: A,
      node: "node-a",
      capabilities: ["chat"],
      multiple: true,
      moved: false,
    },
  ]);
});

test("the first down: moves to the next that answers", async () => {
  const net = fakeNetwork(new Set([B, C]));
  const directory = makeServerDirectory({
    servers: [A, B, C],
    fetch: net.fetch,
  });
  const h = start(directory);
  await settle();
  expect(directory.snapshot()).toMatchObject({ baseUrl: B, node: "node-b" });
  expect(h.changes.at(-1)).toMatchObject({ baseUrl: B, moved: true });
});

test("none answers: keeps the current one", async () => {
  const net = fakeNetwork(new Set());
  const directory = makeServerDirectory({ servers: [A, B], fetch: net.fetch });
  const h = start(directory);
  await settle();
  expect(directory.snapshot().baseUrl).toBe(A);
  expect(h.changes).toEqual([]);
});

test("fails back to a better server about every 30 s", async () => {
  const up = new Set([B, C]);
  const net = fakeNetwork(up);
  const directory = makeServerDirectory({
    servers: [A, B, C],
    fetch: net.fetch,
  });
  const h = start(directory);
  await settle();
  expect(directory.snapshot().baseUrl).toBe(B);

  // Still down: the recheck probes only A, the one above B.
  net.calls.length = 0;
  await h.advance(30_000);
  expect(net.calls).toEqual([`${A}/health`]);
  expect(directory.snapshot().baseUrl).toBe(B);

  up.add(A);
  await h.advance(30_000);
  expect(directory.snapshot()).toMatchObject({ baseUrl: A, node: "node-a" });
  expect(h.changes.at(-1)).toMatchObject({ baseUrl: A, moved: true });

  // On the best server: the recheck has nothing above it to probe.
  net.calls.length = 0;
  await h.advance(60_000);
  expect(net.calls).toEqual([]);
});

test("choose again (connection lost): moves off a server that stopped answering", async () => {
  const up = new Set([A, B]);
  const net = fakeNetwork(up);
  const directory = makeServerDirectory({ servers: [A, B], fetch: net.fetch });
  const h = start(directory);
  await settle();
  expect(directory.snapshot().baseUrl).toBe(A);
  up.delete(A);
  await h.run(directory.choose);
  await settle();
  expect(directory.snapshot().baseUrl).toBe(B);
  expect(h.changes.at(-1)).toMatchObject({ baseUrl: B, moved: true });
});

test("web: adopts /api/servers when it names two or more, and stays on its own origin", async () => {
  const net = fakeNetwork(new Set(["/api", A, B]), {
    node: "node-a",
    servers: [
      "https://laika-a.example.ts.net",
      "https://laika-b.example.ts.net/",
    ],
  });
  const directory = makeServerDirectory({
    servers: ["/api"],
    discover: true,
    fetch: net.fetch,
  });
  const h = start(directory);
  await settle();
  expect(directory.servers()).toEqual([A, B]);
  // node-a is the server that served the page: keep the relative base.
  expect(directory.snapshot()).toMatchObject({
    baseUrl: "/api",
    node: "node-a",
    multiple: true,
  });
  expect(h.changes.every((c) => !c.moved)).toBe(true);
});

test("web: an empty /api/servers keeps today's single server", async () => {
  const net = fakeNetwork(new Set(["/api"]), { node: "node-a", servers: [] });
  const directory = makeServerDirectory({
    servers: ["/api"],
    discover: true,
    fetch: net.fetch,
  });
  const h = start(directory);
  await settle();
  await h.advance(60_000);
  expect(directory.servers()).toEqual(["/api"]);
  expect(net.calls).toEqual(["/api/servers"]);
  expect(h.changes).toEqual([]);
});

test("more than three servers: the rest are ignored", () => {
  const directory = makeServerDirectory({
    servers: [A, B, C, "https://laika-d.example.ts.net/api"],
  });
  expect(directory.servers()).toEqual([A, B, C]);
});
