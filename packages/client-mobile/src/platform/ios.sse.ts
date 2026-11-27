// SSE transport for iOS with three strategies, in preference order:
//  1. NativeModules.SSE       — native iOS SSE module (URLSession streaming)
//  2. global EventSource      — standard EventSource when available
//  3. streaming fetch parser  — last resort
// The Laika server frames events as `event: event\ndata: <json>\n\n` and opens
// with a `: connected` comment (invisible to EventSource per the SSE spec).

export interface EventStreamHandle {
  close(): void;
}

export interface EventStreamCallbacks {
  onOpen?: () => void;
  onEvent: (data: string) => void;
  onError?: (error: unknown) => void;
}

interface EventSourceLike {
  onerror: ((ev: unknown) => void) | null;
  close(): void;
  addEventListener(
    type: string,
    listener: (event: { data: string }) => void,
  ): void;
}

type EventSourceCtor = new (url: string) => EventSourceLike;

function resolveEventSource(): EventSourceCtor | undefined {
  const webGlobal = (globalThis as { EventSource?: EventSourceCtor })
    .EventSource;
  return webGlobal;
}

// Strategy 0: a native SSE module (iOS LaikaSSEModule). The iOS JS runtime has
// no EventSource and no streaming fetch, so the native module does URLSession
// streaming and pushes raw chunks over `NativeModules.SSE` listeners; we
// reassemble the SSE frames here (same framing as the fetch path).
interface NativeSSEModule {
  open(streamId: string, url: string): void;
  close(streamId: string): void;
  addListener?(name: string, fn: (...args: unknown[]) => void): void;
  removeListener?(name: string, fn: (...args: unknown[]) => void): void;
}
// Bare global exposed by the iOS JavaScriptCore runtime, same as kv.ts.
declare const NativeModules:
  | { SSE?: NativeSSEModule }
  | undefined;
let sseStreamSeq = 0;

function decodeBase64(b64: string): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  let str = b64.replace(/=+$/, '');
  let output = '';
  if (str.length % 4 === 1) return b64;
  for (let bc = 0, bs = 0, buffer: number, idx = 0; (buffer = str.charCodeAt(idx++)); ) {
    const charIndex = chars.indexOf(String.fromCharCode(buffer));
    if (~charIndex) {
      bs = bc % 4 ? bs * 64 + charIndex : charIndex;
      if (bc++ % 4) {
        output += String.fromCharCode(255 & (bs >> ((-2 * bc) & 6)));
      }
    }
  }
  try {
    return decodeURIComponent(escape(output));
  } catch {
    return output;
  }
}

function openViaNativeModule(
  url: string,
  callbacks: EventStreamCallbacks,
): EventStreamHandle | undefined {
  const mod =
    typeof NativeModules !== 'undefined' ? NativeModules?.SSE : undefined;
  if (!mod || typeof mod.addListener !== 'function') return undefined;

  const streamId = `sse-${Date.now()}-${sseStreamSeq++}`;
  let buffer = '';
  const handler = (...args: unknown[]) => {
    // Params may arrive spread or as a single array, depending on the runtime.
    const p = (
      args.length === 1 && Array.isArray(args[0]) ? args[0] : args
    ) as [string, string, string, string?];
    const [sid, kind, rawPayload, isB64] = p;
    if (sid !== streamId) return;

    let payload = rawPayload ?? '';
    if (kind === 'data' && (isB64 === 'true' || isB64 === '1')) {
      try {
        payload = decodeBase64(rawPayload ?? '');
      } catch {
        payload = rawPayload ?? '';
      }
    }

    if (kind === 'open') {
      callbacks.onOpen?.();
    } else if (kind === 'data') {
      buffer += payload;
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const dataLines = frame
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) callbacks.onEvent(dataLines.join('\n'));
      }
    } else if (kind === 'error' || kind === 'end') {
      callbacks.onError?.(new Error(`SSE ${kind}: ${payload}`));
    }
  };
  mod.addListener('SSE', handler);
  mod.open(streamId, url);
  return {
    close: () => {
      mod.removeListener?.('SSE', handler);
      mod.close(streamId);
    },
  };
}

export function openEventStream(
  url: string,
  callbacks: EventStreamCallbacks,
): EventStreamHandle {
  const native = openViaNativeModule(url, callbacks);
  if (native) return native;
  const EventSourceImpl = resolveEventSource();
  if (EventSourceImpl) {
    const source = new EventSourceImpl(url);
    // Laika frames carry `event: event`, so listen on the named type, not onmessage.
    source.addEventListener('event', (ev) => callbacks.onEvent(ev.data));
    source.addEventListener('open', () => callbacks.onOpen?.());
    source.onerror = (error) => callbacks.onError?.(error);
    return { close: () => source.close() };
  }
  return openStreamingFetch(url, callbacks);
}

// Portable SSE frame parser over streaming fetch — same framing logic as
// web/server-events/server-events.class.ts.
function openStreamingFetch(
  url: string,
  callbacks: EventStreamCallbacks,
): EventStreamHandle {
  let closed = false;
  const controller =
    typeof AbortController !== 'undefined' ? new AbortController() : undefined;

  void (async () => {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'text/event-stream' },
        signal: controller?.signal,
      });
      if (!res.ok || !res.body)
        throw new Error(`SSE fetch failed: ${res.status}`);
      callbacks.onOpen?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const dataLines = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart());
          if (dataLines.length > 0) callbacks.onEvent(dataLines.join('\n'));
        }
      }
      if (!closed) callbacks.onError?.(new Error('SSE stream ended'));
    } catch (error) {
      if (!closed) callbacks.onError?.(error);
    }
  })();

  return {
    close: () => {
      closed = true;
      controller?.abort();
    },
  };
}
