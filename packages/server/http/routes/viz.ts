import { Effect, Stream } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { EventLog } from "../../events/events.log";
import { Events, type ServerEvent } from "../../events/events.service";
import { shownData } from "../../events/events.sensitive";
import { Introspection } from "../../core/introspection.service";
import { SkillRegistry } from "../../plugins/plugins.registry";
import {
  NODE,
  activationFor,
  edgeId,
  skillNodeId,
  staticEdges,
  staticNodes,
  type Activation,
  type VizEdge,
  type VizGraph,
  type VizNode,
} from "../../core/topology";

/**
 * Routes backing the realtime backend visualizer (`/api/viz`, `/api/viz/graph`, `/api/viz/stream`).
 *
 * Three endpoints, all plain GET:
 *   - `/api/viz`        → the self-contained `@xyflow/react` + Dagre architecture
 *     visualizer and live event log for all server bus events.
 *   - `/api/viz/graph`  → the topology (nodes + edges), static skeleton from
 *     `core/topology.ts` merged with the live skill catalogue and each
 *     service's own `description`.
 *   - `/api/viz/stream` → SSE. Every event on the bus — *including* the ones
 *     `/api/events` hides from chat clients — with its provenance and the set
 *     of nodes/edges it lit up.
 *
 * This is a developer tool: it deliberately exposes more than the chat SSE
 * stream does (no `clientVisible` filter, raw payloads, skill/handler
 * provenance), which is fine behind the same auth boundary as the rest of
 * `/api`.
 */

const SSE_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

const REPLAY_DEFAULT = 25;
const REPLAY_MAX = 500;

interface VizFrame {
  readonly event: ServerEvent;
  readonly origin: { skill: string | null; handler: string | null };
  readonly activation: Activation;
  /** True for the backfilled tail sent on connect, false for live events. */
  readonly replay: boolean;
}

/**
 * Nodes + edges contributed by the live skill registry: one node per skill,
 * wired to whichever dispatcher can invoke it.
 */
const skillGraph = Effect.gen(function* () {
  const registry = yield* SkillRegistry;

  const bySkill = new Map<string, string[]>();
  for (const entry of registry.entries) {
    const trigger = entry.trigger;
    const label =
      trigger.kind === "message"
        ? `${entry.handler}  ← message`
        : trigger.kind === "command"
          ? `${entry.handler}  ← /${trigger.command}`
          : trigger.kind === "event"
            ? `${entry.handler}  ← ${trigger.cls.type}`
            : `${entry.handler}  ← cron "${trigger.cron}"`;
    const list = bySkill.get(entry.skill);
    if (list) list.push(label);
    else bySkill.set(entry.skill, [label]);
  }

  const nodes: VizNode[] = [];
  const edges: VizEdge[] = [];

  for (const [skill, detail] of bySkill) {
    const id = skillNodeId(skill);
    nodes.push({
      id,
      label: skill,
      kind: "skill",
      description: `${detail.length} handler${detail.length === 1 ? "" : "s"}.`,
      detail: detail.sort(),
    });
    edges.push({
      id: edgeId(NODE.dispatcher, id),
      source: NODE.dispatcher,
      target: id,
      kind: "flow",
      label: "dispatch",
    });
  }

  for (const entry of registry.eventEntries) {
    const id = skillNodeId(entry.skill);
    edges.push({
      id: edgeId(NODE.eventDispatcher, id),
      source: NODE.eventDispatcher,
      target: id,
      kind: "flow",
      label: entry.trigger.cls.type,
    });
  }
  for (const entry of registry.scheduleEntries) {
    const id = skillNodeId(entry.skill);
    edges.push({
      id: edgeId(NODE.cron, id),
      source: NODE.cron,
      target: id,
      kind: "flow",
      label: entry.trigger.cron,
    });
  }

  // A skill's reply lands back in the log.
  for (const skill of bySkill.keys()) {
    const id = skillNodeId(skill);
    edges.push({
      id: edgeId(id, NODE.log),
      source: id,
      target: NODE.log,
      kind: "flow",
      label: "emit",
    });
  }

  // Dedupe: several handlers in one skill produce the same edge.
  const seen = new Set<string>();
  return {
    nodes,
    edges: edges.filter((e) => (seen.has(e.id) ? false : seen.add(e.id))),
    knownSkills: new Set(bySkill.keys()),
  };
});

