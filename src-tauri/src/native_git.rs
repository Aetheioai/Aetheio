use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::AppHandle;
use tokio::process::Command;

use crate::native_state::{workspace_by_id, workspace_for_session};

const REPO_INSTRUCTION_FILES: &[&str] = &["AGENTS.md", "CLAUDE.md", ".aetheio.md"];
const MAX_INSTRUCTION_CHARS: usize = 24_000;
const MAX_INSTRUCTION_FILE_BYTES: u64 = (MAX_INSTRUCTION_CHARS as u64) * 4 + 4096;
const MAX_GIT_OUTPUT_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGitInfo {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub detached: bool,
    pub unborn: bool,
    pub has_changes: bool,
    pub branches: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGitDiffFile {
    pub path: String,
    pub status: String,
    pub additions: u64,
    pub deletions: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGitDiffResult {
    pub is_repo: bool,
    pub files: Vec<NativeGitDiffFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeGitCheckoutResult {
    pub ok: bool,
    pub info: NativeGitInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeRepoInstruction {
    pub filename: String,
    pub path: String,
    pub content: String,
}

struct GitCmdOutput {
    ok: bool,
    stdout: String,
    stderr: String,
}

async fn read_bounded_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    limit: usize,
) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut out = Vec::new();
    let mut chunk = [0u8; 8192];
    while let Ok(n) = reader.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        if out.len() < limit {
            let take = n.min(limit - out.len());
            out.extend_from_slice(&chunk[..take]);
        }
    }
    out
}

async fn run_git(root: &Path, args: &[&str], timeout_ms: u64) -> GitCmdOutput {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_PAGER", "cat")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.kill_on_drop(true);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return GitCmdOutput {
                ok: false,
                stdout: String::new(),
                stderr: e.to_string(),
            }
        }
    };

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(r) => read_bounded_stream(r, MAX_GIT_OUTPUT_BYTES).await,
            None => Vec::new(),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(r) => read_bounded_stream(r, MAX_GIT_OUTPUT_BYTES).await,
            None => Vec::new(),
        }
    });

    match tokio::time::timeout(Duration::from_millis(timeout_ms), child.wait()).await {
        Ok(Ok(status)) => {
            let stdout_bytes = tokio::time::timeout(Duration::from_millis(500), out_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            let stderr_bytes = tokio::time::timeout(Duration::from_millis(500), err_task)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or_default();
            GitCmdOutput {
                ok: status.success(),
                stdout: String::from_utf8_lossy(&stdout_bytes).into_owned(),
                stderr: String::from_utf8_lossy(&stderr_bytes).into_owned(),
            }
        }
        Ok(Err(e)) => {
            out_task.abort();
            err_task.abort();
            GitCmdOutput {
                ok: false,
                stdout: String::new(),
                stderr: e.to_string(),
            }
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
            out_task.abort();
            err_task.abort();
            GitCmdOutput {
                ok: false,
                stdout: String::new(),
                stderr: "git command timed out".to_string(),
            }
        }
    }
}

pub fn is_valid_branch_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
    {
        return false;
    }
    !trimmed.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || c == '\x7f'
            || matches!(
                c,
                '~' | '^' | ':' | '?' | '*' | '[' | ']' | '\\' | '@' | '{' | '}'
            )
    })
}

