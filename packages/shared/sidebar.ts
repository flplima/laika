/**
 * Panels a plugin adds to the drawer, as the server and the apps exchange
 * them (`GET /api/sidebar`; server: packages/server/http/routes/sidebar.ts).
 *
 * The drawer lists the conversation and its threads. A plugin can add a
 * panel under them: a titled group of rows, each a title, one muted line and
 * a state dot, like a thread's row. The app asks for the panels each time
 * the drawer opens, so a row shows how things are now, not a stored state.
 *
 * A row can carry `send`: text the app sends as a message of the user's when
 * the row is tapped (then it closes the drawer), which routes like anything
 * typed. A row without it is only read.
 */

/** The row's dot, the thread rows' colours: running green, waiting orange, failed red, else grey. */
export type SidebarPanelDot = "running" | "waiting" | "failed" | "idle";

export interface SidebarPanelRow {
  /** Unique within its panel. */
  readonly id: string;
  readonly title: string;
  /** One muted line under the title. */
  readonly detail: string;
  readonly dot: SidebarPanelDot;
  /** Sent as the user's message when the row is tapped. Absent: the row does nothing. */
  readonly send?: string;
}

/** What a plugin's `sidebar` provider answers: one group of rows. */
export interface SidebarPanelContent {
  /** The group's heading, e.g. `Terminals`. */
  readonly title: string;
  readonly rows: ReadonlyArray<SidebarPanelRow>;
}

/** A panel as the route sends it: the provider's content, and whose it is. */
export interface SidebarPanel extends SidebarPanelContent {
  /** The plugin's name; with the title, the panel's identity. */
  readonly plugin: string;
}

/** `GET /api/sidebar`. */
export interface SidebarPanelsResponse {
  readonly panels: ReadonlyArray<SidebarPanel>;
}

/** At most this many rows of a panel are sent; a provider's extra rows are dropped. */
export const SIDEBAR_PANEL_MAX_ROWS = 30;
