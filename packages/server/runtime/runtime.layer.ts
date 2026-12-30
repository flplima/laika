import { Layer } from "effect";
import { Agent } from "../core/agent.service";
import { Assets } from "../core/assets.service";
import { Bash } from "../core/bash.service";
import { Browser } from "../core/browser.service";
import { Classifier } from "../core/classifier.service";
import { SecretInbox } from "../core/secret-inbox.service";
import { Http } from "../core/http.service";
import { Introspection } from "../core/introspection.service";
import { Mcp } from "../core/mcp.service";
import { Memory } from "../core/memory.service";
import { Presence } from "../core/presence.service";
import { Push } from "../core/push.service";
import { Router } from "../core/router.service";
import { Thinking } from "../core/thinking.service";
import { DecisionModel } from "../core/decision-model.service";
import { LanguageModel } from "../core/language-model.service";
import { RealtimeVoice } from "../core/realtime-voice.service";
import { Transcriber } from "../core/transcriber.service";
import { EventLog } from "../events/events.log";
import { Events } from "../events/events.service";
import { EventIngest } from "../events/events.ingest";
import { Peers } from "../events/peers.service";
import { PeerDirectory } from "../events/peers.directory";
import { PeerLookup } from "../events/peers.lookup";
import { RemoteDispatch } from "../plugins/plugins.remote-dispatch";
import { EventSchemaRegistry } from "../events/events.schema.registry";
import { MessageProjectionLive } from "../projections/messages.projection";
import { MessagesRead } from "../projections/messages.read";
import { SkillRegistry } from "../plugins/plugins.registry";
import { SkillStorage } from "../plugins/storage.service";
import {
  SkillDispatcherLive,
  FallbackResponderLive,
} from "../plugins/plugins.dispatcher";
import { ClassifierSubscriberLive } from "../plugins/classifier-subscriber";
import { ConversationGate } from "../gate/gate.service";
import { CronLive } from "../plugins/plugins.cron";
import { Schedules } from "../plugins/schedules.service";
import { EventDispatcherLive } from "../plugins/plugins.event-dispatcher";
import { MemorySubscriberLive } from "../plugins/memory-subscriber";
import { PushSubscriberLive } from "../plugins/push-subscriber";
import { Calls } from "../calls/calls.service";
import { CallInvites } from "../calls/calls.invites.service";
import { CallRetention } from "../calls/calls.retention.service";
import { HttpServerLive } from "../http/http.server";
import { Threads } from "../threads/threads.service";
import { ActionsLive } from "../actions/actions.service";
import { ThreadsHandle } from "../threads/threads.handle";

// ---------------------------------------------------------------------------
// Layer composition order matters for visibility, not for evaluation order
// (Effect topologically sorts based on requirements). The bottom layers are
// leaf services; the top layers compose subscribers + HTTP.
// ---------------------------------------------------------------------------

const InfrastructureLive = Layer.mergeAll(
  EventLog.Default,
  LanguageModel.Default,
  RealtimeVoice.Default,
  Transcriber.Default,
  Agent.Default,
  Assets.Default,
  Bash.Default,
  Browser.Default,
  Classifier.Default,
  SecretInbox.Default,
  Http.Default,
  Introspection.Default,
  Mcp.Default,
  Presence.Default,
  DecisionModel.Default,
  Router.Default,
  MessagesRead.Default,
  EventSchemaRegistry.Default,
  // Filled by Threads at boot, read by ctx.threads (threads/threads.handle.ts).
  ThreadsHandle.Default,
  // What each peer can do and whether it is connected: written by Peers,
  // read by RemoteDispatch (one instance: layers are memoized).
  PeerDirectory.Default,
);

const EventsBusLive = Events.Default.pipe(Layer.provide(InfrastructureLive));

// Thinking broadcasts onto the event bus, so it sits ABOVE Events (not inside
// InfrastructureLive — that would cycle: Infra → Thinking → Events → Infra).
const ThinkingLive = Thinking.Default.pipe(Layer.provide(EventsBusLive));

const IngestLive = EventIngest.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      EventsBusLive,
      EventLog.Default,
      SecretInbox.Default,
      PeerLookup.Default.pipe(Layer.provide(PeerDirectory.Default)),
    ),
  ),
);

