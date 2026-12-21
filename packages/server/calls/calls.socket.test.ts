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
        { id: "call__talk", plugin: "call", title: "Talk", language: "en-US", durationSec: 300, maxExtendSec: 120 },
        { id: "probe__try", plugin: "probe", title: "Try", language: "en-US", durationSec: 60, maxExtendSec: 0 },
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

  it("logs a call whose client just left, and takes the next one", async () => {
    const call = await dial();
    call.send({ type: "start", mode: "call__talk" });
    const started = (await call.see("started", (f) => f.type === "started")) as any;
    call.ws.close();
    const ended = await until("call_ended", async () =>
      (await eventLog()).find((e) => e.type === "call_ended" && e.data.callId === started.callId),
    );
    expect(ended.data.reason).toBe("dropped");
    const next = await dial();
    next.send({ type: "start", mode: "call__talk" });
    await next.see("started", (f) => f.type === "started");
    next.send({ type: "end" });
    await until("the socket to close", () => next.got.closeCode === 1000);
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
