# Proton WebClients Upstream Files

This document is for contributors maintaining the integration with Proton's WebClients.

---

## Source

- **Repository:** https://github.com/ProtonMail/WebClients
- **Branch:** `main`
- **Last sync:** commit `321ec53056fdbc409cdcb03358eb3f0ecf9df04e` — 2026-12-28 (updated by `sync.sh`; the authoritative pins are `scripts/upstream/last-sync-commit` and the per-package `UPSTREAM` files)
- **Paths:**
  - `applications/lumo/src/app/` - Lumo application code
  - `packages/lumo-api-client/` - Extracted Lumo API client package (successor of the former
    `applications/lumo/src/app/lib/lumo-api-client/` and `keys.ts`; synced via `PKG_FILE_MAP` with
    import rewrites, see `sync.sh`)
  - `packages/` - Shared packages (`@proton/crypto`, `@proton/shared`, etc.). Note: the
    `packages/crypto` and `packages/utils` monorepo dirs were removed upstream in favor of the
    published `@protontech/crypto` npm package - our vendored copies under `packages/proton/src/`
    are frozen local shims now.
- **License:** GPLv3

## Where does Proton code live? (the map)

Every piece of Proton-derived code is attributable at its location. Find it
by what you need to do with it:

| You are looking at…                                          | It lives in…                         | Status                                                                                                                                                | Why it is not somewhere else                                                                                                             |
| ------------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Vendored WebClients code (1:1 syncs + shims)                 | `packages/lumo/`, `packages/proton/` | DO NOT EDIT; refreshed by `npm run sync-upstream`; provenance in each package's `UPSTREAM` + `LICENSE`                                                | Separate npm workspace so the sync pipeline and path aliases (`@lumo/*`, `@proton/*`) stay machine-stable                                |
| Vendored desktop webview bundles (bridges, bundled pages)    | `packages/lumo-webview/`             | DO NOT EDIT; refreshed by `scripts/upstream/sync-webview.sh`; provenance in `UPSTREAM`                                                                | Upstream refresh must overwrite lumo_box glue without touching adapters                                                                  |
| Our own wire adapters (protocol mirrors of WebClients logic) | `src/proton/`                        | Editable; each file carries an upstream-reference header                                                                                              | Adapters intentionally diverge (scoped to what the proxy needs); mixing them into `packages/` would break the 1:1 sync guarantee         |
| Derivative ports of desktop Rust code                        | e.g. `src/skills/skill-cache.ts`     | Editable; provenance header names the upstream file and every intentional divergence                                                                  | Ported to the connector registry, not synced; kept next to the layer it plugs into                                                       |
| Vendored desktop tool engine (Rust)                          | `crates/lumo-tools-core/`            | DO NOT EDIT; refreshed by `scripts/upstream/sync-tools-core.sh`; provenance in `crates/lumo-tools-core/UPSTREAM(.md)`; seam deltas live in `patches/` | Synced crate so `git diff` against a fresh extraction stays reviewable; NAPI bindings (`crates/lumo-tools-core-napi/`) expose it to Node |
| Vendored privacy guard (Rust, from lumo-code)                | `crates/lumo-privacy/`               | DO NOT EDIT; refreshed by `scripts/upstream/sync-lumo-privacy.sh`; provenance in `crates/lumo-privacy/UPSTREAM(.md)`; seam deltas live in `patches/` | Pattern stage only (ONNX name model dropped); NAPI bindings (`PrivacyGuard`/`PrivacyStream`) live in `crates/lumo-tools-core-napi/src/privacy.rs` |
| Upstream reference clones (pinned)                           | Local, gitignored, never in git     | Never imported, never shipped. Local tooling checks them out at the PINS in `UPSTREAM` files / `last-sync-commit` / `lumo-code-pin` and reports drift | Local only — the repo source of truth is the pins, never a clone |

