//! Which repositories may run their git hooks. See `crate::exec_policy`.

use super::repo::{check_repo_path_alive, run_blocking};
use crate::config::{self, ConfigState};
use crate::error::{AppError, AppResult};
use crate::exec_policy::{self, RepoHooksStatus};
use std::path::PathBuf;
use tauri::State;

fn save_allows(
    state: &State<'_, ConfigState>,
    f: impl FnOnce(&mut Vec<exec_policy::HookAllow>),
    audit: &str,
) -> AppResult<()> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    config::commit_or_rollback(
        &mut guard,
        |cfg| {
            f(&mut cfg.hook_allows);
            config::append_audit(audit)
        },
        config::save,
    )?;
    exec_policy::sync_from_config(&guard);
    Ok(())
}

#[tauri::command]
pub async fn repo_hooks_status(path: PathBuf) -> AppResult<RepoHooksStatus> {
    run_blocking(move || {
        check_repo_path_alive(&path)?;
        exec_policy::status(&path)
    })
    .await
}

/// Allow this repository's hooks as they are now: `fingerprint` is the one the
/// user was shown, and a repository that changed since is refused.
#[tauri::command]
pub fn allow_repo_hooks(
    state: State<'_, ConfigState>,
    path: PathBuf,
    fingerprint: String,
) -> AppResult<RepoHooksStatus> {
    check_repo_path_alive(&path)?;
    let allow = exec_policy::prepare_allow(&path, &fingerprint)?;
    let audit = format!(
        "hooks.allow {} fingerprint={}",
        allow.path.display(),
        allow.fingerprint
    );
    save_allows(
        &state,
        |allows| {
            allows.retain(|a| a.path != allow.path);
            allows.push(allow);
        },
        &audit,
    )?;
    exec_policy::status(&path)
}

#[tauri::command]
pub fn revoke_repo_hooks(state: State<'_, ConfigState>, path: PathBuf) -> AppResult<RepoHooksStatus> {
    let key = exec_policy::canonical_key(&path);
    let audit = format!("hooks.revoke {}", key.display());
    save_allows(&state, |allows| allows.retain(|a| a.path != key), &audit)?;
    exec_policy::status(&path)
}

/// The text of a hook (or `core.fsmonitor`), for reading before deciding.
#[tauri::command]
pub async fn read_repo_hook(path: PathBuf, name: String) -> AppResult<String> {
    run_blocking(move || exec_policy::read_hook(&path, &name)).await
}
