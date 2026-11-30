//! Data types a connector reports about itself and its authentication (upstream
//! `src-tauri/src/tools/auth.rs` minus the keychain/secret-store plumbing, which stays behind
//! the Tauri seam). Definitions are copied verbatim so the serialized shapes match upstream.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum AuthMechanism {
    None,
    ApiKey {
        env_var: String,
    },
    BearerToken {
        source: TokenSource,
    },
    OAuth2 {
        client_id_env: String,
        client_secret_env: String,
        auth_url: String,
        token_url: String,
        scopes: Vec<String>,
        redirect_port: u16,
    },
    McpServer {
        transport: McpTransportInfo,
    },
    ProtonBridge {
        #[serde(skip_serializing_if = "Option::is_none")]
        config: Option<ProtonBridgeInfo>,
    },
    Luminance {
        #[serde(skip_serializing_if = "Option::is_none")]
        config: Option<LuminanceInfo>,
    },
}

/// Where a Luminance connector points and how it signs in. Never carries the secrets.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LuminanceInfo {
    pub instance_url: String,
    pub auth: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProtonBridgeInfo {
    pub imap_port: u16,
    pub smtp_port: u16,
    pub username: String,
    pub imap_security: String,
    pub smtp_security: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "transport")]
pub enum McpTransportInfo {
    Stdio {
        command: String,
        args: Vec<String>,
        #[serde(default)]
        env: std::collections::HashMap<String, String>,
        /// Names only. The values stay in the keychain and are not sent to the settings page.
        #[serde(default)]
        secret_env: Vec<String>,
    },
    Http {
        url: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum TokenSource {
    EnvVar(String),
    Keychain { service: String, account: String },
    ConfigFile { key: String },
}

/// Whether a call is worth attempting.
///
/// Recomputed from connector-owned state on every read; never assigned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum Readiness {
    Ready,
    Blocked { reason: String },
}

impl Readiness {
    pub fn blocked(reason: impl Into<String>) -> Self {
        Readiness::Blocked {
            reason: reason.into(),
        }
    }

    pub fn is_ready(&self) -> bool {
        matches!(self, Readiness::Ready)
    }
}

/// How the last attempt to reach a connector's remote went.
///
/// Registry-owned and per run. Advisory: nothing gates on it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum Activity {
    #[default]
    Untried,
    Succeeded,
    Failed {
        error: String,
    },
}

/// What the connector list renders, composed from readiness, activity and whether the connector
/// has ever succeeded.
///
/// For a connector with a remote, `Ready` requires a past success.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum ConnectorStatus {
    Ready,
    Warning { error: String },
    NotReady { reason: String },
}

impl ConnectorStatus {
    pub fn derive(
        readiness: &Readiness,
        has_remote: bool,
        activity: &Activity,
        has_ever_succeeded: bool,
    ) -> Self {
        match readiness {
            Readiness::Blocked { reason } => {
                return ConnectorStatus::NotReady {
                    reason: reason.clone(),
                }
            }
            Readiness::Ready if !has_remote => return ConnectorStatus::Ready,
            Readiness::Ready => {}
        }
        match (has_ever_succeeded, activity) {
            (true, Activity::Failed { error }) => ConnectorStatus::Warning {
                error: error.clone(),
            },
            (true, _) => ConnectorStatus::Ready,
            (false, Activity::Failed { error }) => ConnectorStatus::NotReady {
                reason: error.clone(),
            },
            (false, _) => ConnectorStatus::NotReady {
                reason: "Not connected yet".into(),
            },
        }
    }
}

/// Whether an operation may prompt the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Interactive {
    Yes,
    No,
}

/// Whether [`Credentialed::authenticate`] wrote a credential that has not yet been proven.
///
/// [`Credentialed::authenticate`]: crate::registry::Credentialed::authenticate
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stored {
    Nothing,
    Something,
}
