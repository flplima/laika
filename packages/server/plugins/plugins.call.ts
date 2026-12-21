import type { CallEndReason, CallModeView, CallSpeaker } from "@laika/shared/call";
import type { Plugin } from "./make-plugin";
import type { HandlerContextBase, SharedPluginTool } from "./plugins.context";

/**
 * Call modes: the kinds of live voice call plugins define
 * (`registerPlugin(..., { calls })`). The server owns the call itself
 * (`calls/`); a mode says what it is about, how long it lasts, what the model
 * may look up, and what to do with it afterwards.
 *
 * **A call only reads.** Speech is misheard and nobody confirms anything on a
 * call, so its tools must be `readOnly`. Checked when plugins load (here) and
 * again when a call's tools are built (`calls/calls.tools.ts`).
 */

/** What `briefing` gets: a handler's usual context, without `reply`. */
export type CallBriefingCtx = Omit<HandlerContextBase, "reply">;
/** What `onEnded` gets: the same, plus `reply` to post to the chat. */
export type CallEndedCtx = HandlerContextBase;

export interface CallBookmark {
  readonly category: string;
  readonly summary: string;
  readonly atSec: number;
}

export interface EndedCall {
  readonly callId: string;
  /** The mode's full id, `<plugin>__<id>`. */
  readonly mode: string;
  readonly reason: CallEndReason;
  /** Epoch ms. */
  readonly startedAt: number;
  readonly durationSec: number;
  readonly transcript: ReadonlyArray<{
    readonly speaker: CallSpeaker;
    readonly text: string;
    readonly atSec: number;
  }>;
  /** What the model saved with `bookmark_insight`. */
  readonly bookmarks: ReadonlyArray<CallBookmark>;
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly atSec: number;
    readonly ok: boolean;
  }>;
}

export interface CallMode {
  /** `[a-z][a-z0-9-]*`; clients see `<plugin>__<id>`. */
  readonly id: string;
  readonly title: string;
  /** BCP-47: "en-US", "pt-BR". */
  readonly language: string;
  readonly durationSec: number;
  /** How far the user can push the limit, in total. Default 0. */
  readonly maxExtendSec?: number;
  /**
   * Parts of the call, in order. `at` is a fraction (0..1) of the limit;
   * `nudge` is told to the model, silently, when the part begins.
   */
  readonly phases?: ReadonlyArray<{
    readonly id: string;
    /** What a person reads. Default: the id. */
    readonly title?: string;
    readonly at: number;
    readonly nudge: string;
  }>;
  /** Full names (`<plugin>__<tool>`) of `readOnly` tools the model may call. */
  readonly tools?: ReadonlyArray<string>;
  /** The system prompt, and any context to start from. Runs before every call. */
  readonly briefing: (
    ctx: CallBriefingCtx,
  ) => Promise<{ readonly system: string; readonly context?: string }>;
  /** Runs after the call, however it ended. A throw is logged. */
  readonly onEnded?: (call: EndedCall, ctx: CallEndedCtx) => Promise<void>;
}

export interface ExportedCallMode {
  /** `<plugin>__<id>`. */
  readonly id: string;
  readonly plugin: string;
  readonly mode: CallMode;
}

export const callModeId = (plugin: string, id: string): string => `${plugin}__${id}`;

export const viewCallMode = (entry: ExportedCallMode): CallModeView => ({
  id: entry.id,
  plugin: entry.plugin,
  title: entry.mode.title,
  language: entry.mode.language,
  durationSec: entry.mode.durationSec,
  maxExtendSec: entry.mode.maxExtendSec ?? 0,
  phases: (entry.mode.phases ?? []).map(({ id, title }) => ({ id, title: title ?? id })),
});

/**
 * The mode `ctx.call.invite(mode)` names: one of the calling plugin's own,
 * by its short id, among the modes this server offers. Or why not.
 */
export const resolveInviteMode = (
  plugin: string,
  mode: string,
  offered: ReadonlyArray<ExportedCallMode>,
): { readonly id: string; readonly title: string } | { readonly error: string } => {
  const id = callModeId(plugin, mode);
  const entry = offered.find((m) => m.id === id && m.plugin === plugin);
  if (entry) return { id, title: entry.mode.title };
  const own = offered.filter((m) => m.plugin === plugin).map((m) => m.mode.id);
  return {
    error:
      `call.invite: plugin "${plugin}" has no call mode "${mode}" on this server` +
      (own.length > 0 ? ` (its modes: ${own.join(", ")})` : ""),
  };
};

