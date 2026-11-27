/**
 * An asset this server does not have is fetched from a peer, cached, and a
 * request from a peer never fans out again.
 */
import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { Assets, safeAssetPath } from "./assets.service";
import { TestConfigLayer } from "../tests/test-runtime";
import { tmpDir } from "../tests/state-harness";

const BYTES = Buffer.from("fake png bytes");

/** A peer that has exactly one asset, and records every request. */
const fakePeer = async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url?.startsWith("/api/assets/known.png")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(BYTES);
    } else {
      res.writeHead(404);
      res.end("Not found");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
};

const runAssets = <A, E>(
  config: Record<string, string>,
  effect: Effect.Effect<A, E, Assets>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Assets.Default.pipe(Layer.provide(TestConfigLayer(config))))),
  );

describe("Assets from peers", () => {
  it("fetches a missing asset from a peer once, then serves it locally", async () => {
    const peer = await fakePeer();
    const dir = tmpDir("assets");
    try {
      const out = await runAssets(
        { ASSETS_DIR: dir, LAIKA_PEERS: `http://127.0.0.1:1,${peer.url}` },
        Effect.gen(function* () {
          const assets = yield* Assets;
          const first = yield* assets.locate("known.png");
          const second = yield* assets.locate("known.png");
          const missing = yield* assets.locate("nobody-has-it.png");
          return { first, second, missing };
        }),
      );
      expect(out.first).toBe(path.join(dir, "known.png"));
      expect(fs.readFileSync(out.first!)).toEqual(BYTES);
      expect(out.second).toBe(out.first);
      expect(out.missing).toBeNull();
      // One fetch for known.png (the second read was local), one miss; each
      // marked as a peer request so the peer does not ask its own peers.
      expect(peer.requests).toEqual([
        "/api/assets/known.png?peer=1",
        "/api/assets/nobody-has-it.png?peer=1",
      ]);
    } finally {
      await peer.close();
    }
  });

  it("a request from a peer reads the disk only", async () => {
    const peer = await fakePeer();
    try {
      const found = await runAssets(
        { ASSETS_DIR: tmpDir("assets"), LAIKA_PEERS: peer.url },
        Effect.gen(function* () {
          return yield* (yield* Assets).locate("known.png", { fromPeers: false });
        }),
      );
      expect(found).toBeNull();
      expect(peer.requests).toEqual([]);
    } finally {
      await peer.close();
    }
  });

  it("never lets a name escape the assets directory", () => {
    const root = "/srv/assets";
    expect(safeAssetPath(root, "..")).toBeNull();
    expect(safeAssetPath(root, ".")).toBeNull();
    expect(safeAssetPath(root, "")).toBeNull();
    expect(safeAssetPath(root, "../../etc/passwd")).toBe("/srv/assets/passwd");
    expect(safeAssetPath(root, "a.png")).toBe("/srv/assets/a.png");
  });
});
