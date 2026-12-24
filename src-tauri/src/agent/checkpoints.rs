use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::storage::sanitize_session_id;

const CHECKPOINTS_ROOT_DIR: &str = "agent_checkpoints";
const BLOBS_DIR: &str = "blobs";
const MANIFESTS_DIR: &str = "manifests";
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_FILES: usize = 2_000;
const MAX_CHECKPOINTS_PER_SESSION: usize = 50;
const MAX_TOTAL_CHECKPOINT_BYTES: u64 = 250 * 1024 * 1024;

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".cache",
    "__pycache__",
    ".venv",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub hash: String,
    pub size: u64,
    /// Last-write time in millis. Lets diff/restore skip re-hashing files that
    /// obviously did not change; 0 (older manifests) always falls back to hashing.
    #[serde(default)]
    pub mtime: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointManifest {
    pub id: String,
    pub session_id: String,
    pub message_id: String,
    pub workspace_root: String,
    pub created_at: i64,
    pub files: BTreeMap<String, FileEntry>,
    pub skipped_files: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointSummary {
    pub id: String,
    pub session_id: String,
    pub message_id: String,
    pub workspace_root: String,
    pub created_at: i64,
    pub file_count: usize,
    pub skipped_files: usize,
}

impl From<&CheckpointManifest> for CheckpointSummary {
    fn from(m: &CheckpointManifest) -> Self {
        Self {
            id: m.id.clone(),
            session_id: m.session_id.clone(),
            message_id: m.message_id.clone(),
            workspace_root: m.workspace_root.clone(),
            created_at: m.created_at,
            file_count: m.files.len(),
            skipped_files: m.skipped_files,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiff {
    pub message_id: String,
    pub modified: Vec<String>,
    pub added: Vec<String>,
    pub deleted: Vec<String>,
    /// True when the snapshot for this message no longer exists (pruned by
    /// retention). Undo then reverts chat history only, and the UI says so
    /// instead of claiming files were restored.
    #[serde(default)]
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointRestoreResult {
    pub message_id: String,
    pub restored: usize,
    pub deleted: usize,
    pub skipped: usize,
    pub removed_checkpoints: usize,
}

#[derive(Debug, Clone, Default)]
pub struct CheckpointManager;

fn global_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Serializes workspace restores against live tool mutations.
///
/// `global_lock` only orders checkpoint operations against each other; a running
/// turn or sub-agent can still write files underneath a restore. Mutating tools
/// take a read guard, restore takes the write guard.
pub fn restore_barrier() -> &'static tokio::sync::RwLock<()> {
    static BARRIER: OnceLock<tokio::sync::RwLock<()>> = OnceLock::new();
    BARRIER.get_or_init(|| tokio::sync::RwLock::new(()))
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn session_dir(app_data_dir: &Path, session_id: &str) -> PathBuf {
    app_data_dir
        .join(CHECKPOINTS_ROOT_DIR)
        .join(sanitize_session_id(session_id))
}

fn blobs_dir(session_root: &Path) -> PathBuf {
    session_root.join(BLOBS_DIR)
}

fn manifests_dir(session_root: &Path) -> PathBuf {
    session_root.join(MANIFESTS_DIR)
}

fn is_ignored_dir_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    IGNORED_DIRS.iter().any(|ignored| *ignored == lower)
}

/// Whether a workspace file could have been captured by a checkpoint scan.
///
/// Restore deletes current files that the target manifest does not list. Any
/// file the scan refused to record — too large, unreadable, inside an ignored
/// directory — must be exempt, or undoing a turn silently deletes a user's
/// large asset.
fn is_trackable_file(rel_path: &str, size: u64) -> bool {
    if size > MAX_FILE_BYTES {
        return false;
    }
    let mut parts = rel_path.split('/');
    // The last segment is the file name; only directory segments can be ignored.
    let dirs = parts.clone().count().saturating_sub(1);
    for dir in parts.by_ref().take(dirs) {
        if is_ignored_dir_name(dir) {
            return false;
        }
    }
    true
}

fn file_mtime_millis(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory {}: {e}", parent.display()))?;
    }
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid target path: {}", path.display()))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("checkpoint");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", Uuid::new_v4()));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to write temp file {}: {e}", tmp_path.display()));
    }
    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Failed to replace target file {}: {e}",
            path.display()
        ));
    }
    Ok(())
}

fn store_blob(blobs_root: &Path, hash: &str, bytes: &[u8]) -> Result<(), String> {
    let blob_path = blobs_root.join(hash);
    if blob_path.exists() {
        return Ok(());
    }
    atomic_write_bytes(&blob_path, bytes)
}

fn is_valid_blob_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validate_relative_path(rel_path: &str) -> Result<PathBuf, String> {
    if rel_path.is_empty() || rel_path.contains('\0') {
        return Err(format!("Invalid checkpoint path: {rel_path:?}"));
    }
    let normalized = rel_path.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(format!("Absolute path is not allowed: {rel_path}"));
    }
    // Reject Windows drive-letter prefixes such as "C:/..." even on non-Windows hosts.
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("Drive-qualified path is not allowed: {rel_path}"));
    }

    let mut clean = PathBuf::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            return Err(format!("Non-canonical checkpoint path rejected: {rel_path}"));
        }
        if part == ".." {
            return Err(format!("Path traversal rejected: {rel_path}"));
        }
        clean.push(part);
    }
    for comp in clean.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("Unsafe checkpoint path rejected: {rel_path}")),
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(format!("Empty checkpoint path rejected: {rel_path}"));
    }
    Ok(clean)
}

