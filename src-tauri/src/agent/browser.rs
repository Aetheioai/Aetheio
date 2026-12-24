use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

use super::types::ToolExecutionResult;

const MAX_LOG_ENTRIES: usize = 200;
const MAX_TRACKED_REQUESTS: usize = 500;
const CDP_COMMAND_TIMEOUT_SECS: u64 = 20;
const BROWSER_START_TIMEOUT_SECS: u64 = 15;
const WS_HANDSHAKE_TIMEOUT_SECS: u64 = 10;
const PAGE_LOAD_TIMEOUT_MS: u64 = 8_000;
const MAX_SCREENSHOT_BASE64_CHARS: usize = 6 * 1024 * 1024;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

#[derive(Debug, Clone, PartialEq)]
pub enum BrowserAction {
    Navigate {
        url: String,
    },
    Click {
        selector: String,
    },
    Type {
        selector: String,
        text: String,
        clear: bool,
        submit: bool,
    },
    Scroll {
        dx: f64,
        dy: f64,
        selector: Option<String>,
    },
    Eval {
        expression: String,
    },
    ConsoleLogs {
        limit: usize,
        clear: bool,
    },
    NetworkErrors {
        limit: usize,
        clear: bool,
    },
    Screenshot {
        full_page: bool,
    },
    Close,
}

#[derive(Debug, Clone)]
pub struct ConsoleEntry {
    pub level: String,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct NetworkErrorEntry {
    pub url: String,
    pub status: Option<i64>,
    pub reason: String,
}

#[derive(Default)]
struct LogBuffers {
    console: VecDeque<ConsoleEntry>,
    network_errors: VecDeque<NetworkErrorEntry>,
    request_urls: VecDeque<(String, String)>,
}

impl LogBuffers {
    fn push_console(&mut self, entry: ConsoleEntry) {
        if self.console.len() >= MAX_LOG_ENTRIES {
            self.console.pop_front();
        }
        self.console.push_back(entry);
    }

    fn push_network_error(&mut self, entry: NetworkErrorEntry) {
        if self.network_errors.len() >= MAX_LOG_ENTRIES {
            self.network_errors.pop_front();
        }
        self.network_errors.push_back(entry);
    }

    fn track_request(&mut self, request_id: &str, url: &str) {
        if self.request_urls.len() >= MAX_TRACKED_REQUESTS {
            self.request_urls.pop_front();
        }
        self.request_urls.push_back((request_id.to_string(), url.to_string()));
    }

    fn take_request_url(&mut self, request_id: &str) -> Option<String> {
        let pos = self.request_urls.iter().position(|(id, _)| id == request_id)?;
        self.request_urls.remove(pos).map(|(_, url)| url)
    }

    fn clear(&mut self) {
        self.console.clear();
        self.network_errors.clear();
        self.request_urls.clear();
    }

    /// Clears only the entries actually returned, keeping unread ones.
    fn take_console(&mut self, limit: usize) -> Vec<String> {
        let split = self.console.len().saturating_sub(limit);
        let taken = self.console.split_off(split);
        taken
            .into_iter()
            .map(|e| format!("[{}] {}", e.level, e.text))
            .collect()
    }

    fn take_network_errors(&mut self, limit: usize) -> Vec<String> {
        let split = self.network_errors.len().saturating_sub(limit);
        let taken = self.network_errors.split_off(split);
        taken
            .into_iter()
            .map(|e| match e.status {
                Some(code) => format!("[HTTP {code}] {} — {}", e.url, e.reason),
                None => format!("[FAILED] {} — {}", e.url, e.reason),
            })
            .collect()
    }
}

struct BrowserSession {
    child: Child,
    user_data_dir: PathBuf,
    ws: CdpWebSocket,
    next_id: u64,
}

impl Drop for BrowserSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.user_data_dir);
    }
}

impl BrowserSession {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn shutdown(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.user_data_dir);
    }
}

pub struct BrowserManager {
    session: Arc<Mutex<Option<BrowserSession>>>,
    logs: Arc<Mutex<LogBuffers>>,
    http: reqwest::Client,
}

impl Default for BrowserManager {
    fn default() -> Self {
        Self::new()
    }
}

