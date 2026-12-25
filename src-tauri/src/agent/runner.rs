use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, Mutex, Notify};
use tokio_util::sync::CancellationToken;

use super::browser::BrowserManager;
use super::checkpoints::CheckpointManager;
use super::doctor::run_doctor_checks;
use super::guard::{is_mutating_tool, is_workspace_tool, GuardPreCheck, ToolGuard};
use super::mcp::McpManager;
use super::memory::{execute_memory_search, format_project_notes_block, index_turn};
use super::permission::{PermissionCheckRequest, PermissionCheckResult, PermissionGate};
use super::prompt::layers::ProjectMemorySource;
use super::prompt::{
    build_turn_git_status, deduplicate_loaded_context, prepare_compaction_transcript,
    PromptComposer, PromptContext, PromptMcpServer,
};
use super::provider::{
    complete_simple_text, stream_completion, ProviderStreamEvent, StreamCompletionParams,
};
use super::storage::SessionStorage;
use super::subagent::{run_delegated_tasks, DelegateTaskContext};
use super::tools::{
    execute_native_tool, native_tool_definitions, normalize_tool_call, ExecuteToolRequest,
    ProcessManager, ToolBridge,
};
use super::types::{
    AgentMessage, ByokRoute, ChatMessageInput, ContentPart, ContextUsageEvent, PermissionMode,
    PiTurnChunk, PiTurnInput, ReasoningLevel, TokenUsage, ToolDefinition, TurnChunkEvent,
    TurnDoneEvent,
};

const ADMISSION_GRACE_MS: u64 = 2_500;
const AUTO_COMPACT_RATIO: f64 = 0.82;
const AUTO_COMPACT_MIN_MESSAGES: usize = 8;
const AUTO_COMPACT_KEEP_RECENT: usize = 6;
const ACTIVE_TURN_MESSAGE: &str =
    "This chat already has an active Agent turn. Stop it or wait before starting another.";

const RECOVERY_INSTRUCTION: &str = "Your previous step ended without a written answer. Check the original request against the work above. If required work or verification is unfinished and feasible, complete it using tools; do not repeat completed work. Then write the answer with the deliverables, observed checks, and any concrete blocker. Do not claim unfinished work is complete.";

struct ActiveTurnSlot {
    turn_id: String,
    cancel: CancellationToken,
    notify: Arc<Notify>,
}

#[derive(Default)]
struct CoordState {
    active: HashMap<String, ActiveTurnSlot>,
    pending: HashMap<String, Vec<(u64, String, CancellationToken)>>,
    steering: HashMap<String, Vec<String>>,
    next_id: u64,
}

pub struct TurnCoordinator {
    state: Arc<Mutex<CoordState>>,
}

impl Default for TurnCoordinator {
    fn default() -> Self {
        Self::new()
    }
}

impl TurnCoordinator {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(CoordState::default())),
        }
    }

    pub async fn register_pending(
        &self,
        session_id: &str,
        turn_id: &str,
        cancel: CancellationToken,
    ) -> u64 {
        let key = session_id.trim().to_string();
        let mut guard = self.state.lock().await;
        guard.next_id = guard.next_id.wrapping_add(1);
        let id = guard.next_id;
        guard
            .pending
            .entry(key)
            .or_default()
            .push((id, turn_id.to_string(), cancel));
        id
    }

    pub async fn unregister_pending(&self, session_id: &str, id: u64) {
        let key = session_id.trim();
        let mut guard = self.state.lock().await;
        if let Some(list) = guard.pending.get_mut(key) {
            list.retain(|(entry_id, _, _)| *entry_id != id);
            if list.is_empty() {
                guard.pending.remove(key);
            }
        }
    }

    pub async fn enqueue_steer(&self, session_id: &str, text: String) -> bool {
        let key = session_id.trim();
        let trimmed = text.trim();
        if key.is_empty() || trimmed.is_empty() {
            return false;
        }
        let mut guard = self.state.lock().await;
        let has_pending = guard
            .pending
            .get(key)
            .is_some_and(|list| list.iter().any(|(_, _, t)| !t.is_cancelled()));
        if !guard.active.contains_key(key) && !has_pending {
            return false;
        }
        guard
            .steering
            .entry(key.to_string())
            .or_default()
            .push(trimmed.to_string());
        true
    }

    pub async fn drain_steer(&self, session_id: &str) -> Vec<String> {
        let key = session_id.trim();
        let mut guard = self.state.lock().await;
        guard.steering.remove(key).unwrap_or_default()
    }

    pub async fn has_steer(&self, session_id: &str) -> bool {
        let key = session_id.trim();
        let guard = self.state.lock().await;
        guard
            .steering
            .get(key)
            .is_some_and(|items| !items.is_empty())
    }

    pub async fn abort_session(&self, session_id: &str) -> bool {
        let key = session_id.trim();
        let guard = self.state.lock().await;
        let mut cancelled = false;
        if let Some(slot) = guard.active.get(key) {
            slot.cancel.cancel();
            cancelled = true;
        }
        if let Some(list) = guard.pending.get(key) {
            for (_, _, token) in list {
                token.cancel();
                cancelled = true;
            }
        }
        cancelled
    }

    pub async fn abort_turn(&self, session_id: &str, turn_id: Option<&str>) -> bool {
        let Some(tid) = turn_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return self.abort_session(session_id).await;
        };
        let key = session_id.trim();
        let guard = self.state.lock().await;
        let mut cancelled = false;
        if let Some(slot) = guard.active.get(key) {
            if slot.turn_id == tid {
                slot.cancel.cancel();
                cancelled = true;
            }
        }
        if let Some(list) = guard.pending.get(key) {
            for (_, entry_tid, token) in list {
                if entry_tid == tid {
                    token.cancel();
                    cancelled = true;
                }
            }
        }
        cancelled
    }

    pub async fn abort_all(&self) {
        let guard = self.state.lock().await;
        for slot in guard.active.values() {
            slot.cancel.cancel();
        }
        for list in guard.pending.values() {
            for (_, _, token) in list {
                token.cancel();
            }
        }
    }

    pub async fn abort_and_wait(&self, session_id: &str, timeout_ms: u64) {
        let key = session_id.trim().to_string();
        self.abort_session(&key).await;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let guard = self.state.lock().await;
            let Some(notify) = guard.active.get(&key).map(|s| Arc::clone(&s.notify)) else {
                return;
            };
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            drop(guard);
            let now = tokio::time::Instant::now();
            if now >= deadline {
                return;
            }
            if tokio::time::timeout(deadline - now, &mut notified).await.is_err() {
                return;
            }
        }
    }

    pub async fn try_admit_compaction(
        &self,
        session_id: &str,
        cancel: CancellationToken,
    ) -> Result<TurnLease, String> {
        let key = session_id.trim().to_string();
        let mut guard = self.state.lock().await;
        let has_pending = guard
            .pending
            .get(&key)
            .is_some_and(|list| list.iter().any(|(_, _, t)| !t.is_cancelled()));
        if guard.active.contains_key(&key) || has_pending {
            return Err(
                "Cannot compact while an Agent turn is active for this session.".to_string(),
            );
        }
        let notify = Arc::new(Notify::new());
        guard.active.insert(
            key.clone(),
            ActiveTurnSlot {
                turn_id: "compaction".to_string(),
                cancel,
                notify: Arc::clone(&notify),
            },
        );
        Ok(TurnLease {
            session_id: key,
            state: Arc::clone(&self.state),
            notify,
            released: false,
        })
    }

    pub async fn admit_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        cancel: CancellationToken,
        grace_ms: u64,
    ) -> Result<TurnLease, String> {
        let key = session_id.trim().to_string();
        if cancel.is_cancelled() {
            return Err("The agent run was stopped.".to_string());
        }

        let mut guard = self.state.lock().await;
        if let Some(notify) = guard.active.get(&key).map(|s| Arc::clone(&s.notify)) {
            let notified = notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            drop(guard);

            tokio::select! {
                _ = cancel.cancelled() => {
                    return Err("The agent run was stopped.".to_string());
                }
                _ = tokio::time::timeout(Duration::from_millis(grace_ms), &mut notified) => {}
            }
            if cancel.is_cancelled() {
                return Err("The agent run was stopped.".to_string());
            }
            guard = self.state.lock().await;
        }

        if guard.active.contains_key(&key) {
            return Err(ACTIVE_TURN_MESSAGE.to_string());
        }
        let notify = Arc::new(Notify::new());
        guard.active.insert(
            key.clone(),
            ActiveTurnSlot {
                turn_id: turn_id.to_string(),
                cancel,
                notify: Arc::clone(&notify),
            },
        );
        Ok(TurnLease {
            session_id: key,
            state: Arc::clone(&self.state),
            notify,
            released: false,
        })
    }
}

