#!/usr/bin/env bash
# Refresh crates/lumo-tools-core from ProtonLumo/lumo-desktop (see UPSTREAM.md).
# Usage: bash scripts/upstream/sync-tools-core.sh [commit-or-ref]  (default: master)
#
# Mechanism:
#   1. Clone upstream at the requested ref (defaults to master; pin a commit
#      for a reproducible refresh).
#   2. Copy the SOURCE_MAP files verbatim into crates/lumo-tools-core/src/.
#   3. Strip upstream #[cfg(test)] modules (modification 3; mechanical).
#      Our own seam tests are reintroduced by the patches — they are part
#      of the recorded delta, not of upstream.
#   4. Rewrite `use crate::tools::X` -> `use crate::X` (modification 1).
#   5. Apply the seam patches in patches/: unified diffs recorded as
#      seed (state after steps 2-4) -> pinned crate state. Together with
#      the mechanical steps they reproduce the crate byte-exactly; the
#      patches are the single source of truth for everything else that
#      differs from upstream (Tauri seams, F9 prune, seam tests).
#   6. Regenerate the provenance stamps; print the follow-up checklist.
#
# Fail-loud contract: any patch conflict aborts the sync (exit 1) with the
# failing .rej files left in place for manual resolution. Never hand-edit
# synced files — extend the patch instead, so the next refresh keeps it.

set -euo pipefail

REPO="ProtonLumo/lumo-desktop"
REF="${1:-master}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CRATE="$ROOT/crates/lumo-tools-core"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "cloning $REPO @ $REF ..."
git clone --quiet "https://github.com/$REPO.git" "$TMP/repo"
git -C "$TMP/repo" checkout --detach "$REF" --quiet 2>/dev/null || {
    echo "ERROR: ref '$REF' not found" >&2
    exit 1
}
COMMIT="$(git -C "$TMP/repo" rev-parse HEAD)"
SRC="$TMP/repo/src-tauri/src/tools"

# --- source map (UPSTREAM.md:10-21): upstream path -> crate path ----------
FILES=(
    "hidden_text.rs"
    "error.rs"
    "exposure.rs"
    "connector_state.rs"
    "command_path.rs"
    "child_process.rs"
    "child_process/env.rs"
    "child_process/disclaim.rs"
    "child_process/helper.rs"
    "path_guard.rs"
    "connectors.rs"
    "connectors/bash.rs"
    "connectors/filesystem.rs"
    "result_store.rs"
    "registry/connector.rs"
)

echo "copying ${#FILES[@]} files verbatim ..."
for rel in "${FILES[@]}"; do
    dest="$CRATE/src/$rel"
    mkdir -p "$(dirname "$dest")"
    cp "$SRC/$rel" "$dest"
done

# settings.rs + auth.rs are lumo-box-owned datashape shims (UPSTREAM.md does
# not list them as verbatim): leave untouched.

echo "stripping upstream test modules ..."
python3 - "$CRATE/src" <<'PY'
import pathlib, sys

# Only synced files carry the test strip; owned files (mcp/, oauth.rs,
# registry/testing.rs, connectors/bash.rs once upstream diverges) keep
# their #[cfg(test)] blocks — the strip is part of the recorded delta.
SYNCED = {
    "hidden_text.rs", "error.rs", "exposure.rs", "connector_state.rs",
    "command_path.rs", "child_process.rs", "child_process/env.rs",
    "child_process/disclaim.rs", "child_process/helper.rs",
    "path_guard.rs", "connectors.rs", "connectors/bash.rs",
    "connectors/filesystem.rs", "result_store.rs", "registry/connector.rs",
}

root = pathlib.Path(sys.argv[1])
changed = 0
for path in root.rglob("*.rs"):
    if path.relative_to(root).as_posix() not in SYNCED:
        continue
    text = path.read_text()
    lines = text.split("\n")
    out = []
    i = 0
    n = len(lines)
    while i < n:
        if lines[i].strip() == "#[cfg(test)]":
            # Only a DIRECTLY following mod item is a test module. A distant
            # `mod` (1000 lines below a `#[cfg(test)] use ...`) once made the
            # scan swallow everything between and gutted owned files (mcp/,
            # oauth.rs) that are not even in FILES.
            nxt = lines[i + 1] if i + 1 < n else ""
            if nxt.lstrip().startswith("mod ") and nxt.rstrip().endswith(";"):
                # External test module (`mod tests;` -> tests.rs sibling):
                # drop the declaration; the tests.rs file is not in FILES.
                i = i + 2
                changed += 1
                continue
            if nxt.lstrip().startswith("mod ") and nxt.rstrip().endswith("{"):
                depth = 0
                k = i + 1
                while k < n:
                    depth += lines[k].count("{") - lines[k].count("}")
                    if depth <= 0:
                        break
                    k += 1
                i = k + 1
                changed += 1
                continue
        out.append(lines[i])
        i += 1
    if changed and "\n".join(out) != text:
        path.write_text("\n".join(out))
print(f"  stripped {changed} test modules")
PY

