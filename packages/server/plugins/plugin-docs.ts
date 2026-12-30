import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Schema } from "effect";
import yaml from "js-yaml";
import type { CmdCtx, SkillTool } from "./plugins.context";
import { registerPlugin, type Plugin } from "./make-plugin";
import { onCommand } from "./triggers";
import { describeFoundTool, type ExportedPluginTool } from "./plugin-tools";

/**
 * Instruction skills: folders in the agentskills.io format
 * (https://agentskills.io/specification) — a `SKILL.md` with `name` and
 * `description` frontmatter, a Markdown body of instructions, and optional
 * `scripts/`, `references/`, `assets/` beside it.
 *
 * They are the other half of a Laika skill. A `<name>.skill.ts` is code Laika
 * runs; a `SKILL.md` is text an agent reads. Laika reads them from the repo's
 * `skills/` and from every directory in `USER_SKILL_DIRS`, and offers them to
 * the agent that answers when the router matched nothing (see
 * `FallbackResponderLive`), progressively: names and descriptions first, the
 * body only once the agent calls `load_skill`.
 *
 * The one thing an instruction skill can make happen is run its OWN
 * executables, from its own `scripts/` folder, without a shell. Many were
 * written for a coding agent and mention tools Laika does not have (a shell,
 * file edits, MCP connectors); the agent is told so rather than given them.
 *
 * Laika reads one frontmatter key of its own, under `metadata` (the spec's
 * place for client-specific string values):
 *
 *     metadata:
 *       laika-requires: "env:TODOIST_API_TOKEN bin:jq"
 *
 * A missing variable or executable marks the skill unavailable, with the
 * reason, instead of letting it fail halfway through a run.
 *
 * Capabilities a server must have to run the skill (README "capabilities")
 * go in a top-level `requires` list, or as `cap:<name>` tokens in
 * `laika-requires`; both are read:
 *
 *     requires: [mac-apps]
 *     metadata:
 *       laika-requires: "cap:mac-apps bin:jq"
 *
 * A server without them still lists the skill and routes `/name` to it, but
 * the command runs on a connected peer that has them (see
 * plugins.remote-dispatch.ts), and this server's agent does not offer it.
 */

export interface SkillDoc {
  readonly name: string;
  readonly description: string;
  /** Absolute path of the skill folder. */
  readonly dir: string;
  /** Executables in `scripts/`, by file name. */
  readonly scripts: ReadonlyArray<string>;
  /** False when `laika-requires` is not met; `reason` says why. */
  readonly available: boolean;
  readonly reason?: string;
  /** Capabilities a server needs to run it (`requires`, `cap:` tokens). */
  readonly requires: ReadonlyArray<string>;
  /** True when the same folder also holds a `<name>.skill.ts`. */
  readonly hasCode: boolean;
  /**
   * SSH destination the scripts run on instead of here (`SKILL_REMOTE_HOST`,
   * for the skills in `SKILL_REMOTE_SKILLS`). See {@link runRemoteScript}.
   */
  readonly remote?: string;
}

const MAX_BODY_CHARS = 40_000;
const MAX_FILE_CHARS = 100_000;
const MAX_OUTPUT_CHARS = 20_000;
const SCRIPT_TIMEOUT_MS = 60_000;

/** `~/x` → `$HOME/x`. Paths come from the environment, where `~` is literal. */
export const expandHome = (p: string): string =>
  p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;

const splitFrontmatter = (
  text: string,
): { meta: Record<string, unknown>; body: string } | null => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta = yaml.load(m[1]);
  if (!meta || typeof meta !== "object") return null;
  return { meta: meta as Record<string, unknown>, body: m[2] };
};

