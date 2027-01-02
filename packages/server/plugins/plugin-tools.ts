import { Effect } from "effect";
import { runToolCall, toJSONSchema, type AgentTool } from "../core/agent.tool";
import { AgentToolError } from "../runtime/runtime.errors";
import { bindPluginTool } from "./plugin-tool.binding";
import type { HandlerContextBase, PluginTool, SharedPluginTool } from "./plugins.context";
import type { Plugin } from "./make-plugin";

/**
 * Tools a code plugin shares with Laika (`registerPlugin(..., { tools })`).
 *
 * A plugin's handlers keep their own tools inside their own `agent.run`;
 * these are the ones it offers to everyone else: the main agent (the
 * fallback responder) and the threads it spawns (docs/agent-threads.md §8).
 *
 * - **Names** are `<plugin>__<tool>`. Not `<plugin>.<tool>`: Anthropic and
 *   OpenAI accept only `[a-zA-Z0-9_-]` in a tool name, so a dot is refused.
 * - **`requires`**: a plugin whose capabilities this server lacks offers no
 *   tools here. Calling a tool on the peer that has them is not done (yet).
 * - **Collisions**: the first plugin to claim a name keeps it, as with routes.
 * - **`visibility: "plugin"`**: registered under its id like the others, but
 *   offered to no one else (not the main agent, threads, `use_tool`,
 *   `find_skills` or call modes). Its plugin's handlers get it, with the
 *   shared ones, from `ctx.ownTools()`.
 * - **Many tools**: up to {@link PLUGIN_TOOLS_INLINE} go to the model as
 *   tools of their own. Past that, the model gets one `use_tool` instead and
 *   finds the rest with `find_skills`, which then also returns tools with
 *   their parameters: dozens of schemas in every turn cost tokens on every
 *   message, and most messages need none of them.
 */

/** Separator between a plugin's name and its tool's. */
export const PLUGIN_TOOL_SEP = "__";

/** Most plugin tools sent to the model as tools of their own. */
export const PLUGIN_TOOLS_INLINE = 12;

/**
 * What the main agent is told when it has plugin tools. Without it a model
 * answers a question about the user's own life from the last few messages,
 * or makes the answer up, and never opens the tools that hold it.
 */
export const PLUGIN_TOOLS_PROMPT = `
  Your plugin tools read the user's own data: their notes, tasks, calendar
  and the like. When a question is about the user's own life (a project, a
  plan, a trip, a task, work, a person, a date), look it up with those tools
  before you answer, even when earlier messages seem to hold the answer: they
  may be old, or about something else. Try more than one tool when the first
  finds nothing (notes, then tasks). Answer from what you found; when the
  tools have nothing on it, say that instead of guessing.
`;

/** The name a plugin tool is offered under. */
export const sharedToolName = (plugin: string, tool: string): string =>
  `${plugin}${PLUGIN_TOOL_SEP}${tool}`;

export interface ExportedPluginTool {
  /** `<plugin>__<tool>`. */
  readonly name: string;
  readonly plugin: string;
  /** What the model reads: `[plugin <name>] <the tool's description>`. */
  readonly description: string;
  readonly tool: SharedPluginTool;
}

/**
 * Every tool the loaded plugins register that this server can run, shared
 * or for their own plugin only (`visibility: "plugin"`), each under its id
 * `<plugin>__<tool>`. `notes` says what was left out and why, for the boot
 * log.
 */
