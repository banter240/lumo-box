//! napi bindings for lumo-tools-core. Contract mirrors src/connectors/registry.ts:
//! manifests + invoke with policy routing. The approval gate stays host-owned
//! (TS side); this layer is the Rust execution engine behind the same wire.

#![deny(clippy::all)]

mod privacy;

use lumo_tools_core::auth::{SecretStore, Secrets};
use lumo_tools_core::exposure::{self, Gate as ExposureGate, Tracker};
use lumo_tools_core::connector_state::{
    load_connector_state_from_path, save_connector_state_to_path, Choice as ConnectorChoice,
    ConnectorState, ToolPolicy,
};
use lumo_tools_core::connectors::bash::BashConnector;
use lumo_tools_core::connectors::filesystem::FilesystemConnector;
use lumo_tools_core::connectors::mcp;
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

/// Result of migrate_mcp_servers: the full (possibly rewritten) server
/// list ready to persist, plus the ids that were rewritten. An empty
/// `migrated` means "nothing changed, skip the save".
#[napi(object)]
pub struct McpMigrationOutcome {
    pub servers: Vec<serde_json::Value>,
    pub migrated: Vec<String>,
}

/// Secret storage for the box server: a JSON file inside the data dir
/// (upstream: the OS keychain behind Tauri). Named `connector-secrets.json`;
/// one flat map, same namespacing keys as upstream (mcp-<id>:...).
pub struct FileSecretStore {
    path: std::path::PathBuf,
}

