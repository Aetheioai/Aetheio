use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

pub const MAX_FINGERPRINT_CHARS: usize = 2_000;
pub const MAX_OUTPUT_TOKENS: usize = 163_840;
pub const MAX_TOOL_ARGUMENT_CHARS: usize = 9_600_000;
pub const TOOL_PAYLOAD_ERROR_KEY: &str = "__aetheio_payload_error";
pub const MAX_IDENTICAL_FAILURES: u32 = 3;
pub const MAX_CONSECUTIVE_SKIPS: u32 = 3;
const MAX_RECENT_CALLS: usize = 24;
const MAX_CYCLE_PERIOD: usize = 6;
const MIN_CYCLE_REPEATS: usize = 3;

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

    let raw_tokens: Vec<&str> = cleaned.split_whitespace().collect();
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
                || t == "--open-files-in-pager"
                || t.starts_with("--open-files-in-pager=")
        });
        if unsafe_git {
            return false;
        }
        let Some(&sub) = tokens.get(1) else {
            return false;
        };
        if matches!(sub, "grep" | "diff")
            && raw_tokens.iter().skip(2).any(|&t| {
                let tl = t.to_ascii_lowercase();
                // Case-sensitive for `-f` so `-F` (--fixed-strings) stays allowed.
                t == "-f"
                    || (t.starts_with("-f") && !t.starts_with("--"))
                    || tl == "--file"
                    || tl.starts_with("--file=")
                    || (sub == "grep" && (t == "-O" || t.starts_with("-O")))
            })
        {
            return false;
        }
        if matches!(sub, "blame" | "ls-files") && has_external_path_arg(&tokens[2..]) {
            return false;
        }
        if sub == "branch" {
            let mut allow_positional = false;
            for &t in tokens.iter().skip(2) {
                if t.starts_with('-') {
                    if matches!(
                        t,
                        "--delete"
                            | "--move"
                            | "--copy"
                            | "--force"
                            | "--unset-upstream"
                            | "--edit-description"
                    ) || t.starts_with("--set-upstream-to")
                        || t.starts_with("--track")
                        || (!t.starts_with("--")
                            && t[1..]
                                .bytes()
                                .any(|b| matches!(b, b'd' | b'm' | b'c' | b'f' | b'u' | b't')))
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
        let has_unsafe_tsc = tokens.iter().any(|&t| {
            matches!(
                t,
                "-b" | "--build"
                    | "-w"
                    | "--watch"
                    | "--outdir"
                    | "--outfile"
                    | "--declarationdir"
            ) || t.starts_with("--outdir=")
                || t.starts_with("--outfile=")
                || t.starts_with("--declarationdir=")
        });
        if has_noemit_false || has_unsafe_tsc || has_external_path_arg(&tokens[1..]) {
            return false;
        }
        return tokens
            .iter()
            .any(|&t| t == "--noemit" || t == "--version" || t == "-v");
    }

    if first == "rg" || first == "ripgrep" {
        if raw_tokens.iter().skip(1).any(|&t| {
            let tl = t.to_ascii_lowercase();
            tl == "--pre"
                || tl.starts_with("--pre=")
                || t == "-f"
                || (t.starts_with("-f") && !t.starts_with("--"))
                || tl == "--file"
                || tl.starts_with("--file=")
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
    fn strip_wrappers(s: &str) -> &str {
        s.trim_matches(|c| matches!(c, '"' | '\'' | '(' | ')' | '[' | ']' | ','))
    }
    for &raw in args {
        let t = strip_wrappers(raw);
        if t.is_empty() || t == "-" {
            continue;
        }
        // Ignore CLI flags unless they embed a path value (`-Path=...`, `--file=...`, `-Path:...`).
        let val = if t.starts_with('-') {
            if let Some((_, rhs)) = t.split_once('=').or_else(|| t.split_once(':')) {
                strip_wrappers(rhs)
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
            || val.contains("${env:")
            || val.contains("$home")
            || val.contains("$pshome")
            || val.contains("%userprofile%")
            || val.contains("%appdata%")
            || val.contains("%localappdata%")
            || val.contains("%temp%")
            || val.contains("%tmp%")
            || val.contains("%homedrive%")
            || val.contains("%homepath%")
            || val.contains("%systemroot%")
            || val.contains("%windir%")
            || val.contains("%programdata%")
            || val.contains("%programfiles%")
        {
            return true;
        }
        if let Some((prefix, _)) = val.split_once(':') {
            let is_drive = prefix.len() == 1 && prefix.as_bytes()[0].is_ascii_alphabetic();
            let is_psdrive = matches!(
                prefix,
                "env"
                    | "hklm"
                    | "hkcu"
                    | "hkcr"
                    | "hku"
                    | "hkcc"
                    | "cert"
                    | "variable"
                    | "function"
                    | "alias"
                    | "wsman"
                    | "registry"
            );
            if is_drive || is_psdrive {
                return true;
            }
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
    pub carried_files_cleared: bool,
    /// Sub-agents spawned this turn. A file mutation clears `seen`, so without a
    /// cumulative cap the same delegation can be replayed for full cost.
    pub delegated_subagents: u32,
    /// Consecutive identical failures per fingerprint: `(count, last_outcome_hash)`.
    pub failure_streaks: HashMap<String, (u32, u32)>,
    /// Sliding window of `(fingerprint, outcome_hash)` kept across mutations so
    /// oscillating `edit -> fail -> edit -> fail` cycles are caught.
    pub recent_calls: VecDeque<(String, u32)>,
    /// Consecutive `SkipDuplicate` responses without a proceeding call.
    pub consecutive_skips: u32,
}

fn outcome_hash(is_error: bool, output: Option<&str>) -> u32 {
    let mut hash = FNV_OFFSET ^ u32::from(is_error);
    hash = hash.wrapping_mul(FNV_PRIME);
    if let Some(text) = output {
        for ch in text.chars().take(MAX_FINGERPRINT_CHARS) {
            hash ^= ch as u32;
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    }
    hash
}

/// Returns the repeating cycle length when the tail of `recent` ends with
/// `MIN_CYCLE_REPEATS` identical `(fingerprint, outcome_hash)` blocks and
/// `next_fp` would begin another repetition.
fn detect_repeating_cycle(recent: &VecDeque<(String, u32)>, next_fp: &str) -> Option<usize> {
    let len = recent.len();
    for period in 2..=MAX_CYCLE_PERIOD {
        let needed = period * MIN_CYCLE_REPEATS;
        if len < needed {
            continue;
        }
        let start = len - needed;
        if recent[start].0 != next_fp {
            continue;
        }
        let mut all_match = true;
        for offset in 0..period {
            let expected = &recent[start + offset];
            for rep in 1..MIN_CYCLE_REPEATS {
                if &recent[start + rep * period + offset] != expected {
                    all_match = false;
                    break;
                }
            }
            if !all_match {
                break;
            }
        }
        if all_match {
            return Some(period);
        }
    }
    None
}

/// Total sub-agents one turn may spawn, across every `delegate_task` call.
///
/// Not a step or stall budget. Dedupe is cleared by every file mutation, so a
/// model that writes a file between batches could otherwise replay the same
/// delegation indefinitely and pay for it each time.
pub const MAX_DELEGATED_SUBAGENTS_PER_TURN: u32 = 40;

/// Batch-scoped record of which sub-agent has already written a path.
///
/// Two general sub-agents editing the same file used to race through the
/// workspace barrier: serialized, but last-writer-wins with no signal to either
/// agent. Owning a path for the batch turns that silent overwrite into a
/// reported conflict the model can act on.
#[derive(Default)]
pub struct PathOwnership {
    owners: Mutex<HashMap<String, String>>,
}

impl PathOwnership {
    pub fn new() -> Self {
        Self::default()
    }

    /// Claims every path for `owner`. Returns the first conflicting path, if any.
    pub async fn claim(&self, owner: &str, paths: &[String]) -> Result<(), (String, String)> {
        let mut owners = self.owners.lock().await;
        for path in paths {
            match owners.get(path) {
                Some(existing) if existing != owner => {
                    return Err((path.clone(), existing.clone()));
                }
                _ => {}
            }
        }
        for path in paths {
            owners.insert(path.clone(), owner.to_string());
        }
        Ok(())
    }
}

/// Normalized paths a mutating tool will touch, for conflict detection.
pub fn mutation_targets(tool_name: &str, args: &Value) -> Vec<String> {
    let read = |key: &str| {
        args.get(key)
            .and_then(|v| v.as_str())
            .map(|s| s.trim().replace('\\', "/").to_lowercase())
            .filter(|s| !s.is_empty())
    };
    let mut out = Vec::new();
    match tool_name {
        "write_file" | "edit_file" => {
            if let Some(p) = read("path") {
                out.push(p);
            }
        }
        "manage_file" => {
            if let Some(p) = read("path") {
                out.push(p);
            }
            if let Some(p) = read("destination") {
                out.push(p);
            }
        }
        "apply_patch" => {
            if let Some(patch) = args.get("patch").and_then(|v| v.as_str()) {
                for line in patch.lines() {
                    let trimmed = line.trim();
                    for prefix in ["*** Add File: ", "*** Update File: ", "*** Delete File: "] {
                        if let Some(rest) = trimmed.strip_prefix(prefix) {
                            let p = rest.trim().replace('\\', "/").to_lowercase();
                            if !p.is_empty() {
                                out.push(p);
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
    out.dedup();
    out
}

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

    pub async fn is_carried_files_cleared(&self) -> bool {
        self.state.lock().await.carried_files_cleared
    }

    pub async fn pre_check(&self, tool_name: &str, args: &Value) -> GuardPreCheck {
        if let Some(err) = check_payload_error_marker(tool_name, args) {
            return GuardPreCheck::Block(err);
        }

        let mut s = self.state.lock().await;
        let key = tool_call_fingerprint(tool_name, args);

        if let Some(&(count, _)) = s.failure_streaks.get(&key) {
            if count >= MAX_IDENTICAL_FAILURES {
                s.consecutive_skips = 0;
                return GuardPreCheck::Block(format!(
                    "Blocked {tool_name}: this exact call failed {count} times in a row with the same error. Change the arguments or approach instead of retrying it."
                ));
            }
        }

        // A correctness guard, not a budget: an identical call whose result is
        // already in context can never produce new information, so replaying it
        // only burns passes. Resets on the next turn and after a mutation.
        let exempt_from_dedupe = is_exempt_from_dedupe(tool_name, args);
        if !exempt_from_dedupe && s.seen.contains(&key) {
            s.consecutive_skips = s.consecutive_skips.saturating_add(1);
            if s.consecutive_skips >= MAX_CONSECUTIVE_SKIPS {
                let skips = s.consecutive_skips;
                s.consecutive_skips = 0;
                return GuardPreCheck::Block(format!(
                    "Blocked {tool_name}: repeated already-answered calls {skips} times in a row. Stop repeating identical calls and either try a different action or write the reply."
                ));
            }
            return GuardPreCheck::SkipDuplicate {
                ui_summary: format!(
                    "Skipped a repeated {tool_name} call: already called {tool_name} with these exact arguments."
                ),
                message: format!(
                    "You already called {tool_name} with these exact arguments in this turn; its result is above. The guard resets at the start of the next turn and after a file-changing tool runs. Use the recorded result, or make a different call if more evidence is needed, then write the reply."
                ),
            };
        }

        if let Some(period) = detect_repeating_cycle(&s.recent_calls, &key) {
            s.consecutive_skips = 0;
            // Drop one repetition so a genuinely different attempt can proceed cleanly.
            for _ in 0..period {
                s.recent_calls.pop_back();
            }
            return GuardPreCheck::Block(format!(
                "Blocked {tool_name}: detected a repeating {period}-step loop producing the same result {MIN_CYCLE_REPEATS} times in a row. Change strategy instead of repeating the same cycle."
            ));
        }

        s.consecutive_skips = 0;

        if !exempt_from_dedupe {
            s.seen.insert(key.clone());
        }

        if tool_name == "delegate_task" {
            let requested = args
                .get("tasks")
                .and_then(|v| v.as_array())
                .map(|a| a.len() as u32)
                .unwrap_or(0);
            if s.delegated_subagents.saturating_add(requested) > MAX_DELEGATED_SUBAGENTS_PER_TURN {
                s.seen.remove(&key);
                return GuardPreCheck::Block(format!(
                    "This turn has already spawned {} of its {} sub-agent budget; this call would add {requested} more. Split the work into fewer sub-agents, do the rest directly, or start a new turn.",
                    s.delegated_subagents, MAX_DELEGATED_SUBAGENTS_PER_TURN
                ));
            }
            s.delegated_subagents = s.delegated_subagents.saturating_add(requested);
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
            is_mutating_cmd,
        }
    }

    pub async fn post_record(
        &self,
        tool_name: &str,
        fingerprint: &str,
        is_mutating_cmd: bool,
        is_error: bool,
    ) {
        self.post_record_with_output(tool_name, fingerprint, is_mutating_cmd, is_error, None)
            .await;
    }

    pub async fn post_record_with_output(
        &self,
        tool_name: &str,
        fingerprint: &str,
        is_mutating_cmd: bool,
        is_error: bool,
        output: Option<&str>,
    ) {
        let mut s = self.state.lock().await;
        let out_hash = outcome_hash(is_error, output);
        let may_mutate = !is_error && is_mutating_tool(tool_name) && is_mutating_cmd;

        if may_mutate {
            s.seen.clear();
            s.failure_streaks.clear();
            s.carried_files_cleared = true;
        }

        if is_error {
            let entry = s
                .failure_streaks
                .entry(fingerprint.to_string())
                .or_insert((0, out_hash));
            if entry.1 == out_hash {
                entry.0 = entry.0.saturating_add(1);
            } else {
                *entry = (1, out_hash);
            }
            if entry.0 < MAX_IDENTICAL_FAILURES {
                s.seen.remove(fingerprint);
            }
        } else {
            s.failure_streaks.remove(fingerprint);
        }

        if s.recent_calls.len() >= MAX_RECENT_CALLS {
            s.recent_calls.pop_front();
        }
        s.recent_calls.push_back((fingerprint.to_string(), out_hash));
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
        // Case-sensitive -F (fixed-strings) allowed, -f/-O/bundled branch flags/PSDrives/tsc emit flags blocked
        assert!(is_read_only_command("rg -F foo src/"));
        assert!(is_read_only_command("git grep -F foo"));
        assert!(!is_read_only_command("rg -fpatterns.txt foo"));
        assert!(!is_read_only_command("git grep -fsecret.txt foo"));
        assert!(!is_read_only_command("git grep --open-files-in-pager=sh foo"));
        assert!(!is_read_only_command("git grep -Osh foo"));
        assert!(!is_read_only_command("git branch -df old-branch"));
        assert!(!is_read_only_command("git blame ../other/file.rs"));
        assert!(!is_read_only_command("npx tsc --noEmit --build"));
        assert!(!is_read_only_command("npx tsc --noEmit --watch"));
        assert!(!is_read_only_command("npx tsc --noEmit -p ../other/tsconfig.json"));
        assert!(!is_read_only_command("Get-Content -Path:C:\\Users\\dev\\.ssh\\id_rsa"));
        assert!(!is_read_only_command("Get-Content env:OPENAI_API_KEY"));
        assert!(!is_read_only_command("Get-Content ${env:USERPROFILE}\\.aws\\credentials"));
        assert!(!is_read_only_command("gc ('..\\secret.txt')"));
        assert!(!is_read_only_command("ls %LOCALAPPDATA%\\foo"));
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
        guard.post_record("read_file", &rfp, false, false).await;

        for action in ["list", "output"] {
            let proc_args = json!({ "action": action, "process_id": "proc_1" });
            let GuardPreCheck::Proceed { fingerprint, is_mutating_cmd, .. } =
                guard.pre_check("manage_process", &proc_args).await
            else {
                panic!("expected proceed");
            };
            assert!(!is_mutating_cmd);
            guard.post_record("manage_process", &fingerprint, is_mutating_cmd, false).await;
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
    async fn guard_skips_duplicates_and_clears_on_mutation() {
        let guard = ToolGuard::new();
        let args = json!({ "path": "a.txt" });

        // First call succeeds -> second identical call is skipped as duplicate
        let GuardPreCheck::Proceed { fingerprint, .. } = guard.pre_check("read_file", &args).await else {
            panic!("expected proceed");
        };
        guard.post_record("read_file", &fingerprint, false, false).await;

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
        guard.post_record("write_file", &wfp, is_mutating_cmd, false).await;

        // Now read_file is allowed again
        assert!(matches!(
            guard.pre_check("read_file", &args).await,
            GuardPreCheck::Proceed { .. }
        ));
    }

    fn delegate_args(count: usize) -> serde_json::Value {
        let tasks: Vec<serde_json::Value> = (0..count)
            .map(|i| json!({ "task": format!("task {i}") }))
            .collect();
        json!({ "tasks": tasks })
    }

    #[tokio::test]
    async fn delegation_budget_survives_a_mutation_that_clears_dedupe() {
        let guard = ToolGuard::new();

        // 20 + 20 exhausts the 40-sub-agent turn budget.
        for _ in 0..2 {
            let GuardPreCheck::Proceed { fingerprint, is_mutating_cmd, .. } =
                guard.pre_check("delegate_task", &delegate_args(20)).await
            else {
                panic!("expected proceed");
            };
            guard.post_record("delegate_task", &fingerprint, is_mutating_cmd, false).await;

            // A mutation wipes `seen`, so the old guard would replay the batch.
            let GuardPreCheck::Proceed { fingerprint: fp, is_mutating_cmd: m, .. } =
                guard.pre_check("write_file", &json!({ "path": "x", "content": "y" })).await
            else {
                panic!("expected proceed");
            };
            guard.post_record("write_file", &fp, m, false).await;
        }

        assert!(matches!(
            guard.pre_check("delegate_task", &delegate_args(1)).await,
            GuardPreCheck::Block(_)
        ));
    }

    #[tokio::test]
    async fn delegation_over_budget_is_blocked_before_running() {
        let guard = ToolGuard::new();
        let GuardPreCheck::Block(msg) = guard
            .pre_check("delegate_task", &delegate_args(MAX_DELEGATED_SUBAGENTS_PER_TURN as usize + 1))
            .await
        else {
            panic!("expected block");
        };
        assert!(msg.contains("sub-agent budget"));

        // A blocked call must not consume budget or poison the dedupe set.
        let GuardPreCheck::Proceed { .. } = guard.pre_check("delegate_task", &delegate_args(5)).await else {
            panic!("expected proceed after a blocked call");
        };
    }

    #[tokio::test]
    async fn path_ownership_reports_the_conflicting_owner() {
        let own = PathOwnership::new();
        let paths = vec!["src/a.rs".to_string()];

        assert!(own.claim("agent-1", &paths).await.is_ok());
        // The same owner may write again.
        assert!(own.claim("agent-1", &paths).await.is_ok());

        let conflict = own.claim("agent-2", &paths).await.unwrap_err();
        assert_eq!(conflict.0, "src/a.rs");
        assert_eq!(conflict.1, "agent-1");

        // A different path is free.
        assert!(own.claim("agent-2", &["src/b.rs".to_string()]).await.is_ok());
    }

    #[test]
    fn mutation_targets_normalizes_paths_and_reads_patch_headers() {
        assert_eq!(
            mutation_targets("write_file", &json!({ "path": "Src\\A.RS" })),
            vec!["src/a.rs"]
        );
        assert_eq!(
            mutation_targets("manage_file", &json!({ "action": "move", "path": "a.txt", "destination": "b.txt" })),
            vec!["a.txt", "b.txt"]
        );
        let patch = json!({
            "patch": "*** Begin Patch\n*** Update File: src/x.rs\n*** Add File: src/y.rs\n*** End Patch"
        });
        assert_eq!(mutation_targets("apply_patch", &patch), vec!["src/x.rs", "src/y.rs"]);
        assert!(mutation_targets("read_file", &json!({ "path": "a.txt" })).is_empty());
    }

    #[tokio::test]
    async fn repeated_identical_failures_block_after_streak_and_reset_on_new_error() {
        let guard = ToolGuard::new();
        let args = json!({ "path": "missing.txt" });

        // Changing error resets the streak and stays allowed.
        for err_msg in ["err-a", "err-b", "err-c"] {
            let GuardPreCheck::Proceed { fingerprint, .. } = guard.pre_check("read_file", &args).await else {
                panic!("expected proceed when error changes");
            };
            guard
                .post_record_with_output("read_file", &fingerprint, false, true, Some(err_msg))
                .await;
        }

        // Same error MAX_IDENTICAL_FAILURES times in a row triggers a block.
        for _ in 0..MAX_IDENTICAL_FAILURES {
            let GuardPreCheck::Proceed { fingerprint, .. } = guard.pre_check("read_file", &args).await else {
                panic!("expected proceed before streak limit");
            };
            guard
                .post_record_with_output("read_file", &fingerprint, false, true, Some("same-err"))
                .await;
        }

        assert!(matches!(
            guard.pre_check("read_file", &args).await,
            GuardPreCheck::Block(msg) if msg.contains("failed 3 times")
        ));
    }

    #[tokio::test]
    async fn repeating_mutating_cycle_is_blocked() {
        let guard = ToolGuard::new();
        let edit_args = json!({ "path": "a.rs", "oldText": "x", "newText": "y" });
        let test_args = json!({ "command": "cargo test" });

        for _ in 0..MIN_CYCLE_REPEATS {
            let GuardPreCheck::Proceed { fingerprint: efp, is_mutating_cmd: em, .. } =
                guard.pre_check("edit_file", &edit_args).await
            else {
                panic!("expected edit_file to proceed");
            };
            guard
                .post_record_with_output("edit_file", &efp, em, false, Some("edited"))
                .await;

            let GuardPreCheck::Proceed { fingerprint: tfp, is_mutating_cmd: tm, .. } =
                guard.pre_check("run_command", &test_args).await
            else {
                panic!("expected run_command to proceed");
            };
            guard
                .post_record_with_output("run_command", &tfp, tm, true, Some("test failed"))
                .await;
        }

        assert!(matches!(
            guard.pre_check("edit_file", &edit_args).await,
            GuardPreCheck::Block(msg) if msg.contains("repeating 2-step loop")
        ));

        // After the block clears one repetition, a different call proceeds.
        assert!(matches!(
            guard.pre_check("edit_file", &json!({ "path": "b.rs", "oldText": "x", "newText": "z" })).await,
            GuardPreCheck::Proceed { .. }
        ));
    }

    #[tokio::test]
    async fn consecutive_duplicate_skips_escalate_to_block() {
        let guard = ToolGuard::new();
        let args = json!({ "path": "a.txt" });

        let GuardPreCheck::Proceed { fingerprint, .. } = guard.pre_check("read_file", &args).await else {
            panic!("expected initial proceed");
        };
        guard.post_record("read_file", &fingerprint, false, false).await;

        for _ in 0..(MAX_CONSECUTIVE_SKIPS - 1) {
            assert!(matches!(
                guard.pre_check("read_file", &args).await,
                GuardPreCheck::SkipDuplicate { .. }
            ));
        }

        assert!(matches!(
            guard.pre_check("read_file", &args).await,
            GuardPreCheck::Block(msg) if msg.contains("already-answered calls")
        ));
    }
}
