use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

pub const MAX_FINGERPRINT_CHARS: usize = 2_000;
pub const TOOL_BUDGET_WARNING: u32 = 1500;
pub const TOOL_BUDGET_LIMIT: u32 = 2000;
pub const TOOL_BUDGET_CLEANUP_RESERVE: u32 = 100;
pub const STALL_FORCE_SYNTHESIS_THRESHOLD: u32 = 40;
pub const REQUEST_FORCE_SYNTHESIS_THRESHOLD: u32 = 2400;
pub const REQUEST_HARD_LIMIT: u32 = 2500;
pub const MAX_OUTPUT_TOKENS: usize = 163_840;
pub const MAX_TOOL_ARGUMENT_CHARS: usize = 9_600_000;
pub const TOOL_PAYLOAD_ERROR_KEY: &str = "__aetheio_payload_error";

const FNV_OFFSET: u32 = 0x811c_9dc5;
const FNV_PRIME: u32 = 0x0100_0193;

pub fn is_mutating_tool(name: &str) -> bool {
    matches!(
        name,
        "write_file" | "edit_file" | "apply_patch" | "manage_file" | "run_command" | "manage_process"
    )
}

pub fn is_workspace_tool(name: &str) -> bool {
    matches!(
        name,
        "read_file"
            | "write_file"
            | "edit_file"
            | "apply_patch"
            | "manage_file"
            | "list_dir"
            | "search"
            | "run_command"
            | "manage_process"
    )
}

pub fn is_read_only_command(command: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return false;
    }
    // Allow `2>&1` stdout/stderr merging while rejecting all file redirections (including `2>file`).
    let mut cleaned = String::with_capacity(trimmed.len());
    let mut rest = trimmed;
    while let Some(idx) = rest.find("2>&1") {
        let before_ok = idx == 0 || rest.as_bytes()[idx - 1].is_ascii_whitespace();
        let after_idx = idx + 4;
        let after_ok = after_idx == rest.len() || rest.as_bytes()[after_idx].is_ascii_whitespace();
        if before_ok && after_ok {
            cleaned.push_str(&rest[..idx]);
            cleaned.push(' ');
            rest = &rest[after_idx..];
        } else {
            cleaned.push_str(&rest[..after_idx]);
            rest = &rest[after_idx..];
        }
    }
    cleaned.push_str(rest);

    if cleaned.contains('>')
        || cleaned.contains('<')
        || cleaned.contains('&')
        || cleaned.contains(';')
        || cleaned.contains('\r')
        || cleaned.contains('\n')
        || cleaned.contains('`')
        || cleaned.contains("$(")
        || cleaned.contains('|')
    {
        return false;
    }

    let lower = cleaned.to_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    let Some(&first) = tokens.first() else {
        return false;
    };

    if tokens.iter().any(|&t| {
        t == "--fix"
            || t == "--write"
            || t == "--in-place"
            || t == "-o"
            || t == "--output"
            || t.starts_with("--output=")
    }) {
        return false;
    }

    if first == "git" {
        let unsafe_git = tokens.iter().skip(1).any(|&t| {
            t == "-c"
                || t == "--config"
                || t.starts_with("--config=")
                || t == "--ext-diff"
                || t == "--exec"
                || t.starts_with("--exec=")
                || t == "--upload-pack"
                || t.starts_with("--upload-pack=")
                || t == "--receive-pack"
                || t.starts_with("--receive-pack=")
                || t == "--no-index"
        });
        if unsafe_git {
            return false;
        }
        let Some(&sub) = tokens.get(1) else {
            return false;
        };
        if matches!(sub, "grep" | "diff")
            && tokens
                .iter()
                .skip(2)
                .any(|&t| t == "-f" || t == "--file" || t.starts_with("--file="))
        {
            return false;
        }
        if sub == "branch" {
            let mut allow_positional = false;
            for &t in tokens.iter().skip(2) {
                if t.starts_with('-') {
                    if matches!(
                        t,
                        "-d" | "-m"
                            | "-c"
                            | "-f"
                            | "-u"
                            | "--delete"
                            | "--move"
                            | "--copy"
                            | "--force"
                            | "--unset-upstream"
                            | "--edit-description"
                    ) || t.starts_with("--set-upstream-to")
                        || t.starts_with("--track")
                    {
                        return false;
                    }
                    if matches!(t, "--list" | "--contains" | "--no-contains" | "--merged" | "--no-merged" | "--points-at") {
                        allow_positional = true;
                    }
                    continue;
                }
                if !allow_positional {
                    return false;
                }
            }
            return true;
        }
        return matches!(
            sub,
            "status" | "diff" | "log" | "show" | "rev-parse" | "ls-files" | "blame" | "grep"
        );
    }

    if first == "tsc" || (first == "npx" && tokens.get(1) == Some(&"tsc")) {
        let has_noemit_false = tokens.windows(2).any(|w| w[0] == "--noemit" && w[1] == "false")
            || tokens.iter().any(|&t| t == "--noemit=false");
        if has_noemit_false {
            return false;
        }
        return tokens
            .iter()
            .any(|&t| t == "--noemit" || t == "--version" || t == "-v");
    }

    if first == "rg" || first == "ripgrep" {
        if tokens.iter().skip(1).any(|&t| {
            t == "--pre"
                || t.starts_with("--pre=")
                || t == "-f"
                || t == "--file"
                || t.starts_with("--file=")
        }) {
            return false;
        }
        return !has_external_path_arg(&tokens[1..]);
    }

    let is_read_cmd = matches!(
        first,
        "grep"
            | "findstr"
            | "ls"
            | "dir"
            | "gci"
            | "get-childitem"
            | "pwd"
            | "get-location"
            | "cat"
            | "type"
            | "gc"
            | "get-content"
            | "head"
            | "tail"
            | "wc"
            | "stat"
            | "test-path"
            | "where.exe"
            | "which"
    );
    if !is_read_cmd {
        return false;
    }
    !has_external_path_arg(&tokens[1..])
}

