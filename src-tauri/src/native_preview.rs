use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::Semaphore;
use url::Url;

const MAX_CONCURRENT_CAPTURES: usize = 2;
const MAX_CAPTURE_PHYSICAL_WIDTH: u32 = 1600;
const MAX_CAPTURE_PHYSICAL_HEIGHT: u32 = 1200;

fn capture_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(MAX_CONCURRENT_CAPTURES))
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCaptureOptions {
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCaptureResult {
    pub base64: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
}

pub fn is_localhost_preview_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return false;
    };
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]"
}

#[tauri::command]
pub async fn native_preview_capture(
    app: AppHandle,
    raw_url: String,
    options: Option<PreviewCaptureOptions>,
) -> Result<PreviewCaptureResult, String> {
    let target = raw_url.trim().to_string();
    if !is_localhost_preview_url(&target) {
        return Err("Only localhost / 127.0.0.1 URLs can be captured.".to_string());
    }

    let parsed = Url::parse(&target).map_err(|e| format!("Invalid URL: {e}"))?;
    let opts = options.unwrap_or_default();
    let req_width = opts.width.unwrap_or(1280).clamp(320, 1600);
    let req_height = opts.height.unwrap_or(800).clamp(320, 1200);

    let _permit = capture_semaphore()
        .acquire()
        .await
        .map_err(|_| "Preview capture unavailable.".to_string())?;

    let scale_hint = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .filter(|s| s.is_finite() && *s > 1.0)
        .unwrap_or(1.0);
    let (width, height) = cap_logical_size(req_width, req_height, scale_hint);

    let label = format!("preview_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let (load_tx, load_rx) = tokio::sync::oneshot::channel::<()>();
    let load_tx = std::sync::Mutex::new(Some(load_tx));

    let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(parsed))
        .title("Preview")
        .visible(false)
        .inner_size(width as f64, height as f64)
        .on_navigation(|url| is_localhost_preview_url(url.as_str()))
        .on_page_load(move |_win, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                if let Ok(mut guard) = load_tx.lock() {
                    if let Some(tx) = guard.take() {
                        let _ = tx.send(());
                    }
                }
            }
        })
        .build()
        .map_err(|e| format!("Failed to create preview window: {e}"))?;

    match tokio::time::timeout(std::time::Duration::from_secs(15), load_rx).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) => {
            let _ = win.destroy();
            return Err(format!("Preview window closed before loading {target}"));
        }
        Err(_) => {
            let _ = win.destroy();
            return Err(format!("Timed out loading {target}"));
        }
    }

    tokio::time::sleep(std::time::Duration::from_millis(350)).await;

    let title = win.title().ok().filter(|t| !t.is_empty());
    // CapturePreview outputs physical pixels scaled by monitor DPI, not logical inner_size.
    let (actual_width, actual_height) = win
        .inner_size()
        .map(|s| (s.width, s.height))
        .unwrap_or_else(|_| {
            let scale = win.scale_factor().unwrap_or(1.0);
            (
                ((width as f64) * scale).round() as u32,
                ((height as f64) * scale).round() as u32,
            )
        });
    let capture_res = capture_webview_jpeg(&win, actual_width, actual_height, title).await;
    let _ = win.destroy();
    capture_res
}

fn cap_logical_size(width: u32, height: u32, scale_factor: f64) -> (u32, u32) {
    let scale = if scale_factor.is_finite() && scale_factor > 1.0 {
        scale_factor
    } else {
        1.0
    };
    let max_logical_w = (MAX_CAPTURE_PHYSICAL_WIDTH as f64 / scale).floor().max(320.0);
    let max_logical_h = (MAX_CAPTURE_PHYSICAL_HEIGHT as f64 / scale).floor().max(320.0);
    let ratio = (max_logical_w / width as f64)
        .min(max_logical_h / height as f64)
        .min(1.0);
    (
        ((width as f64 * ratio).round() as u32).max(320),
        ((height as f64 * ratio).round() as u32).max(320),
    )
}

