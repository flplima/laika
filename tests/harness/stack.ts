import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Boots the REAL stack for the e2e suite, on throwaway ports and a throwaway
 * database, and tears it down again.
 *
 *   core    `tsx main.ts` — serves /api AND @laika/client-web through in-process Vite
 *           middleware
 *
 * What is NOT real, and is the only thing that isn't:
 *
 *   · the AI. `AI_PROVIDER=fake` answers offline from the prompt (see
 *     packages/server/core/language-model.fake.ts). Every other layer — ingest, the event
 *     log, the classifier, skill dispatch, the thinking status, SSE — is the
 *     real one. Vendor keys are also blanked in the child env so an accidental
 *     call would fail loudly rather than quietly bill someone.
 *   · the storage. Four fresh SQLite files in a temp dir, deleted on teardown,
 *     so a run can neither read nor corrupt the developer's own chat history.
 */

export const REPO_ROOT = path.resolve(__dirname, "../..");

/**
 * Multiplier for every wait in this suite, from `E2E_TIMEOUT_SCALE`.
 *
 * A developer machine is not a quiet CI box. This suite has been watched to
 * take twenty times longer than usual on a laptop that was also running a DAW,
 * and every failure in that state is a timeout that says nothing about the
 * code. Rather than bake in numbers big enough for the worst case — which would
 * make a genuine hang take an hour to report — the numbers are honest and the
 * knob is there for when the machine isn't.
 */
export const TIMEOUT_SCALE = Number(process.env.E2E_TIMEOUT_SCALE ?? 1) || 1;
export const scaled = (ms: number): number => Math.round(ms * TIMEOUT_SCALE);

export interface Stack {
  /** Origin everything is served from — api and web. */
  readonly baseUrl: string;
  readonly storageDir: string;
  stop(): Promise<void>;
}

/** Ask the OS for a port nothing is listening on. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll a URL until it answers 200 with at least `minBytes` of body.
 */
