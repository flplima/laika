import * as http from "node:http";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";

const TEST_PORT = 14000 + Math.floor(Math.random() * 800);
const BASE = `http://localhost:${TEST_PORT}`;

let server: ChildProcess;
let tmpEventsDb: string;
let tmpMessagesDb: string;
let tmpSkillsDb: string;
let tmpPluginDir: string;

/**
 * A plugin that serves an HTTP route and watches request headers, loaded from
 * a plugin folder of its own (`$XDG_CONFIG_HOME/laika`). It also keeps the
 * suite hermetic: the developer's own `~/.config/laika` is not loaded.
 */
const ROUTE_PROBE_PLUGIN = `
import { registerPlugin } from "laika/plugins";

let seen = "";

export default registerPlugin("route-probe", {}, {
  onRequest: (headers) => {
    if (headers["x-probe"]) seen = headers["x-probe"];
  },
  routes: [
    {
      method: "POST",
      path: "/public/route-probe",
      handler: async (request) =>
        Response.json({
          body: await request.text(),
          q: new URL(request.url).searchParams.get("q"),
          seen,
        }, { status: 201 }),
    },
  ],
});
`;

const waitForReady = (timeoutMs: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      http
        .get(`${BASE}/api/health`, (res) => {
          if (res.statusCode === 200) {
            res.resume();
            resolve();
          } else {
            res.resume();
            retry();
          }
        })
        .on("error", retry);
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs)
        reject(new Error("server boot timeout"));
      else setTimeout(check, 200);
    };
    check();
  });

const post = (
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: any }> =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "localhost",
        port: TEST_PORT,
        path: pathname,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          resolve({
            status: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on("error", reject);
    req.write(data);
    req.end();
  });

interface SseEvent {
  event: string;
  data: any;
}