**The rule:** `packages/` means "Proton land — don't edit, sync it"; anything under
`src/` is ours, but when it mirrors or ports upstream logic, the file header
must say exactly which upstream file it mirrors and how it diverges. When in
doubt, this document plus the `UPSTREAM` files are the authoritative map.

## Strategy

We prefer to pull files unchanged from upstream. When that's not possible:

| Problem                         | Solution            | Location                 |
| ------------------------------- | ------------------- | ------------------------ |
| `@proton/*` imports             | tsconfig path alias | `packages/proton/`       |
| Relative import to missing file | Shim at that path   | `packages/lumo/`         |
| Minor code tweaks               | DEP-3 patch         | `packages/lumo/patches/` |
| Major rewrites                  | Shim (replace file) | `packages/lumo/`         |

## Directory Structure

Upstream code lives in workspace packages (separate from `src/`):

```
packages/
├── lumo/                # @lumo - DO NOT EDIT MANUALLY
│   ├── patches/
│   │   ├── series
│   │   ├── keys.patch
│   │   ├── redux-sagas-index.patch
│   │   ├── redux-types-api.patch
│   │   └── indexedDb-db.patch
│   ├── src/                    # Mirrors applications/lumo/src/app/ (plus
│   │   │                       # packages/lumo-api-client/ via PKG_FILE_MAP)
│   │   ├── config.ts           # Shim
│   │   ├── crypto/             # Synced where unchanged; index.ts is a shim
│   │   ├── lib/
│   │   │   └── lumo-api-client/  # Synced from packages/lumo-api-client/
│   │   │                          (imports rewritten to local layout)
│   │   ├── mocks/              # Scenario-handler shim (upstream __mocks__/)
│   │   ├── plan-upstream/      # Reference copies from packages/payments/core/
│   │   ├── redux/              # Synced + patched
│   │   └── ...
│   └── package.json
├── proton/            # @proton - DO NOT EDIT MANUALLY
│   ├── src/                    # Mirrors packages/ structure
│   │   ├── crypto/
│   │   │   ├── lib/
│   │   │   │   ├── proxy/proxy.ts     # Frozen shim (CryptoProxy)
│   │   │   │   ├── subtle/aesGcm.ts   # Frozen copy (packages/crypto removed upstream)
│   │   │   │   ├── subtle/hash.ts     # Frozen copy (packages/crypto removed upstream)
│   │   │   │   └── utils.ts           # Frozen shim
│   │   │   └── index.ts               # Barrel export
│   │   ├── shared/lib/                # Local shims
│   │   └── utils/mergeUint8Arrays.ts  # Frozen copy (packages/utils removed upstream)
│   └── package.json
src/
├── shims/                      # Non-Proton shims (polyfills, wrappers)
│   ├── console.ts              # Logger redirect
│   ├── fetch-adapter.ts        # HTTP adapter
│   ├── indexeddb-polyfill.ts   # SQLite-backed IndexedDB
│   ├── uint8array-base64-polyfill.ts  # ES2024 polyfill
│   ├── lodash-*.ts             # ESM wrappers
│   └── ...
└── ...                         # Your application code
```

## Current State

- **100 files** synced from `applications/lumo/src/app/` (`LUMO_FILES`); all but the
  handful listed under Patched Files below are upstream-verbatim
- **34 moved files** synced from `packages/lumo-api-client/` via the `PKG_FILE_MAP` in `sync.sh`
  (mapped to `packages/lumo/src/lib/lumo-api-client/…` and `packages/lumo/src/keys.ts` / `types-api.ts`,
  with import specifiers rewritten to the local layout)
- **3 frozen files** formerly synced from `packages/` (aesGcm.ts, hash.ts, mergeUint8Arrays.ts —
  upstream removed `packages/crypto` and `packages/utils` in favor of the `@protontech/crypto` npm package)
- **10 patches** for Node.js adaptations (IndexedDB transaction healing, declaration-export
  and import-suffix details — see Patched Files)