echo "rewriting import paths (crate::tools -> crate) ..."
# grep exits 1 when nothing matches (set -e): guard with `|| true`.
matched=$(grep -rl 'use crate::tools::' "$CRATE/src" || true)
if [ -n "$matched" ]; then
    while read -r f; do
        sed -i 's|use crate::tools::|use crate::|g' "$f"
    done <<< "$matched"
fi
# Sibling imports of `super::tools::` may appear in nested modules.
matched=$(grep -rl 'use super::tools::' "$CRATE/src" || true)
if [ -n "$matched" ]; then
    while read -r f; do
        sed -i 's|use super::tools::|use crate::|g' "$f"
    done <<< "$matched"
fi

echo "applying seam patches (seed -> pinned crate state) ..."
fail=0
for patch in "$CRATE"/patches/*.patch; do
    # Target = the first +++ path with the b/ prefix stripped (our own
    # spelling: crates-relative `--- a/<file>` / `+++ b/<file>`, patch -p0).
    target_rel=$(awk '/^\+\+\+ /{sub(/^b\//, "", $2); print $2; exit}' "$patch")
    target="$CRATE/src/$target_rel"
    if [ -z "$target_rel" ] || [ ! -f "$target" ]; then
        echo "ERROR: cannot resolve target of $(basename "$patch") -> '$target_rel'" >&2
        fail=1
        continue
    fi
    # Non-interactive; fuzz 0 so upstream drift fails loudly instead of
    # smearing hunks into shifted contexts. Output goes to a log: swallowed
    # on success, printed in FULL on failure — patch's offset/hunk-count
    # warnings are the diagnosis, they must not vanish with >/dev/null.
    # -V never + POSIXLY_CORRECT: GNU patch's default backup-if-mismatch
    # writes .orig files even with -V never under some mismatch shapes;
    # POSologyCorrect forces the simple never-policy. Belt and suspenders
    # against backup litter — backups are resolution debris here.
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

# Rejects mean a seam patch did not apply — always fatal. (patch's .orig
# backups would also land here, but --no-backup-file above prevents them;
# an .orig sneaking in anyway means someone ran patch by hand.)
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

cat > "$CRATE/UPSTREAM" <<EOF
lumo-tools-core synced from ProtonLumo/lumo-desktop (src-tauri/src/tools/) - DO NOT EDIT MANUALLY

Repository: https://github.com/ProtonLumo/lumo-desktop
Branch: $REF
Commit: $COMMIT ($(date -u +%Y-%m-%d))
License: GPL-3.0 (same as lumo-box)

Verified upstream extraction. Allowed local modifications are listed in
UPSTREAM.md (test strip, import rewrites, seam patches in patches/).
Refresh: bash scripts/upstream/sync-tools-core.sh <ref>
EOF

# Fail-loud contract, step 0 of the checklist, now enforced HERE: a broken
# hunk count in a hand-edited .patch (one inserted line, header one short)
# applied TRUNCATED and the sync still reported success — only the next
# cargo check caught it. A sync that cannot compile has not synced.
if command -v cargo >/dev/null 2>&1; then
    echo "verifying: cargo check (broken seam patches fail the sync) ..."
    if ! cargo check --quiet --manifest-path "$CRATE/Cargo.toml" 2>/dev/null; then
        echo "ERROR: crate does not compile after sync — a seam patch is wrong." >&2
        echo "       Re-check @@ hunk counts in any hand-edited .patch file." >&2
        exit 1
    fi
fi

# keep UPSTREAM.md pointing at the new pin — hash AND release annotation,
# both read from the clone still sitting in $TMP (removed on exit); the old
# script replaced only the hash and left "release X.Y.Z" stranded (the
# 0.5.11 sync kept advertising 0.5.10/2026-11-26).
cd "$ROOT"
prev=$(grep -oP 'commit \K[0-9a-f]{40}(?=[^)]*$)' crates/lumo-tools-core/UPSTREAM.md | head -1)
version=$(grep -m1 '^version = "' "$TMP/repo/src-tauri/Cargo.toml" | grep -oP '\d+\.\d+\.\d+')
cdate=$(git -C "$TMP/repo" log -1 --format=%cs "$COMMIT")
if [ -n "$prev" ] && [ -n "$version" ] && [ -n "$cdate" ]; then
    sed -i "s|$prev\$|$COMMIT|" crates/lumo-tools-core/UPSTREAM.md
    sed -i "\#${COMMIT}\$# { s/(release .*, .*)\$/(release $version, $cdate)/ }" crates/lumo-tools-core/UPSTREAM.md
else
    echo "warn: pin line/version/date incomplete — update hash and release annotation by hand" >&2
fi

echo ""
echo "synced $REF ($COMMIT)"
echo "follow-up checklist (all fail loud):"
echo "  1. cargo check  --manifest-path crates/lumo-tools-core/Cargo.toml"
echo "  2. cargo test   --manifest-path crates/lumo-tools-core/Cargo.toml"
echo "  3. cargo test   --manifest-path crates/lumo-tools-core-napi/Cargo.toml"
echo "  4. ./scripts/ci-local.sh  (the full chain — tsc, all vitest suites, cargo)"
echo "  5. Update the seam patches when upstream touched the touched regions."
