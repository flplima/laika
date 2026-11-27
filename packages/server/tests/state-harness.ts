/**
 * Shared helpers for the replicated-state tests (storage, memory, push): a
 * throwaway directory, a replicated event from another node, and ids with a
 * chosen order.
 */
import { Effect, Layer, type Scope } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventLog } from "../events/events.log";
import { Events, type ServerEvent } from "../events/events.service";
import { TestConfigLayer } from "./test-runtime";

export const tmpDir = (label: string): string =>
  fs.mkdtempSync(path.join(os.tmpdir(), `laika-${label}-`));

/** The event bus on a log in `dir`, as `node-a`. */
export const busLayer = (dir: string, extra: Record<string, string> = {}) => {
  const config = TestConfigLayer({
    EVENTS_DB_PATH: path.join(dir, "events.sqlite"),
    SKILLS_DB_PATH: path.join(dir, "skills.sqlite"),
    MEMORY_DB_PATH: path.join(dir, "memory.sqlite"),
    LAIKA_NODE: "node-a",
    LAIKA_PEERS: "",
    ...extra,
  });
  return Events.Default.pipe(
    Layer.provideMerge(EventLog.Default),
    Layer.provideMerge(config),
  );
};

/** Run `effect` with `service` built on top of the bus in `dir`. */
export const runWith = <A, E, S>(
  dir: string,
  service: Layer.Layer<S, unknown, Events | EventLog>,
  effect: Effect.Effect<A, E, S | Events | EventLog | Scope.Scope>,
  extra: Record<string, string> = {},
): Promise<A> => {
  const bus = busLayer(dir, extra);
  return Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(service.pipe(Layer.provideMerge(bus))),
    ) as Effect.Effect<A, unknown, never>,
  );
};

/**
 * A UUIDv7 at `ms` (epoch millis), with `n` in the random part so several
 * ids at the same ms still sort.
 */
export const idAt = (ms: number, n = 0): string => {
  const hex = ms.toString(16).padStart(12, "0");
  const tail = n.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
};

/** An event as a peer (`node-b`) would replicate it. */
export const fromPeer = <D>(
  id: string,
  type: string,
  data: D,
): ServerEvent<D> & { origin: string } => ({
  id,
  type,
  causationId: null,
  timestamp: Date.now(),
  source: "server",
  data,
  origin: "node-b",
});

/** Let the live projection fibers catch up. */
export const settle = Effect.sleep("40 millis");
