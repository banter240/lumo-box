#!/usr/bin/env bash
# One command, the whole upstream picture: every feed's pin, its drift, and
# what we are NOT adopting — so nothing upstream ships goes unnoticed again
# (new connectors, new prompt features, new wire fields).
#
# Usage: bash scripts/upstream/status.sh          (local pins + clone diffs)
#        bash scripts/upstream/status.sh --no-clone   (pins only, no network)
#
# Exits 1 if any synced feed is behind its upstream default branch.

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
no_clone=0
[ "${1:-}" = "--no-clone" ] && no_clone=1

git_api() { curl -s --max-time 15 "$1"; }

echo "lumo-box upstream status — $(date -u +%Y-%m-%dT%H:%MZ)"

behind=0

# --- 1. WebClients (TS code sync, patches) ----------------------------------
say "ProtonMail/WebClients — code sync (scripts/upstream/sync.sh)"
WC_PIN="$(cat "$ROOT/scripts/upstream/last-sync-commit" 2>/dev/null || true)"
if [ -z "$WC_PIN" ]; then
    echo "  pin: MISSING"
else
    echo "  pin: ${WC_PIN:0:8} ($(git_api "https://api.github.com/repos/ProtonMail/WebClients/commits/$WC_PIN" | python3 -c 'import sys,json;d=json.load(sys.stdin);print(d["commit"]["committer"]["date"][:10]+" "+d["commit"]["message"].splitlines()[0][:50])' 2>/dev/null || echo '?'))"
fi
if [ "$no_clone" -eq 0 ]; then
    git clone --quiet --filter=blob:none --no-checkout https://github.com/ProtonMail/WebClients.git "$TMP/wc" 2>/dev/null
    # Count commits in OUR synced trees since the pin.
    n_app=$(git -C "$TMP/wc" rev-list --count "$WC_PIN"..origin/main -- applications/lumo 2>/dev/null || echo "?")
    n_pkg=$(git -C "$TMP/wc" rev-list --count "$WC_PIN"..origin/main -- packages/lumo-api-client 2>/dev/null || echo "?")
    echo "  drift: $n_app commits in applications/lumo, $n_pkg in packages/lumo-api-client"
    if [ "$n_app" != "0" ] || [ "$n_pkg" != "0" ]; then
        echo "  BEHIND — run: npm run sync-upstream"
        behind=1
        git -C "$TMP/wc" log --oneline "$WC_PIN"..origin/main -- applications/lumo packages/lumo-api-client 2>/dev/null | head -10 | sed 's/^/    /'
    fi
fi

# --- 2. lumo-desktop tools-core (code sync, seam patches) -------------------
say "ProtonLumo/lumo-desktop — lumo-tools-core (sync-tools-core.sh)"
TC_STAMP="$ROOT/crates/lumo-tools-core/UPSTREAM.md"
TC_PIN="$(sed -n 's/.*commit \([0-9a-f]\{40\}\).*/\1/p' "$TC_STAMP" 2>/dev/null | head -1)"
TC_REL="$(sed -n 's/.*(release \(.*\), .*/\1/p' "$TC_STAMP" 2>/dev/null | head -1)"
if [ -z "$TC_PIN" ]; then
    echo "  pin: MISSING"
else
    echo "  pin: ${TC_PIN:0:8} (release ${TC_REL:-?})"
fi
if [ "$no_clone" -eq 0 ]; then
    git clone --quiet --filter=blob:none --no-checkout https://github.com/ProtonLumo/lumo-desktop.git "$TMP/ld" 2>/dev/null
    n=$(git -C "$TMP/ld" rev-list --count "$TC_PIN"..origin/master -- src-tauri/src/tools 2>/dev/null || echo "?")
    echo "  drift: $n commits in src-tauri/src/tools"
    if [ "$n" != "0" ]; then
        echo "  BEHIND — run: bash scripts/upstream/sync-tools-core.sh <new-ref>"
        behind=1
        git -C "$TMP/ld" log --oneline "$TC_PIN"..origin/master -- src-tauri/src/tools 2>/dev/null | head -10 | sed 's/^/    /'
    fi
fi

