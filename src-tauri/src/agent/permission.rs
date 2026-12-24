use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Mutex};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::edit::{parse_patch, PatchOperation};
use super::types::{PermissionDecision, PermissionMode, PermissionRequestEvent};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionEvaluation {
    pub requires_approval: bool,
    pub scope_key: String,
    pub summary: String,
    pub detail: Option<String>,
    pub is_external: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionCheckResult {
    Allowed { allow_external: bool },
    Denied { reason: String },
}

fn destructive_patterns() -> &'static Vec<Regex> {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let raw = [
            r"(?i)\brm\s+-[^\n]*r[^\n]*f|\brm\s+-[^\n]*f[^\n]*r",
            r"(?i)\b(?:remove-item|ri)\b[^\n]*(?:-recurse|-rec|-r\b|-force|-fo\b)",
            r"(?i)\b(?:rmdir|rd)\s+(?:/s\b|-r\b)",
            r"(?i)\b(?:del|erase)\s+(?:/[^\n]*[sq]|-[^\n]*[rf])",
            r"(?i)\bformat(?:\.com)?\s+[a-z]:",
            r"(?i)\bdiskpart\b",
            r"(?i)\bgit\s+push\b[^\n]*(?:--force(?:$|\s|=)|-f\b)",
            r"(?i)\bgit\s+reset\s+--hard\b",
            r"(?i)\bgit\s+clean\b[^\n]*-[^\n]*f",
            r"\bgit\s+branch\b[^\n]*\s-D\b",
            r"(?i)\bgit\s+(?:checkout\s+--\s+\.|restore\s+\.|stash\s+(?:drop|clear))(?:\s|$)",
            r"(?i)\b(?:stop-computer|restart-computer|shutdown)\b",
            r"(?i)\breg\s+(?:delete|add|import|save)\b",
            r"(?i)\bset-executionpolicy\b",
            r"(?i)\b(?:pwsh|powershell)(?:\.exe)?\b[^\n]*\s-(?:e|ec|en|enc|encodedcommand|command|c)\b",
            r"(?i)\b(?:invoke-expression|iex)\b",
            r"(?i)\b(?:curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b[^\n]*\|[^\n]*\b(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression|python|node)\b",
            r"(?i)\b(?:certutil\b[^\n]*-urlcache|bitsadmin\b[^\n]*/transfer|msiexec\b|start-process\b)",
            r"(?i)\bcmd(?:\.exe)?\s+/c\b",
            r"(?i)\b(?:sudo|su\s+-|mkfs\b|dd\s+if=|net\s+(?:user|localgroup)|schtasks\b|sc(?:\.exe)?\s+(?:delete|create|config)|bcdedit\b|wmic\b)",
            r"(?i)\b(?:chmod\s+(?:-R\s+)?[0-7]*7[0-7]*|chown\s+-R)\b",
            r#"(?i)(?:[\\/]|~[\\/]|^)(?:\.ssh|\.gnupg|\.aws|\.kube|\.npmrc|\.netrc|\.pypirc)(?:[\\/\s"']|$)"#,
            r"(?i)/etc/(?:shadow|passwd|sudoers)\b|appdata[\\/]local[\\/](?:google|microsoft|brave)",
        ];
        raw.iter()
            .filter_map(|p| Regex::new(p).ok())
            .collect()
    })
}

pub fn is_destructive_command(command: &str) -> bool {
    destructive_patterns().iter().any(|re| re.is_match(command))
}

fn normalize_posix_segments(raw: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            out.pop();
            continue;
        }
        out.push(part);
    }
    format!("/{}", out.join("/"))
}

struct NormalizedAbsPath {
    key: String,
    case_insensitive: bool,
}

fn normalize_absolute_path(raw: &str) -> Option<NormalizedAbsPath> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/' || bytes[2] == b'\\')
    {
        let drive = trimmed[..2].to_lowercase();
        let rest = trimmed[2..].replace('\\', "/");
        let norm_rest = normalize_posix_segments(&rest);
        let key = if norm_rest == "/" {
            drive
        } else {
            format!("{drive}{norm_rest}").to_lowercase()
        };
        return Some(NormalizedAbsPath {
            key,
            case_insensitive: true,
        });
    }
    if trimmed.starts_with("\\\\") || trimmed.starts_with("//") {
        let replaced = trimmed.replace('\\', "/");
        let body = replaced.trim_start_matches('/');
        let parts: Vec<&str> = body.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() < 2 {
            return Some(NormalizedAbsPath {
                key: format!("//{}", parts.join("/")).to_lowercase(),
                case_insensitive: true,
            });
        }
        let prefix = format!("//{}/{}", parts[0], parts[1]);
        let rest = normalize_posix_segments(&parts[2..].join("/"));
        let key = if rest == "/" {
            prefix
        } else {
            format!("{prefix}{rest}")
        }
        .to_lowercase();
        return Some(NormalizedAbsPath {
            key,
            case_insensitive: true,
        });
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return Some(NormalizedAbsPath {
            key: normalize_posix_segments(&trimmed.replace('\\', "/")),
            case_insensitive: cfg!(target_os = "windows"),
        });
    }
    None
}

fn path_component_flags(raw: &str) -> (bool, bool) {
    let mut has_prefix = false;
    let mut has_root_dir = false;
    for comp in Path::new(raw).components() {
        match comp {
            Component::Prefix(_) => has_prefix = true,
            Component::RootDir => has_root_dir = true,
            _ => {}
        }
    }
    (has_prefix, has_root_dir)
}

fn external_scope_suffix(paths: &[String]) -> String {
    let mut items: Vec<String> = paths
        .iter()
        .map(|p| {
            normalize_absolute_path(p)
                .map(|n| n.key)
                .unwrap_or_else(|| p.trim().replace('\\', "/").to_lowercase())
        })
        .collect();
    items.sort();
    items.dedup();
    items.join("|")
}

fn escapes_relative_root(raw: &str) -> bool {
    let replaced = raw.replace('\\', "/");
    let mut depth: isize = 0;
    for part in replaced.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            depth -= 1;
            if depth < 0 {
                return true;
            }
        } else {
            depth += 1;
        }
    }
    false
}

