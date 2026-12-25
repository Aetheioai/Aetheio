use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{Mutex, OnceCell};

use crate::native_fs::{assert_workspace_access, resolve_target_path};
use crate::native_state::{strip_win_verbatim, workspace_for_session};

const MAX_BG_PROCESSES: usize = 40;
const MAX_BG_BUFFER_BYTES: usize = 250_000;
const KEEP_BG_BUFFER_BYTES: usize = 200_000;

#[derive(Debug, Clone)]
pub struct ShellInfo {
    pub kind: String,
    pub name: String,
    pub executable: String,
}

static CACHED_SHELL: OnceCell<ShellInfo> = OnceCell::const_new();

pub async fn detect_shell_async() -> ShellInfo {
    CACHED_SHELL
        .get_or_init(|| async {
            if cfg!(windows) {
                let mut cmd = Command::new("where.exe");
                cmd.arg("pwsh.exe")
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null());
                #[cfg(windows)]
                {
                    const CREATE_NO_WINDOW: u32 = 0x08000000;
                    cmd.creation_flags(CREATE_NO_WINDOW);
                }
                if let Ok(Ok(out)) =
                    tokio::time::timeout(Duration::from_millis(2500), cmd.output()).await
                {
                    if out.status.success() {
                        let stdout = String::from_utf8_lossy(&out.stdout);
                        if let Some(first) = stdout
                            .lines()
                            .map(|l| l.trim())
                            .find(|l| !l.is_empty() && Path::new(l).exists())
                        {
                            return ShellInfo {
                                kind: "pwsh".to_string(),
                                name: "PowerShell 7".to_string(),
                                executable: first.to_string(),
                            };
                        }
                    }
                }
                ShellInfo {
                    kind: "powershell".to_string(),
                    name: "Windows PowerShell".to_string(),
                    executable: "powershell.exe".to_string(),
                }
            } else {
                let sh = if Path::new("/bin/bash").exists() {
                    "/bin/bash"
                } else {
                    "/bin/sh"
                };
                let name = Path::new(sh)
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "sh".to_string());
                ShellInfo {
                    kind: "posix".to_string(),
                    name,
                    executable: sh.to_string(),
                }
            }
        })
        .await
        .clone()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProcessInfo {
    pub process_id: String,
    pub session_id: String,
    pub command: String,
    pub cwd: String,
    pub pid: Option<u32>,
    pub status: String,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub urls: Vec<String>,
    pub output_length: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeProcessReadResult {
    #[serde(flatten)]
    pub info: NativeProcessInfo,
    pub output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

struct ManagedProcess {
    process_id: String,
    session_id: String,
    command: String,
    cwd: String,
    pid: Option<u32>,
    status: String,
    exit_code: Option<i32>,
    started_at: u64,
    ended_at: Option<u64>,
    output: String,
    char_count: usize,
    localhost_urls: Vec<String>,
    stdin: Arc<Mutex<Option<ChildStdin>>>,
    kill_notify: Arc<tokio::sync::Notify>,
}

impl ManagedProcess {
    fn to_info(&self) -> NativeProcessInfo {
        NativeProcessInfo {
            process_id: self.process_id.clone(),
            session_id: self.session_id.clone(),
            command: self.command.clone(),
            cwd: self.cwd.clone(),
            pid: self.pid,
            status: self.status.clone(),
            exit_code: self.exit_code,
            started_at: self.started_at,
            ended_at: self.ended_at,
            urls: self.localhost_urls.clone(),
            output_length: self.char_count,
        }
    }
}

pub struct NativeProcessManager {
    processes: Arc<Mutex<HashMap<String, Arc<Mutex<ManagedProcess>>>>>,
    // Serializes terminal creation so two concurrent opens cannot both miss
    // the reuse scan and spawn duplicate shells for one chat.
    open_terminal: Mutex<()>,
}

impl NativeProcessManager {
    pub fn new() -> Self {
        Self {
            processes: Arc::new(Mutex::new(HashMap::new())),
            open_terminal: Mutex::new(()),
        }
    }

    pub async fn kill_session_processes(&self, session_id: &str) {
        let entries: Vec<Arc<Mutex<ManagedProcess>>> = {
            let map = self.processes.lock().await;
            map.values().cloned().collect()
        };
        let mut tasks = tokio::task::JoinSet::new();
        for proc_arc in entries {
            let (pid, stdin_arc, kill_notify) = {
                let mut proc = proc_arc.lock().await;
                if proc.session_id == session_id && proc.status == "running" {
                    proc.status = "killed".to_string();
                    proc.ended_at = Some(now_epoch_ms());
                    (
                        proc.pid,
                        Some(Arc::clone(&proc.stdin)),
                        Some(Arc::clone(&proc.kill_notify)),
                    )
                } else {
                    (None, None, None)
                }
            };
            if pid.is_some() || stdin_arc.is_some() || kill_notify.is_some() {
                tasks.spawn(async move {
                    kill_process_tree(pid).await;
                    if let Some(n) = kill_notify {
                        n.notify_one();
                    }
                    if let Some(s) = stdin_arc {
                        if let Ok(mut g) =
                            tokio::time::timeout(Duration::from_millis(200), s.lock()).await
                        {
                            *g = None;
                        }
                    }
                });
            }
        }
        while tasks.join_next().await.is_some() {}
        let mut map = self.processes.lock().await;
        let stale_terminals: Vec<String> = map
            .iter()
            .filter_map(|(key, arc)| {
                let p = arc.try_lock().ok()?;
                (p.session_id == session_id && p.process_id.starts_with("term_"))
                    .then(|| key.clone())
            })
            .collect();
        for key in stale_terminals {
            map.remove(&key);
        }
    }

    pub async fn kill_all(&self) {
        let entries: Vec<Arc<Mutex<ManagedProcess>>> = {
            let mut map = self.processes.lock().await;
            let vals: Vec<_> = map.values().cloned().collect();
            map.clear();
            vals
        };
        let mut tasks = tokio::task::JoinSet::new();
        for proc_arc in entries {
            let (pid, stdin_arc, kill_notify) = {
                let mut proc = proc_arc.lock().await;
                if proc.status == "running" {
                    proc.status = "killed".to_string();
                    (
                        proc.pid,
                        Some(Arc::clone(&proc.stdin)),
                        Some(Arc::clone(&proc.kill_notify)),
                    )
                } else {
                    (None, None, None)
                }
            };
            if pid.is_some() || stdin_arc.is_some() || kill_notify.is_some() {
                tasks.spawn(async move {
                    kill_process_tree(pid).await;
                    if let Some(n) = kill_notify {
                        n.notify_one();
                    }
                    if let Some(s) = stdin_arc {
                        if let Ok(mut g) =
                            tokio::time::timeout(Duration::from_millis(200), s.lock()).await
                        {
                            *g = None;
                        }
                    }
                });
            }
        }
        while tasks.join_next().await.is_some() {}
    }
}

impl Default for NativeProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn resolve_bundled_python_path(app: Option<&AppHandle>) -> Option<PathBuf> {
    static CACHED_PYTHON_PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    CACHED_PYTHON_PATH
        .get_or_init(|| {
            if let Some(app_handle) = app {
                if let Ok(res_dir) = app_handle.path().resource_dir() {
                    let candidate = res_dir.join("python-packages");
                    if candidate.exists() {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(debug_assertions)]
            {
                let dev_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("..")
                    .join("resources")
                    .join("python-packages");
                if dev_candidate.exists() {
                    return Some(dev_candidate);
                }
            }
            None
        })
        .clone()
}

pub(crate) fn apply_command_env(cmd: &mut Command, app: Option<&AppHandle>) {
    cmd.env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUTF8", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env("FORCE_COLOR", "0")
        .env("NO_COLOR", "1");

    if let Some(bundled) = resolve_bundled_python_path(app) {
        let bundled_str = bundled.to_string_lossy().into_owned();
        let sep = if cfg!(windows) { ";" } else { ":" };
        let next_pp = match std::env::var("PYTHONPATH") {
            Ok(existing) if !existing.is_empty() => format!("{bundled_str}{sep}{existing}"),
            _ => bundled_str,
        };
        cmd.env("PYTHONPATH", next_pp);
    }
}

pub(crate) struct TempScriptFile(Option<PathBuf>);

impl Drop for TempScriptFile {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(crate) fn build_shell_spawn_args(
    command: &str,
    shell_info: &ShellInfo,
) -> Result<(String, Vec<String>, TempScriptFile), String> {
    if shell_info.kind == "pwsh" || shell_info.kind == "powershell" {
        let utf8_bootstrap = "$global:LASTEXITCODE = $null; \
            $ErrorActionPreference = \"Continue\"; \
            $ProgressPreference = \"SilentlyContinue\"; \
            [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
        let exit_footer = "\n$__aetheio_ok = $?\n\
            if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE } \
            elseif (-not $__aetheio_ok) { exit 1 }";
        let script = format!("{utf8_bootstrap}\n{command}{exit_footer}");
        let utf16_bytes: Vec<u8> = script
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        let encoded = BASE64.encode(&utf16_bytes);
        if encoded.len() <= 28_000 {
            return Ok((
                shell_info.executable.clone(),
                vec![
                    "-NoLogo".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-OutputFormat".to_string(),
                    "Text".to_string(),
                    "-EncodedCommand".to_string(),
                    encoded,
                ],
                TempScriptFile(None),
            ));
        }
        let temp_path =
            std::env::temp_dir().join(format!("aetheio_ps_{}.ps1", uuid::Uuid::new_v4().simple()));
        let mut content = Vec::with_capacity(3 + script.len());
        content.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        content.extend_from_slice(script.as_bytes());
        std::fs::write(&temp_path, &content)
            .map_err(|e| format!("Failed to write temporary PowerShell script: {e}"))?;
        let temp_str = temp_path.to_string_lossy().into_owned();
        return Ok((
            shell_info.executable.clone(),
            vec![
                "-NoLogo".to_string(),
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-OutputFormat".to_string(),
                "Text".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
                "-File".to_string(),
                temp_str,
            ],
            TempScriptFile(Some(temp_path)),
        ));
    }
    Ok((
        shell_info.executable.clone(),
        vec!["-c".to_string(), command.to_string()],
        TempScriptFile(None),
    ))
}

fn decode_clixml_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(rest) = raw.get(i..) {
                if rest.starts_with("&lt;") {
                    out.push('<');
                    i += 4;
                    continue;
                } else if rest.starts_with("&gt;") {
                    out.push('>');
                    i += 4;
                    continue;
                } else if rest.starts_with("&quot;") {
                    out.push('"');
                    i += 6;
                    continue;
                } else if rest.starts_with("&apos;") {
                    out.push('\'');
                    i += 6;
                    continue;
                } else if rest.starts_with("&amp;") {
                    out.push('&');
                    i += 5;
                    continue;
                }
            }
        }
        if bytes[i] == b'_' && i + 7 <= bytes.len() && bytes[i + 1] == b'x' && bytes[i + 6] == b'_' {
            if bytes[i + 2..i + 6].iter().all(|b| b.is_ascii_hexdigit()) {
                if let Ok(hex) = std::str::from_utf8(&bytes[i + 2..i + 6]) {
                    if let Ok(code) = u32::from_str_radix(hex, 16) {
                        if let Some(ch) = char::from_u32(code) {
                            out.push(ch);
                            i += 7;
                            continue;
                        }
                    }
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn strip_cli_xml(text: &str) -> Cow<'_, str> {
    if !text.contains("#< CLIXML") {
        return Cow::Borrowed(text);
    }
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static ERR_RE: OnceLock<Regex> = OnceLock::new();
    let block_re = BLOCK_RE.get_or_init(|| {
        Regex::new(r"#< CLIXML\r?\n?<Objs[\s\S]*?</Objs>\r?\n?").expect("valid clixml regex")
    });
    let err_re = ERR_RE.get_or_init(|| {
        Regex::new(r#"<S S="Error">([\s\S]*?)</S>"#).expect("valid clixml error regex")
    });
    let replaced = block_re.replace_all(text, |caps: &regex::Captures<'_>| {
        let block = &caps[0];
        let mut errs = String::new();
        for m in err_re.captures_iter(block) {
            errs.push_str(&decode_clixml_string(&m[1]));
        }
        errs
    });
    Cow::Owned(replaced.into_owned())
}

pub fn extract_localhost_urls(text: &str) -> Vec<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r#"(?i)https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}(?:/[^\s"'<>)]*)?"#)
            .expect("valid url regex")
    });
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let trimmed = m.as_str().trim_end_matches(['.', ',', ';', ':']);
        let normalized = trimmed.replacen("0.0.0.0", "localhost", 1);
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    out
}

pub fn truncate_head_tail(output: &str, max_chars: usize) -> (String, bool) {
    let clean = strip_cli_xml(output);
    let head_size = max_chars * 35 / 100;
    let tail_size = max_chars.saturating_sub(head_size);
    let mut total = 0usize;
    let mut head_end_byte = clean.len();
    for (idx, _) in clean.char_indices() {
        if total == head_size {
            head_end_byte = idx;
        }
        total += 1;
    }
    if total <= max_chars {
        return (clean.into_owned(), false);
    }
    let tail_start_char = total.saturating_sub(tail_size);
    let tail_start_byte = clean
        .char_indices()
        .nth(tail_start_char)
        .map(|(i, _)| i)
        .unwrap_or(clean.len());
    let omitted = total.saturating_sub(head_size + tail_size);
    let head = &clean[..head_end_byte];
    let tail = &clean[tail_start_byte..];
    (
        format!("{head}\n\n... [{omitted} characters omitted] ...\n\n{tail}"),
        true,
    )
}

fn clip_tail_chars(text: &str, max_chars: usize) -> (String, bool) {
    let total = text.chars().count();
    if total <= max_chars {
        return (text.to_string(), false);
    }
    let skip = total - max_chars;
    (text.chars().skip(skip).collect(), true)
}

#[derive(Default)]
pub(crate) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    break;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        if let Ok(s) = std::str::from_utf8(&self.pending[..valid]) {
                            out.push_str(s);
                        }
                    }
                    if let Some(err_len) = e.error_len() {
                        out.push('\u{FFFD}');
                        self.pending.drain(..valid + err_len);
                    } else {
                        self.pending.drain(..valid);
                        break;
                    }
                }
            }
        }
        out
    }

    pub(crate) fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        out
    }
}