fn resolve_safe_workspace_path(workspace_root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let clean_rel = validate_relative_path(rel_path)?;
    let canon_root = fs::canonicalize(workspace_root)
        .map_err(|e| format!("Failed to resolve workspace root {}: {e}", workspace_root.display()))?;
    let target = canon_root.join(&clean_rel);

    // Ensure no existing ancestor or target escapes workspace_root via symlinks.
    let mut probe = target.as_path();
    while !probe.exists() {
        match probe.parent() {
            Some(parent) => probe = parent,
            None => break,
        }
    }
    if probe.exists() {
        let canon_probe = fs::canonicalize(probe)
            .map_err(|e| format!("Failed to resolve path {}: {e}", probe.display()))?;
        if !canon_probe.starts_with(&canon_root) {
            return Err(format!("Path escapes workspace root: {rel_path}"));
        }
    }

    Ok(target)
}

fn normalize_rel_path(path: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(s) => {
                let text = s
                    .to_str()
                    .ok_or_else(|| format!("Non-UTF-8 path skipped: {}", path.display()))?;
                parts.push(text);
            }
            _ => return Err(format!("Unexpected path component in {}", path.display())),
        }
    }
    Ok(parts.join("/"))
}

struct ScannedFile {
    rel_path: String,
    abs_path: PathBuf,
    size: u64,
    mtime: i64,
}

