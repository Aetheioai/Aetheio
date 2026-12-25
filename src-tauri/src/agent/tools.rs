use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use globset::Glob;
use ignore::WalkBuilder;
use regex::RegexBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::edit::{
    count_line_diff, parse_patch, prepare_patch_update, resilient_edit, AppliedPatchFile,
    PatchOperation, SingleEdit,
};
use super::guard::{is_truncated_json, MAX_TOOL_ARGUMENT_CHARS, TOOL_PAYLOAD_ERROR_KEY};
use super::permission::is_external_path;
use super::types::{CarriedFileRange, ToolDefinition, ToolExecutionResult};

const MAX_READ_OUTPUT_CHARS: usize = 32_000;
const MAX_READ_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 4 * 1024 * 1024;
const DEFAULT_READ_LIMIT: usize = 1_000;
const MAX_READ_LIMIT: usize = 30_000;
const MAX_EXEC_TOOL_OUTPUT_CHARS: usize = 12_000;
const MAX_EXEC_TOOL_OUTPUT_LINES: usize = 500;
const EXEC_STREAM_BUFFER_BYTES: usize = 128_000;
const EXEC_STREAM_KEEP_BYTES: usize = 64_000;
const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 60_000;
const MAX_COMMAND_TIMEOUT_MS: u64 = 1_800_000;
const TOOL_BRIDGE_TIMEOUT_SECS: u64 = 600;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolBridgeRequestEvent {
    pub request_id: String,
    pub session_id: String,
    pub tool_name: String,
    pub args: Value,
}

pub struct ToolBridge {
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<ToolExecutionResult>>>>,
}

impl Default for ToolBridge {
    fn default() -> Self {
        Self::new()
    }
}

struct PendingBridgeGuard<'a> {
    pending: &'a Arc<Mutex<HashMap<String, oneshot::Sender<ToolExecutionResult>>>>,
    request_id: String,
    active: bool,
}

impl Drop for PendingBridgeGuard<'_> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        if let Ok(mut guard) = self.pending.try_lock() {
            guard.remove(&self.request_id);
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let pending = Arc::clone(self.pending);
            let request_id = std::mem::take(&mut self.request_id);
            handle.spawn(async move {
                pending.lock().await.remove(&request_id);
            });
        }
    }
}

impl ToolBridge {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn respond(&self, request_id: &str, result: ToolExecutionResult) -> bool {
        let Some(tx) = self.pending.lock().await.remove(request_id) else {
            return false;
        };
        let _ = tx.send(result);
        true
    }

    pub async fn call(
        &self,
        app: Option<&AppHandle>,
        session_id: &str,
        tool_name: &str,
        args: &Value,
        cancel: &CancellationToken,
    ) -> ToolExecutionResult {
        let Some(app_handle) = app else {
            return ToolExecutionResult {
                text: format!("{tool_name} is unavailable without a frontend bridge."),
                is_error: true,
                ..Default::default()
            };
        };

        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(request_id.clone(), tx);
        let mut guard = PendingBridgeGuard {
            pending: &self.pending,
            request_id: request_id.clone(),
            active: true,
        };

        let evt = ToolBridgeRequestEvent {
            request_id: request_id.clone(),
            session_id: session_id.to_string(),
            tool_name: tool_name.to_string(),
            args: args.clone(),
        };
        if app_handle.emit("agent:tool:bridge:request", &evt).is_err() {
            self.pending.lock().await.remove(&request_id);
            guard.active = false;
            return ToolExecutionResult {
                text: format!("Failed to invoke {tool_name} via frontend bridge."),
                is_error: true,
                ..Default::default()
            };
        }

        let res = tokio::select! {
            _ = cancel.cancelled() => {
                self.pending.lock().await.remove(&request_id);
                ToolExecutionResult {
                    text: format!("{tool_name} was cancelled."),
                    is_error: true,
                    ..Default::default()
                }
            }
            res = tokio::time::timeout(Duration::from_secs(TOOL_BRIDGE_TIMEOUT_SECS), rx) => {
                match res {
                    Ok(Ok(r)) => r,
                    Ok(Err(_)) => ToolExecutionResult {
                        text: format!("{tool_name} bridge channel closed."),
                        is_error: true,
                        ..Default::default()
                    },
                    Err(_) => {
                        self.pending.lock().await.remove(&request_id);
                        ToolExecutionResult {
                            text: format!("{tool_name} timed out waiting for frontend bridge."),
                            is_error: true,
                            ..Default::default()
                        }
                    }
                }
            }
        };
        guard.active = false;
        res
    }
}

struct BackgroundProcess {
    id: String,
    session_id: String,
    command: String,
    cwd: String,
    pid: Option<u32>,
    started_at: Instant,
    output: Arc<Mutex<String>>,
    dropped_bytes: Arc<AtomicUsize>,
    exit_code: Arc<Mutex<Option<i32>>>,
    kill_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
    stdin_tx: Arc<Mutex<Option<tokio::process::ChildStdin>>>,
}

const MAX_BACKGROUND_PROCESSES: usize = 40;

pub struct ProcessManager {
    processes: Arc<Mutex<HashMap<String, BackgroundProcess>>>,
}

impl Default for ProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        Self {
            processes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn insert_with_eviction(&self, id: String, proc: BackgroundProcess) -> Result<(), String> {
        let mut procs = self.processes.lock().await;
        if procs.len() >= MAX_BACKGROUND_PROCESSES {
            let mut exited: Vec<(String, Instant)> = Vec::new();
            for (k, p) in procs.iter() {
                if p.exit_code.try_lock().is_ok_and(|g| g.is_some()) {
                    exited.push((k.clone(), p.started_at));
                }
            }
            exited.sort_by_key(|(_, started)| *started);
            let to_remove = (procs.len() + 1).saturating_sub(MAX_BACKGROUND_PROCESSES);
            for (k, _) in exited.into_iter().take(to_remove) {
                procs.remove(&k);
            }
        }
        if procs.len() >= MAX_BACKGROUND_PROCESSES {
            return Err(format!(
                "Too many running background processes (limit: {MAX_BACKGROUND_PROCESSES}). Stop one before starting another."
            ));
        }
        procs.insert(id, proc);
        Ok(())
    }

    pub async fn stop_session(&self, session_id: &str) {
        let removed: Vec<BackgroundProcess> = {
            let mut procs = self.processes.lock().await;
            let keys: Vec<String> = procs
                .iter()
                .filter(|(_, p)| p.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| procs.remove(&k)).collect()
        };
        stop_removed_processes(removed).await;
    }

    pub async fn stop_all(&self) {
        let removed: Vec<BackgroundProcess> = {
            let mut procs = self.processes.lock().await;
            procs.drain().map(|(_, v)| v).collect()
        };
        stop_removed_processes(removed).await;
    }
}

