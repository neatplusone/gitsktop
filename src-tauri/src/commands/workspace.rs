use crate::config::{self, Config, ConfigState, Workspace, WorkspaceRepo, WorkspaceSettings};
use crate::error::{AppError, AppResult};
use crate::git_cli;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::State;
use uuid::Uuid;

fn with_config<F, T>(state: &State<'_, ConfigState>, f: F) -> AppResult<T>
where
    F: FnOnce(&mut Config) -> AppResult<T>,
{
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    config::commit_or_rollback(&mut guard, f, config::save)
}

#[tauri::command]
pub fn list_workspaces(state: State<'_, ConfigState>) -> AppResult<Vec<Workspace>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.workspaces.clone())
}

#[tauri::command]
pub fn get_active_workspace_id(state: State<'_, ConfigState>) -> AppResult<Option<Uuid>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.active_workspace_id)
}

#[tauri::command]
pub fn set_active_workspace(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let exists = cfg.workspaces.iter().any(|w| w.id == workspace_id);
        if !exists {
            return Err(AppError::WorkspaceNotFound(workspace_id.to_string()));
        }
        cfg.active_workspace_id = Some(workspace_id);
        Ok(())
    })
}

#[tauri::command]
pub fn create_workspace(
    state: State<'_, ConfigState>,
    name: String,
    color: String,
) -> AppResult<Workspace> {
    with_config(&state, |cfg| {
        // New workspaces get a folder named after them; existing ones keep
        // the flat layout until the user opts in. Nothing is created on disk
        // here — the first clone into it does that.
        let folder = config::folder_from_workspace_name(&name);
        let ws = Workspace {
            id: Uuid::new_v4(),
            name,
            color,
            logo: None,
            default_identity_id: None,
            repositories: Vec::new(),
            settings: WorkspaceSettings::default(),
            created_at: Utc::now(),
            folder,
        };
        cfg.workspaces.push(ws.clone());
        if cfg.active_workspace_id.is_none() {
            cfg.active_workspace_id = Some(ws.id);
        }
        config::append_audit(&format!("workspace.create {} {}", ws.id, ws.name))?;
        Ok(ws)
    })
}

#[tauri::command]
pub fn delete_workspace(state: State<'_, ConfigState>, id: Uuid) -> AppResult<()> {
    with_config(&state, |cfg| {
        let len_before = cfg.workspaces.len();
        cfg.workspaces.retain(|w| w.id != id);
        if cfg.workspaces.len() == len_before {
            return Err(AppError::WorkspaceNotFound(id.to_string()));
        }
        if cfg.active_workspace_id == Some(id) {
            cfg.active_workspace_id = cfg.workspaces.first().map(|w| w.id);
        }
        config::append_audit(&format!("workspace.delete {}", id))?;
        Ok(())
    })
}

#[tauri::command]
pub fn rename_workspace(
    state: State<'_, ConfigState>,
    id: Uuid,
    name: String,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        ws.name = name;
        Ok(())
    })
}

/// Set (or clear, with `None` or an empty string) this workspace's branch-name
/// template. Stored verbatim; the placeholders resolve in the UI, where the
/// typed name and the workspace's identity actually live.
#[tauri::command]
pub fn set_workspace_branch_template(
    state: State<'_, ConfigState>,
    id: Uuid,
    template: Option<String>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        let next = template
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        config::append_audit(&format!(
            "workspace.branch_template {} {}",
            id,
            next.as_deref().unwrap_or("<cleared>")
        ))?;
        ws.settings.branch_name_template = next;
        Ok(())
    })
}

/// The commit message template and the sign-off toggle. The template's text stays
/// out of the audit log: it's the user's prose, not an action.
#[tauri::command]
pub fn set_workspace_commit_settings(
    state: State<'_, ConfigState>,
    id: Uuid,
    template: Option<String>,
    sign_off: bool,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        let next = template
            .map(|t| t.trim_end().to_string())
            .filter(|t| !t.trim().is_empty());
        config::append_audit(&format!(
            "workspace.commit_settings {} template={} sign_off={}",
            id,
            next.is_some(),
            sign_off
        ))?;
        ws.settings.default_commit_template = next;
        ws.settings.sign_off = sign_off;
        Ok(())
    })
}

#[tauri::command]
pub fn recolor_workspace(
    state: State<'_, ConfigState>,
    id: Uuid,
    color: String,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        ws.color = color;
        Ok(())
    })
}

