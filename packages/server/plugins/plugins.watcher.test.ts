import { Effect } from "effect";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isReloadRelevant,
  pluginFolders,
  splitPluginDirs,
  waitForPluginChange,
} from "./plugins.watcher";
import { userPluginDir } from "../runtime/runtime.config";

const tmpDirs: string[] = [];
const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laika-plugins-")));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A root with one code plugin, one instruction skill and a loose README. */
const fixture = (): string => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "weather"));
  fs.writeFileSync(path.join(root, "weather", "weather.plugin.ts"), "export {}\n");
  fs.mkdirSync(path.join(root, "notes"));
  fs.writeFileSync(path.join(root, "notes", "SKILL.md"), "---\nname: notes\n---\n");
  fs.mkdirSync(path.join(root, "bin"));
  fs.writeFileSync(path.join(root, "bin", "setup"), "#!/bin/sh\n");
  fs.writeFileSync(path.join(root, "README.md"), "# mine\n");
  return root;
};

/** Resolves with the changed path, or "timeout" if nothing fired in time. */
const firstChange = (roots: string[], within: number) =>
  Effect.runPromise(
    waitForPluginChange(roots, 50).pipe(
      Effect.timeoutOrElse({
        duration: within,
        orElse: () => Effect.succeed("timeout"),
      }),
    ),
  );

/** Run `f` in `ms`, unless the test already ended and removed its folders. */
const later = (ms: number, f: () => void) =>
  setTimeout(() => {
    try {
      f();
    } catch {
      /* the test is over */
    }
  }, ms);

/**
 * macOS reports file events a little late, so the fixture's own writes would
 * reach a watcher started right after them. Let them pass first.
 */
const settled = () => new Promise((resolve) => setTimeout(resolve, 600));

describe("plugin directories", () => {
  it("are ~/.config/laika, or under XDG_CONFIG_HOME", () => {
    expect(userPluginDir()).toBe("~/.config/laika");
    expect(userPluginDir("  ")).toBe("~/.config/laika");
    expect(userPluginDir("/x/conf/")).toBe("/x/conf/laika");
  });

  it("split on colons, expand ~ and drop blanks", () => {
    expect(splitPluginDirs(" ~/a : /b ::")).toEqual([
      path.join(os.homedir(), "a"),
      "/b",
    ]);
  });
});

describe("which changes reload", () => {
  it("knows the plugin and skill folders, not other folders", () => {
    expect([...pluginFolders(fixture())].sort()).toEqual(["notes", "weather"]);
  });

  it("counts files inside a plugin or a skill folder", () => {
    const root = fixture();
    const known = pluginFolders(root);
    expect(isReloadRelevant(root, "weather/weather.plugin.ts", known)).toBe(true);
    expect(isReloadRelevant(root, "notes/SKILL.md", known)).toBe(true);
    expect(isReloadRelevant(root, "notes/scripts/run.sh", known)).toBe(true);
  });

  it("ignores loose files, other folders, node_modules and dot-paths", () => {
    const root = fixture();
    const known = pluginFolders(root);
    expect(isReloadRelevant(root, "README.md", known)).toBe(false);
    expect(isReloadRelevant(root, "bin/setup", known)).toBe(false);
    expect(isReloadRelevant(root, "weather/node_modules/x/index.js", known)).toBe(false);
    expect(isReloadRelevant(root, ".git/index", known)).toBe(false);
    expect(isReloadRelevant(root, "weather/.weather.plugin.ts.swp", known)).toBe(false);
  });

  it("counts a plugin added after start, and one removed", () => {
    const root = fixture();
    const known = pluginFolders(root);
    fs.mkdirSync(path.join(root, "spotify"));
    fs.writeFileSync(path.join(root, "spotify", "spotify.plugin.ts"), "");
    expect(isReloadRelevant(root, "spotify/spotify.plugin.ts", known)).toBe(true);
    fs.rmSync(path.join(root, "weather"), { recursive: true });
    expect(isReloadRelevant(root, "weather/weather.plugin.ts", known)).toBe(true);
  });
});

describe("waitForPluginChange", () => {
  it("fires when a plugin file is edited", async () => {
    const root = fixture();
    await settled();
    later(200, () =>
      fs.appendFileSync(path.join(root, "weather", "weather.plugin.ts"), "// edit\n"),
    );
    expect(await firstChange([root], 5000)).toBe(
      path.join(root, "weather", "weather.plugin.ts"),
    );
  });

  it("watches a symlinked root at its target", async () => {
    const target = fixture();
    const link = path.join(tmp(), "laika");
    fs.symlinkSync(target, link);
    await settled();
    later(200, () =>
      fs.writeFileSync(path.join(target, "notes", "SKILL.md"), "---\nname: notes\n---\nnew\n"),
    );
    expect(await firstChange([link], 5000)).toBe(path.join(link, "notes", "SKILL.md"));
  });

  it("does not fire for a loose file at the root", async () => {
    const root = fixture();
    await settled();
    later(200, () => fs.appendFileSync(path.join(root, "README.md"), "more\n"));
    expect(await firstChange([root], 1500)).toBe("timeout");
  });

  it("skips a root that does not exist", async () => {
    expect(await firstChange([path.join(tmp(), "missing")], 300)).toBe("timeout");
  });
});