# --- 2b. lumo-code privacy guard (code sync, seam patches) ------------------
say "ProtonLumo/lumo-code — lumo-privacy (sync-lumo-privacy.sh)"
LP_STAMP="$ROOT/crates/lumo-privacy/UPSTREAM"
LP_PIN="$(sed -n 's/^Commit: \([0-9a-f]\{40\}\).*/\1/p' "$LP_STAMP" 2>/dev/null | head -1)"
if [ -z "$LP_PIN" ]; then
    echo "  pin: MISSING"
else
    echo "  pin: ${LP_PIN:0:8}"
fi
if [ "$no_clone" -eq 0 ]; then
    git clone --quiet --filter=blob:none --no-checkout https://github.com/ProtonLumo/lumo-code.git "$TMP/lp" 2>/dev/null
    n=$(git -C "$TMP/lp" rev-list --count "$LP_PIN"..origin/main -- crates/lumo-llm/src/privacy 2>/dev/null || echo "?")
    echo "  drift: $n commits in crates/lumo-llm/src/privacy"
    if [ "$n" != "0" ]; then
        echo "  BEHIND — run: bash scripts/upstream/sync-lumo-privacy.sh"
        behind=1
        git -C "$TMP/lp" log --oneline "$LP_PIN"..origin/main -- crates/lumo-llm/src/privacy 2>/dev/null | head -10 | sed 's/^/    /'
    fi
fi

# --- 3. lumo-desktop webview (verbatim sync, drift-guarded) -----------------
say "ProtonLumo/lumo-desktop — webview (sync-webview.sh)"
WV_STAMP="$ROOT/packages/lumo-webview/UPSTREAM"
WV_PIN="$(sed -n 's/^[Cc]ommit: \([0-9a-f]\{40\}\).*/\1/p' "$WV_STAMP" 2>/dev/null | head -1)"
if [ -z "$WV_PIN" ]; then
    echo "  pin: MISSING"
else
    echo "  pin: ${WV_PIN:0:8}"
fi
if [ "$no_clone" -eq 0 ] && [ -d "$TMP/ld" ]; then
    n=$(git -C "$TMP/ld" rev-list --count "$WV_PIN"..origin/master -- webview 2>/dev/null || echo "?")
    echo "  drift: $n commits in webview/"
    if [ "$n" != "0" ]; then
        echo "  BEHIND — run: bash scripts/upstream/sync-webview.sh"
        behind=1
        git -C "$TMP/ld" diff --stat "$WV_PIN"..origin/master -- webview 2>/dev/null | tail -8 | sed 's/^/    /'
    fi
fi

# --- 4. lumo-code (feature feed, watch only) ---------------------------------
say "ProtonLumo/lumo-code — feature feed (watch-lumo-code.sh, watch only)"
LC_PIN="$(cat "$ROOT/scripts/upstream/lumo-code-pin" 2>/dev/null || true)"
if [ -z "$LC_PIN" ]; then
    echo "  pin: MISSING"
else
    echo "  pin: ${LC_PIN:0:8}"
fi
if [ "$no_clone" -eq 0 ]; then
    git clone --quiet --filter=blob:none --no-checkout https://github.com/ProtonLumo/lumo-code.git "$TMP/lc" 2>/dev/null
    n=$(git -C "$TMP/lc" rev-list --count "$LC_PIN"..origin/main 2>/dev/null || echo "?")
    echo "  drift: $n commits total (watch files filtered by the script)"
    if [ "$n" != "0" ]; then
        echo "  NEWS — run: bash scripts/upstream/watch-lumo-code.sh [--full]"
        git -C "$TMP/lc" log --oneline "$LC_PIN"..origin/main 2>/dev/null | head -10 | sed 's/^/    /'
    fi
fi

# --- 5. Not-adopted surface: so "missing" stays visible ----------------------
say "known not-adopted surfaces (see crates/lumo-tools-core/UPSTREAM.md, docs/upstream.md)"
echo "  tools-core: registry.rs orchestrator, approvals.rs, keychain/*,"
echo "              connectors/proton_mail, luminance, browser, echo,"
echo "              mcp/preset.rs, mcp/chromium_browsers.rs, result_reader.rs"
echo "  webview: verbatim (no local mods permitted)"
echo "  lumo-code: behaviour only — grab ledger in docs/upstream.md"
echo "  lumo-privacy: ONNX name model (ml.rs, models.rs) not adopted — patterns only"

exit "$behind"