const MODE_ID_RE = /^[a-z][a-z0-9-]*$/;

/** The listed tools that exist and are not read-only. */
const writingTools = (
  mode: CallMode,
  known: ReadonlyMap<string, Pick<SharedPluginTool, "readOnly">>,
): string[] =>
  (mode.tools ?? []).filter((name) => {
    const tool = known.get(name);
    return tool !== undefined && tool.readOnly !== true;
  });

const toolsOf = (
  plugins: ReadonlyArray<Pick<Plugin, "name" | "tools">>,
): Map<string, SharedPluginTool> =>
  new Map(plugins.flatMap((p) => (p.tools ?? []).map((t) => [`${p.name}__${t.name}`, t] as const)));

const notReadOnly = (names: ReadonlyArray<string>): string =>
  `lists ${names.join(", ")}, not marked readOnly: a call may only read`;

/**
 * What is wrong with a plugin's own call modes, or null. Its own tools are
 * checked here; another plugin's in {@link collectCallModes}, once every
 * plugin has loaded.
 */
export const callModesError = (
  plugin: string,
  modes: ReadonlyArray<CallMode>,
  tools: ReadonlyArray<SharedPluginTool>,
): string | null => {
  const known = toolsOf([{ name: plugin, tools }]);
  const seen = new Set<string>();
  for (const mode of modes) {
    const at = `Skill "${plugin}" call mode "${mode?.id}"`;
    if (!mode || typeof mode.id !== "string" || !MODE_ID_RE.test(mode.id)) {
      return `${at} must match [a-z][a-z0-9-]*`;
    }
    if (seen.has(mode.id)) return `${at} is defined twice`;
    seen.add(mode.id);
    if (!mode.title?.trim() || !mode.language?.trim()) return `${at} needs a title and a language`;
    if (typeof mode.briefing !== "function") return `${at} needs a briefing function`;
    if (!(Number.isFinite(mode.durationSec) && mode.durationSec > 0)) {
      return `${at} needs a durationSec above 0`;
    }
    const extend = mode.maxExtendSec ?? 0;
    if (!(Number.isFinite(extend) && extend >= 0)) return `${at} maxExtendSec must be 0 or more`;
    let last = -1;
    for (const phase of mode.phases ?? []) {
      if (!(phase.at >= 0 && phase.at < 1 && phase.at > last)) {
        return `${at} phase "${phase.id}": \`at\` must be a fraction from 0 to 1, in ascending order`;
      }
      last = phase.at;
      const { title } = phase;
      if (title !== undefined && (typeof title !== "string" || !title.trim())) {
        return `${at} phase "${phase.id}": \`title\` must be a non-empty string`;
      }
    }
    const writing = writingTools(mode, known);
    if (writing.length > 0) return `${at} ${notReadOnly(writing)}`;
  }
  return null;
};

/**
 * The call modes this server offers, over every loaded plugin. `errors` are
 * modes refused for a tool that can write; `notes` say what else was left out.
 */
export const collectCallModes = (
  plugins: ReadonlyArray<Pick<Plugin, "name" | "tools" | "requires" | "calls">>,
  capabilities: ReadonlyArray<string>,
): { modes: ExportedCallMode[]; errors: string[]; notes: string[] } => {
  const known = toolsOf(plugins);
  const have = new Set(capabilities);
  const byId = new Map<string, ExportedCallMode>();
  const errors: string[] = [];
  const notes: string[] = [];
  for (const plugin of plugins) {
    if (!plugin.calls?.length) continue;
    const missing = (plugin.requires ?? []).filter((c) => !have.has(c));
    if (missing.length > 0) {
      notes.push(`${plugin.name}: calls not offered, needs ${missing.join(", ")}`);
      continue;
    }
    for (const mode of plugin.calls) {
      const id = callModeId(plugin.name, mode.id);
      const writing = writingTools(mode, known);
      if (writing.length > 0) {
        errors.push(`call mode ${id} rejected: it ${notReadOnly(writing)}`);
        continue;
      }
      if (byId.has(id)) {
        notes.push(`${plugin.name}: call mode ${id} ignored, ${byId.get(id)!.plugin} already has it`);
        continue;
      }
      byId.set(id, { id, plugin: plugin.name, mode });
    }
  }
  return { modes: [...byId.values()], errors, notes };
};
