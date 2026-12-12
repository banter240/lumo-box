#!/usr/bin/env bash
# lumo-box starter for Linux/macOS (single instance, fixed port 3003).
# Usage:  ./start-lumo-box.sh   (from your lumo-box checkout, or anywhere via absolute path)
# Login:  when the server is up, open http://127.0.0.1:3003/auth in your
#         browser and sign in with your Proton account.
set -euo pipefail

# Always run against the checkout this script lives in.
ROOT="$(cd "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -L)"
cd "$ROOT"

# Fixed port: keep it simple, one instance per machine.
BOX_PORT=3003
export BOX_PORT LUMO_TAMER_PORT=3003

command -v node >/dev/null 2>&1 || {
    echo "[error] Node.js not found. Install Node 20+ first: https://nodejs.org" >&2
    exit 1
}

if [ ! -d node_modules ]; then
    echo "Installing dependencies (first run only)..."
    npm install
fi

if [ ! -f dist/src/box.js ]; then
    echo "Building (first run only)..."
    npm run build
fi

# The connector engine needs the native addon. Without it the server still
# starts (connectors come up blocked) — building it just makes filesystem
# and shell tools available.
if [ ! -f build/Release/lumo-tools-core-napi.node ]; then
    if ! command -v cargo >/dev/null 2>&1; then
        echo "[warn] Native addon missing and Rust not installed — starting WITHOUT connectors."
        echo "       Chat/API work; filesystem & shell tools stay blocked."
        echo "       To enable them later, install Rust (https://rustup.rs) and run: npm run build:addon"
    else
        echo "Building native addon (first run only)..."
        npm run build:addon
    fi
elif command -v cargo >/dev/null 2>&1 && [ -n "$(find crates -name '*.rs' -newer build/Release/lumo-tools-core-napi.node -print -quit 2>/dev/null)" ]; then
    echo "Rust sources newer than addon — rebuilding..."
    npm run build:addon
fi

export BOX_HOME="$ROOT/.local"
export LUMO_HOME="$BOX_HOME"
mkdir -p "$BOX_HOME/sessions"

if [ ! -s "$BOX_HOME/vault-key" ]; then
    echo "Generating a fresh local vault key (random)..."
    if command -v openssl >/dev/null 2>&1; then
        openssl rand 32 >"$BOX_HOME/vault-key"
    else
        head -c 32 /dev/urandom >"$BOX_HOME/vault-key"
    fi
    chmod 600 "$BOX_HOME/vault-key"
fi

export BOX_VAULT_KEY_FILE="$BOX_HOME/vault-key"
export LUMO_VAULT_KEY_FILE="$BOX_HOME/vault-key"

echo "Starting lumo-box on http://127.0.0.1:3003 ..."
echo "Login:  open http://127.0.0.1:3003/auth in your browser"
node dist/src/box.js server
