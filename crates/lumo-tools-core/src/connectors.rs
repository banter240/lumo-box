//! Built-in connectors. Extracted so far: `filesystem`, `bash` and `mcp`
//! (upstream `src-tauri/src/tools/connectors.rs` also lists browser, echo,
//! luminance and proton_mail, which are not part of this crate yet).

pub mod bash;
pub mod filesystem;
pub mod mcp;

pub use bash::BashConnector;
pub use filesystem::FilesystemConnector;