const onPath = (bin: string): boolean =>
  (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    try {
      fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** Why `laika-requires` is not met, or null when it is. */
const unmetRequirements = (requires: unknown): string | null => {
  if (typeof requires !== "string") return null;
  const missing: string[] = [];
  for (const token of requires.split(/\s+/).filter(Boolean)) {
    const [kind, value] = token.split(":", 2);
    if (kind === "env" && value && !process.env[value])
      missing.push(`env ${value}`);
    else if (kind === "bin" && value && !onPath(value))
      missing.push(`${value} on PATH`);
  }
  return missing.length > 0 ? `needs ${missing.join(", ")}` : null;
};

/**
 * The capabilities a SKILL.md requires: its top-level `requires` (a list, or
 * a string split on commas and spaces) and every `cap:<name>` token in
 * `metadata.laika-requires`. Deduplicated, in order.
 */
export const docCapabilities = (
  meta: Record<string, unknown>,
): string[] => {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== "string") return;
    for (const name of v.split(/[\s,]+/).filter(Boolean)) {
      if (!out.includes(name)) out.push(name);
    }
  };
  const top = meta.requires;
  if (Array.isArray(top)) top.forEach(add);
  else add(top);
  const metadata = (meta.metadata ?? {}) as Record<string, unknown>;
  const laika = metadata["laika-requires"];
  if (typeof laika === "string") {
    for (const token of laika.split(/\s+/)) {
      if (token.startsWith("cap:")) add(token.slice(4));
    }
  }
  return out;
};

const listScripts = (dir: string): string[] => {
  const scriptsDir = path.join(dir, "scripts");
  try {
    return fs
      .readdirSync(scriptsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
};

/** Read `<dir>/SKILL.md`. Null when there is none or it is malformed. */
export const readSkillDoc = (dir: string): SkillDoc | null => {
  const file = path.join(dir, "SKILL.md");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  let parsed: ReturnType<typeof splitFrontmatter>;
  try {
    parsed = splitFrontmatter(text);
  } catch (err) {
    console.warn(
      `Skill doc ${file}: bad frontmatter — skipped (${String(err)})`,
    );
    return null;
  }
  const name = parsed?.meta.name;
  const description = parsed?.meta.description;
  if (typeof name !== "string" || typeof description !== "string") {
    console.warn(`Skill doc ${file}: needs a name and a description — skipped`);
    return null;
  }
  const metadata = (parsed?.meta.metadata ?? {}) as Record<string, unknown>;
  const reason = unmetRequirements(metadata["laika-requires"]);
  return {
    name,
    description: description.trim(),
    dir,
    scripts: listScripts(dir),
    requires: docCapabilities(parsed!.meta),
    available: reason === null,
    ...(reason ? { reason } : {}),
    hasCode: fs
      .readdirSync(dir)
      .some(
        (f) =>
          /\.(plugin|skill)\.(ts|js)$/.test(f) && !/\.test\.(ts|js)$/.test(f),
      ),
  };
};

/** The instructions, without the frontmatter. Read on demand, never cached. */
export const readSkillBody = (doc: SkillDoc): string => {
  const text = fs.readFileSync(path.join(doc.dir, "SKILL.md"), "utf8");
  const body = splitFrontmatter(text)?.body ?? text;
  return body.length > MAX_BODY_CHARS
    ? `${body.slice(0, MAX_BODY_CHARS)}\n\n…truncated…`
    : body;
};

/** `rel` resolved inside `root`, following symlinks; null if it escapes. */
const confined = (root: string, rel: string): string | null => {
  try {
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(path.resolve(root, rel));
    return real === realRoot || real.startsWith(realRoot + path.sep)
      ? real
      : null;
  } catch {
    return null;
  }
};

/** Files in the skill folder, two levels deep, for the agent to choose from. */
const listFiles = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    for (const e of fs.readdirSync(path.join(dir, rel), {
      withFileTypes: true,
    })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < 2) walk(child, depth + 1);
      } else out.push(child);
      if (out.length >= 100) return;
    }
  };
  walk("", 0);
  return out;
};

