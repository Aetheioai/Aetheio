use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::types::{ToolDefinition, ToolExecutionResult};
use super::AgentManager;

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MCP_CONFIG_FILE: &str = "mcp_servers.json";
const REDACTED_SENTINEL: &str = "[REDACTED]";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_TOOL_PAGES: usize = 20;
const MAX_STDERR_TAIL_BYTES: usize = 4_096;
const MAX_SERVER_INSTRUCTIONS_CHARS: usize = 2_000;

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum McpTransport {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: HashMap<String, String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
    Http {
        url: String,
        #[serde(default)]
        headers: HashMap<String, String>,
    },
}

impl fmt::Debug for McpTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            McpTransport::Stdio {
                command,
                args,
                env,
                cwd,
            } => f
                .debug_struct("Stdio")
                .field("command", command)
                .field("args", args)
                .field("env", &redact_map(env))
                .field("cwd", cwd)
                .finish(),
            McpTransport::Http { url, headers } => f
                .debug_struct("Http")
                .field("url", url)
                .field("headers", &redact_map(headers))
                .finish(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    pub transport: McpTransport,
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSummary {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: McpTransport,
    pub status: String, // "disconnected" | "connected" | "error"
    pub tool_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub raw_name: String,
    pub namespaced_name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone)]
pub struct McpServerContext {
    pub id: String,
    pub name: String,
    pub instructions: Option<String>,
    pub tool_names: Vec<String>,
}

#[derive(Debug, Clone)]
struct ServerMeta {
    id: String,
    name: String,
    instructions: Option<String>,
}

#[derive(Debug, Clone)]
struct RegisteredTool {
    server_id: String,
    server_name: String,
    raw_name: String,
    namespaced_name: String,
    definition: ToolDefinition,
}

#[derive(Default)]
struct ToolCatalog {
    servers: HashMap<String, ServerMeta>,
    by_namespaced: HashMap<String, RegisteredTool>,
    order: Vec<String>,
}

impl ToolCatalog {
    fn set_server_tools(
        &mut self,
        server_id: &str,
        server_name: &str,
        instructions: Option<String>,
        tools: Vec<RegisteredTool>,
    ) {
        self.remove_server(server_id);
        self.servers.insert(
            server_id.to_string(),
            ServerMeta {
                id: server_id.to_string(),
                name: server_name.to_string(),
                instructions,
            },
        );
        for tool in tools {
            self.order.push(tool.namespaced_name.clone());
            self.by_namespaced
                .insert(tool.namespaced_name.clone(), tool);
        }
    }

    fn remove_server(&mut self, server_id: &str) {
        self.servers.remove(server_id);
        self.order.retain(|k| {
            self.by_namespaced
                .get(k)
                .map(|t| t.server_id != server_id)
                .unwrap_or(false)
        });
        self.by_namespaced.retain(|_, v| v.server_id != server_id);
    }

    fn clear(&mut self) {
        self.servers.clear();
        self.order.clear();
        self.by_namespaced.clear();
    }

    fn server_contexts(&self) -> Vec<McpServerContext> {
        let mut contexts: Vec<McpServerContext> = self
            .servers
            .values()
            .map(|meta| {
                let tool_names = self
                    .order
                    .iter()
                    .filter_map(|k| self.by_namespaced.get(k))
                    .filter(|t| t.server_id == meta.id)
                    .map(|t| t.namespaced_name.clone())
                    .collect();
                McpServerContext {
                    id: meta.id.clone(),
                    name: meta.name.clone(),
                    instructions: meta.instructions.clone(),
                    tool_names,
                }
            })
            .collect();
        contexts.sort_by(|a, b| {
            a.name
                .to_ascii_lowercase()
                .cmp(&b.name.to_ascii_lowercase())
                .then_with(|| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()))
        });
        contexts
    }

    fn count_for_server(&self, server_id: &str) -> usize {
        self.by_namespaced
            .values()
            .filter(|t| t.server_id == server_id)
            .count()
    }

    fn lookup(&self, namespaced_name: &str) -> Option<(String, String)> {
        self.by_namespaced
            .get(namespaced_name)
            .map(|t| (t.server_id.clone(), t.raw_name.clone()))
    }

    fn definitions(&self) -> Vec<(String, String, ToolDefinition)> {
        self.order
            .iter()
            .filter_map(|k| self.by_namespaced.get(k))
            .map(|t| {
                (
                    t.server_id.clone(),
                    t.raw_name.clone(),
                    t.definition.clone(),
                )
            })
            .collect()
    }

    fn infos(&self) -> Vec<McpToolInfo> {
        self.order
            .iter()
            .filter_map(|k| self.by_namespaced.get(k))
            .map(|t| McpToolInfo {
                server_id: t.server_id.clone(),
                server_name: t.server_name.clone(),
                raw_name: t.raw_name.clone(),
                namespaced_name: t.namespaced_name.clone(),
                description: t.definition.description.clone(),
                parameters: t.definition.parameters.clone(),
            })
            .collect()
    }
}

