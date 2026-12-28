#!/bin/bash
#
# Sync upstream changes from Proton WebClients repository
# Usage: npm run sync-upstream (must be run from project root)
#
# Fetches files directly from GitHub without requiring a local clone.
#
# NOTE on formatting: synced files keep the UPSTREAM raw style (single
# quotes, upstream import wrapping). Our own src/ tree is prettier-
# formatted (double quotes) — that split is deliberate. Do NOT add a
# prettier pass here: the patches are recorded against raw upstream
# bytes, and reformatting would create thousands of noise diff lines on
# every sync.
#
# NOTE on upstream layout: Proton extracted the Lumo API client into the
# packages/lumo-api-client/ directory. The former application files
# (applications/lumo/src/app/lib/lumo-api-client/*, keys.ts) are gone.
# Those files are now synced via the PKG_FILE_MAP below, with import
# specifiers rewritten to our local tree (see transform_pkg_file).
#

set -e

# Verify we're in project root
if [ ! -f "package.json" ] || [ ! -d "packages/lumo" ]; then
    echo "Error: Must be run from project root via 'npm run sync-upstream'"
    exit 1
fi

# Configuration
UPSTREAM_REPO="ProtonMail/WebClients"
UPSTREAM_BRANCH="main"
UPSTREAM_DIR="packages/lumo/src"
PROTON_PACKAGES_DIR="packages/proton/src"
PATCHES_DIR="packages/lumo/patches"
SCRIPTS_DIR="scripts/upstream"
UPSTREAM_BASE_URL="https://raw.githubusercontent.com/${UPSTREAM_REPO}/${UPSTREAM_BRANCH}/applications/lumo/src/app"
PKG_API_CLIENT_BASE="lumo-api-client"
PACKAGES_BASE_URL="https://raw.githubusercontent.com/${UPSTREAM_REPO}/${UPSTREAM_BRANCH}/packages"
GITHUB_API="https://api.github.com/repos/${UPSTREAM_REPO}"

# Temp directory for downloads
TEMP_DIR=$(mktemp -d)
trap 'rm -rf "$TEMP_DIR"' EXIT

# Color output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

# Files to sync (paths match upstream structure exactly)
LUMO_FILES=(
    # Core API client (moved upstream to packages/lumo-api-client/ - see PKG_FILE_MAP)

    # Remote API
    remote/api.ts
    remote/types.ts
    remote/conversion.ts
    remote/scheduler.ts
    remote/util.ts

    # Utilities
    util/collections.ts
    util/date.ts
    util/objects.ts
    util/sorting.ts
    util/nullable.ts

    # App types and serialization live further down in the vendored-module
    # block (types.ts is verbatim; backend-aligned types-api.ts moved into
    # packages/lumo-api-client/ - see PKG_FILE_MAP). messageHelpers stays a
    # shim in LUMO_SHIMS.

    # IndexedDB
    indexedDb/db.ts
    indexedDb/util.ts
    helpers/indexedDBVersionHandler.ts

    # Redux slices
    redux/slices/core/index.ts
    redux/slices/core/spaces.ts
    redux/slices/core/conversations.ts
    redux/slices/core/messages.ts
    redux/slices/core/attachments.ts
    redux/slices/core/idmap.ts
    redux/slices/core/credentials.ts
    redux/slices/meta/initialization.ts
    # Redux sagas
    redux/sagas/index.ts
    redux/sagas/conversations.ts
    redux/sagas/messages.ts
    redux/sagas/spaces.ts
    redux/sagas/idmap.ts
    redux/sagas/attachments.ts

    # Redux
    redux/selectors.ts

    # Services
    services/attachmentDataCache.ts

    lib/toolCall/types.ts

    # LLM layer: upstream request context estimation + compaction (Desktop
    # parity). Adapter/consumer lives in src/lumo-client (box-side).
    llm/tokenizer.ts
    llm/utils.ts
    llm/config.ts
    llm/requestBudget.ts
    llm/requestCalibration.ts
    llm/requestContextUsage.ts
    llm/contextLimits.ts
    llm/excerpt.ts
    llm/modelContextLimits.ts
    llm/compaction/audit.ts
    llm/compaction/collapse.ts
    llm/compaction/constants.ts
    llm/compaction/engine.ts
    llm/compaction/index.ts
    llm/compaction/partition.ts
    llm/compaction/prompt.ts
    llm/compaction/strategies.ts
    llm/compaction/summarizedMessages.ts
    llm/compaction/summarize.ts
    llm/compaction/tokens.ts
    llm/compaction/transcript.ts

    # Redux/app modules needed by the box's storage + sync stack. All are
    # upstream-verbatim (only alias rewrites apply); their upstream import
    # closure is either vendored here or served by a same-path shim listed in
    # LUMO_SHIMS below.
    types.ts
    serialization.ts
    constants/limits.ts
    crypto/encryptedData.ts
    indexedDb/localFlagsDb.ts
    layouts/sidepanel/helpers.ts
    lib/generatedArtifactAttachment.ts
    lib/imageAttachment.ts
    lib/serializeCachedAttachment.ts
    components/Conversation/artifact/artifactAssetSyncSupport.ts
    components/Conversation/artifact/buildArtifactAssetFile.ts
    components/Conversation/artifact/artifactExportText.ts
    components/Conversation/artifact/parseArtifacts.ts
    components/RecurrenceRuleFieldset/types.ts
    features/creations/creationsPagination.ts
    features/schedules/types.ts
    features/skills/skillRuntime.ts
    redux/storeRef.ts
    redux/thunk.ts
    redux/sagas/sagaErrors.ts
    redux/sagas/artifactAssets.ts
    redux/sagas/artifactAssetSyncState.ts
    redux/sagas/conversationMessageCoordination.ts
    redux/sagas/conversationSnapshot.ts
    redux/sagas/guestMigration.ts
    redux/sagas/masterKey.ts
    redux/sagas/messageLimit.ts
    redux/sagas/moveConversation.ts
    redux/sagas/pullSpaces.ts
    redux/slices/artifactAssetSync.ts
    redux/slices/attachmentLoadingState.ts
    redux/slices/guestMigration.ts
    redux/slices/meta/errors.ts
    services/driveFolderIndexingState.ts
    services/reconcileProjectSearchIndex.ts
    services/removeIndexedContentForSpace.ts
    services/schedules/types.ts
    services/schedules/restrictedTools.ts
    types/documents.ts
    util/conversationTitle.ts
    util/dictationLanguages.ts
    util/imageFormat.ts
    util/masterKeys.ts
    util/userAgent.ts
    providers/modelTierConstants.ts
    redux/slices/conversationPullState.ts
    redux/slices/messageLoadFailures.ts
    remote/skills.ts
    features/skills/types.ts
    indexedDb/generationRecoveryDb.ts

    # Crypto (crypto/index.ts is a local shim - upstream switched to
    # '@protontech/crypto' imports and a separate crypto/encryptedData module;
    # tracked as a shim in LUMO_SHIMS. crypto/types.ts upstream lacks local
    # additions (AesKwCryptoKey, MasterCryptoKey) - tracked as a shim too,
    # merge manually on upstream change before syncing.)
)

