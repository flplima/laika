/**
 * The runtime topology, as data.
 *
 * `packages/viz` renders Laika's backend as a graph: which services exist, how
 * they are wired, and which of them light up as each event flows through the
 * bus. That needs a machine-readable description of a wiring that otherwise
 * only exists as Effect `Layer` composition in {@link ../runtime/layer} and as
 * `subscribeWithCausation` calls inside each subscriber module.
 *
 * This file is that description. It is *hand-maintained* and deliberately so —
 * Effect layers are topologically sorted at build time and carry no runtime
 * reflection we could read a diagram out of. Treat it like a doc comment that
 * happens to be typed: when you add a service, a subscriber, or a new event
 * subscription, add it here too or it simply won't appear in the visualizer.
 *
 * Live data (skill catalogue, service self-descriptions) is layered on top by
 * {@link ../http/routes/viz}; everything static lives here.
 */

export type VizNodeKind =
  | "client"
  | "transport"
  | "bus"
  | "store"
  | "subscriber"
  | "service"
  | "projection"
  | "skill";

export interface VizNode {
  readonly id: string;
  readonly label: string;
  readonly kind: VizNodeKind;
  readonly description: string;
  /** Extra lines rendered under the description (handlers, triggers, …). */
  readonly detail?: ReadonlyArray<string>;
}

export interface VizEdge {
  readonly id: string;
  readonly source: string;
  readonly target: string;
  readonly label?: string;
  /**
   * `flow` — an event travels this way (animated on activation).
   * `uses`  — a call dependency (a service being invoked, not an event).
   */
  readonly kind: "flow" | "uses";
}

export interface VizGraph {
  readonly nodes: ReadonlyArray<VizNode>;
  readonly edges: ReadonlyArray<VizEdge>;
  readonly generatedAt: number;
}

export const edgeId = (source: string, target: string): string =>
  `${source}->${target}`;

const edge = (
  source: string,
  target: string,
  kind: VizEdge["kind"],
  label?: string,
): VizEdge => ({ id: edgeId(source, target), source, target, kind, label });

// ---------------------------------------------------------------------------
// Node ids. Referenced from the activation rules below, so they're constants
// rather than string literals sprinkled around.
// ---------------------------------------------------------------------------

export const NODE = {
  clients: "clients",
  ingest: "http.ingest",
  sse: "http.sse",
  log: "events.log",
  bus: "events.bus",
  dispatcher: "skills.dispatcher",
  fallback: "skills.fallback",
  registry: "skills.registry",
  classifierSub: "subscriber.classifier",
  gate: "machine.conversation-gate",
  memorySub: "subscriber.memory",
  pushSub: "subscriber.push",
  cron: "subscriber.cron",
  eventDispatcher: "subscriber.event-dispatcher",
  messages: "projection.messages",
  peers: "events.peers",
} as const;

/** Service node ids are `service.<Name>` so the live catalogue can join on them. */
export const serviceNodeId = (name: string): string => `service.${name}`;
/** Skill node ids are `skill.<name>` — same idea for the skill catalogue. */
export const skillNodeId = (name: string): string => `skill.${name}`;

// ---------------------------------------------------------------------------
// Services. `description` here is the fallback; the live one from the
// Introspection service (each service's own `description` field) wins when
// present.
// ---------------------------------------------------------------------------