async fn stop_removed_processes(removed: Vec<BackgroundProcess>) {
    let mut tasks = tokio::task::JoinSet::new();
    for proc in removed {
        tasks.spawn(async move {
            if proc.exit_code.lock().await.is_some() {
                return;
            }
            kill_process_tree(proc.pid, &proc.kill_tx).await;
            if let Ok(mut g) =
                tokio::time::timeout(Duration::from_millis(200), proc.stdin_tx.lock()).await
            {
                *g = None;
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

async fn kill_process_tree(pid: Option<u32>, kill_tx: &Mutex<Option<oneshot::Sender<()>>>) {
    crate::native_exec::kill_process_tree(pid).await;
    if let Some(tx) = kill_tx.lock().await.take() {
        let _ = tx.send(());
    }
}

fn spawn_output_reader<R: AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    buf: Arc<Mutex<String>>,
    dropped_bytes: Arc<AtomicUsize>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tmp = [0u8; 4096];
        let mut decoder = crate::native_exec::Utf8StreamDecoder::default();
        loop {
            match reader.read(&mut tmp).await {
                Ok(0) => break,
                Ok(n) => {
                    let piece = decoder.push(&tmp[..n]);
                    if !piece.is_empty() {
                        let mut guard = buf.lock().await;
                        let before = guard.len() + piece.len();
                        crate::native_exec::append_and_cap_buffer(
                            &mut guard,
                            &piece,
                            EXEC_STREAM_BUFFER_BYTES,
                            EXEC_STREAM_KEEP_BYTES,
                        );
                        if guard.len() < before {
                            dropped_bytes.fetch_add(before - guard.len(), Ordering::Relaxed);
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let tail = decoder.flush();
        if !tail.is_empty() {
            let mut guard = buf.lock().await;
            let before = guard.len() + tail.len();
            crate::native_exec::append_and_cap_buffer(
                &mut guard,
                &tail,
                EXEC_STREAM_BUFFER_BYTES,
                EXEC_STREAM_KEEP_BYTES,
            );
            if guard.len() < before {
                dropped_bytes.fetch_add(before - guard.len(), Ordering::Relaxed);
            }
        }
    })
}

pub fn native_tool_definitions(allow_commands: bool) -> Vec<ToolDefinition> {
    let mut defs = vec![
        ToolDefinition {
            name: "read_file".to_string(),
            description: "Read a file with 1-based line numbers or view an image (png/jpg/webp/gif). Auto-decodes UTF-16LE/BE and strips UTF-8 BOM automatically. Always read before editing; paginate large files with start_line and end_line or limit.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "File path (relative paths resolve in the active folder)." },
                    "start_line": { "type": "number", "description": "1-based first line to read (default 1)." },
                    "end_line": { "type": "number", "description": "1-based last line to read (inclusive)." },
                    "limit": { "type": "number", "description": "Maximum number of lines to return (default 1000, max 30000)." }
                },
                "required": ["path"]
            }),
        },
        ToolDefinition {
            name: "write_file".to_string(),
            description: "Create or overwrite a file, auto-creating missing parent directories. New files default to LF without BOM; existing CRLF line endings and UTF-8 BOM are preserved. Use append: true to chunk very large files, and prefer one clean rewrite over repeated failed edit_file retries.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Target file path (relative paths resolve in the active folder)." },
                    "content": { "type": "string", "description": "UTF-8 text content to write or append." },
                    "append": { "type": "boolean", "description": "Append content to the end of the file instead of overwriting." }
                },
                "required": ["path", "content"]
            }),
        },
        ToolDefinition {
            name: "edit_file".to_string(),
            description: "Apply exact search-and-replace edits in an existing file while preserving CRLF line endings and UTF-8 BOM. Omit line-number prefixes from old_text/new_text. Batch multiple changes in one call with edits[], and set replace_all: true to update every occurrence.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Existing file path to edit." },
                    "old_text": { "type": "string", "description": "Exact existing text to match (no line-number prefixes)." },
                    "new_text": { "type": "string", "description": "Replacement text." },
                    "replace_all": { "type": "boolean", "description": "Replace every occurrence instead of requiring a single match." },
                    "edits": {
                        "type": "array",
                        "description": "Batch of {old_text, new_text, replace_all?} edits applied in order.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_text": { "type": "string", "description": "Exact existing text to match (no line-number prefixes)." },
                                "new_text": { "type": "string", "description": "Replacement text." },
                                "replace_all": { "type": "boolean", "description": "Replace all occurrences of old_text." }
                            }
                        }
                    }
                },
                "required": ["path"]
            }),
        },
        ToolDefinition {
            name: "apply_patch".to_string(),
            description: "Apply a multi-file patch atomically across files. Use exact headers: *** Begin Patch, *** Add File: <path>, *** Update File: <path>, *** Delete File: <path>, optional *** Move to: <path>, and *** End Patch.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "patch": { "type": "string", "description": "Complete patch text wrapped in *** Begin Patch / *** End Patch." }
                },
                "required": ["patch"]
            }),
        },
        ToolDefinition {
            name: "manage_file".to_string(),
            description: "Perform filesystem operations: move (auto-creates parent dirs), copy, mkdir, or delete files/directories. Ask the user for confirmation before deleting.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["move", "copy", "mkdir", "delete"], "description": "Operation to perform." },
                    "path": { "type": "string", "description": "Source file or directory path." },
                    "destination": { "type": "string", "description": "Target path for move or copy." }
                },
                "required": ["action", "path"]
            }),
        },
        ToolDefinition {
            name: "list_dir".to_string(),
            description: "List files and subdirectories in a folder (defaults to the active folder). Discover directory contents before guessing file paths.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Folder path to list (defaults to active folder)." },
                    "include_hidden": { "type": "boolean", "description": "Include dotfiles and hidden entries." }
                }
            }),
        },
        ToolDefinition {
            name: "search".to_string(),
            description: "Find files by glob pattern (mode=\"files\") or search text/regex inside files (mode=\"content\"). Set fixed_strings: true when searching literal punctuation or code snippets.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "mode": { "type": "string", "enum": ["files", "content"], "description": "Use \"files\" for glob path matching or \"content\" for in-file search." },
                    "query": { "type": "string", "description": "Glob pattern (files mode) or regex/literal text (content mode)." },
                    "path": { "type": "string", "description": "Directory to search within (defaults to active folder)." },
                    "include": { "type": "string", "description": "Optional glob filter for files in content mode (e.g. \"*.rs\")." },
                    "case_sensitive": { "type": "boolean", "description": "Match case strictly." },
                    "fixed_strings": { "type": "boolean", "description": "Treat query as literal text instead of regex." },
                    "max_results": { "type": "number", "description": "Maximum matches to return." }
                },
                "required": ["mode", "query"]
            }),
        },
    ];

    if allow_commands {
        defs.push(ToolDefinition {
            name: "run_command".to_string(),
            description: "Run a Windows PowerShell 5.1+ command (not bash `&&`/`head`/`grep`). Returns UTF-8 output with CRLF preserved, `[stderr]` separated, line/byte caps, and partial output on timeout. Write multi-line Python scripts to a file via write_file instead of inline `python -c`; set background: true for dev servers or watchers.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "PowerShell 5.1+ command line to execute." },
                    "cwd": { "type": "string", "description": "Working directory (defaults to active folder)." },
                    "timeout_ms": { "type": "number", "description": "Timeout in milliseconds (default 60000, max 1800000); partial output is preserved on timeout." },
                    "background": { "type": "boolean", "description": "Start as a managed background process (use manage_process to inspect/stop)." },
                    "wait_ms": { "type": "number", "description": "Startup wait for background commands before returning (100-5000ms)." }
                },
                "required": ["command"]
            }),
        });
        defs.push(ToolDefinition {
            name: "manage_process".to_string(),
            description: "List, inspect, send stdin to, or stop background processes started with run_command(background: true). Actions `list` and `output` are safe to poll repeatedly; `stop` kills the entire process tree.".to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "output", "send_input", "stop"], "description": "Process management action." },
                    "process_id": { "type": "string", "description": "Target background process ID (required for output/send_input/stop)." },
                    "input": { "type": "string", "description": "Text to send to interactive stdin for send_input." },
                    "tail_chars": { "type": "number", "description": "Return only the last N characters of output." }
                },
                "required": ["action"]
            }),
        });
    }

    defs.push(ToolDefinition {
        name: "preview_file".to_string(),
        description: "Open a workspace file (relative or absolute path) or a running localhost/127.0.0.1 URL in Aetheio's side preview panel.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "target": { "type": "string", "description": "Workspace relative/absolute file path or running localhost/127.0.0.1 URL." }
            },
            "required": ["target"]
        }),
    });

    defs.push(ToolDefinition {
        name: "read_skill".to_string(),
        description: "Load a built-in Aetheio skill guide by ID. Valid IDs: pdf_docs, word_docs, excel_docs, charts_diagrams, math_diagrams, reply_formatting, frontend_craft. Load the relevant doc skill before generating .pdf, .docx, or .xlsx files, and frontend_craft before building or redesigning UI.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": { "skill": { "type": "string", "description": "Skill ID (pdf_docs, word_docs, excel_docs, charts_diagrams, math_diagrams, reply_formatting, frontend_craft)." } },
            "required": ["skill"]
        }),
    });

    defs.push(ToolDefinition {
        name: "web_search".to_string(),
        description: "Search the web for current information using concise keyword queries. Pair with web_fetch when you need full page text.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": { "query": { "type": "string", "description": "Concise keyword search query." } },
            "required": ["query"]
        }),
    });

    defs.push(ToolDefinition {
        name: "web_fetch".to_string(),
        description: "Fetch and extract readable text from one or more web URLs. Pass multiple URLs in one call when reading several sources.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "urls": { "type": "array", "items": { "type": "string" }, "description": "One or more HTTP/HTTPS URLs to fetch in a single call." }
            },
            "required": ["urls"]
        }),
    });

    defs.push(ToolDefinition {
        name: "read_project_file".to_string(),
        description: "Read a file attached to the active project by exact file name. Paginate large files with start_line, end_line, or limit.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "file_name": { "type": "string", "description": "Exact project file name as listed in context." },
                "start_line": { "type": "number", "description": "1-based first line to read." },
                "end_line": { "type": "number", "description": "1-based last line to read (inclusive)." },
                "limit": { "type": "number", "description": "Maximum number of lines to return." }
            },
            "required": ["file_name"]
        }),
    });

    defs.push(ToolDefinition {
        name: "search_chats".to_string(),
        description: "Search past local chats with action=\"search\" (using query/days_ago) to find a session_id, then read excerpts with action=\"read\" (using session_id, offset, limit).".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["search", "read"], "description": "Use \"search\" to find chats or \"read\" to inspect a session." },
                "query": { "type": "string", "description": "Search keywords (for action=\"search\")." },
                "session_id": { "type": "string", "description": "Target chat session ID (for action=\"read\")." },
                "days_ago": { "type": "number", "description": "Limit search to chats within the last N days." },
                "offset": { "type": "number", "description": "Message offset for pagination (for action=\"read\")." },
                "limit": { "type": "number", "description": "Maximum messages or results to return." }
            }
        }),
    });

    defs.push(ToolDefinition {
        name: "image_search".to_string(),
        description: "Search freely licensed images and return embeddable URLs with attribution. Cite the returned credits when using an image.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Descriptive image search query." },
                "numResults": { "type": "number", "description": "Optional number of results to return." },
                "source": { "type": "string", "enum": ["commons", "pixabay"], "description": "Optional image source (commons or pixabay)." }
            },
            "required": ["query"]
        }),
    });

    defs.push(ToolDefinition {
        name: "screenshot_url".to_string(),
        description: "Capture a screenshot of a running localhost or 127.0.0.1 URL (start the dev server first). Optionally set viewport width and height.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "Running localhost or 127.0.0.1 URL to capture." },
                "width": { "type": "number", "description": "Optional viewport width in pixels." },
                "height": { "type": "number", "description": "Optional viewport height in pixels." }
            },
            "required": ["url"]
        }),
    });

    defs.push(ToolDefinition {
        name: "browser_action".to_string(),
        description: "Drive a headless Edge/Chromium browser session via CDP. Supports navigate, click, type, scroll, eval, console_logs, network_errors, screenshot, and close. Localhost URLs run directly; external URLs require user approval in request_review mode.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["navigate", "click", "type", "scroll", "eval", "console_logs", "network_errors", "screenshot", "close"],
                    "description": "Browser action to execute."
                },
                "url": { "type": "string", "description": "Target HTTP/HTTPS URL for navigate." },
                "selector": { "type": "string", "description": "CSS selector for click, type, or scroll." },
                "text": { "type": "string", "description": "Text to type for action=\"type\"." },
                "clear": { "type": "boolean", "description": "For type: replace existing value (default true). For console_logs/network_errors: also drop the returned entries (default false)." },
                "submit": { "type": "boolean", "description": "For type: submit the enclosing form after typing (default false)." },
                "expression": { "type": "string", "description": "JavaScript expression to evaluate for action=\"eval\"." },
                "dx": { "type": "number", "description": "Horizontal scroll delta in pixels for action=\"scroll\"." },
                "dy": { "type": "number", "description": "Vertical scroll delta in pixels for action=\"scroll\"." },
                "limit": { "type": "number", "description": "Maximum entries to return for console_logs or network_errors (1-200, default 50)." },
                "full_page": { "type": "boolean", "description": "Capture the entire scrollable page instead of the viewport (default false)." }
            },
            "required": ["action"]
        }),
    });

    defs.push(ToolDefinition {
        name: "delegate_task".to_string(),
        description: "Spawn 1 to 10 sub-agents to run concurrently in parallel. Each sub-agent has a type: \"explorer\" (read-only: read_file, list_dir, search) or \"general\" (full capability: explore, edit, write, run commands). All spawned sub-agents run continuously in parallel until EVERY sub-agent finishes; you only resume once all are complete, receiving all detailed reports together. Use for independent research, analysis, or implementation tasks.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "tasks": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": 10,
                    "description": "Sub-agent tasks to run concurrently in parallel (up to 10). All must finish before results are returned together.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string", "description": "Optional short unique identifier for the sub-agent." },
                            "type": {
                                "type": "string",
                                "enum": ["explorer", "general"],
                                "default": "explorer",
                                "description": "Sub-agent type: \"explorer\" for read-only research/exploration, or \"general\" for full capability (explore, edit, run tools)."
                            },
                            "label": { "type": "string", "description": "Optional short display label describing the sub-agent's role." },
                            "task": { "type": "string", "description": "Clear, complete task instructions for the sub-agent." },
                            "focus_paths": {
                                "type": "array",
                                "items": { "type": "string" },
                                "description": "Optional file or folder hints to inspect first."
                            }
                        },
                        "required": ["task"]
                    }
                }
            },
            "required": ["tasks"]
        }),
    });

    defs.push(ToolDefinition {
        name: "memory_search".to_string(),
        description: "Search locally indexed chat memory using BM25/FTS5 keyword ranking (zero external calls). Optionally scope by session_id and limit.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Keywords to search in local chat memory." },
                "session_id": { "type": "string", "description": "Optional chat session ID to scope results." },
                "limit": { "type": "number", "description": "Maximum number of matching snippets to return." }
            },
            "required": ["query"]
        }),
    });

    defs.push(ToolDefinition {
        name: "doctor".to_string(),
        description: "Run read-only self-diagnostic checks covering CRLF/LF/CR stdout, UTF-16/UTF-8 BOM handling, timeout partial output, stderr separation, process polling, and path containment.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {}
        }),
    });

    defs
}

pub fn normalize_tool_name(raw: &str) -> (&'static str, Option<&'static str>) {
    let lower = raw
        .trim()
        .strip_prefix("functions.")
        .or_else(|| raw.trim().strip_prefix("functions/"))
        .or_else(|| raw.trim().strip_prefix("functions:"))
        .unwrap_or(raw.trim())
        .trim_end_matches("()")
        .to_lowercase();

    match lower.as_str() {
        "read" | "view_file" | "open_file" | "get_file" | "read_workspace_file" | "read_file" => {
            ("read_file", None)
        }
        "write" | "create_file" | "save_file" | "write_workspace_file" | "write_file" => {
            ("write_file", None)
        }
        "edit" | "modify_file" | "patch_file" | "str_replace" | "replace_in_file"
        | "edit_workspace_file" | "edit_file" => ("edit_file", None),
        "patch" | "apply_patch" => ("apply_patch", None),
        "manage_file" => ("manage_file", None),
        "workspace_tree" | "list_files" | "list_directory" | "file_tree" | "tree" | "ls"
        | "list_dir" => ("list_dir", None),
        "glob" | "find_files" | "glob_files" | "search_files" => ("search", Some("files")),
        "grep" | "search_content" | "search_workspace" | "find_in_files" | "ripgrep" | "rg" => {
            ("search", Some("content"))
        }
        "search" => ("search", None),
        "run_shell" | "bash" | "shell" | "powershell" | "execute_command" | "terminal"
        | "exec" | "run_command" => ("run_command", None),
        "process" | "background_process" | "manage_process" => ("manage_process", None),
        "preview_app" | "open_preview" | "preview_file" => ("preview_file", None),
        "screenshot_url" => ("screenshot_url", None),
        "search_web" | "internet_search" | "web_search" => ("web_search", None),
        "fetch_url" | "browse_url" | "web_fetch" => ("web_fetch", None),
        "load_skill" | "get_skill" | "read_skill" => ("read_skill", None),
        "read_project_file" => ("read_project_file", None),
        "search_images" | "image_search" => ("image_search", None),
        "search_chats" | "chat_search" => ("search_chats", None),
        "browser" | "browser_action" => ("browser_action", None),
        "delegate" | "subagent" | "delegate_task" => ("delegate_task", None),
        "search_memory" | "memory_search" => ("memory_search", None),
        "self_check" | "doctor" => ("doctor", None),
        _ => ("unknown", None),
    }
}

fn strip_workspace_uri(val: &Value) -> Value {
    let Some(s) = val.as_str() else {
        return val.clone();
    };
    let trimmed = s.trim();
    if trimmed
        .get(..12)
        .is_some_and(|p| p.eq_ignore_ascii_case("workspace://"))
    {
        let rest = trimmed[12..].trim_start_matches('/');
        Value::String(rest.to_string())
    } else {
        val.clone()
    }
}

fn apply_aliases(obj: &mut Map<String, Value>, pairs: &[(&str, &[&str])]) {
    for &(canonical, aliases) in pairs {
        if obj.contains_key(canonical) {
            continue;
        }
        for &alias in aliases {
            if let Some(val) = obj.remove(alias) {
                obj.insert(canonical.to_string(), val);
                break;
            }
        }
    }
}