pub fn sanitize_server_id(server_id: &str) -> String {
    let mut out = String::with_capacity(server_id.len().min(32));
    let mut prev_underscore = false;
    for ch in server_id.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '-' {
            out.push(lower);
            prev_underscore = false;
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
        if out.len() >= 32 {
            break;
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    if out.is_empty() {
        "server".to_string()
    } else {
        out
    }
}

fn sanitize_tool_segment(tool_name: &str) -> String {
    let mut out = String::with_capacity(tool_name.len().min(48));
    let mut prev_underscore = false;
    for ch in tool_name.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
            prev_underscore = ch == '_';
        } else if !prev_underscore && !out.is_empty() {
            out.push('_');
            prev_underscore = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    while out.ends_with('_') {
        out.pop();
    }
    if out.is_empty() {
        "tool".to_string()
    } else {
        out
    }
}

pub fn build_namespaced_tool_name(server_id: &str, tool_name: &str) -> String {
    format!(
        "mcp__{}__{}",
        sanitize_server_id(server_id),
        sanitize_tool_segment(tool_name)
    )
}

/// Keys whose values are credentials and must never leave the backend.
fn is_secret_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    let lower = lower.replace(['-', '_'], "");
    lower.contains("token")
        || lower.contains("secret")
        || lower.contains("password")
        || lower.contains("passwd")
        || lower.contains("apikey")
        || lower.contains("authorization")
        || lower.contains("cookie")
        || lower.contains("credential")
        || lower == "key"
        || lower.ends_with("key")
}

fn redact_map(map: &HashMap<String, String>) -> HashMap<String, String> {
    map.iter()
        .map(|(k, v)| {
            // Non-secret values (PATH, LOG_LEVEL, ...) round-trip unchanged so the
            // settings form shows them and an edit does not re-send a sentinel.
            let redacted = if v.is_empty() || !is_secret_key(k) {
                v.clone()
            } else {
                REDACTED_SENTINEL.to_string()
            };
            (k.clone(), redacted)
        })
        .collect()
}

pub fn redact_transport(transport: &McpTransport) -> McpTransport {
    match transport {
        McpTransport::Stdio {
            command,
            args,
            env,
            cwd,
        } => McpTransport::Stdio {
            command: command.clone(),
            args: args.clone(),
            env: redact_map(env),
            cwd: cwd.clone(),
        },
        McpTransport::Http { url, headers } => McpTransport::Http {
            url: url.clone(),
            headers: redact_map(headers),
        },
    }
}

fn merge_redacted_secrets(
    incoming: &HashMap<String, String>,
    existing: &HashMap<String, String>,
) -> HashMap<String, String> {
    incoming
        .iter()
        .map(|(k, v)| {
            if v == REDACTED_SENTINEL {
                // Only restore a value the key actually had before. A brand-new
                // key carrying the sentinel was never populated, so it stays empty
                // instead of silently inheriting another key's value.
                let preserved = existing.get(k).cloned().unwrap_or_default();
                (k.clone(), preserved)
            } else {
                (k.clone(), v.clone())
            }
        })
        .collect()
}

fn merge_existing_secrets(config: &mut McpServerConfig, existing: Option<&McpServerConfig>) {
    let Some(prev) = existing else {
        return;
    };
    match (&mut config.transport, &prev.transport) {
        (McpTransport::Stdio { env, .. }, McpTransport::Stdio { env: prev_env, .. }) => {
            *env = merge_redacted_secrets(env, prev_env);
        }
        (
            McpTransport::Http { headers, .. },
            McpTransport::Http {
                headers: prev_headers,
                ..
            },
        ) => {
            *headers = merge_redacted_secrets(headers, prev_headers);
        }
        _ => {}
    }
}

pub fn mcp_config_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(MCP_CONFIG_FILE)
}

pub fn load_mcp_configs(app_data_dir: &Path) -> Result<Vec<McpServerConfig>, String> {
    let path = mcp_config_path(app_data_dir);
    if !path.exists() {
        return Ok(Vec::new());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read MCP configuration: {e}"))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    match serde_json::from_str::<Vec<McpServerConfig>>(&raw) {
        Ok(configs) => Ok(configs),
        Err(e) => {
            // One malformed entry must not make the whole MCP panel unreadable.
            // Keep every entry that still parses.
            let Ok(items) = serde_json::from_str::<Vec<Value>>(&raw) else {
                return Err(format!("Failed to parse MCP configuration: {e}"));
            };
            let mut configs = Vec::new();
            let mut skipped = 0usize;
            for item in items {
                match serde_json::from_value::<McpServerConfig>(item) {
                    Ok(cfg) => configs.push(cfg),
                    Err(_) => skipped += 1,
                }
            }
            if skipped > 0 {
                eprintln!("[mcp] Skipped {skipped} malformed server configuration(s).");
            }
            Ok(configs)
        }
    }
}

pub fn save_mcp_configs(app_data_dir: &Path, configs: &[McpServerConfig]) -> Result<(), String> {
    std::fs::create_dir_all(app_data_dir)
        .map_err(|e| format!("Failed to create app data directory: {e}"))?;
    let path = mcp_config_path(app_data_dir);
    let tmp_path = app_data_dir.join(format!("{MCP_CONFIG_FILE}.{}.tmp", uuid::Uuid::new_v4()));
    let json = serde_json::to_string_pretty(configs)
        .map_err(|e| format!("Failed to serialize MCP configuration: {e}"))?;
    std::fs::write(&tmp_path, json.as_bytes())
        .map_err(|e| format!("Failed to write temporary MCP configuration: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp_path, &path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("Failed to finalize MCP configuration: {e}"));
    }
    Ok(())
}

fn validate_config(config: &McpServerConfig) -> Result<(), String> {
    if config.id.trim().is_empty() {
        return Err("Server id is required.".to_string());
    }
    if config.name.trim().is_empty() {
        return Err("Server name is required.".to_string());
    }
    match &config.transport {
        McpTransport::Stdio { command, .. } => {
            if command.trim().is_empty() {
                return Err("Stdio command is required.".to_string());
            }
        }
        McpTransport::Http { url, .. } => {
            let parsed = reqwest::Url::parse(url.trim())
                .map_err(|_| "A valid HTTP(S) URL is required.".to_string())?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err("MCP HTTP endpoint must use http:// or https://.".to_string());
            }
        }
    }
    Ok(())
}