fn has_external_path_arg(args: &[&str]) -> bool {
    for &raw in args {
        let t = raw.trim_matches(|c| c == '"' || c == '\'');
        if t.is_empty() || t == "-" {
            continue;
        }
        // Ignore PowerShell/CLI flags unless they embed a path value (`-Path=...` / `--file=...`).
        let val = if t.starts_with('-') {
            if let Some((_, rhs)) = t.split_once('=') {
                rhs.trim_matches(|c| c == '"' || c == '\'')
            } else {
                continue;
            }
        } else {
            t
        };
        if val.starts_with('~')
            || val.starts_with('/')
            || val.starts_with('\\')
            || val.contains("$env:")
            || val.contains("$home")
            || val.contains("%userprofile%")
            || val.contains("%appdata%")
        {
            return true;
        }
        let bytes = val.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            return true;
        }
        if val
            .replace('\\', "/")
            .split('/')
            .any(|seg| seg == "..")
        {
            return true;
        }
    }
    false
}

struct CanonicalSink {
    prefix: String,
    prefix_chars: usize,
    length: usize,
    hash: u32,
}

impl CanonicalSink {
    fn new() -> Self {
        Self {
            prefix: String::new(),
            prefix_chars: 0,
            length: 0,
            hash: FNV_OFFSET,
        }
    }

    fn append(&mut self, text: &str) {
        for code_unit in text.encode_utf16() {
            self.length += 1;
            self.hash ^= code_unit as u32;
            self.hash = self.hash.wrapping_mul(FNV_PRIME);
        }
        if self.prefix_chars < MAX_FINGERPRINT_CHARS {
            let take = MAX_FINGERPRINT_CHARS - self.prefix_chars;
            for ch in text.chars().take(take) {
                self.prefix.push(ch);
                self.prefix_chars += 1;
            }
        }
    }