pub fn normalize_tool_call(
    raw_name: &str,
    args: &Value,
    raw_arguments: Option<&str>,
) -> (String, Value) {
    let (canonical, search_mode_override) = normalize_tool_name(raw_name);
    let effective_name = if canonical == "unknown" {
        raw_name.to_string()
    } else {
        canonical.to_string()
    };

    if let Some(raw) = raw_arguments {
        if is_truncated_json(raw) {
            let chars = raw.chars().count();
            let kind = if chars >= MAX_TOOL_ARGUMENT_CHARS / 2 {
                "oversized"
            } else {
                "truncated"
            };
            return (
                effective_name,
                json!({ TOOL_PAYLOAD_ERROR_KEY: { "chars": chars, "kind": kind } }),
            );
        }
    }

    let mut obj = args.as_object().cloned().unwrap_or_default();
    let file_aliases: &[&str] = &[
        "file_path",
        "filepath",
        "file_name",
        "filename",
        "file",
        "dir",
        "folder",
    ];
    match effective_name.as_str() {
        "read_file" => apply_aliases(
            &mut obj,
            &[
                ("path", file_aliases),
                ("start_line", &["offset", "startLine", "from_line"]),
                ("end_line", &["endLine", "to_line"]),
                ("limit", &["max_lines", "maxLines", "line_count"]),
            ],
        ),
        "write_file" => apply_aliases(
            &mut obj,
            &[
                ("path", file_aliases),
                ("content", &["text", "contents", "file_content", "body"]),
            ],
        ),
        "edit_file" => {
            let old_aliases: &[&str] = &[
                "oldText",
                "old_string",
                "old_str",
                "oldString",
                "old",
                "find",
                "search",
                "before",
                "original",
                "target",
            ];
            let new_aliases: &[&str] = &[
                "newText",
                "new_string",
                "new_str",
                "newString",
                "new",
                "replace",
                "replacement",
                "after",
                "updated",
            ];
            apply_aliases(
                &mut obj,
                &[
                    ("path", file_aliases),
                    ("old_text", old_aliases),
                    ("new_text", new_aliases),
                    ("replace_all", &["replaceAll", "all"]),
                    ("edits", &["changes", "replacements", "patches"]),
                ],
            );
            if let Some(Value::Array(items)) = obj.get_mut("edits") {
                for item in items.iter_mut() {
                    if let Some(item_obj) = item.as_object_mut() {
                        apply_aliases(
                            item_obj,
                            &[
                                ("old_text", old_aliases),
                                ("new_text", new_aliases),
                                ("replace_all", &["replaceAll", "all"]),
                            ],
                        );
                    }
                }
            }
        }
        "list_dir" => apply_aliases(
            &mut obj,
            &[
                ("path", &["dir", "directory", "folder", "cwd", "file_path", "filepath"]),
                ("include_hidden", &["includeHidden", "hidden", "all"]),
            ],
        ),
        "manage_file" => apply_aliases(
            &mut obj,
            &[
                ("path", &["source", "from", "file_path", "filepath", "file"]),
                ("destination", &["dest", "to", "target", "new_path", "newPath"]),
            ],
        ),
        "apply_patch" => apply_aliases(
            &mut obj,
            &[("patch", &["diff", "input", "patch_text", "changes"])],
        ),
        "search" => {
            apply_aliases(
                &mut obj,
                &[
                    ("query", &["pattern", "glob", "text", "regex", "search", "q"]),
                    ("path", &["cwd", "dir", "directory", "folder", "file_path"]),
                    ("include", &["file_pattern", "filePattern"]),
                    ("case_sensitive", &["caseSensitive"]),
                    ("fixed_strings", &["fixedStrings", "literal"]),
                    ("max_results", &["maxResults", "max_matches", "maxMatches", "limit"]),
                ],
            );
            if !obj.contains_key("mode") {
                if let Some(m) = search_mode_override {
                    obj.insert("mode".to_string(), Value::String(m.to_string()));
                } else {
                    let q = obj.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    let looks_glob = q.contains('*') || q.contains('?');
                    obj.insert(
                        "mode".to_string(),
                        Value::String(if looks_glob { "files" } else { "content" }.to_string()),
                    );
                }
            }
        }
        "run_command" => apply_aliases(
            &mut obj,
            &[
                ("command", &["cmd", "script", "powershell", "bash", "shell_command", "command_line", "input"]),
                ("cwd", &["dir", "directory", "folder", "working_directory", "workingDirectory"]),
                ("timeout_ms", &["timeout", "timeoutMs"]),
                ("background", &["bg", "is_background"]),
            ],
        ),
        "manage_process" => apply_aliases(
            &mut obj,
            &[
                ("process_id", &["processId", "id", "pid"]),
                ("tail_chars", &["tailChars", "limit"]),
            ],
        ),
        "preview_file" => apply_aliases(
            &mut obj,
            &[("target", &["path", "entry", "url", "file_path", "filename"])],
        ),
        "read_skill" => apply_aliases(
            &mut obj,
            &[("skill", &["skill_id", "id", "name", "skill_name"])],
        ),
        "read_project_file" => apply_aliases(
            &mut obj,
            &[("file_name", &["filename", "name", "path"])],
        ),
        "web_search" => apply_aliases(&mut obj, &[("query", &["input", "q", "search_query"])]),
        "web_fetch" => apply_aliases(&mut obj, &[("urls", &["url", "link", "href"])]),
        _ => {}
    }

    if matches!(
        effective_name.as_str(),
        "read_file" | "write_file" | "edit_file" | "manage_file" | "list_dir" | "search"
    ) {
        if let Some(p) = obj.get("path").cloned() {
            obj.insert("path".to_string(), strip_workspace_uri(&p));
        }
        if let Some(d) = obj.get("destination").cloned() {
            obj.insert("destination".to_string(), strip_workspace_uri(&d));
        }
    }
    if matches!(effective_name.as_str(), "run_command" | "list_dir" | "search") {
        if let Some(c) = obj.get("cwd").cloned() {
            obj.insert("cwd".to_string(), strip_workspace_uri(&c));
        }
    }

    (effective_name, Value::Object(obj))
}

fn format_bytes(bytes: usize) -> String {
    if bytes < 1_000 {
        format!("{bytes} B")
    } else if bytes < 1_000_000 {
        format!("{:.1} KB", bytes as f64 / 1_000.0)
    } else {
        format!("{:.1} MB", bytes as f64 / 1_000_000.0)
    }
}

fn truncate_tool_output(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_string();
    }
    let truncated: String = text.chars().take(max_chars).collect();
    let omitted = total - max_chars;
    format!("{truncated}\n\n…[{omitted} characters omitted]")
}

fn truncate_exec_output(text: &str, max_chars: usize, max_lines: usize) -> (String, bool) {
    let lines: Vec<&str> = text.split('\n').collect();
    let (line_capped, line_truncated) = if lines.len() > max_lines {
        let head_lines = max_lines * 35 / 100;
        let tail_lines = max_lines.saturating_sub(head_lines);
        let omitted = lines.len() - head_lines - tail_lines;
        let head = lines[..head_lines].join("\n");
        let tail = lines[lines.len() - tail_lines..].join("\n");
        (
            format!("{head}\n\n... [{omitted} lines omitted] ...\n\n{tail}"),
            true,
        )
    } else {
        (text.to_string(), false)
    };
    let (char_capped, char_truncated) =
        crate::native_exec::truncate_head_tail(&line_capped, max_chars);
    (char_capped, line_truncated || char_truncated)
}

fn collapse_carriage_returns(output: &str) -> String {
    if !output.contains('\r') {
        return output.to_string();
    }
    output
        .replace("\r\n", "\n")
        .split('\n')
        .map(|line| {
            let line = line.trim_end_matches('\r');
            match line.rfind('\r') {
                Some(cr) => &line[cr + 1..],
                None => line,
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_crlf_majority(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut crlf = 0usize;
    let mut lf = 0usize;
    let mut i = 0;
    let mut seen = 0usize;
    while i < bytes.len() && seen < 200 {
        if bytes[i] == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                crlf += 1;
            } else {
                lf += 1;
            }
            seen += 1;
        }
        i += 1;
    }
    crlf > lf
}

fn decode_utf16_bytes(bytes: &[u8]) -> Option<Result<String, &'static str>> {
    let (is_le, rest) = if let Some(r) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        (true, r)
    } else if let Some(r) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        (false, r)
    } else {
        return None;
    };
    if rest.len() % 2 != 0 {
        return Some(Err("not valid UTF-16 text"));
    }
    let units: Vec<u16> = rest
        .chunks_exact(2)
        .map(|c| {
            if is_le {
                u16::from_le_bytes([c[0], c[1]])
            } else {
                u16::from_be_bytes([c[0], c[1]])
            }
        })
        .collect();
    if units.iter().take(4_096).any(|&u| u == 0) {
        return Some(Err("binary file"));
    }
    match String::from_utf16(&units) {
        Ok(s) => Some(Ok(s)),
        Err(_) => Some(Err("not valid UTF-16 text")),
    }
}

fn format_command_output(
    code: i32,
    timed_out: bool,
    duration_s: f64,
    cwd: &Path,
    out_s: &str,
    err_s: &str,
    total_dropped: usize,
) -> ToolExecutionResult {
    let clean_out = collapse_carriage_returns(&crate::native_exec::strip_cli_xml(out_s))
        .trim_end()
        .to_string();
    let clean_err = collapse_carriage_returns(&crate::native_exec::strip_cli_xml(err_s))
        .trim_end()
        .to_string();
    let combined = match (clean_out.is_empty(), clean_err.is_empty()) {
        (true, true) => String::new(),
        (false, true) => clean_out,
        (true, false) => format!("[stderr]\n{clean_err}"),
        (false, false) => format!("{clean_out}\n\n[stderr]\n{clean_err}"),
    };
    let (body, _) = truncate_exec_output(
        &combined,
        MAX_EXEC_TOOL_OUTPUT_CHARS.saturating_sub(500),
        MAX_EXEC_TOOL_OUTPUT_LINES,
    );
    let dropped_note = if total_dropped > 0 {
        format!("…[truncated {total_dropped} earlier output bytes]\n")
    } else {
        String::new()
    };
    let header = format!(
        "[exit {code}{} · {duration_s:.1}s] cwd: {}",
        if timed_out { " · timed out" } else { "" },
        cwd.display()
    );
    let full = if body.is_empty() {
        format!("{header}\n(no output)")
    } else {
        format!("{header}\n{dropped_note}{body}")
    };
    ToolExecutionResult {
        text: full,
        is_error: code != 0 || timed_out,
        ..Default::default()
    }
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8_192)];
    sample.contains(&0)
}

fn path_starts_with_components(path: &Path, base: &Path) -> bool {
    let mut p_comps = path.components();
    for b_comp in base.components() {
        let Some(p_comp) = p_comps.next() else {
            return false;
        };
        #[cfg(target_os = "windows")]
        {
            if !p_comp
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&b_comp.as_os_str().to_string_lossy())
            {
                return false;
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            if p_comp != b_comp {
                return false;
            }
        }
    }
    true
}

pub fn resolve_target_path(
    target: &str,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> Result<PathBuf, String> {
    if target.contains('\0') {
        return Err("Invalid path.".to_string());
    }
    let mut cleaned = target.trim();
    if cleaned
        .get(..12)
        .is_some_and(|p| p.eq_ignore_ascii_case("workspace://"))
    {
        cleaned = cleaned[12..].trim_start_matches('/');
    }
    if cleaned == "/workspace" || cleaned == "/workspace/" {
        cleaned = ".";
    } else if let Some(rest) = cleaned.strip_prefix("/workspace/") {
        cleaned = rest;
    }

    if !allow_external {
        if is_external_path(cleaned, workspace_root) {
            return Err(format!(
                "Access denied: \"{target}\" is outside the active workspace folder."
            ));
        }
        let mut has_prefix = false;
        let mut has_root_dir = false;
        for comp in Path::new(cleaned).components() {
            match comp {
                Component::Prefix(_) => has_prefix = true,
                Component::RootDir => has_root_dir = true,
                _ => {}
            }
        }
        if (has_prefix && !has_root_dir) || (cfg!(target_os = "windows") && has_root_dir && !has_prefix) {
            return Err(format!(
                "Access denied: \"{target}\" is outside the active workspace folder."
            ));
        }
    }

    let candidate = PathBuf::from(cleaned);
    let joined = if candidate.is_absolute() {
        candidate
    } else if let Some(root) = workspace_root {
        Path::new(root).join(candidate)
    } else {
        return Err("No active workspace folder is open.".to_string());
    };

    let normalized = lexical_normalize_path(&joined);

    if !allow_external {
        let root_str = workspace_root.ok_or_else(|| "No active workspace folder is open.".to_string())?;
        let lex_root = lexical_normalize_path(Path::new(root_str));
        if !path_starts_with_components(&normalized, &lex_root) {
            return Err(format!(
                "Access denied: \"{target}\" is outside the active workspace folder."
            ));
        }

        // Reject symlinks/junctions inside the workspace when !allow_external.
        let mut cur_check = lex_root.clone();
        if let Ok(rel) = normalized.strip_prefix(&lex_root) {
            for comp in rel.components() {
                cur_check.push(comp);
                if let Ok(meta) = fs::symlink_metadata(&cur_check) {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "Access denied: \"{target}\" traverses a symlink or junction."
                        ));
                    }
                }
            }
        }

        // Canonicalize the deepest existing ancestor and verify component-wise containment.
        if let Ok(canon_root) = fs::canonicalize(root_str) {
            let mut ancestor = normalized.clone();
            let mut tail: Vec<std::ffi::OsString> = Vec::new();
            loop {
                if fs::symlink_metadata(&ancestor).is_ok() {
                    if let Ok(canon_ancestor) = fs::canonicalize(&ancestor) {
                        let mut canon_target = canon_ancestor;
                        for part in tail.iter().rev() {
                            canon_target.push(part);
                        }
                        if !path_starts_with_components(&canon_target, &canon_root) {
                            return Err(format!(
                                "Access denied: \"{target}\" resolves outside the active workspace folder."
                            ));
                        }
                    }
                    break;
                }
                let Some(name) = ancestor.file_name().map(|n| n.to_os_string()) else {
                    break;
                };
                tail.push(name);
                if !ancestor.pop() {
                    break;
                }
            }
        }
    }

    Ok(normalized)
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let base_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp_path = parent.join(format!(".{base_name}.tmp.{}", Uuid::new_v4()));
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

