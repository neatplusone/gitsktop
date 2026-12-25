//! Streaming `git clone` with progress events + mid-flight cancellation.
//!
//! The sync `cmd.output()` path used by `run_git_network` waits for the
//! whole process before returning anything, which means no progress and
//! no way to cancel. For clone we shell out via `std::process::Command`
//! inside `spawn_blocking`, read `stderr` byte-by-byte (git emits in-
//! flight progress with `\r`, not `\n`), parse each segment, and emit
//! Tauri events the UI can subscribe to.
//!
//! Parser is a Rust port of GitHub Desktop's `parse()`
//! (`app/src/lib/progress/git.ts:245`). Phase weights borrowed from
//! their `app/src/lib/progress/clone.ts`.

use crate::askpass;
use crate::error::{AppError, AppResult};
use crate::git_cli::git_command;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

/// One slot per in-flight clone. Holds the spawned child so a separate
/// `cancel_clone(flow_id)` Tauri command can grab it and SIGKILL.
pub type CloneSlot = Arc<Mutex<Option<Child>>>;

/// Registry of all in-flight clones. Lives in Tauri state.
#[derive(Default)]
pub struct CloneRegistry {
    inner: Mutex<HashMap<Uuid, CloneSlot>>,
}

impl CloneRegistry {
    fn insert(&self, id: Uuid, slot: CloneSlot) {
        if let Ok(mut g) = self.inner.lock() {
            g.insert(id, slot);
        }
    }
    fn remove(&self, id: &Uuid) {
        if let Ok(mut g) = self.inner.lock() {
            g.remove(id);
        }
    }
    /// Try to kill the child for `flow_id`. Returns true if a slot was
    /// found and the kill syscall didn't error. The read loop sees EOF
    /// on stderr and exits naturally.
    pub fn cancel(&self, id: &Uuid) -> bool {
        let slot = match self.inner.lock() {
            Ok(g) => g.get(id).cloned(),
            Err(_) => None,
        };
        let Some(slot) = slot else { return false };
        let mut guard = match slot.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        match guard.as_mut() {
            Some(child) => child.kill().is_ok(),
            None => false,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ClonePhase {
    Connecting,
    Counting,     // `Counting objects: N`         — indeterminate
    Enumerating,  // `Enumerating objects: N`      — indeterminate
    Compressing,  // `remote: Compressing objects` — determinate (weight 0.1)
    Receiving,    // `Receiving objects`           — determinate (weight 0.6)
    Resolving,    // `Resolving deltas`            — determinate (weight 0.1)
    CheckingOut,  // `Checking out files`          — determinate (weight 0.2)
    Done,
    Cancelled,
    Failed,
}

/// Weight of each determinate phase. Sums to 1.0. Used to map a phase's
/// own 0–100% into a monotonic overall percent.
fn phase_weight(phase: ClonePhase) -> f32 {
    match phase {
        ClonePhase::Compressing => 0.10,
        ClonePhase::Receiving => 0.60,
        ClonePhase::Resolving => 0.10,
        ClonePhase::CheckingOut => 0.20,
        _ => 0.0,
    }
}

fn phase_index(phase: ClonePhase) -> u8 {
    match phase {
        ClonePhase::Compressing => 0,
        ClonePhase::Receiving => 1,
        ClonePhase::Resolving => 2,
        ClonePhase::CheckingOut => 3,
        _ => u8::MAX,
    }
}

/// Map a git progress `title` to a `ClonePhase`. Returns `None` for
/// titles we don't recognise — caller emits them as raw `info` events.
fn title_to_phase(title: &str) -> Option<ClonePhase> {
    match title {
        "remote: Counting objects" => Some(ClonePhase::Counting),
        "remote: Enumerating objects" => Some(ClonePhase::Enumerating),
        "remote: Compressing objects" => Some(ClonePhase::Compressing),
        "Receiving objects" => Some(ClonePhase::Receiving),
        "Resolving deltas" => Some(ClonePhase::Resolving),
        "Checking out files" => Some(ClonePhase::CheckingOut),
        _ => None,
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CloneProgressEvent {
    pub flow_id: String,
    pub phase: ClonePhase,
    /// Overall percent 0..=100 across all phases using the weights.
    /// `None` for indeterminate phases (counting/enumerating/connecting)
    /// and for the terminal events.
    pub overall_percent: Option<u8>,
    /// Current phase's own percent 0..=100, if known.
    pub phase_percent: Option<u8>,
    pub value: Option<u64>,
    pub total: Option<u64>,
    /// Best-effort throughput parsed from receive lines (`2.42 MiB/s`).
    pub bytes_per_sec_text: Option<String>,
    /// Best-effort total received bytes (`272.10 MiB`).
    pub received_text: Option<String>,
    /// Raw git stderr line — useful for a debug overlay.
    pub raw: String,
    /// Carries the failure reason on `Phase::Failed`.
    pub error: Option<String>,
}

/// Parser port. Returns `None` for lines that aren't a git progress
/// line so the caller can emit them as raw info.
pub(crate) struct ParsedLine<'a> {
    pub(crate) title: &'a str,
    value: Option<u64>,
    total: Option<u64>,
    pub(crate) phase_percent: Option<u8>,
    bytes_per_sec_text: Option<String>,
    received_text: Option<String>,
}

pub(crate) fn parse_progress_line(line: &str) -> Option<ParsedLine<'_>> {
    let title_end = line.rfind(": ")?;
    if title_end == 0 || title_end + 2 >= line.len() {
        return None;
    }
    let title = &line[..title_end];
    let body = line[title_end + 2..].trim();
    if body.is_empty() {
        return None;
    }
    let mut parts = body.split(", ");
    let first = parts.next()?;

    let (value, total, phase_percent) = if let Some(only) = parse_value_only(first) {
        (Some(only), None, None)
    } else if let Some((p, v, t)) = parse_percent_triple(first) {
        (Some(v), Some(t), Some(p))
    } else {
        return None;
    };

    let mut bytes_per_sec_text = None;
    let mut received_text = None;
    // Git's receive line packs throughput inside one comma-delimited chunk
    // separated by " | " (e.g. "4.20 MiB | 2.42 MiB/s"). Inspect every
    // sub-chunk independently.
    for rest in parts {
        for sub in rest.split('|') {
            let r = sub.trim().trim_end_matches('.');
            if r == "done" || r.is_empty() {
                continue;
            }
            if r.ends_with("/s") {
                bytes_per_sec_text = Some(r.to_string());
            } else if r.ends_with("KiB")
                || r.ends_with("MiB")
                || r.ends_with("GiB")
                || r.ends_with("B")
            {
                received_text = Some(r.to_string());
            }
        }
    }

    Some(ParsedLine {
        title,
        value,
        total,
        phase_percent,
        bytes_per_sec_text,
        received_text,
    })
}

fn parse_value_only(s: &str) -> Option<u64> {
    if s.bytes().all(|b| b.is_ascii_digit()) {
        s.parse().ok()
    } else {
        None
    }
}

/// Matches `"14% (159/1133)"` exactly. No regex crate needed.
fn parse_percent_triple(s: &str) -> Option<(u8, u64, u64)> {
    let pct_end = s.find('%')?;
    let pct: u8 = s[..pct_end].trim().parse().ok()?;
    let rest = s[pct_end + 1..].trim_start();
    let rest = rest.strip_prefix('(')?.strip_suffix(')')?;
    let (a, b) = rest.split_once('/')?;
    let value: u64 = a.trim().parse().ok()?;
    let total: u64 = b.trim().parse().ok()?;
    Some((pct, value, total))
}

/// Compute the monotonic overall percent for the current phase. We
/// add the *completed* weights of all earlier phases (so the bar
/// never moves backwards even when git skips a phase, e.g. on a clone
/// of a small repo without compression).
fn overall_percent_for(phase: ClonePhase, phase_percent: u8) -> Option<u8> {
    if phase_index(phase) == u8::MAX {
        return None;
    }
    let mut accumulated: f32 = 0.0;
    let me = phase_index(phase);
    for &p in &[
        ClonePhase::Compressing,
        ClonePhase::Receiving,
        ClonePhase::Resolving,
        ClonePhase::CheckingOut,
    ] {
        if phase_index(p) < me {
            accumulated += phase_weight(p);
        }
    }
    let here = phase_weight(phase) * (phase_percent as f32 / 100.0);
    let pct = ((accumulated + here) * 100.0).min(100.0).round() as u8;
    Some(pct)
}

const EVENT_NAME: &str = "git:clone-progress";

fn emit(app: &AppHandle, evt: &CloneProgressEvent) {
    let _ = app.emit(EVENT_NAME, evt);
}

/// Build the canonical git argv for clone with the streaming-friendly
/// progress flag forced on (git suppresses progress on non-tty by
/// default).
fn build_git_command(
    url: &str,
    target_str: &str,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<(Command, Option<askpass::AskpassSession>)> {
    let mut session = None;
    let mut cmd = git_command();
    if tls_insecure {
        cmd.arg("-c").arg("http.sslVerify=false");
    }
    // Before the subcommand, or git reads it as an argument to clone.
    if ssh_command.is_none() && identity_id.is_some() {
        cmd.arg("-c").arg(crate::git_cli::NO_CREDENTIAL_HELPERS);
    }
    cmd.args(["clone", "--progress"]);
    if crate::git_cli::clone_recursion_allowed() {
        cmd.arg("--recurse-submodules");
    }
    cmd.args(["--", url, target_str])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    crate::ssh_prompt::configure_ssh(&mut cmd, ssh_command, None);
    if ssh_command.is_some() {
        // SshKey identity — skip the credential askpass (no HTTPS prompt path is
        // involved). ssh's own prompts are `configure_ssh`'s.
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    } else if let Some(id) = identity_id {
        let origins = crate::git_cli::authorized_origins(None, &["ls-remote", url], Some(url));
        session = Some(askpass::apply_askpass_env(&mut cmd, id, &origins)?);
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    }
    Ok((cmd, session))
}

#[cfg(test)]
pub(crate) fn test_clone_command(
    url: &str,
    target: &str,
    identity_id: Option<Uuid>,
) -> (Command, Option<askpass::AskpassSession>) {
    build_git_command(url, target, identity_id, None, false).unwrap()
}

/// Run `git clone` with progress streaming. Blocks the calling thread
/// (call from `spawn_blocking`). Returns the canonicalised target path
/// on success.
pub fn run_streaming_clone(
    app: AppHandle,
    flow_id: Uuid,
    url: &str,
    target: &Path,
    identity_id: Option<Uuid>,
    ssh_command: Option<String>,
    tls_insecure: bool,
    registry: Arc<CloneRegistry>,
) -> AppResult<PathBuf> {
    // Pre-flight (mirrors git_cli::clone_repo so callers see consistent
    // errors before we even spawn).
    let created_target = !target.exists();
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            // The default parent is `~/Documents/Gitsktop` (see
            // `config::default_repos_dir`), which doesn't exist on first
            // run — and the user may also pick a not-yet-created folder.
            // Create on demand; surface a clean error if we can't (e.g.
            // permission denied on the grandparent).
            std::fs::create_dir_all(parent).map_err(|e| {
                AppError::InvalidPath(format!(
                    "could not create parent directory {}: {}",
                    parent.display(),
                    e
                ))
            })?;
        }
    }
    if !created_target {
        let is_empty = std::fs::read_dir(target)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            return Err(AppError::InvalidPath(format!(
                "target directory is not empty: {}",
                target.display()
            )));
        }
    }
    let target_str = target.to_string_lossy().into_owned();

    // Initial "connecting" event so the UI can show an indeterminate
    // spinner before any real progress arrives (DNS / TLS / auth can
    // burn 5–10s on a slow link).
    emit(
        &app,
        &CloneProgressEvent {
            flow_id: flow_id.to_string(),
            phase: ClonePhase::Connecting,
            overall_percent: None,
            phase_percent: None,
            value: None,
            total: None,
            bytes_per_sec_text: None,
            received_text: None,
            raw: format!("Connecting to {}…", url),
            error: None,
        },
    );

    // `_askpass` lives to the end of this function, past the child's exit.
    let (mut cmd, _askpass) = build_git_command(
        url,
        &target_str,
        identity_id,
        ssh_command.as_deref(),
        tls_insecure,
    )?;
    let mut child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => AppError::GitMissing,
        _ => AppError::from(e),
    })?;
    // Take stderr ownership so we can read it while the child handle
    // sits in the registry slot for cancel.kill() to reach.
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Git("could not capture git stderr".into()))?;

    let slot: CloneSlot = Arc::new(Mutex::new(Some(child)));
    registry.insert(flow_id, Arc::clone(&slot));

    let read_outcome = read_progress_loop(&app, flow_id, stderr);

    // Reap the child no matter what — and figure out if it exited
    // normally or was cancelled by us.
    let status = {
        let mut guard = slot
            .lock()
            .map_err(|_| AppError::Git("clone slot poisoned".into()))?;
        let mut child = guard
            .take()
            .ok_or_else(|| AppError::Git("clone slot already cleared".into()))?;
        child.wait()?
    };
    registry.remove(&flow_id);

    // Detect cancellation: SIGKILLed children exit with status `signal`,
    // not a clean exit code. On Unix the std impl maps this to no
    // exit code; we treat "no exit code AND non-success" as cancelled.
    let cancelled = !status.success() && status.code().is_none();
    if cancelled {
        if created_target {
            let _ = std::fs::remove_dir_all(target);
        }
        emit(
            &app,
            &CloneProgressEvent {
                flow_id: flow_id.to_string(),
                phase: ClonePhase::Cancelled,
                overall_percent: None,
                phase_percent: None,
                value: None,
                total: None,
                bytes_per_sec_text: None,
                received_text: None,
                raw: "clone cancelled".into(),
                error: None,
            },
        );
        return Err(AppError::Git("clone cancelled".into()));
    }
    if !status.success() {
        // Surface whatever stderr captured before the crash so the
        // existing auth-recovery path can classify it.
        let raw = read_outcome.unwrap_or_default();
        let trimmed = raw.trim();
        let mapped = if let Some((scheme, hint)) = crate::git_cli::classify_git_failure(trimmed) {
            AppError::GitAuth {
                raw: trimmed.to_string(),
                scheme,
                hint,
                operation: "clone".to_string(),
                remote_url: Some(url.to_string()),
            }
        } else {
            AppError::Git(format!("git clone failed: {}", trimmed))
        };
        emit(
            &app,
            &CloneProgressEvent {
                flow_id: flow_id.to_string(),
                phase: ClonePhase::Failed,
                overall_percent: None,
                phase_percent: None,
                value: None,
                total: None,
                bytes_per_sec_text: None,
                received_text: None,
                raw: trimmed.to_string(),
                error: Some(trimmed.to_string()),
            },
        );
        return Err(mapped);
    }

    let canon = std::fs::canonicalize(target)?;
    emit(
        &app,
        &CloneProgressEvent {
            flow_id: flow_id.to_string(),
            phase: ClonePhase::Done,
            overall_percent: Some(100),
            phase_percent: Some(100),
            value: None,
            total: None,
            bytes_per_sec_text: None,
            received_text: None,
            raw: "clone complete".into(),
            error: None,
        },
    );
    Ok(canon)
}

