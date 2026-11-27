/**
 * Minimal UUIDv7 generator (RFC 9562 §5.7):
 *   48 bits unix_ts_ms | 4 bits version (7) | 12 bits rand_a |
 *   2 bits variant (10) | 62 bits rand_b
 *
 * Pure-JS so it stays bundleable in any environment (browser, Node, RN).
 * The shared package needs zero npm deps, so we discover the right RNG
 * lazily instead of importing `node:crypto` at module scope (which breaks
 * Vite/browser bundles).
 */
const HEX = "0123456789abcdef";

/**
 * Whether `id` is a well-formed UUIDv7 — version nibble `7`, variant `8..b`.
 *
 * The whole sync protocol leans on UUIDv7 ids being lex-sortable by time (they
 * double as the SSE cursor and the message ordering key). A stray non-v7 id
 * (a UUIDv4, or a hand-made id like `p1-…`) sorts *after* every real `019f…`
 * v7 id and silently breaks catch-up/live-tail delivery, so both the client
 * cursor and the server stream use this guard to reject/ignore such ids.
 */
const UUID_V7_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuidV7 = (id: unknown): id is string =>
  typeof id === "string" && UUID_V7_RE.test(id);

const bytesToHex = (bytes: Uint8Array, start: number, len: number): string => {
  let out = "";
  for (let i = start; i < start + len; i++) {
    const b = bytes[i];
    out += HEX[(b >> 4) & 0xf] + HEX[b & 0xf];
  }
  return out;
};

let nodeRandomFillSync:
  | ((buf: Uint8Array) => Uint8Array)
  | null
  | undefined;

const cryptoFill = (buf: Uint8Array): void => {
  const g = globalThis as { crypto?: { getRandomValues?: (b: Uint8Array) => void } };
  if (g.crypto?.getRandomValues) {
    g.crypto.getRandomValues(buf);
    return;
  }
  if (nodeRandomFillSync === undefined) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      nodeRandomFillSync = require("node:crypto").randomFillSync;
    } catch {
      nodeRandomFillSync = null;
    }
  }
  if (nodeRandomFillSync) {
    nodeRandomFillSync(buf);
    return;
  }
  // Last-ditch: Math.random() — non-cryptographic but functional.
  for (let i = 0; i < buf.length; i++) {
    buf[i] = (Math.random() * 256) & 0xff;
  }
};

let lastMs = 0;
let lastCounter = 0;

export const uuidv7 = (): string => {
  const buf = new Uint8Array(16);
  cryptoFill(buf);

  let ms = Date.now();
  if (ms <= lastMs) {
    // Monotonic guard within the same ms: bump a 12-bit counter in rand_a.
    lastCounter = (lastCounter + 1) & 0xfff;
    ms = lastMs;
  } else {
    lastMs = ms;
    lastCounter = ((buf[6] & 0x0f) << 8) | buf[7];
  }

  // 48 bits unix_ts_ms — bytes 0..5
  buf[0] = (ms / 2 ** 40) & 0xff;
  buf[1] = (ms / 2 ** 32) & 0xff;
  buf[2] = (ms / 2 ** 24) & 0xff;
  buf[3] = (ms / 2 ** 16) & 0xff;
  buf[4] = (ms / 2 ** 8) & 0xff;
  buf[5] = ms & 0xff;

  // version (7) in high 4 bits of byte 6; rand_a (12 bits) lower
  buf[6] = 0x70 | ((lastCounter >> 8) & 0x0f);
  buf[7] = lastCounter & 0xff;

  // variant (10xx_xxxx) in high 2 bits of byte 8
  buf[8] = (buf[8] & 0x3f) | 0x80;

  return (
    bytesToHex(buf, 0, 4) +
    "-" +
    bytesToHex(buf, 4, 2) +
    "-" +
    bytesToHex(buf, 6, 2) +
    "-" +
    bytesToHex(buf, 8, 2) +
    "-" +
    bytesToHex(buf, 10, 6)
  );
};
