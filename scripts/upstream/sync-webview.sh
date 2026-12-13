#!/usr/bin/env bash
# Refresh packages/lumo-webview from ProtonLumo/lumo-desktop (see UPSTREAM).
# Usage: bash scripts/upstream/sync-webview.sh [commit-or-ref]   (default: master)
#
# Contract (same shape as sync-tools-core.sh):
#   1. Fail loud BEFORE touching anything if local files drifted from the
#      recorded pin — the old script was `rm -rf` + copy and silently
#      deleted hand edits. Local work must first become either upstream
#      (pushed) or a documented fork (this script refuses otherwise).
#   2. Print the drift report: what the new pin brings (new connectors,
#      new files, changed files) so nothing slips in unnoticed.
#   3. Sync verbatim, re-verify determinism by diffing against the clone.
#   4. Fail loud AFTER if the tree does not reproduce the upstream state.

set -euo pipefail

REPO="ProtonLumo/lumo-desktop"
REF="${1:-master}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$ROOT/packages/lumo-webview/src"
UPSTREAM_STAMP="$ROOT/packages/lumo-webview/UPSTREAM"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pin_of() {
    sed -n 's/^[Cc]ommit: \([0-9a-f]\{40\}\).*/\1/p' "$UPSTREAM_STAMP" 2>/dev/null | head -1
}

PREV_PIN="$(pin_of || true)"

echo "cloning $REPO ..."
git clone --quiet "https://github.com/$REPO.git" "$TMP/repo"
git -C "$TMP/repo" checkout --detach "$REF" --quiet 2>/dev/null || {
    echo "ERROR: ref '$REF' not found" >&2
    exit 1
}
COMMIT="$(git -C "$TMP/repo" rev-parse HEAD)"
SRC="$TMP/repo/webview"

if [ "$PREV_PIN" = "$COMMIT" ]; then
    echo "pin $COMMIT is already HEAD — nothing to do"
    exit 0
fi

# --- 1. local-drift guard ---------------------------------------------------
if [ -n "$PREV_PIN" ]; then
    echo "checking local tree against current pin ${PREV_PIN:0:8} ..."
    drifted=0
    while IFS= read -r f; do
        if ! git -C "$TMP/repo" cat-file -e "$PREV_PIN:webview/$f" 2>/dev/null; then
            echo "  LOCAL-ONLY (would be deleted): $f" >&2
            drifted=1
            continue
        fi
        if ! git -C "$TMP/repo" show "$PREV_PIN:webview/$f" | diff -q - "$DEST/$f" >/dev/null 2>&1; then
            echo "  LOCAL MODS (would be overwritten): $f" >&2
            drifted=1
        fi
    done < <(cd "$DEST" && find . -type f | sed 's|^\./||')
    if [ "$drifted" -ne 0 ]; then
        echo "" >&2
        echo "ERROR: local webview tree differs from the recorded pin." >&2
        echo "       rm -rf would destroy the files above. Either upstream your" >&2
        echo "       changes, or turn them into an explicit post-sync patch" >&2
        echo "       documented in packages/lumo-webview/UPSTREAM first." >&2
        exit 1
    fi
    echo "  clean — safe to sync"
fi

# --- 2. drift report: what the new pin brings ------------------------------
echo ""
echo "=== drift report: ${PREV_PIN:-none} -> ${COMMIT:0:8} (webview/) ==="
if [ -n "$PREV_PIN" ]; then
    git -C "$TMP/repo" diff --stat "$PREV_PIN" "$COMMIT" -- webview/ || true
    echo ""
    echo "--- new files (candidates: new connectors, new pages) ---"
    git -C "$TMP/repo" diff --name-status "$PREV_PIN" "$COMMIT" -- webview/ |
        awk '$1 == "A" {print "  + " $2}'
    echo "--- removed files ---"
    git -C "$TMP/repo" diff --name-status "$PREV_PIN" "$COMMIT" -- webview/ |
        awk '$1 == "D" {print "  - " $2}'
else
    echo "  (no previous pin recorded)"
fi

# --- 3. verbatim copy -------------------------------------------------------
echo ""
echo "copying webview/{bridges,shared,types,pages,static} verbatim ..."
rm -rf "$DEST"
mkdir -p "$DEST"
cp -r "$SRC/bridges" "$SRC/shared" "$SRC/types" "$SRC/pages" "$SRC/static" "$DEST/"

# --- 4. post-verify: tree must reproduce the upstream state ----------------
fails=0
while IFS= read -r f; do
    if ! diff -q "$SRC/$f" "$DEST/$f" >/dev/null 2>&1; then
        echo "ERROR: $f does not match upstream after copy" >&2
        fails=1
    fi
done < <(cd "$DEST" && find . -type f | sed 's|^\./||')
if [ "$fails" -ne 0 ]; then
    exit 1
fi

VERSION="$(git -C "$TMP/repo" tag --points-at "$COMMIT" | head -1 || true)"
if [ -z "$VERSION" ]; then
    # Release merges carry the release in their subject (Merge branch 'release/0.5.12').
    VERSION="$(git -C "$TMP/repo" log -1 --format=%s "$COMMIT" | grep -oP "release/\\K[0-9.]+" | head -1 || true)"
fi
CDATE="$(git -C "$TMP/repo" log -1 --format=%cs "$COMMIT")"

cat > "$UPSTREAM_STAMP" <<EOF
packages/lumo-webview synced from ProtonLumo/lumo-desktop (webview/) - DO NOT EDIT MANUALLY

Repository: https://github.com/ProtonLumo/lumo-desktop
Branch: master (ref used: ${REF})
Commit: $COMMIT (${VERSION:-release ?,} $CDATE)
License: GPL-3.0 (same as lumo-box)

Local tree is verbatim upstream: no local modifications are permitted.
Anything lumo-box-specific belongs OUTSIDE packages/lumo-webview/src
(see src/webapp/ for our own chrome) — if that ever becomes impossible,
this script needs a patch layer like sync-tools-core.sh first.

Refresh: bash scripts/upstream/sync-webview.sh [ref]
EOF

echo ""
echo "synced $REF ($COMMIT ${VERSION:+($VERSION)})"
echo "follow-up: npm run build (webapp bundles the webview) + ./scripts/ci-local.sh"