const buildGraph = Effect.gen(function* () {
  const introspection = yield* Introspection;
  const skills = yield* skillGraph;

  // Each service's own `description` field beats the static fallback.
  const live = new Map(
    introspection.services.map((s) => [s.name, s.description]),
  );

  const nodes = staticNodes().map((n) =>
    n.kind === "service" && live.has(n.label)
      ? { ...n, description: live.get(n.label)! }
      : n,
  );

  const graph: VizGraph = {
    nodes: [...nodes, ...skills.nodes],
    edges: [...staticEdges(), ...skills.edges],
    generatedAt: Date.now(),
  };
  return graph;
});

/** GET /api/viz/graph — the topology the canvas renders. */
export const getVizGraphHandler = Effect.gen(function* () {
  const graph = yield* buildGraph;
  return yield* HttpServerResponse.json(graph);
}).pipe(Effect.withSpan("http.get./api/viz/graph"));

/**
 * GET /api/viz/stream?replay=<n> — SSE of every bus event, annotated with the
 * activation it causes. The bus subscription is acquired before the replay tail
 * is read so nothing emitted mid-backfill is dropped; the per-request scope
 * releases it on disconnect.
 */
export const getVizStreamHandler = Effect.gen(function* () {
  const log = yield* EventLog;
  const events = yield* Events;
  const registry = yield* SkillRegistry;
  const params = yield* HttpServerRequest.ParsedSearchParams;

  const raw = params.replay;
  const replayParam = typeof raw === "string" ? raw : (raw?.[0] ?? null);
  const parsed = replayParam ? Number.parseInt(replayParam, 10) : NaN;
  const replayCount = Number.isFinite(parsed)
    ? Math.min(Math.max(parsed, 0), REPLAY_MAX)
    : REPLAY_DEFAULT;

  const { knownSkills } = yield* skillGraph;

  const skillsForEventType = (type: string): string[] =>
    registry.eventEntries
      .filter((e) => e.trigger.cls.type === type)
      .map((e) => e.skill);

  const frame = (
    event: ServerEvent,
    origin: { skill: string | null; handler: string | null },
    replay: boolean,
  ): VizFrame => ({
    // Raw payloads, except a sensitive event's: it shows up, without its data.
    event: { ...event, data: shownData(event.type, event.data) },
    origin,
    replay,
    activation: activationFor({
      type: event.type,
      source: event.source,
      data: event.data,
      origin,
      eventTriggeredSkills: skillsForEventType(event.type),
      knownSkills,
    }),
  });

  const encode = (f: VizFrame): Uint8Array =>
    new TextEncoder().encode(`event: frame\ndata: ${JSON.stringify(f)}\n\n`);

  // Subscribe FIRST, then read the tail — otherwise events arriving during the
  // backfill are lost.
  // A reader: local and replicated events alike.
  const queue = yield* events.subscribeAllQueue;
  const seeded = replayCount > 0 ? yield* log.tail(replayCount) : [];
  const seenIds = new Set(seeded.map((e) => e.id));

  const replayStream = Stream.fromIterable(seeded).pipe(
    Stream.map((stored) =>
      frame(
        {
          id: stored.id,
          type: stored.type,
          causationId: stored.causationId,
          timestamp: stored.timestamp,
          source: stored.source,
          data: stored.data,
        },
        { skill: stored.skill, handler: stored.handler },
        true,
      ),
    ),
  );

  const liveStream = Stream.fromSubscription(queue).pipe(
    Stream.filter((e) => !seenIds.has(e.id)),
    Stream.mapEffect((event) =>
      // Provenance lives in the log, not on the bus payload. Broadcast-only
      // events (ThinkingEvent) are never written, so a miss is expected.
      log.getStored(event.id).pipe(
        Effect.map((stored) =>
          frame(
            event,
            { skill: stored?.skill ?? null, handler: stored?.handler ?? null },
            false,
          ),
        ),
        Effect.catch(() =>
          Effect.succeed(frame(event, { skill: null, handler: null }, false)),
        ),
      ),
    ),
  );

  const body = Stream.concat(
    // Flush headers immediately so the client reaches `open` even on an idle
    // server with replay=0.
    Stream.succeed(new TextEncoder().encode(": connected\n\n")),
    Stream.concat(replayStream, liveStream).pipe(
      Stream.map(encode),
      Stream.catch((err) =>
        Stream.succeed(
          new TextEncoder().encode(
            `event: error\ndata: ${JSON.stringify({ message: String(err) })}\n\n`,
          ),
        ),
      ),
    ),
  );

  return HttpServerResponse.stream(body, { headers: SSE_HEADERS });
}).pipe(Effect.withSpan("http.get./api/viz/stream"));