/// Stream stderr byte-by-byte. Splits on `\r` OR `\n` (git emits in-
/// flight progress with `\r`). Returns the accumulated raw text for
/// failure-classification on non-zero exit.
fn read_progress_loop<R: Read>(
    app: &AppHandle,
    flow_id: Uuid,
    mut reader: R,
) -> AppResult<String> {
    let flow_str = flow_id.to_string();
    let mut buf = Vec::<u8>::with_capacity(256);
    let mut byte = [0u8; 1];
    let mut tail_for_error = String::new();
    let mut highest_seen_phase: i32 = -1;
    loop {
        let n = reader.read(&mut byte)?;
        if n == 0 {
            // EOF — emit whatever's in the buffer and exit.
            if !buf.is_empty() {
                let line = String::from_utf8_lossy(&buf).into_owned();
                emit_line(app, &flow_str, &line, &mut highest_seen_phase);
                tail_for_error.push_str(&line);
                tail_for_error.push('\n');
                buf.clear();
            }
            break;
        }
        let b = byte[0];
        match b {
            b'\r' | b'\n' => {
                if !buf.is_empty() {
                    let line = String::from_utf8_lossy(&buf).into_owned();
                    emit_line(app, &flow_str, &line, &mut highest_seen_phase);
                    // Keep a rolling tail so we can classify the final
                    // failure if exit code != 0.
                    if tail_for_error.len() > 4096 {
                        let cut = tail_for_error.len() - 2048;
                        tail_for_error = tail_for_error[cut..].to_string();
                    }
                    tail_for_error.push_str(&line);
                    tail_for_error.push('\n');
                    buf.clear();
                }
            }
            _ => buf.push(b),
        }
    }
    Ok(tail_for_error)
}

