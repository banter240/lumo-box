#!/usr/bin/env bash
# Refresh crates/lumo-privacy from ProtonLumo/lumo-code (see UPSTREAM.md).
# Usage: bash scripts/upstream/sync-lumo-privacy.sh [commit-or-ref]  (default: main)
#
# Mechanism:
#   1. Clone upstream at the requested ref.
#   2. Copy the source files verbatim into crates/lumo-privacy/src/.
#   3. Apply the seam patches in patches/ (unified diffs recorded as
#      upstream seed -> pinned crate state). Upstream's own #[cfg(test)]
#      modules stay in place: the pattern tests are the regression suite
#      and come along for free. Only the tests bound to host seams we
#      trimmed (PrivacyProvider, ChatRequest, MlConfig) are adapted or
#      removed by the patch, so their diff shows exactly what changed.
#
# Fail-loud contract: any patch conflict aborts the sync (exit 1) with the
# failing .rej files left in place. Never hand-edit synced files — extend
# the patch instead, so the next refresh keeps it.

set -euo pipefail

REPO="ProtonLumo/lumo-code"
REF="${1:-main}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CRATE="$ROOT/crates/lumo-privacy"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "cloning $REPO @ $REF ..."
git clone --quiet "https://github.com/$REPO.git" "$TMP/repo"
git -C "$TMP/repo" checkout --detach "$REF" --quiet
COMMIT="$(git -C "$TMP/repo" rev-parse HEAD)"
SRC="$TMP/repo/crates/lumo-llm/src/privacy"

echo "copying files verbatim ..."
cp "$SRC/mod.rs" "$CRATE/src/lib.rs"
cp "$SRC/recognize.rs" "$CRATE/src/recognize.rs"

echo "applying seam patches (seed -> pinned crate state) ..."
fail=0
for patch in "$CRATE"/patches/*.patch; do
    target_rel=$(awk '/^\+\+\+ /{sub(/^b\//, "", $2); print $2; exit}' "$patch")
    target="$CRATE/src/$target_rel"
    if [ -z "$target_rel" ] || [ ! -f "$target" ]; then
        echo "ERROR: cannot resolve target of $(basename "$patch") -> '$target_rel'" >&2
        fail=1
        continue
    fi
    log=$(mktemp)
    if ! POSIXLY_CORRECT=1 patch --quiet -V never --no-backup-if-mismatch -p0 -F0 -N -d "$CRATE" \
         "src/$target_rel" < "$patch" >"$log" 2>&1; then
        echo "ERROR: patch conflict: $(basename "$patch") -> $target_rel" >&2
        sed 's/^/       /' "$log"
        echo "       resolve .rej next to the file, re-record the patch, re-run." >&2
        fail=1
    fi
    rm -f "$log"
done

leftovers=$(find "$CRATE/src" -name '*.rej' -print)
if [ -n "$leftovers" ]; then
    echo "ERROR: patch rejects left behind (resolve them, re-record the patch, re-run):" >&2
    printf '       %s\n' $leftovers >&2
    fail=1
fi
if [ "$fail" -ne 0 ]; then
    echo "sync aborted: resolve the conflicts above, then re-run." >&2
    exit 1
fi

cat > "$CRATE/UPSTREAM" <<STAMP
lumo-privacy synced from ProtonLumo/lumo-code (crates/lumo-llm/src/privacy/) - DO NOT EDIT MANUALLY

Repository: https://github.com/ProtonLumo/lumo-code
Commit: $COMMIT ($(date -u +%Y-%m-%d))
License: GPL-3.0-or-later (same as lumo-box)

Verified upstream extraction. Allowed local modifications are listed in
UPSTREAM.md (seam patches in patches/; upstream tests kept).
Refresh: bash scripts/upstream/sync-lumo-privacy.sh <ref>
STAMP

if command -v cargo >/dev/null 2>&1; then
    echo "verifying: cargo check (broken seam patches fail the sync) ..."
    if ! cargo check --quiet --manifest-path "$CRATE/Cargo.toml"; then
        echo "ERROR: crate does not compile after sync — a seam patch is wrong." >&2
        exit 1
    fi
fi

echo ""
echo "synced $REF ($COMMIT)"
echo "follow-up checklist (all fail loud):"
echo "  1. cargo test --manifest-path crates/lumo-privacy/Cargo.toml"
echo "  2. cargo test --manifest-path crates/lumo-tools-core-napi/Cargo.toml"
echo "  3. ./scripts/ci-local.sh"
echo "  4. Update the seam patches when upstream touched the touched regions."