- **22 shims** in `lumo/` (local implementations; listed in `sync.sh` as `LUMO_SHIMS`; two more
  pure-local files have no upstream counterpart and are only listed in the table below)
- **9 shims** (incl. `shared/lib/interfaces/Api.ts`), **1 `lumo-api-client` shim** (`core/desktop-tools.ts`,
  listed as `PKG_SHIMS`) and **1 synced file** (`lumo-usage/nativeMobileApp.ts`) in `proton/` (the crypto ones are frozen)
- **14 shims** in `shims/` (polyfills and library wrappers)
- **2 plan reference files** synced verbatim from `packages/payments/core/` via
  `PLAN_REF_FILE_MAP` (`plan-upstream/lumo-limits-raw.ts`, `plan-upstream/entitlement-names.ts`;
  the `-raw` file is a reference only and excluded from `tsc`)

## Updating from Upstream

```bash
npm run sync-upstream
```

The script:

1. Downloads files from GitHub and compares with local
2. Downloads moved files from `packages/lumo-api-client/`, rewrites their import
   specifiers to the local layout (`../keys` → `../../../keys`,
   `@protontech/crypto` → `@proton/crypto/lib`, `@proton/lumo-api-client/…` →
   `@lumo/…`), then compares with local
3. Shows changes to shim source files (with GitHub diff links)
4. Warns when rewritten imports don't resolve locally (shim needed)
5. Prompts to sync
6. Copies upstream files and applies patches
7. On patch conflict: produces git-style conflict markers (`<<<<<<<`, `>>>>>>>`)

Review changes with `git diff`, then `npm run build`.

## File Categories

### Synced Files (LUMO_FILES + PKG_FILE_MAP)

Pulled (unchanged for `LUMO_FILES`; with import rewrites for `PKG_FILE_MAP`) and optionally
patched. See `sync.sh` for the full lists.

### Patched Files

| File                                | Patch                             | Description                                                     |
| ----------------------------------- | --------------------------------- | --------------------------------------------------------------- |
| `keys.ts`                           | `keys.patch`                      | Export for Node.js (no webpack DefinePlugin)                    |
| `indexedDb/db.ts`                   | `indexedDb-db.patch`              | Heal indexeddbshim auto-committed transactions throughout DbApi |
| `redux/sagas/index.ts`              | `redux-sagas-index.patch`         | Read IDB stores in separate transactions (auto-commit)          |
| `redux/sagas/conversations.ts`      | `redux-sagas-conversations.patch` | Redux-first soft-delete ordering (sync store contract)          |
| `util/date.ts`                      | `redux-util-date.patch`           | Drop UI-only i18n helper                                        |
| `redux/slices/meta/initialization.ts` | `redux-init.patch`              | Export `InitializationState` for declaration emit               |
| `redux/slices/guestMigration.ts`    | `redux-slices-guestMigration.patch` | Export `GuestMigrationState` for declaration emit             |
| `redux/slices/meta/errors.ts`       | `redux-slices-meta-errors.patch`  | Export `ErrorState` for declaration emit                        |
| `types-api.ts`                      | `redux-types-api.patch`           | `total_tokens` field + `IMAGE_ASPECT_RATIOS` tuple              |
| `providers/modelTierConstants.ts`   | `providers-modelTierConstants.patch` | Drop `.ts` import suffix (moduleResolution `node`)          |

### Shims in lumo/ (LUMO_SHIMS)

Local implementations that replace upstream Lumo app files. The sync script warns when upstream changes.