export const collectRegisteredTools = (
  plugins: ReadonlyArray<Pick<Plugin, "name" | "tools" | "requires">>,
  capabilities: ReadonlyArray<string>,
): { tools: ExportedPluginTool[]; notes: string[] } => {
  const have = new Set(capabilities);
  const byName = new Map<string, ExportedPluginTool>();
  const notes: string[] = [];
  for (const plugin of plugins) {
    if (!plugin.tools?.length) continue;
    const missing = (plugin.requires ?? []).filter((c) => !have.has(c));
    if (missing.length > 0) {
      notes.push(
        `${plugin.name}: ${plugin.tools.length} tool(s) not offered, needs ${missing.join(", ")}`,
      );
      continue;
    }
    for (const tool of plugin.tools) {
      const name = sharedToolName(plugin.name, tool.name);
      if (tool.policy === "never") {
        notes.push(`${plugin.name}: tool ${name} not offered, its policy is never`);
        continue;
      }
      const taken = byName.get(name);
      if (taken) {
        notes.push(`${plugin.name}: tool ${name} ignored, ${taken.plugin} already offers it`);
        continue;
      }
      byName.set(name, {
        name,
        plugin: plugin.name,
        description: `[plugin ${plugin.name}] ${tool.description}`,
        tool,
      });
    }
  }
  return { tools: [...byName.values()], notes };
};

/** Whether a registered tool is offered beyond its own plugin. */
export const isSharedTool = (t: ExportedPluginTool): boolean =>
  (t.tool.visibility ?? "shared") === "shared";

/**
 * Every tool the loaded plugins share that this server can offer: the
 * registered ones minus those a plugin keeps for itself.
 */
export const collectPluginTools = (
  plugins: ReadonlyArray<Pick<Plugin, "name" | "tools" | "requires">>,
  capabilities: ReadonlyArray<string>,
): { tools: ExportedPluginTool[]; notes: string[] } => {
  const { tools, notes } = collectRegisteredTools(plugins, capabilities);
  return { tools: tools.filter(isSharedTool), notes };
};

/**
 * A plugin's own registered tools, shared and `visibility: "plugin"` alike,
 * under their bare names and bound to `ctx`: what `ctx.ownTools()` returns.
 * Each call goes through the gate (./plugin-tool.binding) as any other
 * call of a registered tool does: an `ask` tool is parked, not run. `run`
 * runs that Effect on the handler's runtime.
 */
export const bindOwnTools = (
  plugin: string,
  tools: ReadonlyArray<SharedPluginTool>,
  ctx: HandlerContextBase,
  run: <A>(effect: Effect.Effect<A, AgentToolError>) => Promise<A>,
): PluginTool[] =>
  tools
    .filter((t) => t.policy !== "never")
    .map((t) => {
      const bound = bindPluginTool(
        plugin,
        { ...toolFields(t), name: t.name, execute: (args) => t.execute(args, ctx) },
        { kind: "plugin", id: sharedToolName(plugin, t.name) },
      );
      return {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        inputSchemaJSON: t.inputSchemaJSON,
        ...(t.readOnly !== undefined ? { readOnly: t.readOnly } : {}),
        // Already gated: the registry binds it again for `ctx.agent.run` as
        // a tool that runs (policy `free`), so it is not parked twice.
        policy: "free" as const,
        execute: (args) => run(bound.execute(args)),
      };
    });

/** The fields of a registered tool the binding reads, beyond its name and execute. */
const toolFields = (t: SharedPluginTool) => ({
  description: t.description,
  parameters: t.parameters,
  inputSchemaJSON: t.inputSchemaJSON,
  ...(t.readOnly !== undefined ? { readOnly: t.readOnly } : {}),
  ...(t.policy !== undefined ? { policy: t.policy } : {}),
  ...(t.title !== undefined ? { title: t.title } : {}),
  ...(t.redact !== undefined ? { redact: t.redact } : {}),
});

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

