# lumo-tools-core provenance

Copyright (C) 2024-2026 Proton AG. Extracted source carries the upstream
GNU GENERAL PUBLIC LICENSE v3 (see LICENSE); this crate is distributed under
the same license.

Extracted from ProtonLumo/lumo-desktop, commit 54d374ad3db80d844e22fe67ba352b788728ac31
(release 0.5.12, 2026-12-11).

Source map (upstream src-tauri/src/tools/ → crates/lumo-tools-core/src/,
all files synced by scripts/upstream/sync-tools-core.sh):

- hidden_text.rs → hidden_text.rs (verbatim, tests stripped)
- error.rs → error.rs (verbatim, tests stripped)
- exposure.rs → exposure.rs (verbatim, tests stripped)
- connector_state.rs → connector_state.rs (Tauri persistence fns replaced
  by _from_path/_to_path seams; see patches/connector_state.patch)
- command_path.rs → command_path.rs (verbatim, tests stripped)
- child_process.rs → child_process.rs (verbatim; disclaim/helper kept
  macOS-gated)
- child_process/env.rs → child_process/env.rs (verbatim, tests stripped)
- child_process/disclaim.rs → child_process/disclaim.rs (verbatim)
- child_process/helper.rs → child_process/helper.rs (verbatim)
- path_guard.rs → path_guard.rs (F9 walk prune, see below; seam tests
  kept — patches/path_guard.patch)
- connectors.rs → connectors.rs (Tauri seams; patches/connectors.patch)
- connectors/bash.rs → connectors/bash.rs (Tauri seams: from_settings
  takes AccountSettings instead of AppHandle; patches/bash.patch)
- connectors/filesystem.rs → connectors/filesystem.rs (same seam pattern;
  seam tests kept — patches/filesystem.patch)
- result_store.rs → result_store.rs (verbatim, tests stripped incl. the
  external `mod tests;` declaration)
- registry/connector.rs → registry/connector.rs (trait subset; the
  desktop ToolRegistry orchestrator itself is NOT adopted)

Not synced: settings.rs and auth.rs are lumo-box-owned datashape shims;
lib.rs is ours. Upstream `registry.rs` (full connector orchestration
including proton_mail/luminance/mcp) is intentionally not adopted.

Allowed local modifications (everything else must stay byte-close to
upstream so `git diff` against a fresh extraction stays reviewable):

1. `use crate::tools::X` → crate-local paths (`crate::X`).
2. Tauri seams replaced by injected values (paths, settings structs,
   protected directories); each deviation is recorded as a unified diff
   in patches/ against the post-strip seed state — the patch IS the
   documentation of what differs.
3. `#[cfg(test)]` upstream modules removed mechanically by the sync
   script (upstream tests stay upstream); our seam tests are reintroduced
   by the patches.
4. `path_guard.rs`: `walk()` prunes `node_modules`/`.git` directories
   (lumo-box audit F9 — server-exposed fs_search must not traverse huge
   dependency/VCS trees; the desktop has no such API surface). Look for
   `is_walk_skip` / the F9 comment on `walk`.

Known intentional divergence (not a patch, an architectural gap):
`result_store.rs` is synced verbatim but UNUSED here. On the desktop, the
ToolRegistry spills large tool results to disk and shows the model a
32 000-byte preview (MAX_PREVIEW_BYTES) with a paged `read` tool for
drill-down. We do not adopt the registry orchestrator, so there is no
read-back path — instead the bash connector's own `truncate_output`
(256 KiB, upstream code) bounds success output, and our napi seam applies
for_model(32_000) to ERROR payloads only. Net effect: success payloads
reach the model at up to 256 KiB vs the desktop's 32k preview. Deliberate:
cutting to 32k without read-back would silently destroy data. If a
result_store consumer is ever built (paged read tool), revisit this.

Same pattern for `connector_state.rs` + the always_allowed machinery:
synced verbatim but unused. On the desktop it persists per-account tool
approval decisions; here the approval gate and policy routing are
host-owned (src/connectors/registry.ts + approval-gate.ts, persisted in
the box config), so the crate-level state would duplicate that source of
truth. Do not wire it up without collapsing the host gate first.

Known gaps vs upstream 0.5.12 (deliberate, revisited on each refresh):

- `returns_file` on the Connector trait arrived upstream inside the
  `ToolRegistry` orchestrator rework: the registry now derives the
  result_store's allow_file from `connector.returns_file()` instead of
  special-casing filesystem/fs_read. Adopted here via registry/connector.rs
  (trait subset); result_store.rs carries the matching removal. The napi
  seam does not route through result_store (invoke returns the payload
  directly), so the pair is inert until a result_store consumer exists —
  same caveat as the preview-size deviation above.
- `registry/testing.rs` (upstream test scaffolding for the un-adopted
  ToolRegistry) is not synced; `registry.rs` itself remains un-adopted by
  design (see source map).
- `connectors/proton_mail/*`, `connectors/luminance/*`, `browser.rs`,
  `echo.rs`, `keychain/*`, `approvals.rs`, `commands.rs`, `icons.rs`,
  `oauth.rs` (upstream flavor), `result_reader.rs`, `mcp/preset.rs`,
  `mcp/chromium_browsers.rs` have no counterpart in this crate.
  mcp/ mod.rs stays lumo-box-owned and sync-silent (see source map note).

Recorded deviations from upstream 0.5.12 (all others removed at the
0.5.12 refresh; the crate now compiles against the pure upstream
shapes wherever the napi seam does not force visibility):

- `registry/connector.rs`: `fingerprint` stays `pub` (upstream
  `pub(crate)`) — the napi layer hashes auto-approval pinning through it.
- `connector_state.rs`: `Choice` stays `pub` (upstream `pub(super)`);
  persistence fns are the `_from_path/_to_path` seams. `ToolPolicy`
  keeps its upstream shape (no Default; 0.5.12 removed it and nothing
  here needs it back).
- `exposure.rs`: `Gate`/`Tracker` stay `pub` — the napi approval flow
  consumes them.
- Owned `connectors/mcp/tests.rs` pins the 0.5.12 reality that
  ToolDefinition caches without a policy no longer deserialize.
- `Cargo.toml` drops `rand`: upstream's only consumer is
  `browser_login.rs` (not adopted — Tauri browser flow). Resync must
  drop it again when the manifest hash is copied from upstream.

Reproduction contract: running the sync script against the pinned commit
above reproduces this crate byte-exactly (residual `git diff` = 0). Any
conflict aborts loudly (.rej files left in place); never hand-edit synced
files — re-record the corresponding patch instead.

Refresh: bash scripts/upstream/sync-tools-core.sh [commit-or-ref]

Pin bookkeeping: the WebClients pin lives in scripts/upstream/last-sync-commit
(maintained by sync.sh); this crate's pin lives HERE (updated in place by the
script) and in the generated `crates/lumo-tools-core/UPSTREAM` stamp file —
deliberately separate, the two upstreams (ProtonMail/WebClients vs
ProtonLumo/lumo-desktop) move independently.