const VIZ_INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Laika — Backend Architecture Visualizer & Event Log</title>
    <link rel="stylesheet" href="https://esm.sh/@xyflow/react@12.3.6/dist/style.css" />
    <style>
      :root {
        --laika-background: #141617;
        --laika-surface: #1d2021;
        --laika-bubble-dim: #242627;
        --laika-bubble: #32302f;
        --laika-line: #504945;
        --laika-muted: #928374;
        --laika-foreground: #d4be98;
        --laika-primary: #d8a657;
        --laika-positive: #a9b665;
        --laika-negative: #ea6962;
        --laika-pulse: #fabd2f;
        --laika-kind-entry: #7daea3;
        --laika-kind-core: #d8a657;
        --laika-kind-dispatcher: #d3869b;
        --laika-kind-skill: #a9b665;
        --laika-kind-service: #e78a4e;
        --laika-kind-storage: #89b482;
        --laika-kind-external: #ea6962;
        --laika-font-mono: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
      }
      *, *::before, *::after { box-sizing: border-box; }
      html, body, #root { height: 100%; margin: 0; background: var(--laika-background); color: var(--laika-foreground); font-family: var(--laika-font-mono); -webkit-font-smoothing: antialiased; overflow: hidden; }
      button, input { font: inherit; color: inherit; }

      .viz-shell { display: flex; flex-direction: column; height: 100%; width: 100%; }
      .viz-header { display: flex; align-items: center; gap: 0.75rem; padding: 0.5rem 0.875rem; border-bottom: 1px solid color-mix(in srgb, var(--laika-line) 60%, transparent); background: var(--laika-surface); flex-shrink: 0; }
      .viz-brand { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.15em; color: var(--laika-primary); }
      .viz-status { font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; padding: 0.125rem 0.45rem; border-radius: 999px; border: 1px solid var(--laika-line); color: var(--laika-muted); }
      .viz-status[data-state="open"] { color: var(--laika-positive); border-color: color-mix(in srgb, var(--laika-positive) 55%, transparent); }
      .viz-status[data-state="error"] { color: var(--laika-negative); border-color: color-mix(in srgb, var(--laika-negative) 55%, transparent); }
      .viz-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; }
      .viz-chip { padding: 0.125rem 0.4rem; border: 1px solid var(--laika-line); border-radius: 0.25rem; background: var(--laika-background); color: var(--laika-muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.12em; cursor: pointer; transition: opacity 150ms ease; }
      .viz-chip[data-off="true"] { opacity: 0.3; }
      .viz-spacer { flex: 1; }
      .viz-stat { font-size: 11px; font-variant-numeric: tabular-nums; color: var(--laika-muted); }

      .viz-main { display: flex; flex: 1; min-height: 0; min-width: 0; }
      .viz-graph-pane { position: relative; flex: 1; min-width: 0; height: 100%; }
      .viz-divider { width: 5px; cursor: col-resize; background: color-mix(in srgb, var(--laika-line) 45%, transparent); transition: background 150ms ease; flex-shrink: 0; }
      .viz-divider:hover, .viz-divider[data-dragging="true"] { background: var(--laika-primary); }

      .viz-log-pane { display: flex; flex-direction: column; min-width: 280px; max-width: 75vw; height: 100%; background: var(--laika-surface); border-left: 1px solid color-mix(in srgb, var(--laika-line) 60%, transparent); }
      .viz-log-bar { display: flex; align-items: center; gap: 0.4rem; padding: 0.45rem 0.625rem; border-bottom: 1px solid color-mix(in srgb, var(--laika-line) 55%, transparent); flex-shrink: 0; }
      .viz-log-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.14em; color: var(--laika-muted); font-weight: 600; }
      .viz-log-search { flex: 1; min-width: 0; padding: 0.2rem 0.45rem; border: 1px solid var(--laika-line); border-radius: 0.25rem; background: var(--laika-background); font-size: 11px; outline: none; }
      .viz-log-search:focus { border-color: var(--laika-primary); }
      .viz-log-list { flex: 1; min-height: 0; overflow-y: auto; padding: 0.375rem 0.5rem; display: flex; flex-direction: column; gap: 0.375rem; }
      .viz-log-empty { padding: 2rem 1rem; text-align: center; font-size: 12px; color: var(--laika-muted); }

      .viz-event-card { padding: 0.45rem 0.6rem; border: 1px solid color-mix(in srgb, var(--laika-line) 55%, transparent); border-radius: 0.375rem; background: var(--laika-background); cursor: pointer; transition: border-color 150ms ease, background 150ms ease; }
      .viz-event-card:hover { border-color: var(--laika-muted); }
      .viz-event-card[data-pinned="true"] { border-color: var(--laika-pulse); background: color-mix(in srgb, var(--laika-pulse) 10%, var(--laika-background)); }
      .viz-event-head { display: flex; align-items: baseline; justify-content: space-between; gap: 0.5rem; }
      .viz-event-type { font-size: 11px; font-weight: 700; color: var(--laika-primary); }
      .viz-event-replay { font-size: 9px; text-transform: uppercase; letter-spacing: 0.1em; color: var(--laika-muted); padding: 0 0.25rem; border: 1px solid var(--laika-line); border-radius: 0.2rem; }
      .viz-event-time { font-size: 10px; font-variant-numeric: tabular-nums; color: var(--laika-muted); }
      .viz-event-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; margin-top: 0.2rem; font-size: 10px; color: var(--laika-muted); }
      .viz-event-origin { color: var(--laika-positive); }
      .viz-event-data { margin: 0.35rem 0 0; padding: 0.35rem 0.45rem; border-radius: 0.25rem; background: var(--laika-surface); color: var(--laika-foreground); font-size: 10px; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 11rem; overflow-y: auto; }

      .viz-node { position: relative; display: flex; flex-direction: column; justify-content: center; overflow: hidden; padding: 0.4rem 0.65rem; border: 1px solid var(--laika-line); border-radius: 0.375rem; background: var(--laika-bubble-dim); transition: opacity 200ms ease, border-color 200ms ease, box-shadow 200ms ease; }
      .viz-node[data-faded="true"] { opacity: 0.22; }
      .viz-node[data-selected="true"] { outline: 1px solid var(--laika-primary); }
      .viz-node__stripe { position: absolute; inset-block: 0; left: 0; width: 3px; }
      .viz-node__wash { position: absolute; inset: 0; pointer-events: none; }
      .viz-node__head { position: relative; display: flex; align-items: baseline; justify-content: space-between; gap: 0.5rem; }
      .viz-node__label { overflow: hidden; font-size: 12px; font-weight: 600; line-height: 1.2; text-overflow: ellipsis; white-space: nowrap; color: var(--laika-foreground); }
      .viz-node__count { flex-shrink: 0; font-size: 10px; font-variant-numeric: tabular-nums; }
      .viz-node__meta { position: relative; display: flex; align-items: center; gap: 0.375rem; margin-top: 0.15rem; }
      .viz-node__kind { flex-shrink: 0; font-size: 9px; text-transform: uppercase; letter-spacing: 0.14em; }
      .viz-node__description { overflow: hidden; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; color: var(--laika-muted); }
      .viz-node__detail { position: relative; display: flex; flex-wrap: wrap; gap: 0.2rem; margin-top: 0.25rem; }
      .viz-node__pill { font-size: 9px; padding: 0.05rem 0.3rem; border-radius: 0.2rem; background: var(--laika-background); color: var(--laika-muted); border: 1px solid color-mix(in srgb, var(--laika-line) 50%, transparent); }

      .react-flow__background-pattern { color: color-mix(in srgb, var(--laika-line) 45%, transparent); }
      .react-flow__controls-button { border: 0; border-bottom: 1px solid var(--laika-line); background: var(--laika-surface); fill: var(--laika-foreground); }
      .react-flow__controls-button:hover { background: var(--laika-bubble); }
      .react-flow__node:focus, .react-flow__node:focus-visible { outline: none; }
      .react-flow__handle { opacity: 0; }
    </style>
    <script type="importmap">
      {
        "imports": {
          "react": "https://esm.sh/react@19.0.0",
          "react-dom/client": "https://esm.sh/react-dom@19.0.0/client",
          "@xyflow/react": "https://esm.sh/@xyflow/react@12.3.6?deps=react@19.0.0,react-dom@19.0.0",
          "@dagrejs/dagre": "https://esm.sh/@dagrejs/dagre@1.1.4"
        }
      }
    </script>
  </head>
  <body>
    <div id="root"></div>
    <script type="module">
      import React, { useEffect, useMemo, useRef, useState } from "react";
      import { createRoot } from "react-dom/client";
      import {
        Background,
        BackgroundVariant,
        Controls,
        Handle,
        MarkerType,
        MiniMap,
        Position,
        ReactFlow,
      } from "@xyflow/react";
      import dagre from "@dagrejs/dagre";

      const h = React.createElement;
      const NODE_WIDTH = 220;
      const NODE_HEIGHT = 76;
      const DECAY_MS = 1600;
      const TICK_MS = 60;
      const MAX_EVENTS = 300;
      const ALL_KINDS = ["entry", "core", "dispatcher", "skill", "service", "storage", "external"];
      const SPINE_KINDS = new Set(["entry", "core", "dispatcher"]);

      const KIND_COLOR = {
        entry: "var(--laika-kind-entry)",
        core: "var(--laika-kind-core)",
        dispatcher: "var(--laika-kind-dispatcher)",
        skill: "var(--laika-kind-skill)",
        service: "var(--laika-kind-service)",
        storage: "var(--laika-kind-storage)",
        external: "var(--laika-kind-external)",
      };

      function layoutTopology(graph, opts) {
        const visibleNodes = graph.nodes.filter((n) => opts.visibleKinds.has(n.kind));
        const visibleIds = new Set(visibleNodes.map((n) => n.id));
        const visibleEdges = graph.edges.filter(
          (e) => visibleIds.has(e.source) && visibleIds.has(e.target) && (opts.showUsesEdges || e.kind !== "uses")
        );

        const g = new dagre.graphlib.Graph();
        g.setDefaultEdgeLabel(() => ({}));
        g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 96, marginx: 24, marginy: 24 });

        for (const n of visibleNodes) {
          g.setNode(n.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
        }
        for (const e of visibleEdges) {
          g.setEdge(e.source, e.target, { weight: e.kind === "flow" ? 3 : 1 });
        }
        dagre.layout(g);

        const positions = new Map();
        const portSides = new Map();
        for (const n of visibleNodes) {
          const box = g.node(n.id);
          positions.set(n.id, {
            x: (box?.x ?? 0) - NODE_WIDTH / 2,
            y: (box?.y ?? 0) - NODE_HEIGHT / 2,
          });
          portSides.set(
            n.id,
            SPINE_KINDS.has(n.kind)
              ? { source: Position.Bottom, target: Position.Top }
              : { source: Position.Right, target: Position.Left }
          );
        }
        return { visibleNodes, visibleEdges, positions, portSides };
      }

      function ServiceNode({ data }) {
        const { node, heat, count, selected, faded, sourcePosition, targetPosition } = data;
        const accent = KIND_COLOR[node.kind] || "var(--laika-primary)";
        const hot = heat > 0.02;
        const style = {
          width: NODE_WIDTH,
          minHeight: NODE_HEIGHT,
          borderColor: hot ? "var(--laika-pulse)" : selected ? accent : "var(--laika-line)",
          boxShadow: hot
            ? \`0 0 \${Math.round(22 * heat)}px rgba(250, 189, 47, \${(0.55 * heat).toFixed(2)})\`
            : "none",
        };
        return h(
          "div",
          {
            className: "viz-node",
            "data-faded": faded ? "true" : undefined,
            "data-selected": selected ? "true" : undefined,
            style,
          },
          h(Handle, { type: "target", position: targetPosition }),
          h("span", { className: "viz-node__stripe", style: { background: accent, opacity: hot ? 1 : 0.7 } }),
          h("div", {
            className: "viz-node__wash",
            style: { background: "var(--laika-pulse)", opacity: +(0.12 * heat).toFixed(3) },
          }),
          h(
            "div",
            { className: "viz-node__head" },
            h("span", { className: "viz-node__label", title: node.label }, node.label),
            count > 0 &&
              h(
                "span",
                { className: "viz-node__count", style: { color: hot ? "var(--laika-pulse)" : "var(--laika-muted)" } },
                count
              )
          ),
          h(
            "div",
            { className: "viz-node__meta" },
            h("span", { className: "viz-node__kind", style: { color: accent } }, node.kind),
            h("span", { className: "viz-node__description", title: node.description }, node.description)
          ),
          node.detail &&
            node.detail.length > 0 &&
            h(
              "div",
              { className: "viz-node__detail" },
              node.detail.slice(0, 3).map((d) => h("span", { key: d, className: "viz-node__pill" }, d))
            ),
          h(Handle, { type: "source", position: sourcePosition })
        );
      }

      const nodeTypes = { service: ServiceNode };

      function formatPayload(data) {
        if (data === null || data === undefined) return "";
        try {
          return JSON.stringify(data, null, 2);
        } catch {
          return String(data);
        }
      }

      function formatTime(ts) {
        try {
          const d = new Date(ts);
          return d.toISOString().slice(11, 23);
        } catch {
          return String(ts);
        }
      }

      function VisualizerApp() {
        const [graph, setGraph] = useState(null);
        const [streamState, setStreamState] = useState("connecting");
        const [visibleKinds, setVisibleKinds] = useState(() => new Set(ALL_KINDS));
        const [showUsesEdges, setShowUsesEdges] = useState(false);
        const [selectedNodeId, setSelectedNodeId] = useState(null);
        const [pinnedEvent, setPinnedEvent] = useState(null);
        const [events, setEvents] = useState([]);
        const [paused, setPaused] = useState(false);
        const [search, setSearch] = useState("");
        const [logWidth, setLogWidth] = useState(440);
        const [dragging, setDragging] = useState(false);

        const pausedRef = useRef(false);
        pausedRef.current = paused;

        const nodeHitAt = useRef(new Map());
        const edgeHitAt = useRef(new Map());
        const nodeCounts = useRef(new Map());
        const [now, setNow] = useState(() => Date.now());

        useEffect(() => {
          fetch("/api/viz/graph")
            .then((r) => r.json())
            .then(setGraph)
            .catch(() => setStreamState("error"));
        }, []);

        useEffect(() => {
          const es = new EventSource("/api/viz/stream?replay=50");
          es.onopen = () => setStreamState("open");
          es.onerror = () => setStreamState("error");
          es.addEventListener("frame", (ev) => {
            try {
              const frame = JSON.parse(ev.data);
              const t = Date.now();
              for (const id of frame.activation.nodes) {
                if (!frame.replay) nodeHitAt.current.set(id, t);
                nodeCounts.current.set(id, (nodeCounts.current.get(id) ?? 0) + 1);
              }
              if (!frame.replay) {
                for (const id of frame.activation.edges) {
                  edgeHitAt.current.set(id, t);
                }
              }
              if (!pausedRef.current) {
                setEvents((prev) => [frame, ...prev].slice(0, MAX_EVENTS));
                setNow(t);
              }
            } catch {
              // ignore malformed frame
            }
          });
          return () => es.close();
        }, []);

        useEffect(() => {
          const id = setInterval(() => {
            const t = Date.now();
            let active = false;
            for (const [, hit] of nodeHitAt.current) {
              if (t - hit < DECAY_MS) { active = true; break; }
            }
            if (!active) {
              for (const [, hit] of edgeHitAt.current) {
                if (t - hit < DECAY_MS) { active = true; break; }
              }
            }
            if (active) setNow(t);
          }, TICK_MS);
          return () => clearInterval(id);
        }, []);

        useEffect(() => {
          if (!dragging) return;
          const onMove = (e) => {
            const next = Math.max(280, Math.min(window.innerWidth * 0.75, window.innerWidth - e.clientX));
            setLogWidth(next);
          };
          const onUp = () => setDragging(false);
          window.addEventListener("mousemove", onMove);
          window.addEventListener("mouseup", onUp);
          return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
          };
        }, [dragging]);

        const layout = useMemo(
          () => (graph ? layoutTopology(graph, { visibleKinds, showUsesEdges }) : null),
          [graph, visibleKinds, showUsesEdges]
        );

        const pinnedNodes = useMemo(
          () => new Set(pinnedEvent ? pinnedEvent.activation.nodes : []),
          [pinnedEvent]
        );
        const pinnedEdges = useMemo(
          () => new Set(pinnedEvent ? pinnedEvent.activation.edges : []),
          [pinnedEvent]
        );

        const neighborhood = useMemo(() => {
          if (!selectedNodeId || !layout) return null;
          const set = new Set([selectedNodeId]);
          for (const e of layout.visibleEdges) {
            if (e.source === selectedNodeId) set.add(e.target);
            if (e.target === selectedNodeId) set.add(e.source);
          }
          return set;
        }, [selectedNodeId, layout]);

        const rfNodes = useMemo(() => {
          if (!layout) return [];
          return layout.visibleNodes.map((n) => {
            const hit = nodeHitAt.current.get(n.id);
            const liveHeat = hit !== undefined ? Math.max(0, 1 - (now - hit) / DECAY_MS) : 0;
            const heat = pinnedNodes.has(n.id) ? 1 : liveHeat;
            const ports = layout.portSides.get(n.id) || { source: Position.Right, target: Position.Left };
            return {
              id: n.id,
              type: "service",
              position: layout.positions.get(n.id) || { x: 0, y: 0 },
              data: {
                node: n,
                heat,
                count: nodeCounts.current.get(n.id) ?? 0,
                selected: n.id === selectedNodeId || pinnedNodes.has(n.id),
                faded: neighborhood !== null && !neighborhood.has(n.id),
                sourcePosition: ports.source,
                targetPosition: ports.target,
              },
            };
          });
        }, [layout, now, selectedNodeId, neighborhood, pinnedNodes]);

        const rfEdges = useMemo(() => {
          if (!layout) return [];
          return layout.visibleEdges.map((e) => {
            const hit = edgeHitAt.current.get(e.id);
            const liveHeat = hit !== undefined ? Math.max(0, 1 - (now - hit) / DECAY_MS) : 0;
            const heat = pinnedEdges.has(e.id) ? 1 : liveHeat;
            const hot = heat > 0.05;
            const faded =
              neighborhood !== null && !(e.source === selectedNodeId || e.target === selectedNodeId);
            const stroke = hot
              ? "var(--laika-pulse)"
              : e.kind === "flow"
                ? "var(--laika-muted)"
                : "var(--laika-line)";
            return {
              id: e.id,
              source: e.source,
              target: e.target,
              label: e.label,
              animated: hot,
              style: {
                stroke,
                strokeWidth: hot ? 1.5 + 1.5 * heat : e.kind === "flow" ? 1.3 : 1,
                strokeDasharray: e.kind === "uses" && !hot ? "3 4" : undefined,
                opacity: faded ? 0.12 : hot ? 1 : e.kind === "flow" ? 0.72 : 0.42,
              },
              labelStyle: { fill: hot ? "var(--laika-pulse)" : "var(--laika-muted)", fontSize: 9 },
              labelBgStyle: { fill: "var(--laika-background)", fillOpacity: 0.85 },
              markerEnd: { type: MarkerType.ArrowClosed, width: 12, height: 12, color: stroke },
            };
          });
        }, [layout, now, neighborhood, selectedNodeId, pinnedEdges]);

        const filteredEvents = useMemo(() => {
          const q = search.trim().toLowerCase();
          return events.filter((f) => {
            if (selectedNodeId && !f.activation.nodes.includes(selectedNodeId)) return false;
            if (!q) return true;
            const originStr = \`\${f.origin.skill ?? ""}:\${f.origin.handler ?? ""}\`.toLowerCase();
            const payloadStr = JSON.stringify(f.event.data ?? "").toLowerCase();
            return (
              f.event.type.toLowerCase().includes(q) ||
              f.event.source.toLowerCase().includes(q) ||
              originStr.includes(q) ||
              payloadStr.includes(q)
            );
          });
        }, [events, search, selectedNodeId]);

        const toggleKind = (kind) => {
          setVisibleKinds((prev) => {
            const next = new Set(prev);
            if (next.has(kind)) next.delete(kind);
            else next.add(kind);
            return next;
          });
        };

        return h(
          "div",
          { className: "viz-shell" },
          h(
            "header",
            { className: "viz-header" },
            h("span", { className: "viz-brand" }, "Laika Server Monitor"),
            h(
              "span",
              { className: "viz-status", "data-state": streamState },
              streamState === "open" ? "live" : streamState
            ),
            h(
              "div",
              { className: "viz-chips" },
              ALL_KINDS.map((kind) =>
                h(
                  "button",
                  {
                    key: kind,
                    type: "button",
                    className: "viz-chip",
                    "data-off": !visibleKinds.has(kind) ? "true" : "false",
                    style: { borderColor: KIND_COLOR[kind], color: KIND_COLOR[kind] },
                    onClick: () => toggleKind(kind),
                  },
                  kind
                )
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "viz-chip",
                  "data-off": showUsesEdges ? "false" : "true",
                  onClick: () => setShowUsesEdges((v) => !v),
                },
                "uses edges"
              )
            ),
            h("div", { className: "viz-spacer" }),
            h("span", { className: "viz-stat" }, \`\${events.length} events\`)
          ),
          h(
            "div",
            { className: "viz-main" },
            h(
              "div",
              { className: "viz-graph-pane" },
              graph
                ? h(
                    ReactFlow,
                    {
                      nodes: rfNodes,
                      edges: rfEdges,
                      nodeTypes,
                      fitView: true,
                      fitViewOptions: { padding: 0.15 },
                      minZoom: 0.2,
                      maxZoom: 2,
                      proOptions: { hideAttribution: true },
                      onNodeClick: (_ev, node) =>
                        setSelectedNodeId((cur) => (cur === node.id ? null : node.id)),
                      onPaneClick: () => {
                        setSelectedNodeId(null);
                        setPinnedEvent(null);
                      },
                    },
                    h(Background, { variant: BackgroundVariant.Dots, gap: 18, size: 1 }),
                    h(Controls, { showInteractive: false }),
                    h(MiniMap, {
                      pannable: true,
                      zoomable: true,
                      style: { background: "var(--laika-surface)", border: "1px solid var(--laika-line)" },
                      nodeColor: (n) => KIND_COLOR[n.data?.node?.kind] || "#d8a657",
                    })
                  )
                : h("div", { className: "viz-log-empty" }, "Loading server topology…")
            ),
            h("div", {
              className: "viz-divider",
              "data-dragging": dragging ? "true" : "false",
              onMouseDown: () => setDragging(true),
            }),
            h(
              "aside",
              { className: "viz-log-pane", style: { width: logWidth }, "aria-label": "Event log" },
              h(
                "div",
                { className: "viz-log-bar" },
                h("span", { className: "viz-log-title" }, "Event Log"),
                h("input", {
                  type: "search",
                  className: "viz-log-search",
                  placeholder: "Filter events, skills, payloads…",
                  value: search,
                  onChange: (e) => setSearch(e.target.value),
                }),
                selectedNodeId &&
                  h(
                    "button",
                    {
                      type: "button",
                      className: "viz-chip",
                      onClick: () => setSelectedNodeId(null),
                      title: "Clear node filter",
                    },
                    \`\${selectedNodeId} ×\`
                  ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "viz-chip",
                    onClick: () => setPaused((p) => !p),
                  },
                  paused ? "resume" : "pause"
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "viz-chip",
                    onClick: () => {
                      setEvents([]);
                      setPinnedEvent(null);
                    },
                  },
                  "clear"
                )
              ),
              h(
                "div",
                { className: "viz-log-list" },
                filteredEvents.length === 0
                  ? h("div", { className: "viz-log-empty" }, "No events matching filter.")
                  : filteredEvents.map((f) => {
                      const isPinned = pinnedEvent?.event?.id === f.event.id;
                      const originLabel = f.origin.skill
                        ? \`\${f.origin.skill}\${f.origin.handler ? ":" + f.origin.handler : ""}\`
                        : f.event.source;
                      const payload = formatPayload(f.event.data);
                      return h(
                        "div",
                        {
                          key: f.event.id,
                          className: "viz-event-card",
                          "data-pinned": isPinned ? "true" : "false",
                          onClick: () =>
                            setPinnedEvent((cur) => (cur?.event?.id === f.event.id ? null : f)),
                        },
                        h(
                          "div",
                          { className: "viz-event-head" },
                          h("span", { className: "viz-event-type" }, f.event.type),
                          f.replay && h("span", { className: "viz-event-replay" }, "replay"),
                          h("span", { className: "viz-event-time" }, formatTime(f.event.timestamp))
                        ),
                        h(
                          "div",
                          { className: "viz-event-meta" },
                          h("span", { className: "viz-event-origin" }, originLabel),
                          h("span", null, \`id: \${f.event.id.slice(-8)}\`),
                          f.event.causationId &&
                            h("span", null, \`← \${f.event.causationId.slice(-8)}\`)
                        ),
                        payload && h("pre", { className: "viz-event-data" }, payload)
                      );
                    })
              )
            )
          )
        );
      }

      createRoot(document.getElementById("root")).render(h(VisualizerApp));
    </script>
  </body>
</html>
`;

/** GET /api/viz — Backend Architecture Visualizer (`@xyflow/react`) + Live Event Log. */
export const getVizIndexHandler = Effect.succeed(
  HttpServerResponse.text(VIZ_INDEX_HTML, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  }),
).pipe(Effect.withSpan("http.get./api/viz"));