pub async fn get_git_info(root: &Path) -> NativeGitInfo {
    if !root.exists() {
        return NativeGitInfo {
            is_repo: false,
            branch: None,
            detached: false,
            unborn: false,
            has_changes: false,
            branches: Vec::new(),
            missing: Some(true),
        };
    }

    let (status, refs) = tokio::join!(
        run_git(
            root,
            &["status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
            8000,
        ),
        run_git(
            root,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname:short)",
                "refs/heads",
            ],
            8000,
        ),
    );

    if !status.ok {
        return NativeGitInfo {
            is_repo: false,
            branch: None,
            detached: false,
            unborn: false,
            has_changes: false,
            branches: Vec::new(),
            missing: None,
        };
    }

    let mut branch: Option<String> = None;
    let mut short_oid: Option<String> = None;
    let mut detached = false;
    let mut unborn = false;
    let mut has_changes = false;

    for line in status.stdout.lines() {
        if let Some(oid) = line.strip_prefix("# branch.oid ") {
            let trimmed = oid.trim();
            if trimmed == "(initial)" {
                unborn = true;
            } else if !trimmed.is_empty() {
                short_oid = Some(trimmed[..trimmed.len().min(7)].to_string());
            }
        } else if let Some(head) = line.strip_prefix("# branch.head ") {
            let trimmed = head.trim();
            if trimmed == "(detached)" {
                detached = true;
            } else if !trimmed.is_empty() {
                branch = Some(trimmed.to_string());
            }
        } else if !line.starts_with('#') && !line.trim().is_empty() {
            has_changes = true;
        }
    }

    if detached && branch.is_none() {
        branch = short_oid;
    }

    let mut branches: Vec<String> = if refs.ok {
        refs.stdout
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect()
    } else {
        Vec::new()
    };

    if let Some(ref b) = branch {
        if !detached && !branches.contains(b) {
            branches.insert(0, b.clone());
        }
    }

    NativeGitInfo {
        is_repo: true,
        branch,
        detached,
        unborn,
        has_changes,
        branches,
        missing: None,
    }
}