export const SERVICES: ReadonlyArray<{ name: string; description: string }> = [
  { name: "LanguageModel", description: "Writes text and calls tools (Anthropic, Gemini, OpenAI)." },
  { name: "DecisionModel", description: "Typed questions, calibrated answers (Jev, Gemini Decision)." },
  { name: "Transcriber", description: "Speech to text." },
  { name: "Threads", description: "Agent threads: long tasks run in the background." },
  { name: "Agent", description: "Autonomous tool-using loop over the LLM." },
  { name: "Classifier", description: "Local MiniLM intent classifier." },
  { name: "Http", description: "Outbound fetch, HTML/PDF text extraction." },
  { name: "Bash", description: "Sandboxed shell execution." },
  { name: "Browser", description: "Headless browser automation." },
  { name: "Mcp", description: "Remote MCP servers and their tools." },
  {
    name: "Memory",
    description: "Long-term durable facts, recall by embedding.",
  },
  { name: "Assets", description: "Binary attachment storage." },
  { name: "Push", description: "Web push + APNs delivery." },
  {
    name: "SecretInbox",
    description: "One-shot secrets scrubbed from messages.",
  },
  { name: "Thinking", description: "Ephemeral 'thinking…' pulses on the bus." },
  { name: "SkillStorage", description: "Per-skill key/value persistence." },
  {
    name: "Introspection",
    description: "Laika's self-knowledge, as Agent tools.",
  },
  {
    name: "EventSchemaRegistry",
    description: "Event payload schemas + validation.",
  },
];

// ---------------------------------------------------------------------------
// The static skeleton: transport, log, bus, subscribers, projections.
// ---------------------------------------------------------------------------

const CORE_NODES: ReadonlyArray<VizNode> = [
  {
    id: NODE.clients,
    label: "Clients",
    kind: "client",
    description:
      "@laika/client-web (this page) and mobile-app (LaikaIOS). Append events " +
      "over HTTP, read the log back over SSE.",
  },
  {
    id: NODE.ingest,
    label: "POST /api/events",
    kind: "transport",
    description:
      "EventIngest — validates against the schema registry, forces " +
      "source:'client', scrubs secrets, appends to the log.",
  },
  {
    id: NODE.sse,
    label: "GET /api/events",
    kind: "transport",
    description:
      "SSE fan-out. Replays from the client's cursor, then live-tails the bus.",
  },
  {
    id: NODE.log,
    label: "EventLog",
    kind: "store",
    description:
      "Append-only SQLite log (storage/events.sqlite). UUIDv7-keyed, " +
      "lex-sortable. The single source of truth.",
  },
  {
    id: NODE.bus,
    label: "Events (PubSub)",
    kind: "bus",
    description:
      "In-process Effect PubSub. Every appended event is published here; " +
      "subscribers run on forked fibers with CausationRef set.",
  },
  {
    id: NODE.peers,
    label: "Peers",
    kind: "transport",
    description:
      "Replicates the other Laika servers (LAIKA_PEERS): one SSE stream per " +
      "peer, each event absorbed into the log. Replicated events reach the " +
      "readers (SSE, projections, gate, schedules), never the reactions: only " +
      "the server that wrote an event reacts to it.",
    detail: ["GET <peer>/api/events?origin=<its node>&peer=1"],
  },
  {
    id: NODE.classifierSub,
    label: "ClassifierSubscriber",
    kind: "subscriber",
    description:
      "Folds MessageCreatedEvent(role:'user') → IntentionMatchedEvent or " +
      "IntentionUnknownEvent.",
    detail: ["consumes MessageCreatedEvent"],
  },
  {
    id: NODE.dispatcher,
    label: "SkillDispatcher",
    kind: "subscriber",
    description:
      "Runs the matched skill handler and appends its reply. Also turns " +
      "SkillFailedEvent into a user-facing error reply.",
    detail: ["consumes IntentionMatchedEvent", "consumes SkillFailedEvent"],
  },
  {
    id: NODE.fallback,
    label: "FallbackResponder",
    kind: "subscriber",
    description: "Answers conversationally when nothing matched.",
    detail: ["consumes IntentionUnknownEvent"],
  },
  {
    id: NODE.eventDispatcher,
    label: "EventDispatcher",
    kind: "subscriber",
    description:
      "Routes arbitrary events to skills that declared an `onEvent` trigger.",
  },
  {
    id: NODE.memorySub,
    label: "MemorySubscriber",
    kind: "subscriber",
    description:
      "Extracts durable facts from user messages → MemoryNotedEvent.",
    detail: ["consumes MessageCreatedEvent"],
  },
  {
    id: NODE.pushSub,
    label: "PushSubscriber",
    kind: "subscriber",
    description: "Delivers assistant replies as push notifications.",
    detail: ["consumes MessageCreatedEvent"],
  },
  {
    id: NODE.gate,
    label: "ConversationGate",
    kind: "subscriber",
    description:
      "State machine (statecharts/conversation-gate.machine.json): which question or secret request the " +
      "next reply answers; auto-cancels questions left unanswered.",
    detail: [
      "consumes MessageCreatedEvent, MessageActionSelectedEvent",
      "rebuilt from the log at boot",
    ],
  },
  {
    id: NODE.cron,
    label: "Cron",
    kind: "subscriber",
    description:
      "Fires schedule-triggered skills; emits CronFiredEvent as the causation " +
      "root (unless the schedule is silent).",
  },
  {
    id: NODE.registry,
    label: "SkillRegistry",
    kind: "subscriber",
    description:
      "Discovers skills and builds the handler context — the bridge that wires " +
      "every backend capability into `ctx` for a running handler.",
  },
  {
    id: NODE.messages,
    label: "MessagesProjection",
    kind: "projection",
    description:
      "Folds the log into the read model backing /api/messages and the chat UI.",
  },
];

