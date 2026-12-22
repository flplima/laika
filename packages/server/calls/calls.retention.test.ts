import { Effect, Layer } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { Assets } from "../core/assets.service";
import { EventLog } from "../events/events.log";
import { tmpDir } from "../tests/state-harness";
import { TestConfigLayer } from "../tests/test-runtime";
import { CallRetention } from "./calls.retention.service";
import { DAY_MS, expiredTranscripts, keptUntil, parseRetentionDays } from "./calls.retention";

const NOW = 100 * DAY_MS;
const ended = (ageDays: number, data: Record<string, unknown>) => ({
  type: "call_ended",
  timestamp: NOW - ageDays * DAY_MS,
  data,
});

describe("parseRetentionDays", () => {
  it("keeps forever unless it is a positive integer", () => {
    for (const raw of [undefined, "", "  ", "0", "-3", "abc", "1.5", "7d", "1e3"]) {
      expect(parseRetentionDays(raw)).toBeNull();
    }
    expect(parseRetentionDays("30")).toBe(30);
    expect(parseRetentionDays(" 7 ")).toBe(7);
  });
  it("dates the deadline from the end of the call", () => {
    expect(keptUntil(1000, null)).toBeNull();
    expect(keptUntil(1000, 2)).toBe(1000 + 2 * DAY_MS);
  });
});

describe("expiredTranscripts", () => {
  const events = [
    ended(40, { transcriptAssetId: "old.json" }),
    ended(5, { transcriptAssetId: "young.json" }),
    ended(40, { callId: "silent" }),
    { type: "message_created", timestamp: 0, data: { transcriptAssetId: "not-a-call.json" } },
  ];
  it("names only old call transcripts", () => {
    expect(expiredTranscripts(events, NOW, 30)).toEqual(["old.json"]);
  });
  it("names nothing when retention is off", () => {
    expect(expiredTranscripts(events, NOW, null)).toEqual([]);
  });
});

describe("the sweep", () => {
  const setup = (days: string) => {
    const dir = tmpDir("retention");
    const config = { ASSETS_DIR: dir, EVENTS_DB_PATH: path.join(dir, "events.sqlite"), CALL_TRANSCRIPT_DAYS: days };
    const layer = CallRetention.Default.pipe(
      Layer.provideMerge(Assets.Default),
      Layer.provideMerge(EventLog.Default),
      Layer.provide(TestConfigLayer(config)),
    );
    return { dir, layer };
  };
  const put = (dir: string, name: string) => fs.writeFileSync(path.join(dir, name), "{}");

  const run = async (days: string) => {
    const { dir, layer } = setup(days);
    for (const f of ["old.json", "young.json", "unrelated.png"]) put(dir, f);
    const removed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const log = yield* EventLog;
          const emit = (id: string, ageDays: number, data: unknown) =>
            log.append({
              id,
              type: "call_ended",
              causationId: null,
              timestamp: Date.now() - ageDays * DAY_MS,
              source: "server",
              data,
            } as never);
          yield* emit("0001", 40, { transcriptAssetId: "old.json" });
          yield* emit("0002", 2, { transcriptAssetId: "young.json" });
          yield* emit("0003", 40, { callId: "silent" });
          const retention = yield* CallRetention;
          const first = yield* retention.sweep;
          const again = yield* retention.sweep;
          const asset = yield* Assets;
          const read = yield* asset.read("old.json");
          return { first, again, read };
        }),
      ).pipe(Effect.provide(layer)),
    );
    return { dir, removed };
  };

  it("removes old transcripts only, once, and they stay gone", async () => {
    const { dir, removed } = await run("30");
    expect(removed.first).toBe(1);
    expect(removed.again).toBe(0);
    expect(removed.read).toBeNull();
    expect(fs.existsSync(path.join(dir, "old.json"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "young.json"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "unrelated.png"))).toBe(true);
  });

  it("removes nothing when the variable is unset", async () => {
    const { dir, removed } = await run("");
    expect(removed.first).toBe(0);
    expect(fs.existsSync(path.join(dir, "old.json"))).toBe(true);
  });
});