pub async fn get_git_working_diff(root: &Path, relative_path: Option<&str>) -> NativeGitDiffResult {
    if !root.exists() {
        return NativeGitDiffResult {
            is_repo: false,
            files: Vec::new(),
        };
    }

    let inside = run_git(root, &["rev-parse", "--is-inside-work-tree"], 8000).await;
    if !inside.ok || inside.stdout.trim() != "true" {
        return NativeGitDiffResult {
            is_repo: false,
            files: Vec::new(),
        };
    }

    let mut status_args = vec![
        "-c",
        "core.quotePath=false",
        "status",
        "--porcelain",
        "--untracked-files=all",
    ];
    if let Some(filter) = relative_path {
        status_args.push("--");
        status_args.push(filter);
    }
    let status_res = run_git(root, &status_args, 8000).await;
    if !status_res.ok {
        return NativeGitDiffResult {
            is_repo: true,
            files: Vec::new(),
        };
    }

    let mut entries: Vec<(String, String, bool)> = Vec::new();
    for raw_line in status_res.stdout.lines() {
        let (Some(xy), Some(rest)) = (raw_line.get(..2), raw_line.get(3..)) else {
            continue;
        };
        let mut file_path = rest.to_string();
        if xy.contains('R') || xy.contains('C') {
            if let Some((_, rhs)) = file_path.rsplit_once(" -> ") {
                file_path = rhs.to_string();
            }
        }
        file_path = file_path.trim_matches('"').replace('\\', "/");
        if let Some(filter) = relative_path {
            let filter_norm = filter.replace('\\', "/");
            let same = if cfg!(windows) {
                file_path.eq_ignore_ascii_case(&filter_norm)
            } else {
                file_path == filter_norm
            };
            if !same {
                continue;
            }
        }
        let is_untracked = xy == "??";
        let status = if is_untracked || xy.contains('A') {
            "added"
        } else if xy.contains('D') {
            "deleted"
        } else if xy.contains('R') {
            "renamed"
        } else {
            "modified"
        };
        entries.push((file_path, status.to_string(), is_untracked));
    }

    let mut numstat_args = vec!["-c", "core.quotePath=false", "diff", "HEAD", "--numstat"];
    if let Some(filter) = relative_path {
        numstat_args.push("--");
        numstat_args.push(filter);
    }
    let mut numstat = run_git(root, &numstat_args, 8000).await;
    if !numstat.ok {
        let mut cached_args = vec!["-c", "core.quotePath=false", "diff", "--cached", "--numstat"];
        if let Some(filter) = relative_path {
            cached_args.push("--");
            cached_args.push(filter);
        }
        numstat = run_git(root, &cached_args, 8000).await;
    }
    let mut counts: HashMap<String, (u64, u64)> = HashMap::new();
    if numstat.ok {
        for line in numstat.stdout.lines() {
            let parts: Vec<&str> = line.split('\t').collect();
            if parts.len() >= 3 {
                let additions = parts[0].parse::<u64>().unwrap_or(0);
                let deletions = parts[1].parse::<u64>().unwrap_or(0);
                let mut key = parts[2].replace('\\', "/");
                if key.contains(" => ") {
                    if let (Some(open), Some(close)) = (key.find('{'), key.find('}')) {
                        if let Some((_, new_part)) = key[open + 1..close].split_once(" => ") {
                            key = format!("{}{new_part}{}", &key[..open], &key[close + 1..]);
                        }
                    } else if let Some((_, new_part)) = key.rsplit_once(" => ") {
                        key = new_part.to_string();
                    }
                }
                counts.insert(key, (additions, deletions));
            }
        }
    }

    let mut files = Vec::new();
    for (file_path, status, is_untracked) in entries.into_iter().take(100) {
        let (mut additions, deletions) = counts.get(&file_path).copied().unwrap_or((0, 0));
        let mut diff_text: Option<String> = None;

        if relative_path.is_some() {
            if is_untracked {
                let full = root.join(&file_path);
                if let Ok(meta) = tokio::fs::symlink_metadata(&full).await {
                    if meta.file_type().is_file() && meta.len() <= 512 * 1024 {
                        if let Ok(raw) = tokio::fs::read(&full).await {
                            let probe_len = raw.len().min(4096);
                            if !raw[..probe_len].contains(&0) {
                                let text = String::from_utf8_lossy(&raw);
                                let lines: Vec<&str> = text.lines().collect();
                                additions = lines.len() as u64;
                                let plus_lines: Vec<String> =
                                    lines.iter().map(|l| format!("+{l}")).collect();
                                diff_text = Some(format!(
                                    "--- /dev/null\n+++ b/{file_path}\n@@ -0,0 +1,{} @@\n{}",
                                    lines.len(),
                                    plus_lines.join("\n")
                                ));
                            }
                        }
                    }
                }
            } else {
                let diff_res = run_git(
                    root,
                    &["-c", "core.quotePath=false", "diff", "HEAD", "--", &file_path],
                    8000,
                )
                .await;
                if diff_res.ok && !diff_res.stdout.is_empty() {
                    diff_text = Some(diff_res.stdout);
                } else {
                    let cached = run_git(
                        root,
                        &[
                            "-c",
                            "core.quotePath=false",
                            "diff",
                            "--cached",
                            "--",
                            &file_path,
                        ],
                        8000,
                    )
                    .await;
                    if cached.ok && !cached.stdout.is_empty() {
                        diff_text = Some(cached.stdout);
                    } else {
                        let fallback = run_git(
                            root,
                            &["-c", "core.quotePath=false", "diff", "--", &file_path],
                            8000,
                        )
                        .await;
                        if fallback.ok && !fallback.stdout.is_empty() {
                            diff_text = Some(fallback.stdout);
                        }
                    }
                }
            }
        }

        files.push(NativeGitDiffFile {
            path: file_path,
            status,
            additions,
            deletions,
            diff: diff_text,
        });
    }

    NativeGitDiffResult {
        is_repo: true,
        files,
    }
}

