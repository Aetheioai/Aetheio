use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

use crate::native_exec::NativeProcessManager;
use crate::native_state::{
    app_data_dir, default_ignored_names, is_ignored_name, require_session_id, strip_win_verbatim,
    workspace_for_session,
};

const MAX_READ_BYTES: u64 = 32_000_000;
const MAX_WRITE_BYTES: usize = 50_000_000;
const MAX_LIST_ENTRIES: usize = 15_000;
const MAX_LIST_DEPTH: usize = 14;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePathAccessOptions {
    pub allow_external: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeListEntry {
    pub path: String,
    pub size: u64,
    pub modified_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRevertResult {
    pub restored: bool,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeListResult {
    pub entries: Vec<NativeListEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatResult {
    pub exists: bool,
    pub kind: String,
    pub size: u64,
    pub modified_at: f64,
    pub resolved_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeFsChangedEvent {
    pub session_id: String,
    pub root: String,
    pub paths: Vec<String>,
    pub timestamp: u64,
}

struct WatcherEntry {
    _watcher: RecommendedWatcher,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct FsWatcherManager {
    watchers: Mutex<HashMap<String, WatcherEntry>>,
}

impl FsWatcherManager {
    pub fn new() -> Self {
        Self {
            watchers: Mutex::new(HashMap::new()),
        }
    }

    pub fn stop(&self, session_id: &str) {
        if let Ok(mut map) = self.watchers.lock() {
            if let Some(mut entry) = map.remove(session_id) {
                if let Some(tx) = entry.shutdown_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut map) = self.watchers.lock() {
            for (_, mut entry) in map.drain() {
                if let Some(tx) = entry.shutdown_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
    }
}

impl Default for FsWatcherManager {
    fn default() -> Self {
        Self::new()
    }
}

fn system_time_ms(t: SystemTime) -> f64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_windows_drive_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'\\' || bytes[2] == b'/'))
        || value.starts_with(r"\\")
}

fn expand_home(raw: &str) -> String {
    if raw == "~" {
        return dirs::home_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| raw.to_string());
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix(r"~\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().into_owned();
        }
    }
    raw.to_string()
}

pub fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => {
                    out.pop();
                }
                Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                _ => out.push(comp),
            },
            Component::Normal(s) => out.push(s),
        }
    }
    out
}

pub fn resolve_target_path(base_dir: &Path, raw_path: &str) -> Result<PathBuf, String> {
    if raw_path.contains('\0') {
        return Err("Invalid path.".to_string());
    }
    let trimmed = raw_path.trim();
    let cleaned = if trimmed
        .get(..12)
        .is_some_and(|s| s.eq_ignore_ascii_case("workspace://"))
    {
        &trimmed[12..]
    } else {
        trimmed
    };

    if cleaned.is_empty() || cleaned == "." || cleaned == "/workspace" || cleaned == "/workspace/"
    {
        return Ok(lexical_normalize(base_dir));
    }

    let cleaned = cleaned.strip_prefix("/workspace/").unwrap_or(cleaned);
    let expanded = expand_home(cleaned);

    if cfg!(windows) {
        let bytes = expanded.as_bytes();
        if bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] != b'\\'
            && bytes[2] != b'/'
        {
            return Err("Drive-relative paths are not supported; use a full path.".to_string());
        }
    }

    let candidate = if is_windows_drive_path(&expanded) || Path::new(&expanded).is_absolute() {
        PathBuf::from(&expanded)
    } else {
        base_dir.join(&expanded)
    };
    Ok(lexical_normalize(&candidate))
}

pub fn resolve_real_path_or_ancestor(target: &Path) -> PathBuf {
    let abs = lexical_normalize(target);
    if let Ok(real) = fs::canonicalize(&abs) {
        return PathBuf::from(strip_win_verbatim(&real));
    }
    let mut pending = Vec::new();
    let mut current = abs.clone();
    loop {
        let Some(parent) = current.parent().map(|p| p.to_path_buf()) else {
            return abs;
        };
        if let Some(name) = current.file_name() {
            pending.push(name.to_os_string());
        }
        current = parent;
        if let Ok(real_ancestor) = fs::canonicalize(&current) {
            let mut joined = PathBuf::from(strip_win_verbatim(&real_ancestor));
            for seg in pending.into_iter().rev() {
                joined.push(seg);
            }
            return joined;
        }
    }
}