impl BrowserManager {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            session: Arc::new(Mutex::new(None)),
            logs: Arc::new(Mutex::new(LogBuffers::default())),
            http,
        }
    }

    pub async fn close(&self) {
        let session = self.session.lock().await.take();
        if let Some(mut s) = session {
            s.shutdown();
        }
        self.logs.lock().await.clear();
    }

    /// Log reads must not queue behind a 20s CDP command holding the session lock.
    async fn lock_logs(&self) -> Option<tokio::sync::MutexGuard<'_, LogBuffers>> {
        tokio::time::timeout(Duration::from_secs(2), self.logs.lock())
            .await
            .ok()
    }

    pub async fn execute_action(
        &self,
        args: &Value,
        cancel: &CancellationToken,
    ) -> ToolExecutionResult {
        if cancel.is_cancelled() {
            return err_result("Browser action cancelled.".to_string());
        }

        let action = match parse_browser_action(args) {
            Ok(a) => a,
            Err(e) => return err_result(e),
        };

        match action {
            BrowserAction::Close => {
                self.close().await;
                ok_result("Closed headless browser session.".to_string())
            }
            BrowserAction::ConsoleLogs { limit, clear } => {
                let Some(mut logs) = self.lock_logs().await else {
                    return err_result("Browser logs are busy with an in-flight action; retry in a moment.".to_string());
                };
                let items = logs.take_console(limit);
                if clear {
                    logs.console.clear();
                }
                if items.is_empty() {
                    ok_result("No console logs captured.".to_string())
                } else {
                    ok_result(items.join("\n"))
                }
            }
            BrowserAction::NetworkErrors { limit, clear } => {
                let Some(mut logs) = self.lock_logs().await else {
                    return err_result("Browser logs are busy with an in-flight action; retry in a moment.".to_string());
                };
                let items = logs.take_network_errors(limit);
                if clear {
                    logs.network_errors.clear();
                }
                if items.is_empty() {
                    ok_result("No network errors captured.".to_string())
                } else {
                    ok_result(items.join("\n"))
                }
            }
            other => {
                let mut guard = self.session.lock().await;
                if guard.as_mut().is_some_and(|s| !s.is_alive()) {
                    if let Some(mut dead) = guard.take() {
                        dead.shutdown();
                    }
                    self.logs.lock().await.clear();
                }
                if guard.is_none() {
                    match launch_browser_session(&self.http, cancel).await {
                        Ok(mut session) => {
                            let mut logs = self.logs.lock().await;
                            logs.clear();
                            let _ = send_cdp(&mut session, &mut logs, "Page.enable", json!({}), cancel).await;
                            let _ = send_cdp(&mut session, &mut logs, "Runtime.enable", json!({}), cancel).await;
                            let _ = send_cdp(&mut session, &mut logs, "Network.enable", json!({}), cancel).await;
                            *guard = Some(session);
                        }
                        Err(e) => return err_result(e),
                    }
                }
                let session = guard.as_mut().expect("session initialized");
                let mut logs = self.logs.lock().await;
                self.run_cdp_action(session, &mut logs, other, cancel).await
            }
        }
    }

    async fn run_cdp_action(
        &self,
        session: &mut BrowserSession,
        logs: &mut LogBuffers,
        action: BrowserAction,
        cancel: &CancellationToken,
    ) -> ToolExecutionResult {
        match action {
            BrowserAction::Navigate { url } => {
                logs.clear();
                let res = send_cdp(session, logs, "Page.navigate", json!({ "url": url }), cancel).await;
                match res {
                    Ok(val) => {
                        if let Some(err_text) = val.get("errorText").and_then(|v| v.as_str()) {
                            return err_result(format!("Navigation failed: {err_text}"));
                        }
                        wait_for_page_ready(session, logs, cancel).await;
                        drain_cdp_events(&mut session.ws, logs, Duration::from_millis(150)).await;
                        ok_result(format!("Navigated to {url}."))
                    }
                    Err(e) => err_result(e),
                }
            }
            BrowserAction::Click { selector } => {
                let sel_json = serde_json::to_string(&selector).unwrap_or_else(|_| "\"\"".to_string());
                let expr = format!(
                    "(() => {{ const el = document.querySelector({sel_json}); if (!el) return {{ found: false }}; el.scrollIntoView({{ block: 'center' }}); const opts = {{ bubbles: true, cancelable: true, view: window }}; for (const t of ['pointerdown','mousedown','pointerup','mouseup']) {{ el.dispatchEvent(new PointerEvent(t, opts)); }} el.click(); return {{ found: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, 120) }}; }})()"
                );
                match eval_js(session, logs, &expr, cancel).await {
                    Ok(val) => {
                        if val.get("found").and_then(|v| v.as_bool()) == Some(true) {
                            let tag = val.get("tag").and_then(|v| v.as_str()).unwrap_or("element");
                            let text = val.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            drain_cdp_events(&mut session.ws, logs, Duration::from_millis(120)).await;
                            ok_result(if text.is_empty() {
                                format!("Clicked <{tag}> matching `{selector}`.")
                            } else {
                                format!("Clicked <{tag}> (\"{text}\") matching `{selector}`.")
                            })
                        } else {
                            err_result(format!("No element matched selector `{selector}`."))
                        }
                    }
                    Err(e) => err_result(e),
                }
            }
            BrowserAction::Type {
                selector,
                text,
                clear,
                submit,
            } => {
                let sel_json = serde_json::to_string(&selector).unwrap_or_else(|_| "\"\"".to_string());
                let text_json = serde_json::to_string(&text).unwrap_or_else(|_| "\"\"".to_string());
                let clear_js = if clear { "true" } else { "false" };
                let submit_js = if submit { "true" } else { "false" };
                let expr = format!(
                    "(() => {{ const el = document.querySelector({sel_json}); if (!el) return {{ found: false }}; el.focus(); const next = ({clear_js}) ? {text_json} : ((el.value || '') + {text_json}); if ('value' in el) {{ const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set; if (setter) {{ setter.call(el, next); }} else {{ el.value = next; }} if (el._valueTracker) {{ el._valueTracker.setValue(''); }} }} else {{ el.textContent = next; }} el.dispatchEvent(new Event('input', {{ bubbles: true }})); el.dispatchEvent(new Event('change', {{ bubbles: true }})); if ({submit_js} && el.form) {{ el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit(); }} return {{ found: true, len: next.length }}; }})()"
                );
                match eval_js(session, logs, &expr, cancel).await {
                    Ok(val) => {
                        if val.get("found").and_then(|v| v.as_bool()) == Some(true) {
                            drain_cdp_events(&mut session.ws, logs, Duration::from_millis(100)).await;
                            ok_result(format!("Typed {} character(s) into `{selector}`.", text.chars().count()))
                        } else {
                            err_result(format!("No element matched selector `{selector}`."))
                        }
                    }
                    Err(e) => err_result(e),
                }
            }
            BrowserAction::Scroll { dx, dy, selector } => {
                let expr = if let Some(sel) = selector {
                    let sel_json = serde_json::to_string(&sel).unwrap_or_else(|_| "\"\"".to_string());
                    format!(
                        "(() => {{ const el = document.querySelector({sel_json}); if (!el) return {{ found: false }}; el.scrollIntoView({{ block: 'center', behavior: 'instant' }}); const doc = document.scrollingElement || document.documentElement; const scroller = el.scrollHeight > el.clientHeight ? el : doc; return {{ found: true, x: scroller.scrollLeft, y: scroller.scrollTop }}; }})()"
                    )
                } else {
                    format!(
                        "(() => {{ window.scrollBy({dx}, {dy}); const doc = document.scrollingElement || document.documentElement; return {{ found: true, x: doc.scrollLeft, y: doc.scrollTop }}; }})()"
                    )
                };
                match eval_js(session, logs, &expr, cancel).await {
                    Ok(val) => {
                        if val.get("found").and_then(|v| v.as_bool()) == Some(true) {
                            let x = val.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                            let y = val.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                            ok_result(format!("Scrolled to ({x:.0}, {y:.0})."))
                        } else {
                            err_result("Scroll target selector not found.".to_string())
                        }
                    }
                    Err(e) => err_result(e),
                }
            }
            BrowserAction::Eval { expression } => match eval_js(session, logs, &expression, cancel).await {
                Ok(val) => {
                    let rendered = match val {
                        Value::String(s) => s,
                        other => serde_json::to_string_pretty(&other).unwrap_or_else(|_| other.to_string()),
                    };
                    ok_result(rendered)
                }
                Err(e) => err_result(e),
            },
            BrowserAction::Screenshot { full_page } => {
                let mut params = json!({ "format": "png" });
                if full_page {
                    if let Ok(metrics) = send_cdp(session, logs, "Page.getLayoutMetrics", json!({}), cancel).await {
                        let size = metrics
                            .get("cssContentSize")
                            .or_else(|| metrics.get("contentSize"))
                            .cloned();
                        if let Some(size) = size {
                            params["clip"] = json!({
                                "x": 0,
                                "y": 0,
                                "width": size.get("width").cloned().unwrap_or(json!(0)),
                                "height": size.get("height").cloned().unwrap_or(json!(0)),
                                "scale": 1,
                            });
                            params["captureBeyondViewport"] = json!(true);
                        }
                    }
                }
                match send_cdp(session, logs, "Page.captureScreenshot", params, cancel).await {
                    Ok(val) => {
                        let Some(data) = val.get("data").and_then(|v| v.as_str()) else {
                            return err_result("Screenshot response missing image data.".to_string());
                        };
                        if data.len() > MAX_SCREENSHOT_BASE64_CHARS {
                            return err_result(format!(
                                "Screenshot is too large to attach ({:.1} MB). Retry without `full_page`, or scroll and capture a section.",
                                data.len() as f64 / (1024.0 * 1024.0)
                            ));
                        }
                        ToolExecutionResult {
                            text: "Captured browser screenshot (PNG).".to_string(),
                            images: vec![(data.to_string(), "image/png".to_string())],
                            is_error: false,
                            ui_summary: Some("Browser screenshot".to_string()),
                            ..Default::default()
                        }
                    }
                    Err(e) => err_result(e),
                }
            }
            BrowserAction::Close | BrowserAction::ConsoleLogs { .. } | BrowserAction::NetworkErrors { .. } => {
                unreachable!("handled before CDP session init")
            }
        }
    }
}

