import { fromPromiseTool, type AgentTool, type PromiseTool } from "../core/agent.tool";

/**
 * Where a plugin's tool becomes an agent tool: a tool a plugin shares
 * (./plugin-tools), a tool a handler hands to `ctx.agent.run`, and the
 * instruction-skill tools (./plugins.toolbox, `owner` unset: they are
 * core's). It keeps who owns the tool and whether it only reads.
 *
 * Every plugin tool goes through here and nowhere else, so a check on what a
 * tool may do has one place to wrap.
 */
export const bindPluginTool = (
  owner: string | undefined,
  tool: Omit<PromiseTool, "owner">,
): AgentTool =>
  fromPromiseTool({
    ...tool,
    ...(owner !== undefined ? { owner } : {}),
  });
