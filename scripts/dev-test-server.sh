#!/bin/bash
#
# Spin up an isolated lumo-box test instance (separate BOX_HOME, own
# vault/config/logs) for live testing against a build.
#
#   1. A shell may have BOX_PORT / BOX_HOME / BOX_VAULT_KEY_FILE exported
#      for a running instance — a plain `node dist/src/box.js server` would
#      silently bind that data dir and port. Overriding per-invocation with
#      `env` keeps them apart.
#   2. auth.vault.keyFilePath must live inside the test home, or vault
#      creation falls back to keychain → /run/secrets and fails on a
#      desktop without a keychain service.
#
# Usage: scripts/dev-test-server.sh [port]   (default 3060)
# Login once at http://localhost:<port>/auth; the vault persists in
# dev/tmp/box-<port>/ across restarts.

set -euo pipefail

PORT="${1:-3060}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOME_DIR="$ROOT/dev/tmp/box-$PORT"
mkdir -p "$HOME_DIR"

if [ ! -f "$HOME_DIR/config.yaml" ]; then
    cat > "$HOME_DIR/config.yaml" <<EOF
server:
  port: $PORT
  apiKey: "test-key-$PORT"
pacing:
  enabled: true
webapp:
  enabled: false
auth:
  vault:
    keyFilePath: $HOME_DIR/vault-key
EOF
fi

# Ensure the vault key path is pinned to the test home even if the file
# was created under an older config.
grep -q "keyFilePath" "$HOME_DIR/config.yaml" || cat >> "$HOME_DIR/config.yaml" <<EOF
auth:
  vault:
    keyFilePath: $HOME_DIR/vault-key
EOF

echo "Starting test lumo_box on :$PORT (home: $HOME_DIR)"
exec env \
    BOX_HOME="$HOME_DIR" \
    BOX_PORT="$PORT" \
    BOX_PORT="$PORT" \
    node "$ROOT/dist/src/box.js" server
