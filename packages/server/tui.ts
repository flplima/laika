/**
 * Minimal terminal chat against the local Laika api.
 *
 *   - POST /api/events to send a MessageCreatedEvent (role: "user")
 *   - GET  /api/events?since=<uuidv7-at-boot> to live-tail everything from
 *     "now" forwards (skips historical catch-up entirely)
 *
 * No deps: plain Node `fetch`, `readline`, and a hand-rolled SSE parser.
 *
 * Start it from the repo root with `npm run tui` (or directly with
 * `npx tsx api/tui.ts`). `LAIKA_URL` overrides the server base URL; defaults
 * to `http://localhost:${PORT ?? 3000}`.
 */
import * as readline from "node:readline";
import { uuidv7 } from "@laika/shared/uuid-v7";

const BASE =
  process.env.LAIKA_URL ?? `http://localhost:${process.env.PORT ?? "3000"}`;

const PROMPT = "> ";

const COLOR = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

interface WireEvent {
  id: string;
  type: string;
  timestamp: number;
  causationId: string | null;
  source: "client" | "server";
  data: {
    content?: string;
    role?: "user" | "assistant" | "system";
    type?: string;
    metadata?: unknown;
  };
}

const fmtTime = (ms: number): string =>
  new Date(ms).toLocaleTimeString("en-US", { hour12: false });

const fmtRole = (role: string | undefined): string => {
  switch (role) {
    case "assistant":
      return `${COLOR.cyan}assistant${COLOR.reset}`;
    case "user":
      return `${COLOR.green}you${COLOR.reset}`;
    case "system":
      return `${COLOR.dim}system${COLOR.reset}`;
    default:
      return `${COLOR.magenta}${role ?? "?"}${COLOR.reset}`;
  }
};

const fmtMessage = (evt: WireEvent): string => {
  const role = fmtRole(evt.data.role);
  const ts = `${COLOR.dim}[${fmtTime(evt.timestamp)}]${COLOR.reset}`;
  const content = evt.data.content ?? "";
  return `${ts} ${role}: ${content}`;
};

const sendMessage = async (content: string): Promise<void> => {
  const event: WireEvent = {
    id: uuidv7(),
    type: "MessageCreatedEvent",
    timestamp: Date.now(),
    causationId: null,
    source: "client",
    data: { content, role: "user", type: "text", metadata: null },
  };
  const res = await fetch(`${BASE}/api/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(event),
  });
  if (!res.ok) {
    throw new Error(`POST /api/events → ${res.status} ${res.statusText}`);
  }
};

const subscribe = async function* (
  since: string,
): AsyncGenerator<WireEvent, void, void> {
  const res = await fetch(
    `${BASE}/api/events?since=${encodeURIComponent(since)}`,
    {
      headers: { accept: "text/event-stream" },
    },
  );
  if (!res.ok || !res.body) {
    throw new Error(`GET /api/events → ${res.status} ${res.statusText}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    // SSE messages are separated by a blank line (\n\n).
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) !== -1) {
      const chunk = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      let name: string | null = null;
      let data = "";
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) name = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (name !== "event" || !data) continue;
      try {
        yield JSON.parse(data) as WireEvent;
      } catch {
        // skip malformed frame
      }
    }
  }
};

const main = (): void => {
  const since = uuidv7();

  process.stdout.write(
    `${COLOR.dim}laika tui — ${BASE} — Ctrl+C to exit${COLOR.reset}\n`,
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: PROMPT,
  });

  // Restore the in-flight input line after printing an async log line.
  // readline.prompt(true) re-draws the prompt but not the buffered input,
  // so we re-emit rl.line manually and snap the cursor back where the user
  // had it. When stdout isn't a TTY (e.g. piped to a file), readline doesn't
  // track a cursor and rl.cursor is undefined — just print the line raw.
  const printAbovePrompt = (text: string): void => {
    if (!process.stdout.isTTY) {
      process.stdout.write(text + "\n");
      return;
    }
    const cursor = typeof rl.cursor === "number" ? rl.cursor : 0;
    const line = rl.line ?? "";
    process.stdout.write("\r\x1b[K");
    process.stdout.write(text + "\n");
    process.stdout.write(PROMPT + line);
    readline.cursorTo(process.stdout, PROMPT.length + cursor);
  };

  rl.prompt();

  // Stream loop runs in the background.
  void (async () => {
    try {
      for await (const event of subscribe(since)) {
        if (event.type === "MessageCreatedEvent") {
          printAbovePrompt(fmtMessage(event));
        }
        // Other event types are silently ignored to keep the chat tidy.
      }
      printAbovePrompt(`${COLOR.yellow}stream closed${COLOR.reset}`);
    } catch (err) {
      printAbovePrompt(
        `${COLOR.red}stream error: ${(err as Error).message}${COLOR.reset}`,
      );
    }
  })();

  rl.on("line", (raw) => {
    const text = raw.trim();
    if (!text) {
      rl.prompt();
      return;
    }
    sendMessage(text).catch((err) => {
      printAbovePrompt(
        `${COLOR.red}send failed: ${(err as Error).message}${COLOR.reset}`,
      );
    });
    rl.prompt();
  });

  rl.on("close", () => {
    process.stdout.write("\n");
    process.exit(0);
  });
};

try {
  main();
} catch (err) {
  process.stderr.write(`${(err as Error).stack ?? String(err)}\n`);
  process.exit(1);
}
