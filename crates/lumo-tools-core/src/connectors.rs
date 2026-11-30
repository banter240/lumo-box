//! Built-in connectors. Extracted so far: `filesystem` and `bash` (upstream
//! `src-tauri/src/tools/connectors.rs` also lists browser, echo, luminance, mcp and
//! proton_mail, which are not part of this crate yet).

pub mod bash;
pub mod filesystem;

pub use bash::BashConnector;
pub use filesystem::FilesystemConnector;
