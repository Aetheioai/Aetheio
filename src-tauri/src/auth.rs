use rand::Rng;
use serde::Serialize;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use url::Url;

const AUTH_TIMEOUT: Duration = Duration::from_secs(300);
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_HEADER_LINE_BYTES: usize = 8 * 1024;
const MAX_HEADER_COUNT: usize = 64;
const MAX_TOTAL_HEADER_BYTES: usize = 32 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthTokenPayload {
    token: String,
    refresh_token: String,
    #[serde(rename = "access_token")]
    access_token_snake: String,
    #[serde(rename = "refresh_token")]
    refresh_token_snake: String,
}

fn is_private_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.');
    let unbracketed = h
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(h);
    if unbracketed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if let Ok(ip) = unbracketed.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                let [a, b, ..] = v4.octets();
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || (a == 100 && (64..=127).contains(&b))
            }
            std::net::IpAddr::V6(v6) => {
                let segs = v6.segments();
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (segs[0] & 0xfe00) == 0xfc00
                    || (segs[0] & 0xffc0) == 0xfe80
            }
        };
    }
    false
}

fn is_allowed_external_host(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    let is_dev = cfg!(debug_assertions);
    let is_private = is_private_host(host);
    if is_private && !is_dev {
        return false;
    }

    host == "aetheio.com"
        || host == "www.aetheio.com"
        || host.ends_with(".aetheio.com")
        || host.ends_with(".google.com")
        || host.ends_with(".web.app")
        || host.ends_with(".firebaseapp.com")
        || host == "drive.google.com"
        || host == "wa.me"
        || host == "facebook.com"
        || host.ends_with(".facebook.com")
        || (is_dev && is_private)
}

#[tauri::command]
pub fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| format!("Invalid URL: {e}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Unsupported URL scheme".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "URL missing host".to_string())?
        .to_lowercase();

    if !is_allowed_external_host(&host) {
        return Err(format!("Blocked untrusted external host: {host}"));
    }

    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open external URL: {e}"))
}

#[tauri::command]
pub async fn auth_google(app: AppHandle, authorize_url: String) -> Result<bool, String> {
    let mut parsed = Url::parse(&authorize_url).map_err(|_| "Invalid sign-in URL.".to_string())?;
    let host = parsed
        .host_str()
        .map(|h| h.to_lowercase())
        .unwrap_or_default();

    let is_supabase_authorize = parsed.scheme() == "https"
        && host.ends_with(".supabase.co")
        && parsed.path() == "/auth/v1/authorize";

    if !is_supabase_authorize {
        return Err("Refused an unexpected sign-in URL.".to_string());
    }

    if let Some(redirect_raw) = parsed
        .query_pairs()
        .find(|(k, _)| k == "redirect_to")
        .map(|(_, v)| v.into_owned())
    {
        let redirect = Url::parse(&redirect_raw).map_err(|_| "Invalid sign-in URL.".to_string())?;
        let r_host = redirect.host_str().unwrap_or_default().to_lowercase();
        let valid_redirect = (redirect.scheme() == "https"
            && (r_host == "aetheio.com" || r_host == "www.aetheio.com"))
            || (redirect.scheme() == "http" && (r_host == "127.0.0.1" || r_host == "localhost"));
        if !valid_redirect {
            return Err("Refused an unexpected sign-in redirect URL.".to_string());
        }
    }

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind loopback OAuth listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read loopback listener port: {e}"))?
        .port();

    let callback_url = format!("http://127.0.0.1:{port}/auth/callback");
    let mut pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .filter(|(k, _)| k != "redirect_to")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    pairs.push(("redirect_to".to_string(), callback_url));
    parsed.query_pairs_mut().clear().extend_pairs(pairs);

    let nonce_bytes: [u8; 16] = rand::thread_rng().gen();
    let nonce: String = nonce_bytes.iter().map(|b| format!("{b:02x}")).collect();

    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|e| format!("Failed to open browser for sign-in: {e}"))?;

    let result = tokio::time::timeout(AUTH_TIMEOUT, serve_loopback_auth(listener, &nonce, &app)).await;
    match result {
        Ok(Ok(signed_in)) => Ok(signed_in),
        Ok(Err(err)) => Err(err),
        Err(_) => Ok(false),
    }
}

