use crate::auth::{AuthMechanism, Readiness};
use crate::connector_state::ToolPolicy;
use crate::error::ToolError;
use crate::exposure::{Exposure, ToolRisk};
use crate::path_guard::PathGuard;
use crate::registry::{Connector, ConnectorDescriptor, ToolDefinition};
use crate::settings::AccountSettings;
use async_trait::async_trait;
use base64::{engine::general_purpose::STANDARD, Engine};
use glob::Pattern;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::RwLock;

const MAX_FILE_SIZE_BYTES: u64 = 5 * 1024 * 1024;
const DEFAULT_MAX_RESULTS: usize = 50;
const CONTENT_CONTEXT_CHARS: usize = 500;

struct FilesystemCore {
    paths: PathGuard,
    write_enabled: RwLock<bool>,
    max_file_size_bytes: u64,
    max_results: usize,
}

impl FilesystemCore {
    fn new(allowed_roots: Vec<PathBuf>, protected: Vec<PathBuf>, write_enabled: bool) -> Self {
        Self {
            paths: PathGuard::new(allowed_roots, protected),
            write_enabled: RwLock::new(write_enabled),
            max_file_size_bytes: MAX_FILE_SIZE_BYTES,
            max_results: DEFAULT_MAX_RESULTS,
        }
    }

    fn readiness(&self) -> Readiness {
        if self.paths.has_roots() {
            Readiness::Ready
        } else {
            Readiness::blocked("Add a folder to grant access")
        }
    }
}

pub struct FilesystemConnector {
    core: FilesystemCore,
}

impl FilesystemConnector {
    #[cfg(test)]
    pub fn new(allowed_roots: Vec<PathBuf>, write_enabled: bool) -> Self {
        Self::with_protected(allowed_roots, Vec::new(), write_enabled)
    }

    fn with_protected(
        allowed_roots: Vec<PathBuf>,
        protected: Vec<PathBuf>,
        write_enabled: bool,
    ) -> Self {
        Self {
            core: FilesystemCore::new(allowed_roots, protected, write_enabled),
        }
    }

    pub fn from_settings(settings: &AccountSettings, protected: Vec<PathBuf>) -> Self {
        let (allowed_roots, write_enabled) = filesystem_settings(settings);
        Self::with_protected(allowed_roots, protected, write_enabled)
    }
}

fn filesystem_settings(settings: &AccountSettings) -> (Vec<PathBuf>, bool) {
    let roots = settings
        .filesystem_allowed_roots
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect();
    (roots, settings.filesystem_write_enabled)
}

