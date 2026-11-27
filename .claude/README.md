# .claude

Project settings for [Claude Code](https://docs.claude.com/en/docs/claude-code).
Nothing here is needed to build or run Laika. The instructions themselves live
in the root [`AGENTS.md`](../AGENTS.md), which `CLAUDE.md` imports.

| Path | What it is |
| --- | --- |
| `settings.json` | Shared settings for everyone working in the repo. `worktree.baseRef: "head"` makes the worktrees Claude Code creates start from the commit you are on, not from `main`. |
| `skills` | A symlink to [`../.agents/skills`](../.agents/README.md), so Claude Code finds the same skills as every other agent. |

Your own Claude Code settings go in `settings.local.json` (Claude Code keeps it
out of git), and your own agent instructions in a gitignored
`CLAUDE.private.md` at the repo root. The repo's `.gitignore` also skips
Claude Code's own state here (`worktrees/`, `scheduled_tasks.lock`).