# Moved upstream files: packages/lumo-api-client/<key> -> local path under
# packages/lumo/src/<value>. These are downloaded from the extracted package,
# their import specifiers are rewritten to our local layout
# (see transform_pkg_file), and both check and sync phases use the mapping.
declare -A PKG_FILE_MAP=(
    # Core API client package files
    ["core/encryption.ts"]="lib/lumo-api-client/core/encryption.ts"
    ["core/encryptionParams.ts"]="lib/lumo-api-client/core/encryptionParams.ts"
    ["core/realtime-audio.ts"]="lib/lumo-api-client/core/realtime-audio.ts"
    ["core/streaming.ts"]="lib/lumo-api-client/core/streaming.ts"
    ["core/types.ts"]="lib/lumo-api-client/core/types.ts"
    ["core/client-tools.ts"]="lib/lumo-api-client/core/client-tools.ts"
    ["core/tool-files.ts"]="lib/lumo-api-client/core/tool-files.ts"
    ["core/recovery.ts"]="lib/lumo-api-client/core/recovery.ts"
    ["core/recovery-stream.ts"]="lib/lumo-api-client/core/recovery-stream.ts"
    ["core/generation-terminal.ts"]="lib/lumo-api-client/core/generation-terminal.ts"
    ["core/chat-completions.ts"]="lib/lumo-api-client/core/chat-completions.ts"
    ["core/client.ts"]="lib/lumo-api-client/core/client.ts"
    ["core/network.ts"]="lib/lumo-api-client/core/network.ts"
    ["core/context-length.ts"]="lib/lumo-api-client/core/context-length.ts"
    ["core/title-generation.ts"]="lib/lumo-api-client/core/title-generation.ts"
    ["core/interceptors.ts"]="lib/lumo-api-client/core/interceptors.ts"
    ["core/request-builder.ts"]="lib/lumo-api-client/core/request-builder.ts"
    ["core/tool-result-images.ts"]="lib/lumo-api-client/core/tool-result-images.ts"
    ["core/transforms/abort.ts"]="lib/lumo-api-client/core/transforms/abort.ts"
    ["core/transforms/chunks.ts"]="lib/lumo-api-client/core/transforms/chunks.ts"
    ["core/transforms/context.ts"]="lib/lumo-api-client/core/transforms/context.ts"
    ["core/transforms/decrypt.ts"]="lib/lumo-api-client/core/transforms/decrypt.ts"
    ["core/transforms/finish.ts"]="lib/lumo-api-client/core/transforms/finish.ts"
    ["core/transforms/image-logger.ts"]="lib/lumo-api-client/core/transforms/image-logger.ts"
    ["core/transforms/smoothing.ts"]="lib/lumo-api-client/core/transforms/smoothing.ts"
    ["core/transforms/utf8.ts"]="lib/lumo-api-client/core/transforms/utf8.ts"
    ["util/collections.ts"]="lib/lumo-api-client/util/collections.ts"
    ["util/date.ts"]="lib/lumo-api-client/util/date.ts"
    ["util/nullable.ts"]="lib/lumo-api-client/util/nullable.ts"
    ["utils.ts"]="lib/lumo-api-client/utils.ts"

    # Keys live at the package root upstream, at packages/lumo/src/keys.ts locally
    ["keys.ts"]="keys.ts"

    # In-package type subset + desktop schedule protocol types (app imports them
    # through the @lumo alias; see lib/lumo-api-client/core/desktop-schedules.ts).
    ["types.ts"]="lib/lumo-api-client/types.ts"
    ["core/desktop-schedules.ts"]="lib/lumo-api-client/core/desktop-schedules.ts"

    # Backend-aligned API types: the package version is the successor of our
    # vendored applications/.../types-api.ts (upstream reduced that app file
    # to a re-export of the package one). It stays at the local src root because
    # local consumers import '@lumo/types-api' and '../types-api' from core/.
    # Its only relative import ('./types') resolves to the local src-root
    # types.ts at the same depth, so no rewrite is needed.
    ["types-api.ts"]="types-api.ts"
)

# Lumo plan/entitlement references, synced VERBATIM from the payments
# packages (packages/payments/core/..., NOT from packages/lumo-api-client).
# Quota plan sizes, monthly API credits (Ultra 50 / Visionary 5 / Business
# 15) and entitlement names follow Proton automatically on every sync.
# KEY = upstream path under packages/, VALUE = local path under packages/lumo/src/.
declare -A PLAN_REF_FILE_MAP=(
    ["payments/core/plan/lumo-limits.ts"]="plan-upstream/lumo-limits-raw.ts"
    ["payments/core/entitlements/entitlement-names.ts"]="plan-upstream/entitlement-names.ts"
)

# Shim files: local implementations, check upstream changes between syncs.
LUMO_SHIMS=(
    config.ts
    constants.ts
    crypto/index.ts
    crypto/types.ts
    components/Conversation/artifact/artifactSourceDownload.ts
    # components/LumoIcon/LumoIcon.tsx is a pure local shim (IconName type
    # only; the upstream TSX icon component pulls React). Upstream has no .ts
    # file at this path, so the shim-source check cannot track it.
    hooks/useGuestMigration.ts
    # Realtime transcription wire is mirrored in src/lumo-client/realtime-transcription.ts
    # (React hook, cannot be vendored).
    components/Composer/hooks/useDictation.ts
    services/generation/recovery.ts
    # lib/lumo-api-client/index.ts is a pure local shim: upstream deleted the
    # app barrel and the package has no index.ts, so no counterpart to track.
    redux/slices/index.ts
    redux/slices/lumoUserSettings.ts
    redux/store.ts
    redux/rootReducer.ts
    util/safeLogger.ts
    services/search/searchService.ts
    messageHelpers.ts
    # Shims for upstream llm/ files synced verbatim (LUMO_FILES above): the
    # upstream originals pull in browser/React-only modules. Keep these in
    # step if upstream changes their counterpart.
    llm/index.ts
    llm/requestContextFiles.ts
    util/resolveProjectFiles.ts
    services/modelsStore.ts
    features/client-tools/retrievalTool/exclusions.ts
    features/client-tools/retrievalTool/knowledgeReads.ts
    # Relocated locally: packages/lumo/src/mocks/handlers.ts ports the
    # scenario generators from upstream __mocks__/handlers.ts.
    __mocks__/handlers.ts
)

# Proton-packages: files synced from packages/ (mirroring packages/ structure)
# These files work unchanged with our polyfills and tsconfig aliases.
# NOTE: upstream removed packages/crypto and packages/utils (crypto now ships
# as the @protontech/crypto npm package), so those files can no longer be
# synced; they are tracked as frozen local shims in PROTON_FROZEN.
PROTON_FILES=(
    lumo-usage/nativeMobileApp.ts
)

# Proton-packages files that upstream no longer publishes (removed from the
# monorepo in favor of the @protontech/crypto npm package). We keep our last
# vendored copy as a local shim; no upstream change detection is possible.
PROTON_FROZEN=(
    crypto/lib/subtle/aesGcm.ts
    crypto/lib/subtle/hash.ts
    utils/mergeUint8Arrays.ts
)

# Proton-packages shim files: local implementations, track upstream changes
# These are partial reimplementations - we don't sync them but warn on changes.
# (crypto/lib/proxy/proxy.ts, crypto/lib/utils.ts and the PROTON_FROZEN files
# can no longer be diffed: upstream removed packages/crypto entirely.)
PROTON_SHIMS=(
    shared/lib/apps/helper.ts
    shared/lib/fetch/headers.ts
    shared/lib/api/helpers/apiErrorHelper.ts
    shared/lib/constants.ts
    shared/lib/eventManager/eventManager.ts
    shared/lib/helpers/sentry.ts
    shared/lib/interfaces/Lumo.ts
    shared/lib/interfaces/Api.ts
    redux-shared-store-types/interface.ts
)