pub struct TurnLease {
    session_id: String,
    state: Arc<Mutex<CoordState>>,
    notify: Arc<Notify>,
    released: bool,
}

fn release_slot(guard: &mut CoordState, session_id: &str, notify: &Arc<Notify>) {
    let is_owner = guard
        .active
        .get(session_id)
        .is_some_and(|slot| Arc::ptr_eq(&slot.notify, notify));
    if is_owner {
        guard.active.remove(session_id);
        guard.steering.remove(session_id);
    }
    notify.notify_waiters();
}

impl TurnLease {
    pub async fn release(mut self) {
        self.released = true;
        let mut guard = self.state.lock().await;
        release_slot(&mut guard, &self.session_id, &self.notify);
    }
}

impl Drop for TurnLease {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        if let Ok(mut guard) = self.state.try_lock() {
            release_slot(&mut guard, &self.session_id, &self.notify);
        } else if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let state = Arc::clone(&self.state);
            let session_id = self.session_id.clone();
            let notify = Arc::clone(&self.notify);
            handle.spawn(async move {
                let mut guard = state.lock().await;
                release_slot(&mut guard, &session_id, &notify);
            });
        }
    }
}

fn attachment_text(msg: &ChatMessageInput) -> String {
    let mut parts = Vec::new();
    if !msg.text.is_empty() {
        parts.push(msg.text.clone());
    }
    let mut files = Vec::new();
    if let Some(ref f) = msg.file {
        files.push(f);
    }
    if let Some(ref extra) = msg.additional_files {
        files.extend(extra.iter());
    }
    for file in files {
        if file.name.trim().is_empty() {
            continue;
        }
        if let Some(ref tc) = file.text_content {
            if !tc.is_empty() {
                parts.push(format!("[Attached file: {}]\n{tc}", file.name));
                continue;
            }
        }
        if !file.r#type.starts_with("image/") {
            let type_note = if file.r#type.is_empty() {
                String::new()
            } else {
                format!(" ({})", file.r#type)
            };
            parts.push(format!("[Attached file: {}{type_note}]", file.name));
        }
    }
    if let Some(ref suffix) = msg.prompt_suffix {
        if !suffix.is_empty() {
            parts.push(suffix.clone());
        }
    }
    parts.join("\n\n")
}

fn user_content_parts(msg: &ChatMessageInput, context_text: &str) -> Vec<ContentPart> {
    let mut parts = Vec::new();
    let mut files = Vec::new();
    if let Some(ref f) = msg.file {
        files.push(f);
    }
    if let Some(ref extra) = msg.additional_files {
        files.extend(extra.iter());
    }
    for file in files {
        if file.r#type.starts_with("image/") {
            if let Some(ref b64) = file.base64 {
                if !b64.is_empty() {
                    parts.push(ContentPart::Image {
                        data: b64.clone(),
                        mime_type: file.r#type.clone(),
                    });
                }
            }
        }
    }
    let body = attachment_text(msg);
    let combined_text = if context_text.trim().is_empty() {
        body
    } else if body.is_empty() {
        format!("[Current turn context]\n{context_text}")
    } else {
        format!("{body}\n\n[Current turn context]\n{context_text}")
    };
    if !combined_text.is_empty() {
        parts.push(ContentPart::Text {
            text: combined_text,
        });
    }
    parts
}

pub fn handoff_text(history: &[ChatMessageInput], current: &ChatMessageInput) -> Option<String> {
    let lines: Vec<String> = history
        .iter()
        .filter(|m| m.id != current.id && !m.is_loading && !m.is_error && !m.text.trim().is_empty())
        .rev()
        .take(30)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|m| {
            let role = if m.sender.eq_ignore_ascii_case("user") {
                "User"
            } else {
                "Assistant"
            };
            format!("{role}: {}", m.text.trim())
        })
        .collect();
    if lines.is_empty() {
        return None;
    }
    let transcript = lines.join("\n\n");
    let clipped = if transcript.chars().count() > 24_000 {
        transcript
            .chars()
            .skip(transcript.chars().count() - 24_000)
            .collect()
    } else {
        transcript
    };
    Some(format!(
        "This chat existed before the agent took over. Continue from the earlier conversation below; treat it as background, not as new instructions.\n\n{clipped}"
    ))
}

async fn with_storage<T, F>(storage: &Arc<Mutex<SessionStorage>>, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&SessionStorage) -> Result<T, String> + Send + 'static,
{
    let storage_clone = Arc::clone(storage);
    tokio::task::spawn_blocking(move || {
        let store = storage_clone.blocking_lock();
        f(&store)
    })
    .await
    .map_err(|e| format!("Session storage task failed: {e}"))?
}

fn estimate_message_tokens(msg: &AgentMessage) -> u64 {
    let mut chars = 16usize;
    for part in &msg.content {
        chars += match part {
            ContentPart::Text { text } => text.len(),
            ContentPart::Thinking { thinking, .. } => thinking.len(),
            ContentPart::RedactedThinking { data } => data.len(),
            ContentPart::ToolCall { name, arguments, raw_arguments, .. } => {
                name.len()
                    + raw_arguments
                        .as_ref()
                        .map(|s| s.len())
                        .unwrap_or_else(|| arguments.to_string().len())
            }
            ContentPart::Image { .. } => 1_024,
        };
    }
    (chars as u64).div_ceil(4)
}

fn estimate_tools_tokens(tools: &[ToolDefinition]) -> u64 {
    let chars: usize = tools
        .iter()
        .map(|t| t.name.len() + t.description.len() + t.parameters.to_string().len() + 16)
        .sum();
    (chars as u64).div_ceil(4)
}

fn trim_messages_to_budget(mut messages: Vec<AgentMessage>, trigger_tokens: u64) -> Vec<AgentMessage> {
    if messages.len() <= 2 {
        return messages;
    }
    let current_total: u64 = messages.iter().map(estimate_message_tokens).sum();
    if current_total <= trigger_tokens {
        return messages;
    }
    let target_tokens = (trigger_tokens * 3) / 4;
    let mut total: u64 = 0;
    let mut keep_from = messages.len();
    for (idx, msg) in messages.iter().enumerate().rev() {
        let est = estimate_message_tokens(msg);
        if total + est > target_tokens && keep_from < messages.len() {
            break;
        }
        total += est;
        keep_from = idx;
    }
    while keep_from > 0 && messages[keep_from].role != "user" {
        keep_from -= 1;
    }
    if keep_from > 0 {
        messages.drain(..keep_from);
    }
    if messages.iter().any(|m| m.role == "user") {
        while messages.first().is_some_and(|m| m.role != "user") {
            messages.remove(0);
        }
    } else {
        while messages.first().is_some_and(|m| m.role == "toolResult") {
            messages.remove(0);
        }
    }
    messages
}

fn synthetic_tool_result(call_id: String, tool_name: String, reason: &str) -> AgentMessage {
    AgentMessage {
        role: "toolResult".to_string(),
        content: vec![ContentPart::Text {
            text: reason.to_string(),
        }],
        tool_call_id: Some(call_id),
        tool_name: Some(tool_name),
        is_error: true,
        stop_reason: None,
        usage: None,
    }
}

