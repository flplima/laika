import { parseCallClientFrame, type CallModesResponse } from "@laika/shared/call";
import { uuidv7 } from "@laika/shared/uuid-v7";
import { ThreadCancelRequestedEvent } from "@laika/shared/events";
import { Context, Deferred, Effect, Layer, Queue, Stream } from "effect";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Assets } from "../core/assets.service";
import { AppConfig } from "../runtime/runtime.config";
import { parseRetentionDays } from "./calls.retention";
import { RealtimeVoice } from "../core/realtime-voice.service";
import { Thinking } from "../core/thinking.service";
import { Events } from "../events/events.service";
import { viewCallMode } from "../plugins/plugins.call";
import { SkillRegistry } from "../plugins/plugins.registry";
import { ThreadsHandle } from "../threads/threads.handle";
import {
  refuseResume,
  runCall,
  type CallClient,
  type CallInput,
  type CallThreads,
} from "./calls.session";

/**
 * Live voice calls. A client's socket (`http/routes/call.ts`) connects here;
 * its first frame picks a mode, or takes back the call on the line. The call
 * runs on a fiber of this service, not of the request, so it outlives the
 * socket: long enough for a `resume`, to be logged and to run its `onEnded`.
 *
 * One call at a time per server: there is one user, and a second call would
 * only be a forgotten tab talking to itself. A call waiting for its client to
 * come back is still on the line.
 */

/** What a socket feeds. Safe to call at any time, in any order. */
export interface CallConnection {
  readonly text: (raw: string) => Effect.Effect<void>;
  readonly audio: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly gone: Effect.Effect<void>;
}

interface LiveCall {
  readonly callId: string;
  readonly resumeToken: string;
  readonly inbox: Queue.Queue<CallInput>;
}

/** In constant time, and over digests, so the length does not leak either. */
const sameToken = (a: string, b: string): boolean => {
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(a), digest(b));
};

const makeCalls = Effect.gen(function* () {
  const registry = yield* SkillRegistry;
  const voice = yield* RealtimeVoice;
  const events = yield* Events;
  const assets = yield* Assets;
  const thinking = yield* Thinking;
  const scope = yield* Effect.scope;
  const transcriptDays = parseRetentionDays(yield* AppConfig.callTranscriptDays);
  const threadsHandle = yield* ThreadsHandle;

  /**
   * Each call is a thread while it lasts (`threads/`, `kind: "call"`).
   * Threads boots after Calls (it is late-bound, see threads.handle.ts), and
   * is always up by the time a call goes live. A call goes on without its
   * thread rather than not at all.
   */
  const threadsApi = Deferred.await(threadsHandle.ready).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.map((o) => (o._tag === "Some" ? o.value : null)),
  );
  const threads: CallThreads = {
    start: (opts) =>
      Effect.gen(function* () {
        const api = yield* threadsApi;
        if (!api) {
          yield* Effect.logWarning(`Calls: ${opts.callId} goes without a thread`);
          return null;
        }
        return (yield* api.startCall(opts)).threadId;
      }).pipe(
        Effect.catch((e) =>
          Effect.logError(`Calls: no thread for ${opts.callId}: ${e.message}`).pipe(Effect.as(null)),
        ),
      ),
    end: (threadId, outcome) =>
      Effect.gen(function* () {
        const api = yield* threadsApi;
        if (api) yield* api.endCall(threadId, outcome);
      }).pipe(
        Effect.catch((e) => Effect.logError(`Calls: thread ${threadId} not ended: ${e.message}`)),
      ),
  };
  const deps = { registry, voice, events, assets, thinking, transcriptDays, threads };

  /** The call on the line, if any. */
  let live: LiveCall | null = null;

  // Stopping a call's thread hangs up, from any device: the call checks the
  // thread is its own. Local events only: a peer's copy ends nothing here.
  const cancels = yield* events.subscribeQueue;
  yield* Effect.forkScoped(
    Stream.runForEach(Stream.fromSubscription(cancels), (event) => {
      if (event.type !== ThreadCancelRequestedEvent.type || !live) return Effect.void;
      const threadId = (event.data as { threadId?: unknown } | null)?.threadId;
      if (typeof threadId !== "string") return Effect.void;
      return Effect.asVoid(Queue.offer(live.inbox, { type: "thread_cancel", threadId }));
    }),
  );

  const modes: CallModesResponse = { modes: registry.callModes.map(viewCallMode) };

  const connect = (client: CallClient): CallConnection => {
    let inbox: Queue.Queue<CallInput> | null = null;
    let refused = false;

    const refuse = (message: string) => {
      refused = true;
      return client.send({ type: "error", message }).pipe(Effect.andThen(client.close));
    };
    const put = (input: CallInput) =>
      inbox ? Effect.asVoid(Queue.offer(inbox, input)) : Effect.void;

    const start = (modeId: string) =>
      Effect.gen(function* () {
        const entry = registry.callModes.find((m) => m.id === modeId);
        if (!entry) return yield* refuse(`There is no call mode "${modeId}".`);
        const call: LiveCall = {
          callId: uuidv7(),
          resumeToken: randomBytes(24).toString("base64url"),
          inbox: yield* Queue.unbounded<CallInput>(),
        };
        // Nothing yields between the check and the claim.
        if (live) return yield* refuse("Another call is already on.");
        live = call;
        inbox = call.inbox;
        const hungUp = Effect.sync(() => {
          if (live === call) live = null;
        });
        yield* Effect.forkIn(
          runCall(deps, { ...call, entry, client, hungUp }).pipe(Effect.ensuring(hungUp)),
          scope,
        );
      });

    const resume = (callId: string, token: string) =>
      Effect.suspend(() => {
        if (!live) {
          refused = true;
          return refuseResume(client, "That call is already over.");
        }
        const known = sameToken(token, live.resumeToken);
        if (callId !== live.callId || !known) {
          refused = true;
          return refuseResume(client, "That call could not be taken back.");
        }
        // The check and the offer are one step: a call that ends from here on
        // finds this input in its queue and answers it.
        inbox = live.inbox;
        Queue.offerUnsafe(inbox, { type: "client_back", client });
        return Effect.void;
      });

    return {
      text: (raw) =>
        Effect.suspend(() => {
          if (refused) return Effect.void;
          const frame = parseCallClientFrame(raw);
          if (!frame) return client.send({ type: "error", message: "Not a frame I know." });
          if (inbox) return put({ type: "client_frame", from: client, frame });
          switch (frame.type) {
            case "start":
              return start(frame.mode);
            case "resume":
              return resume(frame.callId, frame.token);
            default:
              return refuse("No call has started.");
          }
        }),
      audio: (pcm) => put({ type: "client_audio", from: client, pcm }),
      gone: Effect.suspend(() => put({ type: "client_gone", from: client })),
    };
  };

  return { connect, modes };
});

export class Calls extends Context.Service<Calls, Effect.Success<typeof makeCalls>>()("Calls") {
  static readonly Default = Layer.effect(Calls)(makeCalls);
}
