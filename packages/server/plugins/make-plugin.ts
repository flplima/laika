import type { EventClass } from "@laika/shared/base-event.class";
import type { Trigger } from "./triggers";
import type { PluginRoute, RequestObserver, SharedPluginTool } from "./plugins.context";
import { callModesError, type CallMode } from "./plugins.call";
import { TOOL_POLICIES } from "../actions/actions.gate";
import type { SidebarProvider } from "./plugin-sidebar";

export interface Plugin {
  readonly name: string;
  /**
   * One-line, human-facing explanation of what this plugin does — surfaced by
   * the introspection tools (e.g. when the user asks "what can you do?").
   * Prefer this over relying on code comments.
   */
  readonly description?: string;
  readonly handlers: Record<string, Trigger>;
  /**
   * One emoji for this plugin, shown by the composer next to the words that
   * routed a draft here. Purely an affordance — nothing behaves differently
   * with or without it, which is why it defaults to none rather than to some
   * generic placeholder that would imply meaning it does not have.
   */
  readonly emoji?: string;
  /**
   * Plugin-defined event classes registered into the EventRegistry at load
   * time. Including a class in this list makes it survivable across reloads
   * and decode-able on the wire.
   */
  readonly events?: ReadonlyArray<EventClass<any>>;
  /**
   * Plugin-defined event types the client is allowed to submit via POST
   * /events. Added to CLIENT_EMITTABLE at load time.
   */
  readonly clientEmittable?: ReadonlyArray<EventClass<any>>;
  /**
   * Remote MCP server URLs (HTTP transport) this plugin uses. Their tools are
   * resolved on demand via the handler's `mcp` capability (`ctx.mcp.connect()`)
   * and handed to `ctx.agent.run`. OAuth is surfaced to the user as a link.
   */
  readonly mcpServers?: ReadonlyArray<string>;
  /**
   * For an MCP server that takes a token instead of OAuth: its URL → the name
   * of the environment variable that holds the token. While the variable is
   * set, the server is reached with `Authorization: Bearer <token>` and nobody
   * is asked to sign in; unset, it falls back to OAuth.
   */
  readonly mcpTokenEnv?: Readonly<Record<string, string>>;
  /** HTTP routes this plugin serves; see {@link PluginRoute}. */
  readonly routes?: ReadonlyArray<PluginRoute>;
  /** Sees the headers of every HTTP request; see {@link RequestObserver}. */
  readonly onRequest?: RequestObserver;
  /** Capabilities a server must have to run this plugin's handlers; see {@link PluginOptions.requires}. */
  readonly requires?: ReadonlyArray<string>;
  /** Tools shared with the main agent and her threads; see {@link PluginOptions.tools}. */
  readonly tools?: ReadonlyArray<SharedPluginTool>;
  /** Kinds of live voice call; see {@link PluginOptions.calls}. */
  readonly calls?: ReadonlyArray<CallMode>;
  /** Panel(s) for the apps' drawer; see {@link PluginOptions.sidebar}. */
  readonly sidebar?: SidebarProvider;
}

export type Skill = Plugin;

