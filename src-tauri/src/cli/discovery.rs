//! Repo discovery from cwd + workspace-repo lookup helpers used by the CLI
//! subcommands. All shell out to `git` via `git_cli::git_command()` (which
//! attaches CREATE_NO_WINDOW on Windows) rather than `git_cli::run_git`,
//! which is private and prefixes `-C <repo>`.

use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::git_cli::{git_command, git_in};
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// Walk up `$PWD` to find the git repo root via `git rev-parse --show-toplevel`.
/// `None` when cwd isn't inside any git checkout — credential helper falls
/// back to a host-only identity scan in that case.
pub fn repo_root_from_cwd() -> Option<PathBuf> {
    let out = git_command()
        .args(["rev-parse", "--show-toplevel"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout);
    let trimmed = line.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

/// Find a workspace repo whose path's basename matches `name`. Errors on
/// ambiguity (multiple repos with the same basename across workspaces).
pub fn find_repo_by_name(cfg: &Config, name: &str) -> AppResult<PathBuf> {
    let mut matches: Vec<PathBuf> = Vec::new();
    for ws in &cfg.workspaces {
        for r in &ws.repositories {
            if r.path.file_name().and_then(|n| n.to_str()) == Some(name) {
                matches.push(r.path.clone());
            }
        }
    }
    matches.sort();
    matches.dedup();
    match matches.len() {
        0 => Err(AppError::Config(format!(
            "no workspace repo named '{name}' (use the directory basename, e.g. 'go8')"
        ))),
        1 => Ok(matches.into_iter().next().unwrap()),
        _ => Err(AppError::Config(format!(
            "multiple workspace repos named '{name}': {}",
            matches
                .iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join(", ")
        ))),
    }
}

/// `git symbolic-ref --short HEAD`. `None` on detached HEAD or any failure.
pub fn current_branch(repo: &Path) -> Option<String> {
    let out = git_in(repo)
        .args(["symbolic-ref", "--short", "HEAD"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// All local branches in `refs/heads/`, in `for-each-ref` order. Used by
/// `--all-stacks`.
pub fn all_local_branches(repo: &Path) -> AppResult<Vec<String>> {
    let out = git_in(repo)
        .args([
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads/",
        ])
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "for-each-ref failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect())
}

/// `git rev-parse --short <revspec>`. The 7-char short SHA used in `PUSHED`
/// / `WOULD-PUSH` output lines.
pub fn short_sha(repo: &Path, revspec: &str) -> AppResult<String> {
    let out = git_in(repo)
        .args(["rev-parse", "--short", revspec])
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "rev-parse --short {revspec} failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// True if `branch` already has a configured upstream — `git push` then doesn't
/// need `-u`. False if no upstream is set (first publish), in which case the
/// caller adds `-u`.
pub fn has_upstream(repo: &Path, branch: &str) -> bool {
    git_in(repo)
        .args(["rev-parse", "--symbolic-full-name"])
        .arg(format!("{branch}@{{u}}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}