fn lexical_normalize_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other),
        }
    }
    normalized
}

fn is_same_path(a: &Path, b: &Path) -> bool {
    if let (Ok(ca), Ok(cb)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        return ca == cb;
    }
    let na = lexical_normalize_path(a);
    let nb = lexical_normalize_path(b);
    #[cfg(target_os = "windows")]
    {
        na.to_string_lossy().eq_ignore_ascii_case(&nb.to_string_lossy())
    }
    #[cfg(not(target_os = "windows"))]
    {
        na == nb
    }
}

fn image_mime_for(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub struct ExecuteToolRequest<'a> {
    pub app: Option<&'a AppHandle>,
    pub tool_bridge: &'a ToolBridge,
    pub process_mgr: &'a ProcessManager,
    pub session_id: &'a str,
    pub tool_name: &'a str,
    pub args: &'a Value,
    pub workspace_root: Option<&'a str>,
    pub allow_commands: bool,
    pub allow_external: bool,
    pub carried_files: Option<&'a HashMap<String, CarriedFileRange>>,
    pub cancel: &'a CancellationToken,
}

pub async fn execute_native_tool(req: ExecuteToolRequest<'_>) -> ToolExecutionResult {
    let ExecuteToolRequest {
        app,
        tool_bridge,
        process_mgr,
        session_id,
        tool_name,
        args,
        workspace_root,
        allow_commands,
        allow_external,
        carried_files,
        cancel,
    } = req;
    match tool_name {
        "read_file" | "write_file" | "edit_file" | "apply_patch" | "manage_file"
        | "list_dir" | "search" => {
            let tool = tool_name.to_string();
            let args_owned = args.clone();
            let root_owned = workspace_root.map(str::to_string);
            let carried_owned = carried_files.cloned();
            tokio::task::spawn_blocking(move || {
                let root_ref = root_owned.as_deref();
                match tool.as_str() {
                    "read_file" => {
                        exec_read_file(&args_owned, root_ref, allow_external, carried_owned.as_ref())
                    }
                    "write_file" => exec_write_file(&args_owned, root_ref, allow_external),
                    "edit_file" => exec_edit_file(&args_owned, root_ref, allow_external),
                    "apply_patch" => exec_apply_patch(&args_owned, root_ref, allow_external),
                    "manage_file" => exec_manage_file(&args_owned, root_ref, allow_external),
                    "list_dir" => exec_list_dir(&args_owned, root_ref, allow_external),
                    "search" => exec_search(&args_owned, root_ref, allow_external),
                    _ => err_result(format!("Unknown tool: {tool}")),
                }
            })
            .await
            .unwrap_or_else(|e| err_result(format!("Tool execution failed: {e}")))
        }
        "run_command" => {
            if !allow_commands {
                return ToolExecutionResult {
                    text: "Running commands is turned off for this folder. Enable it in the folder panel.".to_string(),
                    is_error: true,
                    ..Default::default()
                };
            }
            exec_run_command(app, process_mgr, session_id, args, workspace_root, allow_external, cancel).await
        }
        "manage_process" => {
            if !allow_commands {
                return ToolExecutionResult {
                    text: "Running commands is turned off for this folder. Enable it in the folder panel.".to_string(),
                    is_error: true,
                    ..Default::default()
                };
            }
            exec_manage_process(process_mgr, session_id, args).await
        }
        "preview_file" | "screenshot_url" | "read_skill" | "read_project_file"
        | "web_search" | "web_fetch" | "image_search" | "search_chats" => {
            tool_bridge.call(app, session_id, tool_name, args, cancel).await
        }
        _ => ToolExecutionResult {
            text: format!("Unknown tool: {tool_name}"),
            is_error: true,
            ..Default::default()
        },
    }
}

fn err_result(msg: impl Into<String>) -> ToolExecutionResult {
    ToolExecutionResult {
        text: truncate_tool_output(&msg.into(), MAX_READ_OUTPUT_CHARS),
        is_error: true,
        ..Default::default()
    }
}

fn ok_result(msg: impl Into<String>) -> ToolExecutionResult {
    ToolExecutionResult {
        text: truncate_tool_output(&msg.into(), MAX_READ_OUTPUT_CHARS),
        is_error: false,
        ..Default::default()
    }
}

fn exec_read_file(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
    carried_files: Option<&HashMap<String, CarriedFileRange>>,
) -> ToolExecutionResult {
    let target = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    if target.is_empty() {
        return err_result("read_file requires a non-empty path.");
    }

    let resolved = match resolve_target_path(target, workspace_root, allow_external) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };

    if let Some(carried) = carried_files {
        let norm_key = target.replace('\\', "/").trim_start_matches("./").to_lowercase();
        if let Some(entry) = carried
            .get(&target.to_lowercase())
            .or_else(|| carried.get(&norm_key))
        {
            let start_line = args
                .get("start_line")
                .and_then(|v| v.as_u64())
                .unwrap_or(1)
                .max(1) as usize;
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .map(|n| (n as usize).clamp(1, MAX_READ_LIMIT))
                .unwrap_or(DEFAULT_READ_LIMIT);
            let end_line = match args.get("end_line").and_then(|v| v.as_u64()) {
                Some(e) if (e as usize) >= start_line => e as usize,
                _ => start_line.saturating_add(limit).saturating_sub(1),
            };
            let covered = if entry.complete {
                start_line >= entry.start && start_line <= entry.total
            } else {
                start_line >= entry.start && end_line <= entry.end
            };
            if covered {
                return ToolExecutionResult {
                    text: format!(
                        "\"{target}\" (lines {}-{} of {}) is already in CONTEXT ALREADY LOADED for this chat. Use that copy instead of reading it again — call read_file only if the file changed or you need lines outside {}-{}.",
                        entry.start, entry.end, entry.total, entry.start, entry.end
                    ),
                    is_error: false,
                    ui_summary: Some(format!("{target} (already loaded)")),
                    ..Default::default()
                };
            }
        }
    }

    let meta = match fs::metadata(&resolved) {
        Ok(m) => m,
        Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
    };
    if meta.is_dir() {
        return err_result(format!("\"{target}\" is a directory. Use list_dir instead."));
    }

    if let Some(mime) = image_mime_for(&resolved) {
        if meta.len() <= MAX_IMAGE_BYTES {
            let bytes = match fs::read(&resolved) {
                Ok(b) => b,
                Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
            };
            return ToolExecutionResult {
                text: format!("Image file: {target} ({})", format_bytes(bytes.len())),
                images: vec![(BASE64.encode(&bytes), mime.to_string())],
                is_error: false,
                ..Default::default()
            };
        }
        return err_result(format!(
            "Image \"{target}\" is too large ({}; max {}). Resize or compress it before reading.",
            format_bytes(meta.len() as usize),
            format_bytes(MAX_IMAGE_BYTES as usize)
        ));
    }

    if meta.len() == 0 {
        return ok_result(format!("{target}: empty file (0 bytes)."));
    }
    if meta.len() > MAX_READ_FILE_BYTES {
        return err_result(format!(
            "\"{target}\" is too large to read ({}).",
            format_bytes(meta.len() as usize)
        ));
    }

    let mut file = match fs::File::open(&resolved) {
        Ok(f) => f,
        Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
    };

    let start_line = args
        .get("start_line")
        .and_then(|v| v.as_u64())
        .unwrap_or(1)
        .max(1) as usize;
    let raw_limit = args
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, MAX_READ_LIMIT))
        .unwrap_or(DEFAULT_READ_LIMIT);
    let requested_end = match args.get("end_line").and_then(|v| v.as_u64()) {
        Some(e) if (e as usize) >= start_line => {
            start_line
                .saturating_add(MAX_READ_LIMIT.saturating_sub(1))
                .min(e as usize)
        }
        _ => start_line.saturating_add(raw_limit.saturating_sub(1)),
    };

    let mut bom_peek = [0u8; 2];
    let peeked = {
        use std::io::Read;
        match file.read(&mut bom_peek) {
            Ok(n) => n,
            Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
        }
    };
    if peeked == 2 && (bom_peek == [0xFF, 0xFE] || bom_peek == [0xFE, 0xFF]) {
        use std::io::Read;
        let mut bytes = bom_peek.to_vec();
        if let Err(e) = file.read_to_end(&mut bytes) {
            return err_result(format!("Could not read \"{target}\": {e}"));
        }
        let decoded = match decode_utf16_bytes(&bytes) {
            Some(Ok(s)) => s,
            Some(Err("binary file")) => {
                return err_result(format!(
                    "\"{target}\" is a binary file ({}). Use run_command with a native CLI tool or preview_file to inspect it.",
                    format_bytes(meta.len() as usize)
                ));
            }
            Some(Err(reason)) => return err_result(format!("\"{target}\" is {reason}.")),
            None => unreachable!(),
        };
        let mut total_lines = 0usize;
        let mut selected_lines = Vec::new();
        let mut last_collected_line = 0usize;
        let ends_with_nl = decoded.ends_with('\n');
        let mut iter = decoded.split('\n').peekable();
        while let Some(raw_line) = iter.next() {
            if ends_with_nl && iter.peek().is_none() && raw_line.is_empty() {
                break;
            }
            let line_str = raw_line.trim_end_matches('\r');
            total_lines += 1;
            if total_lines >= start_line && total_lines <= requested_end {
                selected_lines.push(format!("{total_lines}: {line_str}"));
                last_collected_line = total_lines;
            }
        }
        return format_read_window(target, &selected_lines, start_line, last_collected_line, total_lines);
    }

    let mut reader = BufReader::new(std::io::Read::chain(&bom_peek[..peeked], file));
    let mut line_buf = Vec::new();
    let mut binary_checked = 0usize;
    let mut total_lines = 0usize;
    let mut selected_lines: Vec<String> = Vec::new();
    let mut last_collected_line = 0usize;

    loop {
        line_buf.clear();
        let n = match reader.read_until(b'\n', &mut line_buf) {
            Ok(n) => n,
            Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
        };
        if n == 0 {
            break;
        }
        if binary_checked < 8_192 {
            let check_len = line_buf.len().min(8_192 - binary_checked);
            if line_buf[..check_len].contains(&0) {
                return err_result(format!(
                    "\"{target}\" is a binary file ({}). Use run_command with a native CLI tool or preview_file to inspect it.",
                    format_bytes(meta.len() as usize)
                ));
            }
            binary_checked += check_len;
        }
        total_lines += 1;
        if total_lines > requested_end {
            continue;
        }
        let raw_line = if total_lines == 1 && line_buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
            &line_buf[3..]
        } else {
            &line_buf[..]
        };
        let line_str = match std::str::from_utf8(raw_line) {
            Ok(s) => s.trim_end_matches('\n').trim_end_matches('\r'),
            Err(_) => {
                return err_result(format!(
                    "\"{target}\" is not valid UTF-8 text."
                ));
            }
        };
        if total_lines >= start_line {
            selected_lines.push(format!("{total_lines}: {line_str}"));
            last_collected_line = total_lines;
        }
    }

    format_read_window(target, &selected_lines, start_line, last_collected_line, total_lines)
}

fn format_read_window(
    target: &str,
    selected_lines: &[String],
    start_line: usize,
    last_collected_line: usize,
    total_lines: usize,
) -> ToolExecutionResult {
    if total_lines == 0 {
        return ok_result(format!("{target}: empty file."));
    }
    if start_line > total_lines {
        return err_result(format!(
            "{target} has {total_lines} lines; start_line {start_line} is past end of file."
        ));
    }

    let end_line = last_collected_line.max(start_line);
    let numbered = selected_lines.join("\n");
    let more_note = if end_line < total_lines {
        format!(
            "\n\n[Showing lines {start_line}-{end_line} of {total_lines}. Pass start_line={} to read more.]",
            end_line + 1
        )
    } else {
        format!("\n\n[Lines {start_line}-{end_line} of {total_lines}]")
    };
    let body = truncate_tool_output(
        &format!("{target}\n{numbered}"),
        MAX_READ_OUTPUT_CHARS.saturating_sub(more_note.len() + 80),
    );
    ok_result(format!("{body}{more_note}"))
}

