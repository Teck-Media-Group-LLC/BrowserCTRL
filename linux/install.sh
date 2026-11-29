#!/usr/bin/env bash
set -euo pipefail

# Install the BrowserCTRL broker as a systemd user service (Fedora/any systemd
# distro). Idempotent: rerun after moving the repo or upgrading node.
#
#   ./linux/install.sh            # install + enable + start
#   ./linux/install.sh --uninstall
#
# Upgrade note: this project was renamed WebCTRL -> BrowserCTRL. Installs made
# before the rename left a `webctrl-broker.service` unit behind. This script
# detects it, stops and disables it, and removes the unit file before
# installing `browserctrl-broker.service`, so the two never race for the
# broker lock. --uninstall removes both names.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(dirname "$SCRIPT_DIR")"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_NAME="browserctrl-broker.service"
LEGACY_UNIT_NAME="webctrl-broker.service"
UNIT="$UNIT_DIR/$UNIT_NAME"
LEGACY_UNIT="$UNIT_DIR/$LEGACY_UNIT_NAME"

if [[ "${1:-}" == "--uninstall" ]]; then
  systemctl --user disable --now "$UNIT_NAME" 2>/dev/null || true
  systemctl --user disable --now "$LEGACY_UNIT_NAME" 2>/dev/null || true
  rm -f "$UNIT" "$LEGACY_UNIT"
  systemctl --user daemon-reload
  echo "Uninstalled $UNIT_NAME (and any legacy $LEGACY_UNIT_NAME)"
  exit 0
fi

NODE_BIN="${GEMMA_DOM_BRIDGE_NODE:-${BROWSERCTRL_NODE_PATH:-${WEBCTRL_NODE_PATH:-}}}"
if [[ -n "${WEBCTRL_NODE_PATH:-}" && -z "${BROWSERCTRL_NODE_PATH:-}" ]]; then
  echo "NOTE: WEBCTRL_NODE_PATH is set; BrowserCTRL now uses BROWSERCTRL_NODE_PATH." >&2
  echo "      The old name still works but will be removed in a future release." >&2
fi
if [[ -z "$NODE_BIN" ]]; then
  for candidate in \
    "$HOME/.local/bin/node" \
    "/usr/local/bin/node" \
    "/usr/bin/node" \
    "$(command -v node 2>/dev/null || true)"
  do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "Could not find a node binary. Set BROWSERCTRL_NODE_PATH or install Node.js." >&2
  exit 1
fi

# --- Upgrade path: retire any pre-rename webctrl-broker.service --------------
#
# Do this BEFORE installing the new unit. If both were enabled at once the
# second broker to start would hit the lockfile and exit non-zero, and systemd
# would flap it against StartLimitBurst.
legacy_found=0
if [[ -f "$LEGACY_UNIT" ]] || systemctl --user list-unit-files "$LEGACY_UNIT_NAME" 2>/dev/null | grep -q "$LEGACY_UNIT_NAME"; then
  legacy_found=1
  echo "Found a pre-rename $LEGACY_UNIT_NAME — retiring it."
  if systemctl --user is-active --quiet "$LEGACY_UNIT_NAME" 2>/dev/null; then
    echo "  stopping running $LEGACY_UNIT_NAME"
  fi
  systemctl --user disable --now "$LEGACY_UNIT_NAME" 2>/dev/null || true
  rm -f "$LEGACY_UNIT"
  systemctl --user daemon-reload
fi

if [[ ! -d "$REPO/broker/node_modules" ]]; then
  echo "Installing broker dependencies..."
  ( cd "$REPO/broker" && npm install --no-audit --no-fund )
fi

mkdir -p "$UNIT_DIR"
sed -e "s|@NODE@|$NODE_BIN|g" -e "s|@REPO@|$REPO|g" \
  "$SCRIPT_DIR/browserctrl-broker.service.in" > "$UNIT"

systemctl --user daemon-reload
systemctl --user enable --now "$UNIT_NAME"
sleep 1
systemctl --user --no-pager --lines=5 status "$UNIT_NAME" || true
echo
if [[ "$legacy_found" == "1" ]]; then
  echo "Upgrade complete: $LEGACY_UNIT_NAME was stopped, disabled and removed;"
  echo "$UNIT_NAME is now the enabled unit."
  echo
  echo "Two follow-ups the installer deliberately does NOT do for you:"
  echo "  - State dir: the broker migrates ~/.webctrl to ~/.browserctrl on its"
  echo "    next start, but only while no broker holds ~/.webctrl/broker.lock."
  echo "  - Extension: reload it in your browser so it picks up the renamed"
  echo "    storage keys (it migrates them itself on first start)."
  echo
fi
echo "Installed. Logs: journalctl --user -u browserctrl-broker -f"