fn normalize_for_prefix_cmp(path: &Path) -> String {
    let s = path.to_string_lossy();
    let trimmed = s.trim_end_matches(['\\', '/']);
    let out = if trimmed.is_empty() { s.as_ref() } else { trimmed };
    if cfg!(windows) {
        out.to_lowercase()
    } else {
        out.to_string()
    }
}

pub fn is_within_workspace_root(base_dir: &Path, target_path: &Path) -> bool {
    let real_root = resolve_real_path_or_ancestor(base_dir);
    let real_target = resolve_real_path_or_ancestor(target_path);
    let root_norm = normalize_for_prefix_cmp(&real_root);
    let target_norm = normalize_for_prefix_cmp(&real_target);
    let sep = std::path::MAIN_SEPARATOR;
    let prefix = if root_norm.ends_with(sep) {
        root_norm.clone()
    } else {
        format!("{root_norm}{sep}")
    };
    target_norm == root_norm || target_norm.starts_with(&prefix)
}

pub fn assert_workspace_access(
    base_dir: &Path,
    resolved: &Path,
    allow_external: bool,
) -> Result<(), String> {
    if allow_external {
        return Ok(());
    }
    if !is_within_workspace_root(base_dir, resolved) {
        return Err(format!(
            "Access outside the active workspace folder requires approval: {}",
            resolved.display()
        ));
    }
    Ok(())
}

pub fn assert_safe_delete_target(target: &Path, app_data: Option<&Path>) -> Result<(), String> {
    let resolved = resolve_real_path_or_ancestor(target);
    if resolved.parent().is_none() {
        return Err(format!(
            "Refusing to delete drive or filesystem root: {}",
            resolved.display()
        ));
    }

    let normalized = resolved
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_lowercase();

    if let Some(home_path) = dirs::home_dir() {
        let home_real = resolve_real_path_or_ancestor(&home_path);
        let home = home_real
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if normalized == home {
            return Err(format!(
                "Refusing to delete the user home directory: {}",
                resolved.display()
            ));
        }
        let sep = std::path::MAIN_SEPARATOR;
        for dir in [".ssh", ".gnupg", ".aws", ".kube"] {
            let candidate = format!("{home}{sep}{dir}");
            if normalized == candidate || normalized.starts_with(&format!("{candidate}{sep}")) {
                return Err(format!(
                    "Refusing to delete protected credential directory: {}",
                    resolved.display()
                ));
            }
        }
    }

    if let Some(ud) = app_data {
        let ud_real = resolve_real_path_or_ancestor(ud);
        let user_data = ud_real
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        let ws_root = ud_real
            .join("workspaces")
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_lowercase();
        if normalized == user_data || normalized == ws_root {
            return Err(format!(
                "Refusing to delete Aetheio application data directory: {}",
                resolved.display()
            ));
        }
    }

    if cfg!(windows) {
        let mut blocked = Vec::new();
        for var in ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"] {
            if let Ok(val) = std::env::var(var) {
                let p = resolve_real_path_or_ancestor(Path::new(&val));
                blocked.push(p.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase());
            }
        }
        let sys_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_string());
        blocked.push(format!("{}\\users", sys_drive.trim_end_matches(['\\', '/']).to_lowercase()));
        for entry in [
            r"c:\windows",
            r"c:\program files",
            r"c:\program files (x86)",
            r"c:\programdata",
            r"c:\users",
        ] {
            blocked.push(entry.to_string());
        }
        if blocked.iter().any(|b| b == &normalized) {
            return Err(format!(
                "Refusing to delete protected Windows system directory: {}",
                resolved.display()
            ));
        }
    } else {
        let blocked = [
            "/etc", "/usr", "/bin", "/sbin", "/var", "/system", "/library", "/home", "/users",
        ];
        if blocked.contains(&normalized.as_str()) {
            return Err(format!(
                "Refusing to delete protected system directory: {}",
                resolved.display()
            ));
        }
    }

    Ok(())
}

fn to_display_relative(root: &Path, absolute: &Path) -> String {
    if let Ok(rel) = absolute.strip_prefix(root) {
        return rel.to_string_lossy().replace('\\', "/");
    }
    absolute.to_string_lossy().into_owned()
}