fn scan_workspace(workspace_root: &Path) -> Result<(Vec<ScannedFile>, usize), String> {
    if !workspace_root.exists() {
        return Err(format!(
            "Workspace root does not exist: {}",
            workspace_root.display()
        ));
    }
    if !workspace_root.is_dir() {
        return Err(format!(
            "Workspace root is not a directory: {}",
            workspace_root.display()
        ));
    }

    let mut files = Vec::new();
    let mut skipped = 0usize;
    let mut stack = vec![workspace_root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(_) => {
                skipped += 1;
                continue;
            }
        };
        for entry_res in entries {
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            let file_type = match entry.file_type() {
                Ok(ft) => ft,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                let name = entry.file_name();
                if let Some(name_str) = name.to_str() {
                    if is_ignored_dir_name(name_str) {
                        continue;
                    }
                }
                stack.push(path);
                continue;
            }
            if !file_type.is_file() {
                continue;
            }
            if files.len() >= MAX_FILES {
                skipped += 1;
                continue;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            let size = meta.len();
            if size > MAX_FILE_BYTES {
                skipped += 1;
                continue;
            }
            let rel = match path.strip_prefix(workspace_root) {
                Ok(r) => r,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            let rel_path = match normalize_rel_path(rel) {
                Ok(s) => s,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            files.push(ScannedFile {
                rel_path,
                abs_path: path,
                size,
                mtime: file_mtime_millis(&meta),
            });
        }
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok((files, skipped))
}

fn load_manifests(session_root: &Path) -> Result<Vec<(PathBuf, CheckpointManifest)>, String> {
    let dir = manifests_dir(session_root);
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let rd = fs::read_dir(&dir)
        .map_err(|e| format!("Failed to read checkpoints directory {}: {e}", dir.display()))?;
    let mut out = Vec::new();
    for entry_res in rd {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => continue,
        };
        if let Ok(manifest) = serde_json::from_str::<CheckpointManifest>(&raw) {
            out.push((path, manifest));
        }
    }
    out.sort_by(|a, b| {
        a.1.created_at
            .cmp(&b.1.created_at)
            .then_with(|| a.1.id.cmp(&b.1.id))
    });
    Ok(out)
}

fn prune_unreferenced_blobs(
    session_root: &Path,
    remaining_manifests: &[(PathBuf, CheckpointManifest)],
) {
    let blobs_root = blobs_dir(session_root);
    if !blobs_root.exists() {
        return;
    }
    let mut referenced: BTreeSet<&str> = BTreeSet::new();
    for (_, manifest) in remaining_manifests {
        for entry in manifest.files.values() {
            referenced.insert(entry.hash.as_str());
        }
    }
    if let Ok(rd) = fs::read_dir(&blobs_root) {
        for entry in rd.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let keep = path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| referenced.contains(name));
            if !keep {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in rd.flatten() {
        let p = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                total = total.saturating_add(dir_size_bytes(&p));
            }
        }
    }
    total
}

fn prune_retention(
    app_data_dir: &Path,
    current_session_root: &Path,
    max_per_session: usize,
    max_total_bytes: u64,
) {
    let mut session_manifests = match load_manifests(current_session_root) {
        Ok(m) => m,
        Err(_) => return,
    };
    if session_manifests.len() > max_per_session {
        let drop_count = session_manifests.len() - max_per_session;
        for (manifest_path, _) in &session_manifests[..drop_count] {
            let _ = fs::remove_file(manifest_path);
        }
        session_manifests.drain(..drop_count);
    }
    prune_unreferenced_blobs(current_session_root, &session_manifests);

    let root = app_data_dir.join(CHECKPOINTS_ROOT_DIR);
    let mut total_bytes = dir_size_bytes(&root);
    if total_bytes <= max_total_bytes {
        return;
    }

    let mut session_bytes: BTreeMap<PathBuf, u64> = BTreeMap::new();
    let Ok(rd) = fs::read_dir(&root) else {
        return;
    };
    let mut all_manifests: Vec<(PathBuf, PathBuf, CheckpointManifest)> = Vec::new();
    for entry in rd.flatten() {
        let s_root = entry.path();
        if !s_root.is_dir() {
            continue;
        }
        session_bytes.insert(s_root.clone(), dir_size_bytes(&s_root));
        if let Ok(list) = load_manifests(&s_root) {
            for (m_path, manifest) in list {
                all_manifests.push((s_root.clone(), m_path, manifest));
            }
        }
    }
    all_manifests.sort_by(|a, b| {
        a.2.created_at
            .cmp(&b.2.created_at)
            .then_with(|| a.2.id.cmp(&b.2.id))
    });

    for (s_root, m_path, _) in all_manifests {
        if total_bytes <= max_total_bytes {
            break;
        }
        let before = session_bytes.get(&s_root).copied().unwrap_or(0);
        let _ = fs::remove_file(&m_path);
        if let Ok(remaining) = load_manifests(&s_root) {
            prune_unreferenced_blobs(&s_root, &remaining);
        }
        let after = dir_size_bytes(&s_root);
        session_bytes.insert(s_root, after);
        total_bytes = total_bytes.saturating_sub(before.saturating_sub(after));
    }
}

/// Restores a single file to its session baseline.
///
/// The baseline is the earliest checkpoint in the session that recorded the
/// path. If that baseline has the file, the blob is written back; if the path
/// did not exist in the baseline, it is removed. Returns `Ok(false)` when the
/// session has no usable baseline — deleting a file with no snapshot would be
/// unrecoverable.
pub fn revert_file(
    app_data_dir: &Path,
    session_id: &str,
    workspace_root: &Path,
    relative_path: &str,
    message_id: Option<&str>,
) -> Result<crate::native_fs::NativeRevertResult, String> {
    let sid = session_id.trim();
    if sid.is_empty() {
        return Err("Session id is required.".to_string());
    }
    let clean_rel = validate_relative_path(relative_path)?;
    let rel_key = clean_rel.to_string_lossy().replace('\\', "/");

    let _guard = global_lock()
        .lock()
        .map_err(|_| "Checkpoint lock poisoned.".to_string())?;

    let s_root = session_dir(app_data_dir, sid);
    let b_root = blobs_dir(&s_root);
    let manifests = load_manifests(&s_root)?;

    // Prefer the checkpoint for the given message; otherwise the earliest one
    // in the session, which is the state before the agent touched anything.
    let baseline = match message_id.map(str::trim).filter(|m| !m.is_empty()) {
        Some(mid) => manifests
            .iter()
            .find(|(_, m)| m.message_id == mid)
            .map(|(_, m)| m),
        None => manifests.first().map(|(_, m)| m),
    };
    let Some(baseline) = baseline else {
        return Ok(crate::native_fs::NativeRevertResult {
            restored: false,
            deleted: false,
        });
    };

    let canon_root = fs::canonicalize(workspace_root).map_err(|e| {
        format!(
            "Failed to resolve workspace root {}: {e}",
            workspace_root.display()
        )
    })?;

    let entry = baseline.files.get(&rel_key);
    if let Some(entry) = entry {
        if !is_valid_blob_hash(&entry.hash) {
            return Err(format!("Invalid blob hash in checkpoint for {rel_key}"));
        }
        let target = resolve_safe_workspace_path(&canon_root, &rel_key)?;
        let bytes = fs::read(b_root.join(&entry.hash))
            .map_err(|e| format!("Checkpoint blob for {rel_key} is missing: {e}"))?;
        atomic_write_bytes(&target, &bytes)?;
        return Ok(crate::native_fs::NativeRevertResult {
            restored: true,
            deleted: false,
        });
    }

    // Not in the baseline. Only delete when the baseline is complete enough to
    // trust "absent" — an incomplete snapshot cannot prove the file is new.
    if baseline.skipped_files > 0 {
        return Err(format!(
            "Cannot revert \"{rel_key}\": the session snapshot was incomplete, so its absence there is not proof the file was added in this session."
        ));
    }
    let target = resolve_safe_workspace_path(&canon_root, &rel_key)?;
    if !target.exists() {
        return Ok(crate::native_fs::NativeRevertResult {
            restored: false,
            deleted: false,
        });
    }
    if fs::symlink_metadata(&target)
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return Err(format!("Cannot revert directory \"{rel_key}\"."));
    }
    fs::remove_file(&target).map_err(|e| format!("Failed to remove untracked file \"{rel_key}\": {e}"))?;
    remove_empty_parent_dirs(&target, &canon_root);
    Ok(crate::native_fs::NativeRevertResult {
        restored: false,
        deleted: true,
    })
}

fn remove_empty_parent_dirs(path: &Path, stop_at: &Path) {
    let mut current = path.parent();
    while let Some(dir) = current {
        if dir == stop_at || !dir.starts_with(stop_at) {
            break;
        }
        if fs::remove_dir(dir).is_err() {
            break;
        }
        current = dir.parent();
    }
}

impl CheckpointManager {
    pub fn new() -> Self {
        Self
    }

