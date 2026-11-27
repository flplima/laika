/**
 * Plugin key-value storage replicates through the event log: every write is a
 * StorageChangedEvent, the table is a last-write-wins projection of them.
 */
import { Effect, Stream } from "effect";
import * as path from "node:path";
import { StorageChangedEvent } from "@laika/shared/events";
import { openDb } from "../runtime/runtime.db";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { isSensitiveEvent } from "../events/events.sensitive";
import { SkillStorage } from "./storage.service";
import { fromPeer, idAt, runWith, settle, tmpDir } from "../tests/state-harness";

const storageEvents = Effect.gen(function* () {
  const log = yield* EventLog;
  const all = yield* Stream.runCollect(log.streamAfterSeq(0));
  return Array.from(all).filter((e) => e.type === StorageChangedEvent.type);
});

describe("SkillStorage", () => {
  it("is a sensitive event type", () => {
    expect(isSensitiveEvent(StorageChangedEvent.type)).toBe(true);
  });

  it("reads a local write at once, then records it as an event", async () => {
    const dir = tmpDir("kv");
    const out = await runWith(
      dir,
      SkillStorage.Default,
      Effect.gen(function* () {
        const storage = yield* SkillStorage;
        const kv = storage.forSkill("gmail");
        kv.set("token", { access: "a1" });
        const atOnce = kv.get<{ access: string }>("token");
        const keysAtOnce = kv.keys();
        kv.del("token");
        const deletedAtOnce = kv.get("token");
        kv.set("token", { access: "a2" });
        yield* storage.flushed;
        const evts = yield* storageEvents;
        return { atOnce, keysAtOnce, deletedAtOnce, after: kv.get("token"), evts };
      }),
    );
    expect(out.atOnce).toEqual({ access: "a1" });
    expect(out.keysAtOnce).toEqual(["token"]);
    expect(out.deletedAtOnce).toBeNull();
    expect(out.after).toEqual({ access: "a2" });
    expect(out.evts.map((e) => (e.data as { value: string | null }).value)).toEqual([
      JSON.stringify({ access: "a1" }),
      null,
      JSON.stringify({ access: "a2" }),
    ]);
  });

  it("applies a replicated event, and an older one arriving late loses", async () => {
    const dir = tmpDir("kv");
    const now = Date.now();
    const out = await runWith(
      dir,
      SkillStorage.Default,
      Effect.gen(function* () {
        const storage = yield* SkillStorage;
        const events = yield* Events;
        const kv = storage.forSkill("gmail");
        yield* events.absorb(
          fromPeer(idAt(now, 2), StorageChangedEvent.type, {
            skill: "gmail",
            key: "token",
            value: JSON.stringify("newer"),
          }),
        );
        yield* settle;
        const replicated = kv.get("token");
        yield* events.absorb(
          fromPeer(idAt(now, 1), StorageChangedEvent.type, {
            skill: "gmail",
            key: "token",
            value: JSON.stringify("older"),
          }),
        );
        // A delete, then an older write to the same key: it stays deleted.
        yield* events.absorb(
          fromPeer(idAt(now, 4), StorageChangedEvent.type, {
            skill: "gmail",
            key: "gone",
            value: null,
          }),
        );
        yield* events.absorb(
          fromPeer(idAt(now, 3), StorageChangedEvent.type, {
            skill: "gmail",
            key: "gone",
            value: JSON.stringify("zombie"),
          }),
        );
        yield* settle;
        return { replicated, late: kv.get("token"), gone: kv.get("gone"), keys: kv.keys() };
      }),
    );
    expect(out.replicated).toBe("newer");
    expect(out.late).toBe("newer");
    expect(out.gone).toBeNull();
    expect(out.keys).toEqual(["token"]);
  });

  it("catches up from the log at boot", async () => {
    const dir = tmpDir("kv");
    await runWith(
      dir,
      SkillStorage.Default,
      Effect.gen(function* () {
        const storage = yield* SkillStorage;
        storage.forSkill("notes").set("cursor", 42);
        yield* storage.flushed;
      }),
    );
    // A fresh projection (the table deleted) rebuilds from the log.
    const db = openDb({ filePath: path.join(dir, "skills.sqlite") });
    db.exec("DELETE FROM skill_storage; DELETE FROM skill_storage_meta;");
    db.close();
    const value = await runWith(
      dir,
      SkillStorage.Default,
      Effect.gen(function* () {
        return (yield* SkillStorage).forSkill("notes").get("cursor");
      }),
    );
    expect(value).toBe(42);
  });

  it("backfills rows from before replication once", async () => {
    const dir = tmpDir("kv");
    const db = openDb({ filePath: path.join(dir, "skills.sqlite") });
    db.exec(`
      CREATE TABLE skill_storage (
        skill TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (skill, key)
      );
    `);
    db.prepare("INSERT INTO skill_storage VALUES (?, ?, ?)").run("gmail", "token", '"old"');
    db.prepare("INSERT INTO skill_storage VALUES (?, ?, ?)").run("todo", "list", "[1,2]");
    db.close();

    const boot = () =>
      runWith(
        dir,
        SkillStorage.Default,
        Effect.gen(function* () {
          const storage = yield* SkillStorage;
          const evts = yield* storageEvents;
          return {
            count: evts.length,
            token: storage.forSkill("gmail").get("token"),
            list: storage.forSkill("todo").get("list"),
          };
        }),
      );
    const first = await boot();
    const second = await boot();
    expect(first).toEqual({ count: 2, token: "old", list: [1, 2] });
    expect(second.count).toBe(2);
  });
});
