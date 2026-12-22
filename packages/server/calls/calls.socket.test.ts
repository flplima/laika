/**
 * A whole voice call over a real WebSocket: a real server (a child process,
 * like tests/wire-protocol.test.ts) with the fake voice, on an ephemeral port.
 * It runs in development mode, so Vite's own socket is up beside the call's.
 */
import type { CallServerFrame } from "@laika/shared/call";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

const PLUGIN = `
import { registerPlugin } from "laika/plugins";
export default registerPlugin("probe", {}, {
  tools: [{ name: "look", description: "Looks.", readOnly: true, execute: async () => "seen" }],
  calls: [{
    id: "try", title: "Try", language: "en-US", durationSec: 60,
    phases: [{ id: "open", title: "Opening", at: 0, nudge: "Open." }, { id: "rest", at: 0.5, nudge: "Go on." }],
    tools: ["probe__look"],
    briefing: async (ctx) => ({ system: "Test.", context: String("reply" in ctx) }),
    onEnded: async (call, { reply }) => { await reply("ENDED " + JSON.stringify(call)); },
  }],
});
`;

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });

const until = async <T>(what: string, probe: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(probe).catch(() => null);
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

let port = 0;
let dir = "";
let server: ChildProcess;
let output = "";

const dial = async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/call`);
  ws.binaryType = "arraybuffer";
  const frames: CallServerFrame[] = [];
  const got = { audioBytes: 0, closeCode: 0 };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") frames.push(JSON.parse(e.data));
    else got.audioBytes += (e.data as ArrayBuffer).byteLength;
  };
  ws.onclose = (e) => void (got.closeCode = e.code);
  await until("the socket to open", () => ws.readyState === WebSocket.OPEN);
  return {
    ws,
    frames,
    got,
    send: (frame: unknown) => ws.send(JSON.stringify(frame)),
    see: (what: string, match: (f: CallServerFrame) => boolean) =>
      until(what, () => frames.find(match)),
  };
};

/** What a client's `GET /api/events` stream has carried so far. */
const listen = async () => {
  const stop = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: stop.signal });
  const got = { text: "" };
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) got.text += decoder.decode(chunk, { stream: true });
  })().catch(() => {}); // aborted
  await until("the replay to end", () => got.text.includes("event: live"));
  const parse = (text: string): any[] =>
    text.split("\n\n").flatMap((block) => {
      const data = /^event: event\ndata: (.*)$/s.exec(block)?.[1];
      return data ? [JSON.parse(data)] : [];
    });
  return {
    replayed: () => parse(got.text.split("event: live")[0]!),
    // The last block may still be half received.
    live: () => parse(got.text.split("event: live")[1]!.split("\n\n").slice(0, -1).join("\n\n")),
    stop: () => stop.abort(),
  };
};

const eventLog = async (): Promise<any[]> => {
  const res = await fetch(`http://127.0.0.1:${port}/api/events/poll?node=local&after=0`);
  return ((await res.json()) as { events: any[] }).events;
};

beforeAll(async () => {
  port = await freePort();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "laika-call-"));
  fs.mkdirSync(path.join(dir, "laika", "probe"), { recursive: true });
  fs.writeFileSync(path.join(dir, "laika", "probe", "probe.plugin.ts"), PLUGIN);
  server = spawn(path.resolve(__dirname, "../../../node_modules/.bin/tsx"), ["core.main.ts"], {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "development",
      AI_PROVIDER: "fake",
      LAIKA_NODE: "local",
      LAIKA_PEERS: "",
      EVENTS_DB_PATH: path.join(dir, "events.sqlite"),
      DB_PATH: path.join(dir, "messages.sqlite"),
      SKILLS_DB_PATH: path.join(dir, "skills.sqlite"),
      MEMORY_DB_PATH: path.join(dir, "memory.sqlite"),
      ASSETS_DIR: path.join(dir, "assets"),
      SKILLS_DIR: "../../plugins",
      XDG_CONFIG_HOME: dir,
      USER_SKILL_DIRS: "",
      PLUGIN_RELOAD: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", (d) => (output += d));
  server.stderr?.on("data", (d) => (output += d));
  await until(
    "the server to boot",
    async () => (await fetch(`http://127.0.0.1:${port}/api/health`)).ok,
    90_000,
  ).catch((e) => {
    throw new Error(`${e.message}\n${output.slice(-4000)}`);
  });
});

