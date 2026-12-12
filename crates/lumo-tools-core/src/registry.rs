//! Connector-facing trait surface. The `ToolRegistry` dispatcher itself stays upstream
//! (`src-tauri/src/tools/registry.rs`); only `registry/connector.rs` is extracted.

pub mod connector;

pub use connector::{
    ApprovalDecision, ApprovalGate, Capabilities, Connector, ConnectorDescriptor,
    ConnectorManifest, Credentialed, RegistryHost, Session, ToolDefinition,
};