fn format_allowed_roots_block(roots: &[String]) -> String {
    if roots.is_empty() {
        return "No allowed directories are configured yet.".into();
    }
    let listed = roots
        .iter()
        .map(|root| format!("- {root}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!("Allowed directories:\n{listed}")
}

fn fs_search_description(roots: &[String]) -> String {
    format!(
        "Search for files by name pattern or content. {}\n\
         Use `root` to limit the search to a subdirectory of one allowed root. \
         Omit `root` to search all allowed directories. \
         Paths may be absolute (under an allowed root) or relative to the first allowed root.",
        format_allowed_roots_block(roots)
    )
}

fn fs_read_description(roots: &[String]) -> String {
    format!(
        "Open and read a local file on the user's computer, including files found by fs_search. \
         Use this tool for local files, rather than knowledge-base lookup or analysis tools, which cannot open local filesystem paths. \
         Supports text, code, PDF, documents, CSV, spreadsheets and images, up to 5 MiB per file. \
         Set `format` to `file` and omit `start` and `end` for whole-file processing. \
         Returns readable text or image content with an image_id, depending on the file type. \
         Local files do not need to be uploaded to the chat first. \
         Byte ranges and `format: raw` return raw content and should be used only for text files. {}\n\
         The `path` must be absolute under one of these roots, or relative to the first allowed root.",
        format_allowed_roots_block(roots)
    )
}

fn fs_search_root_property_description(roots: &[String]) -> String {
    if roots.is_empty() {
        return "Sub-path within an allowed root. Omit to search all roots.".into();
    }
    format!(
        "Optional subdirectory to search within. Must be under one of: {}. Omit to search all allowed directories.",
        roots.join(", ")
    )
}

fn fs_read_path_property_description(roots: &[String]) -> String {
    if roots.is_empty() {
        return "File path under an allowed root.".into();
    }
    format!(
        "File path under one of the allowed directories: {}. \
         Absolute paths must stay within an allowed root; otherwise they are resolved relative to {}.",
        roots.join(", "),
        roots[0]
    )
}

fn fs_write_description(roots: &[String]) -> String {
    format!(
        "Create or overwrite a text file under an allowed directory. {}\n\
         Existing files are replaced entirely. Parent directories must already exist.",
        format_allowed_roots_block(roots)
    )
}

fn fs_edit_description(roots: &[String]) -> String {
    format!(
        "Edit a text file by replacing strings. {}\n\
         Fails if `old_string` is not found unless `replace_all` is true and every occurrence is replaced.",
        format_allowed_roots_block(roots)
    )
}

fn is_binary(data: &[u8]) -> bool {
    data.iter().take(512).any(|&b| b == 0)
}

fn image_mime_type(header: &[u8]) -> Option<&'static str> {
    if header.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if header.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if header.starts_with(b"RIFF") && header.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else if header.starts_with(b"BM") {
        Some("image/bmp")
    } else {
        None
    }
}

/// Per character, so it lines up with `find_ignoring_case`; `str::to_lowercase` treats a final
/// sigma differently.
fn lowercase(text: &str) -> String {
    text.chars().flat_map(char::to_lowercase).collect()
}

/// Byte offset in `line` of the first case-insensitive match of `needle`, which must already be
/// lowercase. Lowercasing can change a character's length (`İ` becomes `i̇`), so an offset into the
/// lowercased copy can't index `line` directly.
fn find_ignoring_case(line: &str, needle: &str) -> Option<usize> {
    let mut lowered = String::with_capacity(line.len());
    let mut origins = Vec::with_capacity(line.len());
    for (offset, c) in line.char_indices() {
        lowered.extend(c.to_lowercase());
        origins.resize(lowered.len(), offset);
    }
    lowered
        .find(needle)
        .map(|at| origins.get(at).copied().unwrap_or(line.len()))
}

/// About `CONTENT_CONTEXT_CHARS` bytes of `line` around `start`, cut on character boundaries.
fn snippet_around(line: &str, start: usize) -> &str {
    let from = line.floor_char_boundary(start.saturating_sub(CONTENT_CONTEXT_CHARS / 2));
    let to = line.ceil_char_boundary((from + CONTENT_CONTEXT_CHARS).min(line.len()));
    &line[from..to]
}

/// A tool not listed here as read-only is treated as changing files.
pub(crate) fn risk(tool_name: &str) -> ToolRisk {
    ToolRisk {
        exposes: Exposure::PRIVATE,
        sends_data: false,
        own_account_only: false,
        changes_files: !matches!(tool_name, "fs_search" | "fs_read"),
    }
}

#[async_trait]
impl Connector for FilesystemConnector {
    fn id(&self) -> &str {
        "filesystem"
    }

    fn descriptor(&self) -> ConnectorDescriptor {
        ConnectorDescriptor {
            id: "filesystem".into(),
            display_name: "Filesystem".into(),
            description: None,
            version: "1.0.0".into(),
            icon: Some("icon:filesystem".into()),
            auth: AuthMechanism::None,
        }
    }

    fn readiness(&self) -> Readiness {
        self.core.readiness()
    }

    fn risk(&self, tool_name: &str) -> ToolRisk {
        risk(tool_name)
    }

    fn tools(&self) -> Vec<ToolDefinition> {
        let roots = self.core.paths.roots_for_prompt();
        let write_enabled = *self
            .core
            .write_enabled
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut tools = vec![
            ToolDefinition {
                name: "fs_search".into(),
                read_only: Some(true),
                title: Some("Search Files".into()),
                description: fs_search_description(&roots),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "root": {
                            "type": "string",
                            "description": fs_search_root_property_description(&roots),
                        },
                        "mode": { "type": "string", "enum": ["name", "content"], "default": "name" },
                        "max_results": { "type": "integer", "default": 20 }
                    },
                    "required": ["query"]
                }),
                open_world: None,
                policy: ToolPolicy::AutoApprove,
            },
            ToolDefinition {
                name: "fs_read".into(),
                read_only: Some(true),
                title: Some("Read File".into()),
                description: fs_read_description(&roots),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": fs_read_path_property_description(&roots),
                        },
                        "start": { "type": "integer" },
                        "end": { "type": "integer" },
                        "format": {
                            "type": "string",
                            "enum": ["raw", "file"],
                            "default": "raw",
                            "description": "Use file for whole-file processing. Use raw only for text or byte-range reads."
                        }
                    },
                    "required": ["path"]
                }),
                open_world: None,
                policy: ToolPolicy::AutoApprove,
            },
        ];

        if write_enabled {
            tools.push(ToolDefinition {
                name: "fs_write".into(),
                read_only: Some(false),
                open_world: None,
                policy: ToolPolicy::Ask,
                title: Some("Write File".into()),
                description: fs_write_description(&roots),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": fs_read_path_property_description(&roots),
                        },
                        "content": {
                            "type": "string",
                            "description": "Full file contents to write"
                        }
                    },
                    "required": ["path", "content"]
                }),
            });
            tools.push(ToolDefinition {
                name: "fs_edit".into(),
                read_only: Some(false),
                open_world: None,
                policy: ToolPolicy::Ask,
                title: Some("Edit File".into()),
                description: fs_edit_description(&roots),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": fs_read_path_property_description(&roots),
                        },
                        "old_string": {
                            "type": "string",
                            "description": "Text to find in the file"
                        },
                        "new_string": {
                            "type": "string",
                            "description": "Replacement text"
                        },
                        "replace_all": {
                            "type": "boolean",
                            "default": false,
                            "description": "Replace every occurrence instead of just the first"
                        }
                    },
                    "required": ["path", "old_string", "new_string"]
                }),
            });
        }

        tools
    }

    async fn invoke(&self, tool_name: &str, input: Value) -> Result<Value, ToolError> {
        match tool_name {
            "fs_search" => self.core.fs_search(input).await,
            "fs_read" => self.core.fs_read(input).await,
            "fs_write" => self.core.fs_write(input).await,
            "fs_edit" => self.core.fs_edit(input).await,
            _ => Err(ToolError::UnknownTool(tool_name.into())),
        }
    }
}