pub async fn discover_repo_instructions(root: &Path) -> Vec<NativeRepoInstruction> {
    if !root.exists() {
        return Vec::new();
    }
    let mut results = Vec::new();
    let mut seen_contents: HashSet<String> = HashSet::new();
    let mut remaining_chars = MAX_INSTRUCTION_CHARS;
    for &filename in REPO_INSTRUCTION_FILES {
        if remaining_chars == 0 {
            break;
        }
        let full = root.join(filename);
        let Ok(meta) = tokio::fs::symlink_metadata(&full).await else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() == 0 {
            continue;
        }
        let Ok(file) = tokio::fs::File::open(&full).await else {
            continue;
        };
        let mut raw_bytes = Vec::new();
        let mut limited = tokio::io::AsyncReadExt::take(file, MAX_INSTRUCTION_FILE_BYTES);
        if tokio::io::AsyncReadExt::read_to_end(&mut limited, &mut raw_bytes)
            .await
            .is_err()
        {
            continue;
        }
        let raw = String::from_utf8_lossy(&raw_bytes);
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen_contents.insert(trimmed.to_string()) {
            continue;
        }
        let char_count = trimmed.chars().count();
        let content = if char_count > remaining_chars {
            let truncated: String = trimmed.chars().take(remaining_chars).collect();
            remaining_chars = 0;
            format!("{}\n... [truncated]", truncated.trim_end())
        } else {
            remaining_chars -= char_count;
            trimmed.to_string()
        };
        results.push(NativeRepoInstruction {
            filename: filename.to_string(),
            path: full.to_string_lossy().into_owned(),
            content,
        });
    }
    results
}

#[tauri::command]
pub async fn native_git_info(
    app: AppHandle,
    workspace_id: String,
) -> Result<NativeGitInfo, String> {
    let ws = workspace_by_id(&app, &workspace_id).await?;
    Ok(get_git_info(&PathBuf::from(&ws.root)).await)
}

#[tauri::command]
pub async fn native_git_diff(
    app: AppHandle,
    session_id: String,
    relative_path: Option<String>,
) -> Result<NativeGitDiffResult, String> {
    let res = workspace_for_session(&app, &session_id, false).await?;
    if res.managed {
        return Ok(NativeGitDiffResult {
            is_repo: false,
            files: Vec::new(),
        });
    }
    Ok(get_git_working_diff(&PathBuf::from(&res.workspace.root), relative_path.as_deref()).await)
}

#[tauri::command]
pub async fn native_git_checkout(
    app: AppHandle,
    workspace_id: String,
    branch: String,
    create_new: Option<bool>,
) -> Result<NativeGitCheckoutResult, String> {
    let ws = workspace_by_id(&app, &workspace_id).await?;
    let root = PathBuf::from(&ws.root);
    let target = branch.trim().to_string();

    if !is_valid_branch_name(&target) {
        let info = get_git_info(&root).await;
        return Ok(NativeGitCheckoutResult {
            ok: false,
            info,
            error: Some("Invalid Git branch name.".to_string()),
        });
    }
    if !root.exists() {
        let info = get_git_info(&root).await;
        return Ok(NativeGitCheckoutResult {
            ok: false,
            info,
            error: Some("The project folder does not exist on disk.".to_string()),
        });
    }

    let args: Vec<&str> = if create_new.unwrap_or(false) {
        vec!["checkout", "-b", &target]
    } else {
        vec!["checkout", &target]
    };
    let res = run_git(&root, &args, 15_000).await;
    let info = get_git_info(&root).await;
    if !res.ok {
        let detail = if !res.stderr.trim().is_empty() {
            res.stderr.trim().to_string()
        } else if !res.stdout.trim().is_empty() {
            res.stdout.trim().to_string()
        } else {
            format!("Could not switch to branch \"{target}\".")
        };
        return Ok(NativeGitCheckoutResult {
            ok: false,
            info,
            error: Some(detail),
        });
    }
    Ok(NativeGitCheckoutResult {
        ok: true,
        info,
        error: None,
    })
}

fn validate_git_relative_path(rel_path: &str) -> Result<String, String> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("Invalid file path.".to_string());
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(format!("Absolute path is not allowed: {rel_path}"));
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(format!("Drive-qualified path is not allowed: {rel_path}"));
    }
    let mut parts = Vec::new();
    for part in normalized.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err(format!("Path traversal is not allowed: {rel_path}"));
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err("Invalid file path.".to_string());
    }
    Ok(parts.join("/"))
}