fn parse_sse_jsonrpc(body: &str, expected_id: Option<u64>) -> Result<Option<Value>, String> {
    let mut data_lines: Vec<&str> = Vec::new();
    let mut fallback: Option<Value> = None;

    let mut flush_event = |lines: &mut Vec<&str>| -> Result<Option<Value>, String> {
        if lines.is_empty() {
            return Ok(None);
        }
        let payload = lines.join("\n");
        lines.clear();
        let trimmed = payload.trim();
        if trimmed.is_empty() || trimmed == "[DONE]" {
            return Ok(None);
        }
        let val: Value = serde_json::from_str(trimmed)
            .map_err(|e| format!("Invalid JSON in MCP SSE event: {e}"))?;
        if let Some(id) = expected_id {
            if val.get("id").and_then(Value::as_u64) == Some(id) {
                return Ok(Some(val));
            }
            if val.get("result").is_some() || val.get("error").is_some() {
                fallback = Some(val);
            }
            Ok(None)
        } else {
            Ok(Some(val))
        }
    };

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(found) = flush_event(&mut data_lines)? {
                return Ok(Some(found));
            }
            continue;
        }
        if line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }

    if let Some(found) = flush_event(&mut data_lines)? {
        return Ok(Some(found));
    }
    Ok(fallback)
}

fn extract_jsonrpc_result(resp: Value) -> Result<Value, String> {
    if let Some(err) = resp.get("error") {
        let code = err.get("code").and_then(Value::as_i64).unwrap_or(-1);
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Unknown MCP error");
        return Err(format!("MCP error ({code}): {msg}"));
    }
    Ok(resp.get("result").cloned().unwrap_or(Value::Null))
}

fn parse_tool_call_result(result: &Value) -> ToolExecutionResult {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut texts: Vec<String> = Vec::new();
    let mut images: Vec<(String, String)> = Vec::new();

    if let Some(items) = result.get("content").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        texts.push(t.to_string());
                    }
                }
                Some("image") => {
                    if let (Some(data), Some(mime)) = (
                        item.get("data").and_then(Value::as_str),
                        item.get("mimeType").and_then(Value::as_str),
                    ) {
                        images.push((data.to_string(), mime.to_string()));
                    }
                }
                Some("resource") => {
                    if let Some(res) = item.get("resource") {
                        if let Some(t) = res.get("text").and_then(Value::as_str) {
                            texts.push(t.to_string());
                        } else if let Ok(s) = serde_json::to_string_pretty(res) {
                            texts.push(s);
                        }
                    }
                }
                _ => {
                    if let Ok(s) = serde_json::to_string(item) {
                        texts.push(s);
                    }
                }
            }
        }
    } else if !result.is_null() {
        if let Ok(s) = serde_json::to_string_pretty(result) {
            texts.push(s);
        }
    }

    let text = texts.join("\n");
    ToolExecutionResult {
        text,
        images,
        is_error,
        ui_summary: None,
        sources: Vec::new(),
        attachments: Vec::new(),
    }
}

type PendingMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

struct StdioConnection {
    stdin: Arc<Mutex<ChildStdin>>,
    pending: PendingMap,
    next_id: AtomicU64,
    pid: Option<u32>,
    child: Mutex<Child>,
    reader_task: JoinHandle<()>,
    stderr_task: JoinHandle<()>,
    stderr_tail: Arc<Mutex<String>>,
}