| File                                                | Purpose                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `config.ts`                                         | APP_NAME, APP_VERSION, API_URL                                                       |
| `constants.ts`                                      | Upload/serialization limits (upstream file pulls @proton/payments)                   |
| `crypto/index.ts`                                   | Local crypto barrel (upstream moved to `@protontech/crypto`)                         |
| `crypto/types.ts`                                   | Local additions (AesKwCryptoKey, MasterCryptoKey) not in upstream                    |
| `components/Conversation/artifact/artifactSourceDownload.ts` | Node adaptation of the artifact download builder (no reveal/vega)           |
| `components/LumoIcon/LumoIcon.ts`                   | `IconName` type only (pure local; upstream is `.tsx`, not in `LUMO_SHIMS`)            |
| `hooks/useGuestMigration.ts`                        | `GuestMigrationData` type only (browser hook migrates localStorage)                  |
| `components/Composer/hooks/useDictation.ts`                  | Realtime transcription wire mirrored in `src/lumo-client/realtime-transcription.ts` |
| `services/generation/recovery.ts`                   | Recovery read/remove wrappers over `dbApi.recovery`                                  |
| `lib/lumo-api-client/index.ts`                      | Minimal barrel (pure local; upstream deleted the app barrel, no counterpart)          |
| `redux/slices/index.ts`                             | Core slices only (no UI slices)                                                      |
| `redux/slices/lumoUserSettings.ts`                  | Stub for Node.js                                                                     |
| `redux/store.ts`                                    | Simplified for Node.js (no browser middleware)                                       |
| `redux/rootReducer.ts`                              | No @proton/redux-shared-store                                                        |
| `util/safeLogger.ts`                                | Console logging                                                                      |
| `services/search/searchService.ts`                  | Stub                                                                                 |
| `messageHelpers.ts`                                 | Node-safe message helpers                                                            |
| `llm/index.ts`                                      | Pure turn-building subset (full upstream pipeline is Redux/IndexedDB-bound)           |
| `llm/requestContextFiles.ts`                        | Node-safe context-file collection                                                    |
| `util/resolveProjectFiles.ts`                       | Node-safe project file resolution                                                    |
| `services/modelsStore.ts`                           | Model list stub                                                                      |
| `features/client-tools/retrievalTool/exclusions.ts` | Node-safe retrieval exclusions                                                       |
| `features/client-tools/retrievalTool/knowledgeReads.ts` | Node-safe knowledge reads                                                        |
| `__mocks__/handlers.ts` (local `mocks/handlers.ts`)  | Mock scenario generators ported from upstream `__mocks__/handlers.ts`                |

(`types.ts`, `serialization.ts` and `redux/slices/attachmentLoadingState.ts` are now
upstream-verbatim and live in `LUMO_FILES`.)

### Shims in proton/ (PROTON_SHIMS)

Local implementations for `@proton/*` packages. The sync script warns when upstream changes.

| File                          | Purpose                   |
| ----------------------------- | ------------------------- |
| `shared/lib/apps/helper.ts`   | APP_NAME stub             |
| `shared/lib/fetch/headers.ts` | UID/Authorization headers |
| `shared/lib/api/helpers/apiErrorHelper.ts` | API error helpers including `getIsConnectionIssue` |
| `shared/lib/constants.ts`     | `LUMO_SHORT_APP_NAME` stub |
| `shared/lib/eventManager/eventManager.ts` | `EventManager<T>` type only |
| `shared/lib/helpers/sentry.ts` | `traceError` stub        |
| `shared/lib/interfaces/Lumo.ts` | `LumoEventResponse` type |
| `shared/lib/interfaces/Api.ts` | `Api` type alias (upstream file lives in `packages/shared/`) |
| `redux-shared-store-types/interface.ts` | `ProtonThunkArguments` type |

Local shim for a `packages/lumo-api-client/` file (`PKG_SHIMS` in `sync.sh`):

| File                          | Purpose                   |
| ----------------------------- | ------------------------- |
| `core/desktop-tools.ts`       | Headless stub for the desktop IPC surface (no Tauri bridge in Node) |

Frozen local copies (upstream removed `packages/crypto`; tracked as `PROTON_FROZEN` in `sync.sh`):