const cap = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n)}\n…truncated…` : s;

/** How to run a script that is not itself executable, by extension. */
const INTERPRETERS: Record<string, string> = {
  ".sh": "bash",
  ".py": "python3",
  ".js": "node",
  ".mjs": "node",
};

export interface ScriptResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * How to run one of a skill's scripts here: the executable and its argument
 * list (an interpreter for a script that is not executable), never a shell
 * command line. `run_script` and a thread's background job (`start_job`)
 * both go through it, so they run the same file the same way.
 */
export type ResolvedScript =
  | { readonly ok: true; readonly cmd: string; readonly argv: ReadonlyArray<string>; readonly file: string }
  | { readonly ok: false; readonly reason: string };

export const resolveSkillScript = (
  doc: SkillDoc,
  script: string,
  args: ReadonlyArray<string>,
): ResolvedScript => {
  const rel = script.replace(/^scripts\//, "");
  const file = confined(path.join(doc.dir, "scripts"), rel);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return {
      ok: false,
      reason: `"${script}" is not a script of ${doc.name}. Its scripts: ${doc.scripts.join(", ") || "none"}`,
    };
  }
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return { ok: true, cmd: file, argv: [...args], file };
  } catch {
    const interpreter = INTERPRETERS[path.extname(file)];
    if (!interpreter) return { ok: false, reason: `${script} is not executable` };
    return { ok: true, cmd: interpreter, argv: [file, ...args], file };
  }
};

/**
 * Run one of the skill's own `scripts/` with `args` as argv — no shell, so
 * nothing in an argument is ever interpreted. cwd is the skill folder.
 */
export const runSkillScript = (
  doc: SkillDoc,
  script: string,
  args: ReadonlyArray<string>,
): Promise<ScriptResult> => {
  const rel = script.replace(/^scripts\//, "");
  const confinedFile = confined(path.join(doc.dir, "scripts"), rel);
  if (confinedFile && doc.remote) return runRemoteScript(doc, doc.remote, args);
  const resolved = resolveSkillScript(doc, script, args);
  if (!resolved.ok) return Promise.reject(new Error(resolved.reason));
  const cmd = resolved.cmd;
  const argv = [...resolved.argv];
  return new Promise((resolve) => {
    execFile(
      cmd,
      argv,
      {
        cwd: doc.dir,
        timeout: SCRIPT_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, SKILL_DIR: doc.dir },
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === "number"
            ? (err as { code: number }).code
            : err
              ? 1
              : 0;
        resolve({
          exitCode: code,
          stdout: cap(String(stdout).trim(), MAX_OUTPUT_CHARS),
          stderr: cap(
            String(stderr).trim() || (err && code !== 0 ? err.message : ""),
            4_000,
          ),
        });
      },
    );
  });
};

/**
 * Run a skill's script on another machine: the skills that drive a Mac's own
 * apps (Safari, iPhone Mirroring) when Laika runs on a server.
 *
 * The far end decides everything. Laika's key there is pinned to one forced
 * command, which hands `{skill, args}` to a gatekeeper that runs the skill's
 * tool only while its owner has remote access switched on, and only commands
 * on its allowlist; a refusal comes back as an ordinary failed result, with
 * the reason in `stderr`. The request travels as JSON on stdin, so no argument
 * is ever re-split by a remote shell.
 */
const runRemoteScript = (
  doc: SkillDoc,
  host: string,
  args: ReadonlyArray<string>,
): Promise<ScriptResult> =>
  new Promise((resolve) => {
    const child = execFile(
      "ssh",
      ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host],
      { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try {
          const r = JSON.parse(String(stdout)) as Partial<ScriptResult>;
          resolve({
            exitCode: typeof r.exitCode === "number" ? r.exitCode : 1,
            stdout: cap(String(r.stdout ?? "").trim(), MAX_OUTPUT_CHARS),
            stderr: cap(String(r.stderr ?? "").trim(), 4_000),
          });
        } catch {
          resolve({
            exitCode: 255,
            stdout: "",
            stderr: `Could not reach ${host} to run ${doc.name}: the machine may be asleep or offline. ${
              String(stderr).trim() || (err ? err.message : "")
            }`.trim(),
          });
        }
      },
    );
    child.stdin?.end(JSON.stringify({ skill: doc.name, args }));
  });

/**
 * The system prompt for an agent that may use instruction skills. `index` is
 * the short list it sees up front; `loaded` are skills already opened for it
 * (a `/name …` command), whose instructions are inlined.
 */
export const skillSystemPrompt = (opts: {
  index: ReadonlyArray<SkillDoc>;
  loaded?: ReadonlyArray<SkillDoc>;
}): string => {
  const lines = opts.index.map(
    (d) => `- ${d.name}: ${d.description.replace(/\s+/g, " ").slice(0, 300)}`,
  );
  const loaded = (opts.loaded ?? [])
    .map(
      (d) =>
        `<skill name="${d.name}" dir="${d.dir}">\n${readSkillBody(d)}\n</skill>`,
    )
    .join("\n\n");
  return `
    You are Laika, a personal assistant.

    You have skills: folders of instructions. ${
      lines.length > 0
        ? `The ones closest to this request:\n${lines.join("\n")}\n\nIf one clearly fits, call load_skill and follow it; find_skills searches the rest.`
        : "find_skills searches them."
    } Most messages need no skill: then just answer.

    The skills were written for a coding agent, and you are not one. You cannot
    run shell commands, edit files, or call tools a skill mentions that you do
    not have. The one way to act is run_script, which runs an executable from a
    loaded skill's own scripts/ folder. When a skill needs more than that, say
    what is missing instead of pretending you did it.
    ${loaded ? `\nAlready loaded for you:\n\n${loaded}` : ""}
  `.trim();
};

/**
 * Agent tools over a set of skill docs: find, load, read, run. `run_script`
 * only runs scripts of skills loaded in this run, so the agent reads a skill's
 * instructions before it acts on them.
 */
export const makeSkillDocTools = (
  docs: ReadonlyArray<SkillDoc>,
  opts: {
    /** Skills already loaded (a `/name …` command). */
    preloaded?: ReadonlyArray<string>;
    /** Rank docs against a query; defaults to a substring match. */
    search?: (query: string) => Promise<ReadonlyArray<SkillDoc>>;
    /**
     * Plugin tools found rather than sent (past PLUGIN_TOOLS_INLINE, see
     * ./plugin-tools): `find_skills` returns them too, with their parameters.
     */
    tools?: (query: string) => ReadonlyArray<ExportedPluginTool>;
  } = {},
): SkillTool[] => {
  const byName = new Map(docs.map((d) => [d.name, d]));
  const loaded = new Set(opts.preloaded ?? []);
  const fail = (message: string) => Promise.reject(new Error(message));
  const unknown = (name: string) =>
    fail(`No skill named "${name}". Use find_skills.`);
  const substring = (query: string) => {
    const q = query.toLowerCase();
    return Promise.resolve(
      docs.filter(
        (d) => d.name.includes(q) || d.description.toLowerCase().includes(q),
      ),
    );
  };

  const findSkills: SkillTool<{ query: string }> = {
    name: "find_skills",
    description:
      "Search all your skills by what they do. Returns names and descriptions; " +
      "call load_skill on the one that fits." +
      (opts.tools ? " Also returns matching plugin tools, to call with use_tool." : ""),
    parameters: Schema.Struct({ query: Schema.String }),
    execute: async ({ query }) => [
      ...(await (opts.search ?? substring)(query)).slice(0, 8).map((d) => ({
        name: d.name,
        description: d.description,
      })),
      ...(opts.tools ? opts.tools(query).slice(0, 8).map(describeFoundTool) : []),
    ],
  };

  const loadSkill: SkillTool<{ name: string }> = {
    name: "load_skill",
    description:
      "Open a skill: returns its instructions, its folder, its files and its " +
      "scripts. Call it before following a skill or running its scripts.",
    parameters: Schema.Struct({ name: Schema.String }),
    execute: ({ name }) => {
      const doc = byName.get(name);
      if (!doc) return unknown(name);
      loaded.add(doc.name);
      return Promise.resolve({
        name: doc.name,
        dir: doc.dir,
        instructions: readSkillBody(doc),
        files: listFiles(doc.dir),
        scripts: doc.scripts,
        ...(doc.remote
          ? {
              note:
                "This skill's scripts run on another machine, which allows only some " +
                "commands: no js, no screenshots, no file arguments. Read the screen " +
                "as text instead. A refusal says why in stderr; tell the user.",
            }
          : {}),
      });
    },
  };

  const readSkillFile: SkillTool<{ name: string; path: string }> = {
    name: "read_skill_file",
    description:
      "Read a file inside a skill's folder (a reference doc, a template), by " +
      "its path relative to the folder, e.g. references/api.md.",
    parameters: Schema.Struct({ name: Schema.String, path: Schema.String }),
    execute: ({ name, path: rel }) => {
      const doc = byName.get(name);
      if (!doc) return unknown(name);
      const file = confined(doc.dir, rel);
      if (!file || !fs.statSync(file).isFile()) {
        return fail(`${rel} is not a file in ${doc.name}`);
      }
      return Promise.resolve(
        cap(fs.readFileSync(file, "utf8"), MAX_FILE_CHARS),
      );
    },
  };

  const runScript: SkillTool<{
    name: string;
    script: string;
    args?: ReadonlyArray<string>;
  }> = {
    name: "run_script",
    description:
      "Run an executable from a loaded skill's scripts/ folder. args is the " +
      "argument list, one string per argument; there is no shell. Returns " +
      "exitCode, stdout and stderr.",
    parameters: Schema.Struct({
      name: Schema.String,
      script: Schema.String,
      args: Schema.optional(Schema.Array(Schema.String)),
    }),
    execute: ({ name, script, args }) => {
      const doc = byName.get(name);
      if (!doc) return unknown(name);
      if (!loaded.has(doc.name)) {
        return fail(`Load ${doc.name} with load_skill first.`);
      }
      return runSkillScript(doc, script, args ?? []);
    },
  };

  return [findSkills, loadSkill, readSkillFile, runScript];
};

/** A script's result as a chat reply: its output, or why it failed. */
const describeResult = (script: string, r: ScriptResult): string => {
  if (r.exitCode !== 0) {
    return `\`${script}\` exited ${r.exitCode}${r.stderr ? `:\n\n${r.stderr}` : "."}`;
  }
  return r.stdout || `\`${script}\` ran, with no output.`;
};