fn exec_write_file(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let target = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    if target.is_empty() {
        return err_result("write_file requires a non-empty path.");
    }
    let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let append = args.get("append").and_then(|v| v.as_bool()).unwrap_or(false);

    let resolved = match resolve_target_path(target, workspace_root, allow_external) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };

    let existed = resolved.is_file();
    let previous = if existed {
        match fs::read(&resolved) {
            Ok(b) if !is_binary_bytes(&b) => match String::from_utf8(b) {
                Ok(s) => Some(s),
                Err(_) if append => {
                    return err_result(format!("Cannot append UTF-8 text to non-UTF-8 file \"{target}\"."));
                }
                Err(_) => None,
            },
            Ok(_) if append => {
                return err_result(format!("Cannot append UTF-8 text to binary file \"{target}\"."));
            }
            Ok(_) => None,
            Err(e) if append => {
                return err_result(format!("Could not read \"{target}\" before appending: {e}"));
            }
            Err(_) => None,
        }
    } else {
        None
    };

    let next_text = if append {
        if let Some(ref prev) = previous {
            let prev_body = prev.strip_prefix('\u{FEFF}').unwrap_or(prev);
            let append_body = if is_crlf_majority(prev_body) && !content.contains("\r\n") {
                content.replace('\n', "\r\n")
            } else {
                content.to_string()
            };
            format!("{prev}{append_body}")
        } else {
            content.to_string()
        }
    } else if let Some(ref prev) = previous {
        let had_bom = prev.starts_with('\u{FEFF}');
        let prev_body = prev.strip_prefix('\u{FEFF}').unwrap_or(prev);
        let body = if had_bom {
            content.strip_prefix('\u{FEFF}').unwrap_or(content)
        } else {
            content
        };
        let normalized_body = if is_crlf_majority(prev_body) && !body.contains("\r\n") {
            body.replace('\n', "\r\n")
        } else {
            body.to_string()
        };
        if had_bom {
            format!("\u{FEFF}{normalized_body}")
        } else {
            normalized_body
        }
    } else {
        content.to_string()
    };

    if let Err(e) = atomic_write_bytes(&resolved, next_text.as_bytes()) {
        return err_result(format!("Could not write \"{target}\": {e}"));
    }

    let (additions, deletions) = count_line_diff(previous.as_deref().unwrap_or(""), &next_text);
    let verb = if existed { "Wrote" } else { "Created" };
    let summary = format!(
        "{verb} {target} ({}, +{additions} -{deletions}).",
        format_bytes(next_text.len())
    );
    ToolExecutionResult {
        text: summary.clone(),
        is_error: false,
        ui_summary: Some(summary),
        ..Default::default()
    }
}

fn exec_edit_file(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let target = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    if target.is_empty() {
        return err_result("edit_file requires a non-empty path.");
    }
    let resolved = match resolve_target_path(target, workspace_root, allow_external) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };

    let bytes = match fs::read(&resolved) {
        Ok(b) => b,
        Err(e) => return err_result(format!("Could not read \"{target}\": {e}")),
    };
    if is_binary_bytes(&bytes) {
        return err_result(format!("\"{target}\" is a binary file and cannot be edited as UTF-8 text."));
    }
    let content = match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(_) => {
            return err_result(format!("\"{target}\" is not valid UTF-8 text and cannot be edited."));
        }
    };

    let top_replace_all = args.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut edits = Vec::new();
    if let Some(arr) = args.get("edits").and_then(|v| v.as_array()) {
        for item in arr {
            edits.push(SingleEdit {
                old_text: item.get("old_text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                new_text: item.get("new_text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                replace_all: item.get("replace_all").and_then(|v| v.as_bool()).unwrap_or(top_replace_all),
            });
        }
    } else if args.get("old_text").is_some() || args.get("new_text").is_some() {
        edits.push(SingleEdit {
            old_text: args.get("old_text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            new_text: args.get("new_text").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            replace_all: top_replace_all,
        });
    }

    let outcome = match resilient_edit(&content, &edits, target) {
        Ok(o) => o,
        Err(e) => return err_result(e),
    };

    if let Err(e) = atomic_write_bytes(&resolved, outcome.new_content.as_bytes()) {
        return err_result(format!("Could not write \"{target}\": {e}"));
    }

    let tier_note = outcome
        .tiers
        .iter()
        .map(|t| t.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let summary = format!(
        "Edited {target} ({} replacement{}, tier: {tier_note}):\n{}",
        outcome.replacements,
        if outcome.replacements == 1 { "" } else { "s" },
        outcome.diff
    );
    ToolExecutionResult {
        text: summary,
        is_error: false,
        ui_summary: Some(format!("Edited {target}")),
        ..Default::default()
    }
}

fn exec_apply_patch(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let raw_patch = args.get("patch").and_then(|v| v.as_str()).unwrap_or("");
    let ops = match parse_patch(raw_patch) {
        Ok(o) => o,
        Err(e) => return err_result(e),
    };

    enum Planned {
        Add {
            path: String,
            resolved: PathBuf,
            before_bytes: Option<Vec<u8>>,
            before: String,
            after: String,
        },
        Delete {
            path: String,
            resolved: PathBuf,
            before_bytes: Vec<u8>,
            before: String,
        },
        Update {
            path: String,
            resolved: PathBuf,
            move_to: Option<(String, PathBuf)>,
            before_bytes: Vec<u8>,
            before: String,
            after: String,
            final_content: String,
        },
    }

    let mut planned = Vec::with_capacity(ops.len());
    let mut staged_contents: HashMap<PathBuf, Vec<u8>> = HashMap::new();
    for op in ops {
        match op {
            PatchOperation::Add { path, content } => {
                let resolved = match resolve_target_path(&path, workspace_root, allow_external) {
                    Ok(p) => p,
                    Err(e) => return err_result(e),
                };
                let (before_bytes, before) = if let Some(staged) = staged_contents.get(&resolved) {
                    let text = match String::from_utf8(staged.clone()) {
                        Ok(s) => s,
                        Err(_) => return err_result(format!("\"{path}\" is not valid UTF-8 text.")),
                    };
                    (Some(staged.clone()), text)
                } else if resolved.exists() {
                    let bytes = match fs::read(&resolved) {
                        Ok(b) => b,
                        Err(e) => return err_result(format!("Could not read \"{path}\": {e}")),
                    };
                    let text = match String::from_utf8(bytes.clone()) {
                        Ok(s) => s,
                        Err(_) => return err_result(format!("\"{path}\" is not valid UTF-8 text.")),
                    };
                    (Some(bytes), text)
                } else {
                    (None, String::new())
                };
                staged_contents.insert(resolved.clone(), content.as_bytes().to_vec());
                planned.push(Planned::Add {
                    path,
                    resolved,
                    before_bytes,
                    before,
                    after: content,
                });
            }
            PatchOperation::Delete { path } => {
                let resolved = match resolve_target_path(&path, workspace_root, allow_external) {
                    Ok(p) => p,
                    Err(e) => return err_result(e),
                };
                let before_bytes = if let Some(staged) = staged_contents.remove(&resolved) {
                    staged
                } else {
                    match fs::read(&resolved) {
                        Ok(b) => b,
                        Err(e) => return err_result(format!("Could not read \"{path}\" for delete: {e}")),
                    }
                };
                let before = match String::from_utf8(before_bytes.clone()) {
                    Ok(s) => s,
                    Err(_) => return err_result(format!("\"{path}\" is not valid UTF-8 text.")),
                };
                planned.push(Planned::Delete {
                    path,
                    resolved,
                    before_bytes,
                    before,
                });
            }
            PatchOperation::Update { path, move_to, hunks } => {
                let resolved = match resolve_target_path(&path, workspace_root, allow_external) {
                    Ok(p) => p,
                    Err(e) => return err_result(e),
                };
                let dest_resolved = if let Some(ref dest) = move_to {
                    match resolve_target_path(dest, workspace_root, allow_external) {
                        Ok(p) => Some((dest.clone(), p)),
                        Err(e) => return err_result(e),
                    }
                } else {
                    None
                };
                let bytes = if let Some(staged) = staged_contents.get(&resolved) {
                    staged.clone()
                } else {
                    match fs::read(&resolved) {
                        Ok(b) => b,
                        Err(e) => return err_result(format!("Could not read \"{path}\": {e}")),
                    }
                };
                if is_binary_bytes(&bytes) {
                    return err_result(format!("\"{path}\" is binary and cannot be patched."));
                }
                let raw_content = match String::from_utf8(bytes.clone()) {
                    Ok(s) => s,
                    Err(_) => return err_result(format!("\"{path}\" is not valid UTF-8 text and cannot be patched.")),
                };
                let (before, after, final_content) = match prepare_patch_update(&raw_content, &hunks, &path) {
                    Ok(v) => v,
                    Err(e) => return err_result(e),
                };
                if let Some((_, ref dest_p)) = dest_resolved {
                    staged_contents.remove(&resolved);
                    staged_contents.insert(dest_p.clone(), final_content.as_bytes().to_vec());
                } else {
                    staged_contents.insert(resolved.clone(), final_content.as_bytes().to_vec());
                }
                planned.push(Planned::Update {
                    path,
                    resolved,
                    move_to: dest_resolved,
                    before_bytes: bytes,
                    before,
                    after,
                    final_content,
                });
            }
        }
    }

    enum RollbackEntry {
        RestoreFile { path: PathBuf, bytes: Vec<u8> },
        RemoveFile { path: PathBuf },
    }

    let rollback = |entries: Vec<RollbackEntry>| {
        for entry in entries.into_iter().rev() {
            match entry {
                RollbackEntry::RestoreFile { path, bytes } => {
                    let _ = atomic_write_bytes(&path, &bytes);
                }
                RollbackEntry::RemoveFile { path } => {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    };

    let mut rollback_log: Vec<RollbackEntry> = Vec::new();
    let mut applied: Vec<AppliedPatchFile> = Vec::new();
    for action in planned {
        match action {
            Planned::Add {
                path,
                resolved,
                before_bytes,
                before,
                after,
            } => {
                if let Err(e) = atomic_write_bytes(&resolved, after.as_bytes()) {
                    rollback(rollback_log);
                    return err_result(format!("Failed to write \"{path}\": {e}"));
                }
                match before_bytes {
                    Some(bytes) => rollback_log.push(RollbackEntry::RestoreFile {
                        path: resolved,
                        bytes,
                    }),
                    None => rollback_log.push(RollbackEntry::RemoveFile { path: resolved }),
                }
                let (additions, deletions) = count_line_diff(&before, &after);
                applied.push(AppliedPatchFile {
                    path,
                    previous_path: None,
                    kind: if before.is_empty() { "created" } else { "modified" }.to_string(),
                    additions,
                    deletions,
                });
            }
            Planned::Delete {
                path,
                resolved,
                before_bytes,
                before,
            } => {
                if let Err(e) = fs::remove_file(&resolved) {
                    rollback(rollback_log);
                    return err_result(format!("Failed to delete \"{path}\": {e}"));
                }
                rollback_log.push(RollbackEntry::RestoreFile {
                    path: resolved,
                    bytes: before_bytes,
                });
                let (additions, deletions) = count_line_diff(&before, "");
                applied.push(AppliedPatchFile {
                    path,
                    previous_path: None,
                    kind: "deleted".to_string(),
                    additions,
                    deletions,
                });
            }
            Planned::Update {
                path,
                resolved,
                move_to,
                before_bytes,
                before,
                after,
                final_content,
            } => {
                let (target_display, target_resolved, is_rename) = match move_to {
                    Some((dest_disp, dest_res)) if !is_same_path(&resolved, &dest_res) => {
                        (dest_disp, dest_res, true)
                    }
                    Some((dest_disp, dest_res)) => (dest_disp, dest_res, false),
                    None => (path.clone(), resolved.clone(), false),
                };
                if let Some(parent) = target_resolved.parent() {
                    if let Err(e) = fs::create_dir_all(parent) {
                        rollback(rollback_log);
                        return err_result(format!(
                            "Failed to create parent folders for \"{target_display}\": {e}"
                        ));
                    }
                }
                let dest_before_bytes = if is_rename && target_resolved.exists() {
                    match fs::read(&target_resolved) {
                        Ok(b) => Some(b),
                        Err(e) => {
                            rollback(rollback_log);
                            return err_result(format!(
                                "Failed to read destination \"{target_display}\": {e}"
                            ));
                        }
                    }
                } else {
                    None
                };
                if let Err(e) = atomic_write_bytes(&target_resolved, final_content.as_bytes()) {
                    rollback(rollback_log);
                    return err_result(format!("Failed to write \"{target_display}\": {e}"));
                }
                if is_rename {
                    match dest_before_bytes {
                        Some(b) => rollback_log.push(RollbackEntry::RestoreFile {
                            path: target_resolved,
                            bytes: b,
                        }),
                        None => rollback_log.push(RollbackEntry::RemoveFile {
                            path: target_resolved,
                        }),
                    }
                    if let Err(e) = fs::remove_file(&resolved) {
                        rollback(rollback_log);
                        return err_result(format!(
                            "Failed to remove old file \"{path}\" after rename: {e}"
                        ));
                    }
                    rollback_log.push(RollbackEntry::RestoreFile {
                        path: resolved,
                        bytes: before_bytes,
                    });
                } else {
                    rollback_log.push(RollbackEntry::RestoreFile {
                        path: target_resolved,
                        bytes: before_bytes,
                    });
                }
                let (additions, deletions) = count_line_diff(&before, &after);
                applied.push(AppliedPatchFile {
                    path: target_display,
                    previous_path: if is_rename { Some(path) } else { None },
                    kind: if is_rename { "renamed" } else { "modified" }.to_string(),
                    additions,
                    deletions,
                });
            }
        }
    }

    let lines = applied
        .iter()
        .map(|item| {
            let tag = match item.kind.as_str() {
                "created" => "A",
                "deleted" => "D",
                "renamed" => "R",
                _ => "M",
            };
            let label = match &item.previous_path {
                Some(prev) => format!("{prev} -> {}", item.path),
                None => item.path.clone(),
            };
            format!("{tag} {label} (+{} -{})", item.additions, item.deletions)
        })
        .collect::<Vec<_>>()
        .join("\n");
    let header = format!(
        "Applied patch across {} file{}:",
        applied.len(),
        if applied.len() == 1 { "" } else { "s" }
    );
    ToolExecutionResult {
        text: format!("{header}\n{lines}"),
        is_error: false,
        ui_summary: Some(header),
        ..Default::default()
    }
}

fn exec_manage_file(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("").trim();
    let target = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    if target.is_empty() {
        return err_result("manage_file requires a non-empty path.");
    }
    let resolved = match resolve_target_path(target, workspace_root, allow_external) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };

    match action {
        "mkdir" => match fs::create_dir_all(&resolved) {
            Ok(()) => ok_result(format!("Created directory: {}", resolved.display())),
            Err(e) => err_result(format!("manage_file mkdir failed: {e}")),
        },
        "delete" => {
            if let Some(root) = workspace_root {
                if is_same_path(&resolved, Path::new(root)) {
                    return err_result("Refusing to delete the workspace root folder itself.");
                }
            }
            // Auto mode reaches this without a prompt, so the destructive-target
            // guard has to live here — it was only enforced on the UI path.
            let app_data = std::env::var("APPDATA")
                .ok()
                .map(|p| PathBuf::from(p).join("com.aetheio.app"));
            if let Err(e) = crate::native_fs::assert_safe_delete_target(&resolved, app_data.as_deref())
            {
                return err_result(e);
            }
            let res = if resolved.is_dir() {
                fs::remove_dir_all(&resolved)
            } else {
                fs::remove_file(&resolved)
            };
            match res {
                Ok(()) => ok_result(format!("Deleted {target}")),
                Err(e) => err_result(format!("manage_file delete failed: {e}")),
            }
        }
        "move" => {
            let dest = args.get("destination").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dest.is_empty() {
                return err_result("manage_file action=\"move\" requires destination.");
            }
            let dest_resolved = match resolve_target_path(dest, workspace_root, allow_external) {
                Ok(p) => p,
                Err(e) => return err_result(e),
            };
            if let Some(parent) = dest_resolved.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    return err_result(format!("manage_file move failed to create parent folder: {e}"));
                }
            }
            match fs::rename(&resolved, &dest_resolved) {
                Ok(()) => ok_result(format!("Moved {target} -> {dest}")),
                Err(e) if resolved.is_file() && (e.raw_os_error() == Some(17) || e.raw_os_error() == Some(18)) => {
                    match fs::copy(&resolved, &dest_resolved).and_then(|_| fs::remove_file(&resolved)) {
                        Ok(()) => ok_result(format!("Moved {target} -> {dest}")),
                        Err(ce) => err_result(format!("manage_file move failed: {ce}")),
                    }
                }
                Err(e) => err_result(format!("manage_file move failed: {e}")),
            }
        }
        "copy" => {
            let dest = args.get("destination").and_then(|v| v.as_str()).unwrap_or("").trim();
            if dest.is_empty() {
                return err_result("manage_file action=\"copy\" requires destination.");
            }
            if resolved.is_dir() {
                return err_result("manage_file action=\"copy\" does not support directories; use run_command instead.");
            }
            let dest_resolved = match resolve_target_path(dest, workspace_root, allow_external) {
                Ok(p) => p,
                Err(e) => return err_result(e),
            };
            if let Some(parent) = dest_resolved.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    return err_result(format!("manage_file copy failed to create parent folder: {e}"));
                }
            }
            match fs::copy(&resolved, &dest_resolved) {
                Ok(_) => ok_result(format!("Copied {target} -> {dest}")),
                Err(e) => err_result(format!("manage_file copy failed: {e}")),
            }
        }
        _ => err_result(format!("Unknown action: {action}")),
    }
}