impl StdioConnection {
    async fn spawn(
        command: &str,
        args: &[String],
        env: &HashMap<String, String>,
        cwd: Option<&str>,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(command);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
            cmd.current_dir(dir);
        }
        for (k, v) in env {
            if !k.trim().is_empty() {
                cmd.env(k, v);
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn MCP server '{command}': {e}"))?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Failed to open MCP server stdin.".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Failed to open MCP server stdout.".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "Failed to open MCP server stderr.".to_string())?;

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if let Some(id) = val.get("id").and_then(Value::as_u64) {
                    if let Some(tx) = pending_reader.lock().await.remove(&id) {
                        let _ = tx.send(Ok(val));
                    }
                }
            }
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("MCP server closed stdout unexpectedly.".to_string()));
            }
        });

        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let tail_writer = Arc::clone(&stderr_tail);
        let stderr_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let mut tail = tail_writer.lock().await;
                if !tail.is_empty() {
                    tail.push('\n');
                }
                tail.push_str(&line);
                if tail.len() > MAX_STDERR_TAIL_BYTES {
                    let mut start = tail.len() - MAX_STDERR_TAIL_BYTES;
                    while start < tail.len() && !tail.is_char_boundary(start) {
                        start += 1;
                    }
                    tail.drain(..start);
                }
            }
        });

        Ok(Self {
            stdin: Arc::new(Mutex::new(stdin)),
            pending,
            next_id: AtomicU64::new(1),
            pid,
            child: Mutex::new(child),
            reader_task,
            stderr_task,
            stderr_tail,
        })
    }

    async fn send_line(&self, payload: &Value) -> Result<(), String> {
        let mut raw = serde_json::to_vec(payload)
            .map_err(|e| format!("Failed to encode JSON-RPC message: {e}"))?;
        raw.push(b'\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(&raw)
            .await
            .map_err(|e| format!("Failed to write to MCP server stdin: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("Failed to flush MCP server stdin: {e}"))?;
        Ok(())
    }

    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(e) = self.send_line(&payload).await {
            self.pending.lock().await.remove(&id);
            return Err(e);
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => {
                self.pending.lock().await.remove(&id);
                return Err("MCP request cancelled.".to_string());
            }
            res = tokio::time::timeout(timeout, rx) => {
                match res {
                    Ok(Ok(inner)) => inner,
                    Ok(Err(_)) => {
                        let tail = self.stderr_tail.lock().await.trim().to_string();
                        let msg = if tail.is_empty() {
                            "MCP server connection closed.".to_string()
                        } else {
                            format!("MCP server connection closed: {tail}")
                        };
                        Err(msg)
                    }
                    Err(_) => {
                        self.pending.lock().await.remove(&id);
                        Err(format!("MCP request '{method}' timed out."))
                    }
                }
            }
        }?;
        extract_jsonrpc_result(resp)
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_line(&payload).await
    }

    async fn close(&self) {
        // Kill first so the reader/stderr tasks drain the last output before we
        // abort them; aborting first loses the final stderr tail.
        crate::native_exec::kill_process_tree(self.pid).await;
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        let _ = child.wait().await;
        drop(child);
        self.reader_task.abort();
        self.stderr_task.abort();
    }
}

impl Drop for StdioConnection {
    fn drop(&mut self) {
        self.reader_task.abort();
        self.stderr_task.abort();
    }
}

struct HttpConnection {
    client: reqwest::Client,
    url: String,
    headers: HashMap<String, String>,
    session_id: Mutex<Option<String>>,
    next_id: AtomicU64,
}

impl HttpConnection {
    fn new(client: reqwest::Client, url: String, headers: HashMap<String, String>) -> Self {
        Self {
            client,
            url,
            headers,
            session_id: Mutex::new(None),
            next_id: AtomicU64::new(1),
        }
    }

    async fn send_post(
        &self,
        payload: &Value,
        expected_id: Option<u64>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Option<Value>, String> {
        let mut req = self
            .client
            .post(&self.url)
            .timeout(timeout)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            );

        if let Some(sid) = self.session_id.lock().await.clone() {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(&sid) {
                req = req.header("mcp-session-id", val);
            }
        }
        for (k, v) in &self.headers {
            if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                reqwest::header::HeaderValue::from_str(v),
            ) {
                req = req.header(name, val);
            }
        }

        let res = tokio::select! {
            _ = cancel.cancelled() => return Err("MCP request cancelled.".to_string()),
            r = req.json(payload).send() => r.map_err(|e| format!("MCP HTTP request failed: {e}"))?,
        };

        if let Some(sid) = res
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            *self.session_id.lock().await = Some(sid.to_string());
        }

        let status = res.status();
        if !status.is_success() {
            let body = res.text().await.unwrap_or_default();
            let snippet = body.trim();
            return Err(if snippet.is_empty() {
                format!("MCP HTTP server returned status {status}.")
            } else {
                format!(
                    "MCP HTTP server returned status {status}: {}",
                    &snippet[..snippet.len().min(300)]
                )
            });
        }

        if status == reqwest::StatusCode::ACCEPTED || status == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }

        let content_type = res
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let body = tokio::select! {
            _ = cancel.cancelled() => return Err("MCP request cancelled.".to_string()),
            r = res.text() => r.map_err(|e| format!("Failed to read MCP HTTP response: {e}"))?,
        };

        if body.trim().is_empty() {
            return Ok(None);
        }

        if content_type.contains("text/event-stream") || body.trim_start().starts_with("data:") {
            return parse_sse_jsonrpc(&body, expected_id);
        }

        let val: Value = serde_json::from_str(&body)
            .map_err(|e| format!("Failed to parse MCP JSON response: {e}"))?;
        Ok(Some(val))
    }

    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let resp = self
            .send_post(&payload, Some(id), timeout, cancel)
            .await?
            .ok_or_else(|| format!("MCP HTTP server returned empty response for '{method}'."))?;
        extract_jsonrpc_result(resp)
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let cancel = CancellationToken::new();
        let _ = self
            .send_post(&payload, None, Duration::from_secs(10), &cancel)
            .await?;
        Ok(())
    }
}

enum McpConnection {
    Stdio(StdioConnection),
    Http(HttpConnection),
}

impl McpConnection {
    async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value, String> {
        match self {
            McpConnection::Stdio(conn) => conn.request(method, params, timeout, cancel).await,
            McpConnection::Http(conn) => conn.request(method, params, timeout, cancel).await,
        }
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        match self {
            McpConnection::Stdio(conn) => conn.notify(method, params).await,
            McpConnection::Http(conn) => conn.notify(method, params).await,
        }
    }

    async fn close(&self) {
        if let McpConnection::Stdio(conn) = self {
            conn.close().await;
        }
    }
}

fn extract_server_instructions(init_result: &Value) -> Option<String> {
    let raw = init_result.get("instructions")?.as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut chars = raw.chars();
    let capped: String = chars.by_ref().take(MAX_SERVER_INSTRUCTIONS_CHARS).collect();
    if chars.next().is_some() {
        Some(capped.trim_end().to_string())
    } else {
        Some(capped)
    }
}

struct ConnectedServer {
    conn: Arc<McpConnection>,
    #[allow(dead_code)]
    instructions: Option<String>,
}

pub struct McpManager {
    http_client: reqwest::Client,
    connections: Mutex<HashMap<String, ConnectedServer>>,
    errors: RwLock<HashMap<String, String>>,
    catalog: RwLock<ToolCatalog>,
    /// Per-server lifecycle gate. Connect/disconnect take the write lock so two
    /// lifecycle ops for the same id cannot both spawn a child; `call_tool`
    /// takes a read lock so a reconnect waits for in-flight calls to finish
    /// instead of closing the connection underneath them.
    server_gates: Mutex<HashMap<String, Arc<tokio::sync::RwLock<()>>>>,
}