// State that replicates through the log (plugin storage, memory, push
// subscriptions): each store is a projection of its events and writes by
// emitting, so it sits ABOVE Events.
const StateLive = Layer.mergeAll(
  SkillStorage.Default,
  Memory.Default,
  Push.Default,
).pipe(Layer.provide(Layer.mergeAll(EventsBusLive, EventLog.Default, InfrastructureLive)));

const ProjectionLayer = MessageProjectionLive.pipe(
  Layer.provide(Layer.merge(EventsBusLive, InfrastructureLive)),
);

// Invitations to a call (ctx.call.invite): a projection of the log with a
// timer for snoozes, read by the registry's plugin context.
const CallInvitesLive = CallInvites.Default.pipe(
  Layer.provide(Layer.merge(EventsBusLive, InfrastructureLive)),
);

const SkillsRegistryLayer = SkillRegistry.Default.pipe(
  Layer.provide(
    Layer.mergeAll(EventsBusLive, InfrastructureLive, ThinkingLive, StateLive, CallInvitesLive),
  ),
);

const SubscribersLive = Layer.mergeAll(
  SkillDispatcherLive,
  FallbackResponderLive,
  ClassifierSubscriberLive,
  MemorySubscriberLive,
  PushSubscriberLive,
  CronLive,
  EventDispatcherLive,
  // Deletes old call transcripts from this server's disk (CALL_TRANSCRIPT_DAYS).
  CallRetention.Default,
).pipe(
  // The conversation gate (statecharts/conversation-gate.machine.json) folds the log at boot and then
  // follows the bus; the classifier and dispatcher read it.
  Layer.provideMerge(ConversationGate.Default),
  // Pause state for every schedule (folded from the log); CronLive and the
  // /api/schedules routes read it.
  Layer.provideMerge(Schedules.Default),
  // Agent threads fold the log at boot and run on their own fibers; the
  // fallback responder (the main thread) spawns them and hears them end.
  Layer.provideMerge(Threads.Default),
  // Live voice calls: the modes come from the registry, the sockets from
  // http/routes/call.ts.
  Layer.provideMerge(Calls.Default),
  // Calls to `ask` tools waiting for the user's yes (actions/): a projection
  // of the log that runs an approved call through the registry. It also
  // fills the gate every bound tool reads, so it sits below everything that
  // runs an agent (threads, calls, the dispatchers) and above the registry.
  Layer.provideMerge(ActionsLive),
  Layer.provideMerge(SkillsRegistryLayer),
  // Runs a handler whose plugin `requires` what this server lacks on a peer
  // that has it (plugins/plugins.remote-dispatch.ts).
  Layer.provideMerge(
    RemoteDispatch.Default.pipe(
      Layer.provide(Layer.mergeAll(EventsBusLive, InfrastructureLive, ThinkingLive)),
    ),
  ),
  Layer.provideMerge(StateLive),
  Layer.provideMerge(ThinkingLive),
  Layer.provideMerge(EventsBusLive),
  Layer.provideMerge(InfrastructureLive),
);

// Project + Subscribe must be ready before HTTP starts accepting traffic,
// otherwise events POSTed early can be missed by subscribers. Sequence:
//   1) projections + subscribers acquire (register PubSub subscriptions)
//   2) HTTP layer acquires (server.listen)
const ServerCoreLive = Layer.mergeAll(
  ProjectionLayer.pipe(
    Layer.provideMerge(EventsBusLive),
    Layer.provideMerge(InfrastructureLive),
  ),
  SubscribersLive,
);

// Peer replication starts with the HTTP layer, i.e. after every projection and
// subscriber has registered its PubSub subscription, so nothing it absorbs is
// missed. /api/health reads its per-peer state.
const PeersLive = Peers.Default.pipe(
  Layer.provide(Layer.mergeAll(EventsBusLive, EventLog.Default, PeerDirectory.Default)),
);

const HttpLive = HttpServerLive.pipe(
  Layer.provide(IngestLive),
  Layer.provide(PeersLive),
  Layer.provide(Layer.merge(EventsBusLive, EventLog.Default)),
);

export const MainLive = HttpLive.pipe(Layer.provideMerge(ServerCoreLive));