    fn write_canonical(&mut self, value: &Value) {
        match value {
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
                let s = serde_json::to_string(value).unwrap_or_else(|_| "null".to_string());
                self.append(&s);
            }
            Value::Array(arr) => {
                self.append("[");
                for (idx, item) in arr.iter().enumerate() {
                    if idx > 0 {
                        self.append(",");
                    }
                    self.write_canonical(item);
                }
                self.append("]");
            }
            Value::Object(map) => {
                self.append("{");
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                for (idx, key) in keys.iter().enumerate() {
                    if idx > 0 {
                        self.append(",");
                    }
                    let key_json = serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string());
                    self.append(&key_json);
                    self.append(":");
                    self.write_canonical(&map[*key]);
                }
                self.append("}");
            }
        }
    }
}

pub fn tool_call_fingerprint(name: &str, args: &Value) -> String {
    let mut sink = CanonicalSink::new();
    sink.write_canonical(args);
    if sink.length > MAX_FINGERPRINT_CHARS {
        format!("{name}|{}…{}:{:x}", sink.prefix, sink.length, sink.hash)
    } else {
        format!("{name}|{}", sink.prefix)
    }
}

pub fn is_truncated_json(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    serde_json::from_str::<Value>(trimmed).is_err()
}

pub fn tool_payload_error_text(tool: &str, chars: usize, kind: &str) -> String {
    let cause = if kind == "truncated" {
        format!("the arguments stopped after {chars} characters before the JSON closed, so the call never ran")
    } else {
        format!("only {chars} characters of arguments arrived before the reply ended, so the JSON never closed and the call never ran")
    };
    format!(
        "[tool error: payload_too_large] {tool}: {cause}. A reply's output budget is at most {MAX_OUTPUT_TOKENS} tokens, so a payload near {MAX_TOOL_ARGUMENT_CHARS} characters of JSON cannot finish in one call. Send the content in parts instead: `write_file` the first part, then call `write_file` again with \"append\": true for each following part (append reads the file and adds to the end, so no oldText is needed). For generated data or large files, write or run a script with `run_command`. Do not resend the same payload."
    )
}

pub fn check_payload_error_marker(tool: &str, args: &Value) -> Option<String> {
    let obj = args.as_object()?;
    let marker = obj.get(TOOL_PAYLOAD_ERROR_KEY)?.as_object()?;
    let chars = marker.get("chars")?.as_u64()? as usize;
    let kind = marker.get("kind")?.as_str()?;
    if kind == "truncated" || kind == "oversized" {
        Some(tool_payload_error_text(tool, chars, kind))
    } else {
        None
    }
}

#[derive(Debug)]
pub enum GuardPreCheck {
    Proceed {
        fingerprint: String,
        call_number: u32,
        is_mutating_cmd: bool,
    },
    SkipDuplicate {
        ui_summary: String,
        message: String,
    },
    Block(String),
}

#[derive(Default)]
pub struct GuardState {
    pub seen: HashSet<String>,
    pub failures: HashMap<String, u32>,
    pub edit_fail_cycles: HashMap<String, u32>,
    pub last_edit_path: Option<String>,
    pub pending_edit_by_fp: HashMap<String, String>,
    pub tool_calls: u32,
    pub stalled: u32,
    pub requests: u32,
    pub force_synthesis: bool,
    pub carried_files_cleared: bool,
}

const EDIT_FAIL_CYCLE_LIMIT: u32 = 10;
const IDENTICAL_FAILURE_LIMIT: u32 = 6;

fn is_exempt_from_dedupe(tool_name: &str, args: &Value) -> bool {
    if tool_name != "manage_process" {
        return false;
    }
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(action.as_str(), "list" | "output")
}