pub async fn resolve_for_session(
    app: &AppHandle,
    session_id: &str,
    target_path: &str,
    ensure: bool,
    allow_external: bool,
) -> Result<(PathBuf, PathBuf), String> {
    let res = workspace_for_session(app, session_id, ensure).await?;
    let base_dir = PathBuf::from(&res.workspace.root);
    let target = target_path.to_string();
    tokio::task::spawn_blocking(move || {
        let resolved = resolve_target_path(&base_dir, &target)?;
        assert_workspace_access(&base_dir, &resolved, allow_external)?;
        Ok((base_dir, resolved))
    })
    .await
    .map_err(|e| format!("Failed to resolve path: {e}"))?
}

#[tauri::command]
pub async fn native_fs_list(
    app: AppHandle,
    session_id: String,
) -> Result<NativeListResult, String> {
    let res = workspace_for_session(&app, &session_id, false).await?;
    let root = PathBuf::from(&res.workspace.root);
    if res.managed && !root.exists() {
        return Ok(NativeListResult {
            entries: Vec::new(),
            truncated: false,
        });
    }

    tokio::task::spawn_blocking(move || {
        let ignored = default_ignored_names();
        let mut entries = Vec::new();
        let mut truncated = false;

        fn walk(
            root: &Path,
            dir: &Path,
            depth: usize,
            ignored: &HashSet<&'static str>,
            entries: &mut Vec<NativeListEntry>,
            truncated: &mut bool,
        ) {
            if entries.len() >= MAX_LIST_ENTRIES {
                *truncated = true;
                return;
            }
            let Ok(rd) = fs::read_dir(dir) else {
                return;
            };
            let mut items: Vec<_> = rd.flatten().collect();
            items.sort_by_key(|e| e.file_name());
            let mut subdirs = Vec::new();
            for entry in items {
                if entries.len() >= MAX_LIST_ENTRIES {
                    *truncated = true;
                    break;
                }
                let name = entry.file_name();
                if is_ignored_name(name.to_string_lossy().as_ref(), ignored) {
                    continue;
                }
                let abs = entry.path();
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_dir() {
                    if depth < MAX_LIST_DEPTH {
                        subdirs.push(abs);
                    }
                } else if ft.is_file() {
                    if let Ok(stat) = entry.metadata() {
                        entries.push(NativeListEntry {
                            path: to_display_relative(root, &abs),
                            size: stat.len(),
                            modified_at: stat.modified().map(system_time_ms).unwrap_or(0.0),
                        });
                    }
                }
            }
            for sub in subdirs {
                if entries.len() >= MAX_LIST_ENTRIES {
                    *truncated = true;
                    break;
                }
                walk(root, &sub, depth + 1, ignored, entries, truncated);
            }
        }

        walk(&root, &root, 0, &ignored, &mut entries, &mut truncated);
        NativeListResult { entries, truncated }
    })
    .await
    .map_err(|e| format!("Failed to list workspace: {e}"))
}

#[tauri::command]
pub async fn native_fs_stat(
    app: AppHandle,
    session_id: String,
    target_path: String,
    options: Option<NativePathAccessOptions>,
) -> Result<NativeStatResult, String> {
    let allow_external = options.and_then(|o| o.allow_external).unwrap_or(false);
    let (_, resolved) =
        resolve_for_session(&app, &session_id, &target_path, false, allow_external).await?;

    match tokio::fs::metadata(&resolved).await {
        Ok(stat) => {
            let kind = if stat.is_dir() {
                "directory"
            } else if stat.is_file() {
                "file"
            } else {
                "other"
            };
            Ok(NativeStatResult {
                exists: true,
                kind: kind.to_string(),
                size: stat.len(),
                modified_at: stat.modified().map(system_time_ms).unwrap_or(0.0),
                resolved_path: resolved.to_string_lossy().into_owned(),
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(NativeStatResult {
            exists: false,
            kind: "none".to_string(),
            size: 0,
            modified_at: 0.0,
            resolved_path: resolved.to_string_lossy().into_owned(),
        }),
        Err(e) => Err(format!("Failed to stat {}: {e}", resolved.display())),
    }
}

#[tauri::command]
pub async fn native_fs_read(
    app: AppHandle,
    session_id: String,
    target_path: String,
    options: Option<NativePathAccessOptions>,
) -> Result<Vec<u8>, String> {
    let allow_external = options.and_then(|o| o.allow_external).unwrap_or(false);
    let (_, resolved) =
        resolve_for_session(&app, &session_id, &target_path, false, allow_external).await?;

    let stat = tokio::fs::metadata(&resolved)
        .await
        .map_err(|e| format!("Failed to read {}: {e}", resolved.display()))?;
    if !stat.is_file() {
        return Err(format!("Not a file: {}", resolved.display()));
    }
    if stat.len() > MAX_READ_BYTES {
        return Err(format!(
            "File is {} MB; limit is {} MB.",
            (stat.len() as f64 / 1_000_000.0).round(),
            MAX_READ_BYTES / 1_000_000
        ));
    }
    tokio::fs::read(&resolved)
        .await
        .map_err(|e| format!("Failed to read {}: {e}", resolved.display()))
}

pub fn atomic_write_bytes_sync(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid target path: {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create parent directory: {e}"))?;

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", uuid::Uuid::new_v4().simple()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write {}: {e}", path.display()));
    }

    let mut last_err = None;
    for attempt in 0..5 {
        match fs::rename(&tmp_path, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let is_sharing = e.raw_os_error() == Some(32)
                    || e.kind() == std::io::ErrorKind::PermissionDenied;
                last_err = Some(e);
                if is_sharing && attempt < 4 {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                break;
            }
        }
    }
    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "Failed to write {}: {}",
        path.display(),
        last_err.map(|e| e.to_string()).unwrap_or_default()
    ))
}

