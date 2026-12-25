pub mod browser;
pub mod checkpoints;
pub mod doctor;
pub mod edit;
pub mod guard;
pub mod mcp;
pub mod memory;
pub mod permission;
pub mod prompt;
pub mod provider;
pub mod runner;
pub mod storage;
pub mod subagent;
pub mod tools;
pub mod types;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use browser::BrowserManager;
use checkpoints::CheckpointManager;
use mcp::McpManager;
use permission::PermissionGate;
use prompt::prepare_compaction_transcript;
use provider::{complete_simple_text, redact_url_query};
use runner::{run_turn, RunTurnArgs, TurnCoordinator};
use storage::{delete_all_session_dbs, delete_session_db, session_db_path, SessionStorage};
use tools::{ProcessManager, ToolBridge};
use types::{
    ByokRoute, ContextUsageEvent, PermissionDecision, PermissionMode, PiTurnInput,
    ToolExecutionResult, TurnDoneEvent,
};

pub struct AgentManager {
    http_client: reqwest::Client,
    coordinator: Arc<TurnCoordinator>,
    permission_gate: Arc<PermissionGate>,
    tool_bridge: Arc<ToolBridge>,
    process_mgr: Arc<ProcessManager>,
    pub mcp_mgr: Arc<McpManager>,
    pub checkpoint_mgr: Arc<CheckpointManager>,
    pub browser_mgr: Arc<BrowserManager>,
    sessions: Arc<Mutex<HashMap<String, Arc<Mutex<SessionStorage>>>>>,
}

impl Default for AgentManager {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentManager {
    pub fn new() -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(20))
            .use_rustls_tls()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            http_client,
            coordinator: Arc::new(TurnCoordinator::new()),
            permission_gate: Arc::new(PermissionGate::new()),
            tool_bridge: Arc::new(ToolBridge::new()),
            process_mgr: Arc::new(ProcessManager::new()),
            mcp_mgr: Arc::new(McpManager::new()),
            checkpoint_mgr: Arc::new(CheckpointManager::new()),
            browser_mgr: Arc::new(BrowserManager::new()),
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn get_or_open_session(
        &self,
        app: &AppHandle,
        session_id: &str,
    ) -> Result<Arc<Mutex<SessionStorage>>, String> {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return Err("A chat session id is required.".to_string());
        }
        {
            let guard = self.sessions.lock().await;
            if let Some(existing) = guard.get(trimmed) {
                return Ok(Arc::clone(existing));
            }
        }
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
        let db_path: PathBuf = session_db_path(&data_dir, trimmed);
        let opened = tokio::task::spawn_blocking(move || SessionStorage::open(&db_path))
            .await
            .map_err(|e| format!("Failed to open session storage: {e}"))??;
        let storage = Arc::new(Mutex::new(opened));

        let mut guard = self.sessions.lock().await;
        let entry = guard
            .entry(trimmed.to_string())
            .or_insert_with(|| Arc::clone(&storage));
        Ok(Arc::clone(entry))
    }

    pub async fn abort_all(&self) {
        self.coordinator.abort_all().await;
        self.process_mgr.stop_all().await;
        self.browser_mgr.close().await;
        self.mcp_mgr.disconnect_all().await;
    }
}

struct TurnDoneGuard {
    app: AppHandle,
    turn_id: String,
    session_id: String,
    disarmed: bool,
}

impl Drop for TurnDoneGuard {
    fn drop(&mut self) {
        if !self.disarmed {
            let _ = self.app.emit(
                "agent:turn:done",
                &TurnDoneEvent {
                    turn_id: std::mem::take(&mut self.turn_id),
                    session_id: std::mem::take(&mut self.session_id),
                    error: Some("Agent turn terminated unexpectedly.".to_string()),
                },
            );
        }
    }
}

#[tauri::command]
pub async fn agent_run_turn(
    app: AppHandle,
    state: State<'_, AgentManager>,
    turn_id: String,
    input: PiTurnInput,
) -> Result<(), String> {
    let cancel = CancellationToken::new();
    let pending_id = state
        .coordinator
        .register_pending(&input.session_id, &turn_id, cancel.clone())
        .await;
    let storage = match state.get_or_open_session(&app, &input.session_id).await {
        Ok(s) => s,
        Err(e) => {
            state
                .coordinator
                .unregister_pending(&input.session_id, pending_id)
                .await;
            return Err(e);
        }
    };
    if cancel.is_cancelled() {
        state
            .coordinator
            .unregister_pending(&input.session_id, pending_id)
            .await;
        return Err("The agent run was stopped.".to_string());
    }
    let http_client = state.http_client.clone();
    let coordinator = Arc::clone(&state.coordinator);
    let permission_gate = Arc::clone(&state.permission_gate);
    let tool_bridge = Arc::clone(&state.tool_bridge);
    let process_mgr = Arc::clone(&state.process_mgr);
    let mcp_mgr = Arc::clone(&state.mcp_mgr);
    let checkpoint_mgr = Arc::clone(&state.checkpoint_mgr);
    let browser_mgr = Arc::clone(&state.browser_mgr);
    let browser_cleanup = Arc::clone(&state.browser_mgr);

    tokio::spawn(async move {
        let mut done_guard = TurnDoneGuard {
            app: app.clone(),
            turn_id: turn_id.clone(),
            session_id: input.session_id.clone(),
            disarmed: false,
        };
        run_turn(RunTurnArgs {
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
            pending_id: Some(pending_id),
        })
        .await;
        done_guard.disarmed = true;
        browser_cleanup.close().await;
    });

    Ok(())
}