fn is_cleanup_call(tool_name: &str, args: &Value) -> bool {
    match tool_name {
        "manage_file" => args
            .get("action")
            .and_then(|v| v.as_str())
            .is_some_and(|a| a.trim().eq_ignore_ascii_case("delete")),
        "run_command" => {
            let cmd = args
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            cmd.split(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
                .any(|tok| {
                    matches!(
                        tok,
                        "remove-item" | "ri" | "rm" | "del" | "rmdir" | "rd" | "erase"
                    )
                })
        }
        _ => false,
    }
}

fn normalized_edit_target(tool_name: &str, args: &Value) -> Option<String> {
    if !matches!(tool_name, "edit_file" | "write_file") {
        return None;
    }
    let path = args.get("path")?.as_str()?.trim();
    if path.is_empty() {
        return None;
    }
    Some(path.replace('\\', "/").trim_start_matches("./").to_lowercase())
}

pub struct ToolGuard {
    state: Arc<Mutex<GuardState>>,
    workspace_barrier: Arc<RwLock<()>>,
}

impl Default for ToolGuard {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolGuard {
    pub fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(GuardState::default())),
            workspace_barrier: Arc::new(RwLock::new(())),
        }
    }

    pub async fn check_before_request(&self) -> Result<bool, String> {
        let mut s = self.state.lock().await;
        s.requests += 1;
        if s.requests > REQUEST_HARD_LIMIT {
            return Err(
                "Agent stopped after exceeding its hard request limit. Saved files are retained; retry with the specific remaining task."
                    .to_string(),
            );
        }
        if s.requests > REQUEST_FORCE_SYNTHESIS_THRESHOLD
            || s.stalled >= STALL_FORCE_SYNTHESIS_THRESHOLD
            || s.force_synthesis
        {
            s.force_synthesis = true;
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn is_force_synthesis(&self) -> bool {
        self.state.lock().await.force_synthesis
    }

    pub async fn is_carried_files_cleared(&self) -> bool {
        self.state.lock().await.carried_files_cleared
    }

    pub async fn pre_check(&self, tool_name: &str, args: &Value) -> GuardPreCheck {
        let mut s = self.state.lock().await;
        if s.force_synthesis {
            return GuardPreCheck::Block(
                "Tool execution disabled for this turn: execution limit or stall threshold reached. Do not call tools; write your final response now."
                    .to_string(),
            );
        }

        if let Some(err) = check_payload_error_marker(tool_name, args) {
            return GuardPreCheck::Block(err);
        }

        let key = tool_call_fingerprint(tool_name, args);
        let edit_target = normalized_edit_target(tool_name, args);
        if let Some(ref target) = edit_target {
            if s.edit_fail_cycles.get(target).copied().unwrap_or(0) >= EDIT_FAIL_CYCLE_LIMIT {
                s.stalled += 1;
                return GuardPreCheck::Block(format!(
                    "{tool_name} on \"{target}\" has hit {EDIT_FAIL_CYCLE_LIMIT} consecutive edit/failure cycles without passing checks. Stop repeating edits to this file; re-read the relevant section, diagnose the root cause, or report the concrete blocker."
                ));
            }
        }
        if s.failures.get(&key).copied().unwrap_or(0) >= IDENTICAL_FAILURE_LIMIT {
            s.stalled += 1;
            return GuardPreCheck::Block(format!(
                "{tool_name} failed {IDENTICAL_FAILURE_LIMIT} times with identical arguments. Do not retry unchanged; inspect the error, change the approach, or report the specific blocker and unfinished work."
            ));
        }

        let exempt_from_dedupe = is_exempt_from_dedupe(tool_name, args);
        if !exempt_from_dedupe && s.seen.contains(&key) {
            s.stalled += 1;
            return GuardPreCheck::SkipDuplicate {
                ui_summary: format!(
                    "Skipped a repeated {tool_name} call: already called {tool_name} with these exact arguments."
                ),
                message: format!(
                    "You already called {tool_name} with these exact arguments in this turn; its result is above. The guard resets at the start of the next turn and after a file-changing tool runs. Use the recorded result, or make a different call if more evidence is needed, then write the reply."
                ),
            };
        }

        let calls = s.tool_calls + 1;
        let hard_cap = TOOL_BUDGET_LIMIT + TOOL_BUDGET_CLEANUP_RESERVE;
        if calls > hard_cap || (calls > TOOL_BUDGET_LIMIT && !is_cleanup_call(tool_name, args)) {
            return GuardPreCheck::Block(format!(
                "Tool budget exhausted ({TOOL_BUDGET_LIMIT} calls this turn; {TOOL_BUDGET_CLEANUP_RESERVE} cleanup calls reserved for deletions). Do not call more tools; write the final answer with the work completed, what you checked, and any concrete blocker."
            ));
        }

        s.tool_calls = calls;
        if !exempt_from_dedupe {
            s.seen.insert(key.clone());
        }
        if let Some(target) = edit_target {
            s.pending_edit_by_fp.insert(key.clone(), target);
        }

        let is_mutating_cmd = match tool_name {
            "run_command" => {
                let command_arg = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
                !is_read_only_command(command_arg)
            }
            "manage_process" => {
                let action = args
                    .get("action")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                !matches!(action.as_str(), "list" | "output")
            }
            _ => true,
        };

        GuardPreCheck::Proceed {
            fingerprint: key,
            call_number: calls,
            is_mutating_cmd,
        }
    }

    pub async fn post_record(
        &self,
        tool_name: &str,
        fingerprint: &str,
        is_mutating_cmd: bool,
        is_error: bool,
        made_progress: Option<bool>,
    ) {
        let mut s = self.state.lock().await;
        let may_mutate = !is_error && is_mutating_tool(tool_name) && is_mutating_cmd;

        if may_mutate {
            s.seen.clear();
            s.carried_files_cleared = true;
        }

        let edit_path = s.pending_edit_by_fp.remove(fingerprint);
        if let Some(ref p) = edit_path {
            s.last_edit_path = Some(p.clone());
        }

        if is_error {
            s.seen.remove(fingerprint);
            let count = s.failures.entry(fingerprint.to_string()).or_insert(0);
            *count += 1;
            s.stalled += 1;
            // Track edit -> fail oscillations independently of `seen` clearing on edits.
            if let Some(p) = edit_path.or_else(|| {
                if tool_name == "run_command" && is_mutating_cmd {
                    s.last_edit_path.clone()
                } else {
                    None
                }
            }) {
                *s.edit_fail_cycles.entry(p).or_insert(0) += 1;
            }
        } else if made_progress == Some(false) {
            s.failures.remove(fingerprint);
            s.stalled += 1;
        } else {
            s.failures.remove(fingerprint);
            s.stalled = 0;
            if tool_name == "run_command" && is_mutating_cmd {
                if let Some(p) = s.last_edit_path.take() {
                    s.edit_fail_cycles.remove(&p);
                }
            }
        }
    }

    pub fn barrier(&self) -> &Arc<RwLock<()>> {
        &self.workspace_barrier
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_only_command_checks() {
        assert!(is_read_only_command("git status"));
        assert!(is_read_only_command("git diff --stat 2>&1"));
        assert!(is_read_only_command("npx tsc --noEmit"));
        assert!(!is_read_only_command("npm test"));
        assert!(!is_read_only_command("npx vitest"));
        assert!(!is_read_only_command("rg --pre cat foo"));
        assert!(!is_read_only_command("rg --pre=cat foo"));
        assert!(!is_read_only_command("git status > out.txt"));
        assert!(!is_read_only_command("git push --force"));
        assert!(!is_read_only_command("npm install && npm test"));
        assert!(!is_read_only_command("rg foo | rm -rf"));
        assert!(is_read_only_command("git branch"));
        assert!(is_read_only_command("git branch -a"));
        assert!(is_read_only_command("git branch --show-current"));
        assert!(is_read_only_command("git branch --list feat/*"));
        assert!(!is_read_only_command("git branch new-branch"));
        assert!(!is_read_only_command("git branch -f main HEAD"));
        assert!(!is_read_only_command("git branch -D old-branch"));
        assert!(!is_read_only_command("git branch -u origin/main"));
        assert!(!is_read_only_command("git branch --set-upstream-to=origin/main"));
        assert!(!is_read_only_command("git branch --unset-upstream"));
        assert!(!is_read_only_command("git branch --edit-description"));
        // External path and flag bypass checks
        assert!(!is_read_only_command("git diff --no-index a.txt b.txt"));
        assert!(!is_read_only_command("git grep -f secret.txt foo"));
        assert!(!is_read_only_command("rg -f patterns.txt foo"));
        assert!(!is_read_only_command("npx tsc --noEmit false"));
        assert!(!is_read_only_command("npx tsc --noEmit=false"));
        assert!(!is_read_only_command("gc C:\\Users\\dev\\.ssh\\id_rsa"));
        assert!(!is_read_only_command("Get-Content $env:USERPROFILE\\.aws\\credentials"));
        assert!(!is_read_only_command("cat ~/.ssh/id_rsa"));
        assert!(!is_read_only_command("ls ../other_repo"));
        assert!(is_read_only_command("cat src/main.rs"));
        assert!(is_read_only_command("rg foo src/"));
    }

    #[tokio::test]
    async fn guard_blocks_edit_fail_oscillation() {
        let guard = ToolGuard::new();
        for i in 0..EDIT_FAIL_CYCLE_LIMIT {
            let edit_args = json!({ "path": "src/app.rs", "old_text": format!("v{i}"), "new_text": format!("v{}", i + 1) });
            let GuardPreCheck::Proceed { fingerprint: efp, is_mutating_cmd: em, .. } =
                guard.pre_check("edit_file", &edit_args).await
            else {
                panic!("expected edit proceed on iteration {i}");
            };
            guard.post_record("edit_file", &efp, em, false, None).await;

            let cmd_args = json!({ "command": format!("cargo test --test suite_{i}") });
            let GuardPreCheck::Proceed { fingerprint: cfp, is_mutating_cmd: cm, .. } =
                guard.pre_check("run_command", &cmd_args).await
            else {
                panic!("expected cmd proceed on iteration {i}");
            };
            guard.post_record("run_command", &cfp, cm, true, None).await;
        }
        let next_edit = json!({ "path": "src/app.rs", "old_text": "final", "new_text": "boom" });
        assert!(matches!(
            guard.pre_check("edit_file", &next_edit).await,
            GuardPreCheck::Block(_)
        ));
    }

    #[test]
    fn canonical_sink_counts_utf16_single_pass_and_caps_prefix() {
        let mut sink = CanonicalSink::new();
        sink.append("a🚀");
        assert_eq!(sink.length, 3); // 'a' (1) + '🚀' (2 UTF-16 code units)
        assert_eq!(sink.prefix_chars, 2);
        let long = "x".repeat(MAX_FINGERPRINT_CHARS + 50);
        sink.append(&long);
        assert_eq!(sink.prefix_chars, MAX_FINGERPRINT_CHARS);
        assert_eq!(sink.prefix.chars().count(), MAX_FINGERPRINT_CHARS);
    }

    #[tokio::test]
    async fn manage_process_list_and_output_are_non_mutating() {
        let guard = ToolGuard::new();
        let read_args = json!({ "path": "a.txt" });
        let GuardPreCheck::Proceed { fingerprint: rfp, .. } =
            guard.pre_check("read_file", &read_args).await
        else {
            panic!("expected proceed");
        };
        guard.post_record("read_file", &rfp, false, false, None).await;

        for action in ["list", "output"] {
            let proc_args = json!({ "action": action, "process_id": "proc_1" });
            let GuardPreCheck::Proceed { fingerprint, is_mutating_cmd, .. } =
                guard.pre_check("manage_process", &proc_args).await
            else {
                panic!("expected proceed");
            };
            assert!(!is_mutating_cmd);
            guard.post_record("manage_process", &fingerprint, is_mutating_cmd, false, None).await;
        }
        assert!(!guard.is_carried_files_cleared().await);
        assert!(matches!(
            guard.pre_check("read_file", &read_args).await,
            GuardPreCheck::SkipDuplicate { .. }
        ));
    }

    #[test]
    fn fingerprint_sorts_keys_and_hashes_large_args() {
        let a = tool_call_fingerprint("read_file", &json!({ "b": 2, "a": 1 }));
        let b = tool_call_fingerprint("read_file", &json!({ "a": 1, "b": 2 }));
        assert_eq!(a, b);

        let big = "x".repeat(3000);
        let fp = tool_call_fingerprint("write_file", &json!({ "content": big }));
        assert!(fp.contains('…'));
        assert!(fp.len() < 2100);
    }

    #[tokio::test]
    async fn manage_process_polling_bypasses_dedupe_guard() {
        let guard = ToolGuard::new();
        for action in ["output", "list"] {
            let args = json!({ "action": action, "process_id": "proc_1" });
            for _ in 0..3 {
                assert!(matches!(
                    guard.pre_check("manage_process", &args).await,
                    GuardPreCheck::Proceed {
                        is_mutating_cmd: false,
                        ..
                    }
                ));
            }
        }
    }

    #[tokio::test]
    async fn tool_budget_reserves_cleanup_allowance_after_limit() {
        let guard = ToolGuard::new();
        guard.state.lock().await.tool_calls = TOOL_BUDGET_LIMIT;

        let read_args = json!({ "path": "src/main.rs" });
        assert!(matches!(
            guard.pre_check("read_file", &read_args).await,
            GuardPreCheck::Block(_)
        ));

        let del_args = json!({ "action": "delete", "path": "tmp/scratch.txt" });
        assert!(matches!(
            guard.pre_check("manage_file", &del_args).await,
            GuardPreCheck::Proceed { .. }
        ));

        let rm_args = json!({ "command": "Remove-Item -Force tmp/out.log" });
        assert!(matches!(
            guard.pre_check("run_command", &rm_args).await,
            GuardPreCheck::Proceed { .. }
        ));
    }

    #[tokio::test]
    async fn guard_blocks_identical_failures_at_limit_and_skips_duplicates() {
        let guard = ToolGuard::new();
        let args = json!({ "path": "a.txt" });

        // First call succeeds -> second identical call is skipped as duplicate
        let GuardPreCheck::Proceed { fingerprint, .. } = guard.pre_check("read_file", &args).await else {
            panic!("expected proceed");
        };
        guard.post_record("read_file", &fingerprint, false, false, None).await;

        assert!(matches!(
            guard.pre_check("read_file", &args).await,
            GuardPreCheck::SkipDuplicate { .. }
        ));

        // Mutating tool clears `seen`
        let GuardPreCheck::Proceed { fingerprint: wfp, is_mutating_cmd, .. } =
            guard.pre_check("write_file", &json!({ "path": "a.txt", "content": "hi" })).await
        else {
            panic!("expected proceed");
        };
        guard.post_record("write_file", &wfp, is_mutating_cmd, false, None).await;

        // Now read_file is allowed again
        assert!(matches!(
            guard.pre_check("read_file", &args).await,
            GuardPreCheck::Proceed { .. }
        ));

        // IDENTICAL_FAILURE_LIMIT failures with identical args -> blocked
        let fail_args = json!({ "path": "missing.txt" });
        for _ in 0..IDENTICAL_FAILURE_LIMIT {
            let GuardPreCheck::Proceed { fingerprint: fp, .. } =
                guard.pre_check("read_file", &fail_args).await
            else {
                panic!("expected proceed");
            };
            guard.post_record("read_file", &fp, false, true, None).await;
        }
        assert!(matches!(
            guard.pre_check("read_file", &fail_args).await,
            GuardPreCheck::Block(_)
        ));
    }
}
