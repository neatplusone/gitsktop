use crate::error::{AppError, AppResult};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct OAuthCallback {
    pub code: String,
    /// State value the provider echoed back. Compared against the expected
    /// value inside `parse_callback` before this struct is ever surfaced to
    /// callers; preserved so logs/debug can show what landed.
    #[allow(dead_code)]
    pub state: String,
}

pub struct ListenerHandle {
    pub port: u16,
    pub cancel: Arc<AtomicBool>,
    pub result: Arc<Mutex<Option<Result<OAuthCallback, String>>>>,
    _thread: JoinHandle<()>,
}

impl ListenerHandle {
    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }
}

/// Spawn a one-shot listener for an OAuth Auth-Code callback. Binds either the
/// fixed_port (e.g. 43117 for GitHub) or `127.0.0.1:0` when None. Returns once
/// the listener is bound so the caller can build the redirect URI and open the
/// browser; the listener thread runs until the first matching request or until
/// `cancel` is set or `deadline` elapses.
pub fn spawn(expected_state: String, fixed_port: Option<u16>, deadline: Duration) -> AppResult<ListenerHandle> {
    let bind_addr = match fixed_port {
        Some(p) => format!("127.0.0.1:{p}"),
        None => "127.0.0.1:0".to_string(),
    };
    let listener = TcpListener::bind(&bind_addr).map_err(|e| {
        if fixed_port.is_some() {
            AppError::Config(format!(
                "Could not bind {bind_addr} for the OAuth callback ({e}). Another app may be using the port — close it and retry, or paste a PAT instead."
            ))
        } else {
            AppError::Config(format!(
                "Could not bind a loopback port for the OAuth callback: {e}"
            ))
        }
    })?;
    listener
        .set_nonblocking(true)
        .map_err(|e| AppError::Config(format!("listener set_nonblocking failed: {e}")))?;
    let port = listener
        .local_addr()
        .map_err(|e| AppError::Config(format!("listener local_addr failed: {e}")))?
        .port();

    let cancel = Arc::new(AtomicBool::new(false));
    let result: Arc<Mutex<Option<Result<OAuthCallback, String>>>> = Arc::new(Mutex::new(None));

    let cancel_t = Arc::clone(&cancel);
    let result_t = Arc::clone(&result);
    let started = Instant::now();
    let handle = thread::spawn(move || {
        loop {
            if cancel_t.load(Ordering::SeqCst) {
                let mut g = result_t.lock().unwrap();
                if g.is_none() {
                    *g = Some(Err("cancelled".to_string()));
                }
                return;
            }
            if started.elapsed() >= deadline {
                let mut g = result_t.lock().unwrap();
                if g.is_none() {
                    *g = Some(Err("timeout".to_string()));
                }
                return;
            }
            match listener.accept() {
                Ok((mut stream, _peer)) => {
                    // Best-effort: cap read at 8KB, look for the request line.
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
                    let mut buf = [0u8; 8192];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let outcome = parse_callback(&req, &expected_state);
                    let (body, status) = match &outcome {
                        Ok(_) => (success_html(), "200 OK"),
                        Err(reason) => (failure_html(reason), "400 Bad Request"),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.as_bytes().len()
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                    *result_t.lock().unwrap() = Some(outcome);
                    return;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(100));
                }
                Err(e) => {
                    *result_t.lock().unwrap() = Some(Err(format!("accept failed: {e}")));
                    return;
                }
            }
        }
    });

    Ok(ListenerHandle {
        port,
        cancel,
        result,
        _thread: handle,
    })
}

fn parse_callback(req: &str, expected_state: &str) -> Result<OAuthCallback, String> {
    let first_line = req.lines().next().ok_or_else(|| "empty request".to_string())?;
    // "GET /callback?code=...&state=... HTTP/1.1"
    let path = first_line
        .split_whitespace()
        .nth(1)
        .ok_or_else(|| "malformed request line".to_string())?;
    let q = path.splitn(2, '?').nth(1).ok_or_else(|| {
        "callback URL has no query string — did the provider redirect to the wrong URI?".to_string()
    })?;
    let mut code: Option<String> = None;
    let mut state: Option<String> = None;
    let mut err: Option<String> = None;
    for pair in q.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        let v = url_decode(v);
        match k {
            "code" => code = Some(v),
            "state" => state = Some(v),
            "error" => err = Some(v),
            _ => {}
        }
    }
    if let Some(e) = err {
        return Err(format!("provider returned error: {e}"));
    }
    let code = code.ok_or_else(|| "callback missing 'code' parameter".to_string())?;
    let state = state.ok_or_else(|| "callback missing 'state' parameter".to_string())?;
    if state != expected_state {
        return Err("OAuth state mismatch — possible CSRF; aborted.".to_string());
    }
    Ok(OAuthCallback { code, state })
}

fn url_decode(s: &str) -> String {
    // Minimal application/x-www-form-urlencoded decode: '+' → ' ', %XX → byte.
    let mut out = Vec::with_capacity(s.len());
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = &s[i + 1..i + 3];
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        i += 3;
                    }
                    Err(_) => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn success_html() -> String {
    "<!doctype html><html><head><meta charset=\"utf-8\"><title>Gitsktop — signed in</title>\
    <style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0}\
    .card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:32px 48px;max-width:480px;text-align:center}\
    h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#8b949e;margin:0}</style>\
    </head><body><div class=\"card\"><h1>Signed in to Gitsktop</h1><p>You can close this tab and return to the app.</p></div></body></html>".to_string()
}

fn failure_html(reason: &str) -> String {
    let safe_reason = reason
        .chars()
        .filter(|c| !c.is_control())
        .take(200)
        .collect::<String>();
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Gitsktop — sign-in failed</title>\
        <style>body{{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0}}\
        .card{{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:32px 48px;max-width:480px;text-align:center}}\
        h1{{font-size:18px;margin:0 0 8px;color:#f85149}}p{{font-size:14px;color:#8b949e;margin:0}}</style>\
        </head><body><div class=\"card\"><h1>Sign-in failed</h1><p>{safe_reason}</p><p>Return to Gitsktop to retry or paste a PAT.</p></div></body></html>"
    )
}
