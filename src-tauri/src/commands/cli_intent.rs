//! Hand-off from `gitsktop open` / `gitsktop clone` to the running frontend.
//!
//! The queue is the source of truth and the `cli-intent` event only says "look
//! at the queue". The frontend attaches its listener, then drains, so an intent
//! arriving before the listener exists, or during onboarding (the consumer isn't
//! mounted yet), waits instead of being lost, and can't be handled twice.

use crate::cli::{self, CliIntent};
use crate::config;
use crate::error::AppResult;
use crate::git_cli;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

pub struct PendingCliIntents(pub Mutex<Vec<CliIntent>>);

fn audit(intent: &CliIntent) {
    // Best-effort: a log failure must not swallow what the user asked for.
    let _ = config::append_audit(&match intent {
        CliIntent::Open { path } => format!("cli.open_intent {}", path.display()),
        CliIntent::Clone { url } => {
            format!("cli.clone_intent {}", git_cli::strip_url_credentials(url))
        }
    });
}

/// The intent this process itself was launched with.
pub fn startup_intents() -> Vec<CliIntent> {
    let argv: Vec<String> = std::env::args().collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    match cli::parse_gui_intent(&argv, &cwd) {
        Ok(Some(intent)) => {
            audit(&intent);
            vec![intent]
        }
        // main.rs already exited on an invalid one.
        _ => Vec::new(),
    }
}

/// The other process validated before handing off, so a failure here means
/// something else sent us this argv. Log it and ignore it.
pub fn receive_from_second_instance(app: &AppHandle, argv: &[String], cwd: &str) {
    match cli::parse_gui_intent(argv, Path::new(cwd)) {
        Ok(Some(intent)) => {
            audit(&intent);
            if let Some(pending) = app.try_state::<PendingCliIntents>() {
                if let Ok(mut queue) = pending.0.lock() {
                    queue.push(intent);
                }
            }
            let _ = app.emit("cli-intent", ());
        }
        Ok(None) => {}
        Err(e) => {
            let _ = config::append_audit(&format!("cli.intent_refused {e}"));
        }
    }
}

#[tauri::command]
pub fn take_pending_cli_intents(state: State<'_, PendingCliIntents>) -> Vec<CliIntent> {
    state
        .0
        .lock()
        .map(|mut queue| std::mem::take(&mut *queue))
        .unwrap_or_default()
}

/// The canonical root of the repository holding `path`, or an error when it
/// isn't in one (or git won't touch it). Read-only; the frontend then falls back
/// to prefilling the path as given, and Add Local explains what's wrong.
#[tauri::command]
pub fn resolve_repo_toplevel(path: PathBuf) -> AppResult<PathBuf> {
    let top = git_cli::run_git_str(&path, &["rev-parse", "--show-toplevel"])?;
    Ok(std::fs::canonicalize(top.trim_end_matches(['\n', '\r']))?)
}
