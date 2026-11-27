import { uuidv7 } from "@laika/shared/uuid-v7";

/**
 * Talking to a running Laika api the way a client does — the same POST body and
 * the same SSE frames `packages/client/client-core/server-events.ts` produces
 * and parses. Deliberately NOT importing that class: a test that drove the
 * client would be checking the client against itself, and would go green if
 * both ends of the protocol drifted together.
 */

export interface WireEvent {
  id: string;
  type: string;
  causationId: string | null;
  timestamp: number;
  source: string;
  data: Record<string, unknown>;
}

/** Build the wire event a client sends when the user submits a message. */
export const userMessage = (content: string): WireEvent => ({
  id: uuidv7(),
  type: "MessageCreatedEvent",
  causationId: null,
  timestamp: Date.now(),
  source: "client",
  data: { content, role: "user", type: "text" },
});

/** POST one event. Returns the ingest summary the api answers with. */
export const postEvent = async (
  baseUrl: string,
  event: WireEvent,
): Promise<{ accepted?: Array<{ id: string; isNew: boolean }> }> => {
  const res = await fetch(`${baseUrl}/api/events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(event),
  });
  if (res.status !== 202) {
    throw new Error(`POST /api/events → ${res.status} ${await res.text()}`);
  }
  return res.json() as Promise<{
    accepted?: Array<{ id: string; isNew: boolean }>;
  }>;
};

export interface SseFrame {
  name: string;
  data: unknown;
}

/**
 * Open the SSE stream and resolve as soon as `done` accepts one of the frames.
 *
 * The stream is aborted on the way out, which matters: the api holds a scoped
 * subscription per connection, and a suite that leaked one per test would keep
 * the server fanning out to dead sockets for the rest of the run.
 */
export const awaitFrame = async (
  baseUrl: string,
  opts: {
    since?: string;
    clientId?: string;
    timeoutMs?: number;
    done: (frame: SseFrame) => boolean;
  },
): Promise<SseFrame> => {
  const params = new URLSearchParams();
  if (opts.since) params.set("since", opts.since);
  params.set("clientId", opts.clientId ?? `e2e_${uuidv7()}`);

  const abort = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const seen: SseFrame[] = [];

  try {
    const res = await fetch(`${baseUrl}/api/events?${params}`, {
      headers: { Accept: "text/event-stream" },
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`GET /api/events → ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let idx: number;
      // Frames are separated by a blank line, same as the client's parser.
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);

        let name = "message";
        let data = "";
        for (const line of raw.split("\n")) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data += line.slice(5).trim();
        }
        if (!data) continue;

        const frame: SseFrame = { name, data: JSON.parse(data) };
        seen.push(frame);
        if (opts.done(frame)) return frame;
      }
    }
    throw new Error(
      `SSE stream ended before a matching frame. Saw:\n${JSON.stringify(seen, null, 2)}`,
    );
  } catch (err) {
    if (abort.signal.aborted) {
      throw new Error(
        `No matching SSE frame within ${timeoutMs}ms. Saw:\n${JSON.stringify(seen, null, 2)}`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
};

/** True for a server-authored assistant message on the wire. */
export const isAssistantMessage = (frame: SseFrame): boolean => {
  if (frame.name !== "event") return false;
  const event = frame.data as WireEvent;
  return (
    event.type === "MessageCreatedEvent" &&
    (event.data as { role?: string })?.role === "assistant"
  );
};

export const frameContent = (frame: SseFrame): string =>
  String((frame.data as WireEvent).data?.content ?? "");