#[tauri::command]
pub async fn native_fs_write(
    app: AppHandle,
    session_id: String,
    target_path: String,
    bytes: Option<Vec<u8>>,
    content: Option<Vec<u8>>,
    content_base64: Option<String>,
    options: Option<NativePathAccessOptions>,
) -> Result<bool, String> {
    let data = if let Some(b64) = content_base64 {
        let trimmed = b64.trim();
        if (trimmed.len() / 4).saturating_mul(3) > MAX_WRITE_BYTES.saturating_add(3) {
            return Err(format!(
                "Encoded content exceeds write limit of {} MB.",
                MAX_WRITE_BYTES / 1_000_000
            ));
        }
        BASE64
            .decode(trimmed)
            .map_err(|e| format!("Invalid base64 content: {e}"))?
    } else if let Some(c) = content {
        c
    } else if let Some(b) = bytes {
        b
    } else {
        return Err("Missing file content.".to_string());
    };

    if data.len() > MAX_WRITE_BYTES {
        return Err(format!(
            "File is {} MB; write limit is {} MB.",
            (data.len() as f64 / 1_000_000.0).round(),
            MAX_WRITE_BYTES / 1_000_000
        ));
    }
    let allow_external = options.and_then(|o| o.allow_external).unwrap_or(false);
    let (_, resolved) =
        resolve_for_session(&app, &session_id, &target_path, true, allow_external).await?;
    tokio::task::spawn_blocking(move || atomic_write_bytes_sync(&resolved, &data))
        .await
        .map_err(|e| format!("Write failed: {e}"))??;
    Ok(true)
}