const collectSse = (
  pathname: string,
  matcher: (ev: SseEvent) => boolean,
  timeoutMs: number,
): Promise<SseEvent[]> =>
  new Promise((resolve, reject) => {
    const events: SseEvent[] = [];
    const req = http.get(`${BASE}${pathname}`, (res) => {
      let buf = "";
      res.setEncoding("utf-8");
      const timer = setTimeout(() => {
        req.destroy();
        resolve(events);
      }, timeoutMs);
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = frame.split("\n");
          let eventName = "message";
          let dataLine = "";
          for (const l of lines) {
            if (l.startsWith("event:")) eventName = l.slice(6).trim();
            else if (l.startsWith("data:")) dataLine += l.slice(5).trim();
          }
          if (!dataLine) continue;
          let data;
          try {
            data = JSON.parse(dataLine);
          } catch {
            continue;
          }
          const ev = { event: eventName, data };
          events.push(ev);
          if (matcher(ev)) {
            clearTimeout(timer);
            req.destroy();
            resolve(events);
            return;
          }
        }
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });

beforeAll(async () => {
  const stamp = `${Date.now()}-${Math.random()}`;
  tmpEventsDb = path.join(os.tmpdir(), `laika-e2e-events-${stamp}.sqlite`);
  tmpMessagesDb = path.join(os.tmpdir(), `laika-e2e-msgs-${stamp}.sqlite`);
  tmpSkillsDb = path.join(os.tmpdir(), `laika-e2e-skills-${stamp}.sqlite`);
  tmpPluginDir = path.join(os.tmpdir(), `laika-e2e-plugins-${stamp}`);
  fs.mkdirSync(path.join(tmpPluginDir, "laika", "route-probe"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpPluginDir, "laika", "route-probe", "route-probe.plugin.ts"),
    ROUTE_PROBE_PLUGIN,
  );
  // The greeting plugin the e2e suite uses too: "hello" must reach it.
  fs.cpSync(
    path.resolve(__dirname, "../../../tests/fixtures/test-greet"),
    path.join(tmpPluginDir, "laika", "test-greet"),
    { recursive: true },
  );

  // The local tsx binary, NOT `npx tsx`. npx is an extra process in the middle,
  // which makes the server a GRANDCHILD: the SIGTERM in afterAll then kills npx
  // and leaves the server running, holding this test's stdout pipe open. Jest
  // waits on that handle and never exits — 24s of green tests followed by a
  // 20-minute CI timeout. `detached` puts the child in its own process group so
  // the teardown below can take the whole tree down in one signal, which is the
  // same process-group reaping pattern used across the test harness.
  const tsx = path.resolve(__dirname, "../../../node_modules/.bin/tsx");
  const [cmd, args] = fs.existsSync(tsx)
    ? [tsx, ["core.main.ts"]]
    : ["npx", ["tsx", "core.main.ts"]];

  server = spawn(cmd, args, {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      NODE_ENV: "development",
      EVENTS_DB_PATH: tmpEventsDb,
      DB_PATH: tmpMessagesDb,
      SKILL_STORAGE_PATH: tmpSkillsDb,
      // cwd is packages/server, so the repo-root plugins/ is two levels up.
      SKILLS_DIR: "../../plugins",
      XDG_CONFIG_HOME: tmpPluginDir,
      USER_SKILL_DIRS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (d) => process.stderr.write(`[srv-out] ${d}`));
  server.stderr?.on("data", (d) => process.stderr.write(`[srv-err] ${d}`));
  // 30s was not enough headroom in practice: this boots a REAL server through
  // tsx — which type-strips the whole program — and the classifier trains ~36
  // intents before /api/health answers. On an otherwise-busy machine (the dev
  // stack running under pm2, a build in flight, CI sharing a runner) that
  // overshot and the suite failed with "server boot timeout" while the log
  // showed the server coming up healthy moments later. A boot ceiling should
  // catch a hung server, not a loaded one.
  await waitForReady(90000);
}, 120000);

afterAll(async () => {
  if (server?.pid) {
    const exited = new Promise<void>((resolve) =>
      server.once("exit", () => resolve()),
    );
    // Negative pid = the whole process group. Signalling the child alone leaves
    // anything it spawned behind, still attached to this process's pipes.
    const stop = (sig: NodeJS.Signals) => {
      try {
        process.kill(-server.pid!, sig);
      } catch {
        try {
          server.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };
    stop("SIGTERM");
    // Wait for the exit rather than a fixed sleep — a slow CI runner does not
    // get less time than a laptop, and a fast one does not pay for it. The
    // timer is cleared on the way out: a pending setTimeout is itself an open
    // handle, so leaving it armed would recreate the hang it exists to prevent.
    let killTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          stop("SIGKILL");
          resolve();
        }, 5000);
      }),
    ]);
    if (killTimer) clearTimeout(killTimer);
    // Nothing else reads these, and an attached pipe is itself a live handle.
    server.stdout?.destroy();
    server.stderr?.destroy();
  }
  for (const f of [tmpEventsDb, tmpMessagesDb, tmpSkillsDb]) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {
      /* noop */
    }
  }
  if (tmpPluginDir) fs.rmSync(tmpPluginDir, { recursive: true, force: true });
});