const CORE_EDGES: ReadonlyArray<VizEdge> = [
  edge(NODE.clients, NODE.ingest, "flow", "POST"),
  edge(NODE.ingest, NODE.log, "flow", "append"),
  edge(NODE.log, NODE.bus, "flow", "publish"),
  edge(NODE.bus, NODE.sse, "flow", "tail"),
  edge(NODE.sse, NODE.clients, "flow", "SSE"),
  edge(NODE.bus, NODE.messages, "flow", "fold"),
  edge(NODE.peers, NODE.log, "flow", "absorb"),

  edge(NODE.bus, NODE.classifierSub, "flow", "MessageCreated"),
  edge(NODE.bus, NODE.memorySub, "flow", "MessageCreated"),
  edge(NODE.bus, NODE.pushSub, "flow", "MessageCreated"),
  edge(NODE.bus, NODE.gate, "flow", "MessageCreated · ActionSelected"),
  edge(NODE.gate, NODE.log, "flow", "emit"),
  edge(NODE.classifierSub, NODE.gate, "uses", "pending?"),
  edge(NODE.dispatcher, NODE.gate, "uses", "pending?"),
  edge(NODE.bus, NODE.dispatcher, "flow", "IntentionMatched"),
  edge(NODE.bus, NODE.fallback, "flow", "IntentionUnknown"),
  edge(NODE.bus, NODE.eventDispatcher, "flow", "onEvent triggers"),

  edge(NODE.classifierSub, NODE.log, "flow", "emit"),
  edge(NODE.dispatcher, NODE.log, "flow", "emit"),
  edge(NODE.fallback, NODE.log, "flow", "emit"),
  edge(NODE.eventDispatcher, NODE.log, "flow", "emit"),
  edge(NODE.memorySub, NODE.log, "flow", "emit"),
  edge(NODE.cron, NODE.log, "flow", "emit"),

  edge(NODE.classifierSub, serviceNodeId("Classifier"), "uses"),
  edge(NODE.memorySub, serviceNodeId("LanguageModel"), "uses"),
  edge(NODE.memorySub, serviceNodeId("Memory"), "uses"),
  edge(NODE.pushSub, serviceNodeId("Push"), "uses"),
  edge(NODE.fallback, serviceNodeId("LanguageModel"), "uses"),

  edge(NODE.dispatcher, NODE.registry, "uses", "ctx"),
  edge(NODE.eventDispatcher, NODE.registry, "uses", "ctx"),
  edge(NODE.cron, NODE.registry, "uses", "ctx"),

  // The Agent composes the tool-bearing capabilities.
  edge(serviceNodeId("Agent"), serviceNodeId("LanguageModel"), "uses"),
  edge(serviceNodeId("Agent"), serviceNodeId("Mcp"), "uses"),
  edge(serviceNodeId("Agent"), serviceNodeId("Bash"), "uses"),
  edge(serviceNodeId("Agent"), serviceNodeId("Browser"), "uses"),
  edge(serviceNodeId("Agent"), serviceNodeId("Http"), "uses"),
  edge(serviceNodeId("Classifier"), serviceNodeId("LanguageModel"), "uses"),
  edge(serviceNodeId("Memory"), serviceNodeId("LanguageModel"), "uses"),
  edge(serviceNodeId("Thinking"), NODE.bus, "flow", "broadcast"),
  edge(NODE.ingest, serviceNodeId("EventSchemaRegistry"), "uses"),
  edge(NODE.ingest, serviceNodeId("SecretInbox"), "uses"),
];