afterAll(async () => {
  if (server?.pid && server.exitCode === null) {
    const exited = new Promise((r) => server.once("exit", r));
    const stop = (sig: NodeJS.Signals) => {
      try {
        process.kill(-server.pid!, sig);
      } catch {
        // Already gone.
      }
    };
    stop("SIGTERM");
    const timer = setTimeout(() => stop("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/call", () => {
  it("lists the modes, the bundled one included", async () => {
    const { modes } = (await (await fetch(`http://127.0.0.1:${port}/api/call/modes`)).json()) as any;
    expect(modes).toEqual(
      expect.arrayContaining([
        { id: "call__talk", plugin: "call", title: "Talk", language: "en-US", durationSec: 300, maxExtendSec: 120, phases: [] },
        {
          id: "probe__try", plugin: "probe", title: "Try", language: "en-US", durationSec: 60, maxExtendSec: 0,
          phases: [{ id: "open", title: "Opening" }, { id: "rest", title: "rest" }],
        },
      ]),
    );
  });

  it("answers a plain GET without a socket", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/api/call`)).status).toBe(426);
  });

  it("runs a call from start to onEnded", async () => {
    const call = await dial();
    call.send({ type: "start", mode: "probe__try" });
    const started = await call.see("started", (f) => f.type === "started");
    expect(started).toMatchObject({ mode: { id: "probe__try" }, limitSec: 60 });
    await until("audio", () => call.got.audioBytes > 0);
    await call.see("the greeting", (f) => f.type === "transcript" && f.speaker === "assistant" && f.final);
    await call.see("a second timer", (f) => f.type === "timer" && f.elapsedSec >= 1);
    expect(call.frames.some((f) => f.type === "tool")).toBe(false);

    call.ws.send(new Uint8Array(640));
    await call.see("the user's words", (f) => f.type === "transcript" && f.speaker === "user" && f.final);
    await call.see("the tool", (f) => f.type === "tool" && f.status === "done");

    const busy = await dial();
    busy.send({ type: "start", mode: "probe__try" });
    await busy.see("a refusal", (f) => f.type === "error");
    await until("the refused socket to close", () => busy.got.closeCode === 1000);

    await until("the last turn", () => call.frames.filter((f) => f.type === "transcript" && f.speaker === "assistant" && f.final).length === 2);
    call.send({ type: "end" });
    await until("the socket to close", () => call.got.closeCode === 1000);
    expect(call.frames.at(-1)).toMatchObject({ type: "ended", reason: "user" });

    const events = await until("onEnded's message", async () => {
      const all = await eventLog();
      return all.some((e) => String(e.data?.content).startsWith("ENDED")) ? all : null;
    });
    const begun = events.find((e) => e.type === "call_started");
    const ended = events.find((e) => e.type === "call_ended");
    const reply = events.find((e) => String(e.data?.content).startsWith("ENDED"));
    const { callId } = started as Extract<CallServerFrame, { type: "started" }>;
    expect(begun.data).toMatchObject({ callId, mode: "probe__try", durationSec: 60 });
    expect(ended.data).toMatchObject({ callId, mode: "probe__try", reason: "user", bookmarks: [] });
    expect([ended.causationId, reply.causationId]).toEqual([begun.id, ended.id]);

    const handed = JSON.parse(reply.data.content.slice("ENDED ".length));
    expect(handed.transcript.map((t: any) => t.speaker)).toEqual(["assistant", "user", "assistant"]);
    expect(handed.toolCalls).toMatchObject([{ name: "probe__look", ok: true }]);
    const asset = await fetch(`http://127.0.0.1:${port}/api/assets/${ended.data.transcriptAssetId}`);
    expect(asset.headers.get("content-type")).toMatch(/application\/json/);
    expect(await asset.json()).toEqual(handed);
  });

  it("sends a call's events to clients, live and on replay", async () => {
    const watching = await listen();
    const call = await dial();
    call.send({ type: "start", mode: "probe__try" });
    const { callId } = (await call.see("started", (f) => f.type === "started")) as any;
    call.send({ type: "end" });
    const ofCall = (events: any[]) =>
      events
        .filter((e) => e.data?.callId === callId && e.type.startsWith("call_"))
        .map((e) => [e.type, e.data.title]);
    const both = [["call_started", "Try"], ["call_ended", "Try"]];
    await until("both events, live", () => ofCall(watching.live()).length === 2);
    expect(ofCall(watching.live())).toEqual(both);
    // The call is a thread while it lasts: started with it, ended by it.
    const live = watching.live();
    const thread = live.find((e) => e.type === "ThreadStartedEvent" && e.data?.callId === callId);
    expect(thread?.data).toMatchObject({ kind: "call", parentId: "call:probe__try", title: "Try" });
    expect(live.filter((e) => e.type.startsWith("call_")).map((e) => e.data.threadId)).toEqual([
      thread.id,
      thread.id,
    ]);
    await until("the thread's end", () =>
      watching.live().some((e) => e.type === "ThreadCompletedEvent" && e.data.threadId === thread.id),
    );
    const end = watching.live().find((e) => e.type === "ThreadCompletedEvent" && e.data.threadId === thread.id);
    expect(end.data).toMatchObject({ answer: expect.stringMatching(/^Call ended after 0:0\d$/), notified: true });
    watching.stop();
    const reloaded = await listen();
    expect(ofCall(reloaded.replayed())).toEqual(both);
    reloaded.stop();
  });

  it("takes a dropped call back on a new socket, or from one still open", async () => {
    const first = await dial();
    first.send({ type: "start", mode: "call__talk" });
    const { callId, resumeToken } = (await first.see("started", (f) => f.type === "started")) as any;
    await until("audio", () => first.got.audioBytes > 0);
    first.ws.close();
    await until("the socket to close", () => first.got.closeCode !== 0);

    const thief = await dial();
    thief.send({ type: "resume", callId, token: "wrong" });
    await until("the thief's socket to close", () => thief.got.closeCode === 1000);
    expect(thief.frames).toEqual([
      { type: "ended", reason: "dropped", durationSec: 0, message: expect.any(String) },
    ]);

    const second = await dial();
    second.send({ type: "resume", callId, token: resumeToken });
    const resumed = (await second.see("resumed", (f) => f.type === "resumed")) as any;
    expect(second.frames[0]).toBe(resumed);
    expect(resumed).toMatchObject({ callId, limitSec: 300, phase: null, muted: false });
    await second.see("the clock going on", (f) => f.type === "timer" && f.elapsedSec > resumed.elapsedSec);
    second.ws.send(new Uint8Array(640));
    await until("the model's answer", () => second.got.audioBytes > 0);

    // The second socket is still open when the third asks.
    const third = await dial();
    third.send({ type: "resume", callId, token: resumeToken });
    await third.see("resumed", (f) => f.type === "resumed");
    await until("the replaced socket to close", () => second.got.closeCode === 1000);
    expect(second.frames.some((f) => f.type === "ended")).toBe(false);
    await third.see("the clock going on", (f) => f.type === "timer" && f.elapsedSec > 1);
    third.send({ type: "end" });
    await until("the last socket to close", () => third.got.closeCode === 1000);
    expect(third.frames.at(-1)).toMatchObject({ type: "ended", reason: "user" });

    const late = await dial();
    late.send({ type: "resume", callId, token: resumeToken });
    await until("the late socket to close", () => late.got.closeCode === 1000);
    expect(late.frames).toEqual([
      { type: "ended", reason: "dropped", durationSec: 0, message: "That call is already over." },
    ]);
    const ends = (await eventLog()).filter((e) => e.type === "call_ended" && e.data.callId === callId);
    expect(ends.map((e) => e.data.reason)).toEqual(["user"]);
  });

  it("leaves Vite's own socket alone", async () => {
    const hmr = port + 2200 <= 65535 ? port + 2200 : port - 2200;
    const token = await until("Vite's client", async () =>
      /wsToken = "([^"]+)"/.exec(await (await fetch(`http://127.0.0.1:${port}/@vite/client`)).text())?.[1],
    );
    const ws = new WebSocket(`ws://127.0.0.1:${hmr}/?token=${token}`, "vite-hmr");
    const first = await new Promise<string>((resolve, reject) => {
      ws.onmessage = (e) => resolve(String(e.data));
      ws.onerror = () => reject(new Error("no HMR socket"));
    });
    ws.close();
    expect(JSON.parse(first)).toEqual({ type: "connected" });
  });
});
