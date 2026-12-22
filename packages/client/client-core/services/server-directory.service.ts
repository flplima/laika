/**
 * Which Laika server the client talks to, as an Effect service.
 *
 * A client holds an ordered list of API bases (priority order, at most
 * {@link MAX_SERVERS}; more are ignored) and uses the highest-priority one
 * that answers `GET <base>/health`, not the fastest. While it is on a
 * lower-priority server it probes the better ones every
 * {@link RECHECK_INTERVAL} and moves back as soon as one answers. The app
 * machine also asks it to choose again when the connection drops and when
 * the app comes back to the foreground (`chooseServer`).
 *
 * With one server in the list nothing probes and nothing changes: the
 * client behaves exactly as it did before there was a list.
 *
 * Platform-agnostic: the web, iOS and macOS clients build one with
 * {@link makeServerDirectory} and read `snapshot()` from their synchronous
 * `ServerEventsDeps.apiBaseUrl` getter. Every probe, timer and fetch lives
 * here, in Effect.
 */

import { Context, Effect, Layer, Option, Queue, Stream } from "effect";

/** At most this many servers are used; the rest of a list is ignored. */
export const MAX_SERVERS = 3;
/** A server that has not answered `/health` by then is down. */
export const PROBE_TIMEOUT = "1500 millis";
/** How often a client on a lower-priority server looks for a better one. */
export const RECHECK_INTERVAL = "30 seconds";

/** The server the client uses now. */
export interface ServerChoice {
  /** Its API base, `https://laika-a.example.ts.net/api` (or `/api`). */
  readonly baseUrl: string;
  /** Its `node` name from `/health`, once known. */
  readonly node: string | null;
  /** Its `capabilities` from `/health`, once known. */
  readonly capabilities: ReadonlyArray<string>;
  /** The list holds more than one server (the chat then names the node). */
  readonly multiple: boolean;
}

/** A change of choice, as the app machine's `SERVER_CHANGED` carries it. */
export interface ServerChange extends ServerChoice {
  /** The client now talks to a different server: reconnect. */
  readonly moved: boolean;
}

/** What `/health` told us about a server. */
interface ServerHealth {
  readonly node: string | null;
  readonly capabilities: ReadonlyArray<string>;
}

/** The part of `fetch` the directory uses, so a test can pass a fake. */
export type DirectoryFetch = (
  url: string,
  init?: { readonly signal?: AbortSignal },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
}>;

export interface ServerDirectoryOptions {
  /** API bases in priority order (`<origin>/api`). The first is the start. */
  readonly servers: ReadonlyArray<string>;
  /**
   * Ask the first server for the others (`GET <base>/servers`) before
   * choosing, and adopt the answer when it names two or more. The web client
   * does: it is served by one of them.
   */
  readonly discover?: boolean;
  /**
   * With `discover`: ask the given servers in turn until one answers (not
   * only the first), and keep them after the discovered ones as the
   * fallback. The native apps do: their build-time list is where they start.
   */
  readonly keepGiven?: boolean;
  readonly fetch?: DirectoryFetch;
  /** Told of every change of the list (iOS shares it with Swift). */
  readonly onServers?: (servers: ReadonlyArray<string>) => void;
  /**
   * Told of every change of choice, for a platform that shares it with code
   * outside the app machine (iOS: the Swift side reads it from the KV store).
   */
  readonly onChange?: (choice: ServerChoice) => void;
}

const defaultFetch: DirectoryFetch = (url, init) =>
  fetch(url, init?.signal ? { signal: init.signal } : undefined);

const trimSlash = (s: string): string => s.replace(/\/+$/, "");

/** An origin from `/api/servers` as an API base. */
export const originToApiBase = (origin: string): string =>
  /\/api$/.test(trimSlash(origin))
    ? trimSlash(origin)
    : `${trimSlash(origin)}/api`;