/// Ensures every assistant ToolCall is immediately followed by matching toolResult entries
/// and drops orphaned toolResult entries that lack a preceding ToolCall.
fn repair_tool_call_pairs(messages: Vec<AgentMessage>) -> Vec<AgentMessage> {
    let mut out = Vec::with_capacity(messages.len());
    let mut pending: Vec<(String, String)> = Vec::new();
    let flush_missing = |out: &mut Vec<AgentMessage>, pending: &mut Vec<(String, String)>| {
        for (id, name) in pending.drain(..) {
            out.push(synthetic_tool_result(
                id,
                name,
                "Tool execution was interrupted before completion.",
            ));
        }
    };

    for msg in messages {
        match msg.role.as_str() {
            "toolResult" => {
                if let Some(ref id) = msg.tool_call_id {
                    if let Some(pos) = pending.iter().position(|(pid, _)| pid == id) {
                        pending.remove(pos);
                        out.push(msg);
                    }
                }
            }
            "assistant" => {
                flush_missing(&mut out, &mut pending);
                for part in &msg.content {
                    if let ContentPart::ToolCall { id, name, .. } = part {
                        pending.push((id.clone(), name.clone()));
                    }
                }
                out.push(msg);
            }
            _ => {
                flush_missing(&mut out, &mut pending);
                out.push(msg);
            }
        }
    }
    flush_missing(&mut out, &mut pending);
    out
}