# Local shims that stand in for files under packages/lumo-api-client/ (checked
# against that directory, not packages/).
PKG_SHIMS=(
    core/desktop-tools.ts
)

echo -e "${BLUE}=== Proton WebClients Upstream Sync ===${NC}\n"
echo -e "${YELLOW}Note:${NC} upstream removed packages/crypto and packages/utils (published as"
echo "the @protontech/crypto npm package). Our vendored copies in packages/proton/src"
echo "(aesGcm.ts, hash.ts, mergeUint8Arrays.ts, crypto shims) are now FROZEN -"
echo "no upstream change detection. Monitor @protontech/crypto releases manually."
echo ""

# Get latest commit info
echo -e "Fetching latest upstream commit..."
LATEST_COMMIT=$(curl -sL "${GITHUB_API}/commits/${UPSTREAM_BRANCH}" | grep -oP '"sha":\s*"\K[a-f0-9]+' | head -1)

if [ -z "$LATEST_COMMIT" ]; then
    echo -e "${RED}Failed to fetch commit info from GitHub API${NC}"
    echo "This might be due to rate limiting. Try again later."
    exit 1
fi

echo -e "Latest commit: ${GREEN}${LATEST_COMMIT:0:12}${NC}"

# Upstream tree enumeration: list every .ts file upstream actually ships in
# the synced subtrees and diff against our tracked lists. Without this, a
# NEW upstream file silently never syncs (nobody adds it to LUMO_FILES)
# while everything else looks green. Warn-only listing: a new upstream file
# may be irrelevant (component markup, tests) — the human decides.
UNTRACKED_UPSTREAM=0
check_upstream_tree() {
    python3 - "$LATEST_COMMIT" > "${TEMP_DIR}/upstream_tree.txt" <<'PYEOF'
import json, urllib.request, sys

sha = sys.argv[1]
url = f"https://api.github.com/repos/ProtonMail/WebClients/git/trees/{sha}?recursive=1"
req = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json"})
data = json.load(urllib.request.urlopen(req, timeout=30))
app_files = [
    item["path"] for item in data.get("tree", [])
    if item.get("type") == "blob"
    and item["path"].startswith("applications/lumo/src/app/")
    and item["path"].endswith((".ts", ".tsx"))
]
for p in app_files:
    print(p[len("applications/lumo/src/app/"):])
PYEOF

    local upstream_total unknown=0 known f
    upstream_total=$(wc -l < "${TEMP_DIR}/upstream_tree.txt")
    echo -e "\n${BLUE}Scanning upstream tree: ${upstream_total} .ts/.tsx files under applications/lumo/src/app/${NC}"

    while IFS= read -r f; do
        known=0
        for list in "${LUMO_FILES[@]}" "${LUMO_SHIMS[@]}"; do
            [ "$f" = "$list" ] && known=1 && break
        done
        # Vendored tests live under applications/lumo/src/app/llm/<key>.
        for t in "${!UPSTREAM_TESTS[@]}"; do
            [ "$f" = "llm/${t}" ] && known=1 && break
        done
        # PKG_FILE_MAP keys are package-relative — also check values that
        # land inside our tree under the src root.
        case " ${PKG_FILE_MAP[*]} " in
            *" $f "*) known=1 ;;
        esac
        if [ $known -eq 0 ]; then
            echo -e "  ${YELLOW}?${NC} $f (upstream file not in any sync list)"
            unknown=$((unknown + 1))
        fi
    done < "${TEMP_DIR}/upstream_tree.txt"
    UNTRACKED_UPSTREAM=$unknown
    if [ $unknown -gt 0 ]; then
        echo -e "${YELLOW}$unknown upstream file(s) are not tracked by any sync list — review whether they should be added.${NC}"
    fi
}
check_upstream_tree


# Download a file from upstream (applications/lumo/src/app/)
download_file() {
    local upstream_path="$1"
    local output_file="$2"
    local url="${UPSTREAM_BASE_URL}/${upstream_path}"

    # curl -f fails on HTTP errors (404 etc), -s is silent, -L follows redirects
    curl -sfL -o "$output_file" "$url"
}

# Download a file from packages/lumo-api-client/
download_pkg_file() {
    local pkg_path="$1"
    local output_file="$2"
    local url="${PACKAGES_BASE_URL}/${PKG_API_CLIENT_BASE}/${pkg_path}"

    curl -sfL -o "$output_file" "$url"
}

# Download a file from packages/
download_packages_file() {
    local packages_path="$1"
    local output_file="$2"
    local url="${PACKAGES_BASE_URL}/${packages_path}"

    curl -sfL -o "$output_file" "$url"
}

# Rewrite package/import aliases that exist upstream but not in our tree.
# Applies to every downloaded file (application and packages/):
#   '@protontech/crypto/...'   -> '@proton/crypto/lib/...'   (tsconfig alias)
#                                 (trailing '.ts' specifier suffix stripped)
#   '@proton/lumo-api-client/types-api' -> '@lumo/types-api'
#   '@proton/lumo-api-client/<rest>'    -> '@lumo/lib/lumo-api-client/<rest>'
# Without this, a synced serialization.ts or crypto file would fail tsc.
rewrite_aliases() {
    local file="$1"

    sed -i -E "s|'@protontech/crypto(/[^']+)?'|'@proton/crypto/lib\1'|g" "$file"
    sed -i -E "s|(@proton/crypto/lib/[A-Za-z0-9/._-]+)\.ts'|\1'|g" "$file"
    sed -i -E "s|'@proton/lumo-api-client/types-api'|'@lumo/types-api'|g" "$file"
    sed -i -E "s|'@proton/lumo-api-client/([^']+)'|'@lumo/lib/lumo-api-client/\1'|g" "$file"
}