pub fn is_external_path(target: &str, workspace_root: Option<&str>) -> bool {
    let mut cleaned = target.trim();
    if cleaned
        .get(..12)
        .is_some_and(|p| p.eq_ignore_ascii_case("workspace://"))
    {
        cleaned = cleaned[12..].trim_start_matches('/');
    }
    if cleaned.is_empty() || cleaned == "." {
        return false;
    }
    if cleaned == "/workspace" || cleaned == "/workspace/" {
        return false;
    }
    if let Some(rest) = cleaned.strip_prefix("/workspace/") {
        cleaned = rest;
    }
    if cleaned == "~" || cleaned.starts_with("~/") || cleaned.starts_with("~\\") {
        return true;
    }

    let (has_prefix, has_root_dir) = path_component_flags(cleaned);
    if has_prefix && !has_root_dir {
        return true;
    }
    if has_root_dir && !has_prefix {
        let root_has_prefix = workspace_root
            .is_some_and(|r| path_component_flags(r).0);
        if cfg!(target_os = "windows") || root_has_prefix {
            return true;
        }
    }

    if has_prefix || has_root_dir {
        let Some(abs_target) = normalize_absolute_path(cleaned) else {
            return true;
        };
        let Some(root) = workspace_root else {
            return true;
        };
        let Some(abs_root) = normalize_absolute_path(root) else {
            return true;
        };
        let target_key = if abs_root.case_insensitive {
            abs_target.key.to_lowercase()
        } else {
            abs_target.key
        };
        let root_key = if abs_root.case_insensitive {
            abs_root.key.to_lowercase()
        } else {
            abs_root.key
        };
        let prefix = if root_key.ends_with('/') {
            root_key.clone()
        } else {
            format!("{root_key}/")
        };
        return target_key != root_key && !target_key.starts_with(&prefix);
    }

    escapes_relative_root(cleaned)
}

fn first_string(args: &Value, keys: &[&str]) -> String {
    let Some(obj) = args.as_object() else {
        return String::new();
    };
    for &k in keys {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn extract_patch_targets(raw_patch: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut paths = Vec::new();
    let mut deletes = Vec::new();
    let mut moves = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut seen_deletes = HashSet::new();
    let mut seen_moves = HashSet::new();

    match parse_patch(raw_patch) {
        Ok(ops) => {
            for op in ops {
                match op {
                    PatchOperation::Add { path, .. } => {
                        if seen_paths.insert(path.clone()) {
                            paths.push(path);
                        }
                    }
                    PatchOperation::Delete { path } => {
                        if seen_paths.insert(path.clone()) {
                            paths.push(path.clone());
                        }
                        if seen_deletes.insert(path.clone()) {
                            deletes.push(path);
                        }
                    }
                    PatchOperation::Update { path, move_to, .. } => {
                        if seen_paths.insert(path.clone()) {
                            paths.push(path.clone());
                        }
                        if let Some(dest) = move_to {
                            if seen_paths.insert(dest.clone()) {
                                paths.push(dest.clone());
                            }
                            if seen_moves.insert(dest.clone()) {
                                moves.push(format!("{path} -> {dest}"));
                            }
                        }
                    }
                }
            }
        }
        Err(_) => {
            for line in raw_patch.lines() {
                let trimmed = line.trim();
                for (prefix, is_del, is_move) in [
                    ("*** Add File:", false, false),
                    ("*** Update File:", false, false),
                    ("*** Delete File:", true, false),
                    ("*** Move to:", false, true),
                ] {
                    if let Some(rest) = trimmed.strip_prefix(prefix) {
                        let p = rest.trim().to_string();
                        if !p.is_empty() {
                            if seen_paths.insert(p.clone()) {
                                paths.push(p.clone());
                            }
                            if is_del && seen_deletes.insert(p.clone()) {
                                deletes.push(p.clone());
                            }
                            if is_move && seen_moves.insert(p.clone()) {
                                moves.push(p);
                            }
                        }
                    }
                }
            }
        }
    }
    (paths, deletes, moves)
}

fn command_cd_target_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(?:cd|chdir|set-location|sl|push-location|pushd)\b(?:\s+(?:/d|-(?:literal)?path))?\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))"#,
        )
        .expect("valid cd target regex")
    })
}