/// Reorder workspaces by accepting a full permutation of the current IDs.
/// Validates that the payload is exactly the existing set — same length,
/// same membership, no duplicates — then rewrites `cfg.workspaces` in the
/// requested order. The `Vec<Workspace>` IS the source of truth for order;
/// no separate index field.
#[tauri::command]
pub fn reorder_workspaces(
    state: State<'_, ConfigState>,
    ordered_ids: Vec<Uuid>,
) -> AppResult<Vec<Workspace>> {
    with_config(&state, |cfg| {
        if ordered_ids.len() != cfg.workspaces.len() {
            return Err(AppError::Config(
                "reorder_workspaces: id count mismatch".into(),
            ));
        }
        let mut by_id: HashMap<Uuid, Workspace> =
            cfg.workspaces.drain(..).map(|w| (w.id, w)).collect();
        let mut next: Vec<Workspace> = Vec::with_capacity(ordered_ids.len());
        for id in &ordered_ids {
            let ws = by_id
                .remove(id)
                .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
            next.push(ws);
        }
        if !by_id.is_empty() {
            // Payload didn't cover every existing workspace. Restore the
            // original state (preserving the ones we did pick, plus the
            // leftovers) and bail rather than silently dropping anything.
            cfg.workspaces = next;
            cfg.workspaces.extend(by_id.into_values());
            return Err(AppError::Config(
                "reorder_workspaces: missing ids in payload".into(),
            ));
        }
        cfg.workspaces = next;
        config::append_audit(&format!(
            "workspace.reorder {} items",
            ordered_ids.len()
        ))?;
        Ok(cfg.workspaces.clone())
    })
}

/// Put a workspace's repositories in the given order. Everything is validated
/// before anything moves: `with_config` skips the save on `Err` but keeps
/// in-memory changes, so a late failure would leave the live config altered.
fn apply_repo_order(ws: &mut Workspace, ordered_paths: &[PathBuf]) -> AppResult<()> {
    let mut by_path: HashMap<&Path, usize> = ws
        .repositories
        .iter()
        .enumerate()
        .map(|(i, r)| (r.path.as_path(), i))
        .collect();
    // Against the entries, not the map: if a path is ever stored twice, a
    // payload naming it once must not pass and drop the other entry.
    if ordered_paths.len() != ws.repositories.len() {
        return Err(AppError::Config(
            "reorder_workspace_repos: path count mismatch".into(),
        ));
    }
    let mut order = Vec::with_capacity(ordered_paths.len());
    for path in ordered_paths {
        // `remove` so a duplicate fails here rather than dropping another repo.
        let idx = by_path.remove(path.as_path()).ok_or_else(|| {
            AppError::Config(format!(
                "reorder_workspace_repos: {} is not in this workspace",
                path.display()
            ))
        })?;
        order.push(idx);
    }
    let mut slots: Vec<Option<WorkspaceRepo>> =
        ws.repositories.drain(..).map(Some).collect();
    ws.repositories = order.into_iter().filter_map(|i| slots[i].take()).collect();
    Ok(())
}

/// Reorder one workspace's repositories by accepting a full permutation of its
/// paths. Like `reorder_workspaces`, the `Vec` position IS the order, so old
/// configs need nothing, and a checkout in two workspaces can sit differently
/// in each.
#[tauri::command]
pub fn reorder_workspace_repos(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    ordered_paths: Vec<PathBuf>,
) -> AppResult<Vec<Workspace>> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        apply_repo_order(ws, &ordered_paths)?;
        config::append_audit(&format!(
            "workspace.reorder_repos {} {} items",
            workspace_id,
            ordered_paths.len()
        ))?;
        Ok(cfg.workspaces.clone())
    })
}

/// Cap on the data-URL persisted in `config.json`. The frontend
/// downscales to ≤256px on the longest edge before calling this, so a
/// real workspace logo lands well under this — the cap exists so a
/// downscale bug or a non-downscalable format (giant SVG) can't bloat
/// the config file. 512 KB of base64 ≈ 384 KB of raw image, plenty for
/// a 256×256 PNG.
const MAX_LOGO_DATA_URL_BYTES: usize = 512 * 1024;