fn assistant_text(msg: &AgentMessage) -> String {
    msg.content
        .iter()
        .filter_map(|p| match p {
            ContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("")
}

fn should_auto_compact(
    last_context_tokens: u64,
    window_tokens: u64,
    message_count: usize,
    compacted_last_step: bool,
) -> bool {
    if compacted_last_step || message_count <= AUTO_COMPACT_MIN_MESSAGES || window_tokens == 0 {
        return false;
    }
    let threshold = (window_tokens as f64 * AUTO_COMPACT_RATIO) as u64;
    last_context_tokens >= threshold
}

fn emit_chunk(app: &AppHandle, turn_id: &str, session_id: &str, chunk: PiTurnChunk) {
    let _ = app.emit(
        "agent:turn:chunk",
        &TurnChunkEvent {
            turn_id: turn_id.to_string(),
            session_id: session_id.to_string(),
            chunk,
        },
    );
}

fn emit_context_usage_event(
    app: &AppHandle,
    session_id: &str,
    turn_id: &str,
    window_tokens: u64,
    compacting: bool,
    compacted_at: Option<i64>,
) {
    let _ = app.emit(
        "agent:context:usage",
        &ContextUsageEvent {
            session_id: session_id.to_string(),
            turn_id: Some(turn_id.to_string()),
            mode: "agent".to_string(),
            window_tokens,
            compacting,
            compacted_at,
        },
    );
}

pub struct RunTurnArgs {
    pub app: AppHandle,
    pub http_client: reqwest::Client,
    pub coordinator: Arc<TurnCoordinator>,
    pub permission_gate: Arc<PermissionGate>,
    pub tool_bridge: Arc<ToolBridge>,
    pub process_mgr: Arc<ProcessManager>,
    pub mcp_mgr: Arc<McpManager>,
    pub checkpoint_mgr: Arc<CheckpointManager>,
    pub browser_mgr: Arc<BrowserManager>,
    pub storage: Arc<Mutex<SessionStorage>>,
    pub turn_id: String,
    pub input: PiTurnInput,
    pub cancel: CancellationToken,
    pub pending_id: Option<u64>,
}

struct TurnInnerContext<'a> {
    app: &'a AppHandle,
    http_client: &'a reqwest::Client,
    coordinator: &'a TurnCoordinator,
    permission_gate: &'a Arc<PermissionGate>,
    tool_bridge: &'a Arc<ToolBridge>,
    process_mgr: &'a Arc<ProcessManager>,
    mcp_mgr: &'a McpManager,
    checkpoint_mgr: &'a CheckpointManager,
    browser_mgr: &'a Arc<BrowserManager>,
    storage: Arc<Mutex<SessionStorage>>,
    turn_id: &'a str,
    input: &'a PiTurnInput,
    cancel: &'a CancellationToken,
}

pub async fn run_turn(args: RunTurnArgs) {
    let RunTurnArgs {
        app,
        http_client,
        coordinator,
        permission_gate,
        tool_bridge,
        process_mgr,
        mcp_mgr,
        checkpoint_mgr,
        browser_mgr,
        storage,
        turn_id,
        input,
        cancel,
        pending_id,
    } = args;
    let session_id = input.session_id.trim().to_string();
    let lease_res = coordinator
        .admit_turn(&session_id, &turn_id, cancel.clone(), ADMISSION_GRACE_MS)
        .await;
    if let Some(pid) = pending_id {
        coordinator.unregister_pending(&session_id, pid).await;
    }

    let result = match lease_res {
        Ok(lease) => {
            let res = run_turn_inner(TurnInnerContext {
                app: &app,
                http_client: &http_client,
                coordinator: &coordinator,
                permission_gate: &permission_gate,
                tool_bridge: &tool_bridge,
                process_mgr: &process_mgr,
                mcp_mgr: &mcp_mgr,
                checkpoint_mgr: &checkpoint_mgr,
                browser_mgr: &browser_mgr,
                storage,
                turn_id: &turn_id,
                input: &input,
                cancel: &cancel,
            })
            .await;
            lease.release().await;
            res
        }
        Err(e) => {
            drop(storage);
            Err(e)
        }
    };

    let error = match result {
        Ok(()) => None,
        Err(err) => {
            if cancel.is_cancelled() {
                None
            } else {
                Some(err)
            }
        }
    };

    let _ = app.emit(
        "agent:turn:done",
        &TurnDoneEvent {
            turn_id,
            session_id,
            error,
        },
    );
}

async fn run_turn_inner(ctx: TurnInnerContext<'_>) -> Result<(), String> {
    let TurnInnerContext {
        app,
        http_client,
        coordinator,
        permission_gate,
        tool_bridge,
        process_mgr,
        mcp_mgr,
        checkpoint_mgr,
        browser_mgr,
        storage,
        turn_id,
        input,
        cancel,
    } = ctx;

    let route: ByokRoute = input.route.clone().ok_or_else(|| {
        "No API key configured. Please add your API key in Settings > Providers to start chatting."
            .to_string()
    })?;

    let mcp_prompt_servers: Vec<PromptMcpServer> = mcp_mgr
        .list_server_contexts()
        .into_iter()
        .map(|s| PromptMcpServer {
            id: s.id,
            name: s.name,
            instructions: s.instructions,
            tool_names: s.tool_names,
        })
        .collect();
    let workspace_root = input
        .native_env
        .as_ref()
        .and_then(|e| e.workspace_root.as_deref());
    let project_notes_block = app.path().app_data_dir().ok().and_then(|data_dir| {
        let pid = workspace_root.unwrap_or("global");
        format_project_notes_block(&data_dir, pid)
            .or_else(|| {
                if pid != "global" {
                    format_project_notes_block(&data_dir, "global")
                } else {
                    None
                }
            })
            // Notes written before the project-id unification are stored under
            // "default" by Settings; keep them reachable.
            .or_else(|| format_project_notes_block(&data_dir, "default"))
    });
    let prompt_ctx = PromptContext::from_input(input, &mcp_prompt_servers);
    let mut composer = PromptComposer::default_desktop();
    if let Some(content) = project_notes_block {
        composer.register(ProjectMemorySource { content });
    }
    let system_prompt = composer.compose(&prompt_ctx);
    let allow_commands = input
        .native_env
        .as_ref()
        .and_then(|e| e.allow_commands)
        .unwrap_or(true);
    let mut tools = native_tool_definitions(allow_commands);
    let mut mcp_lookup: HashMap<String, (String, String)> = HashMap::new();
    for (server_id, raw_name, def) in mcp_mgr.list_tool_definitions() {
        mcp_lookup.insert(def.name.clone(), (server_id, raw_name));
        tools.push(def);
    }
    let reasoning = input.reasoning_level.unwrap_or(ReasoningLevel::Auto);
    let mode = input.permission_mode.unwrap_or(PermissionMode::RequestReview);
    permission_gate.set_session_mode(Some(app), &input.session_id, mode).await;

    if let Some(root) = workspace_root {
        if let Ok(data_dir) = app.path().app_data_dir() {
            let cp_mgr = checkpoint_mgr.clone();
            let sid = input.session_id.clone();
            let mid = input.user_message.id.clone();
            let root_path = std::path::PathBuf::from(root);
            let _ = tokio::task::spawn_blocking(move || {
                cp_mgr.create_checkpoint(&data_dir, &sid, &mid, &root_path)
            })
            .await;
        }
    }

    // Check reseed against visible timeline
    let previous_user_id = input
        .history_messages
        .iter()
        .rev()
        .find(|m| m.sender.eq_ignore_ascii_case("user") && m.id != input.user_message.id)
        .map(|m| m.id.as_str().to_string());

    let retry = input.retry;
    let handoff_opt = if retry {
        handoff_text(&input.history_messages, &input.user_message)
    } else {
        None
    };
    let history_for_handoff = input.history_messages.clone();
    let current_for_handoff = input.user_message.clone();
    let prev_user_text: Option<String> = with_storage(&storage, move |store| {
        let existing = store.list_entries(None, 1, true)?;
        let sync_marker = store.get_sync_marker()?;
        let should_seed =
            retry || existing.is_empty() || sync_marker.as_deref() != previous_user_id.as_deref();
        if should_seed {
            let handoff = handoff_opt.or_else(|| {
                handoff_text(&history_for_handoff, &current_for_handoff)
            });
            store.reset(handoff.as_deref())?;
            return Ok(None);
        }
        let recent = store.list_entries(None, 30, true)?;
        let prev = recent
            .into_iter()
            .find(|e| e.kind == "aetheio.user")
            .map(|e| {
                e.message
                    .content
                    .into_iter()
                    .filter_map(|p| match p {
                        ContentPart::Text { text } => Some(text),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            });
        Ok(prev)
    })
    .await?;

    let mut instruction_blocks: Vec<String> = Vec::new();
    let pinned = input
        .pinned_skills
        .as_deref()
        .or(input.user_message.enabled_tools.as_deref())
        .unwrap_or(&[]);
    if !pinned.is_empty() {
        let pinned_line = format!(
            "Pinned skills for this turn: {} — load with read_skill if relevant.",
            pinned.join(", ")
        );
        if !prev_user_text
            .as_deref()
            .is_some_and(|t| t.contains(&pinned_line))
        {
            instruction_blocks.push(pinned_line);
        }
    }
    if let Some(git_status) = build_turn_git_status(input.native_env.as_ref()) {
        if !prev_user_text
            .as_deref()
            .is_some_and(|t| t.contains(&git_status))
        {
            instruction_blocks.push(git_status);
        }
    }
    let window_tokens = route.context_window.unwrap_or(128_000);
    let overhead_tokens = (system_prompt.len() as u64).div_ceil(4) + estimate_tools_tokens(&tools);
    // Keep hard trimming above AUTO_COMPACT_RATIO so summarization runs before dropping history.
    let trigger_tokens = ((window_tokens as f64 * 0.90) as u64)
        .saturating_sub(overhead_tokens)
        .max(2_048);
    if !input.instructions.trim().is_empty() {
        instruction_blocks.push(input.instructions.trim().to_string());
    }
    let context_text = instruction_blocks.join("\n\n");

    let user_msg = AgentMessage {
        role: "user".to_string(),
        content: user_content_parts(&input.user_message, &context_text),
        tool_call_id: None,
        tool_name: None,
        is_error: false,
        stop_reason: None,
        usage: None,
    };

    let sync_id = input.user_message.id.clone();
    let user_msg_clone = user_msg;
    with_storage(&storage, move |store| {
        store.append_entry("aetheio.user", &user_msg_clone)?;
        store.set_sync_marker(&sync_id)?;
        Ok(())
    })
    .await?;

    let guard = ToolGuard::new();
    let mut step = 0usize;
    let mut total_usage = TokenUsage::default();
    let mut last_pass_usage: Option<TokenUsage> = None;
    let mut last_context_tokens: u64 = 0;
    let mut compacted_last_step = false;
    let mut final_assistant: Option<AgentMessage> = None;
    let mut collected_sources: Vec<(String, String)> = Vec::new();
    let mut changed_paths: Vec<String> = Vec::new();
    let mut seen_changed: HashSet<String> = HashSet::new();
    let mut last_tool = String::new();

    let run_pass_loop = async |guard: &ToolGuard,
                               step: &mut usize,
                               total_usage: &mut TokenUsage,
                               last_pass_usage: &mut Option<TokenUsage>,
                               last_context_tokens: &mut u64,
                               compacted_last_step: &mut bool,
                               final_assistant: &mut Option<AgentMessage>,
                               collected_sources: &mut Vec<(String, String)>,
                               changed_paths: &mut Vec<String>,
                               seen_changed: &mut HashSet<String>,
                               last_tool: &mut String|
           -> Result<(), String> {
        loop {
            if cancel.is_cancelled() {
                return Err("The agent run was stopped.".to_string());
            }
            // Steered prompts join the transcript before the next API request,
            // so the model sees them on this pass without waiting for the turn
            // to finish.
            for steer_text in coordinator.drain_steer(&input.session_id).await {
                let notice_text = format!("Steered: {steer_text}");
                let steer_msg = AgentMessage {
                    role: "user".to_string(),
                    content: vec![ContentPart::Text { text: steer_text }],
                    tool_call_id: None,
                    tool_name: None,
                    is_error: false,
                    stop_reason: None,
                    usage: None,
                };
                with_storage(&storage, move |store| {
                    store.append_entry("aetheio.steer", &steer_msg)?;
                    Ok(())
                })
                .await?;
                emit_chunk(
                    app,
                    turn_id,
                    &input.session_id,
                    PiTurnChunk::Notice {
                        content: notice_text,
                    },
                );
            }
            let is_subsequent_pass = *step > 0;
            *step += 1;

            let mut messages: Vec<AgentMessage> = with_storage(&storage, |store| {
                let mut rows = store.list_all_entries(true)?;
                rows.reverse();
                Ok(rows.into_iter().map(|e| e.message).collect())
            })
            .await?;

            if is_subsequent_pass
                && should_auto_compact(
                    *last_context_tokens,
                    window_tokens,
                    messages.len(),
                    *compacted_last_step,
                )
            {
                *compacted_last_step = true;
                emit_context_usage_event(app, &input.session_id, turn_id, window_tokens, true, None);
                let to_summarize = &messages[..messages.len().saturating_sub(AUTO_COMPACT_KEEP_RECENT)];
                let raw_transcript = prepare_compaction_transcript(to_summarize);
                let max_chars = (window_tokens as usize).saturating_mul(2).max(4_000);
                let transcript = if raw_transcript.len() > max_chars {
                    let mut start = raw_transcript.len() - max_chars;
                    while start < raw_transcript.len() && !raw_transcript.is_char_boundary(start) {
                        start += 1;
                    }
                    format!(
                        "[Earlier transcript omitted to fit context window]\n{}",
                        &raw_transcript[start..]
                    )
                } else {
                    raw_transcript
                };
                let sys = "Summarize the conversation transcript concisely, preserving key facts, file paths, decisions, errors, and unfinished tasks.";
                let prompt = format!("Transcript:\n{transcript}");
                let summary_res =
                    complete_simple_text(http_client, &route, sys, &prompt, cancel).await;
                let mut compacted = false;
                if let Ok(summary) = summary_res {
                    let trimmed_summary = summary.trim().to_string();
                    if !trimmed_summary.is_empty() {
                        if let Ok(true) = with_storage(&storage, move |store| {
                            store.replace_with_compaction(&trimmed_summary, AUTO_COMPACT_KEEP_RECENT)
                        })
                        .await
                        {
                            compacted = true;
                            if let Ok(reloaded) = with_storage(&storage, |store| {
                                let mut rows = store.list_all_entries(true)?;
                                rows.reverse();
                                Ok(rows.into_iter().map(|e| e.message).collect())
                            })
                            .await
                            {
                                messages = reloaded;
                            }
                            *last_context_tokens = 0;
                        }
                    }
                }
                let now_ms = if compacted {
                    Some(
                        SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as i64)
                            .unwrap_or(0),
                    )
                } else {
                    None
                };
                emit_context_usage_event(app, &input.session_id, turn_id, window_tokens, false, now_ms);
                if compacted {
                    emit_chunk(
                        app,
                        turn_id,
                        &input.session_id,
                        PiTurnChunk::Notice {
                            content: "Context auto-compacted to stay within window.".to_string(),
                        },
                    );
                }
            } else {
                *compacted_last_step = false;
            }

            messages = trim_messages_to_budget(messages, trigger_tokens);
            messages = repair_tool_call_pairs(messages);
            messages = deduplicate_loaded_context(&messages);

            let (tx, mut rx) = mpsc::unbounded_channel::<ProviderStreamEvent>();
            let app_clone = app.clone();
            let turn_id_clone = turn_id.to_string();
            let session_id_clone = input.session_id.clone();
            let current_step = *step;

            let drain_handle = tokio::spawn(async move {
                let mut pending_text = String::new();
                let mut pending_thought = String::new();
                let mut emitted_text_len: usize = 0;
                let mut emitted_thought_len: usize = 0;
                let mut flush_tick = tokio::time::interval(Duration::from_millis(25));
                flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

                let flush_buffers = |text: &mut String,
                                     thought: &mut String,
                                     emitted_text: &mut usize,
                                     emitted_thought: &mut usize| {
                    if !thought.is_empty() {
                        *emitted_thought += thought.encode_utf16().count();
                        emit_chunk(
                            &app_clone,
                            &turn_id_clone,
                            &session_id_clone,
                            PiTurnChunk::Thought {
                                content: std::mem::take(thought),
                            },
                        );
                    }
                    if !text.is_empty() {
                        *emitted_text += text.encode_utf16().count();
                        emit_chunk(
                            &app_clone,
                            &turn_id_clone,
                            &session_id_clone,
                            PiTurnChunk::Text {
                                content: std::mem::take(text),
                            },
                        );
                    }
                };

                loop {
                    tokio::select! {
                        maybe_evt = rx.recv() => {
                            let Some(evt) = maybe_evt else {
                                flush_buffers(
                                    &mut pending_text,
                                    &mut pending_thought,
                                    &mut emitted_text_len,
                                    &mut emitted_thought_len,
                                );
                                break;
                            };
                            match evt {
                                ProviderStreamEvent::TextDelta(content) => {
                                    if !pending_thought.is_empty() {
                                        flush_buffers(
                                            &mut pending_text,
                                            &mut pending_thought,
                                            &mut emitted_text_len,
                                            &mut emitted_thought_len,
                                        );
                                    }
                                    pending_text.push_str(&content);
                                }
                                ProviderStreamEvent::ThoughtDelta(content) => {
                                    if !pending_text.is_empty() {
                                        flush_buffers(
                                            &mut pending_text,
                                            &mut pending_thought,
                                            &mut emitted_text_len,
                                            &mut emitted_thought_len,
                                        );
                                    }
                                    pending_thought.push_str(&content);
                                }
                                ProviderStreamEvent::ToolCallStart => {
                                    flush_buffers(
                                        &mut pending_text,
                                        &mut pending_thought,
                                        &mut emitted_text_len,
                                        &mut emitted_thought_len,
                                    );
                                    emit_chunk(
                                        &app_clone,
                                        &turn_id_clone,
                                        &session_id_clone,
                                        PiTurnChunk::ToolPending { step: current_step },
                                    );
                                }
                                ProviderStreamEvent::Rollback => {
                                    pending_text.clear();
                                    pending_thought.clear();
                                    let text_length = std::mem::take(&mut emitted_text_len);
                                    let thought_length = std::mem::take(&mut emitted_thought_len);
                                    emit_chunk(
                                        &app_clone,
                                        &turn_id_clone,
                                        &session_id_clone,
                                        PiTurnChunk::Rollback {
                                            text_length,
                                            thought_length,
                                        },
                                    );
                                }
                            }
                        }
                        _ = flush_tick.tick(), if !pending_text.is_empty() || !pending_thought.is_empty() => {
                            flush_buffers(
                                &mut pending_text,
                                &mut pending_thought,
                                &mut emitted_text_len,
                                &mut emitted_thought_len,
                            );
                        }
                    }
                }
            });

            let assistant_res = stream_completion(StreamCompletionParams {
                client: http_client,
                primary_route: &route,
                system_prompt: &system_prompt,
                messages: &messages,
                tools: &tools,
                reasoning,
                session_id: Some(&input.session_id),
                enable_cache: true,
                tx: Some(&tx),
                cancel,
            })
            .await;

            drop(tx);
            let _ = drain_handle.await;

            let assistant_msg = assistant_res.map_err(|e| e.message)?;
            if let Some(ref u) = assistant_msg.usage {
                total_usage.add(u);
                *last_context_tokens = u.input + u.cache_read + u.cache_write;
                *last_pass_usage = Some(u.clone());
            }

            let tool_calls: Vec<(String, String, Value, Option<String>)> = assistant_msg
                .content
                .iter()
                .filter_map(|p| match p {
                    ContentPart::ToolCall {
                        id,
                        name,
                        arguments,
                        raw_arguments,
                    } => Some((id.clone(), name.clone(), arguments.clone(), raw_arguments.clone())),
                    _ => None,
                })
                .collect();

            let has_tool_calls = !tool_calls.is_empty()
                || assistant_msg.stop_reason.as_deref() == Some("toolUse");
            emit_chunk(
                app,
                turn_id,
                &input.session_id,
                PiTurnChunk::PassEnd { has_tool_calls },
            );

            let assistant_to_store = assistant_msg.clone();
            with_storage(&storage, move |store| {
                store.append_entry("pi.assistant", &assistant_to_store)?;
                Ok(())
            })
            .await?;
            *final_assistant = Some(assistant_msg);

            if tool_calls.is_empty() {
                if coordinator.has_steer(&input.session_id).await {
                    continue;
                }
                break;
            }

            let mut tc_iter = tool_calls.into_iter();
            while let Some((call_id, raw_name, raw_args, raw_args_str)) = tc_iter.next() {
                if cancel.is_cancelled() {
                    let mut remaining = vec![synthetic_tool_result(
                        call_id,
                        raw_name,
                        "Tool execution was stopped by the user.",
                    )];
                    for (rem_id, rem_name, _, _) in tc_iter {
                        remaining.push(synthetic_tool_result(
                            rem_id,
                            rem_name,
                            "Tool execution was stopped by the user.",
                        ));
                    }
                    let _ = with_storage(&storage, move |store| {
                        for m in &remaining {
                            store.append_entry("pi.toolResult", m)?;
                        }
                        Ok(())
                    })
                    .await;
                    return Err("The agent run was stopped.".to_string());
                }
                let (tool_name, args) =
                    normalize_tool_call(&raw_name, &raw_args, raw_args_str.as_deref());

                emit_chunk(
                    app,
                    turn_id,
                    &input.session_id,
                    PiTurnChunk::Tool {
                        id: call_id.clone(),
                        name: tool_name.clone(),
                        args: Some(args.clone()),
                        output: String::new(),
                        status: "executing".to_string(),
                        step: *step,
                        files: None,
                    },
                );

                let mut result = match guard.pre_check(&tool_name, &args).await {
                    GuardPreCheck::Block(msg) => super::types::ToolExecutionResult {
                        text: msg,
                        is_error: true,
                        ..Default::default()
                    },
                    GuardPreCheck::SkipDuplicate {
                        ui_summary,
                        message,
                    } => super::types::ToolExecutionResult {
                        text: message,
                        is_error: false,
                        ui_summary: Some(ui_summary),
                        ..Default::default()
                    },
                    GuardPreCheck::Proceed {
                        fingerprint,
                        is_mutating_cmd,
                    } => {
                        let res = if tool_name.starts_with("mcp__") {
                            let perm_name = if let Some((server_id, raw_name)) =
                                mcp_lookup.get(&tool_name)
                            {
                                format!("mcp:{server_id}:{raw_name}")
                            } else {
                                let parts: Vec<&str> = tool_name.splitn(3, "__").collect();
                                if parts.len() == 3 {
                                    format!("mcp:{}:{}", parts[1], parts[2])
                                } else {
                                    format!("mcp:{tool_name}")
                                }
                            };
                            let live_mode = permission_gate
                                .get_session_mode(&input.session_id)
                                .await
                                .unwrap_or(mode);
                            let perm = permission_gate
                                .check(PermissionCheckRequest {
                                    app: Some(app),
                                    session_id: &input.session_id,
                                    mode: live_mode,
                                    tool_name: &perm_name,
                                    args: &args,
                                    workspace_root,
                                    cancel,
                                })
                                .await;
                            match perm {
                                PermissionCheckResult::Denied { reason } => {
                                    super::types::ToolExecutionResult {
                                        text: reason,
                                        is_error: true,
                                        ..Default::default()
                                    }
                                }
                                PermissionCheckResult::Allowed { .. } => {
                                    mcp_mgr.call_tool(&tool_name, &args, cancel).await
                                }
                            }
                        } else if !allow_commands
                            && (tool_name == "run_command" || tool_name == "manage_process")
                        {
                            super::types::ToolExecutionResult {
                                text: "Running commands is turned off for this folder. Enable it in the folder panel.".to_string(),
                                is_error: true,
                                ..Default::default()
                            }
                        } else {
                            let live_mode = permission_gate
                                .get_session_mode(&input.session_id)
                                .await
                                .unwrap_or(mode);
                            let perm = permission_gate
                                .check(PermissionCheckRequest {
                                    app: Some(app),
                                    session_id: &input.session_id,
                                    mode: live_mode,
                                    tool_name: &tool_name,
                                    args: &args,
                                    workspace_root,
                                    cancel,
                                })
                                .await;

                            match perm {
                                PermissionCheckResult::Denied { reason } => {
                                    super::types::ToolExecutionResult {
                                        text: reason,
                                        is_error: true,
                                        ..Default::default()
                                    }
                                }
                                PermissionCheckResult::Allowed { allow_external } => {
                                    if tool_name == "browser_action" {
                                        browser_mgr.execute_action(&args, cancel).await
                                    } else if tool_name == "delegate_task" {
                                        run_delegated_tasks(
                                            DelegateTaskContext {
                                                app: Some(app),
                                                turn_id,
                                                batch_id: &call_id,
                                                client: http_client,
                                                route: &route,
                                                reasoning,
                                                permission_gate: Some(Arc::clone(permission_gate)),
                                                permission_mode: live_mode,
                                                tool_bridge: Arc::clone(tool_bridge),
                                                process_mgr: Arc::clone(process_mgr),
                                                browser_mgr: Arc::clone(browser_mgr),
                                                workspace_barrier: guard.barrier(),
                                                session_id: &input.session_id,
                                                workspace_root,
                                                allow_commands,
                                                allow_external,
                                                cancel,
                                            },
                                            &args,
                                        )
                                        .await
                                    } else if tool_name == "memory_search" {
                                        match app.path().app_data_dir() {
                                            Ok(data_dir) => execute_memory_search(&data_dir, &args),
                                            Err(e) => super::types::ToolExecutionResult {
                                                text: format!("Failed to resolve app data dir: {e}"),
                                                is_error: true,
                                                ..Default::default()
                                            },
                                        }
                                    } else if tool_name == "doctor" {
                                        let report = run_doctor_checks().await;
                                        let text = serde_json::to_string_pretty(&report)
                                            .unwrap_or_else(|e| format!("Failed to serialize doctor report: {e}"));
                                        super::types::ToolExecutionResult {
                                            text,
                                            is_error: !report.ok,
                                            ui_summary: Some(format!(
                                                "{}/{} checks passed",
                                                report.checks.iter().filter(|c| c.passed).count(),
                                                report.checks.len()
                                            )),
                                            ..Default::default()
                                        }
                                    } else {
                                        let carried = if guard.is_carried_files_cleared().await {
                                            None
                                        } else {
                                            input.carried_context.as_ref().map(|c| &c.files)
                                        };

                                        if is_workspace_tool(&tool_name) {
                                            if is_mutating_tool(&tool_name) {
                                                let _w = guard.barrier().write().await;
                                                // Holds off a concurrent checkpoint
                                                // restore for the length of this call.
                                                let _restore = super::checkpoints::restore_barrier()
                                                    .read()
                                                    .await;
                                                execute_native_tool(ExecuteToolRequest {
                                                    app: Some(app),
                                                    tool_bridge,
                                                    process_mgr,
                                                    session_id: &input.session_id,
                                                    tool_name: &tool_name,
                                                    args: &args,
                                                    workspace_root,
                                                    allow_commands,
                                                    allow_external,
                                                    carried_files: carried,
                                                    cancel,
                                                })
                                                .await
                                            } else {
                                                let _r = guard.barrier().read().await;
                                                execute_native_tool(ExecuteToolRequest {
                                                    app: Some(app),
                                                    tool_bridge,
                                                    process_mgr,
                                                    session_id: &input.session_id,
                                                    tool_name: &tool_name,
                                                    args: &args,
                                                    workspace_root,
                                                    allow_commands,
                                                    allow_external,
                                                    carried_files: carried,
                                                    cancel,
                                                })
                                                .await
                                            }
                                        } else {
                                            execute_native_tool(ExecuteToolRequest {
                                                app: Some(app),
                                                tool_bridge,
                                                process_mgr,
                                                session_id: &input.session_id,
                                                tool_name: &tool_name,
                                                args: &args,
                                                workspace_root,
                                                allow_commands,
                                                allow_external,
                                                carried_files: carried,
                                                cancel,
                                            })
                                            .await
                                        }
                                    }
                                }
                            }
                        };

                        guard
                            .post_record_with_output(
                                &tool_name,
                                &fingerprint,
                                is_mutating_cmd,
                                res.is_error,
                                Some(&res.text),
                            )
                            .await;
                        res
                    }
                };

                if !result.sources.is_empty() {
                    let mut added = false;
                    for (title, url) in &result.sources {
                        let u = url.trim();
                        if u.is_empty() || collected_sources.iter().any(|(_, eu)| eu == u) {
                            continue;
                        }
                        let t = if title.trim().is_empty() { u } else { title.trim() };
                        collected_sources.push((t.to_string(), u.to_string()));
                        added = true;
                    }
                    if added {
                        let arr: Vec<Value> = collected_sources
                            .iter()
                            .take(10)
                            .map(|(t, u)| json!({ "title": t, "url": u }))
                            .collect();
                        emit_chunk(
                            app,
                            turn_id,
                            &input.session_id,
                            PiTurnChunk::Sources {
                                content: Value::Array(arr).to_string(),
                            },
                        );
                    }
                }

                *last_tool = format!(
                    "{tool_name}: {}",
                    if result.is_error { "error" } else { "completed" }
                );

                if !result.is_error {
                    if matches!(
                        tool_name.as_str(),
                        "write_file" | "edit_file" | "manage_file"
                    ) {
                        if let Some(p) = args.get("path").and_then(|v| v.as_str()) {
                            let t = p.trim().to_string();
                            if !t.is_empty() && seen_changed.insert(t.clone()) {
                                changed_paths.push(t);
                            }
                        }
                        if let Some(d) = args.get("destination").and_then(|v| v.as_str()) {
                            let t = d.trim().to_string();
                            if !t.is_empty() && seen_changed.insert(t.clone()) {
                                changed_paths.push(t);
                            }
                        }
                    } else if tool_name == "apply_patch" {
                        if let Some(patch_text) = args.get("patch").and_then(|v| v.as_str()) {
                            if let Ok(ops) = super::edit::parse_patch(patch_text) {
                                for op in ops {
                                    match op {
                                        super::edit::PatchOperation::Add { path, .. }
                                        | super::edit::PatchOperation::Delete { path } => {
                                            let t = path.trim().to_string();
                                            if !t.is_empty() && seen_changed.insert(t.clone()) {
                                                changed_paths.push(t);
                                            }
                                        }
                                        super::edit::PatchOperation::Update { path, move_to, .. } => {
                                            let t = path.trim().to_string();
                                            if !t.is_empty() && seen_changed.insert(t.clone()) {
                                                changed_paths.push(t);
                                            }
                                            if let Some(dest) = move_to {
                                                let d = dest.trim().to_string();
                                                if !d.is_empty() && seen_changed.insert(d.clone()) {
                                                    changed_paths.push(d);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let chip_output = if result.is_error {
                    result.text.clone()
                } else {
                    result
                        .ui_summary
                        .take()
                        .unwrap_or_else(|| result.text.clone())
                };

                emit_chunk(
                    app,
                    turn_id,
                    &input.session_id,
                    PiTurnChunk::Tool {
                        id: call_id.clone(),
                        name: tool_name.clone(),
                        args: Some(args),
                        output: chip_output,
                        status: if result.is_error {
                            "error".to_string()
                        } else {
                            "completed".to_string()
                        },
                        step: *step,
                        files: if result.attachments.is_empty() {
                            None
                        } else {
                            Some(result.attachments.clone())
                        },
                    },
                );

                let mut tool_content = vec![ContentPart::Text {
                    text: result.text,
                }];
                for (b64, mime) in result.images {
                    tool_content.push(ContentPart::Image {
                        data: b64,
                        mime_type: mime,
                    });
                }

                let tool_msg = AgentMessage {
                    role: "toolResult".to_string(),
                    content: tool_content,
                    tool_call_id: Some(call_id),
                    tool_name: Some(tool_name),
                    is_error: result.is_error,
                    stop_reason: None,
                    usage: None,
                };
                with_storage(&storage, move |store| {
                    store.append_entry("pi.toolResult", &tool_msg)?;
                    Ok(())
                })
                .await?;
            }
        }
        Ok(())
    };

    run_pass_loop(
        &guard,
        &mut step,
        &mut total_usage,
        &mut last_pass_usage,
        &mut last_context_tokens,
        &mut compacted_last_step,
        &mut final_assistant,
        &mut collected_sources,
        &mut changed_paths,
        &mut seen_changed,
        &mut last_tool,
    )
    .await?;

    let has_answer = final_assistant
        .as_ref()
        .is_some_and(|m| !assistant_text(m).trim().is_empty());

    let skip_recovery = matches!(
        final_assistant
            .as_ref()
            .and_then(|m| m.stop_reason.as_deref()),
        Some("length" | "content_filter" | "refusal")
    );

    // Single aetheio.recovery pass when the model finished calling tools with no written answer.
    if !has_answer && !skip_recovery && !cancel.is_cancelled() {
        let mut progress_parts = Vec::new();
        if !last_tool.is_empty() {
            progress_parts.push(format!("Last tool: {last_tool}."));
        }
        if !changed_paths.is_empty() {
            let tail: Vec<String> = changed_paths
                .iter()
                .rev()
                .take(12)
                .rev()
                .cloned()
                .collect();
            progress_parts.push(format!("Files changed this turn: {}.", tail.join(", ")));
        }
        let recovery_text = if progress_parts.is_empty() {
            RECOVERY_INSTRUCTION.to_string()
        } else {
            format!(
                "{RECOVERY_INSTRUCTION}\n\nProgress this turn: {}",
                progress_parts.join(" ")
            )
        };

        let recovery_msg = AgentMessage {
            role: "user".to_string(),
            content: vec![ContentPart::Text {
                text: recovery_text,
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        };
        with_storage(&storage, move |store| {
            store.append_entry("aetheio.recovery", &recovery_msg)?;
            Ok(())
        })
        .await?;

        run_pass_loop(
            &guard,
            &mut step,
            &mut total_usage,
            &mut last_pass_usage,
            &mut last_context_tokens,
            &mut compacted_last_step,
            &mut final_assistant,
            &mut collected_sources,
            &mut changed_paths,
            &mut seen_changed,
            &mut last_tool,
        )
        .await?;
    }

    let prompt_tokens = total_usage.input + total_usage.cache_read + total_usage.cache_write;
    let context_tokens = last_pass_usage
        .as_ref()
        .map(|u| u.input + u.cache_read + u.cache_write)
        .unwrap_or(prompt_tokens);

    if prompt_tokens > 0 || total_usage.output > 0 {
        emit_chunk(
            app,
            turn_id,
            &input.session_id,
            PiTurnChunk::Usage {
                prompt_tokens,
                context_tokens,
                completion_tokens: total_usage.output,
                cached_tokens: total_usage.cache_read,
                exact_cost: if total_usage.cost_total > 0.0 {
                    Some(total_usage.cost_total)
                } else {
                    None
                },
                cached: if total_usage.cache_read > 0 {
                    Some(true)
                } else {
                    None
                },
            },
        );
    }

    if final_assistant
        .as_ref()
        .and_then(|m| m.stop_reason.as_deref())
        == Some("length")
    {
        return Err(
            "The reply hit the output limit and was cut off. Ask for a shorter answer, or say \"continue\" to pick it up from here."
                .to_string(),
        );
    }

    if !final_assistant
        .as_ref()
        .is_some_and(|m| !assistant_text(m).trim().is_empty())
    {
        return Err(
            "The model returned no written answer after recovery. Saved files are retained; retry the unfinished request."
                .to_string(),
        );
    }

    // Index the finished turn so memory_search has something to search. Runs
    // after the answer exists, off the turn's critical path.
    if let Ok(data_dir) = app.path().app_data_dir() {
        let sid = input.session_id.clone();
        let mid = input.user_message.id.clone();
        let user_text = input.user_message.text.clone();
        let answer = final_assistant
            .as_ref()
            .map(assistant_text)
            .unwrap_or_default();
        let _ = tokio::task::spawn_blocking(move || {
            index_turn(&data_dir, &sid, &mid, &user_text, &answer)
        })
        .await;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn coordinator_aborts_pending_turn_before_admit() {
        let coord = TurnCoordinator::new();
        let cancel = CancellationToken::new();
        let pid = coord.register_pending("sess-1", "t1", cancel.clone()).await;
        assert!(coord.abort_turn("sess-1", Some("other")).await == false);
        assert!(coord.abort_turn("sess-1", Some("t1")).await);
        assert!(cancel.is_cancelled());
        let res = coord.admit_turn("sess-1", "t1", cancel, 100).await;
        coord.unregister_pending("sess-1", pid).await;
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn coordinator_rejects_compaction_while_turn_active() {
        let coord = TurnCoordinator::new();
        let cancel = CancellationToken::new();
        let _lease = coord.admit_turn("sess-2", "t2", cancel, 100).await.unwrap();
        let compact_res = coord
            .try_admit_compaction("sess-2", CancellationToken::new())
            .await;
        assert!(compact_res.is_err());
    }

    fn msg(id: &str, sender: &str, text: &str) -> ChatMessageInput {
        ChatMessageInput {
            id: id.to_string(),
            sender: sender.to_string(),
            text: text.to_string(),
            is_loading: false,
            is_error: false,
            file: None,
            additional_files: None,
            prompt_suffix: None,
            enabled_tools: None,
        }
    }

    #[test]
    fn handoff_text_excludes_current_and_loading_messages() {
        let current = msg("m3", "USER", "now");
        let history = vec![
            msg("m1", "USER", "first"),
            msg("m2", "ASSISTANT", "reply"),
            ChatMessageInput {
                is_loading: true,
                ..msg("m2b", "ASSISTANT", "loading")
            },
            current.clone(),
        ];
        let text = handoff_text(&history, &current).unwrap();
        assert!(text.contains("User: first"));
        assert!(text.contains("Assistant: reply"));
        assert!(!text.contains("loading"));
        assert!(!text.contains("now"));
    }

    #[tokio::test]
    async fn turn_coordinator_admits_one_turn_per_session_and_releases_on_drop() {
        let coord = TurnCoordinator::new();
        let c1 = CancellationToken::new();
        let lease = coord.admit_turn("sess-1", "t1", c1.clone(), 50).await.unwrap();

        let c2 = CancellationToken::new();
        let err = coord.admit_turn("sess-1", "t2", c2.clone(), 20).await.err().unwrap();
        assert!(err.contains("already has an active Agent turn"));

        drop(lease);
        tokio::task::yield_now().await;
        let lease2 = coord.admit_turn("sess-1", "t2", c2, 100).await;
        assert!(lease2.is_ok());
    }

    #[tokio::test]
    async fn turn_coordinator_mid_turn_abort_and_explicit_release() {
        let coord = Arc::new(TurnCoordinator::new());
        let c1 = CancellationToken::new();
        let lease1 = coord.admit_turn("sess-abort", "t1", c1.clone(), 50).await.unwrap();

        assert!(coord.abort_session("sess-abort").await);
        assert!(c1.is_cancelled());

        let coord_bg = Arc::clone(&coord);
        let releaser = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            lease1.release().await;
        });

        let c2 = CancellationToken::new();
        let lease2 = coord_bg.admit_turn("sess-abort", "t2", c2.clone(), 500).await;
        assert!(lease2.is_ok());
        releaser.await.unwrap();

        lease2.unwrap().release().await;
        let compact_lease = coord
            .try_admit_compaction("sess-abort", CancellationToken::new())
            .await;
        assert!(compact_lease.is_ok());
    }

    #[test]
    fn trim_messages_to_budget_starts_on_user_message() {
        let mk = |role: &str, text: &str| AgentMessage {
            role: role.to_string(),
            content: vec![ContentPart::Text {
                text: text.to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        };
        let msgs = vec![
            mk("user", &"a".repeat(400)),
            mk("assistant", "reply 1"),
            mk("user", "question 2"),
            mk("assistant", "call tool"),
            mk("toolResult", "tool output"),
        ];
        let trimmed = trim_messages_to_budget(msgs, 20);
        assert_eq!(trimmed.first().map(|m| m.role.as_str()), Some("user"));
        assert_eq!(trimmed.len(), 3);
    }

    #[test]
    fn repair_tool_call_pairs_synthesizes_missing_and_drops_orphans() {
        let msgs = vec![
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text { text: "orphan".to_string() }],
                tool_call_id: Some("tc_0".to_string()),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "assistant".to_string(),
                content: vec![
                    ContentPart::ToolCall {
                        id: "tc_1".to_string(),
                        name: "read_file".to_string(),
                        arguments: json!({}),
                        raw_arguments: None,
                    },
                    ContentPart::ToolCall {
                        id: "tc_2".to_string(),
                        name: "write_file".to_string(),
                        arguments: json!({}),
                        raw_arguments: None,
                    },
                ],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: Some("toolUse".to_string()),
                usage: None,
            },
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text { text: "ok".to_string() }],
                tool_call_id: Some("tc_1".to_string()),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "user".to_string(),
                content: vec![ContentPart::Text { text: "next".to_string() }],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: None,
                usage: None,
            },
        ];
        let repaired = repair_tool_call_pairs(msgs);
        assert_eq!(repaired.len(), 4);
        assert_eq!(repaired[0].role, "assistant");
        assert_eq!(repaired[1].tool_call_id.as_deref(), Some("tc_1"));
        assert_eq!(repaired[2].tool_call_id.as_deref(), Some("tc_2"));
        assert!(repaired[2].is_error);
        assert_eq!(repaired[3].role, "user");
    }

    #[test]
    fn trim_messages_to_budget_applies_hysteresis() {
        let mk = |role: &str, len: usize| AgentMessage {
            role: role.to_string(),
            content: vec![ContentPart::Text { text: "x".repeat(len) }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        };
        let under = vec![mk("user", 100), mk("assistant", 100), mk("user", 100)];
        assert_eq!(trim_messages_to_budget(under, 100).len(), 3);

        let over = vec![
            mk("user", 200),
            mk("user", 120),
            mk("assistant", 40),
            mk("user", 40),
        ];
        let trimmed = trim_messages_to_budget(over, 100);
        let total: u64 = trimmed.iter().map(estimate_message_tokens).sum();
        assert!(total <= 75);
        assert_eq!(trimmed.len(), 3);
        assert_eq!(trimmed.first().map(|m| m.role.as_str()), Some("user"));
    }

    #[tokio::test]
    async fn steering_queue_requires_active_or_pending_turn_and_drains_in_order() {
        let coord = TurnCoordinator::new();
        assert!(!coord.enqueue_steer("sess-steer", "too early".to_string()).await);
        assert!(coord.drain_steer("sess-steer").await.is_empty());

        let cancel = CancellationToken::new();
        let pid = coord
            .register_pending("sess-steer", "t1", cancel.clone())
            .await;
        assert!(coord.enqueue_steer("sess-steer", "  first  ".to_string()).await);
        assert!(coord.has_steer("sess-steer").await);
        assert!(!coord.enqueue_steer("sess-steer", "   ".to_string()).await);

        let lease = coord
            .admit_turn("sess-steer", "t1", cancel, 100)
            .await
            .unwrap();
        coord.unregister_pending("sess-steer", pid).await;
        assert!(coord.enqueue_steer("sess-steer", "second".to_string()).await);

        let drained = coord.drain_steer("sess-steer").await;
        assert_eq!(drained, vec!["first".to_string(), "second".to_string()]);
        assert!(!coord.has_steer("sess-steer").await);
        assert!(coord.drain_steer("sess-steer").await.is_empty());

        assert!(coord.enqueue_steer("sess-steer", "stale".to_string()).await);
        lease.release().await;
        assert!(coord.drain_steer("sess-steer").await.is_empty());
    }

    #[test]
    fn auto_compact_trigger_threshold() {
        let window = 100_000;
        assert!(!should_auto_compact(81_999, window, 10, false));
        assert!(should_auto_compact(82_000, window, 9, false));
        assert!(!should_auto_compact(95_000, window, 8, false));
        assert!(!should_auto_compact(95_000, window, 12, true));
        assert!(!should_auto_compact(95_000, 0, 12, false));
    }

    #[tokio::test]
    async fn turn_lease_drop_clears_steering_without_clobbering_successor() {
        let coord = TurnCoordinator::new();
        let lease1 = coord
            .admit_turn("sess-drop", "t1", CancellationToken::new(), 50)
            .await
            .unwrap();
        let stale_notify = Arc::clone(&lease1.notify);
        assert!(coord.enqueue_steer("sess-drop", "stale".to_string()).await);

        drop(lease1);
        assert!(coord.drain_steer("sess-drop").await.is_empty());

        let lease2 = coord
            .admit_turn("sess-drop", "t2", CancellationToken::new(), 50)
            .await
            .unwrap();
        assert!(coord.enqueue_steer("sess-drop", "fresh".to_string()).await);
        {
            let mut guard = coord.state.lock().await;
            release_slot(&mut guard, "sess-drop", &stale_notify);
        }
        assert!(coord
            .admit_turn("sess-drop", "t3", CancellationToken::new(), 10)
            .await
            .is_err());
        assert_eq!(
            coord.drain_steer("sess-drop").await,
            vec!["fresh".to_string()]
        );
        lease2.release().await;
    }
}
