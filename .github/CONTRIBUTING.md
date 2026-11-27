# Contribution guidelines

Thanks for taking the time to contribute! PRs are welcome, from a typo fix to a
new plugin.

## Language

Please, while contributing or interacting in any way in this project, refrain
from using any language other than **English**.

### For native English speakers

Try to use simple words and sentences. Don't make fun of non-native English
speakers if you find something wrong about the way they express themselves.

Try to encourage newcomers to express their opinions, and make them comfortable
enough to do so.

## Code of Conduct

We expect project participants to adhere to our Code of Conduct. You can check
the [full text](../CODE_OF_CONDUCT.md) to understand the kind of conduct we
expect and what actions will and will not be tolerated.

By participating in this project, you agree to abide by its terms.

## Issues

- Search for similar issues before opening a new one.
- Use one of the issue templates, and fill it in.
- A clear title and the steps to reproduce go a long way. A failing test is
  even better.

## Dev environment

You need Node.js 22.12 or newer (CI runs 24). The [README](../README.md#getting-started)
covers the rest of the setup (portless, `.envrc`).

The repo is one npm workspace. A single `npm install` at the root installs
every package under `packages/`, plus the deps of any plugin that ships its own
`package.json`. Use npm, not yarn or pnpm.

```bash
npm install
cp .envrc.example .envrc   # AI_PROVIDER=fake is enough to start
npm start                  # https://laika.dev.local
```

## Tests

```bash
npm test           # lint + the shared, core, mobile and web suites
npm run test:e2e   # the real stack in a real browser (not part of npm test)
```

`npm run test:e2e` runs with `AI_PROVIDER=fake`, so it needs no API key.

## Architecture rules

`npm run lint` is more than style. `eslint.config.mjs` enforces the repo's
architecture: XState for state, React and a native binding for UI, Effect for side effects, and
self-contained `<domain>.<role>.ts` filenames. A PR that fails lint usually put
code in the wrong layer. The rules are explained in the root
[`AGENTS.md`](../AGENTS.md) and the [README](../README.md#how-it-works). Each
package has its own README with its idioms. Read it before a non-trivial change
there.

## Plugins

Plugins live in `plugins/<name>/<name>.plugin.ts`, one folder each.
[`packages/server/README.md`](../packages/server/README.md#7-authoring-a-plugin)
shows how to write one. A plugin that only makes sense for you can stay out of
the repo: put it in `~/.config/laika/` (see the README).

## Commits

Gitmoji, then a short subject:

```
✨ add a timer plugin
🐛 the notes plugin no longer crashes without NOTES_DIR
📝 fix the plugin docs
```

The pre-commit hook bumps the root version, formats and lints. If it fails,
fix what it says and commit again.

## Pull requests

- Fork the repo and branch from `main`.
- Run `npm test` before you push.
- Say what changed and why, and add `Fixes #<issue>` when there is one.