#[tauri::command]
pub fn set_workspace_logo(
    state: State<'_, ConfigState>,
    id: Uuid,
    logo: Option<String>,
) -> AppResult<()> {
    if let Some(s) = logo.as_ref() {
        if s.len() > MAX_LOGO_DATA_URL_BYTES {
            return Err(AppError::InvalidPath(format!(
                "logo is {} bytes after downscale — must be under {} bytes",
                s.len(),
                MAX_LOGO_DATA_URL_BYTES
            )));
        }
    }
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        let set = logo.is_some();
        ws.logo = logo;
        config::append_audit(&format!(
            "workspace.logo {} {}",
            id,
            if set { "set" } else { "cleared" }
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn add_repo_to_workspace(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    identity_override_id: Option<Uuid>,
) -> AppResult<Workspace> {
    config::validate_repo_path(&path)?;
    let canon = std::fs::canonicalize(&path)?;
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        if ws.repositories.iter().any(|r| r.path == canon) {
            return Ok(ws.clone());
        }
        ws.repositories.push(WorkspaceRepo {
            path: canon.clone(),
            identity_override_id,
            remote_identity_overrides: Default::default(),
            settings: Default::default(),
            excluded_paths: Vec::new(),
            pinned: false,
            display_alias: None,
            external_editor: None,
        });
        config::append_audit(&format!(
            "workspace.add_repo {} {}",
            workspace_id,
            canon.display()
        ))?;
        Ok(ws.clone())
    })
}

/// Repoint every workspace entry that referenced `old_path` to the
/// canonicalized `new_path`. Used by `MissingRepoBanner`'s Locate… flow
/// when the user has moved a repo on disk. Preserves the multi-workspace-
/// membership invariant: if the same repo lives in multiple workspaces,
/// all of them get repointed together so a single relocate fixes the
/// repo everywhere it was added.
#[tauri::command]
pub fn relocate_repo(
    state: State<'_, ConfigState>,
    old_path: PathBuf,
    new_path: PathBuf,
) -> AppResult<String> {
    config::validate_repo_path(&new_path)?;
    let new_canon = std::fs::canonicalize(&new_path)?;
    with_config(&state, |cfg| {
        let hit = config::repoint_repo(cfg, &old_path, &new_canon);
        if hit == 0 {
            return Err(AppError::RepoNotFound(old_path.display().to_string()));
        }
        config::append_audit(&format!(
            "repo.relocate {} -> {} (workspaces={})",
            old_path.display(),
            new_canon.display(),
            hit
        ))?;
        Ok(new_canon.display().to_string())
    })
}

/// Set (or clear, with `None` / blank) the workspace's folder. Only the
/// setting changes: nothing is created, moved or deleted on disk.
#[tauri::command]
pub fn set_workspace_folder(
    state: State<'_, ConfigState>,
    id: Uuid,
    folder: Option<String>,
) -> AppResult<()> {
    let next = match folder.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(raw) => Some(config::normalize_workspace_folder(raw).map_err(AppError::InvalidPath)?),
    };
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))?;
        config::append_audit(&format!(
            "workspace.folder {} {}",
            id,
            next.as_deref().unwrap_or("<cleared>")
        ))?;
        ws.folder = next;
        Ok(())
    })
}

fn workspace_dir_for(cfg: &Config, workspace_id: Uuid) -> AppResult<Option<PathBuf>> {
    let ws = cfg
        .workspaces
        .iter()
        .find(|w| w.id == workspace_id)
        .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
    Ok(config::workspace_dir(cfg, ws))
}

/// What "Move into workspace folder" would do for `path`, and whether it may.
/// Read-only; the dialog shows this before the user commits.
#[tauri::command]
pub fn preflight_repo_move(
    state: State<'_, ConfigState>,
    path: PathBuf,
    workspace_id: Uuid,
) -> AppResult<crate::repo_move::MovePlan> {
    let cfg = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?
        .clone();
    let dest_parent = workspace_dir_for(&cfg, workspace_id)?;
    Ok(crate::repo_move::plan_move(&cfg, &path, dest_parent.as_deref()))
}

/// Move a checkout into the workspace's folder and repoint every workspace
/// entry that lists it. Re-plans under the config lock, so a check the
/// preflight passed cannot have gone stale by the time the rename runs.
#[tauri::command]
pub fn move_repo_to_workspace_folder(
    state: State<'_, ConfigState>,
    path: PathBuf,
    workspace_id: Uuid,
) -> AppResult<String> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let dest_parent = workspace_dir_for(&guard, workspace_id)?.ok_or_else(|| {
        AppError::Config("This workspace has no folder. Set one in its settings first.".into())
    })?;
    let moved = crate::repo_move::execute_move(&mut guard, &path, &dest_parent, config::save)?;
    Ok(moved.display().to_string())
}

#[tauri::command]
pub fn remove_repo_from_workspace(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let len_before = ws.repositories.len();
        ws.repositories.retain(|r| r.path != path);
        if ws.repositories.len() == len_before {
            return Err(AppError::RepoNotFound(path.display().to_string()));
        }
        config::append_audit(&format!(
            "workspace.remove_repo {} {}",
            workspace_id,
            path.display()
        ))?;
        Ok(())
    })
}

/// Blank clears the override, so one affordance sets and removes it.
fn normalize_external_editor(command: Option<String>) -> Option<String> {
    command
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
}

