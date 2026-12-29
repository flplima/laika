import { Duration, Effect } from "effect";
import {
  SIDEBAR_PANEL_MAX_ROWS,
  type SidebarPanel,
  type SidebarPanelContent,
  type SidebarPanelDot,
  type SidebarPanelRow,
} from "@laika/shared/sidebar";
import type { Plugin } from "./make-plugin";

/**
 * Panels a plugin adds to the apps' drawer (`registerPlugin(..., { sidebar })`,
 * served at `GET /api/sidebar`, http/routes/sidebar.ts).
 *
 * The provider runs on demand and is untrusted: it may be slow, throw or
 * answer nonsense. Each gets {@link SIDEBAR_PROVIDER_TIMEOUT}; one that fails
 * contributes no panel and is logged, the rest still answer.
 */

/** What a plugin's `sidebar` option is: called each time the drawer asks. */
export type SidebarProvider = () => Promise<
  SidebarPanelContent | ReadonlyArray<SidebarPanelContent> | null
>;

/** How long one provider gets before its panel is skipped. */
export const SIDEBAR_PROVIDER_TIMEOUT = Duration.seconds(3);

/** Longest `send` text kept. */
export const SIDEBAR_SEND_MAX_CHARS = 2000;

export interface SidebarProviderEntry {
  readonly plugin: string;
  readonly provide: SidebarProvider;
}

/**
 * The providers this server can call, in plugin order. A plugin whose
 * `requires` this server lacks is skipped (as its shared tools are).
 */
export const collectSidebarProviders = (
  plugins: ReadonlyArray<Pick<Plugin, "name" | "sidebar" | "requires">>,
  capabilities: ReadonlyArray<string>,
): { providers: SidebarProviderEntry[]; notes: string[] } => {
  const have = new Set(capabilities);
  const providers: SidebarProviderEntry[] = [];
  const notes: string[] = [];
  for (const plugin of plugins) {
    if (!plugin.sidebar) continue;
    const missing = (plugin.requires ?? []).filter((c) => !have.has(c));
    if (missing.length > 0) {
      notes.push(`${plugin.name}: sidebar panel not offered, needs ${missing.join(", ")}`);
      continue;
    }
    providers.push({ plugin: plugin.name, provide: plugin.sidebar });
  }
  return { providers, notes };
};

const DOTS: ReadonlyArray<SidebarPanelDot> = ["running", "waiting", "failed", "idle"];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const sanitizeRow = (raw: unknown): SidebarPanelRow | undefined => {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return undefined;
  const send =
    typeof raw.send === "string" && raw.send.length > 0
      ? raw.send.slice(0, SIDEBAR_SEND_MAX_CHARS)
      : undefined;
  return {
    id: raw.id,
    title: raw.title,
    detail: typeof raw.detail === "string" ? raw.detail : "",
    dot: DOTS.includes(raw.dot as SidebarPanelDot) ? (raw.dot as SidebarPanelDot) : "idle",
    ...(send ? { send } : {}),
  };
};

/** One panel from a provider's answer, or nothing when it has no title. */
const sanitizePanel = (plugin: string, raw: unknown): SidebarPanel | undefined => {
  if (!isRecord(raw) || typeof raw.title !== "string" || raw.title.trim() === "") {
    return undefined;
  }
  const rows = (Array.isArray(raw.rows) ? raw.rows : [])
    .map(sanitizeRow)
    .filter((r): r is SidebarPanelRow => r !== undefined)
    .slice(0, SIDEBAR_PANEL_MAX_ROWS);
  return { plugin, title: raw.title, rows };
};

/** Every panel a provider's answer holds, sanitized. */
export const sanitizePanels = (plugin: string, answer: unknown): SidebarPanel[] => {
  if (answer === null || answer === undefined) return [];
  const list = Array.isArray(answer) ? answer : [answer];
  return list
    .map((raw) => sanitizePanel(plugin, raw))
    .filter((p): p is SidebarPanel => p !== undefined);
};

/**
 * Calls every provider at once and gathers their panels in plugin order. A
 * provider that throws, times out or answers something malformed is logged
 * and contributes nothing.
 */
export const loadSidebarPanels = (
  providers: ReadonlyArray<SidebarProviderEntry>,
  timeout: Duration.Input = SIDEBAR_PROVIDER_TIMEOUT,
): Effect.Effect<SidebarPanel[]> =>
  Effect.forEach(
    providers,
    ({ plugin, provide }) =>
      Effect.tryPromise(async () => provide()).pipe(
        Effect.timeoutOption(timeout),
        Effect.flatMap((answer) =>
          answer._tag === "None"
            ? Effect.logWarning(`sidebar: ${plugin} timed out`).pipe(
                Effect.as([] as SidebarPanel[]),
              )
            : Effect.succeed(sanitizePanels(plugin, answer.value)),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning(`sidebar: ${plugin} failed`, cause).pipe(
            Effect.as([] as SidebarPanel[]),
          ),
        ),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((all) => all.flat()));