pub fn validate_browser_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("A URL is required for navigate.".to_string());
    }
    if trimmed == "about:blank" {
        return Ok(trimmed.to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL '{trimmed}': {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {
            if parsed.host_str().unwrap_or("").is_empty() {
                return Err(format!("URL '{trimmed}' is missing a host."));
            }
            Ok(parsed.to_string())
        }
        other => Err(format!("Unsupported URL scheme '{other}'. Use http, https, or about:blank.")),
    }
}

pub fn parse_browser_action(args: &Value) -> Result<BrowserAction, String> {
    let action = args
        .get("action")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_lowercase())
        .unwrap_or_default();

    match action.as_str() {
        "navigate" | "goto" | "open" => {
            let url = args.get("url").and_then(|v| v.as_str()).unwrap_or("");
            Ok(BrowserAction::Navigate {
                url: validate_browser_url(url)?,
            })
        }
        "click" => {
            let selector = required_non_empty(args, "selector", "click")?;
            Ok(BrowserAction::Click { selector })
        }
        "type" | "fill" => {
            let selector = required_non_empty(args, "selector", "type")?;
            let text = args
                .get("text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing `text` parameter for type action.".to_string())?
                .to_string();
            let clear = args.get("clear").and_then(|v| v.as_bool()).unwrap_or(true);
            let submit = args.get("submit").and_then(|v| v.as_bool()).unwrap_or(false);
            Ok(BrowserAction::Type {
                selector,
                text,
                clear,
                submit,
            })
        }
        "scroll" => {
            let dx = args.get("dx").and_then(|v| v.as_f64()).unwrap_or(0.0);
            let dy = args.get("dy").and_then(|v| v.as_f64()).unwrap_or(400.0);
            let selector = args
                .get("selector")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            Ok(BrowserAction::Scroll { dx, dy, selector })
        }
        "eval" | "evaluate" => {
            let expression = required_non_empty(args, "expression", "eval")?;
            Ok(BrowserAction::Eval { expression })
        }
        "console_logs" | "console" => {
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(50)
                .clamp(1, MAX_LOG_ENTRIES as u64) as usize;
            let clear = args.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
            Ok(BrowserAction::ConsoleLogs { limit, clear })
        }
        "network_errors" | "network" => {
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(50)
                .clamp(1, MAX_LOG_ENTRIES as u64) as usize;
            let clear = args.get("clear").and_then(|v| v.as_bool()).unwrap_or(false);
            Ok(BrowserAction::NetworkErrors { limit, clear })
        }
        "screenshot" => {
            let full_page = args
                .get("full_page")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            Ok(BrowserAction::Screenshot { full_page })
        }
        "close" => Ok(BrowserAction::Close),
        "" => Err("Missing `action` parameter. Expected navigate, click, type, scroll, eval, console_logs, network_errors, screenshot, or close.".to_string()),
        other => Err(format!("Unknown browser action '{other}'.")),
    }
}

