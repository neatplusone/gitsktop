//! `gitsktop push [--dry-run] [--all-stacks] [--repo <name>] [BRANCH...]`
//!
//! Pushes branches using the same credentials Gitsktop's GUI uses. One
//! parseable line per branch outcome on stdout. Stops on first failure.
//! Auto-sets upstream the first time a branch is pushed.

use super::{discovery, output};
use crate::config::{self, Config};
use crate::error::{AppError, AppResult, AuthHint, AuthScheme};
use crate::git_cli;
use crate::identity_resolve::resolve_ssh_command_for_identity;
use crate::tls_config;
use crate::token_refresh;
use std::path::Path;
use uuid::Uuid;

pub struct PushOpts {
    pub dry_run: bool,
    pub all_stacks: bool,
    pub repo_name: Option<String>,
    pub branches: Vec<String>,
}

pub fn run(opts: PushOpts) -> ! {
    let exit = match run_inner(opts) {
        Ok(()) => 0,
        Err(e) => {
            // The push loop already printed branch-specific stderr lines via
            // emit_error_and_propagate; for setup-time errors (bad repo, no
            // workspace match, etc.) print a generic prefix.
            if !matches!(&e, AppError::GitAuth { .. } | AppError::Git(_)) {
                eprintln!("gitsktop push: {e}");
            }
            1
        }
    };
    std::process::exit(exit);
}

fn run_inner(opts: PushOpts) -> AppResult<()> {
    let cfg = config::load_or_init()?;

    // Bootstrap the askpass shim if it's missing (first CLI-only run). The
    // GUI writes it at startup; in a CLI-only install nothing else would.
    crate::askpass::init_shim()?;

    let repo = if let Some(name) = &opts.repo_name {
        discovery::find_repo_by_name(&cfg, name)?
    } else {
        discovery::repo_root_from_cwd().ok_or_else(|| {
            AppError::Config(
                "not inside a git repository (and no --repo <name> given)".into(),
            )
        })?
    };

    let branches: Vec<String> = if opts.all_stacks {
        discovery::all_local_branches(&repo)?
    } else if !opts.branches.is_empty() {
        opts.branches.clone()
    } else {
        match discovery::current_branch(&repo) {
            Some(b) => vec![b],
            None => {
                return Err(AppError::Config(
                    "HEAD is detached and no branch was named".into(),
                ))
            }
        }
    };
    if branches.is_empty() {
        return Err(AppError::Config("no local branches to push".into()));
    }

    for branch in &branches {
        push_one(&cfg, &repo, branch, opts.dry_run)?;
    }
    Ok(())
}

fn push_one(cfg: &Config, repo: &Path, branch: &str, dry_run: bool) -> AppResult<()> {
    let remote = "origin";
    // Host-aware, same as the GUI ops: a workspace default that can't
    // authenticate to origin's host is displaced by a matching identity.
    let https_host = lookup_remote_push_url(repo, remote)
        .as_deref()
        .and_then(git_cli::extract_https_host_from_url);
    let identity = crate::identity_resolve::resolve_identity_source_for_repo_with_host(
        cfg,
        repo,
        Some(remote),
        https_host.as_deref(),
    )
    .0;
    let sha_short = discovery::short_sha(repo, branch).unwrap_or_else(|_| "?".to_string());

    if dry_run {
        output::print_would_push(branch, &sha_short, remote);
        return Ok(());
    }

    // Proactive OAuth refresh: no-op for PAT / UserPass / SshKey / non-expiring.
    if let Some(id) = identity {
        let _ = run_refresh(id, false);
    }

    let first = attempt_push(cfg, repo, branch, remote, identity);
    let stdout = match first {
        Ok(s) => s,
        Err(e) if is_https_bad_credentials(&e) => {
            // Reactive refresh: force=true skips expiry check. Retry exactly
            // once if the refresh actually happened.
            let did_refresh = identity
                .map(|id| matches!(run_refresh(id, true), Ok(true)))
                .unwrap_or(false);
            if did_refresh {
                match attempt_push(cfg, repo, branch, remote, identity) {
                    Ok(s) => s,
                    Err(retry_err) => return Err(emit_error(branch, retry_err)),
                }
            } else {
                return Err(emit_error(branch, e));
            }
        }
        Err(e) => return Err(emit_error(branch, e)),
    };

    parse_and_print_porcelain(&stdout, branch, &sha_short, remote);
    let _ = config::append_audit(&format!(
        "cli.push repo={} branch={} remote={remote}",
        repo.display(),
        branch
    ));
    Ok(())
}

