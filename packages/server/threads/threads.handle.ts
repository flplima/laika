import { Context, Deferred, Effect, Layer } from "effect";
import type { ThreadError } from "../runtime/runtime.errors";
import type { ThreadFollowupBy } from "@laika/shared/events";
import type { FollowupView } from "./threads.followups";
import type { JobView } from "./threads.jobs";
import type {
  CallThreadOutcome,
  ScheduleFollowupOptions,
  SendOptions,
  SpawnOptions,
  StartCallOptions,
  ThreadView,
} from "./threads.service";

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
  /**
   * A live voice call's thread (`kind: "call"`), as the call goes live. No
   * agent runs for it and it takes no slot; {@link endCall} ends it.
   */
  readonly startCall: (
    opts: StartCallOptions,
  ) => Effect.Effect<{ threadId: string }, ThreadError>;
  /** The call ended: its thread completes (or fails) with `outcome`. */
  readonly endCall: (
    threadId: string,
    outcome: CallThreadOutcome,
  ) => Effect.Effect<void, ThreadError>;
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
  /** This server's background jobs, ended ones too; of one thread when given. */
  readonly jobs: (threadId?: string) => ReadonlyArray<JobView>;
  /** Work time a thread may spend over all its runs before it asks (THREAD_WORK_LIMIT_MS). */
  readonly workLimitMs: number;
  /** Tokens a thread may spend over all its runs before it asks (THREAD_TOKEN_LIMIT; 0 = off). */
  readonly tokenLimit: number;
  /**
   * Wake a thread at `at`, once or every `everyMs` (a follow-up). Refused for
   * an unknown thread, a blank message or times past the limits.
   */
  readonly scheduleFollowup: (
    opts: ScheduleFollowupOptions,
  ) => Effect.Effect<FollowupView, ThreadError>;
  /** End a follow-up (ThreadFollowupCancelledEvent). False when already over. */
  readonly cancelFollowup: (
    followupId: string,
    by: ThreadFollowupBy,
  ) => Effect.Effect<boolean, ThreadError>;
  /** This server's follow-ups, ended ones too; of one thread when given. */
  readonly followups: (threadId?: string) => ReadonlyArray<FollowupView>;
  readonly getFollowup: (followupId: string) => FollowupView | null;
  /** When it fires next (epoch ms), or null when it is over. */
  readonly nextFollowupFire: (followupId: string) => number | null;
  /** The timer's step: fire what is due at `now`, end what is over. */
  readonly fireDueFollowups: (now: number) => Effect.Effect<void>;
  /**
   * The other half of the timer's step: every thread question whose wait
   * passed at `now` and got no answer goes on with its assumption.
   */
  readonly expireDueQuestions: (now: number) => Effect.Effect<void>;
  /** The user's time zone (`TZ`), for the times follow-ups take and show. */
  readonly timeZone: string;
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