describe("Wire protocol (server e2e)", () => {
  it("serves a plugin's own route with a web Request, after its onRequest saw the headers", async () => {
    const res = await fetch(`${BASE}/public/route-probe?q=1`, {
      method: "POST",
      headers: { "x-probe": "abc" },
      body: "hi",
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ body: "hi", q: "1", seen: "abc" });
  });

  it("answers 404 for a plugin path with the wrong method, or no plugin at all", async () => {
    expect((await fetch(`${BASE}/public/route-probe`)).status).toBe(404);
    expect((await fetch(`${BASE}/api/no-such-route`)).status).toBe(404);
  });

  it("health endpoint returns ok", async () => {
    const res = await new Promise<{ status: number; body: any }>(
      (resolve, reject) => {
        http
          .get(`${BASE}/api/health`, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf-8")),
              }),
            );
          })
          .on("error", reject);
      },
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("rejects events not in the client-emittable whitelist", async () => {
    const r = await post("/api/events", {
      id: "0192e3f4-aaaa-7234-8000-000000000fa1",
      type: "IntentionMatchedEvent",
      data: { messageId: "x", skill: "y", handler: "z", confidence: 1 },
    });
    expect(r.status).toBe(202);
    expect(r.body.rejected[0].reason).toBe("event_type_not_allowed");
  });

  it("idempotent POST: second submission returns isNew=false", async () => {
    const body = {
      id: "0192e3f4-aaaa-7234-8000-000000000fa2",
      type: "MessageCreatedEvent",
      data: { content: "ping", role: "user", type: "text" },
    };
    const a = await post("/api/events", body);
    const b = await post("/api/events", body);
    expect(a.body.accepted[0]).toEqual({ id: body.id, isNew: true });
    expect(b.body.accepted[0]).toEqual({ id: body.id, isNew: false });
  });

  it("GET /api/events/has: has, has not, malformed", async () => {
    const getJson = (pathname: string) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        http
          .get(`${BASE}${pathname}`, (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf-8")),
              }),
            );
          })
          .on("error", reject);
      });
    const id = "0192e3f4-aaaa-7234-8000-000000000fa3";
    await post("/api/events", {
      id,
      type: "MessageCreatedEvent",
      data: { content: "ping", role: "user", type: "text" },
    });
    const has = await getJson(`/api/events/has?id=${id}`);
    expect(has.status).toBe(200);
    expect(has.body.has).toBe(true);
    expect(typeof has.body.origin).toBe("string");
    const hasNot = await getJson("/api/events/has?id=0192e3f4-aaaa-7234-8000-000000000fa4");
    expect(hasNot).toEqual({ status: 200, body: { has: false, origin: null } });
    expect((await getJson("/api/events/has?id=not-a-uuid")).status).toBe(400);
    expect((await getJson("/api/events/has")).status).toBe(400);
  });

  it("MessageCreated(user 'hello') triggers IntentionMatched → assistant MessageCreated with full causation chain", async () => {
    const userId = "0192e3f4-aaaa-7234-8000-000000000fb1";
    await post("/api/events", {
      id: userId,
      type: "MessageCreatedEvent",
      data: { content: "hello", role: "user", type: "text" },
    });

    // Fresh SSE; the cursor-less GET replays the user message + any chain
    // already persisted, then live-tails the rest. The matcher fires when
    // it sees the assistant reply whose causation traces back to userId.
    let intentionId: string | null = null;
    const seen: SseEvent[] = [];
    const events = await collectSse(
      "/api/events",
      (ev) => {
        if (ev.event !== "event") return false;
        seen.push(ev);
        const d = ev.data;
        if (d?.type === "IntentionMatchedEvent" && d?.causationId === userId) {
          intentionId = d.id;
        }
        return (
          d?.type === "MessageCreatedEvent" &&
          d?.source === "server" &&
          intentionId !== null &&
          d?.causationId === intentionId
        );
      },
      30000,
    );

    const user = events.find((e) => e.data?.id === userId)?.data;
    const intention = events.find(
      (e) =>
        e.data?.type === "IntentionMatchedEvent" &&
        e.data?.causationId === userId,
    )?.data;
    const assistant = events.find(
      (e) =>
        e.data?.type === "MessageCreatedEvent" &&
        e.data?.source === "server" &&
        e.data?.causationId === intention?.id,
    )?.data;

    expect(user).toBeDefined();
    expect(user.causationId).toBeNull();
    expect(intention).toBeDefined();
    expect(intention.causationId).toBe(userId);
    expect(intention.data.skill).toBe("test-greet");
    expect(assistant).toBeDefined();
    expect(assistant.causationId).toBe(intention.id);
  }, 60000);
});