const parseHealth = (body: unknown): ServerHealth => {
  const b = (body ?? {}) as { node?: unknown; capabilities?: unknown };
  return {
    node: typeof b.node === "string" && b.node.length > 0 ? b.node : null,
    capabilities: Array.isArray(b.capabilities)
      ? b.capabilities.filter((c): c is string => typeof c === "string")
      : [],
  };
};

export class ServerDirectory extends Context.Service<
  ServerDirectory,
  {
    /**
     * The current choice, read synchronously (for the platforms' sync
     * `apiBaseUrl` getter). Effects should prefer `current`.
     */
    readonly snapshot: () => ServerChoice;
    readonly current: Effect.Effect<ServerChoice>;
    /** The list in use, in priority order. */
    readonly servers: () => ReadonlyArray<string>;
    /** Replace the list (trimmed to {@link MAX_SERVERS}); keeps the current choice. */
    readonly setServers: (
      servers: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /**
     * Probe every server and use the highest-priority one that answers; none
     * answers → keep the current one. A no-op with one server.
     */
    readonly choose: Effect.Effect<ServerChoice>;
    /**
     * Every change of choice, while subscribed. Subscribing also runs the
     * directory: discovery, the first choice and the fail-back loop.
     */
    readonly watch: Stream.Stream<ServerChange>;
  }
>()("@laika/client/ServerDirectory") {
  static layer(
    directory: ServerDirectory["Service"],
  ): Layer.Layer<ServerDirectory> {
    return Layer.succeed(ServerDirectory, directory);
  }
}

/** Build a directory. Synchronous and side-effect free until it is run. */
export const makeServerDirectory = (
  options: ServerDirectoryOptions,
): ServerDirectory["Service"] => {
  const doFetch = options.fetch ?? defaultFetch;
  let servers: ReadonlyArray<string> = options.servers
    .map(trimSlash)
    .filter((s) => s.length > 0)
    .slice(0, MAX_SERVERS);
  if (servers.length === 0) servers = ["/api"];

  let current: ServerChoice = {
    baseUrl: servers[0]!,
    node: null,
    capabilities: [],
    multiple: servers.length > 1,
  };
  /** Where `current` sits in `servers` (servers.length = not in it). */
  let rank = 0;
  /** The base the client started on, kept when another base reaches the same node. */
  const home = { baseUrl: current.baseUrl, node: null as string | null };
  const listeners = new Set<(change: ServerChange) => void>();

  const update = (next: ServerChoice, nextRank: number): void => {
    rank = nextRank;
    const moved = next.baseUrl !== current.baseUrl;
    const changed =
      moved ||
      next.node !== current.node ||
      next.multiple !== current.multiple ||
      next.capabilities.join() !== current.capabilities.join();
    current = next;
    if (!changed) return;
    options.onChange?.(next);
    for (const listener of listeners) listener({ ...next, moved });
  };

  const probe = (base: string): Effect.Effect<Option.Option<ServerHealth>> =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await doFetch(`${base}/health`, { signal });
        if (!res.ok) throw new Error(`health ${res.status}`);
        return parseHealth(await res.json());
      },
      catch: (e) => e,
    }).pipe(
      Effect.timeoutOption(PROBE_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<ServerHealth>()),
    );

  /** Probe `servers[0..limit)` and move to the best that answers. */
  const probeAbove = (limit: number): Effect.Effect<ServerChoice> =>
    Effect.suspend(() => {
      const list = servers;
      if (list.length <= 1) return Effect.succeed(current);
      const candidates = list.slice(0, Math.min(limit, list.length));
      if (candidates.length === 0) return Effect.succeed(current);
      return Effect.forEach(candidates, probe, {
        concurrency: "unbounded",
      }).pipe(
        Effect.map((results) => {
          // The list may have changed while probing: only act on the one we probed.
          if (list !== servers) return current;
          const best = results.findIndex(Option.isSome);
          if (best < 0) return current;
          const health = (results[best] as Option.Some<ServerHealth>).value;
          const sameAsHome = health.node !== null && health.node === home.node;
          const baseUrl = sameAsHome ? home.baseUrl : list[best]!;
          update(
            {
              baseUrl,
              node: health.node,
              capabilities: health.capabilities,
              multiple: true,
            },
            best,
          );
          return current;
        }),
      );
    });

  const choose = probeAbove(MAX_SERVERS);
  /** Only the servers ranked above the current one. */
  const failBack = Effect.suspend(() => probeAbove(rank));

  const setServers = (next: ReadonlyArray<string>): Effect.Effect<void> =>
    Effect.sync(() => {
      const list = next
        .map(trimSlash)
        .filter((s) => s.length > 0)
        .slice(0, MAX_SERVERS);
      if (list.length === 0) return;
      const same = list.join() === servers.join();
      servers = list;
      if (!same) options.onServers?.(list);
      const index = list.indexOf(current.baseUrl);
      update(
        { ...current, multiple: list.length > 1 },
        index >= 0 ? index : list.length,
      );
    });

  /** The servers given, as the start and (with `keepGiven`) the fallback. */
  const given = servers;

  /** `GET <base>/servers`: the other servers, when it names two or more. */
  const askServers = (
    base: string,
  ): Effect.Effect<Option.Option<{ node: string | null; origins: string[] }>> =>
    Effect.tryPromise({
      try: async (signal) => {
        const res = await doFetch(`${base}/servers`, { signal });
        if (!res.ok) throw new Error(`servers ${res.status}`);
        return (await res.json()) as { node?: unknown; servers?: unknown };
      },
      catch: (e) => e,
    }).pipe(
      Effect.timeoutOption(PROBE_TIMEOUT),
      Effect.map((answer) => {
        if (Option.isNone(answer)) return Option.none();
        const { node, servers: list } = answer.value;
        if (!Array.isArray(list)) return Option.none();
        const origins = list.filter((s): s is string => typeof s === "string");
        if (origins.length < 2) return Option.none();
        return Option.some({
          node: typeof node === "string" && node.length > 0 ? node : null,
          origins,
        });
      }),
      Effect.orElseSucceed(() => Option.none()),
    );

  /**
   * Ask the first server (with `keepGiven`, each given one in turn) for the
   * others, and adopt the answer when it names two or more.
   */
  const discover: Effect.Effect<void> = Effect.gen(function* () {
    const asked = options.keepGiven ? given : given.slice(0, 1);
    for (let i = 0; i < asked.length; i++) {
      const answer = yield* askServers(asked[i]!);
      if (Option.isNone(answer)) continue;
      const { node, origins } = answer.value;
      // Only the first given server is home: its node keeps its own base.
      if (i === 0 && node !== null) {
        home.node = node;
        current = { ...current, node };
      }
      const found = origins.map(originToApiBase).map(trimSlash);
      const kept = options.keepGiven
        ? given.filter((b) => !found.includes(b))
        : [];
      yield* setServers([...found, ...kept]);
      return;
    }
  });

  const loop: Effect.Effect<void> = (
    options.discover ? discover : Effect.void
  ).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (servers.length <= 1) return Effect.void;
        return choose.pipe(
          Effect.andThen(
            Effect.forever(
              Effect.sleep(RECHECK_INTERVAL).pipe(Effect.andThen(failBack)),
            ),
          ),
        );
      }),
    ),
  );

  return {
    snapshot: () => current,
    current: Effect.sync(() => current),
    servers: () => servers,
    setServers,
    choose,
    watch: Stream.callback<ServerChange>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (change: ServerChange) => {
            Queue.offerUnsafe(queue, change);
          };
          listeners.add(listener);
          return listener;
        }),
        (listener) => Effect.sync(() => listeners.delete(listener)),
      ).pipe(Effect.andThen(Effect.forkScoped(loop))),
    ),
  };
};