export interface PluginOptions {
  /** One-line description of the plugin, surfaced by the introspection tools. */
  readonly description?: string;
  /** One emoji the composer shows beside the words that routed a draft here. */
  readonly emoji?: string;
  readonly events?: ReadonlyArray<EventClass<any>>;
  readonly clientEmittable?: ReadonlyArray<EventClass<any>>;
  /** Remote MCP server URLs (HTTP transport) this plugin uses. */
  readonly mcpServers?: ReadonlyArray<string>;
  /**
   * For an MCP server that takes a token instead of OAuth: its URL → the name
   * of the environment variable that holds the token. While the variable is
   * set, the server is reached with `Authorization: Bearer <token>` and nobody
   * is asked to sign in; unset, it falls back to OAuth.
   */
  readonly mcpTokenEnv?: Readonly<Record<string, string>>;
  /**
   * HTTP routes this plugin serves: OAuth callbacks, webhooks, anything a
   * third party has to call. Paths are absolute and must start with `/api/`
   * (behind your auth proxy) or `/public/` (left open: verify the caller
   * yourself, e.g. with a signature). A core route with the same path wins.
   */
  readonly routes?: ReadonlyArray<PluginRoute>;
  /**
   * Called with the headers of every HTTP request the server receives, before
   * it is handled. For picking up something an auth proxy forwards, such as a
   * user's access token. Must be fast and must not throw.
   */
  readonly onRequest?: RequestObserver;
  /**
   * Capabilities (`LAIKA_CAPABILITIES`, plus `macos`/`linux` from the
   * platform) a server must have, all of them, to run this plugin's
   * handlers. Every server still loads the plugin and routes to it; one that
   * lacks them asks a connected peer that has them to run the handler, or
   * tells the user none can right now. See the server README, "capabilities".
   */
  readonly requires?: ReadonlyArray<string>;
  /**
   * Tools this plugin shares with Laika: the main agent can call them, and so
   * can her threads (a thread spawned without a `tools` list gets them all).
   * Each is offered as `<plugin>__<name>` (`[a-z][a-z0-9_]*`, unique in the
   * plugin), its description prefixed with the plugin's name. `execute(args,
   * ctx)` gets the plugin's capabilities; a thrown error becomes the tool's
   * error result. A server without this plugin's `requires` does not offer
   * them. `policy` says what a tool may do without asking: `free`, `ask`
   * (each call waits for the user's Approve, until they press "Always
   * allow"), `always-ask` (each call waits, and no rule lets it run) or
   * `never`; unset, `free` for a
   * `readOnly` tool, else `LAIKA_TOOL_POLICY_DEFAULT`. A tool with
   * `visibility: "plugin"` is offered to no one else:
   * the plugin's own handlers get it from `ctx.ownTools()`. See
   * plugins/plugin-tools.ts.
   */
  readonly tools?: ReadonlyArray<SharedPluginTool>;
  /**
   * Kinds of live voice call this plugin defines, offered to clients as
   * `<plugin>__<id>`. A mode may list only `readOnly` tools, its own or
   * another plugin's. A server without this plugin's `requires` does not
   * offer them. See plugins/plugins.call.ts.
   */
  readonly calls?: ReadonlyArray<CallMode>;
  /**
   * A panel (or several) this plugin adds to the apps' drawer, under the
   * conversation and its threads: a titled list of rows, each a title, one
   * muted line and a state dot. Called on demand, each time a drawer opens
   * (`GET /api/sidebar`), so it shows how things are now. May be slow (3 s,
   * then it is skipped) or throw (logged, no panel). Answer `null` for none.
   * A server without this plugin's `requires` does not call it. See
   * plugins/plugin-sidebar.ts.
   */
  readonly sidebar?: SidebarProvider;
}

/** A shared tool's own name: what goes after `<plugin>__`. */
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;

export type SkillOptions = PluginOptions;

/**
 * Grapheme count, so a multi-codepoint emoji (a ZWJ sequence, a flag, a skin
 * tone) counts as the one character a reader sees. `.length` would call 🌦️ two
 * and 👩‍💻 five, and rejecting those would be wrong.
 */
const countGraphemes = (value: string): number => {
  const Seg = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Seg) return [...value].length;
  return [...new Seg(undefined, { granularity: "grapheme" }).segment(value)]
    .length;
};

/**
 * Factory for a plugin. Returns a `Plugin` object the loader can register.
 *
 * @example
 *   export default registerPlugin('english', {
 *     translate: onMessage(['translate this'], async ({ ai, reply }) => {
 *       await reply(await ai.generateText('...'));
 *     }),
 *   });
 */