impl FilesystemCore {
    async fn fs_search(&self, input: Value) -> Result<Value, ToolError> {
        let query = input
            .get("query")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("query is required".into()))?;

        let mode = input.get("mode").and_then(Value::as_str).unwrap_or("name");

        let max_results = input
            .get("max_results")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .unwrap_or(20)
            .min(self.max_results);

        let root = input.get("root").and_then(Value::as_str);
        let entries = self.paths.walk(root)?;

        let mut results = Vec::new();

        match mode {
            "name" => {
                let pattern = if query.contains('*') || query.contains('?') {
                    query.to_string()
                } else {
                    format!("*{query}*")
                };
                let glob = Pattern::new(&pattern)
                    .map_err(|e| ToolError::InvalidInput(format!("invalid glob pattern: {e}")))?;

                for entry in entries {
                    if results.len() >= max_results {
                        break;
                    }
                    let path = entry.path();
                    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    if glob.matches(file_name) {
                        results.push(json!({
                            "path": path.display().to_string(),
                            "name": file_name,
                        }));
                    }
                }
            }
            "content" => {
                let needle = lowercase(query);
                'outer: for entry in entries {
                    if results.len() >= max_results {
                        break 'outer;
                    }
                    // A symlink can point outside the root, and its contents would leak
                    // through the snippet without the root check fs_read applies.
                    if entry.path_is_symlink() {
                        continue;
                    }
                    let path = entry.path();
                    if !path.is_file() {
                        continue;
                    }
                    if let Ok(meta) = path.metadata() {
                        if meta.len() > self.max_file_size_bytes {
                            continue;
                        }
                    }
                    if let Ok(file) = std::fs::File::open(path) {
                        let mut reader = BufReader::new(file);
                        let mut header = vec![0u8; 512];
                        let n = reader.read(&mut header).unwrap_or(0);
                        if is_binary(&header[..n]) {
                            continue;
                        }
                        reader.seek(SeekFrom::Start(0)).ok();
                        for (line_no, line) in reader.lines().enumerate() {
                            if results.len() >= max_results {
                                break 'outer;
                            }
                            // Not UTF-8 (Latin-1 and the like): skip the file, not the search.
                            let Ok(line) = line else { break };
                            if let Some(start) = find_ignoring_case(&line, &needle) {
                                results.push(json!({
                                    "path": path.display().to_string(),
                                    "line": line_no + 1,
                                    "snippet": snippet_around(&line, start),
                                }));
                            }
                        }
                    }
                }
            }
            other => {
                return Err(ToolError::InvalidInput(format!(
                    "unsupported search mode: {other}"
                )));
            }
        }

        Ok(json!({ "results": results, "count": results.len() }))
    }

    async fn fs_read(&self, input: Value) -> Result<Value, ToolError> {
        let path_str = input
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("path is required".into()))?;

        let path = self.paths.resolve(path_str)?;

        if !path.is_file() {
            return Err(ToolError::InvalidInput(format!(
                "not a file: {}",
                path.display()
            )));
        }

        let meta = path
            .metadata()
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        let start = input.get("start").and_then(Value::as_u64).unwrap_or(0);
        let end = input
            .get("end")
            .and_then(Value::as_u64)
            .unwrap_or(meta.len());

        if end < start {
            return Err(ToolError::InvalidInput("end must be >= start".into()));
        }

        let mut file =
            std::fs::File::open(&path).map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
        let mut header = [0; 16];
        let header_len = file
            .read(&mut header)
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
        let mime_type = image_mime_type(&header[..header_len]);
        let format = input.get("format").and_then(Value::as_str).unwrap_or("raw");
        if !matches!(format, "raw" | "file") {
            return Err(ToolError::InvalidInput("format must be raw or file".into()));
        }
        if format == "file" {
            if start != 0 || end != meta.len() {
                return Err(ToolError::InvalidInput(
                    "File processing requires a whole file; omit start and end.".into(),
                ));
            }
            if meta.len() > self.max_file_size_bytes {
                return Err(ToolError::InvalidInput(
                    "File exceeds the 5 MiB desktop read limit.".into(),
                ));
            }
            file.rewind()
                .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let mut bytes = Vec::new();
            file.take(self.max_file_size_bytes + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            if bytes.len() as u64 > self.max_file_size_bytes {
                return Err(ToolError::InvalidInput(
                    "File grew beyond the 5 MiB limit.".into(),
                ));
            }
            // Transport only: the client's attachment service owns format detection
            // and conversion. Signature hints also support extensionless images/PDFs.
            let mime_type = mime_type.unwrap_or(if bytes.starts_with(b"%PDF-") {
                "application/pdf"
            } else {
                "application/octet-stream"
            });
            return Ok(json!({
                "type": "lumo_file",
                "file_id": uuid::Uuid::new_v4().to_string(),
                "path": path.display().to_string(),
                "name": path.file_name().unwrap_or_default().to_string_lossy(),
                "size": bytes.len(),
                "mime_type": mime_type,
                "binary": is_binary(&bytes) || std::str::from_utf8(&bytes).is_err(),
                "data": STANDARD.encode(&bytes),
            }));
        }
        file.seek(SeekFrom::Start(start))
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        let to_read = (end - start).min(self.max_file_size_bytes) as usize;
        let mut buffer = Vec::new();
        let read = file
            .take(to_read as u64)
            .read_to_end(&mut buffer)
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        let binary = is_binary(&buffer);
        let content = if binary {
            json!({
                "encoding": "base64",
                "content": STANDARD.encode(&buffer),
            })
        } else {
            json!({
                "encoding": "utf-8",
                "content": String::from_utf8_lossy(&buffer).to_string(),
            })
        };

        Ok(json!({
            "path": path.display().to_string(),
            "size": meta.len(),
            "start": start,
            "end": start + read as u64,
            "binary": binary,
            "content": content,
        }))
    }

    async fn fs_write(&self, input: Value) -> Result<Value, ToolError> {
        if !*self.write_enabled.read().map_err(|_| {
            ToolError::AccessDenied("Filesystem write permissions are unavailable.".into())
        })? {
            return Err(ToolError::AccessDenied(
                "file editing is disabled in Lumo settings".into(),
            ));
        }

        let path_str = input
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("path is required".into()))?;
        let content = input
            .get("content")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("content is required".into()))?;

        if content.len() as u64 > self.max_file_size_bytes {
            return Err(ToolError::InvalidInput(format!(
                "content exceeds {} byte limit",
                self.max_file_size_bytes
            )));
        }

        let path = self.paths.resolve_for_create(path_str)?;

        if path.exists() && !path.is_file() {
            return Err(ToolError::InvalidInput(format!(
                "not a file: {}",
                path.display()
            )));
        }

        if let Some(parent) = path.parent() {
            if !parent.is_dir() {
                return Err(ToolError::InvalidInput(format!(
                    "parent directory does not exist: {}",
                    parent.display()
                )));
            }
        }

        let created = !path.exists();
        std::fs::write(&path, content).map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        Ok(json!({
            "path": path.display().to_string(),
            "bytes_written": content.len(),
            "created": created,
        }))
    }

    async fn fs_edit(&self, input: Value) -> Result<Value, ToolError> {
        if !*self.write_enabled.read().map_err(|_| {
            ToolError::AccessDenied("Filesystem write permissions are unavailable.".into())
        })? {
            return Err(ToolError::AccessDenied(
                "file editing is disabled in Lumo settings".into(),
            ));
        }

        let path_str = input
            .get("path")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("path is required".into()))?;
        let old_string = input
            .get("old_string")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("old_string is required".into()))?;
        let new_string = input
            .get("new_string")
            .and_then(Value::as_str)
            .ok_or_else(|| ToolError::InvalidInput("new_string is required".into()))?;
        let replace_all = input
            .get("replace_all")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let path = self.paths.resolve(path_str)?;

        if !path.is_file() {
            return Err(ToolError::InvalidInput(format!(
                "not a file: {}",
                path.display()
            )));
        }

        let meta = path
            .metadata()
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
        if meta.len() > self.max_file_size_bytes {
            return Err(ToolError::InvalidInput(format!(
                "file exceeds {} byte limit",
                self.max_file_size_bytes
            )));
        }

        let original = std::fs::read_to_string(&path)
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        let (updated, replacements) = if replace_all {
            if !original.contains(old_string) {
                return Err(ToolError::InvalidInput(
                    "old_string was not found in file".into(),
                ));
            }
            let count = original.matches(old_string).count();
            (original.replace(old_string, new_string), count)
        } else if let Some(index) = original.find(old_string) {
            let mut edited = original.clone();
            edited.replace_range(index..index + old_string.len(), new_string);
            (edited, 1)
        } else {
            return Err(ToolError::InvalidInput(
                "old_string was not found in file".into(),
            ));
        };

        if updated.len() as u64 > self.max_file_size_bytes {
            return Err(ToolError::InvalidInput(format!(
                "edited content exceeds {} byte limit",
                self.max_file_size_bytes
            )));
        }

        std::fs::write(&path, &updated).map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

        Ok(json!({
            "path": path.display().to_string(),
            "replacements": replacements,
            "bytes_written": updated.len(),
        }))
    }
}

