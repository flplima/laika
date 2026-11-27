import type { EventClass } from "@laika/shared/base-event.class";
import type { Trigger } from "./triggers";
import type { PluginRoute, RequestObserver } from "./plugins.context";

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
  /** HTTP routes this plugin serves; see {@link PluginRoute}. */
  readonly routes?: ReadonlyArray<PluginRoute>;
  /** Sees the headers of every HTTP request; see {@link RequestObserver}. */
  readonly onRequest?: RequestObserver;
  /** Capabilities a server must have to run this plugin's handlers; see {@link PluginOptions.requires}. */
  readonly requires?: ReadonlyArray<string>;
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
}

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
  return {
    name,
    description: options.description,
    emoji: options.emoji,
    handlers,
    events: options.events,
    clientEmittable: options.clientEmittable,
    mcpServers: options.mcpServers,
    routes: options.routes,
    onRequest: options.onRequest,
    ...(options.requires && options.requires.length > 0
      ? { requires: [...options.requires] }
      : {}),
  };
}

export const makePlugin = registerPlugin;
export const makeSkill = registerPlugin;
