# lumo-privacy provenance

Copyright (C) Proton AG. Extracted source carries the upstream GNU GENERAL
PUBLIC LICENSE v3 (see LICENSE); this crate is distributed under the same
license.

Extracted from ProtonLumo/lumo-code (crates/lumo-llm/src/privacy/).
The box adopts the **patterns** stage only: the ONNX name-finding model
(`ml.rs`, `models.rs`) needs a downloaded model and a loaded ONNX Runtime,
which static Linux builds cannot load, and the proxy context makes its scan
cost outweigh its value. `PrivacyProvider` / `PrivacyConfig::merge` are
host-framework seams (lumo-code's provider trait, project privacy.json) with
no counterpart here.

Source map (upstream crates/lumo-llm/src/privacy/ -> crates/lumo-privacy/src/,
synced by scripts/upstream/sync-lumo-privacy.sh):

- mod.rs -> lib.rs (Guard, Vault, Pending + their tests; provider + ML
  trimmed, see patch)
- recognize.rs -> recognize.rs (Patterns, Deny, Detector, tests verbatim)

Not synced: ml.rs, models.rs (ONNX NER model, model catalogue/download).

Allowed local modifications:

1. Upstream `#[cfg(test)]` modules stay in the synced files. Tests bound to
   seams we trimmed (`PrivacyProvider`, `ChatRequest`, `MockProvider`,
   `MlConfig`, `PrivacyConfig::merge`) are removed or rewritten against the
   Guard API in patches/lib.patch; the pattern tests are untouched.
2. Host seams trimmed in patches/lib.patch (public visibility for the napi
   seam, `PrivacyProvider`/`mask_request`/`preview` removed, ML config
   removed, `PrivacyConfig::check` made callable by the loader).
3. patches/recognize.patch drops `project_deny` (no project privacy.json in
   the box; one config source).

Refresh: bash scripts/upstream/sync-lumo-privacy.sh [commit-or-ref]
