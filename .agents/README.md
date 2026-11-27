# .agents

What AI coding agents need to work in this repo, besides the
[`AGENTS.md`](../AGENTS.md) at the root. `AGENTS.md` has the rules that apply
to every task. A skill here holds the know-how for one kind of task, so it is
loaded only when the task calls for it.

| Path | What it is |
| --- | --- |
| [`skills/worktrees/`](./skills/worktrees/SKILL.md) | How to run several checkouts of Laika side by side from git worktrees, without their ports, hostnames or pm2 names colliding. |

A skill is a folder with a `SKILL.md`: YAML front matter (`name`, and a
`description` that says when to use it), then plain markdown. It follows the
[Agent Skills](https://agentskills.io/specification) format, so any agent that
reads it can use it. `.claude/skills` is a symlink to `skills/`, so Claude Code
finds them too.

To add one, make `skills/<name>/SKILL.md` and add a row above.