fn required_non_empty(args: &Value, key: &str, action: &str) -> Result<String, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .ok_or_else(|| format!("Missing `{key}` parameter for {action} action."))
}

pub fn discover_browser_executable() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ];
    for path in candidates {
        let p = PathBuf::from(path);
        if p.is_file() {
            return Some(p);
        }
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let local_path = PathBuf::from(local);
        for rel in [
            r"Microsoft\Edge\Application\msedge.exe",
            r"Google\Chrome\Application\chrome.exe",
        ] {
            let p = local_path.join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for name in ["msedge.exe", "chrome.exe", "chromium.exe", "google-chrome", "chromium"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    None
}

async fn launch_browser_session(
    http: &reqwest::Client,
    cancel: &CancellationToken,
) -> Result<BrowserSession, String> {
    let exe = discover_browser_executable()
        .ok_or_else(|| "No Edge or Chromium executable found on this machine.".to_string())?;
    let user_data_dir = std::env::temp_dir().join(format!("aetheio-browser-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&user_data_dir)
        .map_err(|e| format!("Failed to create browser temp dir: {e}"))?;

    let mut cmd = Command::new(&exe);
    cmd.args([
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--remote-debugging-port=0",
    ])
    .arg(format!("--user-data-dir={}", user_data_dir.display()))
    .arg("about:blank")
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch headless browser: {e}"))?;

    let port = match wait_for_debug_port(&user_data_dir, &mut child, cancel).await {
        Ok(p) => p,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_dir_all(&user_data_dir);
            return Err(e);
        }
    };

    let ws_url = match find_page_ws_url(http, port).await {
        Ok(u) => u,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_dir_all(&user_data_dir);
            return Err(e);
        }
    };

    let ws = match CdpWebSocket::connect(&ws_url).await {
        Ok(w) => w,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_dir_all(&user_data_dir);
            return Err(e);
        }
    };

    Ok(BrowserSession {
        child,
        user_data_dir,
        ws,
        next_id: 1,
    })
}

async fn wait_for_debug_port(
    user_data_dir: &Path,
    child: &mut Child,
    cancel: &CancellationToken,
) -> Result<u16, String> {
    let port_file = user_data_dir.join("DevToolsActivePort");
    let deadline = Instant::now() + Duration::from_secs(BROWSER_START_TIMEOUT_SECS);
    loop {
        if cancel.is_cancelled() {
            return Err("Browser launch cancelled.".to_string());
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("Browser exited early with status {status}."));
        }
        if let Ok(contents) = std::fs::read_to_string(&port_file) {
            if let Some(first_line) = contents.lines().next() {
                if let Ok(port) = first_line.trim().parse::<u16>() {
                    if port > 0 {
                        return Ok(port);
                    }
                }
            }
        }
        if Instant::now() >= deadline {
            return Err("Timed out waiting for headless browser debug port.".to_string());
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
}

async fn find_page_ws_url(http: &reqwest::Client, port: u16) -> Result<String, String> {
    let list_url = format!("http://127.0.0.1:{port}/json/list");
    let targets: Value = http
        .get(&list_url)
        .send()
        .await
        .map_err(|e| format!("Failed to query browser targets: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Invalid target list JSON: {e}"))?;

    if let Some(arr) = targets.as_array() {
        for target in arr {
            if target.get("type").and_then(|v| v.as_str()) == Some("page") {
                if let Some(ws) = target.get("webSocketDebuggerUrl").and_then(|v| v.as_str()) {
                    return Ok(ws.to_string());
                }
            }
        }
    }

    let new_url = format!("http://127.0.0.1:{port}/json/new?about%3Ablank");
    let created: Value = http
        .put(&new_url)
        .send()
        .await
        .map_err(|e| format!("Failed to open blank browser target: {e}"))?
        .json()
        .await
        .map_err(|e| format!("Invalid new target JSON: {e}"))?;

    created
        .get("webSocketDebuggerUrl")
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| "Browser target did not return a WebSocket URL.".to_string())
}

async fn eval_js(
    session: &mut BrowserSession,
    logs: &mut LogBuffers,
    expression: &str,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    let res = send_cdp(
        session,
        logs,
        "Runtime.evaluate",
        json!({
            "expression": expression,
            "returnByValue": true,
            "awaitPromise": true,
        }),
        cancel,
    )
    .await?;

    if let Some(exc) = res.get("exceptionDetails") {
        let msg = exc
            .get("exception")
            .and_then(|e| e.get("description"))
            .and_then(|v| v.as_str())
            .or_else(|| exc.get("text").and_then(|v| v.as_str()))
            .unwrap_or("JavaScript evaluation error");
        return Err(msg.to_string());
    }

    Ok(res
        .get("result")
        .and_then(|r| r.get("value"))
        .cloned()
        .unwrap_or(Value::Null))
}

async fn send_cdp(
    session: &mut BrowserSession,
    logs: &mut LogBuffers,
    method: &str,
    params: Value,
    cancel: &CancellationToken,
) -> Result<Value, String> {
    let id = session.next_id;
    session.next_id += 1;
    let payload = json!({
        "id": id,
        "method": method,
        "params": params,
    });
    session.ws.send_text(&payload.to_string()).await?;

    let deadline = Instant::now() + Duration::from_secs(CDP_COMMAND_TIMEOUT_SECS);
    loop {
        if cancel.is_cancelled() {
            return Err("Browser command cancelled.".to_string());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("Timed out waiting for CDP response to {method}."));
        }
        let msg_text = tokio::time::timeout(remaining, session.ws.recv_text())
            .await
            .map_err(|_| format!("Timed out waiting for CDP response to {method}."))??;

        let Ok(msg) = serde_json::from_str::<Value>(&msg_text) else {
            continue;
        };

        if let Some(msg_id) = msg.get("id").and_then(|v| v.as_u64()) {
            if msg_id == id {
                if let Some(err) = msg.get("error") {
                    let message = err
                        .get("message")
                        .and_then(|v| v.as_str())
                        .unwrap_or("CDP error");
                    return Err(message.to_string());
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        } else {
            record_cdp_event(&msg, logs);
        }
    }
}

async fn drain_cdp_events(ws: &mut CdpWebSocket, logs: &mut LogBuffers, window: Duration) {
    let deadline = Instant::now() + window;
    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        if remaining.is_zero() {
            break;
        }
        match tokio::time::timeout(remaining, ws.recv_text()).await {
            Ok(Ok(text)) => {
                if let Ok(msg) = serde_json::from_str::<Value>(&text) {
                    if msg.get("id").is_none() {
                        record_cdp_event(&msg, logs);
                    }
                }
            }
            _ => break,
        }
    }
}

async fn wait_for_page_ready(
    session: &mut BrowserSession,
    logs: &mut LogBuffers,
    cancel: &CancellationToken,
) {
    let deadline = Instant::now() + Duration::from_millis(PAGE_LOAD_TIMEOUT_MS);
    while Instant::now() < deadline {
        let probe = eval_js(
            session,
            logs,
            "document.readyState === 'complete' || document.readyState === 'interactive'",
            cancel,
        )
        .await;
        if matches!(probe, Ok(Value::Bool(true))) {
            return;
        }
        if cancel.is_cancelled() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn record_cdp_event(msg: &Value, logs: &mut LogBuffers) {
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let Some(params) = msg.get("params") else {
        return;
    };
    match method {
        "Runtime.consoleAPICalled" => {
            let level = params
                .get("type")
                .and_then(|v| v.as_str())
                .unwrap_or("log")
                .to_string();
            let text = params
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|a| {
                            a.get("value")
                                .map(|v| match v {
                                    Value::String(s) => s.clone(),
                                    other => other.to_string(),
                                })
                                .or_else(|| a.get("description").and_then(|v| v.as_str()).map(String::from))
                                .unwrap_or_default()
                        })
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            if !text.is_empty() {
                logs.push_console(ConsoleEntry { level, text });
            }
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails");
            let text = details
                .and_then(|d| d.get("exception"))
                .and_then(|e| e.get("description"))
                .and_then(|v| v.as_str())
                .or_else(|| details.and_then(|d| d.get("text")).and_then(|v| v.as_str()))
                .unwrap_or("Uncaught exception")
                .to_string();
            logs.push_console(ConsoleEntry {
                level: "error".to_string(),
                text,
            });
        }
        "Network.responseReceived" => {
            if let Some(resp) = params.get("response") {
                let status = resp.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
                if status >= 400 {
                    let url = resp
                        .get("url")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let reason = resp
                        .get("statusText")
                        .and_then(|v| v.as_str())
                        .unwrap_or("HTTP error")
                        .to_string();
                    logs.push_network_error(NetworkErrorEntry {
                        url,
                        status: Some(status),
                        reason,
                    });
                }
            }
        }
        "Network.requestWillBeSent" => {
            if let (Some(id), Some(url)) = (
                params.get("requestId").and_then(|v| v.as_str()),
                params
                    .get("request")
                    .and_then(|r| r.get("url"))
                    .and_then(|v| v.as_str()),
            ) {
                logs.track_request(id, url);
            }
        }
        "Network.loadingFailed" => {
            let reason = params
                .get("errorText")
                .and_then(|v| v.as_str())
                .unwrap_or("Network request failed")
                .to_string();
            let url = params
                .get("requestId")
                .and_then(|v| v.as_str())
                .and_then(|id| logs.take_request_url(id))
                .unwrap_or_else(|| {
                    params
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Resource")
                        .to_string()
                });
            logs.push_network_error(NetworkErrorEntry {
                url,
                status: None,
                reason,
            });
        }
        _ => {}
    }
}

struct CdpWebSocket {
    stream: BufReader<TcpStream>,
}

impl CdpWebSocket {
    async fn connect(ws_url: &str) -> Result<Self, String> {
        let parsed = Url::parse(ws_url).map_err(|e| format!("Invalid WebSocket URL: {e}"))?;
        let host = parsed.host_str().unwrap_or("127.0.0.1");
        let port = parsed.port().unwrap_or(80);
        if !matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]") {
            return Err("Refusing non-loopback CDP WebSocket connection.".to_string());
        }
        let path = match parsed.query() {
            Some(q) => format!("{}?{q}", parsed.path()),
            None => parsed.path().to_string(),
        };

        let mut stream = TcpStream::connect((host, port))
            .await
            .map_err(|e| format!("Failed to connect to CDP WebSocket: {e}"))?;

        let mut key_bytes = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut key_bytes);
        let ws_key = BASE64.encode(key_bytes);

        let req = format!(
            "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {ws_key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(req.as_bytes())
            .await
            .map_err(|e| format!("WebSocket handshake write failed: {e}"))?;

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        tokio::time::timeout(
            Duration::from_secs(WS_HANDSHAKE_TIMEOUT_SECS),
            reader.read_line(&mut status_line),
        )
        .await
        .map_err(|_| "Timed out waiting for WebSocket handshake.".to_string())?
        .map_err(|e| format!("WebSocket handshake read failed: {e}"))?;
        if !status_line.contains("101") {
            return Err(format!("WebSocket upgrade rejected: {}", status_line.trim()));
        }

        let expected_accept = compute_ws_accept(&ws_key);
        let mut got_accept = false;
        let deadline = Instant::now() + Duration::from_secs(WS_HANDSHAKE_TIMEOUT_SECS);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("Timed out reading WebSocket handshake headers.".to_string());
            }
            let mut line = String::new();
            tokio::time::timeout(remaining, reader.read_line(&mut line))
                .await
                .map_err(|_| "Timed out reading WebSocket handshake headers.".to_string())?
                .map_err(|e| format!("WebSocket header read failed: {e}"))?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                if k.trim().eq_ignore_ascii_case("sec-websocket-accept")
                    && v.trim() == expected_accept
                {
                    got_accept = true;
                }
            }
        }
        if !got_accept {
            return Err("WebSocket handshake missing valid Sec-WebSocket-Accept.".to_string());
        }

        Ok(Self { stream: reader })
    }

    async fn send_text(&mut self, text: &str) -> Result<(), String> {
        let mut mask = [0u8; 4];
        rand::thread_rng().fill_bytes(&mut mask);
        let frame = encode_ws_frame(0x1, text.as_bytes(), Some(mask));
        self.stream
            .get_mut()
            .write_all(&frame)
            .await
            .map_err(|e| format!("WebSocket send failed: {e}"))
    }

    async fn recv_text(&mut self) -> Result<String, String> {
        let mut assembled = Vec::new();
        loop {
            let mut hdr = [0u8; 2];
            self.stream
                .read_exact(&mut hdr)
                .await
                .map_err(|e| format!("WebSocket read failed: {e}"))?;
            let fin = (hdr[0] & 0x80) != 0;
            let opcode = hdr[0] & 0x0f;
            let masked = (hdr[1] & 0x80) != 0;
            let mut len = (hdr[1] & 0x7f) as u64;

            if len == 126 {
                let mut ext = [0u8; 2];
                self.stream
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("WebSocket read length failed: {e}"))?;
                len = u16::from_be_bytes(ext) as u64;
            } else if len == 127 {
                let mut ext = [0u8; 8];
                self.stream
                    .read_exact(&mut ext)
                    .await
                    .map_err(|e| format!("WebSocket read length failed: {e}"))?;
                len = u64::from_be_bytes(ext);
            }

            if len > 64 * 1024 * 1024 {
                return Err("WebSocket frame exceeded 64 MB limit.".to_string());
            }

            let mask_key = if masked {
                let mut m = [0u8; 4];
                self.stream
                    .read_exact(&mut m)
                    .await
                    .map_err(|e| format!("WebSocket read mask failed: {e}"))?;
                Some(m)
            } else {
                None
            };

            let mut payload = vec![0u8; len as usize];
            self.stream
                .read_exact(&mut payload)
                .await
                .map_err(|e| format!("WebSocket read payload failed: {e}"))?;
            if let Some(m) = mask_key {
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= m[i % 4];
                }
            }

            match opcode {
                0x8 => return Err("CDP WebSocket closed by browser.".to_string()),
                0x9 => {
                    let mut mask = [0u8; 4];
                    rand::thread_rng().fill_bytes(&mut mask);
                    let pong = encode_ws_frame(0xA, &payload, Some(mask));
                    let _ = self.stream.get_mut().write_all(&pong).await;
                }
                0xA => {}
                0x1 | 0x0 => {
                    assembled.extend_from_slice(&payload);
                    if fin {
                        return String::from_utf8(assembled)
                            .map_err(|e| format!("Invalid UTF-8 in CDP message: {e}"));
                    }
                }
                _ => {}
            }
        }
    }
}

