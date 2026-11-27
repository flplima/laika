# scripts

Setup that `npm install` runs for you, from the root `postinstall`. You rarely
call these by hand. The commands you do call live in [`bin/`](../bin/README.md).

| Path | What it does |
| --- | --- |
| `install-git-hooks.sh` | Links the hooks in `git-hooks/` into `.git/hooks`. |
| `install-plugins.sh` | Installs the dependencies of every plugin (in `plugins/` or `~/.config/laika/`) that has its own `package.json`. Does nothing when none has. |
| `git-hooks/pre-commit` | Bumps the patch version in the root `package.json`, then runs `npm run format` and `npm run lint`. |
| `git-hooks/post-commit` | Prints the version that was just committed. |

They are plain POSIX `sh`. The hooks are symlinks, so an edit here applies
without reinstalling.

If the pre-commit hook fails, fix what it reports and commit again. Don't skip
it with `--no-verify`: CI runs the same lint.