/// Per-checkout override of the external editor. Only a click in Repository
/// settings reaches this; see the field's doc comment for why that matters.
#[tauri::command]
pub fn set_repo_external_editor(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    command: Option<String>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        repo.external_editor = normalize_external_editor(command);
        config::append_audit(&format!(
            "workspace.set_repo_external_editor {} {} command={}",
            workspace_id,
            path.display(),
            repo.external_editor.as_deref().unwrap_or("<inherit>")
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn set_repo_alias(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    alias: Option<String>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        // Blank input clears the alias — one affordance for set + remove.
        repo.display_alias = alias
            .map(|a| a.trim().to_string())
            .filter(|a| !a.is_empty());
        config::append_audit(&format!(
            "workspace.set_repo_alias {} {} alias={}",
            workspace_id,
            path.display(),
            repo.display_alias.as_deref().unwrap_or("<cleared>")
        ))?;
        Ok(())
    })
}

/// Pin or unpin a repo within one workspace. Pinned repos sort to the top
/// of the sidebar list; ordering is presentation only and never affects
/// identity resolution.
#[tauri::command]
pub fn set_repo_pinned(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    pinned: bool,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        repo.pinned = pinned;
        config::append_audit(&format!(
            "workspace.set_repo_pinned {} {} pinned={}",
            workspace_id,
            path.display(),
            pinned
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn set_repo_excluded_paths(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    excluded_paths: Vec<String>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        // dedupe + drop empties
        let mut set: Vec<String> = Vec::new();
        for p in excluded_paths {
            let t = p.trim().to_string();
            if !t.is_empty() && !set.contains(&t) {
                set.push(t);
            }
        }
        repo.excluded_paths = set;
        config::append_audit(&format!(
            "repo.set_excluded_paths {} (count={})",
            path.display(),
            repo.excluded_paths.len()
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn set_repo_identity_override(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    identity_id: Option<Uuid>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        repo.identity_override_id = identity_id;
        config::append_audit(&format!(
            "repo.set_identity_override {} {}",
            path.display(),
            identity_id
                .map(|i| i.to_string())
                .unwrap_or_else(|| "<none>".into())
        ))?;
        Ok(())
    })
}

/// Assign (or clear, when `identity_id` is None) the identity used for ops
/// targeting a specific remote of a repo. Keyed by remote name in the repo's
/// `remote_identity_overrides` map.
#[tauri::command]
pub fn set_remote_identity_override(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    path: PathBuf,
    remote_name: String,
    identity_id: Option<Uuid>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        let repo = ws
            .repositories
            .iter_mut()
            .find(|r| r.path == path)
            .ok_or_else(|| AppError::RepoNotFound(path.display().to_string()))?;
        match identity_id {
            Some(id) => {
                repo.remote_identity_overrides.insert(remote_name.clone(), id);
            }
            None => {
                repo.remote_identity_overrides.remove(&remote_name);
            }
        }
        config::append_audit(&format!(
            "repo.set_remote_identity_override {} remote={} {}",
            path.display(),
            remote_name,
            identity_id
                .map(|i| i.to_string())
                .unwrap_or_else(|| "<none>".into())
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn set_workspace_default_identity(
    state: State<'_, ConfigState>,
    workspace_id: Uuid,
    identity_id: Option<Uuid>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let ws = cfg
            .workspaces
            .iter_mut()
            .find(|w| w.id == workspace_id)
            .ok_or_else(|| AppError::WorkspaceNotFound(workspace_id.to_string()))?;
        ws.default_identity_id = identity_id;
        config::append_audit(&format!(
            "workspace.set_default_identity {} {}",
            workspace_id,
            identity_id
                .map(|i| i.to_string())
                .unwrap_or_else(|| "<none>".into())
        ))?;
        Ok(())
    })
}

#[tauri::command]
pub fn move_repos_between_workspaces(
    state: State<'_, ConfigState>,
    from_workspace_id: Uuid,
    to_workspace_id: Uuid,
    paths: Vec<PathBuf>,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        if from_workspace_id == to_workspace_id {
            return Ok(());
        }
        reassign_repos(
            &mut cfg.workspaces,
            from_workspace_id,
            to_workspace_id,
            &paths,
        )?;
        for path in &paths {
            config::append_audit(&format!(
                "workspace.move_repo {} {} -> {}",
                path.display(),
                from_workspace_id,
                to_workspace_id
            ))?;
        }
        Ok(())
    })
}

/// Hand `paths` from one workspace to another, in the order given. Refuses
/// before touching anything if either workspace or any path is unknown.
fn reassign_repos(
    workspaces: &mut [Workspace],
    from: Uuid,
    to: Uuid,
    paths: &[PathBuf],
) -> AppResult<()> {
    let index_of = |id: Uuid| {
        workspaces
            .iter()
            .position(|w| w.id == id)
            .ok_or_else(|| AppError::WorkspaceNotFound(id.to_string()))
    };
    let (from_idx, to_idx) = (index_of(from)?, index_of(to)?);
    if let Some(missing) = paths
        .iter()
        .find(|p| !workspaces[from_idx].repositories.iter().any(|r| &r.path == *p))
    {
        return Err(AppError::RepoNotFound(missing.display().to_string()));
    }
    for path in paths {
        let source = &mut workspaces[from_idx].repositories;
        // Absent only when the same path was listed twice.
        let Some(pos) = source.iter().position(|r| &r.path == path) else {
            continue;
        };
        let moved = source.remove(pos);
        // Already listed there: the destination's own entry and settings win.
        let dest = &mut workspaces[to_idx].repositories;
        if !dest.iter().any(|r| &r.path == path) {
            dest.push(moved);
        }
    }
    Ok(())
}

/// One repository found by `discover_git_repos`. `origin_url` and `head_ref`
/// are best-effort — they may be None for a freshly-init'd repo with no
/// remote or no commits.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredRepo {
    pub path: PathBuf,
    pub origin_url: Option<String>,
    pub head_ref: Option<String>,
    pub is_bare: bool,
    /// A linked worktree: its `.git` is a *file* pointing at the main
    /// checkout's admin directory, not a directory of its own.
    #[serde(default)]
    pub is_worktree: bool,
}

const DISCOVER_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    ".venv",
    "venv",
    ".cargo",
    "build",
    "dist",
    ".tox",
    "__pycache__",
    ".pytest_cache",
];

const DISCOVER_HARD_CAP: usize = 5000;

/// Recursively scan `parent` for git repositories. Treats any directory with
/// a `.git/` subdirectory as a repo and does NOT descend into it (so cloned
/// monorepos don't have every submodule shown as a separate row). Stops at
/// `max_depth` levels deep. Skips common build/dep dirs to keep the walk
/// cheap. Read-only; no audit log.
fn walk_for_repos(
    root: &Path,
    cur: &Path,
    depth: u32,
    max_depth: u32,
    out: &mut Vec<DiscoveredRepo>,
) {
    if out.len() >= DISCOVER_HARD_CAP {
        return;
    }
    let entries = match std::fs::read_dir(cur) {
        Ok(it) => it,
        Err(_) => return, // permission denied / vanished — skip silently
    };
    for entry in entries.flatten() {
        if out.len() >= DISCOVER_HARD_CAP {
            return;
        }
        let path = entry.path();
        let file_name = match path.file_name().and_then(|n| n.to_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if !file_type.is_dir() {
            continue;
        }
        if DISCOVER_SKIP_DIRS.iter().any(|s| *s == file_name.as_str()) {
            continue;
        }
        // Special-case: a bare repo lives at the dir itself (HEAD/refs/objects).
        // We detect by looking for a `HEAD` file + `refs` + `objects` subdirs.
        let dot_git = path.join(".git");
        // `.git` is a directory in a normal checkout and a FILE in a linked
        // worktree (`gitdir: …/.git/worktrees/<name>`). Testing only
        // `is_dir()` meant worktrees were both invisible here and never hit
        // the `continue` below — so the walker descended into a whole second
        // checkout, burning the discovery budget on files belonging to a repo
        // it had already decided not to report.
        //
        // A gitfile is NOT enough on its own: a submodule's `.git` is also a
        // file (`gitdir: …/.git/modules/<name>`), and reporting those would
        // undo this function's promise not to list every submodule of a
        // monorepo as its own row. So read the gitfile and classify it.
        if dot_git.is_dir() {
            out.push(DiscoveredRepo {
                path: path.clone(),
                origin_url: read_origin_url(&path),
                head_ref: read_head_ref(&path),
                is_bare: false,
                is_worktree: false,
            });
            // Don't descend into a discovered repo.
            continue;
        }
        if dot_git.is_file() {
            match classify_gitfile(&dot_git) {
                GitFileKind::Worktree => {
                    out.push(DiscoveredRepo {
                        path: path.clone(),
                        origin_url: read_origin_url(&path),
                        head_ref: read_head_ref(&path),
                        is_bare: false,
                        is_worktree: true,
                    });
                    continue;
                }
                // A submodule is part of its superproject, and a gitfile
                // pointing at nothing is a leftover from a checkout deleted
                // with `rm -rf` instead of `git worktree remove`. Neither is
                // a repo to offer. Skip the entry but keep walking past it —
                // pruning here would hide anything nested below.
                GitFileKind::Submodule | GitFileKind::Unresolvable => {}
            }
        }
        if looks_like_bare_repo(&path) {
            out.push(DiscoveredRepo {
                path: path.clone(),
                origin_url: read_origin_url(&path),
                head_ref: read_head_ref(&path),
                is_bare: true,
                is_worktree: false,
            });
            continue;
        }
        if depth + 1 < max_depth {
            walk_for_repos(root, &path, depth + 1, max_depth, out);
        }
    }
}

/// What a `.git` *file* points at. A worktree and a submodule are
/// indistinguishable by file type; only the target path tells them apart.
enum GitFileKind {
    Worktree,
    Submodule,
    /// Malformed, or pointing at an admin directory that no longer exists.
    Unresolvable,
}

fn classify_gitfile(dot_git: &Path) -> GitFileKind {
    let body = match std::fs::read_to_string(dot_git) {
        Ok(b) => b,
        Err(_) => return GitFileKind::Unresolvable,
    };
    let target = match body.lines().find_map(|l| l.trim().strip_prefix("gitdir:")) {
        Some(t) => t.trim().to_string(),
        None => return GitFileKind::Unresolvable,
    };
    // Relative gitdirs are resolved against the file's own directory.
    let abs = if Path::new(&target).is_absolute() {
        PathBuf::from(&target)
    } else {
        dot_git
            .parent()
            .map(|d| d.join(&target))
            .unwrap_or_else(|| PathBuf::from(&target))
    };
    if !abs.exists() {
        return GitFileKind::Unresolvable;
    }
    // `.git/worktrees/<name>` vs `.git/modules/<name>`.
    let s = abs.to_string_lossy().replace('\\', "/");
    if s.contains("/.git/worktrees/") || s.contains("/worktrees/") {
        GitFileKind::Worktree
    } else if s.contains("/.git/modules/") || s.contains("/modules/") {
        GitFileKind::Submodule
    } else {
        GitFileKind::Unresolvable
    }
}

fn looks_like_bare_repo(p: &Path) -> bool {
    p.join("HEAD").is_file() && p.join("refs").is_dir() && p.join("objects").is_dir()
}

fn read_origin_url(repo: &Path) -> Option<String> {
    let out = git_cli::run_git_str(repo, &["remote", "get-url", "origin"]).ok()?;
    let s = out.trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn read_head_ref(repo: &Path) -> Option<String> {
    let out = git_cli::run_git_str(repo, &["symbolic-ref", "--short", "HEAD"]).ok()?;
    let s = out.trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

#[tauri::command]
pub fn discover_git_repos(
    parent: PathBuf,
    max_depth: u32,
) -> AppResult<Vec<DiscoveredRepo>> {
    if !parent.exists() {
        return Err(AppError::InvalidPath(format!(
            "path does not exist: {}",
            parent.display()
        )));
    }
    if !parent.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "path is not a directory: {}",
            parent.display()
        )));
    }
    // Clamp depth to a sensible range: 1 (just direct children) up to 6.
    let depth = max_depth.clamp(1, 6);
    let canon = std::fs::canonicalize(&parent)?;
    let mut out: Vec<DiscoveredRepo> = Vec::new();
    walk_for_repos(&canon, &canon, 0, depth, &mut out);
    // Canonicalize each discovered path so frontend dedupe vs `WorkspaceRepo.path`
    // (which is stored canonical) matches.
    for r in out.iter_mut() {
        if let Ok(c) = std::fs::canonicalize(&r.path) {
            r.path = c;
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

/// Frontend-callable audit-log appender. Allowlisted to messages that start
/// with `bulk_add.` (the only frontend-driven batch flow). Prevents arbitrary
/// log content from being written by anything that calls `invoke()`.
#[tauri::command]
pub fn append_audit_event(message: String) -> AppResult<()> {
    const ALLOWED_PREFIXES: &[&str] = &["bulk_add."];
    let trimmed = message.trim();
    if trimmed.is_empty() {
        return Err(AppError::Config("audit event message is empty".into()));
    }
    if !ALLOWED_PREFIXES.iter().any(|p| trimmed.starts_with(p)) {
        return Err(AppError::Config(format!(
            "audit event prefix not allowed: {}",
            trimmed.split_whitespace().next().unwrap_or("")
        )));
    }
    // Cap length so a runaway frontend can't fill the audit log.
    let line = if trimmed.len() > 512 {
        format!("{}…", &trimmed[..512])
    } else {
        trimmed.to_string()
    };
    config::append_audit(&line)
}

#[cfg(test)]
mod repo_order_tests {
    use super::*;

    fn workspace(paths: &[&str]) -> Workspace {
        Workspace {
            id: Uuid::new_v4(),
            name: "w".into(),
            color: "#000".into(),
            logo: None,
            default_identity_id: None,
            repositories: paths
                .iter()
                .map(|p| WorkspaceRepo {
                    path: PathBuf::from(p),
                    identity_override_id: None,
                    remote_identity_overrides: HashMap::new(),
                    settings: Default::default(),
                    excluded_paths: Vec::new(),
                    display_alias: Some(format!("alias of {p}")),
                    pinned: false,
                    external_editor: None,
                })
                .collect(),
            settings: Default::default(),
            created_at: Utc::now(),
            folder: None,
        }
    }

    fn paths(ws: &Workspace) -> Vec<String> {
        ws.repositories
            .iter()
            .map(|r| r.path.display().to_string())
            .collect()
    }

    fn order(paths: &[&str]) -> Vec<PathBuf> {
        paths.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn several_repos_move_together_with_their_settings() {
        let mut all = [workspace(&["/a", "/b", "/c"]), workspace(&["/x", "/c"])];
        let (from, to) = (all[0].id, all[1].id);
        reassign_repos(&mut all, from, to, &order(&["/a", "/c"])).unwrap();
        assert_eq!(paths(&all[0]), ["/b"]);
        assert_eq!(paths(&all[1]), ["/x", "/c", "/a"]);
        assert_eq!(
            all[1].repositories[2].display_alias.as_deref(),
            Some("alias of /a")
        );
    }

    #[test]
    fn one_unknown_repo_stops_the_whole_move() {
        let mut all = [workspace(&["/a", "/b"]), workspace(&[])];
        let (from, to) = (all[0].id, all[1].id);
        assert!(reassign_repos(&mut all, from, to, &order(&["/a", "/gone"])).is_err());
        assert_eq!(paths(&all[0]), ["/a", "/b"]);
        assert!(paths(&all[1]).is_empty());
    }

    #[test]
    fn a_permutation_reorders_and_keeps_each_entry_intact() {
        let mut ws = workspace(&["/a", "/b", "/c"]);
        apply_repo_order(&mut ws, &order(&["/c", "/a", "/b"])).unwrap();
        assert_eq!(paths(&ws), ["/c", "/a", "/b"]);
        assert_eq!(ws.repositories[0].display_alias.as_deref(), Some("alias of /c"));
    }

    #[test]
    fn anything_but_a_permutation_fails_and_changes_nothing() {
        for bad in [
            vec!["/a", "/b"],             // missing
            vec!["/a", "/b", "/c", "/d"], // extra
            vec!["/a", "/a", "/b"],       // duplicate
            vec!["/a", "/b", "/x"],       // foreign
        ] {
            let mut ws = workspace(&["/a", "/b", "/c"]);
            assert!(apply_repo_order(&mut ws, &order(&bad)).is_err(), "{bad:?}");
            assert_eq!(paths(&ws), ["/a", "/b", "/c"], "{bad:?}");
        }
    }

    #[test]
    fn relocating_onto_a_listed_path_keeps_one_entry() {
        let mut cfg = Config::default();
        cfg.workspaces.push(workspace(&["/old", "/new"]));
        cfg.workspaces.push(workspace(&["/old", "/c"]));
        cfg.workspaces.push(workspace(&["/c"]));
        let hit = config::repoint_repo(&mut cfg, Path::new("/old"), Path::new("/new"));
        assert_eq!(hit, 2);
        assert_eq!(paths(&cfg.workspaces[0]), ["/new"]);
        assert_eq!(paths(&cfg.workspaces[1]), ["/new", "/c"]);
        assert_eq!(paths(&cfg.workspaces[2]), ["/c"]);
    }

    #[test]
    fn relocating_a_path_onto_itself_keeps_the_entry() {
        let mut cfg = Config::default();
        cfg.workspaces.push(workspace(&["/a"]));
        assert_eq!(config::repoint_repo(&mut cfg, Path::new("/a"), Path::new("/a")), 1);
        assert_eq!(paths(&cfg.workspaces[0]), ["/a"]);
    }

    #[test]
    fn a_path_stored_twice_is_refused_rather_than_losing_an_entry() {
        for bad in [vec!["/b", "/a"], vec!["/b", "/a", "/b"]] {
            let mut ws = workspace(&["/a", "/b", "/b"]);
            assert!(apply_repo_order(&mut ws, &order(&bad)).is_err(), "{bad:?}");
            assert_eq!(paths(&ws), ["/a", "/b", "/b"], "{bad:?}");
        }
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::*;
    use std::process::Command;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A linked worktree's `.git` is a file, not a directory. Testing only
    /// `is_dir()` made discovery skip the worktree AND then descend into its
    /// whole source tree, because the "don't walk into a repo" `continue`
    /// never ran.
    #[test]
    fn discovery_finds_a_linked_worktree_and_does_not_descend_into_it() {
        let root = std::env::temp_dir().join(format!(
            "gitsktop-discovery-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let main = root.join("proj");
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q", "--initial-branch=main"]);
        std::fs::write(main.join("a.txt"), "A").unwrap();
        git(&main, &["add", "."]);
        git(&main, &["commit", "-qm", "init"]);

        let wt = root.join("proj-review");
        git(
            &main,
            &["worktree", "add", "-q", wt.to_str().unwrap(), "-b", "review"],
        );
        // A directory inside the worktree that discovery must NOT walk into.
        std::fs::create_dir_all(wt.join("deep/deeper")).unwrap();

        let mut out = Vec::new();
        walk_for_repos(&root, &root, 0, 4, &mut out);

        let paths: Vec<String> = out
            .iter()
            .map(|r| r.path.to_string_lossy().to_string())
            .collect();
        assert!(
            paths.iter().any(|p| p.ends_with("proj")),
            "main checkout missing: {:?}",
            paths
        );
        let found_wt = out
            .iter()
            .find(|r| r.path.to_string_lossy().ends_with("proj-review"))
            .expect(&format!("linked worktree missing: {:?}", paths));
        assert!(found_wt.is_worktree, "worktree not flagged as one");
        assert!(!found_wt.is_bare);
        // Exactly two entries: nothing inside either checkout was reported,
        // which is the proxy for "the walker did not descend".
        assert_eq!(out.len(), 2, "walker descended into a checkout: {:?}", paths);

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A submodule's `.git` is a file too, pointing at
    /// `…/.git/modules/<name>`. Accepting every gitfile would list each
    /// submodule of a monorepo as its own row — exactly what this function
    /// promises not to do.
    #[test]
    fn discovery_ignores_submodules_and_stale_gitfiles() {
        let root = std::env::temp_dir().join(format!(
            "gitsktop-discovery-sub-{}-{}",
            std::process::id(),
            line!()
        ));
        let _ = std::fs::remove_dir_all(&root);

        let inner = root.join("lib-src");
        std::fs::create_dir_all(&inner).unwrap();
        git(&inner, &["init", "-q", "--initial-branch=main"]);
        std::fs::write(inner.join("l.txt"), "L").unwrap();
        git(&inner, &["add", "."]);
        git(&inner, &["commit", "-qm", "lib"]);

        let super_ = root.join("superproject");
        std::fs::create_dir_all(&super_).unwrap();
        git(&super_, &["init", "-q", "--initial-branch=main"]);
        std::fs::write(super_.join("s.txt"), "S").unwrap();
        git(&super_, &["add", "."]);
        git(&super_, &["commit", "-qm", "init"]);
        git(&super_, &["-c", "protocol.file.allow=always", "submodule", "-q", "add", inner.to_str().unwrap(), "vendor/lib"]);
        git(&super_, &["commit", "-qm", "add submodule"]);
        assert!(
            super_.join("vendor/lib/.git").is_file(),
            "fixture is wrong — submodule .git should be a gitfile"
        );

        // A gitfile pointing at an admin dir that no longer exists.
        let stale = root.join("stale");
        std::fs::create_dir_all(&stale).unwrap();
        std::fs::write(stale.join(".git"), "gitdir: /nonexistent/.git/worktrees/x\n").unwrap();

        let mut out = Vec::new();
        walk_for_repos(&root, &root, 0, 5, &mut out);
        let paths: Vec<String> = out
            .iter()
            .map(|r| r.path.to_string_lossy().to_string())
            .collect();

        assert!(
            !paths.iter().any(|p| p.ends_with("vendor/lib")),
            "submodule was reported as a repo: {:?}",
            paths
        );
        assert!(
            !paths.iter().any(|p| p.ends_with("stale")),
            "stale gitfile was reported as a repo: {:?}",
            paths
        );
        assert!(
            paths.iter().any(|p| p.ends_with("superproject")),
            "superproject missing: {:?}",
            paths
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_old_config_without_an_editor_override_still_loads_and_round_trips() {
        let old = serde_json::json!({
            "path": "/r",
            "identity_override_id": null,
        });
        let mut repo: WorkspaceRepo = serde_json::from_value(old).unwrap();
        assert_eq!(repo.external_editor, None);

        repo.external_editor = Some("code --wait".into());
        let back: WorkspaceRepo =
            serde_json::from_str(&serde_json::to_string(&repo).unwrap()).unwrap();
        assert_eq!(back.external_editor.as_deref(), Some("code --wait"));
    }

    #[test]
    fn a_blank_editor_override_means_inherit() {
        assert_eq!(normalize_external_editor(None), None);
        assert_eq!(normalize_external_editor(Some("  \t ".into())), None);
        assert_eq!(
            normalize_external_editor(Some("  code --wait ".into())).as_deref(),
            Some("code --wait")
        );
    }
}
