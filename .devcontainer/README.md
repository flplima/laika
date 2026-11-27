# .devcontainer

A container to develop Laika in, so agents and experiments stay off your
machine. It is a standard [dev container](https://containers.dev): Docker, a
Debian image with Node 22, and the repo mounted at `/laika`.

```bash
npm run devcontainer                   # build the image if needed, then a shell
bin/devcontainer --cmd "npm test"      # run one command instead
bin/devcontainer --build               # build the image only
```

Or open the repo in an editor that supports dev containers.

| File | What it is |
| --- | --- |
| `Dockerfile` | The image: Node 22, Chromium for the e2e tests, `gh`, `pm2`, `agent-browser`, Claude Code and the build tools for native modules. |
| `devcontainer.json` | The container's settings: memory limits, named volumes, editor extensions. |
| `persist-claude-login.sh` | Keeps the Claude Code login in a named volume, so it survives a rebuild. |

Credentials are not mounted from the host. Log in once inside the container
(`gh`, Claude Code, SSH, git), and the named volumes keep it across rebuilds.
`node_modules` lives in a volume too, so a rebuild doesn't reinstall
everything.