| File                          | Purpose                              |
| ----------------------------- | ------------------------------------ |
| `crypto/lib/proxy/proxy.ts`   | CryptoProxy using standard openpgp   |
| `crypto/lib/utils.ts`         | Partial (utf8/Uint8Array utils only) |
| `crypto/lib/subtle/aesGcm.ts` | Formerly synced from packages/crypto |
| `crypto/lib/subtle/hash.ts`   | Formerly synced from packages/crypto |
| `utils/mergeUint8Arrays.ts`   | Formerly synced from packages/utils  |

## Path Aliases

Two alias systems coexist:

### Package imports (for lumo-box code)

| Import    | Resolves To           |
| --------- | --------------------- |
| `@lumo/*` | `packages/lumo/src/*` |

### Upstream-compatible imports (for synced code)

Upstream code uses `@proton/*` imports. These are mapped in `tsconfig.json`:

| Import               | Resolves To                           | Note                                   |
| -------------------- | ------------------------------------- | -------------------------------------- |
| `@proton/*`          | `packages/proton/src/*`               | Wildcard for deep paths                |
| `@proton/crypto`     | `packages/proton/src/crypto/index.ts` | Barrel export                          |
| `@proton/crypto/lib` | `packages/proton/src/crypto/index.ts` | Upstream barrel imports WebWorker deps |

### Non-Proton aliases

| Import                  | Resolves To                          |
| ----------------------- | ------------------------------------ |
| `lodash/isNil`          | `src/shims/lodash-isNil.ts`          |
| `lodash/isEqual`        | `src/shims/lodash-isEqual.ts`        |
| `lodash/isObject`       | `src/shims/lodash-isObject.ts`       |
| `json-stable-stringify` | `src/shims/json-stable-stringify.ts` |
| `toposort`              | `src/shims/toposort.ts`              |
| `ttag`                  | `src/shims/ttag.ts`                  |
| `date-fns`              | `src/shims/date-fns.ts`              |
| `react-redux`           | `src/shims/react-redux.ts`           |

## Patches

Patches in `packages/lumo/patches/` use DEP-3 format. The `series` file lists them in order.

### Creating a Patch

Use the helper script:

```bash
scripts/upstream/create-patch.sh <file-path> "<description>"

# Example:
scripts/upstream/create-patch.sh indexedDb/db.ts "Fix transaction auto-commit"
# Creates: packages/lumo/patches/indexedDb-db.patch
```

The patch name is derived from the file path (`indexedDb/db.ts` → `indexedDb-db.patch`).

The script downloads the pristine upstream file, creates a diff with DEP-3 headers, and verifies it applies. After running:

1. Edit the generated `.patch` file to improve the Description
2. Add the patch name to `packages/lumo/patches/series`

### DEP-3 Format

```
Description: Short summary
 Additional lines indented with space.
 .
 Blank paragraph uses single period.
Origin: vendor
---
 path/to/file.ts | 10 ++++------
 1 file changed, 4 insertions(+), 6 deletions(-)

diff --git a/path/to/file.ts b/path/to/file.ts
--- a/path/to/file.ts
+++ b/path/to/file.ts
@@ -1,5 +1,5 @@
...
```

The `diff --git` line and `--- a/` prefix are required. Patches are applied with `patch -p1` which strips the `a/` prefix.

