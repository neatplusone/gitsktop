//! Small window-level commands: quitting for real, notifications, recent repos.

use crate::config::{self, ConfigState, RecentRepo};
use crate::error::{AppError, AppResult};
use chrono::Utc;
use std::path::PathBuf;
use tauri::{AppHandle, State};
use uuid::Uuid;

/// File → Exit. `window.close()` isn't enough once "hide on close" is on: it would
/// only hide, leaving no way to end the process from the app.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    let _ = config::append_audit("app.quit");
    app.exit(0);
}

/// Called from Rust so there's no JS plugin API and no capability grant to go
/// missing. A failure comes back as an error for the caller to show.
#[tauri::command]
pub fn show_notification(app: AppHandle, title: String, body: String) -> AppResult<()> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| AppError::Config(format!("Couldn't show a notification: {e}")))
}

const MAX_RECENT: usize = 20;

/// Most recent first, one entry per workspace membership, because reopening a row
/// also chooses the identity it's used under.
fn record_recent(list: &mut Vec<RecentRepo>, workspace_id: Uuid, path: PathBuf, opened_at: String) {
    list.retain(|r| !(r.workspace_id == workspace_id && r.path == path));
    list.insert(
        0,
        RecentRepo {
            workspace_id,
            path,
            opened_at,
        },
    );
    list.truncate(MAX_RECENT);
}

/// Writes only `recent_repos`: the workspace's own repository order is what the user
/// arranged, and being opened must never change it.
#[tauri::command]
pub fn note_repo_opened(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
) -> AppResult<Vec<RecentRepo>> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    config::commit_or_rollback(
        &mut guard,
        |cfg| {
            if !cfg
                .workspaces
                .iter()
                .any(|w| w.id == workspace_id && w.repositories.iter().any(|r| r.path == path))
            {
                return Ok(cfg.recent_repos.clone());
            }
            if cfg
                .recent_repos
                .first()
                .is_some_and(|r| r.workspace_id == workspace_id && r.path == path)
            {
                // Already on top, as on every launch. Not worth a config write.
                return Ok(cfg.recent_repos.clone());
            }
            record_recent(
                &mut cfg.recent_repos,
                workspace_id,
                path.clone(),
                Utc::now().to_rfc3339(),
            );
            config::append_audit(&format!("repo.opened {}", path.display()))?;
            Ok(cfg.recent_repos.clone())
        },
        config::save,
    )
}

#[tauri::command]
pub fn list_recent_repos(state: State<'_, ConfigState>) -> AppResult<Vec<RecentRepo>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.recent_repos.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> PathBuf {
        PathBuf::from(s)
    }

    #[test]
    fn newest_first_and_no_duplicates() {
        let ws = Uuid::new_v4();
        let mut l = vec![];
        record_recent(&mut l, ws, p("/a"), "1".into());
        record_recent(&mut l, ws, p("/b"), "2".into());
        record_recent(&mut l, ws, p("/a"), "3".into());
        assert_eq!(l.len(), 2);
        assert_eq!(l[0].path, p("/a"));
        assert_eq!(l[0].opened_at, "3");
    }

    #[test]
    fn the_same_path_in_two_workspaces_is_two_entries() {
        let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
        let mut l = vec![];
        record_recent(&mut l, a, p("/r"), "1".into());
        record_recent(&mut l, b, p("/r"), "2".into());
        assert_eq!(l.len(), 2);
    }

    #[test]
    fn capped() {
        let ws = Uuid::new_v4();
        let mut l = vec![];
        for i in 0..50 {
            record_recent(&mut l, ws, p(&format!("/{i}")), i.to_string());
        }
        assert_eq!(l.len(), MAX_RECENT);
        assert_eq!(l[0].path, p("/49"));
    }

    #[test]
    fn an_old_config_without_the_field_still_loads() {
        let json = serde_json::to_value(config::Config::default()).unwrap();
        let mut obj = json.as_object().unwrap().clone();
        obj.remove("recent_repos");
        let cfg: config::Config = serde_json::from_value(obj.into()).unwrap();
        assert!(cfg.recent_repos.is_empty());
    }

    #[test]
    fn old_preferences_get_the_shell_defaults() {
        let p: config::Preferences = serde_json::from_str("{}").unwrap();
        assert_eq!(p.zoom_level, 1.0);
        assert!(!p.notifications_enabled, "notifications are opt-in");
        assert!(!p.hide_on_close);
        assert!(!p.prefer_absolute_dates);
        assert!(p.update_check_automatically);
    }
}
