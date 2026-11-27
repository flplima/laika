/**
 * Two Laika servers replicating each other, over real HTTP.
 *
 * Each server is a child process (like wire-protocol.test.ts) with its own
 * temp databases, on an ephemeral port, with AI_PROVIDER=fake. Not two
 * runtimes in this process: `env.ts` loads `.envrc` into the process-global
 * `process.env` (which `AppConfig` falls back to), plugins load by absolute
 * path into one shared module cache, and the HTTP layer binds through
 * `NodeRuntime`. Separate processes are also what a deployment looks like.
 *
 * A message posted to A must show up in B's log and stream with exactly one
 * assistant reply overall, written by A.
 */
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { uuidv7 } from "@laika/shared/uuid-v7";

interface Server {
  readonly name: string;
  readonly port: number;
  readonly base: string;
  readonly dir: string;
  proc?: ChildProcess;
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });

const getJson = (url: string): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      })
      .on("error", reject);
  });

const postJson = (url: string, body: unknown): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf-8") || "null"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });

/** Collect `event: event` payloads from an SSE URL for `ms`, or until `done`. */
const collectSse = (
  url: string,
  ms: number,
  done: (events: any[]) => boolean = () => false,
  headers: Record<string, string> = {},
): Promise<{ events: any[]; replay: any }> =>
  new Promise((resolve, reject) => {
    const events: any[] = [];
    let replay: any = null;
    const req = http.get(url, { headers }, (res) => {
      let buf = "";
      res.setEncoding("utf-8");
      const finish = () => {
        clearTimeout(timer);
        req.destroy();
        resolve({ events, replay });
      };
      const timer = setTimeout(finish, ms);
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let name = "message";
          let data = "";
          for (const l of frame.split("\n")) {
            if (l.startsWith("event:")) name = l.slice(6).trim();
            else if (l.startsWith("data:")) data += l.slice(5).trim();
          }
          if (!data) continue;
          if (name === "replay") replay = JSON.parse(data);
          if (name !== "event") continue;
          events.push(JSON.parse(data));
          if (done(events)) return finish();
        }
      });
      res.on("error", () => {});
    });
    req.on("error", reject);
  });

