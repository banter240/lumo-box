//! Capability grants passed in by the embedding server (upstream `src-tauri/src/settings.rs`
//! keeps the file-I/O half behind Tauri; only the data shape is extracted).

use serde::{Deserialize, Serialize};

/// Capability grants, stored per account. A grant made under one account must not apply under
/// another.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct AccountSettings {
    #[serde(default)]
    pub filesystem_allowed_roots: Vec<String>,
    #[serde(default)]
    pub filesystem_write_enabled: bool,
    #[serde(default)]
    pub bash_enabled: bool,
}
