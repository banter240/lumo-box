#!/usr/bin/env bash
# Feature-grab feed: watch ProtonLumo/lumo-code for prompt/agent behaviour we
# can adopt in lumo-box (see docs/upstream.md and crates/*/UPSTREAM* for the
# code-sync feeds; this one deliberately copies NO code).
#
# lumo-code is the reference harness Proton ships: terse mode, ask, notes,
# compaction triggers, repeat guards all originated there and were pulled
# over one by one. This script makes that flow routine instead of ad-hoc:
#
#   1. Records the watched pin (scripts/upstream/lumo-code-pin).
#   2. Prints every commit since the previous pin, filtered to the files in
#      WATCH_FILES below — commit noise outside them (deps bumps, CI, docs)
#      is not interesting for grabbing.
#   3. Diffs the watch files so the interesting hunks are on screen.
#
# Usage: bash scripts/upstream/watch-lumo-code.sh [--full]
#   --full prints the complete watch-file diff (no truncation to hunks).
# Nothing is applied automatically: every adoption is a deliberate port
# into src/ with its own commit, tests and docs.

set -euo pipefail

REPO="ProtonLumo/lumo-code"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PIN_FILE="$ROOT/scripts/upstream/lumo-code-pin"
WATCH_FILES=(
    # System prompt construction: harness guidelines, ask/shell/notes
    # placeholders, instruction-file handling. Terse came from here.
    "crates/lumo-core/src/prompt.rs"
    # Named endpoints + the Lumo wire constants.
    "crates/lumo-llm/src/presets.rs"
    # Steering notes injected as marked messages: choice, scratch cleanup,
    # untrusted-content, pasted-text, peer-session, repeat nudges.
    "crates/lumo-core/src/notes.rs"
    # When to compact and what the model keeps (AUTO_PERCENT, KEEP_*).
    "crates/lumo-core/src/compaction.rs"
    # Near-identical tool-call detection wording and thresholds.
    "crates/lumo-core/src/repeats.rs"
    # Instruction-file ingestion limits and warnings.
    "crates/lumo-core/src/context.rs"
    # The request/response model glue if the wire gains fields.
    "crates/lumo-llm/src/chat.rs"
    "crates/lumo-llm/src/hermes.rs"
    "crates/lumo-llm/src/models.rs"
    # Privacy guard: code-synced as crates/lumo-privacy (sync-lumo-privacy.sh).
    # Not watched here — status.sh reports drift and the sync script refreshes it.
)
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "cloning $REPO ..."
git clone --quiet "https://github.com/$REPO.git" "$TMP/repo"
HEAD_COMMIT="$(git -C "$TMP/repo" rev-parse HEAD)"
VERSION="$(git -C "$TMP/repo" tag --points-at HEAD | head -1 || true)"

prev_pin=""
if [ -f "$PIN_FILE" ]; then
    prev_pin="$(cat "$PIN_FILE")"
fi

echo ""
if [ -n "$prev_pin" ] && [ "$prev_pin" != "$HEAD_COMMIT" ]; then
    echo "=== commits since pin $prev_pin (watch files only) ==="
    for f in "${WATCH_FILES[@]}"; do
        git -C "$TMP/repo" log --oneline \
            "$prev_pin"..HEAD -- "$f" 2>/dev/null |
            sed "s|^|$(basename "$f"): |" || true
    done | sort -u -t: -k2 | head -40
    echo ""
    if [ "${1:-}" = "--full" ]; then
        echo "=== full diff of watch files since pin ==="
        git -C "$TMP/repo" diff "$prev_pin"..HEAD -- "${WATCH_FILES[@]}" ||
            true
    else
        echo "=== hunks touching watch files since pin (stat) ==="
        git -C "$TMP/repo" diff --stat "$prev_pin"..HEAD -- "${WATCH_FILES[@]}"
    fi
elif [ -n "$prev_pin" ]; then
    echo "pin $prev_pin is still HEAD — nothing new from $REPO"
else
    echo "no pin yet — this run establishes it:"
fi

echo "$HEAD_COMMIT" > "$PIN_FILE"
echo ""
echo "watch pin recorded: $HEAD_COMMIT ${VERSION:+(tag $VERSION)}"
echo "next run shows what changed since here."