export function registerPlugin(
  name: string,
  handlers: Record<string, Trigger>,
  options: PluginOptions = {},
): Plugin {
  if (!name || /[^a-z0-9_-]/.test(name)) {
    throw new Error(
      `Skill name "${name}" must be lowercase alphanumeric / hyphen / underscore`,
    );
  }
  for (const key of Object.keys(handlers)) {
    if (!handlers[key] || typeof handlers[key] !== "object") {
      throw new Error(`Skill "${name}" handler "${key}" must be a trigger`);
    }
  }
  if (options.emoji !== undefined && countGraphemes(options.emoji) !== 1) {
    throw new Error(
      `Skill "${name}" emoji must be exactly one emoji (got ${JSON.stringify(options.emoji)})`,
    );
  }
  for (const route of options.routes ?? []) {
    if (!/^\/(api|public)\/[^?#]+$/.test(route.path)) {
      throw new Error(
        `Skill "${name}" route "${route.path}" must start with /api/ or /public/`,
      );
    }
  }
  for (const cap of options.requires ?? []) {
    if (typeof cap !== "string" || !/^[a-z0-9][a-z0-9_.-]*$/i.test(cap)) {
      throw new Error(
        `Skill "${name}" requires ${JSON.stringify(cap)}: a capability is a plain name like "mac-apps"`,
      );
    }
  }
  const toolNames = new Set<string>();
  for (const tool of options.tools ?? []) {
    if (!tool || typeof tool.execute !== "function" || !tool.description?.trim()) {
      throw new Error(
        `Skill "${name}" tool ${JSON.stringify(tool?.name)} needs a description and an execute function`,
      );
    }
    const full = `${name}__${tool.name}`;
    if (!TOOL_NAME_RE.test(tool.name) || full.length > 64) {
      throw new Error(
        `Skill "${name}" tool "${tool.name}" must match [a-z][a-z0-9_]* and "${full}" fit in 64 characters`,
      );
    }
    if (toolNames.has(tool.name)) {
      throw new Error(`Skill "${name}" has two tools named "${tool.name}"`);
    }
    if (
      tool.visibility !== undefined &&
      tool.visibility !== "shared" &&
      tool.visibility !== "plugin"
    ) {
      throw new Error(
        `Skill "${name}" tool "${tool.name}" visibility must be "shared" or "plugin"`,
      );
    }
    if (tool.policy !== undefined && !TOOL_POLICIES.includes(tool.policy)) {
      throw new Error(
        `Skill "${name}" tool "${tool.name}" policy must be "free", "ask", "always-ask" or "never" (got ${JSON.stringify(tool.policy)})`,
      );
    }
    if (tool.readOnly === true && (tool.policy === "ask" || tool.policy === "always-ask")) {
      throw new Error(
        `Skill "${name}" tool "${tool.name}" is readOnly, so it runs without asking: drop readOnly or policy "${tool.policy}"`,
      );
    }
    if (tool.redact !== undefined && typeof tool.redact !== "function") {
      throw new Error(`Skill "${name}" tool "${tool.name}" redact must be a function`);
    }
    if (tool.title !== undefined && (typeof tool.title !== "string" || !tool.title.trim())) {
      throw new Error(`Skill "${name}" tool "${tool.name}" title must be a non-empty string`);
    }
    toolNames.add(tool.name);
  }
  if (options.sidebar !== undefined && typeof options.sidebar !== "function") {
    throw new Error(`Skill "${name}" sidebar must be a function`);
  }
  const callsError = callModesError(name, options.calls ?? [], options.tools ?? []);
  if (callsError) throw new Error(callsError);
  return {
    name,
    description: options.description,
    ...(options.calls && options.calls.length > 0 ? { calls: [...options.calls] } : {}),
    ...(options.tools && options.tools.length > 0 ? { tools: [...options.tools] } : {}),
    ...(options.sidebar ? { sidebar: options.sidebar } : {}),
    emoji: options.emoji,
    handlers,
    events: options.events,
    clientEmittable: options.clientEmittable,
    mcpServers: options.mcpServers,
    mcpTokenEnv: options.mcpTokenEnv,
    routes: options.routes,
    onRequest: options.onRequest,
    ...(options.requires && options.requires.length > 0
      ? { requires: [...options.requires] }
      : {}),
  };
}

export const makePlugin = registerPlugin;
export const makeSkill = registerPlugin;
