import { Effect, Layer, PubSub, type Scope } from "effect";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { MessageCreatedEvent } from "@laika/shared/events";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { SecretInbox } from "../core/secret-inbox.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { EventIngest } from "./events.ingest";
import { EventLog } from "./events.log";
import { EventSchemaRegistry } from "./events.schema.registry";
import { Events } from "./events.service";
import { PeerDirectory } from "./peers.directory";
import { HAS_TIMEOUT_MS, PeerLookup, RETRY_AGE_MS, mayBeRetry } from "./peers.lookup";

/** Minted a year ago: old enough to be a retry. */
const OLD_ID = () => {
  const ms = (Date.now() - 365 * 24 * 3600 * 1000).toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7abc-8000-${uuidv7().slice(-12)}`;
};

const message = (id: string) => ({
  id,
  type: MessageCreatedEvent.type,
  data: { content: "hi", role: "user", type: "text" },
});

/** A fake peer answering `/api/events/has` as `mode` says. */
type Mode = "has" | "not" | "slow" | "error";
let mode: Mode = "not";
let asked: Array<{ url: string; authorization: string | undefined }> = [];
let peer: http.Server;
let peerUrl: string;

beforeAll(async () => {
  peer = http.createServer((req, res) => {
    asked.push({ url: req.url ?? "", authorization: req.headers.authorization });
    if (mode === "error") {
      res.writeHead(500).end("boom");
    } else if (mode === "slow") {
      setTimeout(() => res.writeHead(200).end('{"has":true}'), HAS_TIMEOUT_MS + 500);
    } else {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ has: mode === "has", origin: mode === "has" ? "node-b" : null }));
    }
  });
  await new Promise<void>((r) => peer.listen(0, "127.0.0.1", r));
  peerUrl = `http://127.0.0.1:${(peer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  peer.closeAllConnections();
  await new Promise((r) => peer.close(r));
});

beforeEach(() => {
  mode = "not";
  asked = [];
});

/** Ingest with one peer (the fake), connected unless `connected` is false. */
const run = <A, E>(
  effect: Effect.Effect<A, E, EventIngest | EventLog | Events | PeerLookup | Scope.Scope>,
  opts: { connected?: boolean; peers?: string } = {},
): Promise<A> => {
  const tmp = path.join(os.tmpdir(), `laika-lookup-${Date.now()}-${Math.random()}.sqlite`);
  const TestLayer = EventIngest.Default.pipe(
    Layer.provideMerge(PeerLookup.Default),
    Layer.provideMerge(PeerDirectory.Default),
    Layer.provideMerge(Events.Default),
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(EventSchemaRegistry.Default),
    Layer.provideMerge(SecretInbox.Default),
    Layer.provide(
      TestConfigLayer({
        EVENTS_DB_PATH: tmp,
        LAIKA_PEERS: opts.peers ?? peerUrl,
        LAIKA_PEER_TOKEN: "test-peer-token",
      }),
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      if (opts.connected !== false) {
        const directory = yield* PeerDirectory;
        yield* directory.update(peerUrl, { connected: true, node: "node-b" });
      }
      return yield* effect;
    }).pipe(
      Effect.scoped,
      Effect.provide(TestLayer),
      Effect.ensuring(Effect.sync(() => fs.rmSync(tmp, { force: true }))),
    ),
  );
};

/** Ingest one message; report the answer, whether it was stored, and how many reactions it reached. */
const ingestOne = (id: string) =>
  Effect.gen(function* () {
    const ingest = yield* EventIngest;
    const log = yield* EventLog;
    const events = yield* Events;
    const local = yield* events.subscribeQueue;
    const result = yield* ingest.ingest(message(id));
    return {
      accepted: result.accepted,
      stored: yield* log.has(id),
      reactions: yield* PubSub.remaining(local),
    };
  });

describe("mayBeRetry", () => {
  it("is false for an id minted now, true past the threshold", () => {
    const now = Date.now();
    expect(mayBeRetry(uuidv7(), now)).toBe(false);
    expect(mayBeRetry(uuidv7(), now + RETRY_AGE_MS + 1_000)).toBe(true);
  });
});

describe("ingest asks the peers before owning a retry", () => {
  it("a fresh id never asks a peer, and is ours", async () => {
    mode = "has";
    const id = uuidv7();
    const r = await run(ingestOne(id));
    expect(asked).toEqual([]);
    expect(r).toEqual({ accepted: [{ id, isNew: true }], stored: true, reactions: 1 });
  });

  it("an old id a peer has is not stored and reaches no reaction", async () => {
    mode = "has";
    const id = OLD_ID();
    const r = await run(ingestOne(id));
    expect(asked).toEqual([
      { url: `/api/events/has?id=${id}`, authorization: "Bearer test-peer-token" },
    ]);
    expect(r).toEqual({ accepted: [{ id, isNew: false }], stored: false, reactions: 0 });
  });

  it("an old id no peer has is stored and reacts", async () => {
    mode = "not";
    const id = OLD_ID();
    const r = await run(ingestOne(id));
    expect(asked).toHaveLength(1);
    expect(r).toEqual({ accepted: [{ id, isNew: true }], stored: true, reactions: 1 });
  });

  it("a peer that errors counts as not having it", async () => {
    mode = "error";
    const id = OLD_ID();
    const r = await run(ingestOne(id));
    expect(asked).toHaveLength(1);
    expect(r).toEqual({ accepted: [{ id, isNew: true }], stored: true, reactions: 1 });
  });

  it("a peer that times out counts as not having it, within the timeout", async () => {
    mode = "slow";
    const id = OLD_ID();
    const started = Date.now();
    const r = await run(ingestOne(id));
    expect(Date.now() - started).toBeLessThan(HAS_TIMEOUT_MS + 400);
    expect(asked).toHaveLength(1);
    expect(r).toEqual({ accepted: [{ id, isNew: true }], stored: true, reactions: 1 });
  });

  it("a peer that is not connected is not asked", async () => {
    mode = "has";
    const id = OLD_ID();
    const r = await run(ingestOne(id), { connected: false });
    expect(asked).toEqual([]);
    expect(r.stored).toBe(true);
  });

  it("with no peers configured nothing is asked", async () => {
    mode = "has";
    const id = OLD_ID();
    const r = await run(ingestOne(id), { peers: "", connected: false });
    expect(asked).toEqual([]);
    expect(r).toEqual({ accepted: [{ id, isNew: true }], stored: true, reactions: 1 });
  });
});