pub fn encode_ws_frame(opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
    let mut out = Vec::with_capacity(14 + payload.len());
    out.push(0x80 | (opcode & 0x0f));
    let mask_bit = if mask.is_some() { 0x80 } else { 0x00 };
    let len = payload.len();
    if len <= 125 {
        out.push(mask_bit | (len as u8));
    } else if len <= u16::MAX as usize {
        out.push(mask_bit | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(mask_bit | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    if let Some(m) = mask {
        out.extend_from_slice(&m);
        for (i, b) in payload.iter().enumerate() {
            out.push(*b ^ m[i % 4]);
        }
    } else {
        out.extend_from_slice(payload);
    }
    out
}

pub fn compute_ws_accept(client_key: &str) -> String {
    let mut input = Vec::with_capacity(client_key.len() + WS_GUID.len());
    input.extend_from_slice(client_key.trim().as_bytes());
    input.extend_from_slice(WS_GUID.as_bytes());
    BASE64.encode(sha1_digest(&input))
}

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([chunk[j], chunk[j + 1], chunk[j + 2], chunk[j + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

fn ok_result(text: String) -> ToolExecutionResult {
    ToolExecutionResult {
        text,
        is_error: false,
        ..Default::default()
    }
}

fn err_result(text: String) -> ToolExecutionResult {
    ToolExecutionResult {
        text,
        is_error: true,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_browser_urls() {
        assert_eq!(validate_browser_url("http://127.0.0.1:5173").unwrap(), "http://127.0.0.1:5173/");
        assert_eq!(validate_browser_url("https://example.com/app").unwrap(), "https://example.com/app");
        assert_eq!(validate_browser_url("about:blank").unwrap(), "about:blank");
        assert!(validate_browser_url("").is_err());
        assert!(validate_browser_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_browser_url("javascript:alert(1)").is_err());
    }

    #[test]
    fn parses_browser_actions() {
        assert_eq!(
            parse_browser_action(&json!({ "action": "navigate", "url": "http://localhost:3000" })).unwrap(),
            BrowserAction::Navigate {
                url: "http://localhost:3000/".to_string()
            }
        );
        assert_eq!(
            parse_browser_action(&json!({ "action": "click", "selector": "#submit" })).unwrap(),
            BrowserAction::Click {
                selector: "#submit".to_string()
            }
        );
        assert_eq!(
            parse_browser_action(&json!({ "action": "type", "selector": "input", "text": "hello" })).unwrap(),
            BrowserAction::Type {
                selector: "input".to_string(),
                text: "hello".to_string(),
                clear: true,
                submit: false
            }
        );
        assert_eq!(
            parse_browser_action(&json!({ "action": "scroll", "dy": -200 })).unwrap(),
            BrowserAction::Scroll {
                dx: 0.0,
                dy: -200.0,
                selector: None
            }
        );
        assert_eq!(
            parse_browser_action(&json!({ "action": "screenshot", "full_page": true })).unwrap(),
            BrowserAction::Screenshot { full_page: true }
        );
        assert_eq!(
            parse_browser_action(&json!({ "action": "close" })).unwrap(),
            BrowserAction::Close
        );
        assert!(parse_browser_action(&json!({ "action": "unknown" })).is_err());
        assert!(parse_browser_action(&json!({ "action": "click" })).is_err());
    }

    #[test]
    fn computes_rfc6455_accept_and_frames() {
        // RFC 6455 Section 4.2.2 test vector
        assert_eq!(
            compute_ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );

        let mask = [0x37, 0xfa, 0x21, 0x3d];
        let masked = encode_ws_frame(0x1, b"Hello", Some(mask));
        assert_eq!(masked[0], 0x81);
        assert_eq!(masked[1], 0x85);
        assert_eq!(&masked[2..6], &mask);
        let decoded: Vec<u8> = masked[6..]
            .iter()
            .enumerate()
            .map(|(i, b)| b ^ mask[i % 4])
            .collect();
        assert_eq!(decoded, b"Hello");

        let large_payload = vec![b'a'; 300];
        let unmasked = encode_ws_frame(0x1, &large_payload, None);
        assert_eq!(unmasked[0], 0x81);
        assert_eq!(unmasked[1], 126);
        assert_eq!(u16::from_be_bytes([unmasked[2], unmasked[3]]), 300);
        assert_eq!(&unmasked[4..], large_payload.as_slice());
    }

    #[test]
    fn ring_buffer_caps_log_entries() {
        let mut logs = LogBuffers::default();
        for i in 0..(MAX_LOG_ENTRIES + 25) {
            logs.push_console(ConsoleEntry {
                level: "log".to_string(),
                text: format!("entry-{i}"),
            });
            logs.push_network_error(NetworkErrorEntry {
                url: format!("http://localhost/{i}"),
                status: Some(500),
                reason: "err".to_string(),
            });
        }
        assert_eq!(logs.console.len(), MAX_LOG_ENTRIES);
        assert_eq!(logs.console.front().unwrap().text, "entry-25");
        assert_eq!(logs.network_errors.len(), MAX_LOG_ENTRIES);
        assert_eq!(logs.network_errors.front().unwrap().url, "http://localhost/25");
    }

    #[test]
    fn take_console_keeps_unreturned_entries() {
        let mut logs = LogBuffers::default();
        for i in 0..5 {
            logs.push_console(ConsoleEntry {
                level: "log".to_string(),
                text: format!("entry-{i}"),
            });
        }
        let taken = logs.take_console(2);
        assert_eq!(taken, vec!["[log] entry-3", "[log] entry-4"]);
        assert_eq!(logs.console.len(), 3);
        assert_eq!(logs.console.front().unwrap().text, "entry-0");
    }

    #[test]
    fn take_network_errors_reports_the_failed_request_url() {
        let mut logs = LogBuffers::default();
        logs.track_request("req-1", "http://localhost:3000/app.js");
        assert_eq!(
            logs.take_request_url("req-1").as_deref(),
            Some("http://localhost:3000/app.js")
        );
        assert_eq!(logs.take_request_url("req-1"), None);

        logs.track_request("req-2", "http://localhost:3000/missing.css");
        let url = logs.take_request_url("req-2").unwrap();
        logs.push_network_error(NetworkErrorEntry {
            url,
            status: None,
            reason: "net::ERR_CONNECTION_REFUSED".to_string(),
        });
        let taken = logs.take_network_errors(10);
        assert_eq!(
            taken,
            vec!["[FAILED] http://localhost:3000/missing.css — net::ERR_CONNECTION_REFUSED"]
        );
    }

    #[test]
    fn tracked_request_urls_are_bounded() {
        let mut logs = LogBuffers::default();
        for i in 0..(MAX_TRACKED_REQUESTS + 20) {
            logs.track_request(&format!("req-{i}"), "http://localhost/x");
        }
        assert_eq!(logs.request_urls.len(), MAX_TRACKED_REQUESTS);
        assert_eq!(logs.request_urls.front().unwrap().0, "req-20");
    }
}