pub(crate) fn append_and_cap_buffer(buf: &mut String, piece: &str, max_bytes: usize, keep_bytes: usize) {
    if piece.is_empty() {
        return;
    }
    buf.push_str(piece);
    if buf.len() > max_bytes {
        let drain_to = buf.len().saturating_sub(keep_bytes);
        let mut idx = drain_to;
        while !buf.is_char_boundary(idx) && idx < buf.len() {
            idx += 1;
        }
        buf.drain(..idx);
    }
}

fn push_process_output(proc: &mut ManagedProcess, piece: &str) {
    if piece.is_empty() {
        return;
    }
    let prev_len = proc.output.len();
    let mut seam_start = prev_len.saturating_sub(16);
    while !proc.output.is_char_boundary(seam_start) && seam_start > 0 {
        seam_start -= 1;
    }
    let piece_head_end = {
        let mut end = piece.len().min(16);
        while !piece.is_char_boundary(end) && end < piece.len() {
            end += 1;
        }
        end
    };
    let seam_has_clixml = if prev_len > 0 && proc.output[seam_start..].contains('#') {
        format!("{}{}", &proc.output[seam_start..], &piece[..piece_head_end]).contains("#< CLIXML")
    } else {
        false
    };
    let has_clixml = piece.contains("#< CLIXML") || seam_has_clixml || proc.output.contains("#< CLIXML");
    if !has_clixml && prev_len + piece.len() <= MAX_BG_BUFFER_BYTES {
        proc.output.push_str(piece);
        proc.char_count += piece.chars().count();
        let mut scan_start = prev_len.saturating_sub(256);
        while !proc.output.is_char_boundary(scan_start) && scan_start > 0 {
            scan_start -= 1;
        }
        let window = &proc.output[scan_start..];
        if window.contains("://") {
            for url in extract_localhost_urls(window) {
                if !proc.localhost_urls.contains(&url) {
                    proc.localhost_urls.push(url);
                }
            }
        }
        return;
    }
    append_and_cap_buffer(
        &mut proc.output,
        piece,
        MAX_BG_BUFFER_BYTES,
        KEEP_BG_BUFFER_BYTES,
    );
    // Avoid rescanning the full buffer on every chunk while a CLIXML block is still incomplete.
    if has_clixml && (piece.contains("</Objs>") || proc.output.contains("</Objs>")) {
        let stripped = strip_cli_xml(&proc.output);
        if let Cow::Owned(owned) = stripped {
            proc.output = owned;
        }
    }
    proc.char_count = proc.output.chars().count();
    proc.localhost_urls = extract_localhost_urls(&proc.output);
}