/** The tools matching a query's words, most words matched first. */
export const searchPluginTools = (
  tools: ReadonlyArray<ExportedPluginTool>,
  query: string,
): ExportedPluginTool[] => {
  const wanted = words(query);
  if (wanted.length === 0) return [];
  return tools
    .map((t) => {
      const hay = words(`${t.name.replace(/_/g, " ")} ${t.description}`);
      return { t, score: wanted.filter((w) => hay.some((h) => h.startsWith(w))).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.t);
};

const parametersOf = (tool: SharedPluginTool): Record<string, unknown> =>
  tool.inputSchemaJSON ??
  (tool.parameters ? toJSONSchema(tool.parameters) : { type: "object", properties: {} });

/** What `find_skills` says about a tool when they are found, not sent. */
export const describeFoundTool = (t: ExportedPluginTool) => ({
  tool: t.name,
  description: t.description,
  parameters: parametersOf(t.tool),
  call: `use_tool with name "${t.name}" and these args`,
});

/** One plugin tool as an agent tool; `ctxFor` gives its plugin's capabilities. */
const bridge = (
  t: ExportedPluginTool,
  ctxFor: (plugin: string) => HandlerContextBase,
): AgentTool =>
  bindPluginTool(
    t.plugin,
    {
      ...toolFields(t.tool),
      name: t.name,
      description: t.description,
      execute: (args) => t.tool.execute(args, ctxFor(t.plugin)),
    },
    { kind: "plugin", id: t.name },
  );

export interface PluginToolbox {
  /** What goes to `agent.run`. */
  readonly tools: ReadonlyArray<AgentTool>;
  /** For `find_skills`, when the tools are found rather than sent. */
  readonly search?: (query: string) => ReadonlyArray<ExportedPluginTool>;
}

/**
 * The agent tools for a set of plugin tools: each as its own tool, or, past
 * {@link PLUGIN_TOOLS_INLINE}, one `use_tool` plus a search for `find_skills`.
 */
export const makePluginToolbox = (
  tools: ReadonlyArray<ExportedPluginTool>,
  ctxFor: (plugin: string) => HandlerContextBase,
  inline = PLUGIN_TOOLS_INLINE,
): PluginToolbox => {
  if (tools.length === 0) return { tools: [] };
  if (tools.length <= inline) return { tools: tools.map((t) => bridge(t, ctxFor)) };

  // Pinned tools stay tools of their own; the rest are found, then called.
  const pinned = tools.filter((t) => t.tool.pinned).map((t) => bridge(t, ctxFor));
  tools = tools.filter((t) => !t.tool.pinned);
  if (tools.length === 0) return { tools: pinned };

  const bridged = new Map(tools.map((t) => [t.name, bridge(t, ctxFor)]));
  const useTool: AgentTool<{ name: string; args?: unknown }> = {
    name: "use_tool",
    description:
      "Call one of your plugin tools by `name`, with its `args`. find_skills " +
      "finds them, with their parameters. Your plugin tools: " +
      `${tools.map((t) => t.name).join(", ")}.`,
    inputSchemaJSON: {
      type: "object",
      properties: {
        name: { type: "string", description: "The tool, as <plugin>__<tool>." },
        args: { type: "object", description: "Its arguments." },
      },
      required: ["name"],
    },
    execute: ({ name, args }) =>
      Effect.gen(function* () {
        const ran = yield* runToolCall((n) => bridged.get(n), name, args ?? {});
        if (ran.ok) return ran.output;
        switch (ran.kind) {
          case "unknown":
            return yield* new AgentToolError({
              tool: "use_tool",
              message: `No plugin tool "${name}". find_skills lists them.`,
            });
          case "invalid_args":
            return yield* new AgentToolError({ tool: name, message: ran.message });
          case "failed":
            return yield* ran.error;
        }
      }),
  };
  return {
    tools: [...pinned, useTool as AgentTool],
    search: (query) => searchPluginTools(tools, query),
  };
};

/**
 * The pinned tools other plugins share, as agent tools for one plugin's own
 * agent: not its own (it has `ctx.ownTools()` for those), nor one whose name
 * it was already given.
 */
export const pinnedToolsFor = (
  plugin: string,
  given: ReadonlyArray<Pick<AgentTool, "name">>,
  shared: ReadonlyArray<ExportedPluginTool>,
  ctxFor: (plugin: string) => HandlerContextBase,
): AgentTool[] => {
  const names = new Set(given.map((t) => t.name));
  return shared
    .filter((t) => t.tool.pinned && t.plugin !== plugin && !names.has(t.name))
    .map((t) => bridge(t, ctxFor));
};