fn emit_line(app: &AppHandle, flow_str: &str, line: &str, highest_seen_phase: &mut i32) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Some(parsed) = parse_progress_line(trimmed) else {
        // Non-progress line (e.g. `Cloning into 'foo'…`) — keep it in the
        // tail for error classification but don't broadcast it as a
        // structured event. Future debug overlay could surface these.
        return;
    };
    let Some(phase) = title_to_phase(parsed.title) else {
        return;
    };
    let pidx = phase_index(phase) as i32;
    if pidx != i32::MAX as i32 && pidx > *highest_seen_phase {
        *highest_seen_phase = pidx;
    }
    let overall = parsed
        .phase_percent
        .and_then(|p| overall_percent_for(phase, p));
    let evt = CloneProgressEvent {
        flow_id: flow_str.to_string(),
        phase,
        overall_percent: overall,
        phase_percent: parsed.phase_percent,
        value: parsed.value,
        total: parsed.total,
        bytes_per_sec_text: parsed.bytes_per_sec_text,
        received_text: parsed.received_text,
        raw: trimmed.to_string(),
        error: None,
    };
    emit(app, &evt);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_counting_objects() {
        let p = parse_progress_line("remote: Counting objects: 123").unwrap();
        assert_eq!(p.title, "remote: Counting objects");
        assert_eq!(p.value, Some(123));
        assert_eq!(p.total, None);
        assert_eq!(p.phase_percent, None);
    }

    #[test]
    fn parses_percent_triple() {
        let p = parse_progress_line(
            "Receiving objects:  62% (12431/20118), 4.20 MiB | 2.42 MiB/s",
        )
        .unwrap();
        assert_eq!(p.title, "Receiving objects");
        assert_eq!(p.value, Some(12431));
        assert_eq!(p.total, Some(20118));
        assert_eq!(p.phase_percent, Some(62));
        assert_eq!(p.bytes_per_sec_text.as_deref(), Some("2.42 MiB/s"));
        assert_eq!(p.received_text.as_deref(), Some("4.20 MiB"));
    }

    #[test]
    fn parses_done() {
        let p = parse_progress_line("Checking out files: 100% (728/728), done.").unwrap();
        assert_eq!(p.phase_percent, Some(100));
    }

    #[test]
    fn overall_percent_is_monotonic() {
        // Resolving at 50% comes after Compressing+Receiving complete.
        let pct = overall_percent_for(ClonePhase::Resolving, 50).unwrap();
        // 0.10 (compress) + 0.60 (receive) + 0.05 (half of resolving) = 0.75
        assert_eq!(pct, 75);
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse_progress_line("Cloning into 'foo'…").is_none());
        assert!(parse_progress_line("").is_none());
        assert!(parse_progress_line(": no title").is_none());
    }
}