fn evict_finished_processes(map: &mut HashMap<String, Arc<Mutex<ManagedProcess>>>) {
    if map.len() < MAX_BG_PROCESSES {
        return;
    }
    let mut finished: Vec<(String, u64)> = map
        .iter()
        .filter_map(|(k, entry)| {
            let g = entry.try_lock().ok()?;
            if g.status != "running" {
                Some((k.clone(), g.ended_at.unwrap_or(g.started_at)))
            } else {
                None
            }
        })
        .collect();
    finished.sort_by_key(|(_, ts)| *ts);
    for (k, _) in finished {
        if map.len() < MAX_BG_PROCESSES {
            break;
        }
        map.remove(&k);
    }
}

fn ensure_bg_process_capacity(
    map: &mut HashMap<String, Arc<Mutex<ManagedProcess>>>,
) -> Result<(), String> {
    if map.len() >= MAX_BG_PROCESSES {
        evict_finished_processes(map);
    }
    if map.len() >= MAX_BG_PROCESSES {
        return Err(format!(
            "Too many running background processes (limit: {MAX_BG_PROCESSES}). Stop one before starting another."
        ));
    }
    Ok(())
}

fn insert_process_with_eviction(
    map: &mut HashMap<String, Arc<Mutex<ManagedProcess>>>,
    process_id: String,
    proc_arc: Arc<Mutex<ManagedProcess>>,
) -> Result<(), String> {
    ensure_bg_process_capacity(map)?;
    map.insert(process_id, proc_arc);
    Ok(())
}

