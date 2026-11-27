import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as path from "node:path";

/**
 * Load the repo-root `.envrc` into `process.env`.
 *
 * Imported for its side effect, and it must be imported BEFORE anything that
 * reads config — a module that resolves constants at load time would otherwise
 * read an environment that is not there yet.
 *
 * `.envrc` is an untracked shell script, not a dotenv file: it decides for
 * itself where the environment comes from, so the only faithful way to read it
 * is to run it. It is sourced in bash and whatever it EXPORTS is copied over —
 * what direnv does — so `bin/start` and the test suites get the same
 * environment from any shell, hooked into direnv or not.
 *
 * Two layouts have to work, and they sit at different depths:
 *   dev    → packages/core/env.ts, repo root is ../../
 *   bundle → dist/core/env.js, which is FLAT, so ../ is the one to use
 *
 * Variables already set win: `PORT=1234 bin/start`, or an environment the
 * production start command already sourced, is never overridden. A missing
 * `.envrc` is normal in a fresh checkout — see `.envrc.example`. Values are
 * never logged, only the fact that sourcing failed.
 *
 * `packages/web/vite.config.ts` carries a twin of this; keep them in step.
 */
const candidates = [
  path.resolve(__dirname, "../../"),
  path.resolve(__dirname, "../"),
];
const root = candidates.find((dir) => existsSync(path.join(dir, ".envrc")));

if (root) {
  try {
    // The environment before and after sourcing, split by a byte `env -0`
    // cannot emit, so only what `.envrc` exported is taken.
    const out = execFileSync(
      "bash",
      ["-c", "env -0; printf '\\001'; . ./.envrc >&2; env -0"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
    );
    const [before = "", after = ""] = out.split("");
    const parse = (block: string) =>
      new Map(
        block
          .split("\0")
          .map(
            (entry) =>
              [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const,
          )
          .filter(([key]) => key && key !== "_"),
      );
    const base = parse(before);
    for (const [key, value] of parse(after)) {
      if (base.get(key) !== value && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    const status = (error as { status?: number }).status;
    console.warn(`[env] sourcing .envrc failed (exit ${status})`);
  }
}
