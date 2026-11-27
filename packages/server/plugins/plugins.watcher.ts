import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { expandHome } from "./plugin-docs";

/**
 * Reload on change: while Laika runs, editing, adding or removing a plugin or
 * a skill in its plugin folder (`~/.config/laika`) restarts it, so the change
 * is live without a deploy.
 *
 * Restarting the process rather than swapping plugins in place: plugins
 * register handlers, cron jobs, routes and classifier examples at boot, and a
 * fresh boot is the one path that sets all of them up right. `core.main.ts`
 * ends its main program when `waitForPluginChange` returns, every layer shuts
 * down (the HTTP server, the databases), and the process exits with
 * `RESTART_EXIT_CODE`, which `dist/start.sh` answers by starting it again.
 * Under `npm start`, `tsx watch` watches the same directory and restarts
 * instead (`PLUGIN_RELOAD=false` there).
 */

/** The exit code that asks the start script to run Laika again (EX_TEMPFAIL). */
export const RESTART_EXIT_CODE = 75;

/** A colon-separated directory list → absolute paths, `~` expanded. */
export const splitPluginDirs = (value: string): string[] =>
  value
    .split(":")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(process.cwd(), expandHome(d)));

const PLUGIN_FILE = /\.(plugin|skill)\.(ts|js)$/;

/** Whether `dir` holds a plugin or a skill, the way the loader decides it. */
const isPluginFolder = (dir: string): boolean => {
  try {
    return fs
      .readdirSync(dir)
      .some((f) => PLUGIN_FILE.test(f) || f === "package.json" || f === "SKILL.md");
  } catch {
    return false;
  }
};

/** The plugin and skill folders directly under `root`, by name. */
export const pluginFolders = (root: string): Set<string> => {
  try {
    return new Set(
      fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => !e.name.startsWith("."))
        .map((e) => e.name)
        .filter((name) => isPluginFolder(path.join(root, name))),
    );
  } catch {
    return new Set();
  }
};

/**
 * Whether a change at `relative` (a path under `root`) should restart Laika:
 * it is inside a plugin or skill folder (one known at start, so removing a
 * plugin counts, or one that is one now, so adding a plugin counts), and not
 * in `node_modules` or a dot-path (`.git`, editor swap files). Files directly
 * in `root` (a README, notes, scripts that are not a plugin) don't count.
 */
export const isReloadRelevant = (
  root: string,
  relative: string,
  known: ReadonlySet<string>,
): boolean => {
  const parts = relative.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return false;
  if (parts.some((p) => p === "node_modules" || p.startsWith("."))) return false;
  const folder = parts[0]!;
  return known.has(folder) || isPluginFolder(path.join(root, folder));
};

/**
 * Wait until something changes in a plugin or skill folder under `roots`, then
 * succeed with the changed path. Changes are debounced: an editor's save or a
 * `git pull` touches several files at once and means one restart. A root that
 * does not exist is skipped; with none to watch, this never completes.
 */
export const waitForPluginChange = (
  roots: ReadonlyArray<string>,
  debounceMs = 1000,
): Effect.Effect<string> =>
  Effect.callback<string>((resume) => {
    const watchers: fs.FSWatcher[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let changed: string | undefined;

    for (const root of roots) {
      let real: string;
      try {
        // A symlinked root (`~/.config/laika` → a checkout of your own) is
        // watched at its target: not every platform follows the link.
        real = fs.realpathSync(root);
      } catch {
        continue;
      }
      const known = pluginFolders(real);
      try {
        const watcher = fs.watch(real, { recursive: true }, (_event, filename) => {
          if (!filename) return;
          const relative = filename.toString();
          if (!isReloadRelevant(real, relative, known)) return;
          changed ??= path.join(root, relative);
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(() => resume(Effect.succeed(changed!)), debounceMs);
        });
        watcher.on("error", (err) =>
          console.warn(`Plugin watcher on ${root} stopped: ${String(err)}`),
        );
        watchers.push(watcher);
      } catch (err) {
        console.warn(`Can't watch ${root} for plugin changes: ${String(err)}`);
      }
    }

    return Effect.sync(() => {
      if (timer !== undefined) clearTimeout(timer);
      for (const w of watchers) w.close();
    });
  });