See [DEP-3 spec](https://dep-team.pages.debian.net/deps/dep3/).

## About proton/

The `@proton/*` packages are internal to Proton's WebClients monorepo (not published to npm). We shim them because:

- `@proton/crypto` uses pmcrypto with WebWorker architecture (browser-only)
- `@proton/shared` has deep dependency chains on other `@proton/*` packages
- Both assume browser environment; we run in Node.js

Our shims use standard `openpgp` and Node.js `crypto.subtle`.

The directory structure mirrors `packages/` so file paths match upstream. Upstream has since
removed `packages/crypto` and `packages/utils` in favor of the published `@protontech/crypto`
npm package; our vendored copies are now frozen local shims with no upstream tracking — monitor
`@protontech/crypto` releases manually.

## About shims/

Non-Proton shims that don't need upstream tracking:

| File                            | Purpose                                |
| ------------------------------- | -------------------------------------- |
| `console.ts`                    | Redirects console to pino logger       |
| `fetch-adapter.ts`              | Bridges upstream API calls to lumo-box |
| `indexeddb-polyfill.ts`         | SQLite-backed IndexedDB for Node.js    |
| `uint8array-base64-polyfill.ts` | ES2024 Uint8Array.fromBase64/toBase64  |
| `lodash-*.ts`                   | ESM wrappers for lodash functions      |
| `json-stable-stringify.ts`      | CJS/ESM interop                        |
| `toposort.ts`                   | CJS/ESM interop                        |

## Uint8Array.fromBase64 Polyfill

Upstream uses ES2024 `Uint8Array.fromBase64()` and `.toBase64()`. The polyfill in `src/shims/uint8array-base64-polyfill.ts` patches the global prototype at startup.

Native support arrives in Node.js 25+ (V8 14.1). Once Node 25/26 becomes minimum version, the polyfill can be removed.

## Upstream status: one command, all four feeds

`npm run upstream:status` (scripts/upstream/status.sh) prints every feed's
pin, the drift since that pin (commit counts + subjects in the synced
trees), and the standing list of deliberately not-adopted surfaces — so a
new upstream connector, page or prompt feature surfaces in one place
instead of being discovered late. `--no-clone` skips the network. Exit is
non-zero when a synced feed is behind, so it can gate a release.

## lumo-code feature feed (watch only, never synced)

`ProtonLumo/lumo-code` is Proton's shipped terminal agent — the harness whose
behaviour lumo-box mirrors server-side for agent clients (OpenCode, Lumo Code
against our endpoint, the CLI). It is the third upstream, deliberately
**watched, not synced**: its Rust agent runs in a terminal, not behind an
OpenAI-compatible proxy, so the value is in adopted _behaviour_, not code.

Provenance of what already came over from there:

| lumo-code source                            | lumo-box counterpart                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| `prompt.rs` `TERSE`                         | `server.terse` (src/api/request-prep.ts; the escape clause is our addition)     |
| `compaction.rs` budget/heuristic model      | `src/lumo-client/compaction.ts` (stub model, cache-stable), `request-budget.ts` |
| `repeats.rs` result-based repetition        | `src/lumo-client/repeat-guard.ts`                                               |
| `Tool::pin` fingerprints (via lumo-desktop) | connector fingerprints in `crates/lumo-tools-core`                              |
| `privacy/` (patterns)                       | synced as `crates/lumo-privacy` (`server.privacy`, `src/lumo-client/privacy.ts`) |

Grab candidates observed in the tree but not yet adopted, in rough value
order (each needs its own port + tests + docs before landing):

- **Steering notes** (`notes.rs`): marked `[Lumo Code note: …]` messages the
  harness injects — plain-text-choice detection, untrusted-content framing
  after web fetches, pasted-text framing, scratch-file cleanup reminders.
  Our wire adds tool output the model can't always distinguish; a note layer
  with a marker the server guarantees would transfer cleanly.
- **`UNTRUSTED` framing after external content** (`notes.rs`): the strongest
  single prompt-injection defense in their tree; we currently rely on client
  system prompts only.
- **Ask guideline** (`prompt.rs` `ASK`): decision-via-question-tool wording
  for clients that bring `user__ask`-like tools.
- **Compaction trigger knobs** (`compaction.rs`): 85% auto, 8k floor, 50%
  target, 24k keep-recent — our request-budget uses similar math; worth a
  cross-check before either side tunes.
- **Session peers** (`peers.rs`), **pins** (`pins.rs`), **insights/recall**:
  interesting but need conversation-store machinery we don't run.

Watch procedure: `bash scripts/upstream/watch-lumo-code.sh [--full]` clones
lumo-code, lists commits touching the watch files since the recorded pin
(`scripts/upstream/lumo-code-pin`), diffs them, and advances the pin. Nothing
is applied automatically — every adoption is a deliberate port with tests.