pub(crate) fn exit_status_code(status: std::process::ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    -1
}

pub(crate) async fn kill_process_tree(pid: Option<u32>) {
    let Some(pid) = pid else {
        return;
    };
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut cmd = Command::new("taskkill");
        cmd.args(["/pid", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_secs(2), cmd.status()).await;
    }
    #[cfg(unix)]
    {
        let mut pg = Command::new("kill");
        pg.args(["-9", &format!("-{pid}")])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_secs(2), pg.status()).await;
        let mut single = Command::new("kill");
        single
            .args(["-9", &pid.to_string()])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = tokio::time::timeout(Duration::from_secs(2), single.status()).await;
    }
}

#[tauri::command]
pub async fn native_process_open_terminal(
    app: AppHandle,
    processes: State<'_, NativeProcessManager>,
    session_id: String,
    cwd: Option<String>,
) -> Result<NativeProcessInfo, String> {
    let _open_guard = processes.open_terminal.lock().await;
    let res = workspace_for_session(&app, &session_id, true).await?;
    if !res.workspace.allow_commands {
        return Err(
            "Running commands is turned off for this folder. Enable it in the folder panel."
                .to_string(),
        );
    }
    let base = PathBuf::from(&res.workspace.root);
    let default_cwd = tokio::fs::canonicalize(&base)
        .await
        .map(|p| PathBuf::from(strip_win_verbatim(&p)))
        .unwrap_or(base);
    let exec_cwd = match cwd.as_deref() {
        Some(c) if !c.trim().is_empty() => resolve_target_path(&default_cwd, c)?,
        _ => default_cwd.clone(),
    };
    assert_workspace_access(&default_cwd, &exec_cwd, false)?;
    match tokio::fs::metadata(&exec_cwd).await {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            return Err(format!(
                "Working directory is not a folder: {}",
                exec_cwd.display()
            ));
        }
        Err(_) => {
            return Err(format!(
                "Working directory does not exist: {}",
                exec_cwd.display()
            ));
        }
    }

    // One interactive shell per chat: reattach only when the running shell is
    // still inside this workspace (or matches an explicit cwd), before capacity check.
    let explicit_cwd = cwd.as_deref().is_some_and(|c| !c.trim().is_empty());
    let exec_cwd_str = exec_cwd.to_string_lossy().into_owned();
    let cwd_matches = |a: &str, b: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    {
        let map = processes.processes.lock().await;
        let mut fallback: Option<NativeProcessInfo> = None;
        for entry in map.values() {
            let p = entry.lock().await;
            if p.session_id == session_id
                && p.status == "running"
                && p.process_id.starts_with("term_")
            {
                let info = p.to_info();
                if cwd_matches(&p.cwd, &exec_cwd_str) {
                    return Ok(info);
                }
                if !explicit_cwd
                    && assert_workspace_access(&default_cwd, Path::new(&p.cwd), false).is_ok()
                    && fallback.is_none()
                {
                    fallback = Some(info);
                }
            }
        }
        if let Some(info) = fallback {
            return Ok(info);
        }
    }
    {
        let mut map = processes.processes.lock().await;
        ensure_bg_process_capacity(&mut map)?;
    }

    let process_id = format!("term_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let shell_info = detect_shell_async().await;
    let is_ps = shell_info.kind == "pwsh" || shell_info.kind == "powershell";
    let args: Vec<&str> = if is_ps {
        vec!["-NoLogo", "-NoExit", "-Command", "-"]
    } else {
        // Unix runs over pipes without a PTY; interactive line editing/job control is limited.
        vec!["-i"]
    };

    let mut cmd = Command::new(&shell_info.executable);
    cmd.args(&args)
        .current_dir(&exec_cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    apply_command_env(&mut cmd, Some(&app));

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to open terminal: {e}"))?;
    let pid = child.id();
    let mut stdin = child.stdin.take();
    if is_ps {
        if let Some(ref mut s) = stdin {
            let _ = s
                .write_all(b"[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n")
                .await;
            let _ = s.flush().await;
        }
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let cwd_str = exec_cwd_str;
    let cmd_name = Path::new(&shell_info.executable)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| shell_info.executable.clone());
    let banner = if shell_info.kind == "pwsh" {
        format!("PowerShell 7\nPS {cwd_str}> ")
    } else if shell_info.kind == "powershell" {
        format!("Windows PowerShell\nCopyright (C) Microsoft Corporation. All rights reserved.\n\nPS {cwd_str}> ")
    } else {
        format!("{cmd_name} ({cwd_str})\n$ ")
    };

    let banner_chars = banner.chars().count();
    let banner_urls = extract_localhost_urls(&banner);
    let kill_notify = Arc::new(tokio::sync::Notify::new());
    let proc_arc = Arc::new(Mutex::new(ManagedProcess {
        process_id: process_id.clone(),
        session_id,
        command: cmd_name,
        cwd: cwd_str,
        pid,
        status: "running".to_string(),
        exit_code: None,
        started_at: now_epoch_ms(),
        ended_at: None,
        output: banner,
        char_count: banner_chars,
        localhost_urls: banner_urls,
        stdin: Arc::new(Mutex::new(stdin)),
        kill_notify: Arc::clone(&kill_notify),
    }));

    {
        let mut map = processes.processes.lock().await;
        if let Err(e) = insert_process_with_eviction(&mut map, process_id, Arc::clone(&proc_arc)) {
            drop(map);
            kill_process_tree(pid).await;
            let _ = child.kill().await;
            return Err(e);
        }
    }

    let initial_info = proc_arc.lock().await.to_info();
    let _ = app.emit("native:process:updated", initial_info.clone());

    let emit_notify = Arc::new(tokio::sync::Notify::new());
    let app_emit = app.clone();
    let proc_emit = Arc::clone(&proc_arc);
    let notify_emit = Arc::clone(&emit_notify);
    let emit_task = tokio::spawn(async move {
        loop {
            notify_emit.notified().await;
            tokio::time::sleep(Duration::from_millis(75)).await;
            let info = proc_emit.lock().await.to_info();
            let _ = app_emit.emit("native:process:updated", info);
        }
    });

    let notify_out = Arc::clone(&emit_notify);
    let proc_out = Arc::clone(&proc_arc);
    let mut out_task = tokio::spawn(async move {
        if let Some(mut reader) = stdout {
            let mut decoder = Utf8StreamDecoder::default();
            let mut chunk = [0u8; 8192];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                let piece = decoder.push(&chunk[..n]);
                if !piece.is_empty() {
                    let mut p = proc_out.lock().await;
                    push_process_output(&mut p, &piece);
                    drop(p);
                    notify_out.notify_one();
                }
            }
            let tail = decoder.flush();
            if !tail.is_empty() {
                let mut p = proc_out.lock().await;
                push_process_output(&mut p, &tail);
                drop(p);
                notify_out.notify_one();
            }
        }
    });

    let notify_err = Arc::clone(&emit_notify);
    let proc_err = Arc::clone(&proc_arc);
    let mut err_task = tokio::spawn(async move {
        if let Some(mut reader) = stderr {
            let mut decoder = Utf8StreamDecoder::default();
            let mut chunk = [0u8; 8192];
            while let Ok(n) = reader.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                let piece = decoder.push(&chunk[..n]);
                if !piece.is_empty() {
                    let mut p = proc_err.lock().await;
                    push_process_output(&mut p, &piece);
                    drop(p);
                    notify_err.notify_one();
                }
            }
            let tail = decoder.flush();
            if !tail.is_empty() {
                let mut p = proc_err.lock().await;
                push_process_output(&mut p, &tail);
                drop(p);
                notify_err.notify_one();
            }
        }
    });

    let app_wait = app.clone();
    let proc_wait = Arc::clone(&proc_arc);
    tokio::spawn(async move {
        let status_res = tokio::select! {
            res = child.wait() => res,
            _ = kill_notify.notified() => {
                let _ = child.kill().await;
                tokio::time::timeout(Duration::from_millis(500), child.wait())
                    .await
                    .unwrap_or_else(|_| Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "wait timed out")))
            }
        };
        if tokio::time::timeout(Duration::from_millis(500), &mut out_task)
            .await
            .is_err()
        {
            out_task.abort();
        }
        if tokio::time::timeout(Duration::from_millis(500), &mut err_task)
            .await
            .is_err()
        {
            err_task.abort();
        }
        emit_task.abort();
        let (info, stdin_arc) = {
            let mut p = proc_wait.lock().await;
            if p.status == "running" {
                p.status = "exited".to_string();
            }
            p.exit_code = match status_res {
                Ok(s) => Some(exit_status_code(s)),
                Err(_) => p.exit_code.or(Some(1)),
            };
            p.ended_at = Some(now_epoch_ms());
            (p.to_info(), Arc::clone(&p.stdin))
        };
        *stdin_arc.lock().await = None;
        // Keep exited term_ entries until evicted or session-cleaned so readers
        // reacting to native:process:updated can fetch final output.
        let _ = app_wait.emit("native:process:updated", info);
    });

    Ok(initial_info)
}

