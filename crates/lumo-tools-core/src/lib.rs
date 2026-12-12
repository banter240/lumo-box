//! Tool core extracted from ProtonLumo/lumo-desktop (pin b977c17).
//!
//! Layout mirrors upstream `src-tauri/src/tools/` minus the Tauri seams:
//! persistence locations and host notifications are injected by the
//! embedding server (see UPSTREAM.md for the extraction contract).

pub mod auth;
pub mod child_process;
pub mod command_path;
pub mod connector_state;
pub mod connectors;
pub mod error;
pub mod exposure;
pub mod hidden_text;
pub mod oauth;
pub mod path_guard;
pub mod registry;
pub mod result_store;
pub mod settings;