fn exec_list_dir(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let target = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    let include_hidden = args
        .get("include_hidden")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let resolved = match resolve_target_path(
        if target.is_empty() { "." } else { target },
        workspace_root,
        allow_external,
    ) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };

    let read_dir = match fs::read_dir(&resolved) {
        Ok(rd) => rd,
        Err(e) => return err_result(format!("list_dir failed: {e}")),
    };

    let mut entries: Vec<(bool, String, usize)> = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !include_hidden && name.starts_with('.') {
            continue;
        }
        let meta = entry.metadata().ok();
        let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
        let size = meta.as_ref().map(|m| m.len() as usize).unwrap_or(0);
        entries.push((is_dir, name, size));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    if entries.is_empty() {
        return ok_result(format!("{}\n(empty directory)", resolved.display()));
    }
    let total = entries.len();
    let lines = entries
        .into_iter()
        .take(300)
        .map(|(is_dir, name, size)| {
            if is_dir {
                format!("[dir]  {name}/")
            } else {
                format!("[file] {name} ({})", format_bytes(size))
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let tail = if total > 300 {
        format!("\n... ({} more entries)", total - 300)
    } else {
        String::new()
    };
    ok_result(format!("{}\n{lines}{tail}", resolved.display()))
}

fn is_default_excluded_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "node_modules" | "target" | "dist" | "build" | ".next" | "__pycache__" | ".venv" | "venv" | ".git"
    )
}

fn is_noisy_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "package-lock.json" | "yarn.lock" | "pnpm-lock.yaml" | "cargo.lock"
    ) || lower.ends_with(".min.js")
        || lower.ends_with(".min.css")
        || lower.ends_with(".map")
}

fn scope_targets_dotfile(scope: &str, include: Option<&str>) -> bool {
    scope.replace('\\', "/").split('/').any(|s| s.starts_with('.') && s != "." && s != "..")
        || include.is_some_and(|inc| inc.starts_with('.') || inc.contains("/."))
}