    pub fn create_checkpoint(
        &self,
        app_data_dir: &Path,
        session_id: &str,
        message_id: &str,
        workspace_root: &Path,
    ) -> Result<CheckpointSummary, String> {
        let sid = session_id.trim();
        let mid = message_id.trim();
        if sid.is_empty() {
            return Err("Session id is required for checkpoint creation.".to_string());
        }
        if mid.is_empty() {
            return Err("Message id is required for checkpoint creation.".to_string());
        }

        let _guard = global_lock()
            .lock()
            .map_err(|_| "Checkpoint lock poisoned.".to_string())?;

        let canon_root = fs::canonicalize(workspace_root)
            .map_err(|e| format!("Failed to resolve workspace root {}: {e}", workspace_root.display()))?;
        let (scanned, mut skipped_files) = scan_workspace(&canon_root)?;

        let s_root = session_dir(app_data_dir, sid);
        let b_root = blobs_dir(&s_root);
        let m_root = manifests_dir(&s_root);
        fs::create_dir_all(&b_root)
            .map_err(|e| format!("Failed to create blobs directory {}: {e}", b_root.display()))?;
        fs::create_dir_all(&m_root).map_err(|e| {
            format!(
                "Failed to create manifests directory {}: {e}",
                m_root.display()
            )
        })?;

        let mut files = BTreeMap::new();
        for item in scanned {
            let bytes = match fs::read(&item.abs_path) {
                Ok(b) => b,
                Err(_) => {
                    skipped_files += 1;
                    continue;
                }
            };
            let hash = sha256_hex(&bytes);
            store_blob(&b_root, &hash, &bytes)?;
            files.insert(
                item.rel_path,
                FileEntry {
                    hash,
                    size: bytes.len() as u64,
                    mtime: item.mtime,
                },
            );
        }

        let existing = load_manifests(&s_root)?;
        // A retry reuses the same user-message id. The first snapshot is the
        // pristine pre-turn state, which is what undo must restore, so keep it
        // instead of overwriting it with the already-mutated workspace.
        if let Some((_, first)) = existing.iter().find(|(_, m)| m.message_id == mid) {
            return Ok(CheckpointSummary::from(first));
        }
        let max_created = existing.iter().map(|(_, m)| m.created_at).max().unwrap_or(0);
        let created_at = now_millis().max(max_created + 1);
        let id = Uuid::new_v4().to_string();

        let manifest = CheckpointManifest {
            id: id.clone(),
            session_id: sid.to_string(),
            message_id: mid.to_string(),
            workspace_root: canon_root.to_string_lossy().into_owned(),
            created_at,
            files,
            skipped_files,
        };
        let json = serde_json::to_vec(&manifest)
            .map_err(|e| format!("Failed to serialize checkpoint manifest: {e}"))?;
        let manifest_path = m_root.join(format!("{id}.json"));
        atomic_write_bytes(&manifest_path, &json)?;

        prune_retention(
            app_data_dir,
            &s_root,
            MAX_CHECKPOINTS_PER_SESSION,
            MAX_TOTAL_CHECKPOINT_BYTES,
        );

        Ok(CheckpointSummary::from(&manifest))
    }