async fn serve_loopback_auth(
    listener: TcpListener,
    nonce: &str,
    app: &AppHandle,
) -> Result<bool, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<bool>(1);
    loop {
        tokio::select! {
            accept_res = listener.accept() => {
                let (stream, _) = accept_res
                    .map_err(|e| format!("Loopback accept error: {e}"))?;
                let nonce = nonce.to_string();
                let app = app.clone();
                let tx = tx.clone();
                tokio::spawn(async move {
                    if let Ok(Some(signed_in)) = tokio::time::timeout(
                        CONNECTION_TIMEOUT,
                        handle_connection(stream, &nonce, &app),
                    )
                    .await
                    {
                        let _ = tx.send(signed_in).await;
                    }
                });
            }
            Some(signed_in) = rx.recv() => {
                return Ok(signed_in);
            }
        }
    }
}

async fn handle_connection(stream: TcpStream, nonce: &str, app: &AppHandle) -> Option<bool> {
    handle_connection_with(stream, nonce, |payload| {
        let _ = app.emit("auth-token", payload);
        crate::focus_main_window(app);
    })
    .await
}

async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, ()> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|_| ())?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(buf).map(Some).map_err(|_| ());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if buf.len() + take > max_bytes {
                return Err(());
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            return String::from_utf8(buf).map(Some).map_err(|_| ());
        }
        if buf.len() + available.len() > max_bytes {
            return Err(());
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }
}

fn is_loopback_host_header(val: &str) -> bool {
    let trimmed = val.trim();
    let host = if let Some(rest) = trimmed.strip_prefix('[') {
        match rest.split_once(']') {
            Some((inner, after)) => {
                if !after.is_empty() && !after.starts_with(':') {
                    return false;
                }
                inner
            }
            None => return false,
        }
    } else {
        trimmed.split(':').next().unwrap_or("")
    };
    let h = host.trim_end_matches('.');
    h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1"
}