#[cfg(windows)]
async fn capture_webview_jpeg(
    win: &tauri::WebviewWindow,
    width: u32,
    height: u32,
    title: Option<String>,
) -> Result<PreviewCaptureResult, String> {
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
    use webview2_com::CapturePreviewCompletedHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG;
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Com::{IStream, STATFLAG_NONAME, STATSTG};
    use windows::Win32::System::Com::StructuredStorage::{
        CreateStreamOnHGlobal, GetHGlobalFromStream,
    };
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx_cell = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let tx_cb = std::sync::Arc::clone(&tx_cell);

    win.with_webview(move |webview| {
        let send_err = |msg: String| {
            if let Ok(mut g) = tx_cell.lock() {
                if let Some(tx) = g.take() {
                    let _ = tx.send(Err(msg));
                }
            }
        };

        unsafe {
            let core = match webview.controller().CoreWebView2() {
                Ok(c) => c,
                Err(e) => {
                    send_err(format!("Failed to access WebView2: {e}"));
                    return;
                }
            };
            let stream: IStream = match CreateStreamOnHGlobal(HGLOBAL::default(), true) {
                Ok(s) => s,
                Err(e) => {
                    send_err(format!("Failed to create capture stream: {e}"));
                    return;
                }
            };
            let stream_clone = stream.clone();
            let tx_handler = std::sync::Arc::clone(&tx_cb);
            let handler = CapturePreviewCompletedHandler::create(Box::new(move |res| {
                let outcome = (|| -> Result<Vec<u8>, String> {
                    res.map_err(|e| format!("CapturePreview failed: {e}"))?;
                    let mut stat = STATSTG::default();
                    stream_clone
                        .Stat(&mut stat, STATFLAG_NONAME)
                        .map_err(|e| format!("IStream::Stat failed: {e}"))?;
                    let hglobal = GetHGlobalFromStream(&stream_clone)
                        .map_err(|e| format!("GetHGlobalFromStream failed: {e}"))?;
                    let alloc_size = GlobalSize(hglobal);
                    let size = (stat.cbSize as usize).min(alloc_size);
                    if size == 0 {
                        return Err("Captured image was empty.".to_string());
                    }
                    let ptr = GlobalLock(hglobal);
                    if ptr.is_null() {
                        return Err("Failed to lock captured image buffer.".to_string());
                    }
                    let bytes = std::slice::from_raw_parts(ptr as *const u8, size).to_vec();
                    let _ = GlobalUnlock(hglobal);
                    Ok(bytes)
                })();
                if let Ok(mut g) = tx_handler.lock() {
                    if let Some(tx) = g.take() {
                        let _ = tx.send(outcome);
                    }
                }
                Ok(())
            }));
            if let Err(e) = core.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                &stream,
                &handler,
            ) {
                send_err(format!("CapturePreview call failed: {e}"));
            }
        }
    })
    .map_err(|e| format!("Failed to schedule preview capture: {e}"))?;

    let bytes = tokio::time::timeout(std::time::Duration::from_secs(10), rx)
        .await
        .map_err(|_| "Timed out capturing preview.".to_string())?
        .map_err(|_| "Preview capture channel closed.".to_string())??;
    let base64 = tokio::task::spawn_blocking(move || BASE64.encode(&bytes))
        .await
        .map_err(|e| format!("Failed to encode preview image: {e}"))?;

    Ok(PreviewCaptureResult {
        base64,
        mime_type: "image/jpeg".to_string(),
        width,
        height,
        title,
    })
}

#[cfg(not(windows))]
async fn capture_webview_jpeg(
    _win: &tauri::WebviewWindow,
    _width: u32,
    _height: u32,
    _title: Option<String>,
) -> Result<PreviewCaptureResult, String> {
    Err("Preview capture is only supported on Windows.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn localhost_url_validation() {
        assert!(is_localhost_preview_url("http://localhost:3000"));
        assert!(is_localhost_preview_url("https://127.0.0.1:5173/test"));
        assert!(is_localhost_preview_url("http://[::1]:8080"));
        assert!(!is_localhost_preview_url("https://example.com"));
        assert!(!is_localhost_preview_url("file:///C:/test.html"));
        assert!(!is_localhost_preview_url("not a url"));
    }
}