/** Capabilities the SkillRegistry wires into every handler's `ctx`. */
const CTX_CAPABILITIES = [
  "LanguageModel",
  "Threads",
  "Agent",
  "Bash",
  "Browser",
  "Http",
  "Mcp",
  "Memory",
  "Assets",
  "SecretInbox",
  "Thinking",
  "SkillStorage",
  "Introspection",
];

export const staticNodes = (): ReadonlyArray<VizNode> => [
  ...CORE_NODES,
  ...SERVICES.map((s): VizNode => ({
    id: serviceNodeId(s.name),
    label: s.name,
    kind: "service",
    description: s.description,
  })),
];

export const staticEdges = (): ReadonlyArray<VizEdge> => [
  ...CORE_EDGES,
  ...CTX_CAPABILITIES.map((name) =>
    edge(NODE.registry, serviceNodeId(name), "uses"),
  ),
];

// ---------------------------------------------------------------------------
// Activation — which nodes/edges light up for a given event.
// ---------------------------------------------------------------------------

export interface Activation {
  readonly nodes: ReadonlyArray<string>;
  readonly edges: ReadonlyArray<string>;
}

/** Subscribers keyed by the event type they consume (static subscriptions). */
const CONSUMERS: Record<string, ReadonlyArray<string>> = {
  MessageCreatedEvent: [
    NODE.classifierSub,
    NODE.memorySub,
    NODE.pushSub,
    NODE.gate,
    NODE.messages,
  ],
  MessageActionSelectedEvent: [NODE.gate, NODE.messages],
  IntentionMatchedEvent: [NODE.dispatcher],
  IntentionUnknownEvent: [NODE.fallback],
  SkillFailedEvent: [NODE.dispatcher],
  MemoryNotedEvent: [serviceNodeId("Memory")],
  McpServerConnectedEvent: [serviceNodeId("Mcp")],
  CronFiredEvent: [NODE.dispatcher],
};

/**
 * Who emits each event type, for server events that carry no skill provenance
 * (a subscriber emitting on its own fiber records no `origin.skill`). Without
 * this the emitter would fall back to the bus and the diagram would show
 * IntentionMatchedEvent appearing from nowhere instead of out of the
 * classifier.
 */
const EMITTERS: Record<string, string> = {
  IntentionMatchedEvent: NODE.classifierSub,
  IntentionUnknownEvent: NODE.classifierSub,
  MessageActionSelectedEvent: NODE.dispatcher,
  SkillFailedEvent: NODE.dispatcher,
  CronFiredEvent: NODE.cron,
  MemoryNotedEvent: NODE.memorySub,
  ThinkingEvent: serviceNodeId("Thinking"),
  MessageStreamEvent: serviceNodeId("Thinking"),
};

/** Broadcast-only types: published on the bus, never written to the log. */
const EPHEMERAL = new Set(["ThinkingEvent", "MessageStreamEvent"]);