fn is_loopback_origin(val: &str) -> bool {
    let Ok(parsed) = Url::parse(val.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let h = host.trim_end_matches('.');
    h.eq_ignore_ascii_case("localhost") || h == "127.0.0.1" || h == "::1" || h == "[::1]"
}

async fn handle_connection_with<F>(
    mut stream: TcpStream,
    nonce: &str,
    on_token: F,
) -> Option<bool>
where
    F: FnOnce(AuthTokenPayload),
{
    let (reader_half, mut writer_half) = stream.split();
    let mut reader = BufReader::new(reader_half);

    let request_line = match read_bounded_line(&mut reader, MAX_HEADER_LINE_BYTES).await {
        Ok(Some(line)) => line,
        Ok(None) => return None,
        Err(()) => {
            let _ = write_json(
                &mut writer_half,
                "431 Request Header Fields Too Large",
                r#"{"error":"Request line too large"}"#,
            )
            .await;
            return None;
        }
    };
    let mut total_header_bytes = request_line.len();
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or_default();
    let raw_path = parts.next().unwrap_or("/");
    let path = raw_path.split('?').next().unwrap_or("/");

    let mut content_length: usize = 0;
    let mut header_nonce = String::new();
    let mut host_header: Option<String> = None;
    let mut origin_header: Option<String> = None;
    let mut header_count: usize = 0;
    loop {
        let line = match read_bounded_line(&mut reader, MAX_HEADER_LINE_BYTES).await {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(()) => {
                let _ = write_json(
                    &mut writer_half,
                    "431 Request Header Fields Too Large",
                    r#"{"error":"Header too large"}"#,
                )
                .await;
                return None;
            }
        };
        total_header_bytes += line.len();
        if total_header_bytes > MAX_TOTAL_HEADER_BYTES {
            let _ = write_json(
                &mut writer_half,
                "431 Request Header Fields Too Large",
                r#"{"error":"Headers too large"}"#,
            )
            .await;
            return None;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        header_count += 1;
        if header_count > MAX_HEADER_COUNT {
            let _ = write_json(
                &mut writer_half,
                "431 Request Header Fields Too Large",
                r#"{"error":"Too many headers"}"#,
            )
            .await;
            return None;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let key = name.trim().to_ascii_lowercase();
            let val = value.trim();
            if key == "content-length" {
                content_length = val.parse::<usize>().unwrap_or(0);
            } else if key == "x-auth-nonce" {
                header_nonce = val.to_string();
            } else if key == "host" {
                host_header = Some(val.to_string());
            } else if key == "origin" {
                origin_header = Some(val.to_string());
            }
        }
    }

    if !host_header
        .as_deref()
        .is_some_and(is_loopback_host_header)
    {
        let _ = write_json(&mut writer_half, "403 Forbidden", r#"{"error":"Invalid Host"}"#).await;
        return None;
    }
    if let Some(ref origin) = origin_header {
        if !is_loopback_origin(origin) {
            let _ = write_json(&mut writer_half, "403 Forbidden", r#"{"error":"Invalid Origin"}"#).await;
            return None;
        }
    }

    if method == "GET" && path == "/auth/callback" {
        let html = callback_html(nonce);
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{}",
            html.len(),
            html
        );
        let _ = writer_half.write_all(resp.as_bytes()).await;
        let _ = writer_half.flush().await;
        return None;
    }

    if method == "POST" && path == "/auth/token" {
        if header_nonce != nonce || content_length == 0 || content_length > MAX_BODY_BYTES {
            let _ = write_json(&mut writer_half, "403 Forbidden", r#"{"error":"Forbidden"}"#).await;
            return None;
        }

        let mut body = vec![0u8; content_length];
        if reader.read_exact(&mut body).await.is_err() {
            let _ = write_json(&mut writer_half, "400 Bad Request", r#"{"error":"Incomplete body"}"#).await;
            return None;
        }

        let parsed: serde_json::Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                let _ = write_json(&mut writer_half, "400 Bad Request", r#"{"error":"Invalid JSON"}"#).await;
                return None;
            }
        };

        let access_token = parsed
            .get("access_token")
            .or_else(|| parsed.get("token"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string();

        let is_valid_jwt = access_token.len() >= 20 && access_token.split('.').count() == 3;
        if !is_valid_jwt {
            let _ = write_json(&mut writer_half, "400 Bad Request", r#"{"error":"Missing or malformed token"}"#).await;
            return None;
        }

        let refresh_token = parsed
            .get("refresh_token")
            .or_else(|| parsed.get("refreshToken"))
            .and_then(|v| v.as_str())
            .unwrap_or(&access_token)
            .to_string();

        let payload = AuthTokenPayload {
            token: access_token.clone(),
            refresh_token: refresh_token.clone(),
            access_token_snake: access_token,
            refresh_token_snake: refresh_token,
        };

        on_token(payload);

        let _ = write_json(&mut writer_half, "200 OK", r#"{"success":true}"#).await;
        return Some(true);
    }

    let _ = write_json(&mut writer_half, "404 Not Found", r#"{"error":"Not found"}"#).await;
    None
}

async fn write_json(
    writer: &mut tokio::net::tcp::WriteHalf<'_>,
    status: &str,
    body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

fn callback_html(nonce: &str) -> String {
    format!(
        r#"<!doctype html>
<html>
<head><meta charset="utf-8"><title>Aetheio Sign-In</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#fff;color:#111;">
<div id="status">Completing sign-in...</div>
<script>
(async () => {{
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const access_token = hash.get('access_token');
  const refresh_token = hash.get('refresh_token') || access_token || '';
  const el = document.getElementById('status');
  if (!access_token) {{
    el.textContent = 'Sign-in cancelled or missing token. You may close this tab.';
    return;
  }}
  try {{
    const res = await fetch('/auth/token', {{
      method: 'POST',
      headers: {{ 'Content-Type': 'application/json', 'X-Auth-Nonce': '{nonce}' }},
      body: JSON.stringify({{ access_token, refresh_token }})
    }});
    if (res.ok) {{
      el.textContent = 'Signed in to Aetheio. You can close this tab.';
      window.close();
    }} else {{
      el.textContent = 'Sign-in could not be verified. You may close this tab.';
    }}
  }} catch {{
    el.textContent = 'Connection to Aetheio failed. You may close this tab.';
  }}
}})();
</script>
</body>
</html>"#
    )
}

#[cfg(test)]
mod tests {
    use super::{handle_connection_with, AuthTokenPayload};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn send_loopback_request(
        request: &str,
        nonce: &str,
    ) -> (String, Option<bool>, Option<AuthTokenPayload>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let captured: Arc<Mutex<Option<AuthTokenPayload>>> = Arc::new(Mutex::new(None));
        let captured_for_srv = Arc::clone(&captured);
        let nonce_owned = nonce.to_string();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle_connection_with(stream, &nonce_owned, |payload| {
                *captured_for_srv.lock().unwrap() = Some(payload);
            })
            .await
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        client.read_to_string(&mut response).await.unwrap();

        let result = server.await.unwrap();
        let payload = captured.lock().unwrap().take();
        (response, result, payload)
    }

    #[tokio::test]
    async fn callback_get_embeds_nonce_in_html() {
        let req = "GET /auth/callback HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        let (resp, result, payload) = send_loopback_request(req, "test-nonce-123").await;
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert!(resp.contains("'X-Auth-Nonce': 'test-nonce-123'"));
        assert_eq!(result, None);
        assert!(payload.is_none());
    }

    #[tokio::test]
    async fn token_post_rejects_mismatched_nonce() {
        let body = r#"{"access_token":"aaa.bbbbbbbbbb.cccccccccc"}"#;
        let req = format!(
            "POST /auth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Auth-Nonce: wrong-nonce\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let (resp, result, payload) = send_loopback_request(&req, "expected-nonce").await;
        assert!(resp.starts_with("HTTP/1.1 403 Forbidden"));
        assert_eq!(result, None);
        assert!(payload.is_none());
    }

    #[tokio::test]
    async fn token_post_rejects_malformed_jwt() {
        let body = r#"{"access_token":"short"}"#;
        let req = format!(
            "POST /auth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Auth-Nonce: expected-nonce\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let (resp, result, payload) = send_loopback_request(&req, "expected-nonce").await;
        assert!(resp.starts_with("HTTP/1.1 400 Bad Request"));
        assert_eq!(result, None);
        assert!(payload.is_none());
    }

    #[tokio::test]
    async fn token_post_rejects_oversized_content_length() {
        let req = "POST /auth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Auth-Nonce: expected-nonce\r\nContent-Length: 999999\r\n\r\n";
        let (resp, result, payload) = send_loopback_request(req, "expected-nonce").await;
        assert!(resp.starts_with("HTTP/1.1 403 Forbidden"));
        assert_eq!(result, None);
        assert!(payload.is_none());
    }

    #[tokio::test]
    async fn token_post_accepts_valid_nonce_and_jwt() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345";
        let body = format!(r#"{{"access_token":"{jwt}","refresh_token":"refresh-xyz"}}"#);
        let req = format!(
            "POST /auth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Auth-Nonce: valid-nonce\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let (resp, result, payload) = send_loopback_request(&req, "valid-nonce").await;
        assert!(resp.starts_with("HTTP/1.1 200 OK"));
        assert_eq!(result, Some(true));
        let payload = payload.expect("expected AuthTokenPayload");
        assert_eq!(payload.token, jwt);
        assert_eq!(payload.refresh_token, "refresh-xyz");
        assert_eq!(payload.access_token_snake, jwt);
        assert_eq!(payload.refresh_token_snake, "refresh-xyz");
    }

    #[tokio::test]
    async fn unknown_path_returns_404() {
        let req = "GET /unknown HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n";
        let (resp, result, payload) = send_loopback_request(req, "valid-nonce").await;
        assert!(resp.starts_with("HTTP/1.1 404 Not Found"));
        assert_eq!(result, None);
        assert!(payload.is_none());
    }

    #[test]
    fn private_host_detection_covers_cidr_and_trailing_dots() {
        use super::is_private_host;
        assert!(is_private_host("localhost."));
        assert!(is_private_host("172.16.0.1"));
        assert!(is_private_host("172.31.255.255"));
        assert!(!is_private_host("172.15.0.1"));
        assert!(!is_private_host("172.32.0.1"));
        assert!(is_private_host("169.254.1.1"));
        assert!(is_private_host("0.0.0.0"));
        assert!(is_private_host("100.64.0.1"));
        assert!(!is_private_host("100.128.0.1"));
        assert!(is_private_host("fd00::1"));
        assert!(is_private_host("[fe80::1]"));
        assert!(!is_private_host("8.8.8.8"));
    }

    #[tokio::test]
    async fn rejects_non_loopback_host_and_origin() {
        let bad_host = "GET /auth/callback HTTP/1.1\r\nHost: evil.com\r\n\r\n";
        let (resp, _, _) = send_loopback_request(bad_host, "n").await;
        assert!(resp.starts_with("HTTP/1.1 403 Forbidden"));

        let bad_origin = "POST /auth/token HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.com\r\nX-Auth-Nonce: n\r\nContent-Length: 2\r\n\r\n{}";
        let (resp, _, _) = send_loopback_request(bad_origin, "n").await;
        assert!(resp.starts_with("HTTP/1.1 403 Forbidden"));
    }
}
