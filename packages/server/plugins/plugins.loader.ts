import * as fs from "node:fs";
import * as path from "node:path";
import type { Plugin, Skill } from "./make-plugin";
import { docCommandSkill, readSkillDoc, type SkillDoc } from "./plugin-docs";

const isPlugin = (value: unknown): value is Plugin => {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.name === "string" &&
    typeof obj.handlers === "object" &&
    obj.handlers !== null
  );
};

const importPlugin = async (filePath: string): Promise<Plugin | null> => {
  const url = `file://${filePath}`;
  const mod = (await import(url)) as Record<string, unknown>;
  if (isPlugin(mod.default)) return mod.default;
  // A plugin transpiled to CommonJS arrives double-wrapped: Node's ESM-CJS
  // interop exposes `module.exports` as `default`, so `export default plugin`
  // reads as `mod.default.default`. Which emit you get depends on the
  // `module` setting in whichever tsconfig tsx picked up, so accept both
  // rather than depending on that staying in sync.
  const nested = (mod.default as Record<string, unknown> | undefined)?.default;
  if (isPlugin(nested)) return nested;
  for (const exp of Object.values(mod)) {
    if (isPlugin(exp)) return exp;
  }
  return null;
};

/**
 * Filesystem discovery of plugins. Returns one entry per:
 *   - `<dir>/*.plugin.ts|js` (or `*.skill.ts|js`) directly in subdirectories (single-file tier)
 *   - subdirectory with `package.json` whose `main` points to a compiled
 *     entry, or with a `dist/index.js` (module tier). A `package.json` with
 *     neither just declares dependencies for a single-file plugin.
 */
export const discoverPlugins = async (pluginsDir: string): Promise<Plugin[]> => {
  if (!fs.existsSync(pluginsDir)) return [];

  const plugins: Plugin[] = [];
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(pluginsDir, entry.name);
    const packageJsonPath = path.join(dirPath, "package.json");

    try {
      const pkg = fs.existsSync(packageJsonPath)
        ? (JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { main?: string })
        : null;
      // A package.json without `main` (or a compiled dist/index.js) only
      // declares the plugin's own dependencies; the plugin is still the
      // single `<name>.plugin.ts` file found below.
      const moduleEntry =
        pkg?.main ??
        (pkg && fs.existsSync(path.join(dirPath, "dist/index.js")) ? "dist/index.js" : undefined);
      if (moduleEntry) {
        const entryPath = path.resolve(dirPath, moduleEntry);
        if (!fs.existsSync(entryPath)) {
          console.warn(
            `Skill module "${entry.name}" missing entry ${entryPath} — skipped`,
          );
          continue;
        }
        const plugin = await importPlugin(entryPath);
        if (plugin) plugins.push(plugin);
        else
          console.warn(`Skill module "${entry.name}" exports no Skill object`);
        continue;
      }

      const files = fs.readdirSync(dirPath);
      const file = files.find(
        (f) =>
          (f.endsWith(".plugin.ts") ||
            f.endsWith(".plugin.js") ||
            f.endsWith(".skill.ts") ||
            f.endsWith(".skill.js")) &&
          !f.endsWith(".test.ts") &&
          !f.endsWith(".test.js"),
      );
      if (!file) continue;
      const filePath = path.resolve(dirPath, file);
      const plugin = await importPlugin(filePath);
      if (plugin) plugins.push(plugin);
      else console.warn(`Skill file "${file}" exports no Skill object`);
    } catch (err) {
      console.error(`Failed to load skill "${entry.name}":`, err);
    }
  }

  return plugins;
};

export const discoverSkills = discoverPlugins;

/**
 * Every skill Laika can use, from the code-plugin directories (the repo's
 * `plugins/` first, then `~/.config/laika`) and then each user
 * directory, in order:
 *
 *  - **Code plugins** (`<name>.plugin.ts`) load from the code-plugin
 *    directories only. A user directory contributes instructions and scripts,
 *    never code Laika imports.
 *  - **Instruction skills** (`<name>/SKILL.md`, agentskills.io) load from all
 *    of them. One with no code of its own also becomes a `/name` command (see
 *    `docCommandSkill`).
 *
 * The first directory to define a name keeps it — the repo wins — and a later
 * one with the same name is logged and skipped. A user's `notes` therefore
 * never shadows the repo's.
 */
export const discoverAll = async (
  /** Directories Laika imports code plugins from; the repo's `plugins/` first. */
  codeDirs: ReadonlyArray<string>,
  userDirs: ReadonlyArray<string>,
  /** Skills whose scripts run on another machine, over SSH. */
  remote?: { host: string; skills: ReadonlyArray<string> },
  /**
   * This server's capabilities. A SKILL.md whose `requires` this lacks is
   * unavailable HERE (the agent does not offer it); its `/name` command still
   * exists and is run by a peer that has them. Omitted: not checked.
   */
  capabilities?: ReadonlyArray<string>,
): Promise<{ skills: Skill[]; docs: SkillDoc[] }> => {
  const skills: Skill[] = [];
  const taken = new Set<string>();
  for (const dir of codeDirs) {
    for (const skill of await discoverSkills(dir)) {
      if (taken.has(skill.name)) {
        console.log(
          `Plugin "${skill.name}" in ${dir} is shadowed by an earlier one — skipped`,
        );
        continue;
      }
      taken.add(skill.name);
      skills.push(skill);
    }
  }
  const codeDirSet = new Set(codeDirs);
  const verbs = new Set(
    skills.flatMap((s) =>
      Object.values(s.handlers).flatMap((t) =>
        t.kind === "command" ? [t.command.toLowerCase()] : [],
      ),
    ),
  );
  const docs: SkillDoc[] = [];

  for (const root of [...codeDirs, ...userDirs]) {
    if (!fs.existsSync(root)) {
      if (!codeDirSet.has(root))
        console.warn(`Skill dir ${root} does not exist — skipped`);
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const dir = path.join(root, entry.name);
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        try {
          isDir = fs.statSync(dir).isDirectory();
        } catch {
          continue;
        }
      }
      if (!isDir) continue;
      const read = readSkillDoc(dir);
      if (!read) continue;
      const placed: SkillDoc =
        remote && remote.skills.includes(read.name)
          ? { ...read, remote: remote.host }
          : read;
      const lacking = capabilities
        ? placed.requires.filter((c) => !capabilities.includes(c))
        : [];
      const doc: SkillDoc =
        lacking.length > 0 && placed.available
          ? {
              ...placed,
              available: false,
              reason: `needs ${lacking.join(", ")}, which this server does not have`,
            }
          : placed;
      if (codeDirSet.has(root) && doc.hasCode) {
        // The SKILL.md beside a code skill: its instructions, same name.
        docs.push(doc);
        continue;
      }
      if (taken.has(doc.name)) {
        console.log(
          `Skill "${doc.name}" in ${root} is shadowed by an earlier one — skipped`,
        );
        continue;
      }
      taken.add(doc.name);
      docs.push(doc);
      if (verbs.has(doc.name.toLowerCase())) {
        console.warn(
          `Skill "${doc.name}": /${doc.name} is already a command — no command`,
        );
        continue;
      }
      verbs.add(doc.name.toLowerCase());
      skills.push(docCommandSkill(doc, () => docs));
    }
  }

  return { skills, docs };
};