#[tauri::command]
pub async fn native_fs_remove(
    app: AppHandle,
    session_id: String,
    target_path: String,
    options: Option<NativePathAccessOptions>,
) -> Result<bool, String> {
    let allow_external = options.and_then(|o| o.allow_external).unwrap_or(false);
    let (_, resolved) =
        resolve_for_session(&app, &session_id, &target_path, false, allow_external).await?;
    let ud = app_data_dir(&app).ok();
    assert_safe_delete_target(&resolved, ud.as_deref())?;

    if let Ok(meta) = tokio::fs::symlink_metadata(&resolved).await {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
            const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
            let attrs = meta.file_attributes();
            let is_dir_link = (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                && (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
            if is_dir_link {
                tokio::fs::remove_dir(&resolved)
                    .await
                    .map_err(|e| format!("Failed to remove link: {e}"))?;
                return Ok(true);
            }
        }
        if meta.is_dir() {
            tokio::fs::remove_dir_all(&resolved)
                .await
                .map_err(|e| format!("Failed to remove directory: {e}"))?;
        } else {
            tokio::fs::remove_file(&resolved)
                .await
                .map_err(|e| format!("Failed to remove file: {e}"))?;
        }
    }
    Ok(true)
}

fn strip_verbatim_prefix(p: &Path) -> String {
    let s = p.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s.into_owned()
}

fn relative_watch_path(root: &Path, path: &Path) -> String {
    let root_norm = strip_verbatim_prefix(root)
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let path_norm = strip_verbatim_prefix(path).replace('\\', "/");

    let matches_prefix = if root_norm.is_empty() {
        false
    } else if cfg!(windows) {
        path_norm.len() >= root_norm.len()
            && path_norm.is_char_boundary(root_norm.len())
            && path_norm[..root_norm.len()].eq_ignore_ascii_case(&root_norm)
            && (path_norm.len() == root_norm.len()
                || path_norm.as_bytes()[root_norm.len()] == b'/')
    } else {
        path_norm.starts_with(&root_norm)
            && (path_norm.len() == root_norm.len()
                || path_norm.as_bytes()[root_norm.len()] == b'/')
    };

    if matches_prefix {
        let rel = path_norm[root_norm.len()..].trim_start_matches('/');
        if rel.is_empty() {
            ".".to_string()
        } else {
            rel.to_string()
        }
    } else {
        ".".to_string()
    }
}

fn is_ignored_watch_rel(rel: &str, ignored: &HashSet<&'static str>) -> bool {
    if rel == "." {
        return false;
    }
    if rel.split('/').any(|seg| is_ignored_name(seg, ignored)) {
        return true;
    }
    let file_name = rel.rsplit('/').next().unwrap_or("");
    let lower = file_name.to_ascii_lowercase();
    lower.ends_with(".tmp") || lower.ends_with(".swp") || lower.ends_with(".swo") || lower.ends_with('~')
}

#[tauri::command]
pub async fn native_fs_watch(
    app: AppHandle,
    watchers: State<'_, FsWatcherManager>,
    session_id: String,
) -> Result<bool, String> {
    let id = require_session_id(&session_id)?;
    let res = workspace_for_session(&app, &id, false).await?;
    let root = PathBuf::from(&res.workspace.root);
    if !tokio::fs::try_exists(&root).await.unwrap_or(false) {
        return Ok(false);
    }

    let pending: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let notify = Arc::new(tokio::sync::Notify::new());
    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();

    let ignored = default_ignored_names();
    let root_for_cb = root.clone();
    let pending_for_cb = Arc::clone(&pending);
    let notify_for_cb = Arc::clone(&notify);

    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        let Ok(event) = res else {
            return;
        };
        if matches!(event.kind, notify::EventKind::Access(_)) {
            return;
        }
        let filtered: Vec<String> = if event.paths.is_empty() {
            vec![".".to_string()]
        } else {
            event
                .paths
                .iter()
                .map(|p| relative_watch_path(&root_for_cb, p))
                .filter(|rel| !is_ignored_watch_rel(rel, &ignored))
                .collect()
        };
        if filtered.is_empty() {
            return;
        }
        let mut guard = match pending_for_cb.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if !guard.contains(".") {
            for rel in filtered {
                if guard.len() >= 60 {
                    guard.clear();
                    guard.insert(".".to_string());
                    break;
                }
                guard.insert(rel);
            }
        }
        drop(guard);
        notify_for_cb.notify_one();
    })
    .map_err(|e| format!("Failed to start watcher: {e}"))?;

    if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
        return Ok(false);
    }

    let app_handle = app.clone();
    let sid_clone = id.clone();
    let root_str = res.workspace.root.clone();
    let pending_for_task = Arc::clone(&pending);

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                _ = notify.notified() => {
                    let deadline = tokio::time::Instant::now() + Duration::from_millis(1000);
                    loop {
                        let now = tokio::time::Instant::now();
                        if now >= deadline {
                            break;
                        }
                        let wait = Duration::from_millis(180).min(deadline - now);
                        tokio::select! {
                            _ = &mut shutdown_rx => return,
                            _ = notify.notified() => {}
                            _ = tokio::time::sleep(wait) => break,
                        }
                    }
                    let paths: Vec<String> = {
                        let Ok(mut guard) = pending_for_task.lock() else {
                            continue;
                        };
                        if guard.is_empty() {
                            continue;
                        }
                        let list: Vec<String> = guard.iter().cloned().collect();
                        guard.clear();
                        list
                    };
                    let _ = app_handle.emit("native:fs:changed", NativeFsChangedEvent {
                        session_id: sid_clone.clone(),
                        root: root_str.clone(),
                        paths,
                        timestamp: now_epoch_ms(),
                    });
                }
            }
        }
    });

    if let Ok(mut map) = watchers.watchers.lock() {
        if let Some(mut old) = map.insert(
            id,
            WatcherEntry {
                _watcher: watcher,
                shutdown_tx: Some(shutdown_tx),
            },
        ) {
            if let Some(tx) = old.shutdown_tx.take() {
                let _ = tx.send(());
            }
        }
    }

    Ok(true)
}

