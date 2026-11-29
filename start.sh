#!/usr/bin/env bash
set -euo pipefail

# Start the BrowserCTRL broker.
#
# As of v2 the architecture is split:
#   - broker/   long-running daemon. Owns the extension WS (default 8081)
#               and the MCP-client WS (default 8082). One broker per user.
#   - mcp-server/   thin stdio JSON-RPC adapter. Spawned per MCP client by
#                   the client itself (Claude Code, Cursor, etc.). Auto-
#                   spawns the broker via the handshake file if needed.
#
# In normal use you do not need to run this script at all — when the first
# MCP client launches `mcp-server/index.js`, it will auto-spawn the broker.
# Run start.sh when you want the broker running ahead of time, e.g. to let
# the browser extension connect before any agent is attached, or to keep
# the broker in the foreground for log inspection.
#
# All flags pass through to broker/index.js:
#   ./start.sh --extension-port 8081 --client-port 8082
#   ./start.sh --foreground
#   ./start.sh --no-auto-fallback
#
# Environment overrides:
#   WS_HOST, WS_PORT (extension port), BROWSERCTRL_CLIENT_PORT,
#   WS_AUTO_FALLBACK, WS_FALLBACK_ATTEMPTS, BROWSERCTRL_HOME, GEMMA_DOM_BRIDGE_NODE.
#
# The pre-rename WEBCTRL_* names are still accepted (with a deprecation
# warning on stderr) — see broker/src/env.js.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

NODE_BIN="${GEMMA_DOM_BRIDGE_NODE:-${BROWSERCTRL_NODE_PATH:-${WEBCTRL_NODE_PATH:-}}}"
if [[ -n "${WEBCTRL_NODE_PATH:-}" && -z "${BROWSERCTRL_NODE_PATH:-}" ]]; then
  echo "NOTE: WEBCTRL_NODE_PATH is set; BrowserCTRL now uses BROWSERCTRL_NODE_PATH." >&2
fi
if [[ -z "$NODE_BIN" ]]; then
  for candidate in \
    "$HOME/.local/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node" \
    "$(command -v node 2>/dev/null || true)"
  do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "Could not find a node binary. Set GEMMA_DOM_BRIDGE_NODE or install Node.js." >&2
  exit 1
fi

if [[ ! -d broker/node_modules ]]; then
  echo "Installing broker dependencies..."
  ( cd broker && npm install --no-audit --no-fund )
fi

if [[ ! -d mcp-server/node_modules ]]; then
  echo "Installing mcp-server dependencies..."
  ( cd mcp-server && npm install --no-audit --no-fund )
fi

echo "Launching BrowserCTRL broker..."
exec "$NODE_BIN" broker/index.js "$@"
