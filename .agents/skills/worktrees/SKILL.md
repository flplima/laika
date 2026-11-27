---
name: worktrees
description: Run multiple parallel Laika instances from git worktrees. Use when setting up a worktree, running several checkouts side by side, or debugging port/hostname/pm2-name collisions between instances.
---

# Multiple parallel instances (worktrees)

`npm start` works the same in any worktree, so you can run several isolated
copies side by side. Create worktrees however you like (the repo prescribes
nothing). Each `npm start` gets its own port, hostname and pm2 process, all
named after the worktree's branch.

```bash
# You manage worktrees yourself, e.g.:
git worktree add ../laika-feature-a -b feature-a
cd ../laika-feature-a && npm install
npm start        # → https://laika-feature-a.dev.local
                 #   pm2 name: laika-feature-a

# Back in the main checkout:
npm start        # → https://laika.dev.local, pm2 name: laika

npx pm2 ls       # see every running instance
portless list    # see every hostname route
npm run stop     # stop the current checkout's process
bin/stop --all   # stop every laika* process
```

## Why instances don't interfere

- **Port**: portless picks a free one per route (`bin/start` runs the server
  under `portless run --name <name>`), so nothing is hardcoded.
- **Hostname**: `<name>.dev.local`, where `<name>` is `laika` in the main
  checkout and `laika-<branch>` in a worktree (`/` and `_` become `-`,
  lowercased). Separate hosts don't share cookies or localStorage the way two
  ports of `localhost` would.
- **pm2 name**: the same `<name>`. Running `npm start` again deletes and
  restarts that process instead of spawning a duplicate. `bin/start <name>`
  overrides it.
- **Storage**: every path the server uses is relative to its cwd
  (`packages/server`), and each worktree is a separate directory:
  `storage/events.sqlite`, `storage/messages.dev.db`, `storage/skills.sqlite`,
  `storage/memory.sqlite`, `storage/assets/`, `storage/push-subscriptions.json`,
  plus the repo-root `storage/mcp/` (and whatever storage your own plugins use).
- **The exception** is anything you point at an absolute path in `.envrc`:
  every worktree shares it.