const waitFor200 = async (
  url: string,
  { timeoutMs, minBytes = 1 }: { timeoutMs: number; minBytes?: number },
): Promise<void> => {
  const deadline = Date.now() + scaled(timeoutMs);
  let last = "never answered";
  while (Date.now() < deadline) {
    try {
      // Per-request timeout, or the deadline above is a lie: a `fetch` with no
      // signal can hang indefinitely against a socket that accepted the
      // connection and then went quiet, and the loop never comes back round to
      // check the clock.
      const res = await fetch(url, {
        signal: AbortSignal.timeout(scaled(30_000)),
      });

      // Trust content-length when it's there and big enough.
      const declared = Number(res.headers.get("content-length") ?? NaN);
      if (res.ok && Number.isFinite(declared) && declared >= minBytes) {
        await res.body?.cancel();
        return;
      }

      const body = await res.arrayBuffer();
      if (res.ok && body.byteLength >= minBytes) return;
      last = `HTTP ${res.status}, ${body.byteLength}B`;
    } catch (err) {
      last = (err as Error).message;
    }
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${url} (last: ${last})`);
};

/** SIGTERM, then SIGKILL the whole process group if it doesn't go. */
const kill = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  // Negative pid = the process GROUP. tsx spawns children that outlive a plain kill(pid).
  try {
    process.kill(-child.pid!, "SIGTERM");
  } catch {
    /* already gone */
  }
  const wentQuietly = await Promise.race([
    done.then(() => true),
    sleep(5000).then(() => false),
  ]);
  if (!wentQuietly) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
};

export interface StartOptions {
  /** Extra env for the core process, e.g. to pin the fake AI's reply. */
  coreEnv?: Record<string, string>;
  /** Tail child stdout/stderr to this process. Handy when a boot fails. */
  verbose?: boolean;
}

export async function startStack(options: StartOptions = {}): Promise<Stack> {
  const { verbose = !!process.env.E2E_VERBOSE } = options;

  const port = await freePort();
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "laika-e2e-"));
  // The suite's own plugin (a greeting and the `selftest` command) loads as a
  // user plugin, from the throwaway config folder below.
  fs.cpSync(
    path.join(__dirname, "..", "fixtures", "test-greet"),
    path.join(storageDir, "config", "laika", "test-greet"),
    { recursive: true },
  );
  const children: ChildProcess[] = [];

  // Last lines of each child's output, kept so a boot failure can say what the
  // process actually printed. Without it every failure looks the same ("timed
  // out waiting for /api/health") whether core crashed on a bad env var, never
  // spawned at all, or was simply slow.
  const tails = new Map<string, string[]>();
  const TAIL_LINES = 40;

  // Output is drained unconditionally, whether or not anyone is reading it: a
  // full pipe blocks the writer, and a core that is blocked on a log line never
  // gets as far as binding its port. The echo is guarded too, so a closed
  // stdout (piping this suite into `head`, say) can't take the run down with an
  // EPIPE.
  const record = (name: string, chunk: Buffer) => {
    const tail = tails.get(name)!;
    for (const line of chunk.toString().split("\n")) {
      if (line.trim()) tail.push(line);
    }
    if (tail.length > TAIL_LINES) tail.splice(0, tail.length - TAIL_LINES);
    if (!verbose) return;
    try {
      process.stdout.write(`[${name}] ${chunk.toString()}`);
    } catch {
      /* nobody is listening; the children must still be drained */
    }
  };

  const spawnChild = (
    name: string,
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
  ): ChildProcess => {
    tails.set(name, []);
    const child = spawn(command, args, {
      cwd,
      // Own process group, so teardown can take the grandchildren with it.
      detached: true,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (c: Buffer) => record(name, c));
    child.stderr?.on("data", (c: Buffer) => record(name, c));
    // A child that never spawns (bad command, bad cwd) otherwise surfaces only
    // as a timeout much later, and an unhandled 'error' would crash the runner.
    child.on("error", (err) =>
      record(name, Buffer.from(`spawn error: ${err}`)),
    );
    child.on("exit", (code, signal) =>
      record(name, Buffer.from(`exited (code=${code}, signal=${signal})`)),
    );
    children.push(child);
    return child;
  };

  /** Everything the children said, for a failure message worth reading. */
  const diagnostics = (): string =>
    [...tails.entries()]
      .map(
        ([name, lines]) =>
          `\n──── ${name} (last ${lines.length} lines) ────\n${
            lines.join("\n") || "(no output at all)"
          }`,
      )
      .join("\n");

  const stop = async (): Promise<void> => {
    await Promise.all(children.map(kill));
    fs.rmSync(storageDir, { recursive: true, force: true });
  };

  try {
    // The hoisted `tsx` binary directly, not `npx tsx`: npx can decide it needs
    // to install something and then block forever on a confirmation prompt it
    // can never receive (stdin is /dev/null here), which looks exactly like a
    // server that is slow to boot. This is the same runner `npm start` uses,
    // one wrapper process less.
    const tsx = path.join(REPO_ROOT, "node_modules/.bin/tsx");
    spawnChild(
      "core",
      tsx,
      ["core.main.ts"],
      path.join(REPO_ROOT, "packages/server"),
      {
        PORT: String(port),
        NODE_ENV: "development",
        PUBLIC_URL: `http://localhost:${port}`,

        // ── No vendor calls. ──────────────────────────────────────────────────
        // `fake` is what makes this suite free to run. The blanked keys are the
        // belt to its braces: main.ts loads the repo's .env, and dotenv does not
        // overwrite a variable that is already set — including one set to "" —
        // so the developer's real keys cannot leak into a test run.
        AI_PROVIDER: "fake",
        OPENAI_API_KEY: "",
        GOOGLE_GENERATIVE_AI_API_KEY: "",
        ANTHROPIC_API_KEY: "",

        // ── The repo's plugins and the suite's, and no other server. ──────────
        // Your own plugins and skills (~/.config/laika) are not part of what
        // this suite tests, and one of them failing to load must not fail it.
        XDG_CONFIG_HOME: path.join(storageDir, "config"),
        PLUGIN_RELOAD: "false",
        LAIKA_NODE: "e2e",
        LAIKA_PEERS: "",
        LAIKA_SERVERS: "",

        // Throwaway storage. All four are separate databases in core.
        EVENTS_DB_PATH: path.join(storageDir, "events.sqlite"),
        DB_PATH: path.join(storageDir, "messages.db"),
        SKILLS_DB_PATH: path.join(storageDir, "skills.sqlite"),
        MEMORY_DB_PATH: path.join(storageDir, "memory.sqlite"),

        ...options.coreEnv,
      },
    );

    const baseUrl = `http://localhost:${port}`;

    await waitFor200(`${baseUrl}/api/health`, {
      timeoutMs: 120_000,
      minBytes: 10,
    });
    // The web client is served by core itself, through in-process Vite.
    await waitFor200(`${baseUrl}/`, { timeoutMs: 60_000, minBytes: 200 });

    return { baseUrl, storageDir, stop };
  } catch (err) {
    const detail = `${(err as Error).message}\n${diagnostics()}`;
    await stop();
    throw new Error(`Failed to boot the Laika stack: ${detail}`);
  }
}
