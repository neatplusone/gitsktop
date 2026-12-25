//! Tauri commands for the workspace layout export / import. The logic lives
//! in `crate::layout`; this is file I/O, locking and the audit log.

use crate::config::{self, ConfigState};
use crate::error::{AppError, AppResult};
use crate::git_cli;
use crate::layout::{self, ImportPlan, ImportReport};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::State;
use uuid::Uuid;

/// A layout file is a few KB of JSON plus logos (each capped at 512 KB).
/// Anything far beyond that is not one, and is refused before parsing.
const MAX_LAYOUT_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct ExportSummary {
    pub workspaces: usize,
    pub checkouts: usize,
    pub identities: usize,
}

/// Write the layout of `workspace_ids` (every workspace when empty) to
/// `dest`. Remote URLs are read from each checkout when `include_remotes`;
/// a checkout that cannot be read just exports without them.
#[tauri::command]
pub async fn export_layout(
    state: State<'_, ConfigState>,
    workspace_ids: Vec<Uuid>,
    include_remotes: bool,
    dest: PathBuf,
) -> AppResult<ExportSummary> {
    let cfg = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?
        .clone();
    let summary = tauri::async_runtime::spawn_blocking(move || -> AppResult<ExportSummary> {
        let file = layout::build_export(&cfg, &workspace_ids, |p| {
            if include_remotes {
                git_cli::list_remotes(p).unwrap_or_default()
            } else {
                Vec::new()
            }
        });
        let json = serde_json::to_vec_pretty(&file)?;
        // Same `.tmp` + rename as config.json: a crash mid-write must not
        // leave a truncated file where the user's backup was.
        let tmp = dest.with_extension("json.tmp");
        std::fs::write(&tmp, json)?;
        std::fs::rename(&tmp, &dest)?;
        config::append_audit(&format!(
            "layout.export {} (workspaces={} checkouts={} remotes={})",
            dest.display(),
            file.workspaces.len(),
            file.checkouts.len(),
            include_remotes
        ))?;
        Ok(ExportSummary {
            workspaces: file.workspaces.len(),
            checkouts: file.checkouts.len(),
            identities: file.identities.len(),
        })
    })
    .await
    .map_err(|e| AppError::Config(format!("export task failed: {e}")))??;
    Ok(summary)
}

fn read_layout(file: &Path) -> AppResult<layout::LayoutFile> {
    let len = std::fs::metadata(file)?.len();
    if len > MAX_LAYOUT_BYTES {
        return Err(AppError::InvalidPath(format!(
            "{} is {} MB — too large to be a layout file",
            file.display(),
            len / (1024 * 1024)
        )));
    }
    let bytes = std::fs::read(file)?;
    layout::parse_layout(&bytes).map_err(AppError::Config)
}

/// What importing `file` under `root` would do. Read-only.
#[tauri::command]
pub fn plan_layout_import(
    state: State<'_, ConfigState>,
    file: PathBuf,
    root: PathBuf,
) -> AppResult<ImportPlan> {
    let parsed = read_layout(&file)?;
    let cfg = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?
        .clone();
    Ok(layout::plan_import(&cfg, &parsed, &root))
}

/// Link the layout into the config. The frontend has already cloned what was
/// missing; `cloned_keys` names those checkouts, so their extra remotes and
/// push URLs — which a clone cannot know — are restored here. Checkouts that
/// existed before the import keep their remotes exactly as they are.
#[tauri::command]
pub fn apply_layout_import(
    state: State<'_, ConfigState>,
    file: PathBuf,
    root: PathBuf,
    cloned_keys: Vec<String>,
) -> AppResult<ImportReport> {
    let parsed = read_layout(&file)?;
    let mut remote_notes = Vec::new();
    for c in parsed.checkouts.iter().filter(|c| cloned_keys.contains(&c.key)) {
        let mut target = root.clone();
        for seg in c.path.split('/').filter(|s| !s.is_empty()) {
            target.push(seg);
        }
        if target.join(".git").exists() {
            for note in layout::restore_remotes(&target, c) {
                remote_notes.push(format!("{} — {note}", target.display()));
            }
        }
    }
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let snapshot = guard.clone();
    let mut report = layout::apply_import(&mut guard, &parsed, &root);
    config::save_or_restore(&mut guard, snapshot)?;
    config::append_audit(&format!(
        "layout.import {} root={} (created={} merged={} linked={} skipped={})",
        file.display(),
        root.display(),
        report.workspaces_created,
        report.workspaces_merged,
        report.repos_linked,
        report.skipped.len()
    ))?;
    report.skipped.extend(remote_notes);
    Ok(report)
}