impl FileSecretStore {
    fn entries(&self) -> std::collections::HashMap<String, String> {
        std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    fn write(&self, entries: &std::collections::HashMap<String, String>) -> std::result::Result<(), String> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let content = serde_json::to_string(entries).map_err(|e| e.to_string())?;
        // 0600-equivalent: secrets at rest. Unix perms first, then write.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let existed = self.path.exists();
            if !existed {
                if let Ok(f) = std::fs::File::create(&self.path) {
                    let _ = f.set_permissions(std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        std::fs::write(&self.path, content).map_err(|e| e.to_string())
    }
}

#[async_trait::async_trait]
impl SecretStore for FileSecretStore {
    async fn store(&self, name: &str, secret: &str) -> std::result::Result<(), String> {
        let mut entries = self.entries();
        entries.insert(name.to_string(), secret.to_string());
        self.write(&entries)
    }

    async fn load(&self, name: &str) -> std::result::Result<Option<String>, String> {
        Ok(self.entries().get(name).cloned())
    }

    async fn delete(&self, name: &str) -> std::result::Result<(), String> {
        let mut entries = self.entries();
        entries.remove(name);
        self.write(&entries)
    }
}

#[napi]
pub struct FacadeRegistry {
    backends: Arc<Mutex<Vec<Arc<dyn Connector>>>>,
    secrets: Secrets,
    tool_dir: std::path::PathBuf,
    /// Persisted tool-policy/approval state, desktop connector_state.json
    /// shape. Mutations save at once (upstream: RegistryHost::persist).
    state: std::sync::RwLock<ConnectorState>,
    state_path: std::path::PathBuf,
    /// Exposure tracking (upstream tools::exposure::Tracker on the
    /// ToolRegistry): records what results entered the model's context,
    /// decides gates per call. In-memory, like upstream.
    tracker: std::sync::Mutex<Tracker>,
}

#[napi]
impl FacadeRegistry {
    /// `settings` follows the desktop AccountSettings shape (serde-compatible).
    /// `data_dir` hosts mcp_tools/ caches and connector-secrets.json
    /// (upstream: account-scoped dirs behind Tauri).
    #[napi(constructor)]
    pub fn new(settings: serde_json::Value, protected: Vec<String>, data_dir: String) -> Result<Self> {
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
        let data_dir = std::path::PathBuf::from(data_dir);
        let state_path = data_dir.join("connector_state.json");
        let state = load_connector_state_from_path(&state_path)
            .map_err(|e| Error::new(Status::GenericFailure, e))?;
        Ok(Self {
            backends: Arc::new(Mutex::new(backends)),
            secrets: std::sync::Arc::new(FileSecretStore {
                path: data_dir.join("connector-secrets.json"),
            }),
            tool_dir: data_dir,
            state: std::sync::RwLock::new(state),
            state_path,
            tracker: std::sync::Mutex::new(Tracker::default()),
        })
    }

    /// The fingerprint to pin an approval to: MCP tools only, whose servers
    /// can change them under the user's feet (upstream registry.rs pinnable).
    fn pinnable(&self, connector_id: &str, tool_name: &str) -> Option<String> {
        if !connector_id.starts_with("mcp-") {
            return None;
        }
        let reg = self.backends.blocking_lock();
        reg.iter()
            .find(|c| c.id() == connector_id)?
            .tools()
            .into_iter()
            .find(|tool| tool.name == tool_name)
            .map(|tool| tool.fingerprint())
    }

    fn persist_state(&self, state: &ConnectorState) -> Result<()> {
        save_connector_state_to_path(&self.state_path, state)
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }

    /// Auto-approve the tool and let it run even after the conversation has
    /// read untrusted content (desktop registry.always_allow). Pins the
    /// MCP tool's fingerprint; the approval lapses when the server changes
    /// the tool. Persists connector_state.json at once.
    #[napi]
    pub fn always_allow(&self, connector_id: String, tool_name: String) -> Result<()> {
        let pin = self.pinnable(&connector_id, &tool_name);
        let mut state = self
            .state
            .write()
            .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
        state.always_allow(&connector_id, &tool_name, pin);
        self.persist_state(&state)
    }

    /// Whether always_allow holds: chosen, and the MCP tool unchanged since.
    /// A changed fingerprint reports false without withdrawing the stored
    /// choice (re-approving rewrites the pin).
    #[napi]
    pub fn is_always_allowed(&self, connector_id: String, tool_name: String) -> bool {
        let state = match self.state.read() {
            Ok(state) => state,
            Err(_) => return false,
        };
        state.is_always_allowed(&connector_id, &tool_name, || {
            self.pinnable(&connector_id, &tool_name)
        })
    }

    /// Store an explicit tool-policy choice (desktop registry.set_tool_policy).
    /// "auto_approve" pins the MCP tool's fingerprint; any other choice
    /// withdraws a stored always-allow for the tool.
    #[napi]
    pub fn choose_tool_policy(
        &self,
        connector_id: String,
        tool_name: String,
        policy: String,
    ) -> Result<()> {
        let policy = match policy.as_str() {
            "auto_approve" => ToolPolicy::AutoApprove,
            "ask" => ToolPolicy::Ask,
            "disable" => ToolPolicy::Disable,
            other => {
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("unknown tool policy: {other}"),
                ))
            }
        };
        let pin = (policy == ToolPolicy::AutoApprove)
            .then(|| self.pinnable(&connector_id, &tool_name))
            .flatten();
        let mut state = self
            .state
            .write()
            .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
        state.choose_policy(&connector_id, &tool_name, policy, pin);
        self.persist_state(&state)
    }

    /// The saved per-tool policy with lapse semantics, as the desktop's
    /// get_tool_policy step 1 (upstream registry.rs saved_tool_policy):
    /// "unset" (use the connector's declared policy), "ask",
    /// "auto_approve", "disable", or "unpinned_auto_approve" — an approval
    /// saved before pinning, which the caller must pin now (pin_approval)
    /// or treat as unset. A pinned approval whose fingerprint no longer
    /// matches reports "unset".
    #[napi]
    pub fn saved_tool_policy(
        &self,
        connector_id: String,
        tool_name: String,
    ) -> Result<String> {
        let choice = {
            let state = self
                .state
                .read()
                .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
            state.tool_choice(&connector_id, &tool_name, || {
                self.pinnable(&connector_id, &tool_name)
            })
        };
        Ok(match choice {
            ConnectorChoice::Unset => "unset".to_string(),
            ConnectorChoice::Stands(ToolPolicy::AutoApprove) => "auto_approve".to_string(),
            ConnectorChoice::Stands(ToolPolicy::Ask) => "ask".to_string(),
            ConnectorChoice::Stands(ToolPolicy::Disable) => "disable".to_string(),
            ConnectorChoice::Unpinned(policy, _) => {
                // Same re-pinning write the desktop performs on first sight.
                if policy == ToolPolicy::AutoApprove {
                    if let Some(fingerprint) = self.pinnable(&connector_id, &tool_name) {
                        let mut state = self
                            .state
                            .write()
                            .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
                        state.pin_approval(&connector_id, &tool_name, fingerprint);
                        self.persist_state(&state)?;
                    }
                    "auto_approve".to_string()
                } else {
                    "ask".to_string()
                }
            }
        })
    }

    /// Drop every stored policy, approval pin and always-allow for a
    /// connector (desktop clear_tool_policies / forget_tool_choices).
    #[napi]
    pub fn forget_tool_choices(&self, connector_id: String) -> Result<()> {
        let mut state = self
            .state
            .write()
            .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
        state.forget_tool_choices(&connector_id);
        self.persist_state(&state)
    }

    /// Decide the exposure gate for a call (upstream Tracker::gate with
    /// upstream's connector classification reduced to this crate's
    /// connectors; a name it doesn't know fails closed). Returns
    /// "allow" | "ask:<kind>:<sources csv>" | "refuse:<reason>".
    /// "untrusted_content" gates lift for always-allowed tools via
    /// always_allowed_gate, so the caller applies them in order.
    #[napi]
    pub fn exposure_gate(
        &self,
        connector_id: String,
        tool_name: String,
        input: Value,
        run: Option<String>,
        conversation: Option<String>,
        offered_unvetted: Option<bool>,
    ) -> Result<String> {
        let mut tracker = self
            .tracker
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "tracker lock poisoned"))?;
        let scope = exposure::Scope::of(run.as_deref(), conversation.as_deref());
        let (tool, vetted) = self.tool_definition(&connector_id, &tool_name);
        let risk = exposure::classify(&connector_id, &tool_name, tool.as_ref(), vetted);
        // Scope is Copy: read the exposure for whichever track applies.
        let conv_id = match scope {
            exposure::Scope::Conversation(id) => Some(id.to_string()),
            _ => None,
        };
        let conversation_exposure = match conv_id.as_deref() {
            Some(id) => {
                self.state
                    .read()
                    .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?
                    .exposed_conversations
                    .exposure(id)
            }
            None => tracker.exposure(scope),
        };
        let exposure_v = conversation_exposure.with_unvetted_tools(offered_unvetted.unwrap_or(false) && !vetted);
        let request_url = self.request_url(&connector_id, &tool_name, &input);
        let mut gate = tracker.gate(risk, request_url.as_ref(), &input, scope, exposure_v);
        if self.is_always_allowed(connector_id.clone(), tool_name.clone()) {
            gate = gate.always_allowed();
        }
        Ok(match gate {
            ExposureGate::Allow => "allow".to_string(),
            ExposureGate::Ask(reason) => format!(
                "ask:{}:{}",
                reason.kind,
                reason.sources.join(",")
            ),
            ExposureGate::Refuse(reason) => format!("refuse:{reason}"),
        })
    }

    /// Record what a call exposed (upstream Tracker::record), and persist
    /// the conversation's grown exposure in connector_state.json.
    /// Returns "none" | "private,shell,..." — the merged flags.
    #[napi]
    pub fn exposure_record(
        &self,
        connector_id: String,
        tool_name: String,
        run: Option<String>,
        conversation: Option<String>,
        result: Option<Value>,
    ) -> Result<String> {
        let risk = {
            let (tool, vetted) = self.tool_definition(&connector_id, &tool_name);
            exposure::classify(&connector_id, &tool_name, tool.as_ref(), vetted)
        };
        let mut tracker = self
            .tracker
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "tracker lock poisoned"))?;
        let scope = exposure::Scope::of(run.as_deref(), conversation.as_deref());
        let exposed = tracker.record(risk.exposes, scope, result.as_ref());
        if let exposure::Scope::Conversation(id) = &scope {
            // Persist the conversation's exposure growth (upstream
            // expose_conversation persists on change only).
            let mut state = self
                .state
                .write()
                .map_err(|_| Error::new(Status::GenericFailure, "state lock poisoned"))?;
            if state.exposed_conversations.expose(id, exposed) {
                self.persist_state(&state)?;
            }
        }
        Ok(if exposed.is_empty() {
            "none".to_string()
        } else {
            let mut parts = Vec::new();
            if exposed.sources().contains(&"mail") { parts.push("mail"); }
            if exposed.sources().contains(&"web") { parts.push("web"); }
            if exposed.sources().contains(&"shell") { parts.push("shell"); }
            if exposed.sources().contains(&"service") { parts.push("service"); }
            parts.join(",")
        })
    }

    /// Fail-closed: a connector or tool that vanished mid-flight (an MCP
    /// server retired between the registry snapshot and this call) classifies
    /// as an unknown outside service, which the gate turns into an ask —
    /// never an error.
    fn tool_definition(
        &self,
        connector_id: &str,
        tool_name: &str,
    ) -> (Option<lumo_tools_core::registry::connector::ToolDefinition>, bool) {
        let reg = self.backends.blocking_lock();
        let Some(connector) = reg.iter().find(|c| c.id() == connector_id) else {
            return (None, false);
        };
        let tool = connector
            .tools()
            .into_iter()
            .find(|tool| tool.name == tool_name);
        (tool, connector.vetted())
    }

    fn request_url(&self, _connector_id: &str, _tool_name: &str, _input: &Value) -> Option<lumo_tools_core::exposure::RequestUrl> {
        // The connectors this crate ships have no URL-bearing tools
        // (upstream's browser only). MCP request URLs live behind the
        // connector's request_url, not implemented in the port yet.
        None
    }

    /// Upstream runs migrate_legacy_endpoints inside build_mcp_connectors,
    /// behind Tauri's server-list loader. The embedding owns the saved
    /// list, so the migration surfaces here: pass the servers read from
    /// disk, get back the (possibly rewritten) list plus the migrated
    /// ids. Persist the returned list when `migrated` is non-empty, then
    /// register from it.
    #[napi]
    pub async fn migrate_mcp_servers(
        &self,
        servers: Vec<serde_json::Value>,
    ) -> Result<McpMigrationOutcome> {
        let mut configs: Vec<mcp::McpServerConfig> = servers
            .into_iter()
            .map(|v| {
                serde_json::from_value(v)
                    .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
            })
            .collect::<Result<_>>()?;
        let secrets: Secrets = self.secrets.clone();
        let migrated = mcp::migrate_legacy_endpoints(&mut configs, secrets.as_ref()).await;
        let servers = configs
            .into_iter()
            .map(serde_json::to_value)
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|e| Error::new(Status::GenericFailure, e.to_string()))?;
        Ok(McpMigrationOutcome { servers, migrated })
    }

    /// Register or replace an MCP server (desktop registry.replace).
    /// `server` is a desktop McpServerConfig record (snake_case transport).
    #[napi]
    pub async fn add_mcp_server(&self, server: serde_json::Value) -> Result<String> {
        let config: lumo_tools_core::connectors::mcp::McpServerConfig =
            serde_json::from_value(server)
                .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
        mcp::validate_server_id(&config.id)
            .map_err(|e| Error::new(Status::InvalidArg, e))?;
        let connector =
            mcp::build_connector(config, self.secrets.clone(), self.tool_dir.clone()).await;
        let id = connector.connector_id();
        let arc: Arc<dyn Connector> = std::sync::Arc::new(connector);
        // Warm up like the desktop: connect right away (no browser flow;
        // a server that cannot connect keeps its cached tools and shows
        // the error in the manifest). Fire-and-forget on the napi
        // tokio runtime; failures land in the manifest, not the caller.
        {
            let warm = std::sync::Arc::clone(&arc);
            tokio::spawn(async move {
                if let Some(session) = warm.as_session() {
                    let _ = session.ensure().await;
                }
            });
        }
        let mut backends = self.backends.lock().await;
        // replace-or-append, desktop registry semantics
        match backends.iter().position(|c| c.id() == arc.id()) {
            Some(idx) => backends[idx] = arc,
            None => backends.push(arc),
        }
        Ok(id)
    }

    /// Retire an MCP server (desktop registry.retire). Drops its cached
    /// tool list; secrets stay (forget is the settings-page action).
    #[napi]
    pub fn remove_mcp_server(&self, server_id: String) -> Result<()> {
        let cid = format!("mcp-{server_id}");
        let mut backends = self.backends.blocking_lock();
        if let Some(idx) = backends.iter().position(|c| c.id() == cid) {
            backends.remove(idx);
        }
        // best-effort cache removal
        let _ = std::fs::remove_file(
            lumo_tools_core::connectors::mcp::mcp_tools_path(&self.tool_dir, &server_id)
                .unwrap_or_default(),
        );
        Ok(())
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