fn exec_search(
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
) -> ToolExecutionResult {
    let mode = args.get("mode").and_then(|v| v.as_str()).unwrap_or("content");
    let query = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
    if query.is_empty() {
        return err_result("search requires a non-empty query.");
    }
    let scope = args.get("path").and_then(|v| v.as_str()).unwrap_or("").trim();
    let base = match resolve_target_path(
        if scope.is_empty() { "." } else { scope },
        workspace_root,
        allow_external,
    ) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };
    let explicit_excluded = scope
        .replace('\\', "/")
        .split('/')
        .any(is_default_excluded_dir);
    let include_raw = args
        .get("include")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let hide_dotfiles = !scope_targets_dotfile(scope, include_raw);

    if mode == "files" {
        let max_results = args
            .get("max_results")
            .and_then(|v| v.as_u64())
            .unwrap_or(100)
            .clamp(1, 500) as usize;
        let glob = match Glob::new(query) {
            Ok(g) => g.compile_matcher(),
            Err(e) => return err_result(format!("Invalid glob pattern: {e}")),
        };
        let mut matches = Vec::new();
        let mut truncated = false;
        let walker = WalkBuilder::new(&base)
            .hidden(hide_dotfiles)
            .filter_entry(move |e| {
                if e.depth() == 0 || explicit_excluded {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                if e.file_type().is_some_and(|ft| ft.is_dir()) {
                    return !is_default_excluded_dir(&name);
                }
                true
            })
            .build();
        for entry in walker.flatten() {
            if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(&base)
                .unwrap_or(entry.path())
                .to_string_lossy()
                .replace('\\', "/");
            if glob.is_match(&rel) || glob.is_match(entry.file_name().to_string_lossy().as_ref()) {
                let size = entry.metadata().map(|m| m.len() as usize).unwrap_or(0);
                matches.push(format!("{rel} ({})", format_bytes(size)));
                if matches.len() >= max_results {
                    truncated = true;
                    break;
                }
            }
        }
        if matches.is_empty() {
            return ok_result(format!("No files matched \"{query}\" in {}.", base.display()));
        }
        let note = if truncated {
            "\n[truncated — narrow the query or path]"
        } else {
            ""
        };
        return ok_result(format!(
            "Found {} match(es) in {}:\n{}{note}",
            matches.len(),
            base.display(),
            matches.join("\n")
        ));
    }

    let max_matches = args
        .get("max_results")
        .and_then(|v| v.as_u64())
        .unwrap_or(80)
        .clamp(1, 300) as usize;
    let case_sensitive = args
        .get("case_sensitive")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let fixed_strings = args
        .get("fixed_strings")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let include_glob = match include_raw {
        Some(s) => match Glob::new(s) {
            Ok(g) => Some(g.compile_matcher()),
            Err(e) => return err_result(format!("Invalid include glob \"{s}\": {e}")),
        },
        None => None,
    };

    let pattern_str = if fixed_strings {
        regex::escape(query)
    } else {
        query.to_string()
    };
    let re = match RegexBuilder::new(&pattern_str)
        .case_insensitive(!case_sensitive)
        .build()
    {
        Ok(r) => r,
        Err(e) => return err_result(format!("Invalid search regex: {e}")),
    };

    let mut matches = Vec::new();
    let mut truncated = false;
    let skip_noisy = include_raw.is_none() && !explicit_excluded;
    let walker = WalkBuilder::new(&base)
        .hidden(hide_dotfiles)
        .filter_entry(move |e| {
            if e.depth() == 0 || explicit_excluded {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            if e.file_type().is_some_and(|ft| ft.is_dir()) {
                return !is_default_excluded_dir(&name);
            }
            if skip_noisy && is_noisy_file(&name) {
                return false;
            }
            true
        })
        .build();
    for entry in walker.flatten() {
        if !entry.file_type().is_some_and(|ft| ft.is_file()) {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(&base)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        if let Some(ref inc) = include_glob {
            let name = entry.file_name().to_string_lossy();
            if !inc.is_match(name.as_ref()) && !inc.is_match(rel.as_str()) {
                continue;
            }
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.len() > 2 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(entry.path()) else {
            continue;
        };
        if bytes.len() > 2 * 1024 * 1024 || is_binary_bytes(&bytes) {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else {
            continue;
        };
        for (idx, line) in text.lines().enumerate() {
            if let Some(m) = re.find(line) {
                matches.push(format!("{rel}:{}: {}", idx + 1, window_match_line(line, m.start(), m.end(), 240)));
                if matches.len() >= max_matches {
                    truncated = true;
                    break;
                }
            }
        }
        if truncated {
            break;
        }
    }

    if matches.is_empty() {
        return ok_result(format!("No matches for \"{query}\" in {}.", base.display()));
    }
    let note = if truncated {
        "\n[truncated — narrow the query, path, or include filter]"
    } else {
        ""
    };
    ok_result(format!(
        "{} match(es) in {}:\n{}{note}",
        matches.len(),
        base.display(),
        matches.join("\n")
    ))
}

fn window_match_line(line: &str, match_start_byte: usize, match_end_byte: usize, max_chars: usize) -> String {
    let total_chars = line.chars().count();
    if total_chars <= max_chars {
        return line.to_string();
    }
    let m_start = line[..match_start_byte.min(line.len())].chars().count();
    let m_end = line[..match_end_byte.min(line.len())].chars().count();
    let match_len = m_end.saturating_sub(m_start);
    let context = max_chars.saturating_sub(match_len) / 2;
    let mut start = m_start.saturating_sub(context);
    let end = (start + max_chars).min(total_chars);
    if end == total_chars {
        start = total_chars.saturating_sub(max_chars);
    }
    let snippet: String = line.chars().skip(start).take(end - start).collect();
    let prefix = if start > 0 { "…" } else { "" };
    let suffix = if end < total_chars { "…" } else { "" };
    format!("{prefix}{snippet}{suffix}")
}

async fn exec_run_command(
    app: Option<&AppHandle>,
    process_mgr: &ProcessManager,
    session_id: &str,
    args: &Value,
    workspace_root: Option<&str>,
    allow_external: bool,
    cancel: &CancellationToken,
) -> ToolExecutionResult {
    let command = args.get("command").and_then(|v| v.as_str()).unwrap_or("").trim();
    if command.is_empty() {
        return err_result("run_command requires a non-empty command.");
    }
    let cwd_arg = args.get("cwd").and_then(|v| v.as_str()).unwrap_or("").trim();
    let cwd = match resolve_target_path(
        if cwd_arg.is_empty() { "." } else { cwd_arg },
        workspace_root,
        allow_external,
    ) {
        Ok(p) => p,
        Err(e) => return err_result(e),
    };
    match tokio::fs::metadata(&cwd).await {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return err_result(format!("Working directory is not a folder: {}", cwd.display())),
        Err(_) => return err_result(format!("Working directory does not exist: {}", cwd.display())),
    }

    let background = args.get("background").and_then(|v| v.as_bool()).unwrap_or(false);
    let shell_info = crate::native_exec::detect_shell_async().await;
    let (executable, shell_args, temp_script) =
        match crate::native_exec::build_shell_spawn_args(command, &shell_info) {
            Ok(v) => v,
            Err(e) => return err_result(e),
        };

    let mut cmd = Command::new(&executable);
    cmd.args(&shell_args);
    crate::native_exec::apply_command_env(&mut cmd, app);

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    cmd.current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if background {
        cmd.stdin(Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return err_result(format!("Failed to start background command: {e}")),
        };
        let pid = child.id();
        let process_id = format!("proc_{}", &Uuid::new_v4().to_string()[..8]);
        let output_buf = Arc::new(Mutex::new(String::new()));
        let dropped_bytes = Arc::new(AtomicUsize::new(0));
        let exit_code_buf = Arc::new(Mutex::new(None));
        let stdin = child.stdin.take();

        let stdout_task = child
            .stdout
            .take()
            .map(|s| spawn_output_reader(s, Arc::clone(&output_buf), Arc::clone(&dropped_bytes)));
        let stderr_task = child
            .stderr
            .take()
            .map(|s| spawn_output_reader(s, Arc::clone(&output_buf), Arc::clone(&dropped_bytes)));

        let (kill_tx, mut kill_rx) = oneshot::channel::<()>();
        let exit_wait = Arc::clone(&exit_code_buf);
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let stdin_wait = Arc::clone(&stdin_arc);
        tokio::spawn(async move {
            let _temp_script = temp_script;
            let status = tokio::select! {
                res = child.wait() => res.ok(),
                _ = &mut kill_rx => {
                    let _ = child.kill().await;
                    tokio::time::timeout(Duration::from_millis(500), child.wait())
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                }
            };
            if let Some(t) = stdout_task {
                let abort_handle = t.abort_handle();
                if tokio::time::timeout(Duration::from_millis(500), t).await.is_err() {
                    abort_handle.abort();
                }
            }
            if let Some(t) = stderr_task {
                let abort_handle = t.abort_handle();
                if tokio::time::timeout(Duration::from_millis(500), t).await.is_err() {
                    abort_handle.abort();
                }
            }
            if let Ok(mut g) =
                tokio::time::timeout(Duration::from_millis(200), stdin_wait.lock()).await
            {
                *g = None;
            }
            *exit_wait.lock().await = Some(
                status
                    .map(crate::native_exec::exit_status_code)
                    .unwrap_or(-1),
            );
        });

        let kill_tx_arc = Arc::new(Mutex::new(Some(kill_tx)));
        if let Err(e) = process_mgr
            .insert_with_eviction(
                process_id.clone(),
                BackgroundProcess {
                    id: process_id.clone(),
                    session_id: session_id.to_string(),
                    command: command.to_string(),
                    cwd: cwd.display().to_string(),
                    pid,
                    started_at: Instant::now(),
                    output: Arc::clone(&output_buf),
                    dropped_bytes: Arc::clone(&dropped_bytes),
                    exit_code: Arc::clone(&exit_code_buf),
                    kill_tx: Arc::clone(&kill_tx_arc),
                    stdin_tx: stdin_arc,
                },
            )
            .await
        {
            kill_process_tree(pid, &kill_tx_arc).await;
            return err_result(e);
        }

        let wait_ms = args
            .get("wait_ms")
            .and_then(|v| v.as_u64())
            .unwrap_or(1_000)
            .clamp(100, 5_000);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
            _ = cancel.cancelled() => {}
        }

        let exit = *exit_code_buf.lock().await;
        let raw_out = output_buf.lock().await.clone();
        let clean_out = crate::native_exec::strip_cli_xml(&raw_out);
        let clean_out = collapse_carriage_returns(&clean_out).trim_end().to_string();
        let urls = crate::native_exec::extract_localhost_urls(&clean_out);
        let status_label = match exit {
            Some(c) => format!("exited ({c})"),
            None => "running".to_string(),
        };
        let mut msg = format!(
            "Started background process {process_id} (pid {}, status: {status_label}) in {}.",
            pid.map(|p| p.to_string()).unwrap_or_else(|| "n/a".to_string()),
            cwd.display()
        );
        if !urls.is_empty() {
            msg.push_str(&format!("\nDetected URLs: {}", urls.join(", ")));
        }
        if !clean_out.is_empty() {
            let tail = crate::native_exec::truncate_head_tail(&clean_out, 4_000).0;
            msg.push_str(&format!("\n\nInitial output:\n{tail}"));
        }

        return ToolExecutionResult {
            text: msg,
            is_error: false,
            ui_summary: Some(format!("Started process {process_id} ({status_label})")),
            ..Default::default()
        };
    }

    let timeout_ms = args
        .get("timeout_ms")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS)
        .clamp(1_000, MAX_COMMAND_TIMEOUT_MS);

    let _temp_script = temp_script;
    cmd.stdin(Stdio::null()).kill_on_drop(true);
    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return err_result(format!("Command failed: {e}")),
    };
    let child_pid = child.id();
    let stdout_buf = Arc::new(Mutex::new(String::new()));
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    let stdout_dropped = Arc::new(AtomicUsize::new(0));
    let stderr_dropped = Arc::new(AtomicUsize::new(0));
    let stdout_task = child
        .stdout
        .take()
        .map(|s| spawn_output_reader(s, Arc::clone(&stdout_buf), Arc::clone(&stdout_dropped)));
    let stderr_task = child
        .stderr
        .take()
        .map(|s| spawn_output_reader(s, Arc::clone(&stderr_buf), Arc::clone(&stderr_dropped)));

    let (timed_out, status_res) = tokio::select! {
        _ = cancel.cancelled() => {
            crate::native_exec::kill_process_tree(child_pid).await;
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            if let Some(t) = stdout_task {
                t.abort();
            }
            if let Some(t) = stderr_task {
                t.abort();
            }
            return err_result("Command was cancelled.");
        }
        res = tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()) => {
            match res {
                Ok(r) => (false, r),
                Err(_) => {
                    crate::native_exec::kill_process_tree(child_pid).await;
                    let _ = child.kill().await;
                    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
                    (true, Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out")))
                }
            }
        }
    };

    if let Some(t) = stdout_task {
        let abort_handle = t.abort_handle();
        if tokio::time::timeout(Duration::from_millis(500), t).await.is_err() {
            abort_handle.abort();
        }
    }
    if let Some(t) = stderr_task {
        let abort_handle = t.abort_handle();
        if tokio::time::timeout(Duration::from_millis(500), t).await.is_err() {
            abort_handle.abort();
        }
    }

    let total_dropped = stdout_dropped.load(Ordering::Relaxed) + stderr_dropped.load(Ordering::Relaxed);
    let duration_s = started.elapsed().as_secs_f64();
    let out_str = stdout_buf.lock().await.clone();
    let err_str = stderr_buf.lock().await.clone();
    match status_res {
        Ok(status) => {
            let code = crate::native_exec::exit_status_code(status);
            format_command_output(code, false, duration_s, &cwd, &out_str, &err_str, total_dropped)
        }
        Err(_) if timed_out => {
            format_command_output(-1, true, duration_s, &cwd, &out_str, &err_str, total_dropped)
        }
        Err(e) => err_result(format!("Command failed: {e}")),
    }
}

async fn exec_manage_process(
    process_mgr: &ProcessManager,
    session_id: &str,
    args: &Value,
) -> ToolExecutionResult {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let mut procs = process_mgr.processes.lock().await;

    if action == "list" {
        let items: Vec<(String, Arc<Mutex<Option<i32>>>, Option<u32>, String, String)> = procs
            .values()
            .filter(|p| p.session_id == session_id)
            .map(|p| {
                (
                    p.id.clone(),
                    Arc::clone(&p.exit_code),
                    p.pid,
                    p.cwd.clone(),
                    p.command.clone(),
                )
            })
            .collect();
        drop(procs);

        let mut lines = Vec::new();
        for (id, exit_code, pid, cwd, command) in items {
            let exit = *exit_code.lock().await;
            let status = if exit.is_some() { "exited" } else { "running" };
            lines.push(format!(
                "{id} [{}{}] pid={} cwd={cwd} cmd={command}",
                status,
                exit.map(|c| format!(" exit={c}")).unwrap_or_default(),
                pid.map(|v| v.to_string()).unwrap_or_else(|| "-".to_string()),
            ));
        }
        if lines.is_empty() {
            return ok_result("No background processes in this chat.");
        }
        return ok_result(lines.join("\n"));
    }

    let pid = args
        .get("process_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if pid.is_empty() {
        return err_result(format!("manage_process action=\"{action}\" requires process_id."));
    }
    let Some(proc) = procs.get_mut(pid) else {
        return err_result(format!("Process {pid} was not found."));
    };
    if proc.session_id != session_id {
        return err_result(format!("Process {pid} was not found in this chat."));
    }

    match action.as_str() {
        "output" => {
            let tail_chars = args
                .get("tail_chars")
                .and_then(|v| v.as_u64())
                .unwrap_or(12_000)
                .clamp(1, MAX_EXEC_TOOL_OUTPUT_CHARS as u64) as usize;
            let id = proc.id.clone();
            let exit_arc = Arc::clone(&proc.exit_code);
            let out_arc = Arc::clone(&proc.output);
            let dropped = proc.dropped_bytes.load(Ordering::Relaxed);
            drop(procs);

            let exit = *exit_arc.lock().await;
            let status = if exit.is_some() { "exited" } else { "running" };
            let out_guard = out_arc.lock().await;
            let stripped = collapse_carriage_returns(&crate::native_exec::strip_cli_xml(&out_guard));
            let (tail, _) = truncate_exec_output(&stripped, tail_chars, MAX_EXEC_TOOL_OUTPUT_LINES);
            let dropped_note = if dropped > 0 {
                format!("…[truncated {dropped} earlier output bytes]\n")
            } else {
                String::new()
            };
            ok_result(format!(
                "{id} [{}{}]\n\n{dropped_note}{}",
                status,
                exit.map(|c| format!(" exit={c}")).unwrap_or_default(),
                if tail.is_empty() { "(no output yet)" } else { &tail }
            ))
        }
        "send_input" => {
            let input = args.get("input").and_then(|v| v.as_str()).unwrap_or("");
            let stdin_arc = Arc::clone(&proc.stdin_tx);
            drop(procs);
            let mut stdin_guard = stdin_arc.lock().await;
            if let Some(ref mut stdin) = *stdin_guard {
                match tokio::time::timeout(Duration::from_secs(5), async {
                    stdin.write_all(input.as_bytes()).await?;
                    stdin.flush().await
                })
                .await
                {
                    Ok(Ok(())) => ok_result(format!("Sent input to {pid}.")),
                    Ok(Err(e)) => err_result(format!("Failed to write stdin: {e}")),
                    Err(_) => err_result(format!("Timed out writing stdin to {pid}.")),
                }
            } else {
                err_result(format!("Process {pid} stdin is closed."))
            }
        }
        "stop" => {
            let proc_pid = proc.pid;
            let kill_tx = Arc::clone(&proc.kill_tx);
            let stdin_arc = Arc::clone(&proc.stdin_tx);
            let exit_arc = Arc::clone(&proc.exit_code);
            drop(procs);
            if exit_arc.lock().await.is_some() {
                return ok_result(format!("Process {pid} already exited."));
            }
            kill_process_tree(proc_pid, &kill_tx).await;
            if let Ok(mut g) =
                tokio::time::timeout(Duration::from_millis(200), stdin_arc.lock()).await
            {
                *g = None;
            }
            ok_result(format!("Stopped process {pid}."))
        }
        _ => err_result(format!("Unknown action: {action}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_tool_call_maps_aliases_and_strips_workspace_uri() {
        let (name, args) = normalize_tool_call(
            "functions.read",
            &json!({ "file_path": "workspace://src/main.rs", "offset": 10 }),
            None,
        );
        assert_eq!(name, "read_file");
        assert_eq!(args.get("path").and_then(|v| v.as_str()), Some("src/main.rs"));
        assert_eq!(args.get("start_line").and_then(|v| v.as_u64()), Some(10));
    }

    #[test]
    fn normalize_tool_call_flags_truncated_json() {
        let (name, args) = normalize_tool_call("write_file", &json!({}), Some("{\"path\":\"a.txt\",\"content\":\"unterminated"));
        assert_eq!(name, "write_file");
        assert!(args.get(TOOL_PAYLOAD_ERROR_KEY).is_some());
    }

    #[test]
    fn read_write_edit_in_temp_workspace() {
        let dir = std::env::temp_dir().join(format!("aetheio_tools_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let write_res = exec_write_file(
            &json!({ "path": "hello.txt", "content": "alpha\nbeta\ngamma\n" }),
            Some(&root),
            false,
        );
        assert!(!write_res.is_error);

        let edit_res = exec_edit_file(
            &json!({ "path": "hello.txt", "old_text": "beta", "new_text": "BETA" }),
            Some(&root),
            false,
        );
        assert!(!edit_res.is_error);

        let read_res = exec_read_file(
            &json!({ "path": "hello.txt" }),
            Some(&root),
            false,
            None,
        );
        assert!(!read_res.is_error);
        assert!(read_res.text.contains("2: BETA"));

        // Path traversal is blocked when allow_external is false
        let ext_res = exec_read_file(
            &json!({ "path": "../../secret.txt" }),
            Some(&root),
            false,
            None,
        );
        assert!(ext_res.is_error);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalize_tool_call_normalizes_edit_items_and_cwd_uri() {
        let (_, edit_args) = normalize_tool_call(
            "edit_file",
            &json!({
                "path": "a.rs",
                "edits": [
                    { "oldText": "foo", "newText": "bar", "replaceAll": true },
                    { "old_string": "x", "new_string": "y" }
                ]
            }),
            None,
        );
        let edits = edit_args["edits"].as_array().unwrap();
        assert_eq!(edits[0]["old_text"], "foo");
        assert_eq!(edits[0]["new_text"], "bar");
        assert_eq!(edits[0]["replace_all"], true);
        assert_eq!(edits[1]["old_text"], "x");
        assert_eq!(edits[1]["new_text"], "y");

        let (_, cmd_args) = normalize_tool_call(
            "run_command",
            &json!({ "command": "ls", "cwd": "workspace:///src" }),
            None,
        );
        assert_eq!(cmd_args["cwd"], "src");
    }

    #[test]
    fn read_file_skips_utf8_check_after_requested_end_and_search_windows_match() {
        let dir = std::env::temp_dir().join(format!("aetheio_window_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let mut bytes = b"line1\nline2\nline3\n".to_vec();
        bytes.extend_from_slice(&[0xff, 0xfe, b'\n']);
        fs::write(dir.join("mixed.txt"), &bytes).unwrap();
        let read_res = exec_read_file(
            &json!({ "path": "mixed.txt", "start_line": 1, "end_line": 2 }),
            Some(&root),
            false,
            None,
        );
        assert!(!read_res.is_error);
        assert!(read_res.text.contains("1: line1"));
        assert!(read_res.text.contains("2: line2"));

        let long_line = format!("{}NEEDLE_HERE{}", "a".repeat(300), "b".repeat(100));
        fs::write(dir.join("long.txt"), &long_line).unwrap();
        let search_res = exec_search(
            &json!({ "mode": "content", "query": "NEEDLE_HERE" }),
            Some(&root),
            false,
        );
        assert!(!search_res.is_error);
        assert!(search_res.text.contains("NEEDLE_HERE"));

        // Self-move via ./ prefix must not delete the file.
        let patch = "*** Begin Patch\n*** Update File: long.txt\n*** Move to: ./long.txt\n@@\n*** End Patch";
        let patch_res = exec_apply_patch(&json!({ "patch": patch }), Some(&root), false);
        assert!(!patch_res.is_error);
        assert!(dir.join("long.txt").exists());

        // Search excludes node_modules and lockfiles by default, allows dot-dir when targeted.
        fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        fs::write(dir.join("node_modules/pkg/index.js"), "FIND_ME_SECRET").unwrap();
        fs::write(dir.join("package-lock.json"), "FIND_ME_SECRET").unwrap();
        fs::create_dir_all(dir.join(".github/workflows")).unwrap();
        fs::write(dir.join(".github/workflows/ci.yml"), "FIND_ME_CI").unwrap();
        let nm_res = exec_search(&json!({ "mode": "content", "query": "FIND_ME_SECRET" }), Some(&root), false);
        assert!(nm_res.text.contains("No matches"));
        let gh_res = exec_search(&json!({ "mode": "content", "query": "FIND_ME_CI", "path": ".github" }), Some(&root), false);
        assert!(gh_res.text.contains("ci.yml"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn utf8_decoder_handles_split_codepoints_and_char_boundary_cap() {
        let mut decoder = crate::native_exec::Utf8StreamDecoder::default();
        let mut out = String::new();
        let emoji = "🚀".as_bytes(); // 4 bytes
        assert!(decoder.push(&emoji[..2]).is_empty());
        let piece = decoder.push(&emoji[2..]);
        assert_eq!(piece, "🚀");
        crate::native_exec::append_and_cap_buffer(&mut out, &piece, 10, 5);
        assert_eq!(out, "🚀");

        crate::native_exec::append_and_cap_buffer(&mut out, "🚀🚀🚀", 10, 5);
        assert!(out.len() <= 10);
        assert!(out.is_char_boundary(out.len()));
    }

    #[test]
    fn delete_workspace_root_with_trailing_slash_is_blocked() {
        let dir = std::env::temp_dir().join(format!("aetheio_root_guard_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root_with_slash = format!("{}\\", dir.display());
        let res = exec_manage_file(
            &json!({ "action": "delete", "path": "." }),
            Some(&root_with_slash),
            false,
        );
        assert!(res.is_error);
        assert!(res.text.contains("workspace root"));
        assert!(dir.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_target_path_rejects_null_bytes() {
        assert!(resolve_target_path("bad\0path.txt", Some("."), false).is_err());
    }

    #[test]
    fn resolve_target_path_rejects_drive_relative_root_relative_and_invalid_utf8() {
        let dir = std::env::temp_dir().join(format!("aetheio_c1_a2_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        // C1: drive-relative and RootDir-without-Prefix rejected when !allow_external
        assert!(resolve_target_path("D:foo.txt", Some(&root), false).is_err());
        assert!(resolve_target_path(r"\Windows\System32", Some(&root), false).is_err());

        // A1: multi-byte UTF-8 near 12-byte boundary does not panic
        assert!(resolve_target_path("€€€€€€€€.txt", Some(&root), false).is_ok());

        // A8: invalid UTF-8 file returns error instead of lossy replacement
        let bad_utf8 = dir.join("bad.bin");
        fs::write(&bad_utf8, &[0xff, 0xfe, 0x61]).unwrap();
        let read_bad = exec_read_file(&json!({ "path": "bad.bin" }), Some(&root), false, None);
        assert!(read_bad.is_error);

        // M-RA12: sequential Update ops for same path accumulate in memory
        let seq_file = dir.join("seq.txt");
        fs::write(&seq_file, "one\ntwo\nthree\n").unwrap();
        let patch = "*** Begin Patch\n*** Update File: seq.txt\n@@\n-one\n+ONE\n*** Update File: seq.txt\n@@\n-three\n+THREE\n*** End Patch";
        let patch_res = exec_apply_patch(&json!({ "patch": patch }), Some(&root), false);
        assert!(!patch_res.is_error);
        assert_eq!(fs::read_to_string(&seq_file).unwrap(), "ONE\ntwo\nTHREE\n");

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn resolve_target_path_rejects_junction_escape_when_not_external() {
        let base = std::env::temp_dir().join(format!("aetheio_junction_{}", Uuid::new_v4()));
        let ws = base.join("ws");
        let outside = base.join("outside");
        fs::create_dir_all(&ws).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "secret").unwrap();

        let link = ws.join("escape_link");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .status();
        if status.is_ok_and(|s| s.success()) {
            let root = ws.to_string_lossy().into_owned();
            assert!(resolve_target_path("escape_link/secret.txt", Some(&root), false).is_err());
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn collapse_carriage_returns_preserves_crlf_and_handles_standalone_cr() {
        assert_eq!(collapse_carriage_returns("hello\r\nworld\r\n"), "hello\nworld\n");
        assert_eq!(collapse_carriage_returns("10%\r50%\r100%\r\nnext\r\n"), "100%\nnext\n");
        assert_eq!(collapse_carriage_returns("trailing\r"), "trailing");
        assert_eq!(collapse_carriage_returns("a\nb\n"), "a\nb\n");
    }

    #[test]
    fn read_file_decodes_utf16_bom_and_rejects_binary_utf16() {
        let dir = std::env::temp_dir().join(format!("aetheio_utf16_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        let text = "first line\r\nsecond line\r\n";
        let mut le = vec![0xFFu8, 0xFEu8];
        le.extend(text.encode_utf16().flat_map(|u| u.to_le_bytes()));
        fs::write(dir.join("le.txt"), &le).unwrap();
        let res_le = exec_read_file(&json!({ "path": "le.txt" }), Some(&root), false, None);
        assert!(!res_le.is_error);
        assert!(res_le.text.contains("1: first line"));
        assert!(res_le.text.contains("2: second line"));
        assert!(res_le.text.contains("[Lines 1-2 of 2]"));

        let mut be = vec![0xFEu8, 0xFFu8];
        be.extend(text.encode_utf16().flat_map(|u| u.to_be_bytes()));
        fs::write(dir.join("be.txt"), &be).unwrap();
        let res_be = exec_read_file(&json!({ "path": "be.txt" }), Some(&root), false, None);
        assert!(!res_be.is_error);
        assert!(res_be.text.contains("1: first line"));
        assert!(res_be.text.contains("2: second line"));

        // UTF-16LE header followed by NUL code units is still rejected as binary.
        fs::write(dir.join("bin16.dat"), &[0xFF, 0xFE, 0x00, 0x00, 0x00, 0x00]).unwrap();
        let res_bin = exec_read_file(&json!({ "path": "bin16.dat" }), Some(&root), false, None);
        assert!(res_bin.is_error);
        assert!(res_bin.text.contains("binary"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn format_command_output_separates_stderr_and_preserves_timeout_output() {
        let cwd = Path::new(".");
        let ok = format_command_output(0, false, 0.2, cwd, "out1\r\nout2\r\n", "", 0);
        assert!(!ok.is_error);
        assert!(ok.text.contains("out1\nout2"));
        assert!(!ok.text.contains("[stderr]"));

        let timed = format_command_output(
            -1,
            true,
            5.0,
            cwd,
            "partial out\r\n",
            "partial err\r\n",
            0,
        );
        assert!(timed.is_error);
        assert!(timed.text.contains("timed out"));
        assert!(timed.text.contains("partial out"));
        assert!(timed.text.contains("[stderr]\npartial err"));

        let err_only = format_command_output(1, false, 0.1, cwd, "", "boom\r\n", 0);
        assert!(err_only.is_error);
        assert!(err_only.text.contains("[stderr]\nboom"));
    }

    #[test]
    fn truncate_exec_output_caps_lines_and_chars() {
        let many_lines = (1..=5_000)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let (capped, truncated) = truncate_exec_output(&many_lines, MAX_EXEC_TOOL_OUTPUT_CHARS, MAX_EXEC_TOOL_OUTPUT_LINES);
        assert!(truncated);
        assert!(capped.contains("line 1"));
        assert!(capped.contains("line 5000"));
        assert!(capped.contains("4500 lines omitted"));
        assert!(!capped.contains("\nline 2500\n"));

        let long_single = "x".repeat(50_000);
        let (char_capped, char_trunc) = truncate_exec_output(&long_single, MAX_EXEC_TOOL_OUTPUT_CHARS, MAX_EXEC_TOOL_OUTPUT_LINES);
        assert!(char_trunc);
        let expected_omitted = format!("{} characters omitted", 50_000 - MAX_EXEC_TOOL_OUTPUT_CHARS);
        assert!(char_capped.contains(&expected_omitted));
    }

    #[test]
    fn bom_and_crlf_preserved_across_read_write_edit_patch() {
        let dir = std::env::temp_dir().join(format!("aetheio_bom_crlf_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();

        // Seed file with UTF-8 BOM + CRLF.
        let path = dir.join("win.txt");
        fs::write(&path, b"\xEF\xBB\xBFfirst\r\nsecond\r\n").unwrap();

        // read_file strips UTF-8 BOM from line 1.
        let read_res = exec_read_file(&json!({ "path": "win.txt" }), Some(&root), false, None);
        assert!(!read_res.is_error);
        assert!(read_res.text.contains("1: first"));
        assert!(!read_res.text.contains('\u{FEFF}'));

        // edit_file matches line 1 without BOM and preserves BOM + CRLF.
        let edit_res = exec_edit_file(
            &json!({ "path": "win.txt", "old_text": "first", "new_text": "FIRST" }),
            Some(&root),
            false,
        );
        assert!(!edit_res.is_error);
        assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFFIRST\r\nsecond\r\n");

        // apply_patch updates line 1 without BOM and preserves BOM + CRLF.
        let patch = "*** Begin Patch\n*** Update File: win.txt\n@@\n-FIRST\n+ONE\n*** End Patch";
        let patch_res = exec_apply_patch(&json!({ "patch": patch }), Some(&root), false);
        assert!(!patch_res.is_error);
        assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFONE\r\nsecond\r\n");

        // write_file overwrite with LF preserves existing BOM + CRLF.
        let write_res = exec_write_file(
            &json!({ "path": "win.txt", "content": "alpha\nbeta\n" }),
            Some(&root),
            false,
        );
        assert!(!write_res.is_error);
        assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFalpha\r\nbeta\r\n");

        // write_file append with LF preserves existing CRLF.
        let append_res = exec_write_file(
            &json!({ "path": "win.txt", "content": "gamma\n", "append": true }),
            Some(&root),
            false,
        );
        assert!(!append_res.is_error);
        assert_eq!(fs::read(&path).unwrap(), b"\xEF\xBB\xBFalpha\r\nbeta\r\ngamma\r\n");

        // New file defaults to LF without BOM.
        let new_res = exec_write_file(
            &json!({ "path": "new.txt", "content": "a\nb\n" }),
            Some(&root),
            false,
        );
        assert!(!new_res.is_error);
        assert_eq!(fs::read(dir.join("new.txt")).unwrap(), b"a\nb\n");

        let _ = fs::remove_dir_all(&dir);
    }
}
