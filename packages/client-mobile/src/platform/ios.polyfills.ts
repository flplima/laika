// Polyfills for the native iOS JavaScriptCore engine, which lacks
// Web API builtins the app's dependencies call:
//
// - TextEncoder / TextDecoder: Effect creates one of each at MODULE LOAD (its
//   hex and base64 helpers).
// - Promise.allSettled: used when settling pending effects.
// - URLSearchParams / AbortController: used by SSE and HTTP client-core.
//
// Must be the FIRST import of the iOS entry, so it runs before any module
// that pulls in Effect.

// ── TextEncoder / TextDecoder (UTF-8 only, which is all Effect asks of it) ──

class Utf8Encoder {
  readonly encoding = 'utf-8';

  encode(input = ''): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < input.length; i++) {
      let code = input.charCodeAt(i);
      // Join a surrogate pair into one code point; a lone surrogate is U+FFFD.
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i++;
        } else {
          code = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        code = 0xfffd;
      }
      if (code < 0x80) out.push(code);
      else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 63));
      else if (code < 0x10000)
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
      else
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 63),
          0x80 | ((code >> 6) & 63),
          0x80 | (code & 63),
        );
    }
    return new Uint8Array(out);
  }
}

class Utf8Decoder {
  readonly encoding = 'utf-8';

  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return '';
    const bytes =
      input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);
    let out = '';
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i++]!;
      let code: number;
      if (b < 0x80) code = b;
      else if (b >= 0xc0 && b < 0xe0) code = ((b & 31) << 6) | (bytes[i++]! & 63);
      else if (b >= 0xe0 && b < 0xf0)
        code = ((b & 15) << 12) | ((bytes[i++]! & 63) << 6) | (bytes[i++]! & 63);
      else if (b >= 0xf0)
        code =
          ((b & 7) << 18) |
          ((bytes[i++]! & 63) << 12) |
          ((bytes[i++]! & 63) << 6) |
          (bytes[i++]! & 63);
      else code = 0xfffd; // a stray continuation byte
      if (code > 0xffff) {
        code -= 0x10000;
        out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 1023));
      } else {
        out += String.fromCharCode(code);
      }
    }
    return out;
  }
}

const g = globalThis as Record<string, unknown>;
if (typeof g.TextEncoder !== 'function') g.TextEncoder = Utf8Encoder;
if (typeof g.TextDecoder !== 'function') g.TextDecoder = Utf8Decoder;

// ── Promise.allSettled ──────────────────────────────────────────────────────

type Settled<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown };

// A function declaration, not a generic arrow: some TSX transforms
// parses .ts as TSX, where `<T>(…) =>` reads as a JSX tag.
function allSettled<T>(
  values: Iterable<T | PromiseLike<T>>,
): Promise<Settled<Awaited<T>>[]> {
  return Promise.all(
    Array.from(values, (v) =>
      Promise.resolve(v).then(
        (value) => ({ status: 'fulfilled' as const, value: value as Awaited<T> }),
        (reason: unknown) => ({ status: 'rejected' as const, reason }),
      ),
    ),
  );
}

if (typeof (Promise as { allSettled?: unknown }).allSettled !== 'function') {
  (Promise as unknown as { allSettled: unknown }).allSettled = allSettled;
}

// ── URLSearchParams & AbortController (missing in bare JavaScriptCore) ──────

class SimpleURLSearchParams {
  private entries: Array<[string, string]> = [];

  constructor(init?: string | Record<string, string>) {
    if (typeof init === 'string') {
      const s = init.startsWith('?') ? init.slice(1) : init;
      for (const part of s.split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        if (eq === -1) {
          this.entries.push([decodeURIComponent(part), '']);
        } else {
          this.entries.push([
            decodeURIComponent(part.slice(0, eq)),
            decodeURIComponent(part.slice(eq + 1)),
          ]);
        }
      }
    } else if (init && typeof init === 'object') {
      for (const [k, v] of Object.entries(init)) {
        this.entries.push([k, String(v)]);
      }
    }
  }

  set(key: string, value: string): void {
    const k = String(key);
    const v = String(value);
    let replaced = false;
    this.entries = this.entries.filter(([ek], idx) => {
      if (ek === k) {
        if (!replaced) {
          this.entries[idx] = [k, v];
          replaced = true;
          return true;
        }
        return false;
      }
      return true;
    });
    if (!replaced) {
      this.entries.push([k, v]);
    }
  }

  append(key: string, value: string): void {
    this.entries.push([String(key), String(value)]);
  }

  get(key: string): string | null {
    const found = this.entries.find(([k]) => k === key);
    return found ? found[1] : null;
  }

  has(key: string): boolean {
    return this.entries.some(([k]) => k === key);
  }

  toString(): string {
    return this.entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  }
}

if (typeof g.URLSearchParams !== 'function') {
  g.URLSearchParams = SimpleURLSearchParams;
}

class SimpleAbortSignal {
  aborted = false;
  private listeners = new Set<() => void>();
  addEventListener(type: string, fn: () => void): void {
    if (type === 'abort') this.listeners.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    if (type === 'abort') this.listeners.delete(fn);
  }
  _trigger(): void {
    if (this.aborted) return;
    this.aborted = true;
    for (const fn of Array.from(this.listeners)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }
}

class SimpleAbortController {
  readonly signal = new SimpleAbortSignal();
  abort(): void {
    this.signal._trigger();
  }
}

if (typeof g.AbortController !== 'function') {
  g.AbortController = SimpleAbortController;
}

export {};