#[tauri::command]
pub async fn native_process_list(
    processes: State<'_, NativeProcessManager>,
    session_id: Option<String>,
) -> Result<Vec<NativeProcessInfo>, String> {
    let entries: Vec<Arc<Mutex<ManagedProcess>>> = {
        let map = processes.processes.lock().await;
        map.values().cloned().collect()
    };
    let mut list = Vec::new();
    for proc_arc in entries {
        let p = proc_arc.lock().await;
        if let Some(ref sid) = session_id {
            if !sid.is_empty() && &p.session_id != sid {
                continue;
            }
        }
        list.push(p.to_info());
    }
    list.sort_by_key(|a| std::cmp::Reverse(a.started_at));
    Ok(list)
}

#[tauri::command]
pub async fn native_process_read(
    processes: State<'_, NativeProcessManager>,
    process_id: String,
    tail_chars: Option<usize>,
    session_id: Option<String>,
) -> Result<NativeProcessReadResult, String> {
    let proc_arc = {
        let map = processes.processes.lock().await;
        map.get(&process_id)
            .cloned()
            .ok_or_else(|| format!("Process not found: {process_id}"))?
    };
    let (info, raw_output) = {
        let p = proc_arc.lock().await;
        if let Some(ref sid) = session_id {
            if !sid.is_empty() && &p.session_id != sid {
                return Err(format!(
                    "Process {process_id} does not belong to this chat."
                ));
            }
        }
        (p.to_info(), p.output.clone())
    };
    let max_chars = tail_chars.unwrap_or(16_000).clamp(500, MAX_BG_BUFFER_BYTES);
    let clean = strip_cli_xml(&raw_output);
    let (clipped, truncated) = clip_tail_chars(&clean, max_chars);
    Ok(NativeProcessReadResult {
        info,
        output: clipped,
        truncated: Some(truncated),
    })
}

