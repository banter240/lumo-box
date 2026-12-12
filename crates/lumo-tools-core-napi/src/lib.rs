//! napi bindings for lumo-tools-core. Contract mirrors src/connectors/registry.ts:
//! manifests + invoke with policy routing. The approval gate stays host-owned
//! (TS side); this layer is the Rust execution engine behind the same wire.

#![deny(clippy::all)]

use lumo_tools_core::connectors::bash::BashConnector;
use lumo_tools_core::connectors::filesystem::FilesystemConnector;
use lumo_tools_core::error::ToolError;
use lumo_tools_core::registry::connector::Connector;
use lumo_tools_core::settings::AccountSettings;
use napi::bindgen_prelude::*;
use napi::{Result, Status};
use napi_derive::napi;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::Mutex;

/// Max bytes of error text the model may see. Mirrors the desktop's
/// MAX_PREVIEW_BYTES budget (result_store.rs:8, applied via
/// ToolError::for_model before IPC) — the napi envelope is our IPC
/// equivalent, so the budget must be identical, not invented.
const MODEL_ERROR_MAX_BYTES: usize = 32_000;

/// Wire parity with TS ConnectorError codes (src/connectors/types.ts).
///
/// AccessDenied from the filesystem connector splits by meaning: "path
/// outside allowed roots" (a user-visible contract code, pinned by
/// tests/unit/engine.test.ts) maps to "outside_roots", everything else
/// (unavailable write permissions, policy refusals) stays "denied".
fn tool_error_to_payload(err: &ToolError) -> Value {
    let code = match err {
        ToolError::UnknownConnector(_) | ToolError::UnknownTool(_) => "not_found",
        ToolError::ConnectorDisabled | ToolError::ToolDisabled => "disabled",
        ToolError::AccessDenied(message)
            if message.contains("outside allowed roots") =>
        {
            "outside_roots"
        }
        ToolError::AccessDenied(_) => "denied",
        ToolError::NotAuthenticated | ToolError::Retired | ToolError::ApprovalDenied => {
            "denied"
        }
        ToolError::InvalidInput(_) => "invalid_input",
        ToolError::NotReady(_) => "not_ready",
        // Transport failure: the connector did not fail, the network did.
        // The desktop tracks this via is_transport(); we surface it as its
        // own code so TS-side health semantics can do the same later.
        ToolError::Unreachable(_) => "unreachable",
        ToolError::ExecutionFailed(_) => "execution",
    };
    json!({ "code": code, "message": err.to_string() })
}

#[napi(object)]
pub struct JsInvokeOutcome {
    pub ok: bool,
    /// `{ code, message }` wire-parity payload on failure.
    pub error: Option<String>,
    /// Serialized tool result on success (arbitrary JSON, string transport).
    pub value: Option<String>,
}

#[napi]
pub struct FacadeRegistry {
    backends: Arc<Mutex<Vec<Arc<dyn Connector>>>>,
}

#[napi]
impl FacadeRegistry {
    /// `settings` follows the desktop AccountSettings shape (serde-compatible).
    #[napi(constructor)]
    pub fn new(settings: serde_json::Value, protected: Vec<String>) -> Result<Self> {
        let settings: AccountSettings = serde_json::from_value(settings)
            .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
        let mut backends: Vec<Arc<dyn Connector>> = Vec::new();
        if settings.bash_enabled {
            backends.push(Arc::new(BashConnector::from_settings(&settings)));
        }
        if !settings.filesystem_allowed_roots.is_empty() {
            let protected: Vec<std::path::PathBuf> =
                protected.into_iter().map(Into::into).collect();
            backends.push(Arc::new(FilesystemConnector::from_settings(
                &settings,
                protected,
            )));
        }
        Ok(Self {
            backends: Arc::new(Mutex::new(backends)),
        })
    }

    /// Manifests mirroring ConnectorManifest (src/connectors/types.ts).
    ///
    /// blocking_lock: the JS thread is not a tokio runtime worker, so this
    /// cannot deadlock today — but it is fragile if someone ever calls this
    /// from an async context. The registry is write-once after construction
    /// in practice, so contention is nil.
    #[napi]
    pub fn manifests(&self) -> Vec<serde_json::Value> {
        let reg = self.backends.blocking_lock();
        reg.iter()
            .map(|c| {
                let desc = c.descriptor();
                json!({
                    "id": desc.id,
                    "display_name": desc.display_name,
                    "description": desc.description,
                    "version": desc.version,
                    "icon": desc.icon,
                    "readiness": c.readiness(),
                    "status": c.readiness(),
                    "enabled": true,
                    "tools": c.tools(),
                })
            })
            .collect()
    }

    /// Execute one tool call. Returns a JSON string: `{"ok":true,"value":...}`
    /// or `{"ok":false,"error":{"code","message"}}`.
    ///
    /// The registry lock is held only for the connector lookup; the connector
    /// itself is invoked through its Arc after the guard is dropped, so a
    /// slow bash call on one connector never serializes unrelated connectors.
    /// (Upstream's desktop registry serializes per registry; we can afford
    /// the finer grain because our seam owns the wiring.)
    #[napi]
    pub async fn invoke(&self, connector_id: String, tool_name: String, input: Value) -> Result<String> {
        let cid = connector_id.clone();
        let backends = self.backends.clone();
        let outcome = {
            let reg = backends.lock().await;
            match reg.iter().find(|c| c.id() == cid) {
                Some(conn) => {
                    let conn = Arc::clone(conn);
                    drop(reg);
                    Some(conn.invoke(&tool_name, input).await)
                }
                None => None,
            }
        };
        match outcome {
            Some(Ok(v)) => Ok(json!({ "ok": true, "value": v }).to_string()),
            Some(Err(e)) => {
                // Desktop parity: strip smuggled characters and bound the
                // error text before it crosses the boundary to the model
                // (ToolError::for_model does exactly this before the
                // desktop's IPC).
                let model_view = e.for_model(MODEL_ERROR_MAX_BYTES);
                Ok(
                    json!({ "ok": false, "error": tool_error_to_payload(&model_view) })
                        .to_string(),
                )
            }
            None => Ok(json!({
                "ok": false,
                "error": { "code": "not_found", "message": format!("Unknown connector: {}", connector_id) }
            })
            .to_string()),
        }
    }
}
