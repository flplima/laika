/**
 * The per-server cursor: `{ node → seq }` beside the id cursor, the
 * `?node=&after=` it connects with, and dedup by event id after a switch
 * to another server. An old server (no `origin`/`seq`) still works.
 */
import { expect, test } from "vitest";

import {
  ServerEventsConnection,
  rewindUuidV7,
  SWITCH_REWIND_MS,
  type ConnectionMemory,
  type EventStreamHandlers,
  type ServerEventsDeps,
} from "../../server-events";

const A = "https://laika-a.example.ts.net/api";
const B = "https://laika-b.example.ts.net/api";

/** A UUIDv7 at `ms` with a fixed tail, so ids sort by time. */
const idAt = (ms: number, tail = 1): string => {
  const t = ms.toString(16).padStart(12, "0");
  return `${t.slice(0, 8)}-${t.slice(8, 12)}-7000-8000-${tail.toString(16).padStart(12, "0")}`;
};
const T0 = Date.UTC(2026, 6, 1);

const message = (id: string, seq?: number) =>
  JSON.stringify({
    id,
    type: "MessageCreatedEvent",
    causationId: null,
    timestamp: T0,
    source: "assistant",
    data: { content: id, role: "assistant", type: "text" },
    ...(seq !== undefined ? { origin: "node-a", seq } : {}),
  });

const world = (start: { base: string; node: string | null }) => {
  const server = { ...start };
  const urls: string[] = [];
  let handlers: EventStreamHandlers | null = null;
  const seqs = new Map<string, number>();
  let cursor: string | null = null;
  const deps: ServerEventsDeps = {
    get apiBaseUrl() {
      return server.base;
    },
    getClientId: () => "client-1",
    cursor: { get: () => cursor, set: (id) => (cursor = id) },
    currentNode: () => server.node,
    seqCursor: {
      get: (node) => seqs.get(node) ?? null,
      set: (node, seq) => seqs.set(node, seq),
    },
    openStream: (url, h) => {
      urls.push(url);
      handlers = h;
      return { close: () => (handlers = null) };
    },
  };
  const received: string[] = [];
  const memory: ConnectionMemory = { lastBaseUrl: null, seenIds: new Set() };
  const connect = () => {
    const c = new ServerEventsConnection(
      (e: { type: string; data: { message?: { id: string } } }) => {
        if (e.data?.message) received.push(e.data.message.id);
      },
      deps,
      memory,
    );
    c.connect(null);
    return c;
  };
  return {
    server,
    urls,
    seqs,
    received,
    cursor: () => cursor,
    setCursor: (id: string) => {
      cursor = id;
    },
    connect,
    send: (data: string) => handlers?.onEvent("event", data),
    /** The server's "replay is over" frame. */
    live: () => handlers?.onEvent("live", JSON.stringify({ at: T0 })),
  };
};

const params = (url: string) => Object.fromEntries(new URL(url).searchParams);

test("an old server (no seq) and an unknown node: today's URL, no seq cursor", () => {
  const w = world({ base: A, node: null });
  w.connect();
  w.send(message(idAt(T0)));
  w.connect();
  expect(params(w.urls[0]!)).toEqual({ clientId: "client-1" });
  expect(params(w.urls[1]!)).toEqual({ since: idAt(T0), clientId: "client-1" });
  expect(w.seqs.size).toBe(0);
});

test("keeps the highest seq per node and reconnects with node & after", () => {
  const w = world({ base: A, node: "node-a" });
  w.connect();
  // A `since` replay arrives in id order, so seqs may go back: keep the max.
  w.send(message(idAt(T0, 1), 7));
  w.send(message(idAt(T0, 2), 5));
  w.send(message(idAt(T0, 3), 9));
  // Not before the replay is over: a stream lost half-way would otherwise
  // resume after a seq it never reached in seq order.
  expect(w.seqs.get("node-a")).toBeUndefined();
  w.live();
  expect(w.seqs.get("node-a")).toBe(9);
  w.connect();
  expect(params(w.urls[1]!)).toEqual({
    since: idAt(T0, 3),
    node: "node-a",
    after: "9",
    clientId: "client-1",
  });
});

test("learns the node after connecting (the first /health came later)", () => {
  const w = world({ base: A, node: null });
  w.connect();
  w.server.node = "node-a";
  w.live();
  w.send(message(idAt(T0), 3));
  expect(w.seqs.get("node-a")).toBe(3);
});

test("after a switch: no seq for the new node rewinds since, and repeats are dropped", () => {
  const w = world({ base: A, node: "node-a" });
  w.connect();
  const first = idAt(T0, 1);
  const second = idAt(T0 + 1000, 2);
  w.send(message(first, 1));
  w.send(message(second, 2));

  w.server.base = B;
  w.server.node = "node-b";
  w.connect();
  const p = params(w.urls[1]!);
  expect(p.node).toBeUndefined();
  expect(p.since).toBe(rewindUuidV7(second, SWITCH_REWIND_MS));
  expect(p.since! < first).toBe(true);

  // node-b replays from before both, plus one it had that A never sent.
  const late = idAt(T0 + 500, 3);
  w.send(message(first, 40));
  w.send(message(late, 41));
  w.send(message(second, 42));
  w.live();
  expect(w.received).toEqual([first, second, late]);
  // The id cursor never moves back; the seq for node-b is kept.
  expect(w.cursor()).toBe(second);
  expect(w.seqs.get("node-b")).toBe(42);

  // Back to the same server (a plain reconnect): node & after, no rewind.
  w.connect();
  expect(params(w.urls[2]!)).toMatchObject({
    node: "node-b",
    after: "42",
    since: second,
  });
});

test("rewindUuidV7 moves the timestamp back and leaves other ids alone", () => {
  expect(rewindUuidV7(idAt(T0 + 60_000, 9), 60_000)).toBe(
    `${idAt(T0, 0).slice(0, 13)}-7000-8000-000000000000`,
  );
  expect(rewindUuidV7("not-a-uuid", 1000)).toBe("not-a-uuid");
});

test("a frame with no id, or a junk stored cursor, never becomes the cursor", () => {
  const w = world({ base: A, node: null });
  w.connect();
  w.send(message(idAt(T0)));
  // A broadcast-only frame: no id.
  w.send(JSON.stringify({ type: "SomeBroadcastEvent", data: {} }));
  expect(w.cursor()).toBe(idAt(T0));
  w.connect();
  expect(params(w.urls[1]!).since).toBe(idAt(T0));

  // What an old build left behind: the text "undefined".
  const poisoned = world({ base: A, node: null });
  poisoned.setCursor("undefined");
  poisoned.connect();
  expect(params(poisoned.urls[0]!).since).toBeUndefined();
});