#[tauri::command]
pub async fn native_process_input(
    app: AppHandle,
    processes: State<'_, NativeProcessManager>,
    process_id: String,
    text: String,
    echo_text: Option<String>,
    session_id: Option<String>,
) -> Result<bool, String> {
    let proc_arc = {
        let map = processes.processes.lock().await;
        map.get(&process_id)
            .cloned()
            .ok_or_else(|| format!("Process not found: {process_id}"))?
    };

    let proc_session = {
        let p = proc_arc.lock().await;
        if let Some(ref sid) = session_id {
            if !sid.is_empty() && &p.session_id != sid {
                return Err(format!(
                    "Process {process_id} does not belong to this chat."
                ));
            }
        }
        p.session_id.clone()
    };

    let ws = workspace_for_session(&app, &proc_session, false).await?;
    if !ws.workspace.allow_commands {
        return Err(
            "Running commands is turned off for this folder. Enable it in the folder panel."
                .to_string(),
        );
    }

    let (stdin_arc, emit_info) = {
        let mut p = proc_arc.lock().await;
        if p.status != "running" {
            return Err(format!(
                "Process {process_id} is not accepting input (status: {}).",
                p.status
            ));
        }
        let stdin_arc = Arc::clone(&p.stdin);
        let emit_info = echo_text.and_then(|echo| {
            if echo.is_empty() {
                None
            } else {
                push_process_output(&mut p, &echo);
                Some(p.to_info())
            }
        });
        (stdin_arc, emit_info)
    };
    if let Some(info) = emit_info {
        let _ = app.emit("native:process:updated", info);
    }
    let mut stdin_guard = stdin_arc.lock().await;
    let Some(ref mut stdin) = *stdin_guard else {
        return Err(format!(
            "Process {process_id} is not accepting input (stdin closed)."
        ));
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        stdin.write_all(text.as_bytes()).await?;
        stdin.flush().await
    })
    .await
    .map_err(|_| format!("Timed out writing to process {process_id} stdin."))?
    .map_err(|e| format!("Failed to write to process stdin: {e}"))?;
    Ok(true)
}