pub async fn revert_git_file(root: &Path, relative_path: &str) -> Result<(), String> {
    let clean_rel = validate_git_relative_path(relative_path)?;
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| format!("Failed to resolve workspace root: {e}"))?;
    let target = canon_root.join(&clean_rel);

    let mut probe = target.as_path();
    while !probe.exists() {
        match probe.parent() {
            Some(parent) => probe = parent,
            None => break,
        }
    }
    if probe.exists() {
        let canon_probe = std::fs::canonicalize(probe)
            .map_err(|e| format!("Failed to resolve target path: {e}"))?;
        if !canon_probe.starts_with(&canon_root) {
            return Err(format!("Path escapes workspace root: {relative_path}"));
        }
    }

    let tracked = run_git(
        &canon_root,
        &["ls-files", "--error-unmatch", "--", &clean_rel],
        8000,
    )
    .await;

    if tracked.ok {
        let res = run_git(&canon_root, &["checkout", "--", &clean_rel], 15_000).await;
        if !res.ok {
            let detail = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else if !res.stdout.trim().is_empty() {
                res.stdout.trim().to_string()
            } else {
                format!("Failed to revert \"{clean_rel}\".")
            };
            return Err(detail);
        }
        return Ok(());
    }

    if let Ok(meta) = tokio::fs::symlink_metadata(&target).await {
        if meta.file_type().is_file() || meta.file_type().is_symlink() {
            tokio::fs::remove_file(&target)
                .await
                .map_err(|e| format!("Failed to remove untracked file \"{clean_rel}\": {e}"))?;
        } else {
            return Err(format!("Cannot revert directory \"{clean_rel}\"."));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn native_git_revert_file(
    app: AppHandle,
    session_id: String,
    relative_path: String,
) -> Result<(), String> {
    let res = workspace_for_session(&app, &session_id, false).await?;
    if res.managed {
        return Err("Cannot revert Git file in a managed workspace.".to_string());
    }
    revert_git_file(&PathBuf::from(&res.workspace.root), &relative_path).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_branch_names() {
        assert!(is_valid_branch_name("main"));
        assert!(is_valid_branch_name("feature/tauri-port"));
        assert!(is_valid_branch_name("release-1.0.2"));
        assert!(!is_valid_branch_name(""));
        assert!(!is_valid_branch_name("   "));
        assert!(!is_valid_branch_name("-flag"));
        assert!(!is_valid_branch_name("branch."));
        assert!(!is_valid_branch_name("branch.lock"));
        assert!(!is_valid_branch_name("feat..main"));
        assert!(!is_valid_branch_name("feat space"));
        assert!(!is_valid_branch_name("feat~1"));
        assert!(!is_valid_branch_name("feat:bar"));
        assert!(!is_valid_branch_name("feat\\bar"));
    }

    #[tokio::test]
    async fn discovers_repo_instructions_and_handles_missing_dir() {
        let missing = PathBuf::from("C:/nonexistent_aetheio_test_dir_xyz");
        assert!(discover_repo_instructions(&missing).await.is_empty());

        let tmp = std::env::temp_dir().join(format!("aetheio_git_test_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("AGENTS.md"), "  Rule 1\n").unwrap();
        std::fs::write(tmp.join("CLAUDE.md"), "").unwrap();

        let found = discover_repo_instructions(&tmp).await;
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].filename, "AGENTS.md");
        assert_eq!(found[0].content, "Rule 1");

        let info = get_git_info(&tmp).await;
        assert!(!info.is_repo);
        assert_eq!(info.missing, None);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn revert_git_file_rejects_path_escape_and_removes_untracked_file() {
        let tmp = std::env::temp_dir().join(format!("aetheio_git_rev_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();

        for bad in [
            "",
            "../outside.txt",
            "sub/../../outside.txt",
            "/etc/passwd",
            "C:/Windows/win.ini",
            r"C:\Windows\win.ini",
        ] {
            let err = revert_git_file(&tmp, bad).await.unwrap_err();
            assert!(!err.is_empty(), "expected error for: {bad}");
        }

        let untracked = tmp.join("new_file.txt");
        std::fs::write(&untracked, "temp").unwrap();
        revert_git_file(&tmp, "new_file.txt").await.unwrap();
        assert!(!untracked.exists());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
