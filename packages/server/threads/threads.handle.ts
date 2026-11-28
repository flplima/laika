import { Context, Deferred, Effect, Layer } from "effect";
import type { ThreadError } from "../runtime/runtime.errors";
import type { SendOptions, SpawnOptions, ThreadView } from "./threads.service";

/** What the Threads service offers. Spelled out, not inferred, so the
 *  handle below can name it without a type cycle. */
export interface ThreadsApi {
  /**
   * Start a thread. Returns once the ThreadStartedEvent is logged; the run
   * goes on in the background. Refused when the tools aren't the parent's or
   * too many threads are running, or when `name` is another thread's.
   */
  readonly spawn: (
    opts: SpawnOptions,
  ) => Effect.Effect<{ threadId: string }, ThreadError>;
  /** Ask a running thread to stop. Resolves false for one that already ended. */
  readonly cancel: (threadId: string) => Effect.Effect<boolean, ThreadError>;
  /**
   * Write to a thread: as the user, or (`from: "main"`) as the main
   * conversation, whose run then reports back to it. An ended thread runs
   * again on it; a running one answers it once the current run ends.
   * Refused for an unknown thread or a blank message.
   */
  readonly send: (
    threadId: string,
    content: string,
    opts?: SendOptions,
  ) => Effect.Effect<{ messageId: string }, ThreadError>;
  /** Give a thread a new one-line description (ThreadDescribedEvent). */
  readonly describe: (
    threadId: string,
    description: string,
  ) => Effect.Effect<void, ThreadError>;
  /** Resolves with the thread's final view once its current run has ended. */
  readonly wait: (threadId: string) => Effect.Effect<ThreadView, ThreadError>;
  readonly get: (threadId: string) => ThreadView | null;
  /** The thread called `name` (`#Trip-Plan` works too), or null. */
  readonly byName: (name: string) => ThreadView | null;
  readonly list: () => ReadonlyArray<ThreadView>;
  /** The tool names a thread may be given. */
  readonly toolNames: ReadonlyArray<string>;
  /** Threads this boot found running and marked interrupted. */
  readonly interruptedAtBoot: ReadonlyArray<ThreadView>;
  readonly maxThreads: number;
  readonly description: string;
}

/**
 * A late-bound handle on the Threads service, for the plugin registry.
 *
 * Threads depends on the SkillRegistry (its toolbox is the instruction-skill
 * tools), so the registry cannot depend on Threads back. Both depend on this
 * handle instead: Threads fills it at boot, and `ctx.threads` waits on it at
 * call time, which is always after boot.
 */
export class ThreadsHandle extends Context.Service<
  ThreadsHandle,
  { readonly ready: Deferred.Deferred<ThreadsApi> }
>()("ThreadsHandle") {
  static readonly Default = Layer.effect(ThreadsHandle)(
    Effect.map(Deferred.make<ThreadsApi>(), (ready) => ({ ready })),
  );
}