#[tauri::command]
pub async fn agent_steer_turn(
    state: State<'_, AgentManager>,
    session_id: String,
    text: String,
) -> Result<bool, String> {
    Ok(state.coordinator.enqueue_steer(&session_id, text).await)
}

#[tauri::command]
pub async fn agent_abort_turn(
    state: State<'_, AgentManager>,
    session_id: String,
    turn_id: Option<String>,
) -> Result<bool, String> {
    Ok(state
        .coordinator
        .abort_turn(&session_id, turn_id.as_deref())
        .await)
}

fn emit_context_usage(
    app: &AppHandle,
    session_id: &str,
    window_tokens: u64,
    compacting: bool,
    compacted_at: Option<i64>,
) {
    let _ = app.emit(
        "agent:context:usage",
        &ContextUsageEvent {
            session_id: session_id.to_string(),
            turn_id: None,
            mode: "agent".to_string(),
            window_tokens,
            compacting,
            compacted_at,
        },
    );
}

#[tauri::command]
pub async fn agent_compact(
    app: AppHandle,
    state: State<'_, AgentManager>,
    session_id: String,
    route: ByokRoute,
    instructions: Option<String>,
) -> Result<bool, String> {
    let trimmed = session_id.trim().to_string();
    let storage = state.get_or_open_session(&app, &trimmed).await?;
    let cancel = CancellationToken::new();
    let _lease = state
        .coordinator
        .try_admit_compaction(&trimmed, cancel.clone())
        .await?;
    let window_tokens = route.context_window.unwrap_or(128_000);

    emit_context_usage(&app, &trimmed, window_tokens, true, None);

    let entries: Vec<_> = {
        let storage_clone = Arc::clone(&storage);
        tokio::task::spawn_blocking(move || {
            let store = storage_clone.blocking_lock();
            let mut rows = store.list_all_entries(true)?;
            rows.reverse();
            Ok::<_, String>(rows.into_iter().map(|e| e.message).collect())
        })
        .await
        .map_err(|e| format!("Failed to read session entries: {e}"))??
    };

    if entries.len() <= 6 {
        emit_context_usage(&app, &trimmed, window_tokens, false, None);
        return Ok(false);
    }

    let to_summarize = &entries[..entries.len() - 6];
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
    let extra = instructions
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| format!("\n\nAdditional focus: {s}"))
        .unwrap_or_default();

    let sys = "Summarize the conversation transcript concisely, preserving key facts, file paths, decisions, errors, and unfinished tasks.";
    let prompt = format!("Transcript:\n{transcript}{extra}");

    let summary = complete_simple_text(&state.http_client, &route, sys, &prompt, &cancel)
        .await
        .map_err(|e| e.message);

    let compacted = match summary {
        Ok(text) if !text.trim().is_empty() => {
            let storage_clone = Arc::clone(&storage);
            tokio::task::spawn_blocking(move || {
                let store = storage_clone.blocking_lock();
                store.replace_with_compaction(&text, 6)
            })
            .await
            .map_err(|e| format!("Failed to compact session storage: {e}"))??
        }
        Ok(_) => {
            emit_context_usage(&app, &trimmed, window_tokens, false, None);
            return Err("Context summary incomplete; original chat history was retained.".to_string());
        }
        Err(e) => {
            emit_context_usage(&app, &trimmed, window_tokens, false, None);
            return Err(e);
        }
    };

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    emit_context_usage(
        &app,
        &trimmed,
        window_tokens,
        false,
        if compacted { Some(now_ms) } else { None },
    );

    Ok(compacted)
}