impl Default for McpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl McpManager {
    pub fn new() -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .use_rustls_tls()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http_client,
            connections: Mutex::new(HashMap::new()),
            errors: RwLock::new(HashMap::new()),
            catalog: RwLock::new(ToolCatalog::default()),
            server_gates: Mutex::new(HashMap::new()),
        }
    }

    async fn server_gate(&self, server_id: &str) -> Arc<tokio::sync::RwLock<()>> {
        let mut gates = self.server_gates.lock().await;
        Arc::clone(
            gates
                .entry(server_id.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::RwLock::new(()))),
        )
    }

    pub fn list_tool_definitions(&self) -> Vec<(String, String, ToolDefinition)> {
        self.catalog
            .read()
            .map(|c| c.definitions())
            .unwrap_or_default()
    }

    pub fn list_tool_infos(&self) -> Vec<McpToolInfo> {
        self.catalog.read().map(|c| c.infos()).unwrap_or_default()
    }

    pub fn list_server_contexts(&self) -> Vec<McpServerContext> {
        self.catalog
            .read()
            .map(|c| c.server_contexts())
            .unwrap_or_default()
    }

    pub async fn auto_connect_enabled(&self, app_data_dir: &Path) {
        let configs = match load_mcp_configs(app_data_dir) {
            Ok(cfgs) => cfgs,
            Err(err) => {
                eprintln!("[mcp] Failed to load server configs: {err}");
                return;
            }
        };
        for config in configs {
            if !config.enabled {
                continue;
            }
            if let Err(err) = self.connect_server(&config).await {
                // connect_server already records the error for summarize_server.
                eprintln!(
                    "[mcp] Auto-connect failed for '{}' ({}): {err}",
                    config.name, config.id
                );
            }
        }
    }

    pub async fn call_tool(
        &self,
        namespaced_name: &str,
        args: &Value,
        cancel: &CancellationToken,
    ) -> ToolExecutionResult {
        let lookup = self
            .catalog
            .read()
            .ok()
            .and_then(|c| c.lookup(namespaced_name));
        let Some((server_id, raw_tool_name)) = lookup else {
            return ToolExecutionResult {
                text: format!("MCP tool '{namespaced_name}' is not connected."),
                is_error: true,
                ..Default::default()
            };
        };

        // Hold the server's gate for the whole call so a reconnect cannot close
        // the connection mid-request.
        let gate = self.server_gate(&server_id).await;
        let _gate = gate.read().await;
        let conn = {
            let guard = self.connections.lock().await;
            guard.get(&server_id).map(|s| Arc::clone(&s.conn))
        };
        let Some(conn) = conn else {
            return ToolExecutionResult {
                text: format!("MCP server '{server_id}' is not connected."),
                is_error: true,
                ..Default::default()
            };
        };

        let params = json!({
            "name": raw_tool_name,
            "arguments": if args.is_object() { args.clone() } else { json!({}) },
        });
        match conn
            .request("tools/call", params, REQUEST_TIMEOUT, cancel)
            .await
        {
            Ok(result) => parse_tool_call_result(&result),
            Err(err) => ToolExecutionResult {
                text: err,
                is_error: true,
                ..Default::default()
            },
        }
    }

    pub async fn disconnect_server(&self, server_id: &str) {
        let gate = self.server_gate(server_id).await;
        let _gate = gate.write().await;
        self.disconnect_server_locked(server_id).await;
    }

    async fn disconnect_server_locked(&self, server_id: &str) {
        let removed = self.connections.lock().await.remove(server_id);
        if let Ok(mut cat) = self.catalog.write() {
            cat.remove_server(server_id);
        }
        if let Some(server) = removed {
            server.conn.close().await;
        }
    }

    pub async fn disconnect_all(&self) {
        // Go through each server's gate so in-flight calls finish before close.
        let ids: Vec<String> = self.connections.lock().await.keys().cloned().collect();
        for id in ids {
            self.disconnect_server(&id).await;
        }
        if let Ok(mut cat) = self.catalog.write() {
            cat.clear();
        }
    }

    pub async fn connect_server(&self, config: &McpServerConfig) -> Result<McpServerSummary, String> {
        let gate = self.server_gate(&config.id).await;
        let _gate = gate.write().await;
        // Always tear down whatever is live for this id, even when validation
        // fails below: otherwise stale connections and catalog tools survive.
        self.disconnect_server_locked(&config.id).await;
        if let Err(err) = validate_config(config) {
            if let Ok(mut errs) = self.errors.write() {
                errs.insert(config.id.clone(), err.clone());
            }
            return Err(err);
        }

        let conn_res = async {
            let conn = match &config.transport {
                McpTransport::Stdio {
                    command,
                    args,
                    env,
                    cwd,
                } => {
                    let stdio =
                        StdioConnection::spawn(command, args, env, cwd.as_deref()).await?;
                    Arc::new(McpConnection::Stdio(stdio))
                }
                McpTransport::Http { url, headers } => {
                    let http = HttpConnection::new(
                        self.http_client.clone(),
                        url.trim().to_string(),
                        headers.clone(),
                    );
                    Arc::new(McpConnection::Http(http))
                }
            };

            let cancel = CancellationToken::new();
            let init_params = json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "aetheio",
                    "version": "0.1.0"
                }
            });
            let init_result = conn
                .request("initialize", init_params, CONNECT_TIMEOUT, &cancel)
                .await?;
            let instructions = extract_server_instructions(&init_result);
            let _ = conn.notify("notifications/initialized", json!({})).await;

            let tools = list_all_tools(&conn, &config.id, &config.name, &cancel).await?;
            Ok::<_, String>((conn, instructions, tools))
        }
        .await;

        match conn_res {
            Ok((conn, instructions, tools)) => {
                let tool_count = tools.len();
                if let Ok(mut errs) = self.errors.write() {
                    errs.remove(&config.id);
                }
                if let Ok(mut cat) = self.catalog.write() {
                    cat.set_server_tools(&config.id, &config.name, instructions.clone(), tools);
                }
                self.connections.lock().await.insert(
                    config.id.clone(),
                    ConnectedServer { conn, instructions },
                );
                Ok(McpServerSummary {
                    id: config.id.clone(),
                    name: config.name.clone(),
                    enabled: config.enabled,
                    transport: redact_transport(&config.transport),
                    status: "connected".to_string(),
                    tool_count,
                    error: None,
                })
            }
            Err(err) => {
                if let Ok(mut errs) = self.errors.write() {
                    errs.insert(config.id.clone(), err.clone());
                }
                Err(err)
            }
        }
    }

    pub async fn summarize_server(&self, config: &McpServerConfig) -> McpServerSummary {
        let connected = self.connections.lock().await.contains_key(&config.id);
        let tool_count = self
            .catalog
            .read()
            .map(|c| c.count_for_server(&config.id))
            .unwrap_or(0);
        let error = self
            .errors
            .read()
            .ok()
            .and_then(|e| e.get(&config.id).cloned());
        let status = if connected {
            "connected"
        } else if error.is_some() {
            "error"
        } else {
            "disconnected"
        };
        McpServerSummary {
            id: config.id.clone(),
            name: config.name.clone(),
            enabled: config.enabled,
            transport: redact_transport(&config.transport),
            status: status.to_string(),
            tool_count,
            error,
        }
    }
}

