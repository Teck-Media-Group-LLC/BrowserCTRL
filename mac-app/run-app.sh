#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT_DIR/mac-app"

export BROWSERCTRL_PROJECT_ROOT="${BROWSERCTRL_PROJECT_ROOT:-${WEBCTRL_PROJECT_ROOT:-$ROOT_DIR}}"

if [[ -z "${BROWSERCTRL_NODE_PATH:-}" && -z "${WEBCTRL_NODE_PATH:-}" ]]; then
  for candidate in \
    "$HOME/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$(command -v node 2>/dev/null || true)"
  do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      export BROWSERCTRL_NODE_PATH="$candidate"
      break
    fi
  done
fi

cd "$APP_DIR"

# Use direct debug build + executable instead of `swift run` to avoid terminal-pty issues
# when launching from non-interactive shells (e.g. background process wrappers).
swift build -c debug
./.build/debug/BrowserCTRL