const until = async <T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
): Promise<T> => {
  const start = Date.now();
  for (;;) {
    try {
      const v = await probe();
      if (v) return v;
    } catch {
      /* not up yet */
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};

/** Every MessageCreatedEvent in a server's log, by its own arrival order. */
const messagesOf = async (s: Server): Promise<any[]> => {
  const out: any[] = [];
  let after = 0;
  for (;;) {
    const r = await getJson(
      `${s.base}/api/events/poll?node=${s.name}&after=${after}&limit=500`,
    );
    const batch = r.body.events as any[];
    out.push(...batch);
    if (batch.length < 500) break;
    after = batch[batch.length - 1].seq;
  }
  return out.filter((e) => e.type === "MessageCreatedEvent");
};

const tsx = path.resolve(__dirname, "../../../node_modules/.bin/tsx");

const start = (s: Server, env: Record<string, string>) => {
  const [cmd, args] = fs.existsSync(tsx)
    ? [tsx, ["core.main.ts"]]
    : ["npx", ["tsx", "core.main.ts"]];
  s.proc = spawn(cmd, args, {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    env: {
      ...process.env,
      PORT: String(s.port),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      AI_PROVIDER: "fake",
      FAKE_AI_RESPONSE: "pong",
      TYPESAFE_ENABLED: "false",
      PLUGIN_RELOAD: "false",
      EVENTS_DB_PATH: path.join(s.dir, "events.sqlite"),
      DB_PATH: path.join(s.dir, "messages.sqlite"),
      SKILLS_DB_PATH: path.join(s.dir, "skills.sqlite"),
      SKILL_STORAGE_PATH: path.join(s.dir, "skill-storage.sqlite"),
      MEMORY_DB_PATH: path.join(s.dir, "memory.sqlite"),
      ASSETS_DIR: path.join(s.dir, "assets"),
      MCP_STORAGE_DIR: path.join(s.dir, "mcp"),
      // No skills: every message goes to the fallback reply, from the fake model.
      SKILLS_DIR: path.join(s.dir, "no-skills"),
      XDG_CONFIG_HOME: path.join(s.dir, "config"),
      USER_SKILL_DIRS: "",
      LAIKA_NODE: s.name,
      LAIKA_PEERS: "",
      LAIKA_SERVERS: "",
      LAIKA_CAPABILITIES: "",
      LAIKA_RUNS_SCHEDULES: "true",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tag = `[${s.name}]`;
  s.proc.stdout?.on("data", (d) => process.stderr.write(`${tag} ${d}`));
  s.proc.stderr?.on("data", (d) => process.stderr.write(`${tag} ${d}`));
};

const stop = (s: Server) => {
  if (s.proc?.pid) {
    try {
      process.kill(-s.proc.pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
};

let a: Server;
let b: Server;

/** Shared by both servers: their replication streams must present it. */
const PEER_TOKEN = "test-peer-token";
/** The platform capability every server adds to LAIKA_CAPABILITIES. */
const OS_CAP =
  process.platform === "darwin" ? ["macos"] : process.platform === "linux" ? ["linux"] : [];

/**
 * A plugin that needs a capability only B has, loaded by both (each from its
 * own config folder, as every server loads every plugin). It says where it ran.
 */
const NEEDS_B_PLUGIN = `
import { registerPlugin, onCommand } from "laika/plugins";

export default registerPlugin(
  "where-am-i",
  {
    where: onCommand("whereami", async () => \`ran on \${process.env.LAIKA_NODE}\`, {
      slashOnly: true,
    }),
  },
  { requires: ["only-on-b"] },
);
`;

beforeAll(async () => {
  const mk = async (name: string): Promise<Server> => {
    const port = await freePort();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `laika-${name}-`));
    fs.mkdirSync(path.join(dir, "no-skills"));
    fs.mkdirSync(path.join(dir, "config", "laika", "where-am-i"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "config", "laika", "where-am-i", "where-am-i.plugin.ts"),
      NEEDS_B_PLUGIN,
    );
    return { name, port, base: `http://127.0.0.1:${port}`, dir };
  };
  a = await mk("node-a");
  b = await mk("node-b");
  start(a, {
    LAIKA_PEERS: b.base,
    LAIKA_SERVERS: `${a.base},${b.base}`,
    LAIKA_CAPABILITIES: "speaker, camera",
    LAIKA_PEER_TOKEN: PEER_TOKEN,
  });
  start(b, {
    LAIKA_PEERS: `${a.base}/`,
    LAIKA_RUNS_SCHEDULES: "false",
    LAIKA_CAPABILITIES: "only-on-b",
    LAIKA_PEER_TOKEN: PEER_TOKEN,
  });
  // Both up, and each holding its replication stream to the other.
  for (const s of [a, b]) {
    await until(
      `${s.name} connected to its peer`,
      async () => {
        const h = await getJson(`${s.base}/api/health`);
        return h.status === 200 && h.body.peers?.[0]?.connected === true;
      },
      150_000,
    );
  }
}, 180_000);

afterAll(() => {
  for (const s of [a, b]) {
    if (!s) continue;
    stop(s);
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});

describe("two servers", () => {
  it("report who they are on /api/health and /api/servers", async () => {
    const ha = await getJson(`${a.base}/api/health`);
    expect(ha.body).toMatchObject({
      status: "ok",
      node: "node-a",
      capabilities: ["speaker", "camera", ...OS_CAP],
      runsSchedules: true,
      peers: [
        {
          node: "node-b",
          url: b.base,
          connected: true,
          capabilities: ["only-on-b", ...OS_CAP],
        },
      ],
    });
    expect(typeof ha.body.version).toBe("string");
    expect(typeof ha.body.nodeVersion).toBe("string");
    const hb = await getJson(`${b.base}/api/health`);
    expect(hb.body).toMatchObject({
      node: "node-b",
      capabilities: ["only-on-b", ...OS_CAP],
      runsSchedules: false,
      // The trailing slash in LAIKA_PEERS is dropped.
      peers: [{ node: "node-a", url: a.base, connected: true }],
    });
    expect((await getJson(`${a.base}/api/servers`)).body).toEqual({
      node: "node-a",
      servers: [a.base, b.base],
    });
    expect((await getJson(`${b.base}/api/servers`)).body).toEqual({
      node: "node-b",
      servers: [],
    });
  });

  it("a message posted to A reaches B, with exactly one reply, written by A", async () => {
    const id = uuidv7();
    // B's client stream, opened before the POST.
    const onB = collectSse(
      `${b.base}/api/events?node=node-b&after=${(await messagesOf(b)).at(-1)?.seq ?? 0}`,
      60_000,
      (evs) =>
        evs.some(
          (e) => e.type === "MessageCreatedEvent" && e.data.role === "assistant",
        ),
    );
    await new Promise((r) => setTimeout(r, 300));
    const posted = await postJson(`${a.base}/api/events`, {
      id,
      type: "MessageCreatedEvent",
      data: { content: "hello from the test", role: "user", type: "text" },
    });
    expect(posted.body.accepted).toEqual([{ id, isNew: true }]);

    const streamed = await onB;
    const userOnB = streamed.events.find((e) => e.id === id);
    expect(userOnB).toMatchObject({ origin: "node-a", data: { role: "user" } });
    expect(typeof userOnB.seq).toBe("number");
    const replyOnB = streamed.events.find(
      (e) => e.type === "MessageCreatedEvent" && e.data.role === "assistant",
    );
    expect(replyOnB).toMatchObject({ origin: "node-a", causationId: expect.any(String) });

    // The same message POSTed to B too (a client failing over): a no-op.
    const again = await postJson(`${b.base}/api/events`, {
      id,
      type: "MessageCreatedEvent",
      data: { content: "hello from the test", role: "user", type: "text" },
    });
    expect(again.body.accepted).toEqual([{ id, isNew: false }]);

    // Give a second reply every chance to appear, then count.
    await new Promise((r) => setTimeout(r, 3000));
    for (const s of [a, b]) {
      const msgs = await messagesOf(s);
      const users = msgs.filter((m) => m.id === id);
      const replies = msgs.filter((m) => m.data.role === "assistant");
      expect(users).toHaveLength(1);
      expect(users[0].origin).toBe("node-a");
      expect(replies).toHaveLength(1);
      expect(replies[0].id).toBe(replyOnB.id);
      expect(replies[0].origin).toBe("node-a");
    }
  });

  it("serves the cursor and peer parameters on /api/events", async () => {
    const all = (await getJson(`${b.base}/api/events/poll?node=node-b&after=0&limit=500`))
      .body;
    expect(all.node).toBe("node-b");
    const seqs = (all.events as any[]).map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(all.seq).toBe(seqs.at(-1));

    // node=<this node>&after=<seq>: replay starts right after that seq.
    const mid = all.events[Math.floor(all.events.length / 2)];
    const tail = await collectSse(`${b.base}/api/events?node=node-b&after=${mid.seq}`, 1500);
    expect(tail.replay).toMatchObject({ node: "node-b", after: mid.seq });
    expect(tail.events.map((e) => e.seq)).toEqual(
      (all.events as any[]).filter((e) => e.seq > mid.seq).map((e) => e.seq),
    );

    // Another node's name falls back to `since` (absent here: full replay).
    const other = await collectSse(`${b.base}/api/events?node=node-a&after=999999`, 1500);
    expect(other.events.length).toBe(all.events.length);
    // Poll without a usable cursor is still refused.
    expect((await getJson(`${b.base}/api/events/poll?node=node-a&after=1`)).status).toBe(400);

    // With LAIKA_PEER_TOKEN set, a peer stream without it is refused.
    expect((await getJson(`${a.base}/api/events?origin=node-a&peer=1`)).status).toBe(401);

    // origin=<node>&peer=1: that origin only, every type, in id order.
    const peer = await collectSse(
      `${a.base}/api/events?origin=node-a&peer=1`,
      1500,
      undefined,
      { authorization: `Bearer ${PEER_TOKEN}` },
    );
    expect(peer.events.length).toBeGreaterThan(0);
    expect(peer.events.every((e) => e.origin === "node-a")).toBe(true);
    expect(peer.events.some((e) => e.type === "IntentionUnknownEvent")).toBe(true);
    const ids = peer.events.map((e) => e.id);
    expect(ids).toEqual([...ids].sort());
    // B wrote nothing of its own: everything it holds came from A.
    const fromB = await collectSse(`${b.base}/api/events?origin=node-b&peer=1`, 1500, undefined, {
      authorization: `Bearer ${PEER_TOKEN}`,
    });
    expect(fromB.events).toEqual([]);
  });

  it("a plugin that needs what only B has, asked on A: B runs it, and replies exactly once", async () => {
    const id = uuidv7();
    const posted = await postJson(`${a.base}/api/events`, {
      id,
      type: "MessageCreatedEvent",
      data: { content: "/whereami", role: "user", type: "text" },
    });
    expect(posted.body.accepted).toEqual([{ id, isNew: true }]);

    const isReply = (m: any) => m.data.role === "assistant" && m.data.content === "ran on node-b";
    const reply = await until(
      "B's reply on A",
      async () => (await messagesOf(a)).find(isReply),
      60_000,
    );
    expect(reply.origin).toBe("node-b");

    // A asked B with a request chained off the intention, addressed to B.
    const fromA = (await getJson(`${a.base}/api/events/poll?node=node-a&after=0&limit=500`)).body
      .events as any[];
    // Not client-visible: only on a peer stream.
    expect(fromA.some((e) => e.type === "PluginDispatchRequestedEvent")).toBe(false);
    const peerA = await collectSse(`${a.base}/api/events?origin=node-a&peer=1`, 1500, undefined, {
      authorization: `Bearer ${PEER_TOKEN}`,
    });
    const requests = peerA.events.filter((e) => e.type === "PluginDispatchRequestedEvent");
    expect(requests).toHaveLength(1);
    expect(requests[0].data).toMatchObject({
      target: "node-b",
      skill: "where-am-i",
      handler: "where",
      trigger: "command",
    });
    expect(reply.causationId).toBe(requests[0].id);

    // Give a second reply every chance to appear, then count on both.
    await new Promise((r) => setTimeout(r, 3000));
    for (const s of [a, b]) {
      const msgs = await messagesOf(s);
      const replies = msgs.filter(
        (m) => m.data.role === "assistant" && /ran on|can't run/.test(m.data.content),
      );
      expect(replies.map((m) => [m.origin, m.data.content])).toEqual([["node-b", "ran on node-b"]]);
    }
  });
});
