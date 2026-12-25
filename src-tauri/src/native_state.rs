use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::native_exec::{detect_shell_async, NativeProcessManager};
use crate::native_fs::{assert_workspace_access, resolve_target_path, FsWatcherManager};
use crate::native_git::{
    discover_repo_instructions, get_git_info, NativeGitInfo, NativeRepoInstruction,
};

pub const STATE_VERSION: u32 = 2;

pub fn default_ignored_names() -> HashSet<&'static str> {
    HashSet::from([
        "node_modules",
        ".git",
        ".hg",
        ".svn",
        ".next",
        ".nuxt",
        ".svelte-kit",
        ".output",
        "dist",
        "dist-electron",
        "target",
        "build",
        "coverage",
        "__pycache__",
        ".venv",
        "venv",
        ".pytest_cache",
        ".mypy_cache",
        ".ruff_cache",
        ".turbo",
        ".vite",
        ".parcel-cache",
        ".cache",
        ".gradle",
        ".idea",
        ".vs",
        ".terraform",
        ".aetheio-trash",
        ".ds_store",
        "thumbs.db",
    ])
}

pub fn is_ignored_name(name: &str, ignored: &HashSet<&'static str>) -> bool {
    if cfg!(windows) {
        let lower = name.to_ascii_lowercase();
        ignored.contains(lower.as_str())
    } else {
        ignored.contains(name)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWorkspaceInfo {
    pub id: String,
    pub root: String,
    pub name: String,
    pub allow_commands: bool,
}

#[derive(Debug, Clone)]
pub struct WorkspaceResolution {
    pub workspace: NativeWorkspaceInfo,
    pub managed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedNativeState {
    pub version: u32,
    pub workspaces: HashMap<String, NativeWorkspaceInfo>,
    pub sessions: HashMap<String, String>,
}

impl Default for PersistedNativeState {
    fn default() -> Self {
        Self {
            version: STATE_VERSION,
            workspaces: HashMap::new(),
            sessions: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStateResponse {
    pub workspaces: HashMap<String, NativeWorkspaceInfo>,
    pub sessions: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeAttachResult {
    pub session_id: String,
    pub workspace: NativeWorkspaceInfo,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvContextOptions {
    pub skip_repo_instructions: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEnvContext {
    pub platform: String,
    pub os_release: String,
    pub arch: String,
    pub shell_kind: String,
    pub shell_name: String,
    pub home_dir: String,
    pub active_root: String,
    pub active_name: String,
    pub is_attached_folder: bool,
    pub allow_commands: bool,
    pub git: NativeGitInfo,
    pub repo_instructions: Vec<NativeRepoInstruction>,
}

pub struct NativeStateManager {
    lock: Mutex<()>,
}

impl NativeStateManager {
    pub fn new() -> Self {
        Self {
            lock: Mutex::new(()),
        }
    }
}

impl Default for NativeStateManager {
    fn default() -> Self {
        Self::new()
    }
}

pub fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data directory: {e}"))
}

fn state_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("native-roots.json"))
}

pub fn require_session_id(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("No active chat.".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn require_workspace_id(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("No folder.".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn workspace_name(root: &str) -> String {
    Path::new(root)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| root.to_string())
}

fn new_workspace(root: String) -> NativeWorkspaceInfo {
    let name = workspace_name(&root);
    NativeWorkspaceInfo {
        id: Uuid::new_v4().to_string(),
        root,
        name,
        allow_commands: true,
    }
}

fn same_root(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn find_workspace_by_root<'a>(
    state: &'a PersistedNativeState,
    root: &str,
) -> Option<&'a NativeWorkspaceInfo> {
    state.workspaces.values().find(|w| same_root(&w.root, root))
}

fn normalize_state(raw: serde_json::Value) -> PersistedNativeState {
    let mut state = PersistedNativeState::default();
    let Some(obj) = raw.as_object() else {
        return state;
    };

    if obj.get("version").and_then(|v| v.as_u64()) == Some(STATE_VERSION as u64)
        && obj.get("workspaces").is_some()
        && obj.get("sessions").is_some()
    {
        if let Some(workspaces) = obj.get("workspaces").and_then(|v| v.as_object()) {
            for entry in workspaces.values() {
                let Some(id) = entry.get("id").and_then(|v| v.as_str()) else {
                    continue;
                };
                let Some(root) = entry.get("root").and_then(|v| v.as_str()) else {
                    continue;
                };
                let name = entry
                    .get("name")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| workspace_name(root));
                let allow_commands = entry
                    .get("allowCommands")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                state.workspaces.insert(
                    id.to_string(),
                    NativeWorkspaceInfo {
                        id: id.to_string(),
                        root: root.to_string(),
                        name,
                        allow_commands,
                    },
                );
            }
        }
        if let Some(sessions) = obj.get("sessions").and_then(|v| v.as_object()) {
            for (session_id, workspace_id) in sessions {
                if let Some(wid) = workspace_id.as_str() {
                    if state.workspaces.contains_key(wid) {
                        state.sessions.insert(session_id.clone(), wid.to_string());
                    }
                }
            }
        }
        return state;
    }

    for (session_id, entry) in obj {
        let Some(root) = entry.get("root").and_then(|v| v.as_str()) else {
            continue;
        };
        let existing_id = find_workspace_by_root(&state, root).map(|w| w.id.clone());
        let wid = match existing_id {
            Some(id) => id,
            None => {
                let ws = new_workspace(root.to_string());
                let id = ws.id.clone();
                state.workspaces.insert(id.clone(), ws);
                id
            }
        };
        if let Some(allow) = entry.get("allowCommands").and_then(|v| v.as_bool()) {
            if let Some(ws) = state.workspaces.get_mut(&wid) {
                ws.allow_commands = allow;
            }
        }
        state.sessions.insert(session_id.clone(), wid);
    }

    state
}

pub async fn read_state(app: &AppHandle) -> Result<PersistedNativeState, String> {
    let path = state_file_path(app)?;
    let raw = match tokio::fs::read_to_string(&path).await {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(PersistedNativeState::default());
        }
        Err(e) => return Err(format!("Failed to read state file: {e}")),
    };
    let parsed = match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(v) => v,
        Err(e) => {
            let ts = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let file_name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "native-roots.json".to_string());
            let backup = path.with_file_name(format!("{file_name}.corrupt.{ts}"));
            let _ = tokio::fs::rename(&path, &backup).await;
            return Err(format!(
                "State file was corrupted and backed up to {}: {e}",
                backup.display()
            ));
        }
    };
    Ok(normalize_state(parsed))
}

async fn write_state(app: &AppHandle, state: &PersistedNativeState) -> Result<(), String> {
    let path = state_file_path(app)?;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create state directory: {e}"))?;
    }
    let json = serde_json::to_string_pretty(state)
        .map_err(|e| format!("Failed to serialize state: {e}"))?;
    let tmp_path = path.with_extension("json.tmp");
    tokio::fs::write(&tmp_path, json)
        .await
        .map_err(|e| format!("Failed to write state: {e}"))?;
    tokio::fs::rename(&tmp_path, &path)
        .await
        .map_err(|e| format!("Failed to commit state: {e}"))?;
    Ok(())
}

async fn mutate_state<T, F>(
    app: &AppHandle,
    mgr: &NativeStateManager,
    mutate: F,
) -> Result<T, String>
where
    F: FnOnce(&mut PersistedNativeState) -> Result<T, String>,
{
    let _guard = mgr.lock.lock().await;
    let mut state = read_state(app).await?;
    let result = mutate(&mut state)?;
    write_state(app, &state).await?;
    Ok(result)
}

fn fnv1a_32(bytes: &[u8]) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for &b in bytes {
        hash ^= b as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

pub fn managed_workspace_dir(app: &AppHandle, session_id: &str) -> Result<PathBuf, String> {
    let id = require_session_id(session_id)?;
    let safe_id: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe_id.is_empty() || safe_id == "." || safe_id == ".." {
        return Err("Invalid chat id.".to_string());
    }
    let prefix: String = safe_id.chars().take(48).collect();
    let dir_name = format!("{prefix}-{:08x}", fnv1a_32(id.as_bytes()));
    Ok(app_data_dir(app)?.join("workspaces").join(dir_name))
}

pub async fn workspace_for_session(
    app: &AppHandle,
    session_id: &str,
    ensure: bool,
) -> Result<WorkspaceResolution, String> {
    let id = require_session_id(session_id)?;
    let state = read_state(app).await?;
    if let Some(wid) = state.sessions.get(&id) {
        if let Some(ws) = state.workspaces.get(wid) {
            return Ok(WorkspaceResolution {
                workspace: ws.clone(),
                managed: false,
            });
        }
    }

    let root = managed_workspace_dir(app, &id)?;
    if ensure {
        tokio::fs::create_dir_all(&root)
            .await
            .map_err(|e| format!("Failed to create workspace directory: {e}"))?;
    }
    Ok(WorkspaceResolution {
        workspace: NativeWorkspaceInfo {
            id: format!("managed:{id}"),
            root: root.to_string_lossy().into_owned(),
            name: "Workspace".to_string(),
            allow_commands: true,
        },
        managed: true,
    })
}

pub async fn workspace_by_id(
    app: &AppHandle,
    workspace_id: &str,
) -> Result<NativeWorkspaceInfo, String> {
    let id = require_workspace_id(workspace_id)?;
    let state = read_state(app).await?;
    state
        .workspaces
        .get(&id)
        .cloned()
        .ok_or_else(|| "That folder is no longer attached.".to_string())
}

pub fn node_platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

pub fn node_arch() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86") {
        "ia32"
    } else {
        std::env::consts::ARCH
    }
}

fn canonicalize_picked_dir(path: PathBuf) -> String {
    let resolved = fs::canonicalize(&path).unwrap_or(path);
    strip_win_verbatim(&resolved)
}

pub fn strip_win_verbatim(path: &Path) -> String {
    let s = path.to_string_lossy().into_owned();
    if cfg!(windows) {
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{stripped}");
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return stripped.to_string();
        }
    }
    s
}

#[tauri::command]
pub async fn native_state(app: AppHandle) -> Result<NativeStateResponse, String> {
    let state = read_state(&app).await?;
    Ok(NativeStateResponse {
        workspaces: state.workspaces,
        sessions: state.sessions,
    })
}

#[tauri::command]
pub async fn native_env_context(
    app: AppHandle,
    session_id: String,
    options: Option<EnvContextOptions>,
) -> Result<NativeEnvContext, String> {
    let res = workspace_for_session(&app, &session_id, true).await?;
    let shell_info = detect_shell_async().await;
    let active_root = res.workspace.root.clone();
    let skip_repo_instructions = options
        .and_then(|o| o.skip_repo_instructions)
        .unwrap_or(false);

    let (git, repo_instructions) = if res.managed {
        (
            NativeGitInfo {
                is_repo: false,
                branch: None,
                detached: false,
                unborn: false,
                has_changes: false,
                branches: Vec::new(),
                missing: None,
            },
            Vec::new(),
        )
    } else {
        let root_path = PathBuf::from(&active_root);
        let git_fut = get_git_info(&root_path);
        if skip_repo_instructions {
            (git_fut.await, Vec::new())
        } else {
            let instr_fut = discover_repo_instructions(&root_path);
            tokio::join!(git_fut, instr_fut)
        }
    };

    let home_dir = dirs::home_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    Ok(NativeEnvContext {
        platform: node_platform().to_string(),
        os_release: os_release_string(),
        arch: node_arch().to_string(),
        shell_kind: shell_info.kind,
        shell_name: shell_info.name,
        home_dir,
        active_root,
        active_name: res.workspace.name,
        is_attached_folder: !res.managed,
        allow_commands: res.workspace.allow_commands,
        git,
        repo_instructions,
    })
}

fn os_release_string() -> String {
    #[cfg(windows)]
    {
        std::env::var("OS").unwrap_or_else(|_| "Windows_NT".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::consts::OS.to_string()
    }
}

#[tauri::command]
pub async fn native_add_folder(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
) -> Result<Option<NativeWorkspaceInfo>, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Add project folder")
        .pick_folder()
        .await;
    let Some(handle) = picked else {
        return Ok(None);
    };
    let root = canonicalize_picked_dir(handle.path().to_path_buf());
    let ws = mutate_state(&app, &mgr, |state| {
        if let Some(existing) = find_workspace_by_root(state, &root) {
            return Ok(existing.clone());
        }
        let created = new_workspace(root);
        state.workspaces.insert(created.id.clone(), created.clone());
        Ok(created)
    })
    .await?;
    Ok(Some(ws))
}

#[tauri::command]
pub async fn native_choose(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
    session_id: String,
) -> Result<Option<NativeAttachResult>, String> {
    let id = require_session_id(&session_id)?;
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Choose a folder for this chat")
        .pick_folder()
        .await;
    let Some(handle) = picked else {
        return Ok(None);
    };
    let root = canonicalize_picked_dir(handle.path().to_path_buf());
    let res = mutate_state(&app, &mgr, |state| {
        let ws = if let Some(existing) = find_workspace_by_root(state, &root) {
            existing.clone()
        } else {
            let created = new_workspace(root);
            state.workspaces.insert(created.id.clone(), created.clone());
            created
        };
        state.sessions.insert(id.clone(), ws.id.clone());
        Ok(NativeAttachResult {
            session_id: id,
            workspace: ws,
        })
    })
    .await?;
    Ok(Some(res))
}

#[tauri::command]
pub async fn native_link(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
    watchers: State<'_, FsWatcherManager>,
    processes: State<'_, NativeProcessManager>,
    session_id: String,
    workspace_id: String,
) -> Result<NativeWorkspaceInfo, String> {
    let id = require_session_id(&session_id)?;
    let target = require_workspace_id(&workspace_id)?;
    let (ws, switched) = mutate_state(&app, &mgr, |state| {
        let ws = state
            .workspaces
            .get(&target)
            .cloned()
            .ok_or_else(|| "That folder is no longer attached.".to_string())?;
        let switched = state
            .sessions
            .insert(id.clone(), ws.id.clone())
            .is_some_and(|prev| prev != ws.id);
        Ok((ws, switched))
    })
    .await?;
    if switched {
        watchers.stop(&id);
        processes.kill_session_processes(&id).await;
    }
    Ok(ws)
}

#[tauri::command]
pub async fn native_unlink(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
    watchers: State<'_, FsWatcherManager>,
    processes: State<'_, NativeProcessManager>,
    session_id: String,
) -> Result<bool, String> {
    let id = require_session_id(&session_id)?;
    watchers.stop(&id);
    processes.kill_session_processes(&id).await;
    mutate_state(&app, &mgr, |state| {
        state.sessions.remove(&id);
        Ok(true)
    })
    .await
}

#[tauri::command]
pub async fn native_remove_workspace(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
    watchers: State<'_, FsWatcherManager>,
    processes: State<'_, NativeProcessManager>,
    workspace_id: String,
) -> Result<bool, String> {
    let id = require_workspace_id(&workspace_id)?;
    let to_stop = mutate_state(&app, &mgr, |state| {
        state.workspaces.remove(&id);
        let matching_sessions: Vec<String> = state
            .sessions
            .iter()
            .filter_map(|(sid, wid)| if wid == &id { Some(sid.clone()) } else { None })
            .collect();
        for sid in &matching_sessions {
            state.sessions.remove(sid);
        }
        Ok(matching_sessions)
    })
    .await?;
    for sid in to_stop {
        watchers.stop(&sid);
        processes.kill_session_processes(&sid).await;
    }
    Ok(true)
}

#[tauri::command]
pub async fn native_allow_commands(
    app: AppHandle,
    mgr: State<'_, NativeStateManager>,
    workspace_id: String,
    allow: bool,
) -> Result<NativeWorkspaceInfo, String> {
    let id = require_workspace_id(&workspace_id)?;
    mutate_state(&app, &mgr, |state| {
        let ws = state
            .workspaces
            .get_mut(&id)
            .ok_or_else(|| "That folder is no longer attached.".to_string())?;
        ws.allow_commands = allow;
        Ok(ws.clone())
    })
    .await
}

async fn reveal_resolved_path(target: &Path) -> Option<String> {
    let meta = match tokio::fs::metadata(target).await {
        Ok(m) => m,
        Err(_) => return Some(format!("Path does not exist: {}", target.display())),
    };

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let target_str = target.to_string_lossy().into_owned();
        let mut cmd = tokio::process::Command::new("explorer.exe");
        cmd.creation_flags(CREATE_NO_WINDOW);
        if meta.is_file() {
            cmd.raw_arg(format!("/select,\"{target_str}\""));
        } else {
            cmd.arg(&target_str);
        }
        match cmd.spawn() {
            Ok(_) => None,
            Err(e) => Some(e.to_string()),
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = tokio::process::Command::new("open");
        if meta.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(target);
        match cmd.spawn() {
            Ok(_) => None,
            Err(e) => Some(e.to_string()),
        }
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let open_target = if meta.is_file() {
            target.parent().unwrap_or(target)
        } else {
            target
        };
        match tokio::process::Command::new("xdg-open")
            .arg(open_target)
            .spawn()
        {
            Ok(_) => None,
            Err(e) => Some(e.to_string()),
        }
    }
}

#[tauri::command]
pub async fn native_reveal(
    app: AppHandle,
    workspace_id: String,
    relative: Option<String>,
) -> Result<Option<String>, String> {
    let ws = workspace_by_id(&app, &workspace_id).await?;
    let base = PathBuf::from(&ws.root);
    let target = resolve_target_path(&base, relative.as_deref().unwrap_or(""))?;
    assert_workspace_access(&base, &target, false)?;
    Ok(reveal_resolved_path(&target).await)
}

#[tauri::command]
pub async fn native_reveal_path(
    app: AppHandle,
    session_id: String,
    target_path: Option<String>,
) -> Result<Option<String>, String> {
    let res = workspace_for_session(&app, &session_id, false).await?;
    let base = PathBuf::from(&res.workspace.root);
    let resolved = resolve_target_path(&base, target_path.as_deref().unwrap_or(""))?;
    assert_workspace_access(&base, &resolved, false)?;
    Ok(reveal_resolved_path(&resolved).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_migration_respects_allow_commands_false() {
        let v1 = serde_json::json!({
            "s1": {
                "root": if cfg!(windows) { r"C:\repo" } else { "/repo" },
                "allowCommands": false
            }
        });
        let state = normalize_state(v1);
        let wid = state.sessions.get("s1").expect("session mapped");
        let ws = state.workspaces.get(wid).expect("workspace created");
        assert!(!ws.allow_commands);
    }
}