async fn list_all_tools(
    conn: &McpConnection,
    server_id: &str,
    server_name: &str,
    cancel: &CancellationToken,
) -> Result<Vec<RegisteredTool>, String> {
    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;

    for _ in 0..MAX_TOOL_PAGES {
        let params = match &cursor {
            Some(c) => json!({ "cursor": c }),
            None => json!({}),
        };
        let result = conn
            .request("tools/list", params, CONNECT_TIMEOUT, cancel)
            .await?;
        if let Some(items) = result.get("tools").and_then(Value::as_array) {
            for item in items {
                let Some(raw_name) = item.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if raw_name.trim().is_empty() {
                    continue;
                }
                let description = item
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let parameters = item
                    .get("inputSchema")
                    .cloned()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                let namespaced_name = build_namespaced_tool_name(server_id, raw_name);
                tools.push(RegisteredTool {
                    server_id: server_id.to_string(),
                    server_name: server_name.to_string(),
                    raw_name: raw_name.to_string(),
                    namespaced_name: namespaced_name.clone(),
                    definition: ToolDefinition {
                        name: namespaced_name,
                        description,
                        parameters,
                    },
                });
            }
        }
        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|s| !s.is_empty());
        if cursor.is_none() {
            break;
        }
    }

    Ok(tools)
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))
}

#[tauri::command]
pub async fn mcp_list_servers(
    app: AppHandle,
    state: State<'_, AgentManager>,
) -> Result<Vec<McpServerSummary>, String> {
    let data_dir = app_data_dir(&app)?;
    let configs = load_mcp_configs(&data_dir)?;
    let mut summaries = Vec::with_capacity(configs.len());
    for cfg in &configs {
        summaries.push(state.mcp_mgr.summarize_server(cfg).await);
    }
    Ok(summaries)
}

#[tauri::command]
pub async fn mcp_save_server(
    app: AppHandle,
    state: State<'_, AgentManager>,
    mut config: McpServerConfig,
) -> Result<McpServerSummary, String> {
    config.id = config.id.trim().to_string();
    config.name = config.name.trim().to_string();
    if config.id.is_empty() {
        config.id = format!("srv-{}", uuid::Uuid::new_v4());
    }
    validate_config(&config)?;

    let data_dir = app_data_dir(&app)?;
    let mut configs = load_mcp_configs(&data_dir)?;
    let existing = configs.iter().find(|c| c.id == config.id).cloned();
    merge_existing_secrets(&mut config, existing.as_ref());

    if let Some(slot) = configs.iter_mut().find(|c| c.id == config.id) {
        *slot = config.clone();
    } else {
        configs.push(config.clone());
    }
    save_mcp_configs(&data_dir, &configs)?;

    if !config.enabled {
        state.mcp_mgr.disconnect_server(&config.id).await;
        if let Ok(mut errs) = state.mcp_mgr.errors.write() {
            errs.remove(&config.id);
        }
    } else {
        // An edited or newly enabled server must be (re)connected with the new
        // config; leaving the old connection live silently keeps stale tools.
        if let Ok(summary) = state.mcp_mgr.connect_server(&config).await {
            return Ok(summary);
        }
    }

    Ok(state.mcp_mgr.summarize_server(&config).await)
}

#[tauri::command]
pub async fn mcp_delete_server(
    app: AppHandle,
    state: State<'_, AgentManager>,
    server_id: String,
) -> Result<(), String> {
    let id = server_id.trim();
    state.mcp_mgr.disconnect_server(id).await;
    if let Ok(mut errs) = state.mcp_mgr.errors.write() {
        errs.remove(id);
    }
    let data_dir = app_data_dir(&app)?;
    let mut configs = load_mcp_configs(&data_dir)?;
    configs.retain(|c| c.id != id);
    save_mcp_configs(&data_dir, &configs)
}

#[tauri::command]
pub async fn mcp_connect_server(
    app: AppHandle,
    state: State<'_, AgentManager>,
    server_id: String,
) -> Result<McpServerSummary, String> {
    let id = server_id.trim();
    let data_dir = app_data_dir(&app)?;
    let configs = load_mcp_configs(&data_dir)?;
    let config = configs
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| format!("MCP server '{id}' not found."))?;
    state.mcp_mgr.connect_server(&config).await
}

#[tauri::command]
pub async fn mcp_disconnect_server(
    app: AppHandle,
    state: State<'_, AgentManager>,
    server_id: String,
) -> Result<McpServerSummary, String> {
    let id = server_id.trim();
    state.mcp_mgr.disconnect_server(id).await;
    if let Ok(mut errs) = state.mcp_mgr.errors.write() {
        errs.remove(id);
    }
    let data_dir = app_data_dir(&app)?;
    let configs = load_mcp_configs(&data_dir)?;
    let config = configs
        .into_iter()
        .find(|c| c.id == id)
        .ok_or_else(|| format!("MCP server '{id}' not found."))?;
    Ok(state.mcp_mgr.summarize_server(&config).await)
}

