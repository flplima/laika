# Laika Dev Container
# Single container: Node 22 + Yarn workspaces + Claude Code (YOLO via `yolo`).
# Everything (server + mobile + tools) runs here — no docker-compose multi-service split.

FROM node:22

ARG TZ
ENV TZ="$TZ"

# Rename the base image's built-in `node` user/group to `user`
# and move its home directory accordingly.
RUN usermod -l user -d /home/user -m node \
    && groupmod -n user node

# System dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Core
    less git procps sudo unzip gnupg2 \
    vim jq \
    # Native module build deps (better-sqlite3, sharp)
    build-essential pkg-config libssl-dev ca-certificates python3 \
    # SQLite CLI for inspecting storage/*.sqlite
    sqlite3 \
    # Chromium for agent-browser (browser-driven E2E)
    chromium \
    # Cron (used by the server for scheduled skills)
    cron \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# GitHub CLI
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# yq (mikefarah) for YAML processing
ARG YQ_VERSION=v4.44.6
RUN ARCH=$(dpkg --print-architecture) && \
    wget -q "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${ARCH}" -O /usr/local/bin/yq && \
    chmod +x /usr/local/bin/yq

# Ensure `user` has access to /usr/local/share for npm-global
RUN mkdir -p /usr/local/share/npm-global \
    && chown -R user:user /usr/local/share

# Passwordless sudo for `user` — needed to fix ownership of docker named
# volumes (e.g. /laika/node_modules) which mount as root by default, and
# generally lets the container's non-root user manage anything in the
# workspace without prompting.
RUN echo 'user ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/user-nopasswd \
    && chmod 0440 /etc/sudoers.d/user-nopasswd \
    && usermod -aG sudo user

# Persist command history
RUN mkdir /commandhistory \
    && touch /commandhistory/.bash_history \
    && chown -R user /commandhistory

ENV DEVCONTAINER=true

WORKDIR /laika

# Trust the workspace bind mount: host uid differs from container `user`,
# which otherwise trips git's "dubious ownership" check on /laika.
RUN git config --system --add safe.directory /laika

# Switch to non-root user
USER user

ENV NPM_CONFIG_PREFIX=/usr/local/share/npm-global
ENV PATH=/home/user/.local/bin:$PATH:/usr/local/share/npm-global/bin
ENV SHELL=/bin/bash
ENV EDITOR=vim
ENV VISUAL=vim
ENV HISTFILE=/commandhistory/.bash_history

# Bash: bigger history, share across shells, `yolo` shortcut for Claude.
# (npm comes bundled with the node:22 base image — no extra package manager setup needed.)
RUN cat >> /home/user/.bashrc <<'EOF'

# Persist command history into the named volume (see devcontainer.json)
export HISTFILE=/commandhistory/.bash_history
export HISTSIZE=10000
export HISTFILESIZE=10000
shopt -s histappend

# Make PATH consistent in interactive non-login shells.
export PATH=$HOME/.local/bin:/usr/local/share/npm-global/bin:$PATH

# Run Claude Code with all permission checks disabled.
yolo() { claude --dangerously-skip-permissions "$@"; }
EOF

# Source ~/.bashrc in login shells too (so `yolo` works in non-interactive bash -lc).
RUN cat >> /home/user/.profile <<'EOF'
if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
EOF

# Claude Code (native installer)
RUN curl -fsSL https://claude.ai/install.sh | bash

# Pre-create credential dirs with user ownership so the named volume
# mounts in devcontainer.json are writable. Credentials are never
# mounted from the host — log in inside (gh auth login, claude login,
# ssh-keygen) and the named volumes persist that state.
RUN mkdir -p /home/user/.config/gh /home/user/.config/git /home/user/.claude \
    && mkdir -p -m 700 /home/user/.ssh

# Global npm packages: pm2 (process supervisor), agent-browser (CDP browser tool).
# Browser automation runs against the apt `chromium` installed above. ARM64 Linux
# has no playwright/puppeteer-bundled Chromium for this arch, so point every tool
# at /usr/bin/chromium and skip the (broken) per-tool auto-download — otherwise
# puppeteer (e2e tests) fetches an x86 binary that can't run here.
ENV PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN npm install -g pm2 agent-browser \
    && if [ "$(dpkg --print-architecture)" != "arm64" ]; then agent-browser install; fi