/**
 * The Laika skill an instruction-only folder becomes: one `/name` command.
 *
 *   /name                 → what it does, and its scripts
 *   /name <script> args…  → runs the script directly; no model involved
 *   /name <request>       → an agent with this skill already loaded
 *
 * The command needs its slash (`slashOnly`): skill names are ordinary words
 * ("notes", "changelog"), and a message that merely starts with one must not
 * be taken for the command.
 */
export const docCommandSkill = (
  doc: SkillDoc,
  all: () => ReadonlyArray<SkillDoc>,
): Plugin =>
  registerPlugin(
    doc.name,
    {
      run: onCommand(
        doc.name,
        async (ctx: CmdCtx) => {
          if (!doc.available) {
            return `The ${doc.name} skill is not available here: it ${doc.reason}.`;
          }
          const [first, ...rest] = ctx.args.split(/\s+/).filter(Boolean);
          if (!first) {
            const scripts = doc.scripts.length
              ? `\n\nScripts: ${doc.scripts.map((s) => `\`/${doc.name} ${s}\``).join(", ")}`
              : "";
            return `${doc.description}${scripts}`;
          }
          if (doc.scripts.includes(first)) {
            await ctx.thinking(`Running ${first}…`);
            const result = await runSkillScript(doc, first, rest);
            const text = describeResult(first, result);
            if (text.length <= 3_500) return text;
            const attachment = await ctx.assets.storeMarkdown(
              `\`\`\`text\n${text}\n\`\`\`\n`,
              `${doc.name}-${first}.md`,
            );
            await ctx.reply(`\`${first}\` output is attached.`, {
              attachments: [attachment],
            });
            return;
          }
          const available = all().filter((d) => d.available);
          const result = await ctx.agent.run({
            goal: ctx.args,
            system: skillSystemPrompt({ index: [], loaded: [doc] }),
            tools: makeSkillDocTools(available, { preloaded: [doc.name] }),
            maxSteps: 10,
          });
          return result.answer;
        },
        { slashOnly: true },
      ),
    },
    {
      description: doc.description,
      ...(doc.requires.length > 0 ? { requires: doc.requires } : {}),
    },
  );