#[tauri::command]
pub async fn agent_delete_session(
    app: AppHandle,
    state: State<'_, AgentManager>,
    session_id: String,
) -> Result<(), String> {
    let sid = session_id.trim();
    state.process_mgr.stop_session(sid).await;
    app.state::<crate::native_exec::NativeProcessManager>()
        .kill_session_processes(sid)
        .await;
    state.coordinator.abort_and_wait(sid, 2_500).await;
    state.permission_gate.clear_session(sid).await;
    state.sessions.lock().await.remove(sid);
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    let sid_owned = sid.to_string();
    let cp_mgr = Arc::clone(&state.checkpoint_mgr);
    tokio::task::spawn_blocking(move || {
        let _ = cp_mgr.clear_session(&data_dir, &sid_owned);
        delete_session_db(&data_dir, &sid_owned)
    })
        .await
        .map_err(|e| format!("Failed to delete session database: {e}"))?
}

#[tauri::command]
pub async fn agent_delete_all_sessions(
    app: AppHandle,
    state: State<'_, AgentManager>,
    session_ids: Vec<String>,
) -> Result<(), String> {
    let trimmed_ids: Vec<String> = session_ids.iter().map(|id| id.trim().to_string()).collect();
    for sid in &trimmed_ids {
        state.process_mgr.stop_session(sid).await;
        state.coordinator.abort_and_wait(sid, 2_500).await;
        state.permission_gate.clear_session(sid).await;
        state.sessions.lock().await.remove(sid.as_str());
    }
    app.state::<crate::native_exec::NativeProcessManager>()
        .kill_all()
        .await;
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    let cp_mgr = Arc::clone(&state.checkpoint_mgr);
    tokio::task::spawn_blocking(move || {
        for sid in &trimmed_ids {
            let _ = cp_mgr.clear_session(&data_dir, sid);
        }
        delete_all_session_dbs(&data_dir, &trimmed_ids)
    })
        .await
        .map_err(|e| format!("Failed to delete session databases: {e}"))?
}

#[tauri::command]
pub async fn agent_permission_respond(
    state: State<'_, AgentManager>,
    request_id: String,
    decision: PermissionDecision,
) -> Result<bool, String> {
    Ok(state.permission_gate.respond(&request_id, decision).await)
}

#[tauri::command]
pub async fn agent_set_permission_mode(
    app: AppHandle,
    state: State<'_, AgentManager>,
    session_id: String,
    mode: PermissionMode,
) -> Result<(), String> {
    state
        .permission_gate
        .set_session_mode(Some(&app), &session_id, mode)
        .await;
    Ok(())
}

#[tauri::command]
pub async fn agent_tool_bridge_respond(
    state: State<'_, AgentManager>,
    request_id: String,
    result: ToolExecutionResult,
) -> Result<bool, String> {
    Ok(state.tool_bridge.respond(&request_id, result).await)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHttpResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: HashMap<String, String>,
    pub body: String,
}

#[tauri::command]
pub async fn native_http_fetch(
    state: State<'_, AgentManager>,
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<NativeHttpResponse, String> {
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "Invalid URL".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    let is_loopback = matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]");
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        _ => return Err("Only HTTPS (or loopback HTTP) URLs are allowed".to_string()),
    }

    let method_str = method.unwrap_or_else(|| "GET".to_string()).to_uppercase();
    let req_method = match method_str.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "HEAD" => reqwest::Method::HEAD,
        _ => return Err("Unsupported HTTP method".to_string()),
    };

    let timeout = Duration::from_millis(timeout_ms.unwrap_or(15_000).clamp(1_000, 60_000));
    let mut req = state.http_client.request(req_method, parsed).timeout(timeout);
    if let Some(hdrs) = headers {
        for (k, v) in hdrs {
            if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                reqwest::header::HeaderValue::from_str(&v),
            ) {
                req = req.header(name, val);
            }
        }
    }
    if let Some(b) = body {
        req = req.body(b);
    }

    let res = req
        .send()
        .await
        .map_err(|e| format!("Request failed: {}", redact_url_query(&e.to_string())))?;
    let status = res.status().as_u16();
    let status_text = res.status().canonical_reason().unwrap_or("").to_string();
    let mut res_headers = HashMap::new();
    for (k, v) in res.headers() {
        if let Ok(val) = v.to_str() {
            res_headers.insert(k.as_str().to_lowercase(), val.to_string());
        }
    }

    const MAX_BODY_BYTES: usize = 8 * 1024 * 1024;
    use futures_util::StreamExt;
    let mut stream = res.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk
            .map_err(|e| format!("Failed to read response body: {}", redact_url_query(&e.to_string())))?;
        let remaining = MAX_BODY_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        buf.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        if buf.len() >= MAX_BODY_BYTES {
            break;
        }
    }
    let body_text = String::from_utf8_lossy(&buf).into_owned();

    Ok(NativeHttpResponse {
        status,
        status_text,
        headers: res_headers,
        body: body_text,
    })
}