#[tauri::command]
pub async fn mcp_list_tools(state: State<'_, AgentManager>) -> Result<Vec<McpToolInfo>, String> {
    Ok(state.mcp_mgr.list_tool_infos())
}

#[tauri::command]
pub async fn mcp_reconnect_all(
    app: AppHandle,
    state: State<'_, AgentManager>,
) -> Result<Vec<McpServerSummary>, String> {
    let data_dir = app_data_dir(&app)?;
    let configs = load_mcp_configs(&data_dir)?;

    // "Reconnect all" is an explicit restart, so every enabled server is
    // reconnected even when healthy. In-flight tool calls now finish first
    // because `connect_server` waits on the per-server gate.
    // Connect enabled servers concurrently: each connect can take up to
    // CONNECT_TIMEOUT plus tool pagination, so a serial loop stalls for minutes.
    let outcomes = futures_util::future::join_all(configs.iter().map(|cfg| {
        let mgr = &state.mcp_mgr;
        async move {
            if cfg.enabled {
                // connect_server tears down the old connection itself.
                match mgr.connect_server(cfg).await {
                    Ok(summary) => summary,
                    Err(_) => mgr.summarize_server(cfg).await,
                }
            } else {
                mgr.summarize_server(cfg).await
            }
        }
    }))
    .await;

    // join_all preserves input order, so the list does not reshuffle in the UI.
    Ok(outcomes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_and_namespace_tool_names() {
        assert_eq!(sanitize_server_id("My GitHub! Server"), "my_github_server");
        assert_eq!(sanitize_server_id("___"), "server");
        assert_eq!(
            build_namespaced_tool_name("GitHub Prod", "create.issue"),
            "mcp__github_prod__create_issue"
        );

        let mut catalog = ToolCatalog::default();
        let ns = build_namespaced_tool_name("My Server", "get.data");
        catalog.set_server_tools(
            "srv-1",
            "My Server",
            None,
            vec![RegisteredTool {
                server_id: "srv-1".to_string(),
                server_name: "My Server".to_string(),
                raw_name: "get.data".to_string(),
                namespaced_name: ns.clone(),
                definition: ToolDefinition {
                    name: ns.clone(),
                    description: "Fetch data".to_string(),
                    parameters: json!({"type": "object"}),
                },
            }],
        );
        assert_eq!(
            catalog.lookup(&ns),
            Some(("srv-1".to_string(), "get.data".to_string()))
        );
        assert_eq!(catalog.definitions().len(), 1);
        catalog.remove_server("srv-1");
        assert!(catalog.lookup(&ns).is_none());
    }

    #[test]
    fn config_persistence_and_secret_redaction() {
        let dir = std::env::temp_dir().join(format!("aetheio-mcp-test-{}", uuid::Uuid::new_v4()));
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer sk-super-secret".to_string());
        let mut env = HashMap::new();
        env.insert("API_TOKEN".to_string(), "tok-12345".to_string());

        let configs = vec![
            McpServerConfig {
                id: "http-1".to_string(),
                name: "Remote".to_string(),
                enabled: true,
                transport: McpTransport::Http {
                    url: "https://example.com/mcp".to_string(),
                    headers,
                },
            },
            McpServerConfig {
                id: "stdio-1".to_string(),
                name: "Local".to_string(),
                enabled: false,
                transport: McpTransport::Stdio {
                    command: "npx".to_string(),
                    args: vec!["-y".to_string(), "srv".to_string()],
                    env,
                    cwd: None,
                },
            },
        ];

        save_mcp_configs(&dir, &configs).expect("save configs");
        let loaded = load_mcp_configs(&dir).expect("load configs");
        assert_eq!(loaded, configs);

        let redacted_http = redact_transport(&loaded[0].transport);
        match redacted_http {
            McpTransport::Http { headers, .. } => {
                assert_eq!(headers.get("Authorization").map(String::as_str), Some(REDACTED_SENTINEL));
            }
            _ => panic!("expected http"),
        }

        let dbg = format!("{:?}", loaded[1].transport);
        assert!(!dbg.contains("tok-12345"));
        assert!(dbg.contains(REDACTED_SENTINEL));

        // Saving back a redacted sentinel preserves the existing stored secret.
        let mut updated = loaded[0].clone();
        if let McpTransport::Http { ref mut headers, .. } = updated.transport {
            headers.insert("Authorization".to_string(), REDACTED_SENTINEL.to_string());
            headers.insert("X-New".to_string(), "fresh".to_string());
        }
        merge_existing_secrets(&mut updated, Some(&loaded[0]));
        match updated.transport {
            McpTransport::Http { headers, .. } => {
                assert_eq!(headers.get("Authorization").map(String::as_str), Some("Bearer sk-super-secret"));
                assert_eq!(headers.get("X-New").map(String::as_str), Some("fresh"));
            }
            _ => panic!("expected http"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_sse_jsonrpc_matches_request_id() {
        let sse = concat!(
            ": keep-alive\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n",
            "event: message\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":42,\"result\":{\"tools\":[]}}\n\n",
        );
        let parsed = parse_sse_jsonrpc(sse, Some(42))
            .expect("parse ok")
            .expect("some value");
        assert_eq!(parsed.get("id").and_then(Value::as_u64), Some(42));
        let res = extract_jsonrpc_result(parsed).expect("result ok");
        assert!(res.get("tools").and_then(Value::as_array).is_some());
    }

    #[test]
    fn parse_tool_call_result_handles_text_image_and_error() {
        let payload = json!({
            "isError": true,
            "content": [
                { "type": "text", "text": "boom" },
                { "type": "image", "data": "abc==", "mimeType": "image/png" }
            ]
        });
        let res = parse_tool_call_result(&payload);
        assert!(res.is_error);
        assert_eq!(res.text, "boom");
        assert_eq!(res.images, vec![("abc==".to_string(), "image/png".to_string())]);
    }

    #[test]
    fn extract_instructions_and_list_server_contexts() {
        assert_eq!(extract_server_instructions(&json!({})), None);
        assert_eq!(extract_server_instructions(&json!({ "instructions": "   " })), None);
        assert_eq!(
            extract_server_instructions(&json!({ "instructions": "  Use concise queries.  " })),
            Some("Use concise queries.".to_string())
        );

        let long = "x".repeat(MAX_SERVER_INSTRUCTIONS_CHARS + 50);
        let capped = extract_server_instructions(&json!({ "instructions": long }))
            .expect("should cap instructions");
        assert_eq!(capped.chars().count(), MAX_SERVER_INSTRUCTIONS_CHARS);

        let mgr = McpManager::new();
        {
            let mut cat = mgr.catalog.write().unwrap();
            let ns_b = build_namespaced_tool_name("z-id", "tool_b");
            let ns_a = build_namespaced_tool_name("a-id", "tool_a");
            cat.set_server_tools(
                "z-id",
                "Zeta",
                Some("Zeta hint".to_string()),
                vec![RegisteredTool {
                    server_id: "z-id".to_string(),
                    server_name: "Zeta".to_string(),
                    raw_name: "tool_b".to_string(),
                    namespaced_name: ns_b.clone(),
                    definition: ToolDefinition {
                        name: ns_b.clone(),
                        description: "b".to_string(),
                        parameters: json!({"type": "object"}),
                    },
                }],
            );
            cat.set_server_tools(
                "a-id",
                "Alpha",
                None,
                vec![RegisteredTool {
                    server_id: "a-id".to_string(),
                    server_name: "Alpha".to_string(),
                    raw_name: "tool_a".to_string(),
                    namespaced_name: ns_a.clone(),
                    definition: ToolDefinition {
                        name: ns_a.clone(),
                        description: "a".to_string(),
                        parameters: json!({"type": "object"}),
                    },
                }],
            );
        }

        let contexts = mgr.list_server_contexts();
        assert_eq!(contexts.len(), 2);
        assert_eq!(contexts[0].name, "Alpha");
        assert_eq!(contexts[0].id, "a-id");
        assert_eq!(contexts[0].instructions, None);
        assert_eq!(contexts[0].tool_names, vec!["mcp__a-id__tool_a"]);
        assert_eq!(contexts[1].name, "Zeta");
        assert_eq!(contexts[1].id, "z-id");
        assert_eq!(contexts[1].instructions.as_deref(), Some("Zeta hint"));
        assert_eq!(contexts[1].tool_names, vec!["mcp__z-id__tool_b"]);
    }

    #[test]
    fn only_secret_looking_keys_are_redacted() {
        let mut map = HashMap::new();
        map.insert("API_TOKEN".to_string(), "tok-123".to_string());
        map.insert("Authorization".to_string(), "Bearer x".to_string());
        map.insert("PATH".to_string(), "/usr/bin".to_string());
        map.insert("LOG_LEVEL".to_string(), "debug".to_string());

        let redacted = redact_map(&map);
        assert_eq!(redacted.get("API_TOKEN").map(String::as_str), Some(REDACTED_SENTINEL));
        assert_eq!(redacted.get("Authorization").map(String::as_str), Some(REDACTED_SENTINEL));
        assert_eq!(redacted.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(redacted.get("LOG_LEVEL").map(String::as_str), Some("debug"));
    }

    #[test]
    fn malformed_entry_does_not_hide_valid_configs() {
        let dir = std::env::temp_dir().join(format!("aetheio-mcp-bad-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let raw = r#"[
            {"id":"ok-1","name":"Good","enabled":true,"transport":{"type":"http","url":"https://example.com/mcp","headers":{}}},
            {"id":"broken","name":"Bad","enabled":true,"transport":{"type":"nope"}},
            {"id":"ok-2","name":"Also good","enabled":false,"transport":{"type":"http","url":"https://example.org/mcp","headers":{}}}
        ]"#;
        std::fs::write(mcp_config_path(&dir), raw).unwrap();

        let configs = load_mcp_configs(&dir).unwrap();
        assert_eq!(configs.len(), 2);
        assert_eq!(configs[0].id, "ok-1");
        assert_eq!(configs[1].id, "ok-2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn failed_connect_error_is_retained_in_summarize_server() {
        let mgr = McpManager::new();
        let bad_cfg = McpServerConfig {
            id: "bad-srv".to_string(),
            name: "Broken".to_string(),
            enabled: true,
            transport: McpTransport::Stdio {
                command: "__nonexistent_aetheio_mcp_bin__".to_string(),
                args: vec![],
                env: HashMap::new(),
                cwd: None,
            },
        };

        let err = mgr.connect_server(&bad_cfg).await.unwrap_err();
        let summary = mgr.summarize_server(&bad_cfg).await;
        assert_eq!(summary.status, "error");
        assert_eq!(summary.error.as_deref(), Some(err.as_str()));

        let invalid_cfg = McpServerConfig {
            id: "inv-srv".to_string(),
            name: "Invalid".to_string(),
            enabled: true,
            transport: McpTransport::Http {
                url: "ftp://example.com".to_string(),
                headers: HashMap::new(),
            },
        };
        let inv_err = mgr.connect_server(&invalid_cfg).await.unwrap_err();
        let inv_summary = mgr.summarize_server(&invalid_cfg).await;
        assert_eq!(inv_summary.status, "error");
        assert_eq!(inv_summary.error.as_deref(), Some(inv_err.as_str()));
    }
}