#[tauri::command]
pub async fn native_process_stop(
    app: AppHandle,
    processes: State<'_, NativeProcessManager>,
    process_id: String,
    session_id: Option<String>,
) -> Result<bool, String> {
    let proc_arc = {
        let map = processes.processes.lock().await;
        map.get(&process_id).cloned()
    };
    let Some(proc_arc) = proc_arc else {
        return Ok(false);
    };

    let (was_running, pid, info_opt, stdin_arc, kill_notify) = {
        let mut p = proc_arc.lock().await;
        if let Some(ref sid) = session_id {
            if !sid.is_empty() && &p.session_id != sid {
                return Err(format!(
                    "Process {process_id} does not belong to this chat."
                ));
            }
        }
        if p.status == "running" {
            p.status = "killed".to_string();
            p.ended_at = Some(now_epoch_ms());
            (
                true,
                p.pid,
                Some(p.to_info()),
                Some(Arc::clone(&p.stdin)),
                Some(Arc::clone(&p.kill_notify)),
            )
        } else {
            (false, None, None, None, None)
        }
    };

    if was_running {
        kill_process_tree(pid).await;
        if let Some(n) = kill_notify {
            n.notify_one();
        }
        if let Some(s) = stdin_arc {
            if let Ok(mut g) = tokio::time::timeout(Duration::from_millis(200), s.lock()).await {
                *g = None;
            }
        }
        if let Some(info) = info_opt {
            let _ = app.emit("native:process:updated", info);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_clixml_and_extracts_urls() {
        assert!(matches!(strip_cli_xml("plain text"), Cow::Borrowed("plain text")));
        let raw = "#< CLIXML\n<Objs Version=\"1.1.0.1\"><Obj S=\"progress\"></Obj><S S=\"Error\">boom &lt;x&gt;_x005F_ok_x000D__x000A_</S></Objs>\nListening on http://0.0.0.0:5173/app?host=0.0.0.0. and http://127.0.0.1:3000,";
        let clean = strip_cli_xml(raw);
        assert!(!clean.contains("CLIXML"));
        assert!(clean.contains("boom <x>_ok\r\n"));
        let urls = extract_localhost_urls(&clean);
        assert_eq!(
            urls,
            vec![
                "http://localhost:5173/app?host=0.0.0.0".to_string(),
                "http://127.0.0.1:3000".to_string()
            ]
        );
    }

    #[test]
    fn truncate_head_tail_uses_full_budget() {
        let input = "a".repeat(100);
        let (out, truncated) = truncate_head_tail(&input, 20);
        assert!(truncated);
        assert!(out.starts_with(&"a".repeat(7)));
        assert!(out.ends_with(&"a".repeat(13)));
        assert!(out.contains("80 characters omitted"));

        let (untouched, was_trunc) = truncate_head_tail("hello", 20);
        assert!(!was_trunc);
        assert_eq!(untouched, "hello");
    }

    #[test]
    fn utf8_stream_decoder_handles_split_multibyte_chars_and_cap() {
        let mut decoder = Utf8StreamDecoder::default();
        let bytes = "hello 🚀 world".as_bytes();
        // Split right inside the 4-byte rocket emoji (bytes 6..10).
        let p1 = decoder.push(&bytes[..8]);
        let p2 = decoder.push(&bytes[8..]);
        let combined = format!("{p1}{p2}{}", decoder.flush());
        assert_eq!(combined, "hello 🚀 world");

        let mut buf = String::new();
        append_and_cap_buffer(&mut buf, "🚀".repeat(20).as_str(), 40, 20);
        assert!(buf.len() <= 24);
        assert!(buf.chars().all(|c| c == '🚀'));
    }

    #[test]
    fn decode_clixml_rejects_signed_hex_and_handles_split_marker() {
        assert_eq!(decode_clixml_string("_x+00A_"), "_x+00A_");
        assert_eq!(decode_clixml_string("_x000D__x000A_"), "\r\n");

        let mut proc = ManagedProcess {
            process_id: "term_test".to_string(),
            session_id: "s1".to_string(),
            command: "pwsh".to_string(),
            cwd: ".".to_string(),
            pid: None,
            status: "running".to_string(),
            exit_code: None,
            started_at: 0,
            ended_at: None,
            output: String::new(),
            char_count: 0,
            localhost_urls: Vec::new(),
            stdin: Arc::new(Mutex::new(None)),
            kill_notify: Arc::new(tokio::sync::Notify::new()),
        };
        push_process_output(&mut proc, "before #< CLI");
        push_process_output(&mut proc, "XML\n<Objs><S S=\"Error\">err</S></Objs>\nafter");
        assert!(!proc.output.contains("CLIXML"));
        assert!(proc.output.contains("before err"));
        assert!(proc.output.contains("after"));
        assert_eq!(proc.char_count, proc.output.chars().count());
    }
}
