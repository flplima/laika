import { parseCallClientFrame, type CallModesResponse } from "@laika/shared/call";
import { Context, Effect, Layer, Queue } from "effect";
import { Assets } from "../core/assets.service";
import { RealtimeVoice } from "../core/realtime-voice.service";
import { Thinking } from "../core/thinking.service";
import { Events } from "../events/events.service";
import { viewCallMode } from "../plugins/plugins.call";
import { SkillRegistry } from "../plugins/plugins.registry";
import { runCall, type CallClient, type CallInput } from "./calls.session";

/**
 * Live voice calls. A client's socket (`http/routes/call.ts`) connects here;
 * its first frame picks a mode, and the call then runs on a fiber of this
 * service, not of the request, so it outlives the socket long enough to be
 * logged and to run its `onEnded`.
 *
 * One call at a time per server: there is one user, and a second call would
 * only be a forgotten tab talking to itself.
 */

/** What a socket feeds. Safe to call at any time, in any order. */
export interface CallConnection {
  readonly text: (raw: string) => Effect.Effect<void>;
  readonly audio: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly gone: Effect.Effect<void>;
}

const makeCalls = Effect.gen(function* () {
  const registry = yield* SkillRegistry;
  const voice = yield* RealtimeVoice;
  const events = yield* Events;
  const assets = yield* Assets;
  const thinking = yield* Thinking;
  const scope = yield* Effect.scope;
  const deps = { registry, voice, events, assets, thinking };

  /** The inbox of the call on the line, if any. */
  let live: Queue.Queue<CallInput> | null = null;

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
        const queue = yield* Queue.unbounded<CallInput>();
        // Nothing yields between the check and the claim.
        if (live) return yield* refuse("Another call is already on.");
        live = queue;
        inbox = queue;
        const hungUp = Effect.sync(() => {
          if (live === queue) live = null;
        });
        yield* Effect.forkIn(
          runCall(deps, { entry, client, inbox: queue, hungUp }).pipe(Effect.ensuring(hungUp)),
          scope,
        );
      });

    return {
      text: (raw) =>
        Effect.suspend(() => {
          if (refused) return Effect.void;
          const frame = parseCallClientFrame(raw);
          if (!frame) return client.send({ type: "error", message: "Not a frame I know." });
          if (inbox) return put({ type: "client_frame", frame });
          switch (frame.type) {
            case "start":
              return start(frame.mode);
            case "resume":
              return refuse("That call is over: this server cannot take a call back yet.");
            default:
              return refuse("No call has started.");
          }
        }),
      audio: (pcm) => put({ type: "client_audio", pcm }),
      gone: Effect.suspend(() => put({ type: "client_gone" })),
    };
  };

  return { connect, modes };
});

export class Calls extends Context.Service<Calls, Effect.Success<typeof makeCalls>>()("Calls") {
  static readonly Default = Layer.effect(Calls)(makeCalls);
}
