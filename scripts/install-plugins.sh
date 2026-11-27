#!/usr/bin/env sh
# Install dependencies for any plugin that ships its own package.json.
#
# Plugins are optional npm packages: a plugin that needs extra libs drops a
# package.json (and gets its own node_modules) under plugins/<name>/ or a
# your plugin folder (~/.config/laika). Plugins without one just use
# the root node_modules — Node resolves a plugin's imports from its own folder
# upward, then NODE_PATH, falling back to the single root tree for shared deps
# (effect, etc.). This script is a no-op when no plugin declares deps.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
USER_PLUGIN_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/laika"
found=0
install() {
  [ -f "$1" ] || return 0
  found=1
  dir="$(dirname "$1")"
  echo "📦 Installing plugin deps: ${dir#"$ROOT"/}"
  (cd "$dir" && npm install --no-audit --no-fund --no-package-lock)
}
for pkg in "$ROOT"/plugins/*/package.json; do install "$pkg"; done
for pkg in "$USER_PLUGIN_DIR"/*/package.json; do install "$pkg"; done
[ "$found" = 0 ] && echo "No plugins declare their own dependencies (using root node_modules)."
exit 0