# Rewrite import specifiers of a downloaded packages/lumo-api-client file so
# they resolve against our local tree under packages/lumo/src/.
#
# Layout arithmetic:
#   The local tree mirrors the upstream package layout, anchored 2 levels
#   deeper: upstream packages/lumo-api-client/<rel> -> packages/lumo/src/
#   lib/lumo-api-client/<rel>. Root files that moved elsewhere (keys.ts,
#   types-api.ts -> packages/lumo/src) keep that anchor too, so every
#   package-root-relative path translates by adding exactly 2 '../' segments.
#
# Rules:
#   '../'<ref>  (n leading '../' climb n levels upstream) -> climb n+2 levels
#              locally. Scales with the specifier's own climb count, so it
#              works at every nesting depth ('../client-tools' from
#              core/transforms/ -> '../../../client-tools' = core/ sibling).
#   './'<ref>   from an upstream ROOT file -> ('../' x 2 + ref) locally
#              (root file maps to lib/lumo-api-client/, its './' siblings
#              likewise, so 2 climbs reach the src anchor for moved roots).
#              './<ref>' inside subdirectories refers to same-dir siblings
#              which map 1:1 - left untouched.
#   '@protontech/crypto/...' -> '@proton/crypto/lib/...' (our tsconfig alias;
#              trailing '.ts' specifier suffix stripped).
transform_pkg_file() {
    local up_rel="$1"
    local local_rel="$2"
    local file="$3"

    rewrite_aliases "$file"

    # Resolver-based rewrite: package-root targets hoisted to the src anchor
    # (keys.ts, types-api.ts, crypto shims) gain +2 climbs; targets that live
    # inside the mirrored lib/lumo-api-client/ subtree move together with the
    # file and keep their specifier unchanged.
    local mirror_list=""
    local _k
    for _k in "${!PKG_FILE_MAP[@]}"; do
        case "${PKG_FILE_MAP[$_k]}" in
            lib/lumo-api-client/*) mirror_list+="${_k}"$'\n' ;;
        esac
    done
    # Local-only shims placed inside the mirrored subtree (not synced) count as
    # mirror targets too: their relative specifiers must stay untouched.
    MIRROR_LIST="$mirror_list
core/desktop-tools.ts" LOCAL_REL="$local_rel" python3 - "$file" "$up_rel" <<'PYEOF'
import os
import posixpath
import re
import sys

path, up_rel = sys.argv[1], sys.argv[2]
local_rel = os.environ.get("LOCAL_REL", "")
is_anchor_file = not local_rel.startswith("lib/lumo-api-client/")
mirror = {l.strip() for l in os.environ.get("MIRROR_LIST", "").splitlines() if l.strip()}
mirror |= {m[:-3] for m in mirror if m.endswith(".ts")}
up_base = posixpath.dirname(up_rel)

with open(path) as fh:
    src = fh.read()

def rewrite(match):
    quote, spec = match.group(1), match.group(2)
    climbs = 0
    rest = spec
    while rest.startswith("../"):
        climbs += 1
        rest = rest[3:]
    had_dot = rest.startswith("./")
    if had_dot:
        rest = rest[2:]
    base = up_base
    for _ in range(climbs):
        base = posixpath.dirname(base)
    target = posixpath.normpath(posixpath.join(base, rest))
    if is_anchor_file and climbs == 0 and had_dot:
        # Hoisted root file (keys.ts, types-api.ts): './' siblings stayed at
        # the src anchor, nothing to change.
        return match.group(0)
    if target in mirror or (target + ".ts") in mirror:
        return match.group(0)
    return quote + "../" * (climbs + 2) + rest + quote

with open(path, "w") as fh:
    fh.write(re.sub(r"(['\"])(\.{1,2}/[^'\"]*)\1", rewrite, src))
PYEOF

}

# Sanity-check the rewritten file: every import specifier must resolve to an
# existing local file (or one the sync plan will create). Warn-only (does not
# fail the run) so a missing shim is surfaced before the sync, not at tsc time.
verify_local_imports() {
    local file="$1"
    local local_rel="$2"
    local local_dir spec target

    local_dir=$(dirname "${UPSTREAM_DIR}/${local_rel}")

    while IFS= read -r spec; do
        case "$spec" in
            ./* | ../*)
                target=$(realpath -m "${local_dir}/${spec}")
                ;;
            @lumo/*)
                target="${UPSTREAM_DIR}/${spec#@lumo/}"
                ;;
            @proton/crypto/lib)
                target="${PROTON_PACKAGES_DIR}/crypto/index.ts"
                ;;
            @proton/crypto/lib/*)
                target="${PROTON_PACKAGES_DIR}/crypto/lib/${spec#@proton/crypto/lib/}"
                ;;
            @proton/*)
                target="${PROTON_PACKAGES_DIR}/${spec#@proton/}"
                ;;
            *)
                continue ;;
        esac
        if [ ! -f "$target" ] && [ ! -f "${target}.ts" ] && [ ! -f "${target}/index.ts" ] && [ -z "${PLANNED_TARGETS[$target]:-}" ] && [ -z "${PLANNED_TARGETS[${target%.ts}]:-}" ]; then
            echo -e "  ${YELLOW}!${NC} unresolved import '${spec}' in ${local_rel} (-> ${target})" >&2
            VERIFY_WARNINGS=$((VERIFY_WARNINGS + 1))
        fi
    done < <(grep -oE "from ['\"][^'\"]+['\"]" "$file" | sed -E "s/from ['\"]([^'\"]+)['\"]/\1/")
}

VERIFY_WARNINGS=0

# Targets the sync plan will create - imports resolving there are expected
# to work after sync, so don't warn about them. Keys are absolute (realpath
# -m) to match how verify_local_imports resolves relative specifiers.
declare -A PLANNED_TARGETS=(
    ["$(realpath -m "${UPSTREAM_DIR}/keys.ts")"]="1"
    ["$(realpath -m "${UPSTREAM_DIR}/types-api.ts")"]="1"
    ["$(realpath -m "${UPSTREAM_DIR}/types.ts")"]="1"
)
for up_rel in "${!PKG_FILE_MAP[@]}"; do
    # Relative import specifiers may or may not carry a .ts extension; register
    # both spellings of each planned target.
    local_target=$(realpath -m "${UPSTREAM_DIR}/${PKG_FILE_MAP[$up_rel]}")
    PLANNED_TARGETS["${local_target}"]="1"
    PLANNED_TARGETS["${local_target%.ts}"]="1"
done
for file_path in "${LUMO_FILES[@]}"; do
    PLANNED_TARGETS["$(realpath -m "${UPSTREAM_DIR}/${file_path%.ts}")"]="1"
done

# Download and compare upstream files
echo -e "\n${BLUE}Checking upstream files...${NC}"
# Upstream unit tests vendored under tests/upstream/ as drift guards: they exercise
# the synced packages/lumo/src/llm/* engine directly, so a Proton change that
# breaks our adapters (or the engine itself) fails `npm test` locally.
# Key: path relative to applications/lumo/src/app/llm/ (upstream).
declare -A UPSTREAM_TESTS=(
    ["compaction/compaction.test.ts"]="tests/upstream/llm/compaction/compaction.test.ts"
    ["contextLimits.test.ts"]="tests/upstream/llm/contextLimits.test.ts"
    ["requestBudget.test.ts"]="tests/upstream/llm/requestBudget.test.ts"
    ["requestContextUsage.overhead.test.ts"]="tests/upstream/llm/requestContextUsage.overhead.test.ts"
    ["tokenizer.test.ts"]="tests/upstream/llm/tokenizer.test.ts"
    ["utils.test.ts"]="tests/upstream/llm/utils.test.ts"
)

# Rewrite a vendored upstream test: relative imports -> @lumo alias tree, and
# prepend the vitest import (upstream relies on globals=true via its shared config).
transform_upstream_test() {
    local up_rel="$1" local_file="$2"
    if [[ "$up_rel" == compaction/* ]]; then
        sed -i -E \
            -e "s|from '\.\./\.\./types'|from '@lumo/types'|g" \
            -e "s|from '\.\./types'|from '@lumo/types'|g" \
            -e "s|from '\.\./types-api'|from '@lumo/types-api'|g" \
            -e "s|from '\./([a-zA-Z0-9_]+)'|from '@lumo/llm/compaction/\\1'|g" \
            -e "s|from '\.\./([a-zA-Z0-9_]+)'|from '@lumo/llm/\\1'|g" \
            "$local_file"
    else
        sed -i -E \
            -e "s|from '\.\./types'|from '@lumo/types'|g" \
            -e "s|from '\.\./types-api'|from '@lumo/types-api'|g" \
            -e "s|from '\.\./services/([a-zA-Z0-9_]+)'|from '@lumo/services/\1'|g" \
            -e "s|from '\./([a-zA-Z0-9_]+)'|from '@lumo/llm/\\1'|g" \
            "$local_file"
    fi
    {
        printf '%s\n' \
            "// Vendored from proton-webclients applications/lumo/src/app/llm/${up_rel}" \
            "// (relative imports rewritten to @lumo; synced by scripts/upstream/sync.sh — do not edit)." \
            "import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';" \
            ""
        cat "$local_file"
    } > "$local_file.tmp"
    mv "$local_file.tmp" "$local_file"
}

declare -a CHANGED_FILES=()
declare -a FAILED_FILES=()

# Patch backing for the check phase: apply our local delta to the fresh
# upstream download so the diff against the (patched) local file reports
# only REAL upstream movement. Without this every patched file flags as
# changed on every check — the local delta is the normal state. The
# patches are recorded against the UPSTREAM_DIR layout and the download
# tree under TEMP_DIR mirrors it exactly, so the same -d/-p apply works.
patch_file_for() {
    local rel="$1"
    local stem="${rel%.ts}"
    stem="$(echo "$stem" | sed 's|/|-|g')"
    local candidate="${PATCHES_DIR}/${stem}.patch"
    [ -f "$candidate" ] && echo "$candidate" && return 0
    # Second chance: run the series and take the first patch that
    # touches this exact file path in its diff header.
    local series_file="${PATCHES_DIR}/series"
    if [ -f "$series_file" ]; then
        local p
        while IFS= read -r p; do
            [ -f "${PATCHES_DIR}/$p" ] || continue
            if grep -q "^--- a/${rel}$\|^+++ b/${rel}$\|^diff --git a/${rel} b/${rel}$" \
                "${PATCHES_DIR}/$p" 2>/dev/null; then
                echo "${PATCHES_DIR}/$p"
                return 0
            fi
        done < "$series_file"
    fi
    return 1
}

apply_delta_to_download() {
    local rel="$1" temp_root="$2"
    local pf
    pf="$(patch_file_for "$rel")" || return 0
    patch -d "$temp_root" -p1 --forward -s --merge < "$pf" 2>/dev/null || true
}

for file_path in "${LUMO_FILES[@]}"; do
    local_file="${UPSTREAM_DIR}/${file_path}"
    temp_file="${TEMP_DIR}/${file_path}"
    mkdir -p "$(dirname "$temp_file")"

    if ! download_file "$file_path" "$temp_file"; then
        echo -e "  ${RED}✗${NC} $file_path (download failed)"
        FAILED_FILES+=("$file_path")
        continue
    fi

    rewrite_aliases "$temp_file"

    if [ -f "$local_file" ]; then
        # Strip our local delta off the comparison: apply the patch to
        # the fresh download first, THEN diff against the patched local
        # file. Only genuine upstream movement survives.
        patched_file="${TEMP_DIR}/patched/${file_path}"
        mkdir -p "$(dirname "$patched_file")"
        cp "$temp_file" "$patched_file"
        apply_delta_to_download "$file_path" "${TEMP_DIR}/patched"
        if ! diff -q "$patched_file" "$local_file" >/dev/null 2>&1; then
            echo -e "  ${YELLOW}~${NC} $file_path"
            CHANGED_FILES+=("$file_path")
        fi
    else
        echo -e "  ${RED}+${NC} $file_path (missing locally)"
        CHANGED_FILES+=("$file_path")
    fi
done

if [ ${#CHANGED_FILES[@]} -eq 0 ] && [ ${#FAILED_FILES[@]} -eq 0 ]; then
    echo -e "  ${GREEN}All ${#LUMO_FILES[@]} files up to date${NC}"
fi

# Download, rewrite and compare vendored upstream unit tests
echo -e "\n${BLUE}Checking upstream test files (tests/upstream/)...${NC}"
declare -a CHANGED_TEST_FILES=()
declare -a FAILED_TEST_FILES=()

for up_rel in "${!UPSTREAM_TESTS[@]}"; do
    local_file="${UPSTREAM_TESTS[$up_rel]}"
    temp_file="${TEMP_DIR}/utest_${up_rel//\//_}"
    mkdir -p "$(dirname "$temp_file")"

    if ! download_file "llm/${up_rel}" "$temp_file"; then
        echo -e "  ${RED}✗${NC} llm/$up_rel (download failed)"
        FAILED_TEST_FILES+=("$up_rel")
        continue
    fi

    transform_upstream_test "$up_rel" "$temp_file"

    if [ -f "$local_file" ]; then
        if ! diff -q "$temp_file" "$local_file" >/dev/null 2>&1; then
            echo -e "  ${YELLOW}~${NC} llm/$up_rel -> $local_file"
            CHANGED_TEST_FILES+=("$up_rel")
        fi
    else
        echo -e "  ${RED}+${NC} llm/$up_rel -> $local_file (missing locally)"
        CHANGED_TEST_FILES+=("$up_rel")
    fi
done

if [ ${#CHANGED_TEST_FILES[@]} -eq 0 ] && [ ${#FAILED_TEST_FILES[@]} -eq 0 ]; then
    echo -e "  ${GREEN}All ${#UPSTREAM_TESTS[@]} upstream test files up to date${NC}"
fi

# Download, rewrite and compare moved lumo-api-client package files
echo -e "\n${BLUE}Checking lumo-api-client package files (packages/lumo-api-client/)...${NC}"
declare -a CHANGED_PKG_FILES=()
declare -a FAILED_PKG_FILES=()

for up_rel in "${!PKG_FILE_MAP[@]}"; do
    local_rel="${PKG_FILE_MAP[$up_rel]}"
    local_file="${UPSTREAM_DIR}/${local_rel}"
    temp_file="${TEMP_DIR}/pkg_${up_rel//\//_}"
    mkdir -p "$(dirname "$temp_file")"

    if ! download_pkg_file "$up_rel" "$temp_file"; then
        echo -e "  ${RED}✗${NC} packages/lumo-api-client/$up_rel (download failed)"
        FAILED_PKG_FILES+=("$up_rel")
        continue
    fi

    transform_pkg_file "$up_rel" "$local_rel" "$temp_file"
    verify_local_imports "$temp_file" "$local_rel"

    if [ -f "$local_file" ]; then
        # Same delta-stripping as LUMO_FILES: patched local files (keys.ts,
        # types-api.ts) must be compared against the freshly downloaded file
        # with our patch applied, or they flag as changed on every sync.
        patched_file="${TEMP_DIR}/patched_pkg/${local_rel}"
        mkdir -p "$(dirname "$patched_file")"
        cp "$temp_file" "$patched_file"
        apply_delta_to_download "$local_rel" "${TEMP_DIR}/patched_pkg"
        if ! diff -q "$patched_file" "$local_file" >/dev/null 2>&1; then
            echo -e "  ${YELLOW}~${NC} packages/lumo-api-client/$up_rel -> $local_rel"
            CHANGED_PKG_FILES+=("$up_rel")
        fi
    else
        echo -e "  ${RED}+${NC} packages/lumo-api-client/$up_rel -> $local_rel (missing locally)"
        CHANGED_PKG_FILES+=("$up_rel")
    fi
done

if [ ${#CHANGED_PKG_FILES[@]} -eq 0 ] && [ ${#FAILED_PKG_FILES[@]} -eq 0 ]; then
    echo -e "  ${GREEN}All ${#PKG_FILE_MAP[@]} lumo-api-client files up to date${NC}"
fi
if [ "$VERIFY_WARNINGS" -gt 0 ]; then
    echo -e "  ${YELLOW}!${NC} $VERIFY_WARNINGS rewritten import(s) did not resolve locally -"
    echo -e "     a shim may be needed before 'tsc --noEmit' passes."
fi

# Download and compare proton-shims files (from packages/)
echo -e "\n${BLUE}Checking proton-packages files (packages/)...${NC}"
declare -a CHANGED_SHIMS_FILES=()
declare -a FAILED_SHIMS_FILES=()

for file_path in "${PROTON_FILES[@]}"; do
    local_file="${PROTON_PACKAGES_DIR}/${file_path}"
    temp_file="${TEMP_DIR}/packages_${file_path}"
    mkdir -p "$(dirname "$temp_file")"

    if ! download_packages_file "$file_path" "$temp_file"; then
        echo -e "  ${RED}✗${NC} $file_path (download failed)"
        FAILED_SHIMS_FILES+=("$file_path")
        continue
    fi

    rewrite_aliases "$temp_file"

    if [ -f "$local_file" ]; then
        if ! diff -q "$temp_file" "$local_file" >/dev/null 2>&1; then
            echo -e "  ${YELLOW}~${NC} $file_path"
            CHANGED_SHIMS_FILES+=("$file_path")
        fi
    else
        echo -e "  ${RED}+${NC} $file_path (missing locally)"
        CHANGED_SHIMS_FILES+=("$file_path")
    fi
done

if [ ${#CHANGED_SHIMS_FILES[@]} -eq 0 ] && [ ${#FAILED_SHIMS_FILES[@]} -eq 0 ]; then
    echo -e "  ${GREEN}All ${#PROTON_FILES[@]} files up to date${NC}"
fi

# Check the verbatim Proton plan/entitlement references (packages/payments/)
echo -e "\n${BLUE}Checking plan reference files (packages/payments/)...${NC}"
declare -a CHANGED_PLAN_FILES=()
declare -a FAILED_PLAN_FILES=()

for up_rel in "${!PLAN_REF_FILE_MAP[@]}"; do
    local_rel="${PLAN_REF_FILE_MAP[$up_rel]}"
    local_file="${UPSTREAM_DIR}/${local_rel}"
    temp_file="${TEMP_DIR}/plan_${up_rel//\//_}"

    if ! download_packages_file "$up_rel" "$temp_file"; then
        echo -e "  ${RED}✗${NC} packages/$up_rel (download failed)"
        FAILED_PLAN_FILES+=("$up_rel")
        continue
    fi

    if [ -f "$local_file" ]; then
        if ! diff -q "$temp_file" "$local_file" >/dev/null 2>&1; then
            echo -e "  ${YELLOW}~${NC} packages/$up_rel -> $local_rel"
            CHANGED_PLAN_FILES+=("$up_rel")
        fi
    else
        echo -e "  ${RED}+${NC} packages/$up_rel -> $local_rel (missing locally)"
        CHANGED_PLAN_FILES+=("$up_rel")
    fi
done

if [ ${#CHANGED_PLAN_FILES[@]} -eq 0 ] && [ ${#FAILED_PLAN_FILES[@]} -eq 0 ]; then
    echo -e "  ${GREEN}All ${#PLAN_REF_FILE_MAP[@]} plan reference files up to date${NC}"
fi

# Check APP_VERSION specifically (important for x-pm-appversion header)
# config.ts is a shim locally, so we download upstream version just for version comparison
UPSTREAM_CONFIG_TEMP="${TEMP_DIR}/_upstream_config.ts"
if curl -sfL -o "$UPSTREAM_CONFIG_TEMP" "${UPSTREAM_BASE_URL}/config.ts" 2>/dev/null; then
    UPSTREAM_VERSION=$(grep -oP "APP_VERSION\s*=\s*'\\K[^']+" "$UPSTREAM_CONFIG_TEMP" 2>/dev/null || echo "")
    LOCAL_VERSION=$(grep -oP "APP_VERSION\s*=\s*'\\K[^']+" "${UPSTREAM_DIR}/config.ts" 2>/dev/null || echo "")
    if [ -n "$UPSTREAM_VERSION" ] && [ "$UPSTREAM_VERSION" != "$LOCAL_VERSION" ]; then
        echo -e "\n${YELLOW}⚠ APP_VERSION changed upstream: ${LOCAL_VERSION} -> ${UPSTREAM_VERSION}${NC}"
        echo -e "  Update packages/lumo/src/config.ts if needed."
    fi
fi

# Get previous commit for diffing shim/adapted sources
PREV_COMMIT=""
COMMIT_FILE="${SCRIPTS_DIR}/last-sync-commit"
if [ -f "$COMMIT_FILE" ]; then
    PREV_COMMIT=$(cat "$COMMIT_FILE" 2>/dev/null | tr -d '[:space:]')
fi

# Build URL for a specific commit (applications/lumo/src/app/)
commit_url() {
    local commit="$1"
    local path="$2"
    echo "https://raw.githubusercontent.com/${UPSTREAM_REPO}/${commit}/applications/lumo/src/app/${path}"
}

# Build URL for a specific commit (packages/)
packages_commit_url() {
    local commit="$1"
    local path="$2"
    echo "https://raw.githubusercontent.com/${UPSTREAM_REPO}/${commit}/packages/${path}"
}

# Build GitHub compare URL for a specific file
github_file_diff_url() {
    local file_path="$1"
    echo "https://github.com/${UPSTREAM_REPO}/compare/${PREV_COMMIT:0:12}..${LATEST_COMMIT:0:12}#diff-$(echo -n "applications/lumo/src/app/${file_path}" | sha256sum | cut -d' ' -f1)"
}

# Check shim/adapted source files for upstream changes by diffing between commits
# These are files we've replaced with local implementations - warn if upstream changes
check_source_changes() {
    local label="$1"
    shift
    local files=("$@")

    echo -e "\n${BLUE}Checking ${label} sources...${NC}"

    if [ -z "$PREV_COMMIT" ]; then
        echo -e "  ${YELLOW}!${NC} No previous commit in ${COMMIT_FILE}"
        return
    fi

    if [ "$PREV_COMMIT" = "$LATEST_COMMIT" ]; then
        echo -e "  ${GREEN}=${NC} Same commit as last sync"
        return
    fi

    for file_path in "${files[@]}"; do
        local old_file="${TEMP_DIR}/_old_${file_path//\//_}"
        local new_file="${TEMP_DIR}/_new_${file_path//\//_}"

        local got_old=false got_new=false
        if curl -sfL -o "$old_file" "$(commit_url "$PREV_COMMIT" "$file_path")" 2>/dev/null; then
            got_old=true
        fi
        if curl -sfL -o "$new_file" "$(commit_url "$LATEST_COMMIT" "$file_path")" 2>/dev/null; then
            got_new=true
        fi

        if $got_old && $got_new; then
            if ! diff -q "$old_file" "$new_file" >/dev/null 2>&1; then
                local lines
                lines=$(diff "$old_file" "$new_file" 2>/dev/null | wc -l)
                echo -e "  ${YELLOW}⚠${NC} $file_path (~${lines} lines)"
                echo -e "    $(github_file_diff_url "$file_path")"
                CHANGED_SOURCE_FILES+=("$file_path")
            fi
        elif $got_new && ! $got_old; then
            echo -e "  ${YELLOW}+${NC} $file_path (new upstream)"
            echo -e "    $(github_file_diff_url "$file_path")"
            CHANGED_SOURCE_FILES+=("$file_path")
        elif $got_old && ! $got_new; then
            echo -e "  ${RED}-${NC} $file_path (removed upstream)"
        else
            echo -e "  ${RED}✗${NC} $file_path (download failed)"
        fi
    done

    if [ ${#CHANGED_SOURCE_FILES[@]} -eq 0 ]; then
        echo -e "  ${GREEN}No changes${NC}"
    fi
}

declare -a CHANGED_SOURCE_FILES=()
check_source_changes "shim" "${LUMO_SHIMS[@]}"

# Check proton-shims source files for upstream changes (from packages/)
check_proton_shims_source_changes() {
    echo -e "\n${BLUE}Checking proton-packages shim sources (packages/)...${NC}"

    if [ -z "$PREV_COMMIT" ]; then
        echo -e "  ${YELLOW}!${NC} No previous commit in ${COMMIT_FILE}"
        return
    fi

    if [ "$PREV_COMMIT" = "$LATEST_COMMIT" ]; then
        echo -e "  ${GREEN}=${NC} Same commit as last sync"
        return
    fi

    local changes=0
    for file_path in "${PROTON_SHIMS[@]}" "${PKG_SHIMS[@]/#/lumo-api-client/}"; do
        local old_file="${TEMP_DIR}/_old_pkg_${file_path//\//_}"
        local new_file="${TEMP_DIR}/_new_pkg_${file_path//\//_}"

        local got_old=false got_new=false
        if curl -sfL -o "$old_file" "$(packages_commit_url "$PREV_COMMIT" "$file_path")" 2>/dev/null; then
            got_old=true
        fi
        if curl -sfL -o "$new_file" "$(packages_commit_url "$LATEST_COMMIT" "$file_path")" 2>/dev/null; then
            got_new=true
        fi

        if $got_old && $got_new; then
            if ! diff -q "$old_file" "$new_file" >/dev/null 2>&1; then
                local lines
                lines=$(diff "$old_file" "$new_file" 2>/dev/null | wc -l)
                echo -e "  ${YELLOW}⚠${NC} packages/$file_path (~${lines} lines)"
                echo -e "    https://github.com/${UPSTREAM_REPO}/compare/${PREV_COMMIT:0:12}..${LATEST_COMMIT:0:12}#diff-$(echo -n "packages/${file_path}" | sha256sum | cut -d' ' -f1)"
                changes=$((changes + 1))
            fi
        elif $got_new && ! $got_old; then
            echo -e "  ${YELLOW}+${NC} packages/$file_path (new upstream)"
            changes=$((changes + 1))
        elif $got_old && ! $got_new; then
            echo -e "  ${RED}-${NC} packages/$file_path (removed upstream)"
        else
            echo -e "  ${RED}✗${NC} packages/$file_path (download failed)"
        fi
    done

    if [ $changes -eq 0 ]; then
        echo -e "  ${GREEN}No changes${NC}"
    fi
}

check_proton_shims_source_changes

# Parse series file and call handler for each patch
# Usage: for_each_patch handler_func
# Handler receives: patch_name patch_file
for_each_patch() {
    local handler="$1"
    local series_file="${PATCHES_DIR}/series"

    while IFS= read -r line || [ -n "$line" ]; do
        [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
        local patch_name
        patch_name=$(echo "$line" | sed 's/#.*$//' | xargs)
        [[ -z "$patch_name" ]] && continue
        "$handler" "$patch_name" "${PATCHES_DIR}/${patch_name}"
    done < "$series_file"
}

# Apply patches from patches/series
# Uses --merge to produce git-style conflict markers on failure
apply_patches() {
    local series_file="${PATCHES_DIR}/series"

    if [ ! -f "$series_file" ]; then
        echo -e "  ${YELLOW}!${NC} No patches/series file found"
        return 0
    fi

    echo -e "\n${BLUE}Applying patches...${NC}"
    local applied=0
    local conflicts=0

    apply_single_patch() {
        local patch_name="$1"
        local patch_file="$2"

        if [ ! -f "$patch_file" ]; then
            echo -e "  ${RED}!${NC} $patch_name (file not found)"
            conflicts=$((conflicts + 1))
            return
        fi

        # Check if already applied
        if patch -d "$UPSTREAM_DIR" -p1 --forward -s --dry-run < "$patch_file" 2>/dev/null; then
            # Try to apply (might already be applied)
            if patch -d "$UPSTREAM_DIR" -p1 --forward -s < "$patch_file" 2>/dev/null; then
                echo -e "  ${GREEN}+${NC} $patch_name"
                applied=$((applied + 1))
            else
                echo -e "  ${GREEN}=${NC} $patch_name (already applied)"
            fi
        else
            # Patch conflicts - apply with --merge for conflict markers
            echo -e "  ${RED}!${NC} $patch_name (conflict)"
            patch -d "$UPSTREAM_DIR" -p1 --forward --merge < "$patch_file" 2>/dev/null || true
            conflicts=$((conflicts + 1))
        fi
    }

    for_each_patch apply_single_patch

    if [ $conflicts -gt 0 ]; then
        echo -e "\n${YELLOW}$conflicts patch(es) have conflicts - resolve in editor${NC}"
    fi
}


sync_files() {
    echo -e "\n${BLUE}Syncing ${#LUMO_FILES[@]} upstream files...${NC}"
    for file_path in "${LUMO_FILES[@]}"; do
        local local_file="${UPSTREAM_DIR}/${file_path}"
        local temp_file="${TEMP_DIR}/${file_path}"

        if [ -f "$temp_file" ]; then
            mkdir -p "$(dirname "$local_file")"
            cp "$temp_file" "$local_file"
        fi
    done

    # Sync vendored upstream tests
    echo -e "\n${BLUE}Syncing ${#UPSTREAM_TESTS[@]} upstream test files...${NC}"
    for up_rel in "${!UPSTREAM_TESTS[@]}"; do
        local local_file="${UPSTREAM_TESTS[$up_rel]}"
        local temp_file="${TEMP_DIR}/utest_${up_rel//\//_}"

        if [ -f "$temp_file" ]; then
            mkdir -p "$(dirname "$local_file")"
            cp "$temp_file" "$local_file"
        fi
    done

    # Sync moved lumo-api-client package files (temp files are already
    # import-rewritten by transform_pkg_file during the check phase)
    echo -e "\n${BLUE}Syncing ${#PKG_FILE_MAP[@]} lumo-api-client package files...${NC}"
    for up_rel in "${!PKG_FILE_MAP[@]}"; do
        local local_file="${UPSTREAM_DIR}/${PKG_FILE_MAP[$up_rel]}"
        local temp_file="${TEMP_DIR}/pkg_${up_rel//\//_}"

        if [ -f "$temp_file" ]; then
            mkdir -p "$(dirname "$local_file")"
            cp "$temp_file" "$local_file"
        fi
    done

    # Sync proton-shims files from packages/
    echo -e "\n${BLUE}Syncing ${#PROTON_FILES[@]} proton-packages files...${NC}"
    for file_path in "${PROTON_FILES[@]}"; do
        local local_file="${PROTON_PACKAGES_DIR}/${file_path}"
        local temp_file="${TEMP_DIR}/packages_${file_path}"

        if [ -f "$temp_file" ]; then
            mkdir -p "$(dirname "$local_file")"
            cp "$temp_file" "$local_file"
        fi
    done

    echo -e "\n${BLUE}Syncing ${#PLAN_REF_FILE_MAP[@]} plan reference files...${NC}"
    for up_rel in "${!PLAN_REF_FILE_MAP[@]}"; do
        local local_file="${UPSTREAM_DIR}/${PLAN_REF_FILE_MAP[$up_rel]}"
        local temp_file="${TEMP_DIR}/plan_${up_rel//\//_}"

        if [ -f "$temp_file" ]; then
            mkdir -p "$(dirname "$local_file")"
            cp "$temp_file" "$local_file"
        fi
    done

    # Apply patches after syncing pristine files. The pin is only recorded
    # once the build gate has passed (see the end of this script): it names
    # the upstream commit the tree actually builds against.
    apply_patches
}

# Summary and prompt
echo ""
total_changes=$((${#CHANGED_FILES[@]} + ${#FAILED_FILES[@]} + ${#CHANGED_PKG_FILES[@]} + ${#FAILED_PKG_FILES[@]} + ${#CHANGED_SHIMS_FILES[@]} + ${#FAILED_SHIMS_FILES[@]} + ${#CHANGED_TEST_FILES[@]} + ${#FAILED_TEST_FILES[@]} + ${#CHANGED_PLAN_FILES[@]} + ${#FAILED_PLAN_FILES[@]} + ${#CHANGED_SOURCE_FILES[@]}))

if [ $total_changes -eq 0 ]; then
    echo -e "${GREEN}Everything up to date.${NC}"
    exit 0
fi

echo -e "${YELLOW}Summary:${NC}"
[ ${#CHANGED_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_FILES[@]} upstream file(s) changed"
[ ${#CHANGED_PKG_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_PKG_FILES[@]} lumo-api-client package file(s) changed"
[ ${#CHANGED_SHIMS_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_SHIMS_FILES[@]} proton-packages file(s) changed"
[ ${#CHANGED_TEST_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_TEST_FILES[@]} upstream test file(s) changed"
[ ${#FAILED_TEST_FILES[@]} -gt 0 ] && echo -e "  ${#FAILED_TEST_FILES[@]} upstream test download failure(s)"
[ ${#FAILED_FILES[@]} -gt 0 ] && echo -e "  ${#FAILED_FILES[@]} download failure(s)"
[ ${#FAILED_PKG_FILES[@]} -gt 0 ] && echo -e "  ${#FAILED_PKG_FILES[@]} lumo-api-client download failure(s)"
[ ${#FAILED_SHIMS_FILES[@]} -gt 0 ] && echo -e "  ${#FAILED_SHIMS_FILES[@]} proton-packages download failure(s)"
[ ${#CHANGED_PLAN_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_PLAN_FILES[@]} plan reference file(s) changed"
[ ${#FAILED_PLAN_FILES[@]} -gt 0 ] && echo -e "  ${#FAILED_PLAN_FILES[@]} plan reference download failure(s)"
[ ${#CHANGED_SOURCE_FILES[@]} -gt 0 ] && echo -e "  ${#CHANGED_SOURCE_FILES[@]} shim/adapted source(s) changed"

if [ ${#FAILED_FILES[@]} -gt 0 ] || [ ${#FAILED_PKG_FILES[@]} -gt 0 ] || [ ${#FAILED_SHIMS_FILES[@]} -gt 0 ] || [ ${#FAILED_TEST_FILES[@]} -gt 0 ] || [ ${#FAILED_PLAN_FILES[@]} -gt 0 ]; then
    echo -e "\n${RED}Cannot sync: file(s) failed to download.${NC}"
    echo "Fix the issue (check network, remove stale entries) and retry."
    exit 1
fi

if [ "$VERIFY_WARNINGS" -gt 0 ]; then
    echo -e "\n${RED}Blocking: $VERIFY_WARNINGS rewritten import(s) do not resolve in the local tree.${NC}"
    echo "These usually need a shim (e.g. packages/proton/src/shared/lib/api/helpers/"
    echo "apiErrorHelper.ts exporting getApiError) BEFORE syncing, or the build"
    echo "will break. See the '!' lines above. Fix or extend PLANNED_TARGETS, then re-run."
    exit 1
fi

echo ""
read -rp "Sync now? [y/N] " answer
if [[ ! "$answer" =~ ^[Yy]$ ]]; then
    echo "Cancelled."
    exit 0
fi

# Refuse to sync on top of a dirty tree: patch-conflict resolution (like the
# 2026-12-10 sync: 238 tsc errors across 20 files) requires a clean base so
# every change in `git diff` is attributable to THIS sync.
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    echo -e "\n${RED}Cannot sync: working tree is dirty.${NC}"
    echo "Commit or stash your changes first — the sync must produce a"
    echo "reviewable diff of only its own changes, and conflict resolution"
    echo "needs a clean fallback (git checkout -- <file>)."
    exit 1
fi

sync_files

# Build gate: the sync touches intertwined app files (reducers, sagas, typed
# helpers); upstream drift regularly introduces cross-file type errors that
# only surface at compile time. Fail loudly BEFORE the pin is recorded, or
# the repo ends up pinned to a commit it cannot build against (2026-12-10:
# full sync pulled Message/block/Credentials refactors we had no types for).
PIN_FILE="scripts/upstream/last-sync-commit"

# Unresolved patch conflicts make tsc fail on the markers themselves, which
# hides the real type errors behind them. Stop earlier and point at the files.
conflicted=$(grep -rl '^<<<<<<< ' packages/lumo/src packages/proton/src 2>/dev/null || true)
if [ -n "$conflicted" ]; then
    echo ""
    echo -e "${RED}Patch conflicts left markers — resolve them first:${NC}"
    echo "$conflicted" | sed 's/^/  /'
    echo ""
    echo "  git checkout -- <file>   rolls back to the last sync"
    echo "  file.orig                holds the pre-patch file for comparison"
    exit 1
fi

echo -e "\n${BLUE}Build gate: tsc --noEmit ...${NC}"
if ! npx tsc --noEmit -p tsconfig.json; then
    echo ""
    echo -e "${RED}BUILD GATE FAILED — the synced tree does not typecheck.${NC}"
    echo ""
    echo "Resolve the errors by hand (merge our shim divergence with the"
    echo "upstream change), then re-run this script to refresh the pin."
    echo ""
    echo "Conflict resolution recipe (files carry <<<</=====/>>>> markers,"
    echo "companions as .orig/.rej beside them):"
    echo "  1. OUR side  = git show HEAD:packages/lumo/src/<file>  (patched old state)"
    echo "  2. UPSTREAM  = raw.githubusercontent.com/.../main/applications/lumo/src/app/<file>"
    echo "  3. Merge: take the upstream BODY, re-apply our delta (imports from"
    echo "     the local barrel './index', Node-only shims, removed UI modules)"
    echo "  4. Regenerate the affected patches AFTER the tree typechecks:"
    echo "       bash scripts/upstream/create-patch.sh <file-under-packages/lumo/src> 'desc'"
    echo "     create-patch now PRESERVES the existing DEP-3 header."
    echo ""
    echo "To roll back cleanly:"
    echo "  git checkout -- packages/lumo/src packages/proton/src"
    echo "  rm -f \$(git status --porcelain | awk '\$1==\"??\" {print \$2}')  # synced-orphaned new files"
    echo "  (the pin in $PIN_FILE stays at the previously synced commit until the tree builds)"
    exit 1
fi

# Record the pin only after the build gate passed: it names the upstream
# commit this tree actually builds against.
echo "$LATEST_COMMIT" > "$PIN_FILE"
echo -e "  Updated .last-sync-commit (${LATEST_COMMIT:0:12})"

# Also update docs/upstream.md for human reference (Last sync line in
# the Source section; the authoritative pin lives in last-sync-commit).
if [ -f "docs/upstream.md" ]; then
    sed -i "s/- \*\*Last sync:\*\* commit \`[a-f0-9]*\` — .*/- **Last sync:** commit \`${LATEST_COMMIT}\` — $(date +%Y-%m-%d) (updated by \`sync.sh\`; the authoritative pins are \`scripts\/upstream\/last-sync-commit\` and the per-package \`UPSTREAM\` files)/" "docs/upstream.md"
fi

echo -e "\n${GREEN}Sync complete.${NC} Review changes with git diff, then commit."