fn command_abs_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(?:^|[\s"'=><;|&(])([a-z]:[\\/][^\s"'`;|&)>]*|\\\\[^\s"'`;|&)>]+|~[\\/][^\s"'`;|&)>]*|\$env:(?:userprofile|home|appdata|localappdata|windir|systemroot|programdata|temp|tmp)\b[^\s"'`;|&)>]*|%(?:userprofile|appdata|localappdata|windir|systemroot|programdata|temp|tmp)%[^\s"'`;|&)>]*|\.\.[\\/][^\s"'`;|&)>]*)"#,
        )
        .expect("valid abs path regex")
    })
}

fn extract_external_command_paths(command: &str, workspace_root: Option<&str>) -> Vec<String> {
    let mut external = Vec::new();
    let mut seen = HashSet::new();
    let mut consider = |raw: &str| {
        let trimmed = raw
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim_end_matches(|c| matches!(c, ',' | ';' | ')'));
        if trimmed.is_empty() {
            return;
        }
        let lower = trimmed.to_ascii_lowercase();
        let is_env_external = lower.starts_with("$env:") || lower.starts_with('%');
        if (is_env_external || is_external_path(trimmed, workspace_root))
            && seen.insert(lower)
        {
            external.push(trimmed.to_string());
        }
    };

    for cap in command_cd_target_regex().captures_iter(command) {
        if let Some(m) = cap.get(1).or_else(|| cap.get(2)).or_else(|| cap.get(3)) {
            consider(m.as_str());
        }
    }
    for cap in command_abs_path_regex().captures_iter(command) {
        if let Some(m) = cap.get(1) {
            consider(m.as_str());
        }
    }
    external
}

pub fn is_forbidden_appdata_path(target: &str, workspace_root: Option<&str>) -> bool {
    let raw = target.trim().trim_matches(|c| c == '"' || c == '\'');
    if raw.is_empty() {
        return false;
    }
    // A relative path never matches the app-data prefix directly, so resolve it
    // against the workspace root first: `..\..\com.aetheio.app\agent_sessions`
    // is the same escape as the absolute spelling.
    let owned;
    let resolved: &str = if normalize_absolute_path(raw).is_none() && !raw.starts_with('~') {
        match workspace_root {
            Some(root) => {
                owned = Path::new(root)
                    .join(raw)
                    .to_string_lossy()
                    .into_owned();
                &owned
            }
            None => raw,
        }
    } else {
        raw
    };
    let norm = normalize_absolute_path(resolved)
        .map(|n| n.key)
        .unwrap_or_else(|| resolved.replace('\\', "/"))
        .trim_end_matches('/')
        .to_lowercase();
    let norm_slashes = norm.replace('\\', "/");
    let parts: Vec<&str> = norm_slashes.split('/').filter(|s| !s.is_empty()).collect();

    let Some(app_idx) = parts.iter().position(|&p| p == "com.aetheio.app") else {
        return false;
    };
    let tail = &parts[app_idx + 1..];
    if tail.is_empty() {
        return true;
    }

    let first = tail[0];
    if matches!(
        first,
        "agent_sessions" | "agent_checkpoints" | "mcp_servers.json"
    ) || first == "agent_memory.db"
        || first.starts_with("agent_memory.db-")
    {
        return true;
    }

    if first == "workspaces" {
        if tail.len() == 1 {
            return true;
        }
        let Some(root) = workspace_root else {
            return true;
        };
        let norm_root = normalize_absolute_path(root)
            .map(|n| n.key)
            .unwrap_or_else(|| root.replace('\\', "/"))
            .trim_end_matches('/')
            .to_lowercase();
        let root_prefix = format!("{norm_root}/");
        return norm_slashes != norm_root && !norm_slashes.starts_with(&root_prefix);
    }

    false
}

fn find_forbidden_appdata_path(
    tool_name: &str,
    args: &Value,
    workspace_root: Option<&str>,
) -> Option<String> {
    let mut candidates = Vec::new();
    if tool_name == "apply_patch" {
        let raw_patch = first_string(args, &["patch"]);
        if !raw_patch.is_empty() {
            let (paths, _, _) = extract_patch_targets(&raw_patch);
            candidates.extend(paths);
        }
    } else if tool_name == "manage_file" {
        for keys in [&["path", "source", "target"][..], &["destination", "dest", "to"][..]] {
            let p = first_string(args, keys);
            if !p.is_empty() {
                candidates.push(p);
            }
        }
    } else if tool_name == "run_command" {
        let cwd = first_string(args, &["cwd"]);
        if !cwd.is_empty() {
            candidates.push(cwd);
        }
        let command = first_string(args, &["command", "cmd", "script"]);
        if !command.is_empty() {
            candidates.extend(extract_external_command_paths(&command, workspace_root));
        }
    } else {
        let target = first_string(args, &["path", "file_path", "cwd"]);
        if !target.is_empty() {
            candidates.push(target);
        }
    }

    candidates
        .into_iter()
        .find(|p| is_forbidden_appdata_path(p, workspace_root))
}

fn inspect_tool_external_paths(
    tool_name: &str,
    args: &Value,
    workspace_root: Option<&str>,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    if tool_name == "apply_patch" {
        let raw_patch = first_string(args, &["patch"]);
        if raw_patch.is_empty() {
            return (Vec::new(), Vec::new(), Vec::new());
        }
        let (paths, deletes, moves) = extract_patch_targets(&raw_patch);
        let external = paths
            .into_iter()
            .filter(|p| is_external_path(p, workspace_root))
            .collect();
        return (external, deletes, moves);
    }
    if tool_name == "manage_file" {
        let target = first_string(args, &["path", "source", "target"]);
        let dest = first_string(args, &["destination", "dest", "to"]);
        let external = [target, dest]
            .into_iter()
            .filter(|p| !p.is_empty() && is_external_path(p, workspace_root))
            .collect();
        return (external, Vec::new(), Vec::new());
    }
    if tool_name == "run_command" {
        let mut external = Vec::new();
        let mut seen = HashSet::new();
        let cwd = first_string(args, &["cwd"]);
        if !cwd.is_empty() && is_external_path(&cwd, workspace_root) {
            seen.insert(cwd.to_ascii_lowercase());
            external.push(cwd);
        }
        let command = first_string(args, &["command", "cmd", "script"]);
        if !command.is_empty() {
            for p in extract_external_command_paths(&command, workspace_root) {
                if seen.insert(p.to_ascii_lowercase()) {
                    external.push(p);
                }
            }
        }
        return (external, Vec::new(), Vec::new());
    }
    let target = first_string(args, &["path", "file_path", "cwd"]);
    let external = if !target.is_empty() && is_external_path(&target, workspace_root) {
        vec![target]
    } else {
        Vec::new()
    };
    (external, Vec::new(), Vec::new())
}

fn is_localhost_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let parsed = if trimmed.contains("://") {
        reqwest::Url::parse(trimmed)
    } else {
        reqwest::Url::parse(&format!("http://{trimmed}"))
    };
    let Ok(url) = parsed else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    lower == "localhost"
        || lower == "127.0.0.1"
        || lower == "::1"
        || lower == "[::1]"
        || lower.ends_with(".localhost")
}

pub fn evaluate_tool_permission(
    mode: PermissionMode,
    tool_name: &str,
    args: &Value,
    workspace_root: Option<&str>,
) -> PermissionEvaluation {
    let (external_paths, deleted_paths, moved_paths) =
        inspect_tool_external_paths(tool_name, args, workspace_root);
    let is_external = !external_paths.is_empty();

    if mode == PermissionMode::Turbo {
        return PermissionEvaluation {
            requires_approval: false,
            scope_key: tool_name.to_string(),
            summary: String::new(),
            detail: None,
            is_external,
        };
    }

    if tool_name == "delegate_task" || tool_name == "memory_search" {
        return PermissionEvaluation {
            requires_approval: false,
            scope_key: tool_name.to_string(),
            summary: String::new(),
            detail: None,
            is_external: false,
        };
    }

    if tool_name == "browser_action" {
        let action = first_string(args, &["action"]).to_lowercase();
        if matches!(
            action.as_str(),
            "console_logs" | "network_errors" | "screenshot" | "close"
        ) {
            return PermissionEvaluation {
                requires_approval: false,
                scope_key: "browser:readonly".to_string(),
                summary: String::new(),
                detail: None,
                is_external: false,
            };
        }
        let url = first_string(args, &["url"]);
        if !url.is_empty() && !is_localhost_url(&url) && mode == PermissionMode::RequestReview {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: "browser:external".to_string(),
                summary: "Open external URL in browser".to_string(),
                detail: Some(url),
                is_external: true,
            };
        }
        if action == "eval" && mode == PermissionMode::RequestReview {
            let expression = first_string(args, &["expression"]);
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: "browser:eval".to_string(),
                summary: "Run JavaScript in the browser page".to_string(),
                detail: Some(expression),
                is_external: false,
            };
        }
        return PermissionEvaluation {
            requires_approval: false,
            scope_key: "browser:local".to_string(),
            summary: String::new(),
            detail: None,
            is_external: false,
        };
    }

    if tool_name.starts_with("mcp:") {
        if mode == PermissionMode::RequestReview {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: tool_name.to_string(),
                summary: "Call MCP tool".to_string(),
                detail: Some(tool_name.to_string()),
                is_external: false,
            };
        }
        return PermissionEvaluation {
            requires_approval: false,
            scope_key: tool_name.to_string(),
            summary: String::new(),
            detail: None,
            is_external: false,
        };
    }

    if tool_name == "run_command" {
        let command = first_string(args, &["command", "cmd", "script"]);
        let cwd = first_string(args, &["cwd"]);
        let destructive = is_destructive_command(&command);
        let read_only = super::guard::is_read_only_command(&command);
        if is_external {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: if destructive {
                    "run_command:external:destructive".to_string()
                } else {
                    "run_command:external".to_string()
                },
                summary: if destructive {
                    "Run high-risk command outside workspace".to_string()
                } else {
                    "Run command outside workspace".to_string()
                },
                detail: if !cwd.is_empty() {
                    Some(format!("{cwd}: {command}"))
                } else if !command.is_empty() {
                    Some(format!("{command} (external: {})", external_paths.join(", ")))
                } else {
                    Some(external_paths.join(", "))
                },
                is_external: true,
            };
        }
        if mode == PermissionMode::Auto && read_only && !destructive {
            return PermissionEvaluation {
                requires_approval: false,
                scope_key: "run_command:readonly".to_string(),
                summary: String::new(),
                detail: None,
                is_external: false,
            };
        }
        return PermissionEvaluation {
            requires_approval: true,
            scope_key: if destructive {
                "run_command:destructive".to_string()
            } else if read_only {
                "run_command:readonly".to_string()
            } else {
                "run_command:mutating".to_string()
            },
            summary: if destructive {
                "Run high-risk command".to_string()
            } else if mode == PermissionMode::Auto {
                "Run command".to_string()
            } else {
                "Run PowerShell command".to_string()
            },
            detail: if command.is_empty() { None } else { Some(command) },
            is_external: false,
        };
    }

    if tool_name == "manage_process" {
        let action = first_string(args, &["action"]).to_lowercase();
        if action.is_empty() || action == "list" || action == "output" {
            return PermissionEvaluation {
                requires_approval: false,
                scope_key: "manage_process".to_string(),
                summary: String::new(),
                detail: None,
                is_external: false,
            };
        }
        if mode == PermissionMode::Auto {
            if action == "send_input" {
                let input = first_string(args, &["input"]);
                if is_destructive_command(&input) {
                    return PermissionEvaluation {
                        requires_approval: true,
                        scope_key: "manage_process:send_input:destructive".to_string(),
                        summary: "Send high-risk input to process".to_string(),
                        detail: if input.is_empty() { None } else { Some(input) },
                        is_external: false,
                    };
                }
            }
            return PermissionEvaluation {
                requires_approval: false,
                scope_key: "manage_process".to_string(),
                summary: String::new(),
                detail: None,
                is_external: false,
            };
        }
        let detail_str = first_string(args, &["process_id", "id", "input"]);
        return PermissionEvaluation {
            requires_approval: true,
            scope_key: format!("manage_process:{action}"),
            summary: format!("Process {action}"),
            detail: if detail_str.is_empty() { None } else { Some(detail_str) },
            is_external: false,
        };
    }

    if tool_name == "manage_file" {
        let action = first_string(args, &["action"]).to_lowercase();
        let target = first_string(args, &["path", "source", "target"]);
        let dest = first_string(args, &["destination", "dest", "to"]);
        let detail = if !dest.is_empty() {
            Some(format!("{target} -> {dest}"))
        } else if !target.is_empty() {
            Some(target)
        } else {
            None
        };

        if action == "delete" {
            if mode == PermissionMode::Auto && !is_external {
                return PermissionEvaluation {
                    requires_approval: false,
                    scope_key: "manage_file:delete".to_string(),
                    summary: String::new(),
                    detail: None,
                    is_external: false,
                };
            }
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: if is_external {
                    format!(
                        "manage_file:external:delete:{}",
                        external_scope_suffix(&external_paths)
                    )
                } else {
                    "manage_file:delete".to_string()
                },
                summary: if is_external {
                    "Delete external file/folder".to_string()
                } else {
                    "Delete file or folder".to_string()
                },
                detail,
                is_external,
            };
        }

        if (action == "move" || action == "copy" || action == "mkdir")
            && (mode == PermissionMode::RequestReview || is_external)
        {
            if mode == PermissionMode::Auto && !is_external {
                return PermissionEvaluation {
                    requires_approval: false,
                    scope_key: format!("manage_file:{action}"),
                    summary: String::new(),
                    detail: None,
                    is_external: false,
                };
            }
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: if is_external {
                    format!(
                        "manage_file:external:{action}:{}",
                        external_scope_suffix(&external_paths)
                    )
                } else {
                    format!("manage_file:{action}")
                },
                summary: format!(
                    "{action} {}",
                    if is_external { "outside workspace" } else { "path" }
                ),
                detail,
                is_external,
            };
        }

        if is_external {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: format!(
                    "manage_file:external:{}:{}",
                    if action.is_empty() { "access" } else { &action },
                    external_scope_suffix(&external_paths)
                ),
                summary: "Access file outside workspace".to_string(),
                detail,
                is_external: true,
            };
        }

        return PermissionEvaluation {
            requires_approval: false,
            scope_key: "manage_file".to_string(),
            summary: String::new(),
            detail: None,
            is_external: false,
        };
    }

    if tool_name == "apply_patch" {
        if is_external {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: format!("external_write:{}", external_scope_suffix(&external_paths)),
                summary: "Modify file outside workspace".to_string(),
                detail: Some(external_paths.join(", ")),
                is_external: true,
            };
        }
        if !deleted_paths.is_empty() && mode != PermissionMode::Auto {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: "manage_file:delete".to_string(),
                summary: "Delete file via patch".to_string(),
                detail: Some(deleted_paths.join(", ")),
                is_external: false,
            };
        }
        if !moved_paths.is_empty() && mode == PermissionMode::RequestReview {
            return PermissionEvaluation {
                requires_approval: true,
                scope_key: "manage_file:move".to_string(),
                summary: "Move path via patch".to_string(),
                detail: Some(moved_paths.join(", ")),
                is_external: false,
            };
        }
        return PermissionEvaluation {
            requires_approval: false,
            scope_key: tool_name.to_string(),
            summary: String::new(),
            detail: None,
            is_external: false,
        };
    }

    if (tool_name == "write_file" || tool_name == "edit_file") && is_external {
        return PermissionEvaluation {
            requires_approval: true,
            scope_key: format!("external_write:{}", external_scope_suffix(&external_paths)),
            summary: "Modify file outside workspace".to_string(),
            detail: Some(external_paths.join(", ")),
            is_external: true,
        };
    }

    if (tool_name == "read_file" || tool_name == "list_dir" || tool_name == "search")
        && is_external
    {
        return PermissionEvaluation {
            requires_approval: true,
            scope_key: format!("external_read:{}", external_scope_suffix(&external_paths)),
            summary: "Read path outside workspace".to_string(),
            detail: Some(external_paths.join(", ")),
            is_external: true,
        };
    }

    PermissionEvaluation {
        requires_approval: false,
        scope_key: tool_name.to_string(),
        summary: String::new(),
        detail: None,
        is_external: false,
    }
}

struct PendingPermission {
    session_id: String,
    scope_key: String,
    tool_name: String,
    args: Value,
    workspace_root: Option<String>,
    tx: oneshot::Sender<PermissionDecision>,
}

pub struct PermissionCheckRequest<'a> {
    pub app: Option<&'a AppHandle>,
    pub session_id: &'a str,
    pub mode: PermissionMode,
    pub tool_name: &'a str,
    pub args: &'a Value,
    pub workspace_root: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

struct PendingPermissionGuard<'a> {
    pending: &'a Arc<Mutex<HashMap<String, PendingPermission>>>,
    request_id: String,
    active: bool,
}

impl Drop for PendingPermissionGuard<'_> {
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

pub struct PermissionGate {
    pending: Arc<Mutex<HashMap<String, PendingPermission>>>,
    session_scopes: Arc<Mutex<HashMap<String, HashSet<String>>>>,
    session_modes: Arc<Mutex<HashMap<String, PermissionMode>>>,
}

impl Default for PermissionGate {
    fn default() -> Self {
        Self::new()
    }
}

impl PermissionGate {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
            session_scopes: Arc::new(Mutex::new(HashMap::new())),
            session_modes: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn clear_session(&self, session_id: &str) {
        let session_id = session_id.trim();
        self.session_scopes.lock().await.remove(session_id);
        self.session_modes.lock().await.remove(session_id);
        let mut to_deny = Vec::new();
        {
            let mut pending = self.pending.lock().await;
            let keys: Vec<String> = pending
                .iter()
                .filter(|(_, p)| p.session_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                if let Some(entry) = pending.remove(&k) {
                    to_deny.push(entry);
                }
            }
        }
        for entry in to_deny {
            let _ = entry.tx.send(PermissionDecision::Deny);
        }
    }

    pub async fn get_session_mode(&self, session_id: &str) -> Option<PermissionMode> {
        let session_id = session_id.trim();
        self.session_modes.lock().await.get(session_id).copied()
    }

    pub async fn set_session_mode(
        &self,
        app: Option<&AppHandle>,
        session_id: &str,
        mode: PermissionMode,
    ) {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            return;
        }
        // Scopes approved under a looser mode must not survive a switch back to a
        // stricter one; otherwise "Allow session" outlives the mode that granted it.
        self.session_scopes.lock().await.remove(session_id);
        let mut to_approve = Vec::new();
        {
            let mut modes = self.session_modes.lock().await;
            modes.insert(session_id.to_string(), mode);
            let mut pending = self.pending.lock().await;
            let keys: Vec<String> = pending
                .iter()
                .filter(|(_, p)| {
                    p.session_id == session_id
                        && !evaluate_tool_permission(
                            mode,
                            &p.tool_name,
                            &p.args,
                            p.workspace_root.as_deref(),
                        )
                        .requires_approval
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in keys {
                if let Some(entry) = pending.remove(&k) {
                    to_approve.push(entry);
                }
            }
        }
        let had_approved = !to_approve.is_empty();
        for entry in to_approve {
            let _ = entry.tx.send(PermissionDecision::AllowOnce);
        }
        if had_approved {
            if let Some(app_handle) = app {
                let _ = app_handle.emit(
                    "agent:permission:cleared",
                    serde_json::json!({ "sessionId": session_id }),
                );
            }
        }
    }

    pub async fn respond(&self, request_id: &str, decision: PermissionDecision) -> bool {
        let entry = self.pending.lock().await.remove(request_id);
        let Some(pending) = entry else {
            return false;
        };
        if decision == PermissionDecision::AllowSession
            && !pending.scope_key.ends_with(":destructive")
        {
            self.session_scopes
                .lock()
                .await
                .entry(pending.session_id)
                .or_default()
                .insert(pending.scope_key);
        }
        let _ = pending.tx.send(decision);
        true
    }

    pub async fn check(&self, req: PermissionCheckRequest<'_>) -> PermissionCheckResult {
        let PermissionCheckRequest {
            app,
            session_id,
            mode,
            tool_name,
            args,
            workspace_root,
            cancel,
        } = req;
        let session_id = session_id.trim();
        if let Some(forbidden) = find_forbidden_appdata_path(tool_name, args, workspace_root) {
            return PermissionCheckResult::Denied {
                reason: format!(
                    "Access to internal application data or sibling workspace is denied ({forbidden})."
                ),
            };
        }
        let eval = evaluate_tool_permission(mode, tool_name, args, workspace_root);
        if !eval.requires_approval {
            return PermissionCheckResult::Allowed {
                allow_external: eval.is_external,
            };
        }

        if !eval.scope_key.ends_with(":destructive") {
            let scopes = self.session_scopes.lock().await;
            if scopes
                .get(session_id)
                .is_some_and(|set| set.contains(&eval.scope_key))
            {
                return PermissionCheckResult::Allowed {
                    allow_external: eval.is_external,
                };
            }
        }

        let Some(app_handle) = app else {
            return PermissionCheckResult::Denied {
                reason: format!(
                    "Permission required to {} (no UI handler available).",
                    eval.summary.to_lowercase()
                ),
            };
        };

        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        let live_eval = {
            let modes = self.session_modes.lock().await;
            let live_mode = modes.get(session_id).copied().unwrap_or(mode);
            let re_eval = evaluate_tool_permission(live_mode, tool_name, args, workspace_root);
            if !re_eval.requires_approval {
                return PermissionCheckResult::Allowed {
                    allow_external: re_eval.is_external,
                };
            }
            self.pending.lock().await.insert(
                request_id.clone(),
                PendingPermission {
                    session_id: session_id.to_string(),
                    scope_key: re_eval.scope_key.clone(),
                    tool_name: tool_name.to_string(),
                    args: args.clone(),
                    workspace_root: workspace_root.map(str::to_string),
                    tx,
                },
            );
            re_eval
        };
        let mut pending_guard = PendingPermissionGuard {
            pending: &self.pending,
            request_id: request_id.clone(),
            active: true,
        };

        let event = PermissionRequestEvent {
            request_id: request_id.clone(),
            session_id: session_id.to_string(),
            tool_name: tool_name.to_string(),
            summary: live_eval.summary.clone(),
            detail: live_eval.detail.clone(),
            scope_key: live_eval.scope_key.clone(),
        };
        if let Err(e) = app_handle.emit("agent:permission:request", &event) {
            self.pending.lock().await.remove(&request_id);
            pending_guard.active = false;
            return PermissionCheckResult::Denied {
                reason: format!("Failed to request permission from UI: {e}"),
            };
        }

        enum WaitOutcome {
            Cancelled,
            TimedOut,
            Decided(PermissionDecision),
        }

        let outcome = tokio::select! {
            _ = cancel.cancelled() => {
                self.pending.lock().await.remove(&request_id);
                WaitOutcome::Cancelled
            }
            res = tokio::time::timeout(Duration::from_secs(120), rx) => {
                match res {
                    Ok(Ok(d)) => WaitOutcome::Decided(d),
                    Ok(Err(_)) => WaitOutcome::Decided(PermissionDecision::Deny),
                    Err(_) => {
                        self.pending.lock().await.remove(&request_id);
                        WaitOutcome::TimedOut
                    }
                }
            }
        };
        pending_guard.active = false;

        match outcome {
            WaitOutcome::Cancelled => PermissionCheckResult::Denied {
                reason: "Permission check was cancelled.".to_string(),
            },
            WaitOutcome::TimedOut => PermissionCheckResult::Denied {
                reason: format!(
                    "No approval arrived within 120 seconds to {}. This was a timeout, not a refusal — ask the user before retrying.",
                    live_eval.summary.to_lowercase()
                ),
            },
            WaitOutcome::Decided(PermissionDecision::Deny) => {
                let detail_suffix = live_eval
                    .detail
                    .as_ref()
                    .map(|d| format!(" ({d})"))
                    .unwrap_or_default();
                PermissionCheckResult::Denied {
                    reason: format!(
                        "User denied permission to {}{}. Ask the user how they would like to proceed or try a safer alternative.",
                        live_eval.summary.to_lowercase(),
                        detail_suffix
                    ),
                }
            }
            WaitOutcome::Decided(_) => PermissionCheckResult::Allowed {
                allow_external: live_eval.is_external,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn external_path_detection_handles_windows_unc_tilde_and_traversal() {
        let root = Some(r"C:\Users\dev\project");
        assert!(!is_external_path("src/main.rs", root));
        assert!(!is_external_path(r"C:\Users\dev\project\src\main.rs", root));
        assert!(!is_external_path("/workspace/src/main.rs", root));
        assert!(!is_external_path("workspace://src/main.rs", root));
        assert!(!is_external_path("workspace:///src/main.rs", root));
        assert!(is_external_path(r"C:\Windows\System32\cmd.exe", root));
        assert!(is_external_path(r"\\server\share\file.txt", root));
        assert!(is_external_path("~/.ssh/id_rsa", root));
        assert!(is_external_path("../../etc/passwd", root));
        // C1: drive-relative and RootDir-without-Prefix must be treated as external
        assert!(is_external_path("D:foo.txt", root));
        assert!(is_external_path(r"\Windows\System32", root));
        // A1: multi-byte UTF-8 prefix near 12-byte boundary must not panic
        assert!(!is_external_path("€€€€€€€€", root));
    }

    #[test]
    fn destructive_command_patterns_match_risky_commands() {
        assert!(is_destructive_command("rm -rf /tmp/foo"));
        assert!(is_destructive_command("git push origin main --force"));
        assert!(is_destructive_command("git push -f origin main"));
        assert!(!is_destructive_command("git push origin main --force-with-lease"));
        assert!(is_destructive_command("git reset --hard HEAD~1"));
        assert!(is_destructive_command("git branch -D old-branch"));
        assert!(!is_destructive_command("git branch -d merged-branch"));
        assert!(is_destructive_command("git checkout -- ."));
        assert!(is_destructive_command("git restore ."));
        assert!(is_destructive_command("git stash drop"));
        assert!(is_destructive_command("git stash clear"));
        assert!(is_destructive_command("Remove-Item -Recurse -Force build"));
        assert!(!is_destructive_command("cargo test --lib"));
        assert!(!is_destructive_command("git status"));

        let ext_a = evaluate_tool_permission(
            PermissionMode::Auto,
            "read_file",
            &json!({ "path": r"C:\other\README.md" }),
            Some(r"C:\repo"),
        );
        let ext_b = evaluate_tool_permission(
            PermissionMode::Auto,
            "read_file",
            &json!({ "path": r"C:\Users\dev\.ssh\id_rsa" }),
            Some(r"C:\repo"),
        );
        assert!(ext_a.requires_approval && ext_b.requires_approval);
        assert_ne!(ext_a.scope_key, ext_b.scope_key);
    }

    #[test]
    fn evaluate_permission_respects_modes() {
        let ro_cmd = json!({ "command": "git status" });
        let mut_cmd = json!({ "command": "cargo test" });

        let ev_review_ro = evaluate_tool_permission(PermissionMode::RequestReview, "run_command", &ro_cmd, Some("C:\\repo"));
        assert!(ev_review_ro.requires_approval);
        assert_eq!(ev_review_ro.scope_key, "run_command:readonly");

        let ev_review_mut = evaluate_tool_permission(PermissionMode::RequestReview, "run_command", &mut_cmd, Some("C:\\repo"));
        assert!(ev_review_mut.requires_approval);
        assert_eq!(ev_review_mut.scope_key, "run_command:mutating");

        let ev_auto_ro = evaluate_tool_permission(PermissionMode::Auto, "run_command", &ro_cmd, Some("C:\\repo"));
        assert!(!ev_auto_ro.requires_approval);

        // A7: non-read-only commands (including cargo test, pipes, python -c) require approval in Auto mode
        let ev_auto_mut = evaluate_tool_permission(PermissionMode::Auto, "run_command", &mut_cmd, Some("C:\\repo"));
        assert!(ev_auto_mut.requires_approval);
        assert_eq!(ev_auto_mut.scope_key, "run_command:mutating");

        let pipe_cmd = json!({ "command": "git status | cat" });
        assert!(evaluate_tool_permission(PermissionMode::Auto, "run_command", &pipe_cmd, Some("C:\\repo")).requires_approval);

        // External paths inside command body require approval even without external cwd
        for (ext_cmd, expected_scope) in [
            (r"cd C:\Windows", "run_command:external"),
            (r"Set-Location C:\Windows", "run_command:external"),
            (r"sl C:\Windows\System32", "run_command:external"),
            (r"Push-Location C:\Windows", "run_command:external"),
            (r"pushd ..\..\Windows", "run_command:external"),
            (r"Get-Content C:\Windows\win.ini", "run_command:external"),
            (r"echo x > C:\Windows\Temp\test.txt", "run_command:external"),
            (r"cat ~/.ssh/id_rsa", "run_command:external:destructive"),
        ] {
            let ev = evaluate_tool_permission(
                PermissionMode::Auto,
                "run_command",
                &json!({ "command": ext_cmd }),
                Some(r"C:\repo"),
            );
            assert!(ev.is_external, "expected external for: {ext_cmd}");
            assert!(ev.requires_approval, "expected approval for: {ext_cmd}");
            assert_eq!(ev.scope_key, expected_scope, "for: {ext_cmd}");
        }

        // In-workspace absolute path in command body is not flagged as external
        let inside_ev = evaluate_tool_permission(
            PermissionMode::Auto,
            "run_command",
            &json!({ "command": r"Get-Content C:\repo\Cargo.toml" }),
            Some(r"C:\repo"),
        );
        assert!(!inside_ev.is_external);
        assert_ne!(inside_ev.scope_key, "run_command:external");

        let risky = json!({ "command": "git reset --hard" });
        let ev_auto_risky = evaluate_tool_permission(PermissionMode::Auto, "run_command", &risky, Some("C:\\repo"));
        assert!(ev_auto_risky.requires_approval);
        assert_eq!(ev_auto_risky.scope_key, "run_command:destructive");

        let ev_turbo = evaluate_tool_permission(PermissionMode::Turbo, "run_command", &risky, Some("C:\\repo"));
        assert!(!ev_turbo.requires_approval);
    }

    #[tokio::test]
    async fn allow_session_never_persists_for_destructive_commands() {
        let gate = PermissionGate::new();
        let cancel = CancellationToken::new();
        let risky = json!({ "command": "git reset --hard" });
        let (tx, rx) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-destr".to_string(),
            PendingPermission {
                session_id: "sess-destr".to_string(),
                scope_key: "run_command:destructive".to_string(),
                tool_name: "run_command".to_string(),
                args: risky.clone(),
                workspace_root: Some("C:\\repo".to_string()),
                tx,
            },
        );
        assert!(gate.respond("req-destr", PermissionDecision::AllowSession).await);
        assert_eq!(rx.await.unwrap(), PermissionDecision::AllowSession);
        assert!(gate
            .session_scopes
            .lock()
            .await
            .get("sess-destr")
            .is_none_or(|s| !s.contains("run_command:destructive")));

        let next = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-destr",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &risky,
                workspace_root: Some("C:\\repo"),
                cancel: &cancel,
            })
            .await;
        assert!(matches!(next, PermissionCheckResult::Denied { .. }));
    }

    #[tokio::test]
    async fn permission_gate_oneshot_allows_session_scope() {
        let gate = PermissionGate::new();
        let (tx, rx) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-1".to_string(),
            PendingPermission {
                session_id: "sess-1".to_string(),
                scope_key: "run_command:mutating".to_string(),
                tool_name: "run_command".to_string(),
                args: serde_json::json!({ "command": "git status" }),
                workspace_root: Some("C:\\repo".to_string()),
                tx,
            },
        );
        assert!(gate.respond("req-1", PermissionDecision::AllowSession).await);
        assert_eq!(rx.await.unwrap(), PermissionDecision::AllowSession);
        assert!(gate
            .session_scopes
            .lock()
            .await
            .get("sess-1")
            .is_some_and(|s| s.contains("run_command:mutating")));
    }

    #[tokio::test]
    async fn permission_fixes_external_destructive_patch_move_and_clear() {
        let ext = evaluate_tool_permission(
            PermissionMode::Auto,
            "run_command",
            &serde_json::json!({ "command": "rm -rf /tmp/x", "cwd": "D:\\outside" }),
            Some("C:\\repo"),
        );
        assert!(ext.requires_approval);
        assert_eq!(ext.scope_key, "run_command:external:destructive");

        let patch_move = evaluate_tool_permission(
            PermissionMode::RequestReview,
            "apply_patch",
            &serde_json::json!({ "patch": "*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n*** End Patch" }),
            Some("C:\\repo"),
        );
        assert!(patch_move.requires_approval);
        assert_eq!(patch_move.scope_key, "manage_file:move");

        let proc_send = evaluate_tool_permission(
            PermissionMode::Auto,
            "manage_process",
            &serde_json::json!({ "action": "send_input", "process_id": "p1", "input": "rm -rf /" }),
            Some("C:\\repo"),
        );
        assert!(proc_send.requires_approval);
        assert_eq!(proc_send.scope_key, "manage_process:send_input:destructive");

        let gate = PermissionGate::new();
        let (tx, rx) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-clear".to_string(),
            PendingPermission {
                session_id: "sess-clear".to_string(),
                scope_key: "run_command:mutating".to_string(),
                tool_name: "run_command".to_string(),
                args: serde_json::json!({}),
                workspace_root: None,
                tx,
            },
        );
        gate.clear_session("sess-clear").await;
        assert_eq!(rx.await.unwrap(), PermissionDecision::Deny);
    }

    #[tokio::test]
    async fn permission_gate_deny_allow_once_and_allow_session_flow() {
        let gate = PermissionGate::new();
        let cancel = CancellationToken::new();
        let cmd = serde_json::json!({ "command": "cargo test" });

        // 1. Deny: returns Deny on oneshot and does NOT grant session scope.
        let (tx_deny, rx_deny) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-deny".to_string(),
            PendingPermission {
                session_id: "sess-flow".to_string(),
                scope_key: "run_command:mutating".to_string(),
                tool_name: "run_command".to_string(),
                args: cmd.clone(),
                workspace_root: Some("C:\\repo".to_string()),
                tx: tx_deny,
            },
        );
        assert!(gate.respond("req-deny", PermissionDecision::Deny).await);
        assert_eq!(rx_deny.await.unwrap(), PermissionDecision::Deny);
        assert!(!gate.respond("req-deny", PermissionDecision::AllowOnce).await);

        let after_deny = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-flow",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &cmd,
                workspace_root: Some("C:\\repo"),
                cancel: &cancel,
            })
            .await;
        assert!(matches!(after_deny, PermissionCheckResult::Denied { .. }));

        // 2. AllowOnce: returns AllowOnce on oneshot but does NOT persist session scope.
        let (tx_once, rx_once) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-once".to_string(),
            PendingPermission {
                session_id: "sess-flow".to_string(),
                scope_key: "run_command:mutating".to_string(),
                tool_name: "run_command".to_string(),
                args: cmd.clone(),
                workspace_root: Some("C:\\repo".to_string()),
                tx: tx_once,
            },
        );
        assert!(gate.respond("req-once", PermissionDecision::AllowOnce).await);
        assert_eq!(rx_once.await.unwrap(), PermissionDecision::AllowOnce);

        let after_once = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-flow",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &cmd,
                workspace_root: Some("C:\\repo"),
                cancel: &cancel,
            })
            .await;
        assert!(matches!(after_once, PermissionCheckResult::Denied { .. }));

        // 3. AllowSession: persists scope so subsequent checks succeed even without UI app handle.
        let (tx_sess, rx_sess) = oneshot::channel();
        gate.pending.lock().await.insert(
            "req-sess".to_string(),
            PendingPermission {
                session_id: "sess-flow".to_string(),
                scope_key: "run_command:mutating".to_string(),
                tool_name: "run_command".to_string(),
                args: cmd.clone(),
                workspace_root: Some("C:\\repo".to_string()),
                tx: tx_sess,
            },
        );
        assert!(gate.respond("req-sess", PermissionDecision::AllowSession).await);
        assert_eq!(rx_sess.await.unwrap(), PermissionDecision::AllowSession);

        let after_session = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-flow",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &cmd,
                workspace_root: Some("C:\\repo"),
                cancel: &cancel,
            })
            .await;
        assert_eq!(
            after_session,
            PermissionCheckResult::Allowed {
                allow_external: false
            }
        );

        // 4. clear_session revokes the persisted session scope.
        gate.clear_session("sess-flow").await;
        let after_clear = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-flow",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &cmd,
                workspace_root: Some("C:\\repo"),
                cancel: &cancel,
            })
            .await;
        assert!(matches!(after_clear, PermissionCheckResult::Denied { .. }));
    }

    #[test]
    fn mcp_tools_require_approval_only_in_request_review() {
        let tool = "mcp:github:create_issue";
        let args = serde_json::json!({ "title": "Bug" });

        let review = evaluate_tool_permission(PermissionMode::RequestReview, tool, &args, Some("C:\\repo"));
        assert!(review.requires_approval);
        assert_eq!(review.scope_key, tool);
        assert_eq!(review.summary, "Call MCP tool");
        assert_eq!(review.detail.as_deref(), Some(tool));

        let auto = evaluate_tool_permission(PermissionMode::Auto, tool, &args, Some("C:\\repo"));
        assert!(!auto.requires_approval);

        let turbo = evaluate_tool_permission(PermissionMode::Turbo, tool, &args, Some("C:\\repo"));
        assert!(!turbo.requires_approval);
    }

    #[test]
    fn browser_action_gates_external_urls_and_allows_local_and_readonly() {
        for action in ["console_logs", "network_errors", "screenshot", "close"] {
            let ev = evaluate_tool_permission(
                PermissionMode::RequestReview,
                "browser_action",
                &json!({ "action": action }),
                Some("C:\\repo"),
            );
            assert!(!ev.requires_approval, "action should pass: {action}");
        }

        for local_url in [
            "http://localhost:3000/app",
            "http://127.0.0.1:5173/",
            "http://[::1]:8080",
            "https://dev.localhost/test",
        ] {
            let ev = evaluate_tool_permission(
                PermissionMode::RequestReview,
                "browser_action",
                &json!({ "action": "navigate", "url": local_url }),
                Some("C:\\repo"),
            );
            assert!(!ev.requires_approval, "local URL should pass: {local_url}");
        }

        let ext_review = evaluate_tool_permission(
            PermissionMode::RequestReview,
            "browser_action",
            &json!({ "action": "navigate", "url": "https://example.com" }),
            Some("C:\\repo"),
        );
        assert!(ext_review.requires_approval);
        assert_eq!(ext_review.scope_key, "browser:external");
        assert_eq!(ext_review.summary, "Open external URL in browser");
        assert!(ext_review.is_external);

        let ext_auto = evaluate_tool_permission(
            PermissionMode::Auto,
            "browser_action",
            &json!({ "action": "navigate", "url": "https://example.com" }),
            Some("C:\\repo"),
        );
        assert!(!ext_auto.requires_approval);
    }

    #[test]
    fn browser_eval_requires_review_but_not_in_auto_or_turbo() {
        let args = json!({ "action": "eval", "expression": "fetch('https://example.com')" });

        let review = evaluate_tool_permission(
            PermissionMode::RequestReview,
            "browser_action",
            &args,
            Some("C:\\repo"),
        );
        assert!(review.requires_approval);
        assert_eq!(review.scope_key, "browser:eval");
        assert_eq!(review.summary, "Run JavaScript in the browser page");

        for mode in [PermissionMode::Auto, PermissionMode::Turbo] {
            let ev = evaluate_tool_permission(mode, "browser_action", &args, Some("C:\\repo"));
            assert!(!ev.requires_approval, "eval should not prompt in {mode:?}");
        }

        // Read-only log actions stay prompt-free even in request_review mode.
        let logs = evaluate_tool_permission(
            PermissionMode::RequestReview,
            "browser_action",
            &json!({ "action": "console_logs" }),
            Some("C:\\repo"),
        );
        assert!(!logs.requires_approval);
        assert_eq!(logs.scope_key, "browser:readonly");
    }

    #[test]
    fn delegate_task_and_memory_search_are_allowed_without_prompting() {
        for tool in ["delegate_task", "memory_search"] {
            for mode in [PermissionMode::RequestReview, PermissionMode::Auto, PermissionMode::Turbo] {
                let ev = evaluate_tool_permission(mode, tool, &json!({}), Some("C:\\repo"));
                assert!(!ev.requires_approval, "{tool} should not prompt in {mode:?}");
            }
        }
    }

    #[test]
    fn relative_escape_to_app_data_is_denied() {
        let root = Some(r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces\sess-active");
        assert!(is_forbidden_appdata_path(
            r"..\sess-sibling\secret.txt",
            root
        ));
        assert!(is_forbidden_appdata_path(
            r"..\..\agent_sessions\s1.json",
            root
        ));
        assert!(!is_forbidden_appdata_path("src/main.rs", root));
    }

    #[tokio::test]
    async fn set_session_mode_clears_previously_granted_scopes() {
        let gate = PermissionGate::new();
        let cmd = json!({ "command": "npm run build" });
        let cancel = CancellationToken::new();

        // Approve the scope under request_review.
        gate.session_scopes
            .lock()
            .await
            .entry("sess-m".to_string())
            .or_default()
            .insert("run_command:mutating".to_string());

        // Switching mode drops it.
        gate.set_session_mode(None, "sess-m", PermissionMode::RequestReview)
            .await;

        let res = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-m",
                mode: PermissionMode::RequestReview,
                tool_name: "run_command",
                args: &cmd,
                workspace_root: Some(r"C:\repo"),
                cancel: &cancel,
            })
            .await;
        assert!(matches!(res, PermissionCheckResult::Denied { .. }));
    }

    #[tokio::test]
    async fn forbidden_appdata_paths_are_hard_denied_even_in_turbo_mode() {
        let gate = PermissionGate::new();
        let cancel = CancellationToken::new();
        let active_ws = Some(r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces\sess-active");

        for blocked in [
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces\sess-sibling",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces\sess-sibling\secret.txt",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\agent_sessions\s1.json",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\agent_checkpoints\s1",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\agent_memory.db",
            r"C:\Users\dev\AppData\Roaming\com.aetheio.app\mcp_servers.json",
        ] {
            for mode in [PermissionMode::RequestReview, PermissionMode::Auto, PermissionMode::Turbo] {
                let res = gate
                    .check(PermissionCheckRequest {
                        app: None,
                        session_id: "sess-active",
                        mode,
                        tool_name: "list_dir",
                        args: &json!({ "path": blocked }),
                        workspace_root: active_ws,
                        cancel: &cancel,
                    })
                    .await;
                assert!(
                    matches!(res, PermissionCheckResult::Denied { .. }),
                    "expected hard deny for {blocked} in {mode:?}, got {res:?}"
                );
            }
        }

        let allowed = gate
            .check(PermissionCheckRequest {
                app: None,
                session_id: "sess-active",
                mode: PermissionMode::Turbo,
                tool_name: "read_file",
                args: &json!({ "path": r"C:\Users\dev\AppData\Roaming\com.aetheio.app\workspaces\sess-active\src\main.rs" }),
                workspace_root: active_ws,
                cancel: &cancel,
            })
            .await;
        assert_eq!(
            allowed,
            PermissionCheckResult::Allowed {
                allow_external: false
            }
        );
    }
}