#[tauri::command]
pub async fn native_fs_unwatch(
    watchers: State<'_, FsWatcherManager>,
    session_id: String,
) -> Result<bool, String> {
    let id = require_session_id(&session_id)?;
    watchers.stop(&id);
    Ok(true)
}

#[tauri::command]
pub async fn native_fs_delete_workspace(
    app: AppHandle,
    watchers: State<'_, FsWatcherManager>,
    processes: State<'_, NativeProcessManager>,
    session_id: String,
) -> Result<bool, String> {
    let id = require_session_id(&session_id)?;
    watchers.stop(&id);
    processes.kill_session_processes(&id).await;
    let res = workspace_for_session(&app, &id, false).await?;
    if !res.managed {
        return Ok(false);
    }
    let root = PathBuf::from(&res.workspace.root);
    if tokio::fs::try_exists(&root).await.unwrap_or(false) {
        tokio::fs::remove_dir_all(&root)
            .await
            .map_err(|e| format!("Failed to delete workspace: {e}"))?;
    }
    Ok(true)
}

/// Restores one file to the baseline captured at the start of the session.
///
/// `git checkout -- <path>` was wrong for this control: it reverts to HEAD,
/// discarding edits the user made before the session, and in a non-repo folder
/// it deletes the file outright. The session baseline is what "revert this file"
/// means, and the checkpoint already holds it.
#[tauri::command]
pub async fn native_revert_file(
    app: AppHandle,
    session_id: String,
    relative_path: String,
    message_id: Option<String>,
) -> Result<NativeRevertResult, String> {
    let sid = require_session_id(&session_id)?;
    let res = workspace_for_session(&app, &sid, false).await?;
    let data_dir = app_data_dir(&app)?;
    let root = PathBuf::from(&res.workspace.root);
    let rel = relative_path.trim().to_string();
    if rel.is_empty() {
        return Err("A file path is required.".to_string());
    }

    // A mutating restore must not race a live turn's writes.
    let _barrier = crate::agent::checkpoints::restore_barrier()
        .write()
        .await;

    tokio::task::spawn_blocking(move || {
        crate::agent::checkpoints::revert_file(
            &data_dir,
            &sid,
            &root,
            &rel,
            message_id.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("Revert task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_jail_resolves_and_blocks_escapes() {
        let base = std::env::temp_dir().join("aetheio_jail_test");
        let _ = fs::create_dir_all(base.join("sub"));

        let inside = resolve_target_path(&base, "sub/file.txt").unwrap();
        assert!(assert_workspace_access(&base, &inside, false).is_ok());

        let virtual_ws = resolve_target_path(&base, "/workspace/sub/file.txt").unwrap();
        assert_eq!(virtual_ws, inside);

        let escaped = resolve_target_path(&base, "../outside.txt").unwrap();
        assert!(assert_workspace_access(&base, &escaped, false).is_err());
        assert!(assert_workspace_access(&base, &escaped, true).is_ok());

        assert!(resolve_target_path(&base, "bad\0path").is_err());
        if cfg!(windows) {
            assert!(resolve_target_path(&base, "C:relative.txt").is_err());
        }

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn safe_delete_target_blocks_critical_paths() {
        let root = if cfg!(windows) {
            Path::new(r"C:\")
        } else {
            Path::new("/")
        };
        assert!(assert_safe_delete_target(root, None).is_err());

        if let Some(home) = dirs::home_dir() {
            assert!(assert_safe_delete_target(&home, None).is_err());
            assert!(assert_safe_delete_target(&home.join(".ssh"), None).is_err());
        }
    }

    #[test]
    fn lexical_normalize_preserves_root_and_utf8_resolve_does_not_panic() {
        if cfg!(windows) {
            assert_eq!(
                lexical_normalize(Path::new(r"C:\..\..\..")),
                PathBuf::from(r"C:\")
            );
        } else {
            assert_eq!(lexical_normalize(Path::new("/../../..")), PathBuf::from("/"));
        }

        let base = PathBuf::from(if cfg!(windows) { r"C:\work" } else { "/work" });
        let utf8_path = "äöüäöüäöüäöü/file.txt";
        let resolved = resolve_target_path(&base, utf8_path).unwrap();
        assert_eq!(resolved, base.join(utf8_path));
    }
}