    pub fn list_checkpoints(
        &self,
        app_data_dir: &Path,
        session_id: &str,
    ) -> Result<Vec<CheckpointSummary>, String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return Ok(Vec::new());
        }
        let _guard = global_lock()
            .lock()
            .map_err(|_| "Checkpoint lock poisoned.".to_string())?;
        let s_root = session_dir(app_data_dir, sid);
        let manifests = load_manifests(&s_root)?;
        Ok(manifests
            .iter()
            .map(|(_, m)| CheckpointSummary::from(m))
            .collect())
    }

    pub fn diff_checkpoint(
        &self,
        app_data_dir: &Path,
        session_id: &str,
        message_id: &str,
    ) -> Result<CheckpointDiff, String> {
        let sid = session_id.trim();
        let mid = message_id.trim();
        if sid.is_empty() || mid.is_empty() {
            return Err("Session id and message id are required.".to_string());
        }

        let _guard = global_lock()
            .lock()
            .map_err(|_| "Checkpoint lock poisoned.".to_string())?;

        let s_root = session_dir(app_data_dir, sid);
        let manifests = load_manifests(&s_root)?;
        let Some((_, target)) = manifests.iter().rfind(|(_, m)| m.message_id == mid) else {
            // Retention dropped this snapshot; the message still offers undo.
            return Ok(CheckpointDiff {
                message_id: mid.to_string(),
                modified: Vec::new(),
                added: Vec::new(),
                deleted: Vec::new(),
                missing: true,
            });
        };

        let workspace_root = PathBuf::from(&target.workspace_root);
        let canon_root = fs::canonicalize(&workspace_root).map_err(|e| {
            format!(
                "Failed to resolve workspace root {}: {e}",
                workspace_root.display()
            )
        })?;
        let (current_files, _) = scan_workspace(&canon_root)?;
        let current_map: BTreeMap<String, ScannedFile> = current_files
            .into_iter()
            .map(|f| (f.rel_path.clone(), f))
            .collect();

        let mut modified = Vec::new();
        let mut deleted = Vec::new();
        let mut added = Vec::new();

        for (rel_path, entry) in &target.files {
            match current_map.get(rel_path) {
                None => deleted.push(rel_path.clone()),
                Some(cur) => {
                    if cur.size != entry.size {
                        modified.push(rel_path.clone());
                    } else if entry.mtime != 0 && cur.mtime == entry.mtime {
                        // Same size and untouched since the snapshot: cannot differ.
                    } else if let Ok(bytes) = fs::read(&cur.abs_path) {
                        if sha256_hex(&bytes) != entry.hash {
                            modified.push(rel_path.clone());
                        }
                    } else {
                        modified.push(rel_path.clone());
                    }
                }
            }
        }

        for rel_path in current_map.keys() {
            if !target.files.contains_key(rel_path) {
                added.push(rel_path.clone());
            }
        }

        Ok(CheckpointDiff {
            message_id: mid.to_string(),
            modified,
            added,
            deleted,
            missing: false,
        })
    }

    pub fn restore_checkpoint(
        &self,
        app_data_dir: &Path,
        session_id: &str,
        message_id: &str,
    ) -> Result<CheckpointRestoreResult, String> {
        let sid = session_id.trim();
        let mid = message_id.trim();
        if sid.is_empty() || mid.is_empty() {
            return Err("Session id and message id are required.".to_string());
        }

        let _guard = global_lock()
            .lock()
            .map_err(|_| "Checkpoint lock poisoned.".to_string())?;

        let s_root = session_dir(app_data_dir, sid);
        let b_root = blobs_dir(&s_root);
        let manifests = load_manifests(&s_root)?;
        let target_idx = manifests
            .iter()
            .rposition(|(_, m)| m.message_id == mid)
            .ok_or_else(|| format!("Checkpoint not found for message id: {mid}"))?;
        let target = &manifests[target_idx].1;

        let workspace_root = PathBuf::from(&target.workspace_root);
        let canon_root = fs::canonicalize(&workspace_root).map_err(|e| {
            format!(
                "Failed to resolve workspace root {}: {e}",
                workspace_root.display()
            )
        })?;

        // Validate every path in the manifest before mutating the workspace.
        let mut validated_entries = Vec::with_capacity(target.files.len());
        for (rel_path, entry) in &target.files {
            if !is_valid_blob_hash(&entry.hash) {
                return Err(format!("Invalid blob hash in checkpoint for {rel_path}"));
            }
            let safe_target = resolve_safe_workspace_path(&canon_root, rel_path)?;
            validated_entries.push((rel_path, entry, safe_target));
        }

        let (current_files, _) = scan_workspace(&canon_root)?;
        let mut restored = 0usize;
        let mut deleted = 0usize;
        let mut skipped = 0usize;
        // A snapshot that skipped anything is an incomplete picture of the
        // workspace, so "not in the manifest" cannot be trusted to mean "added
        // since". Restore writes files back but deletes nothing.
        let may_delete_untracked = target.skipped_files == 0;

        for (_rel_path, entry, target_path) in validated_entries {
            if let Ok(meta) = fs::metadata(&target_path) {
                if meta.is_file() && meta.len() == entry.size {
                    if entry.mtime != 0 && file_mtime_millis(&meta) == entry.mtime {
                        continue;
                    }
                    if let Ok(existing_bytes) = fs::read(&target_path) {
                        if sha256_hex(&existing_bytes) == entry.hash {
                            continue;
                        }
                    }
                }
            }
            let blob_path = b_root.join(&entry.hash);
            let bytes = match fs::read(&blob_path) {
                Ok(b) => b,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            atomic_write_bytes(&target_path, &bytes)?;
            restored += 1;
        }

        for cur in current_files {
            if target.files.contains_key(&cur.rel_path) {
                continue;
            }
            // Files the snapshot never recorded (too large, over the file cap,
            // unreadable) are not "added since" — deleting them loses user data.
            if !may_delete_untracked || !is_trackable_file(&cur.rel_path, cur.size) {
                skipped += 1;
                continue;
            }
            let safe_path = resolve_safe_workspace_path(&canon_root, &cur.rel_path)?;
            match fs::remove_file(&safe_path) {
                Ok(()) => {
                    deleted += 1;
                    remove_empty_parent_dirs(&safe_path, &canon_root);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => {
                    skipped += 1;
                }
            }
        }

        let mut removed_checkpoints = 0usize;
        for (manifest_path, _) in &manifests[target_idx..] {
            if fs::remove_file(manifest_path).is_ok() {
                removed_checkpoints += 1;
            }
        }
        prune_unreferenced_blobs(&s_root, &manifests[..target_idx]);

        Ok(CheckpointRestoreResult {
            message_id: mid.to_string(),
            restored,
            deleted,
            skipped,
            removed_checkpoints,
        })
    }

    pub fn clear_session(&self, app_data_dir: &Path, session_id: &str) -> Result<(), String> {
        let sid = session_id.trim();
        if sid.is_empty() {
            return Ok(());
        }
        let _guard = global_lock()
            .lock()
            .map_err(|_| "Checkpoint lock poisoned.".to_string())?;
        let s_root = session_dir(app_data_dir, sid);
        if s_root.exists() {
            fs::remove_dir_all(&s_root)
                .map_err(|e| format!("Failed to remove checkpoints for session {sid}: {e}"))?;
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn checkpoint_list(
    app: AppHandle,
    session_id: String,
) -> Result<Vec<CheckpointSummary>, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    tokio::task::spawn_blocking(move || CheckpointManager::new().list_checkpoints(&data_dir, &session_id))
        .await
        .map_err(|e| format!("Failed to list checkpoints: {e}"))?
}

#[tauri::command]
pub async fn checkpoint_diff(
    app: AppHandle,
    session_id: String,
    message_id: String,
) -> Result<CheckpointDiff, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    tokio::task::spawn_blocking(move || {
        CheckpointManager::new().diff_checkpoint(&data_dir, &session_id, &message_id)
    })
    .await
    .map_err(|e| format!("Failed to diff checkpoint: {e}"))?
}

#[tauri::command]
pub async fn checkpoint_restore(
    app: AppHandle,
    session_id: String,
    message_id: String,
) -> Result<CheckpointRestoreResult, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    // Blocks until in-flight mutating tool calls finish, and keeps new ones out
    // for the duration of the restore.
    let _barrier = restore_barrier().write().await;
    tokio::task::spawn_blocking(move || {
        CheckpointManager::new().restore_checkpoint(&data_dir, &session_id, &message_id)
    })
    .await
    .map_err(|e| format!("Failed to restore checkpoint: {e}"))?
}

fn sha256_hex(input: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in padded.chunks_exact(64) {
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let mut a = h[0];
        let mut b = h[1];
        let mut c = h[2];
        let mut d = h[3];
        let mut e = h[4];
        let mut f = h[5];
        let mut g = h[6];
        let mut hh = h[7];

        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut hex = String::with_capacity(64);
    for word in h {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{word:08x}");
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("aetheio_ckpt_{label}_{}", Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn round_trip_create_diff_restore() {
        let app_data = TempDir::new("app");
        let ws = TempDir::new("ws");
        fs::create_dir_all(ws.path().join("src")).unwrap();
        fs::write(ws.path().join("a.txt"), "hello").unwrap();
        fs::write(ws.path().join("src/b.txt"), "world").unwrap();

        let mgr = CheckpointManager::new();
        let cp1 = mgr
            .create_checkpoint(app_data.path(), "sess-1", "msg-1", ws.path())
            .unwrap();
        assert_eq!(cp1.file_count, 2);
        assert_eq!(cp1.skipped_files, 0);

        // Mutate workspace: modify a.txt, delete src/b.txt, add src/c.txt
        fs::write(ws.path().join("a.txt"), "hello modified").unwrap();
        fs::remove_file(ws.path().join("src/b.txt")).unwrap();
        fs::write(ws.path().join("src/c.txt"), "new file").unwrap();

        let cp2 = mgr
            .create_checkpoint(app_data.path(), "sess-1", "msg-2", ws.path())
            .unwrap();
        assert_eq!(cp2.file_count, 2);
        assert_eq!(mgr.list_checkpoints(app_data.path(), "sess-1").unwrap().len(), 2);

        let diff = mgr
            .diff_checkpoint(app_data.path(), "sess-1", "msg-1")
            .unwrap();
        assert_eq!(diff.modified, vec!["a.txt"]);
        assert_eq!(diff.deleted, vec!["src/b.txt"]);
        assert_eq!(diff.added, vec!["src/c.txt"]);

        let restored = mgr
            .restore_checkpoint(app_data.path(), "sess-1", "msg-1")
            .unwrap();
        assert_eq!(restored.restored, 2);
        assert_eq!(restored.deleted, 1);
        assert_eq!(restored.skipped, 0);
        assert_eq!(restored.removed_checkpoints, 2);

        assert_eq!(fs::read_to_string(ws.path().join("a.txt")).unwrap(), "hello");
        assert_eq!(
            fs::read_to_string(ws.path().join("src/b.txt")).unwrap(),
            "world"
        );
        assert!(!ws.path().join("src/c.txt").exists());
        assert!(mgr
            .list_checkpoints(app_data.path(), "sess-1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn skips_ignored_dirs_and_dedups_blobs() {
        let app_data = TempDir::new("dedup_app");
        let ws = TempDir::new("dedup_ws");
        fs::write(ws.path().join("main.rs"), "fn main() {}").unwrap();
        for dir in &[".git", "node_modules", "target", "dist", ".next", "__pycache__"] {
            fs::create_dir_all(ws.path().join(dir)).unwrap();
            fs::write(ws.path().join(dir).join("ignored.txt"), "skip").unwrap();
        }

        let mgr = CheckpointManager::new();
        let cp1 = mgr
            .create_checkpoint(app_data.path(), "sess-d", "m1", ws.path())
            .unwrap();
        let cp2 = mgr
            .create_checkpoint(app_data.path(), "sess-d", "m2", ws.path())
            .unwrap();
        assert_eq!(cp1.file_count, 1);
        assert_eq!(cp2.file_count, 1);

        let b_dir = blobs_dir(&session_dir(app_data.path(), "sess-d"));
        let blob_count = fs::read_dir(&b_dir).unwrap().count();
        assert_eq!(blob_count, 1);
    }

    #[test]
    fn rejects_path_escape_on_restore() {
        let app_data = TempDir::new("esc_app");
        let ws = TempDir::new("esc_ws");
        fs::write(ws.path().join("ok.txt"), "safe").unwrap();

        let mgr = CheckpointManager::new();
        let summary = mgr
            .create_checkpoint(app_data.path(), "sess-e", "m-esc", ws.path())
            .unwrap();

        // Tamper manifest with traversal path.
        let m_path = manifests_dir(&session_dir(app_data.path(), "sess-e"))
            .join(format!("{}.json", summary.id));
        let mut manifest: CheckpointManifest =
            serde_json::from_str(&fs::read_to_string(&m_path).unwrap()).unwrap();
        manifest.files.insert(
            "../outside.txt".to_string(),
            FileEntry {
                hash: sha256_hex(b"pwned"),
                size: 5,
                mtime: 0,
            },
        );
        fs::write(&m_path, serde_json::to_vec(&manifest).unwrap()).unwrap();

        let err = mgr
            .restore_checkpoint(app_data.path(), "sess-e", "m-esc")
            .unwrap_err();
        assert!(err.contains("traversal") || err.contains("escapes"));
        assert!(!ws.path().parent().unwrap().join("outside.txt").exists());
    }

    #[test]
    fn restore_keeps_files_the_snapshot_could_not_record() {
        let app_data = TempDir::new("skip_app");
        let ws = TempDir::new("skip_ws");
        fs::write(ws.path().join("small.txt"), "tracked").unwrap();
        let big = vec![b'x'; (MAX_FILE_BYTES + 1) as usize];
        fs::write(ws.path().join("big.bin"), &big).unwrap();
        fs::create_dir_all(ws.path().join("node_modules")).unwrap();
        fs::write(ws.path().join("node_modules/dep.js"), "dep").unwrap();

        let mgr = CheckpointManager::new();
        let cp = mgr
            .create_checkpoint(app_data.path(), "sess-s", "m1", ws.path())
            .unwrap();
        assert_eq!(cp.file_count, 1);
        assert!(cp.skipped_files > 0);

        fs::write(ws.path().join("small.txt"), "changed").unwrap();
        let restored = mgr
            .restore_checkpoint(app_data.path(), "sess-s", "m1")
            .unwrap();
        assert_eq!(restored.restored, 1);
        assert_eq!(restored.deleted, 0, "untracked files must not be deleted");
        assert_eq!(fs::read_to_string(ws.path().join("small.txt")).unwrap(), "tracked");
        assert_eq!(fs::read(ws.path().join("big.bin")).unwrap().len(), big.len());
        assert!(ws.path().join("node_modules/dep.js").exists());
    }

    #[test]
    fn retry_keeps_the_pristine_pre_turn_snapshot() {
        let app_data = TempDir::new("retry_app");
        let ws = TempDir::new("retry_ws");
        fs::write(ws.path().join("f.txt"), "original").unwrap();

        let mgr = CheckpointManager::new();
        let first = mgr
            .create_checkpoint(app_data.path(), "sess-r", "msg-1", ws.path())
            .unwrap();

        // A retry reuses the user message id after the first attempt mutated files.
        fs::write(ws.path().join("f.txt"), "mutated by first attempt").unwrap();
        let second = mgr
            .create_checkpoint(app_data.path(), "sess-r", "msg-1", ws.path())
            .unwrap();

        assert_eq!(first.id, second.id);
        assert_eq!(mgr.list_checkpoints(app_data.path(), "sess-r").unwrap().len(), 1);

        mgr.restore_checkpoint(app_data.path(), "sess-r", "msg-1")
            .unwrap();
        assert_eq!(
            fs::read_to_string(ws.path().join("f.txt")).unwrap(),
            "original",
            "undo must restore the state before the first attempt"
        );
    }

    #[test]
    fn diff_reports_a_pruned_checkpoint_instead_of_failing() {
        let app_data = TempDir::new("pruned_app");
        let ws = TempDir::new("pruned_ws");
        fs::write(ws.path().join("f.txt"), "x").unwrap();

        let mgr = CheckpointManager::new();
        mgr.create_checkpoint(app_data.path(), "sess-x", "gone", ws.path())
            .unwrap();
        mgr.clear_session(app_data.path(), "sess-x").unwrap();

        let diff = mgr.diff_checkpoint(app_data.path(), "sess-x", "gone").unwrap();
        assert!(diff.missing);
        assert!(diff.modified.is_empty());
        assert!(diff.added.is_empty());
        assert!(diff.deleted.is_empty());
    }

    #[test]
    fn unchanged_files_skip_rehashing_on_diff() {
        let app_data = TempDir::new("mtime_app");
        let ws = TempDir::new("mtime_ws");
        fs::write(ws.path().join("f.txt"), "stable").unwrap();

        let mgr = CheckpointManager::new();
        mgr.create_checkpoint(app_data.path(), "sess-m", "m1", ws.path())
            .unwrap();
        let diff = mgr.diff_checkpoint(app_data.path(), "sess-m", "m1").unwrap();
        assert!(diff.modified.is_empty());

        fs::write(ws.path().join("f.txt"), "stable but longer").unwrap();
        let diff2 = mgr.diff_checkpoint(app_data.path(), "sess-m", "m1").unwrap();
        assert_eq!(diff2.modified, vec!["f.txt"]);
    }

    #[test]
    fn revert_file_restores_baseline_and_removes_new_files() {
        let app_data = TempDir::new("rev_app");
        let ws = TempDir::new("rev_ws");
        fs::write(ws.path().join("keep.txt"), "baseline").unwrap();

        let mgr = CheckpointManager::new();
        mgr.create_checkpoint(app_data.path(), "sess-rev", "m1", ws.path())
            .unwrap();

        // Agent edits keep.txt and creates added.txt.
        fs::write(ws.path().join("keep.txt"), "edited by agent").unwrap();
        fs::write(ws.path().join("added.txt"), "new").unwrap();

        let restored = revert_file(app_data.path(), "sess-rev", ws.path(), "keep.txt", None).unwrap();
        assert!(restored.restored);
        assert!(!restored.deleted);
        assert_eq!(fs::read_to_string(ws.path().join("keep.txt")).unwrap(), "baseline");

        let removed = revert_file(app_data.path(), "sess-rev", ws.path(), "added.txt", None).unwrap();
        assert!(removed.deleted);
        assert!(!ws.path().join("added.txt").exists());
    }

    #[test]
    fn revert_file_without_a_snapshot_touches_nothing() {
        let app_data = TempDir::new("rev_none_app");
        let ws = TempDir::new("rev_none_ws");
        fs::write(ws.path().join("f.txt"), "keep me").unwrap();

        let res = revert_file(app_data.path(), "sess-missing", ws.path(), "f.txt", None).unwrap();
        assert!(!res.restored && !res.deleted);
        assert_eq!(fs::read_to_string(ws.path().join("f.txt")).unwrap(), "keep me");
    }

    #[test]
    fn revert_file_refuses_to_delete_when_the_baseline_was_incomplete() {
        let app_data = TempDir::new("rev_skip_app");
        let ws = TempDir::new("rev_skip_ws");
        fs::write(ws.path().join("small.txt"), "tracked").unwrap();
        let big = vec![b'x'; (MAX_FILE_BYTES + 1) as usize];
        fs::write(ws.path().join("big.bin"), &big).unwrap();

        let mgr = CheckpointManager::new();
        let cp = mgr
            .create_checkpoint(app_data.path(), "sess-skip", "m1", ws.path())
            .unwrap();
        assert!(cp.skipped_files > 0);

        let err = revert_file(app_data.path(), "sess-skip", ws.path(), "big.bin", None).unwrap_err();
        assert!(err.contains("incomplete"));
        assert!(ws.path().join("big.bin").exists());
    }

    #[test]
    fn revert_file_rejects_path_escape() {
        let app_data = TempDir::new("rev_esc_app");
        let ws = TempDir::new("rev_esc_ws");
        fs::write(ws.path().join("f.txt"), "x").unwrap();
        let mgr = CheckpointManager::new();
        mgr.create_checkpoint(app_data.path(), "sess-esc", "m1", ws.path())
            .unwrap();

        let err = revert_file(app_data.path(), "sess-esc", ws.path(), "../outside.txt", None)
            .unwrap_err();
        assert!(err.contains("traversal") || err.contains("rejected"));
    }

    #[test]
    fn sha256_matches_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn clear_session_removes_storage() {
        let app_data = TempDir::new("clr_app");
        let ws = TempDir::new("clr_ws");
        fs::write(ws.path().join("f.txt"), "data").unwrap();
        let mgr = CheckpointManager::new();
        mgr.create_checkpoint(app_data.path(), "sess-c", "m1", ws.path())
            .unwrap();
        assert!(session_dir(app_data.path(), "sess-c").exists());
        mgr.clear_session(app_data.path(), "sess-c").unwrap();
        assert!(!session_dir(app_data.path(), "sess-c").exists());
    }

    #[test]
    fn prunes_oldest_checkpoints_past_per_session_cap_and_gcs_blobs() {
        let app_data = TempDir::new("prune_app");
        let ws = TempDir::new("prune_ws");
        let mgr = CheckpointManager::new();

        for i in 0..(MAX_CHECKPOINTS_PER_SESSION + 5) {
            fs::write(ws.path().join("data.txt"), format!("version-{i}")).unwrap();
            mgr.create_checkpoint(app_data.path(), "sess-p", &format!("m-{i}"), ws.path())
                .unwrap();
        }

        let remaining = mgr.list_checkpoints(app_data.path(), "sess-p").unwrap();
        assert_eq!(remaining.len(), MAX_CHECKPOINTS_PER_SESSION);
        assert_eq!(remaining[0].message_id, "m-5");
        assert_eq!(
            remaining[MAX_CHECKPOINTS_PER_SESSION - 1].message_id,
            format!("m-{}", MAX_CHECKPOINTS_PER_SESSION + 4)
        );

        let b_dir = blobs_dir(&session_dir(app_data.path(), "sess-p"));
        let blob_count = fs::read_dir(&b_dir).unwrap().count();
        assert_eq!(blob_count, MAX_CHECKPOINTS_PER_SESSION);
    }

    #[test]
    fn prunes_globally_when_total_bytes_exceeded() {
        let app_data = TempDir::new("gprune_app");
        let ws = TempDir::new("gprune_ws");
        let mgr = CheckpointManager::new();

        let payload_a = "a".repeat(2_048);
        let payload_b = "b".repeat(2_048);
        let payload_c = "c".repeat(2_048);

        fs::write(ws.path().join("f.txt"), &payload_a).unwrap();
        mgr.create_checkpoint(app_data.path(), "s1", "m1", ws.path())
            .unwrap();
        fs::write(ws.path().join("f.txt"), &payload_b).unwrap();
        mgr.create_checkpoint(app_data.path(), "s2", "m2", ws.path())
            .unwrap();
        fs::write(ws.path().join("f.txt"), &payload_c).unwrap();
        mgr.create_checkpoint(app_data.path(), "s3", "m3", ws.path())
            .unwrap();

        let s3_root = session_dir(app_data.path(), "s3");
        let s3_size = dir_size_bytes(&s3_root);
        prune_retention(app_data.path(), &s3_root, MAX_CHECKPOINTS_PER_SESSION, s3_size + 10);

        assert!(mgr.list_checkpoints(app_data.path(), "s1").unwrap().is_empty());
        assert!(mgr.list_checkpoints(app_data.path(), "s2").unwrap().is_empty());
        assert_eq!(mgr.list_checkpoints(app_data.path(), "s3").unwrap().len(), 1);
    }
}
