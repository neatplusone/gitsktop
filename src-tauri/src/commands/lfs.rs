//! Git LFS commands. See `crate::lfs`.

use super::repo::{check_repo_path_alive, run_blocking};
use crate::config;
use crate::error::AppResult;
use crate::lfs;
use std::path::PathBuf;

#[tauri::command]
pub async fn lfs_status(path: PathBuf) -> AppResult<lfs::LfsStatus> {
    run_blocking(move || {
        check_repo_path_alive(&path)?;
        lfs::status(&path)
    })
    .await
}

/// Only ever `--local`. Writes this repository's config and hooks.
#[tauri::command]
pub async fn lfs_install_local(path: PathBuf) -> AppResult<()> {
    run_blocking(move || {
        check_repo_path_alive(&path)?;
        config::append_audit(&format!("lfs.install_local.begin {}", path.display()))?;
        lfs::install_local(&path)?;
        let _ = config::append_audit(&format!("lfs.install_local {}", path.display()));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn lfs_track_preview(path: PathBuf, files: Vec<String>) -> AppResult<lfs::LfsTrackPreview> {
    run_blocking(move || {
        check_repo_path_alive(&path)?;
        lfs::track_preview(&path, &files)
    })
    .await
}

#[tauri::command]
pub async fn lfs_track_files(
    path: PathBuf,
    files: Vec<String>,
    confirmed_unstaged: bool,
) -> AppResult<()> {
    run_blocking(move || {
        check_repo_path_alive(&path)?;
        config::append_audit(&format!(
            "lfs.track.begin {} files={} confirmed_unstaged={confirmed_unstaged}",
            path.display(),
            files.join(",")
        ))?;
        lfs::track_files(&path, &files, confirmed_unstaged)?;
        let _ = config::append_audit(&format!("lfs.track {}", path.display()));
        Ok(())
    })
    .await
}