fn attempt_push(
    cfg: &Config,
    repo: &Path,
    branch: &str,
    remote: &str,
    identity: Option<Uuid>,
) -> AppResult<String> {
    let ssh_command = resolve_ssh_command_for_identity(cfg, identity);
    let remote_url = lookup_remote_push_url(repo, remote);
    let tls_insecure = remote_url
        .as_deref()
        .and_then(git_cli::extract_host_from_url)
        .map(|h| tls_config::is_host_insecure(cfg, &h))
        .unwrap_or(false);
    let set_upstream = !discovery::has_upstream(repo, branch);

    let mut args: Vec<&str> = vec!["push", "--porcelain"];
    if set_upstream {
        args.push("-u");
    }
    args.push(remote);
    args.push(branch);

    git_cli::run_git_network(
        Some(repo),
        &args,
        "push",
        remote_url.as_deref(),
        identity,
        ssh_command.as_deref(),
        tls_insecure,
    )
}

fn lookup_remote_push_url(repo: &Path, remote: &str) -> Option<String> {
    git_cli::list_remotes(repo).ok().and_then(|rs| {
        rs.into_iter().find(|r| r.name == remote).and_then(|r| {
            r.fetch_url
                .or_else(|| r.push_urls.into_iter().next())
        })
    })
}

fn is_https_bad_credentials(e: &AppError) -> bool {
    matches!(
        e,
        AppError::GitAuth {
            scheme: AuthScheme::Https,
            hint: AuthHint::BadCredentials,
            ..
        }
    )
}

/// Emit the per-branch error lines (raw git stderr + structured trailer) and
/// return the error unchanged so the caller can propagate it.
fn emit_error(branch: &str, e: AppError) -> AppError {
    match &e {
        AppError::GitAuth {
            raw,
            scheme,
            hint,
            remote_url,
            ..
        } => {
            eprintln!("{raw}");
            output::print_error_trailer(branch, *scheme, *hint, remote_url.as_deref());
        }
        other => {
            eprintln!("{other}");
        }
    }
    e
}

/// CLI-side OAuth refresh: load+save config under an exclusive flock.
/// Returns Ok(true) when a refresh actually rotated the token; Ok(false)
/// when the identity isn't OAuth, isn't near expiry, or the refresh was
/// swallowed (recovery UX will fire).
fn run_refresh(identity_id: Uuid, force: bool) -> AppResult<bool> {
    use fs2::FileExt;
    let dir = config::config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let lock_path = dir.join("cli.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .read(true)
        .open(&lock_path)?;
    lock_file
        .lock_exclusive()
        .map_err(|e| AppError::Config(format!("flock failed: {e}")))?;

    let mut cfg = config::load_or_init()?;
    let did = token_refresh::ensure_fresh_token_inner_sync(&mut cfg, identity_id, force)?;
    if did {
        config::save(&cfg)?;
    }
    Ok(did)
}

/// Parse `git push --porcelain` stdout. Ref lines start with one of:
/// `*` new ref, ` ` fast-forward, `+` forced, `-` deleted, `=` up-to-date,
/// `!` rejected. Non-ref lines (`To <url>`, `Done`, empty) are skipped.
/// If every ref line is `=`, emit `UP-TO-DATE`; otherwise emit `PUSHED`.
fn parse_and_print_porcelain(stdout: &str, branch: &str, sha_short: &str, remote: &str) {
    let mut had_ref = false;
    let mut all_up_to_date = true;
    for line in stdout.lines() {
        if line.is_empty() || line.starts_with("To ") || line == "Done" {
            continue;
        }
        had_ref = true;
        let flag = line.chars().next().unwrap_or(' ');
        if flag != '=' {
            all_up_to_date = false;
        }
    }
    if had_ref && all_up_to_date {
        output::print_up_to_date(branch);
    } else {
        output::print_pushed(branch, sha_short, remote);
    }
}
