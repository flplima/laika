import type { AgentTool } from "../core/agent.tool";
import { bindPluginTool } from "./plugin-tool.binding";
import { makeSkillDocTools, type SkillDoc } from "./plugin-docs";
import { makePluginToolbox, type ExportedPluginTool } from "./plugin-tools";
import type { HandlerContextBase } from "./plugins.context";

/**
 * The main agent's toolbox, so what a thread may get (docs/agent-threads.md
 * §8): the instruction-skill tools (`find_skills`, `load_skill`,
 * `read_skill_file`, `run_script`) and the tools code plugins share
 * (./plugin-tools). The thread tools (`spawn_thread`, …) are not in it: they
 * are the main agent's alone.
 *
 * Built fresh per run, so `run_script`'s "load the skill first" rule holds
 * per run.
 */
export interface ToolboxSource {
  readonly docs: ReadonlyArray<SkillDoc>;
  readonly search: (query: string) => Promise<ReadonlyArray<SkillDoc>>;
  readonly pluginTools: ReadonlyArray<ExportedPluginTool>;
  /** A plugin's capabilities, for its tools' `execute(args, ctx)`. */
  readonly ctxFor: (plugin: string) => HandlerContextBase;
}

const SKILL_DOC_TOOL_NAMES: ReadonlyArray<string> = makeSkillDocTools([]).map(
  (t) => t.name,
);

/** Every tool name the toolbox can hold: what `spawn_thread` accepts. */
export const toolboxNames = (source: Pick<ToolboxSource, "pluginTools">): string[] => [
  ...SKILL_DOC_TOOL_NAMES,
  ...source.pluginTools.map((t) => t.name),
];

/**
 * The agent tools for one run. `only`: the names wanted (a thread's
 * `tools`); all of them when omitted. When the plugin tools are many enough
 * to be found rather than sent, `find_skills` comes along to find them.
 */
export const makeToolbox = (
  source: ToolboxSource,
  only?: ReadonlyArray<string>,
): AgentTool[] => {
  const wanted = only ? new Set(only) : null;
  const plugins = wanted
    ? source.pluginTools.filter((t) => wanted.has(t.name))
    : source.pluginTools;
  const box = makePluginToolbox(plugins, source.ctxFor);
  const docTools = makeSkillDocTools(source.docs, {
    search: source.search,
    ...(box.search ? { tools: box.search } : {}),
  })
    .filter(
      (t) => !wanted || wanted.has(t.name) || (box.search && t.name === "find_skills"),
    )
    .map((t) => bindPluginTool(undefined, t));
  return [...docTools, ...box.tools];
};