export interface ActivationInput {
  readonly type: string;
  readonly source: string;
  readonly data: unknown;
  /** Provenance from the log: which skill+handler's fiber emitted this. */
  readonly origin: { skill: string | null; handler: string | null };
  /** Skills with an `onEvent` trigger for this type, from the live registry. */
  readonly eventTriggeredSkills: ReadonlyArray<string>;
  /** Skill names that exist, so we never light a node that isn't in the graph. */
  readonly knownSkills: ReadonlySet<string>;
}

const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

/**
 * Which part of the graph this event touched. The emitter is inferred from the
 * event's provenance (`source: 'client'` → the clients/ingest path; a recorded
 * `skill` → that skill's node; otherwise the core), and the consumers from the
 * static subscription table plus the live `onEvent` triggers.
 */
export const activationFor = (input: ActivationInput): Activation => {
  const nodes = new Set<string>();
  const edges = new Set<string>();
  const light = (id: string) => nodes.add(id);
  const flow = (from: string, to: string) => {
    edges.add(edgeId(from, to));
    nodes.add(from);
    nodes.add(to);
  };

  // ── Ingress ───────────────────────────────────────────────────────────────
  // Provenance first (a skill's own fiber), then the per-type emitter table,
  // then the bus as a last resort.
  let emitter: string | null;
  if (input.source === "client") {
    emitter = NODE.ingest;
    flow(NODE.clients, NODE.ingest);
  } else if (input.origin.skill && input.knownSkills.has(input.origin.skill)) {
    emitter = skillNodeId(input.origin.skill);
  } else {
    emitter = EMITTERS[input.type] ?? null;
  }

  if (EPHEMERAL.has(input.type)) {
    // Never touches the log — straight onto the bus.
    if (emitter) flow(emitter, NODE.bus);
    else light(NODE.bus);
  } else {
    if (emitter) flow(emitter, NODE.log);
    else light(NODE.log);
    flow(NODE.log, NODE.bus);
  }

  // ── Fan-out ───────────────────────────────────────────────────────────────
  flow(NODE.bus, NODE.sse);
  flow(NODE.sse, NODE.clients);

  for (const consumer of CONSUMERS[input.type] ?? []) {
    flow(NODE.bus, consumer);
  }
  for (const skill of input.eventTriggeredSkills) {
    flow(NODE.bus, NODE.eventDispatcher);
    if (input.knownSkills.has(skill))
      flow(NODE.eventDispatcher, skillNodeId(skill));
  }

  // ── Type-specific hops ────────────────────────────────────────────────────
  const data = asRecord(input.data);
  const skillFromData =
    typeof data.skill === "string" ? (data.skill as string) : null;

  switch (input.type) {
    case "MessageCreatedEvent":
      // Only a user message goes through the classifier; the assistant's own
      // reply is folded by the projection and the push/memory subscribers.
      if (data.role === "user") {
        flow(NODE.classifierSub, serviceNodeId("Classifier"));
      }
      break;
    case "IntentionMatchedEvent":
    case "SkillFailedEvent":
    case "CronFiredEvent":
      light(NODE.registry);
      if (skillFromData && input.knownSkills.has(skillFromData)) {
        flow(NODE.dispatcher, skillNodeId(skillFromData));
      }
      if (input.type === "CronFiredEvent") light(NODE.cron);
      break;
    case "IntentionUnknownEvent":
      flow(NODE.fallback, serviceNodeId("LanguageModel"));
      break;
    case "MemoryNotedEvent":
      light(serviceNodeId("Memory"));
      break;
    default:
      break;
  }

  // A skill that emitted this event was running under the dispatcher's ctx.
  if (input.origin.skill && input.knownSkills.has(input.origin.skill)) {
    light(NODE.registry);
    edges.add(edgeId(NODE.dispatcher, NODE.registry));
  }

  // Skill nodes/edges are appended to the graph by the route from the live
  // registry, so we don't validate ids here — the client ignores any it doesn't
  // find in the graph it fetched.
  return { nodes: [...nodes], edges: [...edges] };
};
