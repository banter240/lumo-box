//! Keeps a server's discovered tools between launches, so one with no live
//! session still advertises what it offers (upstream tool_cache.rs; the
//! account-scoped AppHandle paths collapse to a caller-supplied directory).

use crate::registry::connector::ToolDefinition;
use log::warn;
use std::path::{Path, PathBuf};

pub trait ToolCache: Send + Sync {
    fn load(&self) -> Vec<ToolDefinition>;
    fn save(&self, tools: &[ToolDefinition]);
}

pub fn mcp_tools_path(dir: &Path, server_id: &str) -> Result<PathBuf, String> {
    super::validate_server_id(server_id)?;
    Ok(dir.join("mcp_tools").join(format!("{server_id}.json")))
}

pub struct DirToolCache {
    pub dir: PathBuf,
    pub server_id: String,
}

impl DirToolCache {
    fn path(&self) -> Result<PathBuf, String> {
        mcp_tools_path(&self.dir, &self.server_id)
    }
}

impl ToolCache for DirToolCache {
    fn load(&self) -> Vec<ToolDefinition> {
        let Ok(path) = self.path() else {
            return Vec::new();
        };
        std::fs::read_to_string(path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    }

    fn save(&self, tools: &[ToolDefinition]) {
        let result = self.path().and_then(|path| {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let content = serde_json::to_string_pretty(tools).map_err(|e| e.to_string())?;
            std::fs::write(path, content).map_err(|e| e.to_string())
        });
        if let Err(e) = result {
            warn!("failed to cache MCP tools: {e}");
        }
    }
}

pub struct NoToolCache;

impl ToolCache for NoToolCache {
    fn load(&self) -> Vec<ToolDefinition> {
        Vec::new()
    }

    fn save(&self, _tools: &[ToolDefinition]) {}
}
