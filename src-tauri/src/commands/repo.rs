use crate::clone_progress::{self, CloneRegistry};
use crate::config::{self, Config, ConfigState};
use crate::error::{AppError, AppResult, AuthHint, AuthScheme};
use crate::git_cli::{
    self, BranchInfo, CommitDiff, CommitSummary, RemoteInfo, RepoGitUser, RepoStatus, StashEntry,
    WorkingChange,
};
use crate::identity_resolve::{
    identity_auth_host, normalize_host, resolve_identity_for_repo,
    resolve_identity_source_for_repo_with_host, resolve_ssh_command_for_identity, IdentitySource,
};
use crate::tls_config;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};
use uuid::Uuid;

/// Resolve TLS-insecure for the host of `remote_url`, falling back to false
/// when the URL isn't parseable or no host is on the trusted list.
pub(crate) fn resolve_tls_insecure(cfg: &Config, remote_url: Option<&str>) -> bool {
    remote_url
        .and_then(git_cli::extract_host_from_url)
        .map(|h| tls_config::is_host_insecure(cfg, &h))
        .unwrap_or(false)
}

/// Look up the URL for a remote so auth-failures carry a host the UI can act on.
/// Best-effort — returns None if list_remotes fails or the remote isn't there.
fn lookup_remote_url(repo: &Path, remote_name: &str) -> Option<String> {
    git_cli::list_remotes(repo).ok().and_then(|rs| {
        rs.into_iter()
            .find(|r| r.name == remote_name)
            .and_then(|r| r.fetch_url.or_else(|| r.push_urls.into_iter().next()))
    })
}

/// Resolve the identity for a remote-facing op, host-aware: looks up the
/// remote's URL once (returned so the op closure reuses it instead of a
/// second `git remote -v`) and feeds its http(s) host into the resolution
/// chain, so a workspace default that can't authenticate to the remote's
/// host gets displaced by a signed-in identity that can.
pub(crate) fn resolve_remote_op_identity(
    cfg: &Config,
    path: &Path,
    remote: &str,
) -> (Option<Uuid>, Option<String>) {
    let remote_url = lookup_remote_url(path, remote);
    let https_host = remote_url
        .as_deref()
        .and_then(git_cli::extract_https_host_from_url);
    let (id, _source) = resolve_identity_source_for_repo_with_host(
        cfg,
        path,
        Some(remote),
        https_host.as_deref(),
    );
    (id, remote_url)
}

pub(crate) fn snapshot_config(state: &State<'_, ConfigState>) -> AppResult<Config> {
    let guard = state
        .0
        .lock()
        .map_err(|_| crate::error::AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.clone())
}

/// Resolve the (name, email) to inject into GIT_AUTHOR/COMMITTER env vars
/// plus the SignConfig when the resolved identity has `sign_commits` and a
/// key. Honours the explicit `identity_id` override (the commit-area's
/// one-time picker), then the per-remote → repo-override → workspace-default
/// chain. The single source of truth for every commit-creating op (commit,
/// cherry-pick, squash, reorder, merge, continue). `(None, None, None)`
/// means "let git's own user.* config take over".
fn resolve_identity_sign(
    cfg: &Config,
    repo_canon: &Path,
    identity_id: Option<Uuid>,
) -> (Option<String>, Option<String>, Option<git_cli::SignConfig>) {
    let resolved = identity_id.or_else(|| resolve_identity_for_repo(cfg, repo_canon, None));
    if let Some(id) = resolved {
        if let Some(i) = cfg.identities.iter().find(|i| i.id == id) {
            let sign = if i.sign_commits {
                i.signing_key.as_ref().map(|k| git_cli::SignConfig {
                    format: i.signing_format,
                    key: k.clone(),
                })
            } else {
                None
            };
            return (Some(i.display_name.clone()), Some(i.email.clone()), sign);
        }
    }
    (None, None, None)
}

/// Offload a blocking closure (e.g. anything that shells out to `git`) onto
/// tokio's dedicated blocking pool so we don't park a regular async worker
/// for minutes during clone/fetch/pull/push. The worker pool stays free for
/// other IPC calls (status refresh, focus refresh, button clicks) which is
/// why the UI no longer "freezes" while a long network op is in flight.
pub(crate) async fn run_blocking<T, F>(f: F) -> AppResult<T>
where
    F: FnOnce() -> AppResult<T> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| {
            crate::error::AppError::Config(format!("blocking task failed to join: {}", e))
        })?
}

/// HTTPS `BadCredentials` 401 from a git op — the signal to force-refresh the
/// OAuth token and retry. SSH / no-credential failures are left alone.
fn is_git_bad_credentials(e: &AppError) -> bool {
    matches!(
        e,
        AppError::GitAuth {
            hint: AuthHint::BadCredentials,
            scheme: AuthScheme::Https,
            ..
        }
    )
}

/// Run an idempotent network git op with hybrid OAuth token refresh. Thin shim
/// over `token_refresh::with_refresh`: git reads its token via the askpass shim
/// (which re-reads the rotated keychain slot on retry), so there's nothing to
/// snapshot — `prepare` is `()`. Only for ops safe to re-run on a failed-auth
/// attempt (fetch / pull / push / ls-remote — nothing was transferred); the
/// `attempt` closure is `Fn` because it may run twice with identical params.
pub(crate) async fn with_token_refresh<T, F>(
    state: &State<'_, ConfigState>,
    identity_id: Option<Uuid>,
    attempt: F,
) -> AppResult<T>
where
    T: Send + 'static,
    F: Fn() -> AppResult<T> + Send + Sync + 'static,
{
    crate::token_refresh::with_refresh(
        state,
        identity_id,
        is_git_bad_credentials,
        || Ok(()),
        move |()| attempt(),
    )
    .await
}

/// Surface a typed `RepoPathMissing` error when the stored path is gone or
/// no longer a git checkout, so the frontend can render `MissingRepoBanner`
/// (Locate… / Remove from workspace) instead of a generic error string.
/// Called from the entry-point commands the UI hits when a repo is selected.
pub(crate) fn check_repo_path_alive(path: &Path) -> AppResult<()> {
    if !path.exists() || !path.join(".git").exists() {
        return Err(AppError::RepoPathMissing {
            path: path.display().to_string(),
        });
    }
    Ok(())
}

/// `FETCH_HEAD`'s mtime for the sync button's tooltip. `None` when this checkout
/// has never fetched.
#[tauri::command]
pub fn get_last_fetched_at(path: PathBuf) -> AppResult<Option<String>> {
    git_cli::last_fetched_at(&path)
}

/// Positional lookup of a commit's paths in the working tree: each result is the
/// file to open, or `None` where there is no file inside the repository.
#[tauri::command]
pub fn resolve_worktree_files(
    repo_path: PathBuf,
    paths: Vec<String>,
) -> AppResult<Vec<Option<PathBuf>>> {
    let root = std::fs::canonicalize(&repo_path)?;
    Ok(paths
        .iter()
        .map(|p| git_cli::worktree_file_path(&repo_path, &root, p))
        .collect())
}

#[tauri::command]
pub fn get_repo_status(_state: State<'_, ConfigState>, path: PathBuf) -> AppResult<RepoStatus> {
    check_repo_path_alive(&path)?;
    git_cli::get_repo_status(&path)
}

/// Which repository each path is a checkout of, batched.
///
/// Separate from `get_repo_statuses` on purpose: this answer basically never
/// changes for a given path, so it is fetched once per repo list rather than
/// on every window focus. One extra `rev-parse` on the status sweep would be
/// a third of its cost for information that is already known.
#[tauri::command]
pub fn get_checkout_infos(
    _state: State<'_, ConfigState>,
    paths: Vec<PathBuf>,
) -> Vec<Option<git_cli::CheckoutInfo>> {
    paths
        .iter()
        .map(|p| {
            check_repo_path_alive(p)
                .ok()
                .and_then(|_| git_cli::checkout_info(p))
        })
        .collect()
}

/// Status for a whole workspace's worth of repositories in one call.
///
/// Calling `get_repo_status` N times means N IPC round trips, each waiting on
/// the last; this is one round trip with the work spread over a small pool of
/// threads. The pool is deliberately narrow — the cost is dominated by
/// stat'ing working trees, so more threads than a handful only queues disk
/// I/O deeper while making the cold case worse for whichever repository the
/// user is actually looking at.
///
/// A path that fails — deleted, not a repository, permissions — yields `None`
/// rather than failing the batch. One unplugged external drive must not blank
/// the indicator on every other row.
#[tauri::command]
pub fn get_repo_statuses(
    _state: State<'_, ConfigState>,
    paths: Vec<PathBuf>,
) -> Vec<Option<RepoStatus>> {
    const WORKERS: usize = 4;

    let mut out: Vec<Option<RepoStatus>> = vec![None; paths.len()];
    let next = AtomicUsize::new(0);
    let slots: Vec<Mutex<Option<RepoStatus>>> =
        (0..paths.len()).map(|_| Mutex::new(None)).collect();

    std::thread::scope(|scope| {
        for _ in 0..WORKERS.min(paths.len().max(1)) {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(path) = paths.get(i) else { break };
                let status = check_repo_path_alive(path)
                    .and_then(|_| git_cli::get_repo_status_background(path))
                    .ok();
                *slots[i].lock().unwrap() = status;
            });
        }
    });

    for (i, slot) in slots.into_iter().enumerate() {
        out[i] = slot.into_inner().unwrap();
    }
    out
}

#[tauri::command]
pub fn list_commits(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    refspec: Option<String>,
    limit: Option<u32>,
) -> AppResult<Vec<CommitSummary>> {
    check_repo_path_alive(&path)?;
    let refspec = refspec.unwrap_or_else(|| "HEAD".to_string());
    let limit = limit.unwrap_or(50);
    git_cli::list_commits(&path, &refspec, limit)
}
/// Whole-history commit search. Read-only, so no audit entry.
///
/// The frontend's own filter only ever sees the loaded page, which made an
/// older match read as a confident "No matches." This asks git instead.
#[tauri::command]
pub fn search_commits(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    refspec: Option<String>,
    query: String,
    // Pickaxe (`git log -S`). Opt-in: it diffs every commit it walks.
    search_contents: Option<bool>,
    limit: Option<u32>,
    skip: Option<u32>,
) -> AppResult<crate::git_cli::CommitSearchPage> {
    let refspec = refspec.unwrap_or_else(|| "HEAD".to_string());
    git_cli::search_commits(
        &path,
        &refspec,
        &query,
        search_contents.unwrap_or(false),
        limit.unwrap_or(100),
        skip.unwrap_or(0),
    )
}


#[tauri::command]
pub fn count_commits(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    refspec: Option<String>,
) -> AppResult<u32> {
    check_repo_path_alive(&path)?;
    let refspec = refspec.unwrap_or_else(|| "HEAD".to_string());
    git_cli::count_commits(&path, &refspec)
}

#[tauri::command]
pub fn get_commit_diff(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<CommitDiff> {
    git_cli::get_commit_diff(&path, &sha, ignore_whitespace.unwrap_or(false))
}

/// Combined diff across a multi-commit selection in history: `from^..to`.
#[tauri::command]
pub fn get_range_diff(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    from: String,
    to: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<CommitDiff> {
    git_cli::get_range_diff(&path, &from, &to, ignore_whitespace.unwrap_or(false))
}

/// Commits each way and the merge-base diff between two refs. Read-only.
#[tauri::command]
pub fn get_branch_compare(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    base: String,
    head: String,
    ignore_whitespace: Option<bool>,
) -> AppResult<git_cli::BranchCompare> {
    git_cli::get_branch_compare(&path, &base, &head, ignore_whitespace.unwrap_or(false))
}

#[tauri::command]
pub fn list_working_changes(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<Vec<WorkingChange>> {
    check_repo_path_alive(&path)?;
    git_cli::list_working_changes(&path)
}

#[tauri::command]
pub fn get_working_diff(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    staged: bool,
    is_untracked: bool,
    ignore_whitespace: Option<bool>,
) -> AppResult<crate::git_cli::FileDiff> {
    git_cli::get_working_diff(
        &path,
        &file,
        staged,
        is_untracked,
        ignore_whitespace.unwrap_or(false),
    )
}

#[tauri::command]
pub fn stage_file(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
) -> AppResult<()> {
    git_cli::stage_file(&path, &file)?;
    config::append_audit(&format!("changes.stage {} {}", path.display(), file))?;
    Ok(())
}

#[tauri::command]
pub fn unstage_file(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
) -> AppResult<()> {
    git_cli::unstage_file(&path, &file)?;
    config::append_audit(&format!("changes.unstage {} {}", path.display(), file))?;
    Ok(())
}

#[tauri::command]
pub fn stage_hunks(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    hunk_indices: Vec<usize>,
) -> AppResult<()> {
    git_cli::stage_hunks(&path, &file, &hunk_indices)?;
    config::append_audit(&format!(
        "changes.stage_hunks {} {} indices={:?}",
        path.display(),
        file,
        hunk_indices
    ))?;
    Ok(())
}

#[tauri::command]
pub fn unstage_hunks(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    hunk_indices: Vec<usize>,
) -> AppResult<()> {
    git_cli::unstage_hunks(&path, &file, &hunk_indices)?;
    config::append_audit(&format!(
        "changes.unstage_hunks {} {} indices={:?}",
        path.display(),
        file,
        hunk_indices
    ))?;
    Ok(())
}

#[tauri::command]
pub fn stage_lines(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    selection: Vec<git_cli::HunkLineSelection>,
) -> AppResult<()> {
    check_repo_path_alive(&path)?;
    git_cli::stage_lines(&path, &file, &selection)?;
    config::append_audit(&format!(
        "changes.stage_lines {} {} lines={}",
        path.display(),
        file,
        selected_line_count(&selection)
    ))?;
    Ok(())
}

#[tauri::command]
pub fn unstage_lines(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    selection: Vec<git_cli::HunkLineSelection>,
) -> AppResult<()> {
    check_repo_path_alive(&path)?;
    git_cli::unstage_lines(&path, &file, &selection)?;
    config::append_audit(&format!(
        "changes.unstage_lines {} {} lines={}",
        path.display(),
        file,
        selected_line_count(&selection)
    ))?;
    Ok(())
}

/// Discard selected unstaged lines from the working tree. The pre-image's oid
/// is logged before the file is touched: if anything fails after that point, or
/// the undo window has passed, the log is what still names the old content
/// until gc prunes the unreachable blob.
#[tauri::command]
pub fn discard_lines(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    selection: Vec<git_cli::HunkLineSelection>,
) -> AppResult<git_cli::DiscardBackup> {
    check_repo_path_alive(&path)?;
    discard_lines_audited(&path, &file, &selection, config::append_audit)
}

/// The first audit write can refuse the discard, since nothing has happened yet.
/// The last can't: the lines are gone, and the backup is the only thing the Undo
/// toast has, so a full disk must not turn that into an error with no way back.
/// The begin entry has already named the old content.
fn discard_lines_audited(
    path: &Path,
    file: &str,
    selection: &[git_cli::HunkLineSelection],
    audit: impl Fn(&str) -> AppResult<()>,
) -> AppResult<git_cli::DiscardBackup> {
    let prepared = git_cli::prepare_discard_lines(path, file, selection)?;
    audit(&format!(
        "changes.discard_lines.begin {} {} lines={} pre={}",
        path.display(),
        file,
        selected_line_count(selection),
        prepared.pre.describe()
    ))?;
    let backup = git_cli::finish_discard_lines(path, file, prepared)?;
    let _ = audit(&format!(
        "changes.discard_lines {} {} pre={} post={}",
        path.display(),
        file,
        backup.pre.describe(),
        backup.post.describe()
    ));
    Ok(backup)
}

#[tauri::command]
pub fn restore_discard(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    backup: git_cli::DiscardBackup,
) -> AppResult<()> {
    check_repo_path_alive(&path)?;
    restore_discard_audited(&path, &file, &backup, config::append_audit)
}

/// The file is restored by the time the audit runs, so a failed write can't be
/// reported as a failed restore: the user would be told the undo didn't happen.
fn restore_discard_audited(
    path: &Path,
    file: &str,
    backup: &git_cli::DiscardBackup,
    audit: impl Fn(&str) -> AppResult<()>,
) -> AppResult<()> {
    let replaced = git_cli::restore_discard(path, file, backup)?;
    let _ = audit(&format!(
        "changes.restore_discard {} {} pre={} post={}{}",
        path.display(),
        file,
        backup.pre.describe(),
        backup.post.describe(),
        replaced
            .map(|r| format!(" replaced={}", r.describe()))
            .unwrap_or_default()
    ));
    Ok(())
}

fn selected_line_count(selection: &[git_cli::HunkLineSelection]) -> usize {
    selection.iter().map(|s| s.line_indices.len()).sum()
}

#[tauri::command]
pub fn discard_file_changes(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
    is_untracked: bool,
) -> AppResult<()> {
    git_cli::discard_file_changes(&path, &file, is_untracked)?;
    config::append_audit(&format!(
        "changes.discard {} {} untracked={}",
        path.display(),
        file,
        is_untracked
    ))?;
    Ok(())
}

#[tauri::command]
pub fn discard_changes_bulk(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    tracked: Vec<String>,
    untracked: Vec<String>,
) -> AppResult<()> {
    let result = git_cli::discard_changes_bulk(&path, &tracked, &untracked);
    config::append_audit(&format!(
        "changes.discard_bulk {} tracked={} untracked={} ok={}",
        path.display(),
        tracked.len(),
        untracked.len(),
        result.is_ok()
    ))?;
    result
}

/// On the blocking pool: hooks can run for minutes, and on the main thread they'd
/// hang the window for all of it. Returns `Ok` with `hook_failure` set when a hook
/// refused, because that isn't an error so much as a question for the user.
#[tauri::command]
pub async fn commit(
    state: State<'_, ConfigState>,
    path: PathBuf,
    message: String,
    amend: Option<bool>,
    identity_id: Option<uuid::Uuid>,
    hook_bypass: Option<crate::commit_flow::HookBypass>,
    run_hooks_once: Option<String>,
) -> AppResult<crate::commit_flow::CommitOutcome> {
    use crate::commit_flow::{self, CommitRequest};
    // Identity resolution order:
    //   1. explicit identity_id arg (one-time override from the UI)
    //   2. repo identity_override_id
    //   3. workspace default_identity_id
    //   4. fall back to git's own config (audit-logged WARN)
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let _busy = crate::repo_busy::mark(&path);
    let use_login_env = cfg.preferences.hooks_use_login_shell_env;
    let (author_name, author_email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    run_blocking(move || {
        let amend = amend.unwrap_or(false);
        if let Some(b) = &hook_bypass {
            commit_flow::check_bypass(&canon, b)?;
            // Before the commit: a bypass that ran must be on record even if what
            // follows goes wrong.
            config::append_audit(&format!(
                "commit.no_verify {} hook={} amend={}",
                canon.display(),
                b.hook,
                amend
            ))?;
        }
        let author = author_name.as_deref().zip(author_email.as_deref());
        if author.is_none() {
            config::append_audit(&format!(
                "commit {} WARN: no identity resolved; using git config defaults",
                canon.display()
            ))?;
        }
        let hook_env = if use_login_env && commit_flow::has_commit_hooks(&canon) {
            commit_flow::user_login_shell_env().unwrap_or_else(|| {
                let _ = config::append_audit(&format!(
                    "commit {} WARN: couldn't read the login shell environment",
                    canon.display()
                ));
                Vec::new()
            })
        } else {
            Vec::new()
        };
        let req = CommitRequest {
            repo: &canon,
            message: &message,
            author,
            amend,
            sign: sign.as_ref(),
            no_verify: hook_bypass.is_some(),
            hook_env: &hook_env,
        };
        let outcome = match &run_hooks_once {
            Some(fp) => {
                config::append_audit(&format!("hooks.run_once commit {} fingerprint={fp}", canon.display()))?;
                crate::exec_policy::with_hooks_once(&canon, fp, || commit_flow::run_commit(&req))??
            }
            None => commit_flow::run_commit(&req)?,
        };
        if let Some(f) = &outcome.hook_failure {
            config::append_audit(&format!(
                "commit.hook_failed {} hook={}",
                canon.display(),
                f.hook
            ))?;
        } else if let Some((name, email)) = author {
            config::append_audit(&format!(
                "commit {} as {} <{}> signed={} no_verify={}",
                canon.display(),
                name,
                email,
                sign.is_some(),
                hook_bypass.is_some()
            ))?;
        }
        Ok(outcome)
    })
    .await
}

/// Git's `commit.template`, for seeding an empty draft. Read-only.
#[tauri::command]
pub async fn git_commit_template(path: PathBuf) -> AppResult<Option<String>> {
    run_blocking(move || Ok(crate::commit_flow::git_commit_template(&path))).await
}

#[tauri::command]
pub fn list_branches(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<Vec<BranchInfo>> {
    check_repo_path_alive(&path)?;
    git_cli::list_branches(&path)
}

/// Branch names in most-recently-checked-out order (reflog-derived), for the
/// "Recent" section of the branch picker. Read-only; not audit-logged.
#[tauri::command]
pub fn recent_branches(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    limit: Option<usize>,
) -> AppResult<Vec<String>> {
    git_cli::recent_branches(&path, limit.unwrap_or(5))
}

/// Ahead/behind counts of every local branch vs `base` (the current branch),
/// for the branch-picker badges. Read-only; not audit-logged.
#[tauri::command]
pub fn branch_divergence(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    base: String,
) -> AppResult<Vec<git_cli::BranchDivergence>> {
    git_cli::branch_divergence(&path, &base)
}

/// Local branches fully merged into HEAD (safe to delete), for the "prune
/// merged branches" action. Excludes the current branch + protected names.
/// Read-only; not audit-logged (the subsequent deletes are).
#[tauri::command]
pub fn merged_branches(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<Vec<String>> {
    git_cli::merged_branches(&path)
}

#[tauri::command]
pub fn list_remotes(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<Vec<RemoteInfo>> {
    git_cli::list_remotes(&path)
}

/// One progress event: what git is doing and how far through it. Percent is of
/// the current phase, not the operation, since fetch and push share no phases.
#[derive(Clone, serde::Serialize)]
struct NetworkProgress {
    path: PathBuf,
    operation: &'static str,
    title: String,
    percent: Option<u8>,
}

/// Run `f` with progress for `path` going to the toolbar. Only reports a change:
/// git rewrites these lines far more often than a percent moves.
fn with_progress_events<T>(
    app: &AppHandle,
    path: &Path,
    operation: &'static str,
    f: impl FnOnce() -> T,
) -> T {
    use tauri::Emitter;
    let app = app.clone();
    let path = path.to_path_buf();
    let mut last: Option<(String, Option<u8>)> = None;
    git_cli::with_network_progress(
        move |line| {
            let Some(parsed) = clone_progress::parse_progress_line(line) else {
                return;
            };
            let current = (parsed.title.to_string(), parsed.phase_percent);
            if last.as_ref() == Some(&current) {
                return;
            }
            last = Some(current.clone());
            let _ = app.emit(
                "git:network-progress",
                NetworkProgress {
                    path: path.clone(),
                    operation,
                    title: current.0,
                    percent: current.1,
                },
            );
        },
        f,
    )
}

#[tauri::command]
pub async fn fetch(
    app: AppHandle,
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: Option<String>,
    background: Option<bool>,
) -> AppResult<String> {
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    let (identity, resolved_url) =
        resolve_remote_op_identity(&cfg, &path, remote.as_deref().unwrap_or("origin"));
    let path_for_blocking = path.clone();
    let remote_for_blocking = remote.clone();
    let background = background.unwrap_or(false);
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        // Preserve pre-existing semantics: `fetch --all` (remote=None) passes
        // no URL context; origin's URL only informed identity resolution.
        let remote_url = remote_for_blocking
            .as_deref()
            .and(resolved_url.as_deref())
            .map(str::to_owned);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        let run = || {
            git_cli::fetch(
                &path_for_blocking,
                remote_for_blocking.as_deref(),
                false,
                true,
                remote_url.as_deref(),
                identity,
                ssh_cmd.as_deref(),
                tls_insecure,
            )
        };
        if background {
            // Nobody asked for this one: no modal, and no button to report to.
            crate::ssh_prompt::without_prompts(run)
        } else {
            with_progress_events(&app, &path_for_blocking, "fetch", run)
        }
    })
    .await?;
    config::append_audit(&format!(
        "fetch {} {}",
        path.display(),
        remote.as_deref().unwrap_or("--all")
    ))?;
    Ok(out)
}

#[tauri::command]
pub async fn pull(
    app: AppHandle,
    state: State<'_, ConfigState>,
    path: PathBuf,
    strategy: Option<String>,
) -> AppResult<String> {
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    // The identity of the remote this pull actually reads from, not origin's: the
    // askpass check only answers that remote, so origin's token would get nowhere
    // and origin's account was the wrong one to offer it anyway.
    let (identity, remote_url) =
        resolve_remote_op_identity(&cfg, &path, &git_cli::pull_remote_name(&path));
    let path_for_blocking = path.clone();
    let strategy_for_blocking = strategy.clone();
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        with_progress_events(&app, &path_for_blocking, "pull", || {
            git_cli::pull(
                &path_for_blocking,
                true,
                strategy_for_blocking.as_deref(),
                remote_url.as_deref(),
                identity,
                ssh_cmd.as_deref(),
                tls_insecure,
            )
        })
    })
    .await?;
    config::append_audit(&format!("pull {}", path.display()))?;
    Ok(out)
}

#[tauri::command]
pub async fn push(
    app: AppHandle,
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: Option<String>,
    branch: Option<String>,
    force_with_lease: Option<bool>,
    set_upstream: Option<bool>,
    follow_tags: Option<bool>,
    run_hooks_once: Option<String>,
) -> AppResult<String> {
    let _busy = crate::repo_busy::mark(&path);
    if let Some(fp) = &run_hooks_once {
        config::append_audit(&format!("hooks.run_once push {} fingerprint={fp}", path.display()))?;
    }
    let cfg = snapshot_config(&state)?;
    // A bare push goes where git's own config sends it. See `pull`.
    let target = remote.clone().unwrap_or_else(|| git_cli::push_remote_name(&path));
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &target);
    let path_for_blocking = path.clone();
    let remote_for_blocking = remote.clone();
    let branch_for_blocking = branch.clone();
    let flwl = force_with_lease.unwrap_or(false);
    let upstream = set_upstream.unwrap_or(false);
    let tags = follow_tags.unwrap_or(false);
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        with_progress_events(&app, &path_for_blocking, "push", || {
            let run = || {
                git_cli::push(
                    &path_for_blocking,
                    remote_for_blocking.as_deref(),
                    branch_for_blocking.as_deref(),
                    flwl,
                    upstream,
                    tags,
                    remote_url.as_deref(),
                    identity,
                    ssh_cmd.as_deref(),
                    tls_insecure,
                )
            };
            match &run_hooks_once {
                Some(fp) => crate::exec_policy::with_hooks_once(&path_for_blocking, fp, run)?,
                None => run(),
            }
        })
    })
    .await?;
    config::append_audit(&format!(
        "push {} remote={} branch={} flwl={} upstream={} follow_tags={}",
        path.display(),
        remote.as_deref().unwrap_or("<default>"),
        branch.as_deref().unwrap_or("<HEAD>"),
        flwl,
        upstream,
        tags,
    ))?;
    Ok(out)
}

/// Where a repository's default branch came from, or why there isn't one.
#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub struct DefaultBranch {
    pub branch: Option<String>,
    /// `"setting"`, `"remote"` or `"local"`.
    pub source: Option<&'static str>,
    /// Sentence for the disabled menu item when `branch` is `None`.
    pub reason: Option<String>,
}

fn stored_default_branch(cfg: &Config, path: &Path) -> Option<String> {
    cfg.workspaces
        .iter()
        .flat_map(|w| w.repositories.iter())
        .filter(|r| r.path == path)
        .find_map(|r| r.settings.default_branch.clone())
        .filter(|b| !b.trim().is_empty())
}

/// The plan's precedence as a pure function: the setting, what the remote says,
/// then what this checkout remembers. No origin rules out all three, because every
/// consumer goes on to fetch from it.
pub(crate) fn choose_default_branch(
    has_origin: bool,
    setting: Option<String>,
    remote: Option<String>,
    local: Option<String>,
) -> DefaultBranch {
    let found = |branch: String, source| DefaultBranch {
        branch: Some(branch),
        source: Some(source),
        reason: None,
    };
    if !has_origin {
        return DefaultBranch {
            branch: None,
            source: None,
            reason: Some("This repository has no origin remote.".into()),
        };
    }
    if let Some(b) = setting {
        return found(b, "setting");
    }
    if let Some(b) = remote {
        return found(b, "remote");
    }
    if let Some(b) = local {
        return found(b, "local");
    }
    DefaultBranch {
        branch: None,
        source: None,
        reason: Some(
            "Couldn't tell which branch is the default. Set it in Repository settings.".into(),
        ),
    }
}

async fn resolve_default_branch_inner(
    state: &State<'_, ConfigState>,
    path: &Path,
) -> AppResult<DefaultBranch> {
    let cfg = snapshot_config(state)?;
    let setting = stored_default_branch(&cfg, path);
    let has_origin = lookup_remote_url(path, "origin").is_some();
    let local = git_cli::local_origin_head(path);
    // Only ask the network when the answer could change the outcome.
    if !has_origin || setting.is_some() {
        return Ok(choose_default_branch(has_origin, setting, None, local));
    }
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, path, "origin");
    let owned = path.to_path_buf();
    // Unreachable, refused or empty all fall through to the local answer.
    let remote = with_token_refresh(state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::remote_default_branch(
            &owned,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await
    .ok()
    .flatten();
    Ok(choose_default_branch(true, None, remote, local))
}

#[tauri::command]
pub async fn resolve_default_branch(
    state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<DefaultBranch> {
    resolve_default_branch_inner(&state, &path).await
}

/// Resolve and fetch the default branch, returning the ref to hand the merge
/// dialog. Merging stays the dialog's: this never moves the current branch.
#[tauri::command]
pub async fn update_from_default_branch(
    app: AppHandle,
    state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<String> {
    let resolved = resolve_default_branch_inner(&state, &path).await?;
    let Some(branch) = resolved.branch else {
        return Err(AppError::Git(resolved.reason.unwrap_or_default()));
    };
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, "origin");
    let owned = path.clone();
    let branch_for_fetch = branch.clone();
    with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        with_progress_events(&app, &owned, "fetch", || {
            git_cli::fetch_origin_branch(
                &owned,
                &branch_for_fetch,
                remote_url.as_deref(),
                identity,
                ssh_cmd.as_deref(),
                tls_insecure,
            )
        })
    })
    .await?;
    config::append_audit(&format!("update_from_default {} {}", path.display(), branch))?;
    Ok(format!("origin/{branch}"))
}

/// Set or clear the default branch, on every workspace entry for this checkout:
/// unlike an alias, it's a fact about the repository rather than how a workspace
/// labels it.
#[tauri::command]
pub fn set_repo_default_branch(
    state: State<'_, ConfigState>,
    path: PathBuf,
    branch: Option<String>,
) -> AppResult<()> {
    let branch = branch.map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
    if let Some(b) = &branch {
        git_cli::check_branch_name(&path, b)?;
    }
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    config::commit_or_rollback(&mut guard, |cfg| {
        for repo in cfg.workspaces.iter_mut().flat_map(|w| w.repositories.iter_mut()) {
            if repo.path == path {
                repo.settings.default_branch = branch.clone();
            }
        }
        config::append_audit(&format!(
            "repo.default_branch {} {}",
            path.display(),
            branch.as_deref().unwrap_or("<cleared>")
        ))
    }, config::save)
}

/// Where a bare push from this checkout goes, in git's order of precedence.
#[tauri::command]
pub fn push_remote_name(path: PathBuf) -> String {
    git_cli::push_remote_name(&path)
}

#[tauri::command]
pub fn current_head_sha(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<String> {
    git_cli::current_head_sha(&path)
}

/// The identity that will actually be used for an operation on `path`, resolved
/// through the same chain as every git op (per-remote → repo override →
/// workspace default). Pass `remote` (e.g. "origin") to resolve the push/fetch
/// identity and compare its auth host to the remote's URL host; pass `None` for
/// the repo-level authorship identity. The UI uses this to (a) show the
/// effective identity + an override badge and (b) warn before a push whose
/// identity can't authenticate to the remote's host.
#[derive(serde::Serialize)]
pub struct EffectiveIdentity {
    /// Full resolved identity, or null when nothing is set anywhere.
    identity: Option<crate::config::Identity>,
    /// Which tier of the chain produced it.
    source: IdentitySource,
    /// The identity's auth host (Token/UserPass only), lowercased; null for
    /// SSH/none auth or legacy hostless PATs.
    identity_host: Option<String>,
    /// Short account label for the identity (username/login), when known.
    identity_account: Option<String>,
    /// Host parsed from the remote URL, when `remote` was given and resolvable.
    remote_host: Option<String>,
    /// True only when both hosts are known and differ — i.e. a push would
    /// authenticate to the wrong host. Never true for SSH/none identities.
    host_mismatch: bool,
}

#[tauri::command]
pub fn resolve_effective_identity(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: Option<String>,
) -> AppResult<EffectiveIdentity> {
    let cfg = snapshot_config(&state)?;
    // Resolve with the same host-aware chain the ops use, so the badge/warning
    // reflects what a push would actually do. `remote_host` stays the raw
    // any-scheme host for display; only the http(s) host feeds resolution.
    let remote_url = remote.as_deref().and_then(|rn| lookup_remote_url(&path, rn));
    let https_host = remote_url
        .as_deref()
        .and_then(git_cli::extract_https_host_from_url);
    let (id_opt, source) = resolve_identity_source_for_repo_with_host(
        &cfg,
        &path,
        remote.as_deref(),
        https_host.as_deref(),
    );
    let identity = id_opt.and_then(|id| cfg.identities.iter().find(|i| i.id == id).cloned());
    let (identity_host, identity_account) = identity
        .as_ref()
        .map(identity_auth_host)
        .unwrap_or((None, None));
    let remote_host = remote_url
        .as_deref()
        .and_then(git_cli::extract_host_from_url);
    let host_mismatch = match (&identity_host, &remote_host) {
        (Some(ih), Some(rh)) => normalize_host(ih) != normalize_host(rh),
        _ => false,
    };
    Ok(EffectiveIdentity {
        identity,
        source,
        identity_host,
        identity_account,
        remote_host,
        host_mismatch,
    })
}

#[tauri::command]
pub async fn ls_remote_sha(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: String,
    ref_name: String,
) -> AppResult<Option<String>> {
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::ls_remote_sha(
            &path,
            &remote,
            &ref_name,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await
}

#[tauri::command]
pub async fn push_refspec(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: String,
    refspec: String,
    force_with_lease: Option<String>,
) -> AppResult<String> {
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    let path_for_blocking = path.clone();
    let remote_for_blocking = remote.clone();
    let refspec_for_blocking = refspec.clone();
    let lease_for_blocking = force_with_lease.clone();
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::push_refspec(
            &path_for_blocking,
            &remote_for_blocking,
            &refspec_for_blocking,
            lease_for_blocking.as_deref(),
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await?;
    config::append_audit(&format!(
        "push_refspec {} remote={} refspec={}",
        path.display(),
        remote,
        refspec,
    ))?;
    Ok(out)
}

#[tauri::command]
pub fn rev_list_pending(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    range: String,
) -> AppResult<Vec<String>> {
    git_cli::rev_list_pending(&path, &range)
}

#[tauri::command]
pub fn is_ancestor(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    maybe_ancestor: String,
    descendant: String,
) -> AppResult<bool> {
    git_cli::is_ancestor(&path, &maybe_ancestor, &descendant)
}

#[tauri::command]
pub async fn ls_remote_url(
    state: State<'_, ConfigState>,
    path: PathBuf,
    url: String,
    ref_name: String,
) -> AppResult<Option<String>> {
    let cfg = snapshot_config(&state)?;
    // Raw-URL preflight: no remote name to key a per-remote override on. The
    // URL's host still goes in, so this answers as fetch would for that host.
    let https_host = git_cli::extract_https_host_from_url(&url);
    let (identity, _) =
        resolve_identity_source_for_repo_with_host(&cfg, &path, None, https_host.as_deref());
    with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, Some(&url));
        git_cli::ls_remote_url(
            &path,
            &url,
            &ref_name,
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await
}

/// Continue a conflict-paused operation. Resolves the repo identity (repo
/// override → workspace default) for the commit it creates + signing, mirroring
/// `commit`.
#[tauri::command]
pub fn continue_operation(
    state: State<'_, ConfigState>,
    path: PathBuf,
    kind: String,
) -> AppResult<String> {
    let cfg = snapshot_config(&state)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &path, None);
    let author = name.zip(email);
    let author_ref = author.as_ref().map(|(n, e)| (n.as_str(), e.as_str()));
    let out = git_cli::continue_operation(&path, &kind, author_ref, sign.as_ref())?;
    config::append_audit(&format!(
        "operation.continue {} kind={} signed={}",
        path.display(),
        kind,
        sign.is_some()
    ))?;
    Ok(out)
}

/// Abort a conflict-paused operation. Returns an optional note if a leftover
/// autostash was found (so the user can recover stashed changes).
/// Drop the commit a paused operation is stuck on and continue with the rest.
/// Audit-logged like any other history-altering op — skipping a commit is a
/// decision worth being able to look up later.
#[tauri::command]
pub fn skip_operation(path: PathBuf, kind: String) -> AppResult<()> {
    let canon = std::fs::canonicalize(&path)?;
    git_cli::skip_operation(&canon, &kind)?;
    config::append_audit(&format!("op.skip {} kind={}", canon.display(), kind))?;
    Ok(())
}

#[tauri::command]
pub fn abort_operation(path: PathBuf, kind: String) -> AppResult<Option<String>> {
    let note = git_cli::abort_operation(&path, &kind)?;
    config::append_audit(&format!("operation.abort {} kind={}", path.display(), kind))?;
    Ok(note)
}

/// Resolve a conflicted file by taking one side ("ours" | "theirs"). Stages the
/// result, so the file leaves the conflicted set.
#[tauri::command]
pub fn resolve_conflict_side(path: PathBuf, file: String, side: String) -> AppResult<()> {
    git_cli::resolve_conflict_side(&path, &file, &side)?;
    config::append_audit(&format!(
        "conflict.resolve {} file={} side={}",
        path.display(),
        file,
        side
    ))?;
    Ok(())
}

/// True if a file still has conflict markers — the "Mark resolved" guard.
#[tauri::command]
pub fn has_conflict_markers(path: PathBuf, file: String) -> AppResult<bool> {
    git_cli::has_conflict_markers(&path, &file)
}

#[tauri::command]
pub fn revert_create_commit(
    state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
    identity_id: Option<uuid::Uuid>,
) -> AppResult<()> {
    // Resolve identity exactly like commit().
    let guard = state
        .0
        .lock()
        .map_err(|_| crate::error::AppError::Config("config mutex poisoned".into()))?;
    let cfg = guard.clone();
    drop(guard);
    let canon = std::fs::canonicalize(&path)?;
    let mut name: Option<String> = None;
    let mut email: Option<String> = None;
    if let Some(id) = identity_id {
        if let Some(i) = cfg.identities.iter().find(|i| i.id == id) {
            name = Some(i.display_name.clone());
            email = Some(i.email.clone());
        }
    }
    if name.is_none() {
        'outer: for ws in &cfg.workspaces {
            for repo in &ws.repositories {
                if repo.path == canon {
                    let id_id = repo.identity_override_id.or(ws.default_identity_id);
                    if let Some(id) = id_id {
                        if let Some(i) = cfg.identities.iter().find(|i| i.id == id) {
                            name = Some(i.display_name.clone());
                            email = Some(i.email.clone());
                        }
                    }
                    break 'outer;
                }
            }
        }
    }
    git_cli::revert_create_commit(&canon, &sha, name.as_deref(), email.as_deref())?;
    config::append_audit(&format!("revert.new_commit {} {}", canon.display(), sha))?;
    Ok(())
}

#[tauri::command]
pub async fn revert_rewrite_history(
    state: State<'_, ConfigState>,
    path: PathBuf,
    target_sha: String,
    remote: String,
    branch: String,
    expected_remote_sha: String,
) -> AppResult<String> {
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    // Proactive refresh only: this op does a local `reset --hard` before the
    // force-push, so a blind reactive retry of the whole closure isn't safe.
    if let Some(id) = identity {
        let _ = crate::token_refresh::ensure_fresh_token(&state, id, false).await;
    }
    let path_blk = path.clone();
    let target_blk = target_sha.clone();
    let remote_blk = remote.clone();
    let branch_blk = branch.clone();
    let expected_blk = expected_remote_sha.clone();
    let (head_before, push_out) = run_blocking(move || -> AppResult<(String, String)> {
        let head_before = git_cli::current_head_sha(&path_blk)?;
        // Reset locally to the commit *before* the target — drops target_sha from history.
        let parent_ref = format!("{}^", target_blk);
        git_cli::reset_hard(&path_blk, &parent_ref)?;
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        let push_out = git_cli::push_force_with_lease(
            &path_blk,
            &remote_blk,
            &branch_blk,
            &expected_blk,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )?;
        Ok((head_before, push_out))
    })
    .await?;
    config::append_audit(&format!(
        "revert.rewrite_history.local_reset {} target={} before={}",
        path.display(),
        target_sha,
        head_before
    ))?;
    config::append_audit(&format!(
        "revert.rewrite_history.push_force {} remote={} branch={} expected={}",
        path.display(),
        remote,
        branch,
        expected_remote_sha
    ))?;
    Ok(push_out)
}

/// Reset the current branch hard to an exact, previously-captured sha.
/// The undo primitive for squash/reorder/revert toasts — reflog `HEAD@{1}`
/// (what `undo_last_op` uses) is WRONG after a rebase, which writes many
/// reflog entries and would land mid-rebase instead of at the pre-op tip.
#[tauri::command]
pub fn reset_to_sha(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
) -> AppResult<String> {
    let was = git_cli::current_head_sha(&path)?;
    git_cli::reset_hard(&path, &sha)?;
    config::append_audit(&format!(
        "reset_to_sha {} was={} now={}",
        path.display(),
        was,
        sha
    ))?;
    Ok(sha)
}

#[tauri::command]
pub fn undo_last_op(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<String> {
    // Replay the previous HEAD via reflog. Safe one-deep undo for the most
    // recent write op (commit / revert / reset).
    let head_now = git_cli::current_head_sha(&path)?;
    let target = git_cli::current_head_sha(&path)
        .and_then(|_| Ok(())).ok();
    let _ = target;
    let prev = crate::git_cli::run_git_str(&path, &["rev-parse", "HEAD@{1}"])?;
    let prev = prev.trim();
    git_cli::reset_hard(&path, prev)?;
    config::append_audit(&format!(
        "undo_last_op {} was={} now={}",
        path.display(),
        head_now,
        prev
    ))?;
    Ok(prev.to_string())
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UndoneCommit {
    pub sha: String,
    pub summary: String,
    pub body: String,
}

#[tauri::command]
pub fn undo_tip_commit(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<UndoneCommit> {
    // Mirrors GitHub Desktop's "Undo" button: move HEAD back one commit
    // with `git reset --mixed` so the commit's changes come back to the
    // working tree as unstaged edits, and return the commit's message so
    // the UI can re-populate the composer.
    let head_now = git_cli::current_head_sha(&path)?;
    let (summary, body) = git_cli::read_commit_subject_body(&path, "HEAD")?;
    let has_parent = git_cli::run_git_str(&path, &["rev-parse", "--verify", "HEAD^"]).is_ok();
    if has_parent {
        git_cli::reset_mixed(&path, "HEAD^")?;
    } else {
        // Initial commit: no parent to reset onto. Return to the unborn-HEAD
        // state by deleting the branch ref HEAD points at, then empty the
        // index so the commit's files reappear in the working tree (matching
        // the --mixed semantics of the normal undo path). The reflog at
        // `.git/logs/HEAD` is untouched, so HEAD@{1} still resolves for the
        // UndoToast round-trip.
        let branch_ref = git_cli::run_git_str(&path, &["symbolic-ref", "HEAD"])?;
        let branch_ref = branch_ref.trim();
        git_cli::run_git_str(&path, &["update-ref", "-d", branch_ref])?;
        git_cli::run_git_str(&path, &["read-tree", "--empty"])?;
    }
    config::append_audit(&format!("undo_tip_commit {} was={}", path.display(), head_now))?;
    Ok(UndoneCommit {
        sha: head_now,
        summary,
        body,
    })
}

#[tauri::command]
pub fn add_remote(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    url: String,
) -> AppResult<()> {
    git_cli::add_remote(&path, &name, &url)?;
    config::append_audit(&format!("remote.add {} {} {}", path.display(), name, url))?;
    Ok(())
}

#[tauri::command]
pub fn remove_remote(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
) -> AppResult<()> {
    git_cli::remove_remote(&path, &name)?;
    config::append_audit(&format!("remote.remove {} {}", path.display(), name))?;
    Ok(())
}

#[tauri::command]
pub fn rename_remote(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    old_name: String,
    new_name: String,
) -> AppResult<()> {
    git_cli::rename_remote(&path, &old_name, &new_name)?;
    config::append_audit(&format!(
        "remote.rename {} {} -> {}",
        path.display(),
        old_name,
        new_name
    ))?;
    Ok(())
}

#[tauri::command]
pub fn set_remote_fetch_url(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    url: String,
) -> AppResult<()> {
    git_cli::set_remote_fetch_url(&path, &name, &url)?;
    config::append_audit(&format!(
        "remote.set_fetch_url {} {} {}",
        path.display(),
        name,
        url
    ))?;
    Ok(())
}

#[tauri::command]
pub fn add_remote_push_url(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    url: String,
) -> AppResult<()> {
    git_cli::add_extra_push_url(&path, &name, &url)?;
    config::append_audit(&format!(
        "remote.add_push_url {} {} {}",
        path.display(),
        name,
        url
    ))?;
    Ok(())
}

#[tauri::command]
pub fn remove_remote_push_url(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    url: String,
) -> AppResult<()> {
    git_cli::remove_remote_push_url(&path, &name, &url)?;
    config::append_audit(&format!(
        "remote.remove_push_url {} {} {}",
        path.display(),
        name,
        url
    ))?;
    Ok(())
}

#[tauri::command]
pub fn switch_branch(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
) -> AppResult<()> {
    git_cli::switch_branch(&path, &name)?;
    config::append_audit(&format!("branch.switch {} {}", path.display(), name))?;
    Ok(())
}

/// Add the repo to git's global safe.directory list — the fix for the
/// "detected dubious ownership" refusal. Explicit user action only (the
/// trust card's button); audit-logged like every global-gitconfig write.
#[tauri::command]
pub fn trust_repo_directory(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<()> {
    git_cli::add_safe_directory(&path)?;
    config::append_audit(&format!(
        "repo.trust_safe_directory {}",
        path.display()
    ))?;
    Ok(())
}

/// Remove a stale `.git/config.lock` that wedges config writes after a git
/// process crashed. User-initiated recovery (the UI confirms first). Returns
/// whether a lock file was actually removed.
#[tauri::command]
pub fn clear_config_lock(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<bool> {
    let removed = git_cli::clear_config_lock(&path)?;
    config::append_audit(&format!(
        "repo.clear_config_lock {} removed={}",
        path.display(),
        removed
    ))?;
    Ok(removed)
}

/// Permanent-delete fallback for a failed Trash move — see
/// `git_cli::delete_untracked_permanently` for the guards.
#[tauri::command]
pub fn discard_untracked_permanently(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    file: String,
) -> AppResult<()> {
    git_cli::delete_untracked_permanently(&path, &file)?;
    config::append_audit(&format!(
        "changes.discard_permanent {} {}",
        path.display(),
        file
    ))?;
    Ok(())
}

/// Pre-commit sanity probe: staged conflict markers + files over 100 MB
/// (GitHub's hard push limit; other providers vary but 100 MB is a sane
/// universal warning line). Read-only, no audit.
#[tauri::command]
pub fn precommit_warnings(path: PathBuf) -> AppResult<git_cli::PrecommitWarnings> {
    const SIZE_THRESHOLD: u64 = 100 * 1024 * 1024;
    git_cli::staged_precommit_warnings(&path, SIZE_THRESHOLD)
}

/// "Reset to commit…" from the history context menu: `git reset --mixed`
/// so the undone commits' changes come back as unstaged edits (nothing is
/// lost — unlike reset_to_sha, which is the --hard undo primitive for
/// toast-undo flows).
#[tauri::command]
pub fn reset_to_commit(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
) -> AppResult<()> {
    let was = git_cli::current_head_sha(&path)?;
    git_cli::reset_mixed(&path, &sha)?;
    config::append_audit(&format!(
        "reset.mixed {} was={} now={}",
        path.display(),
        was,
        sha
    ))?;
    Ok(())
}

/// Read-only merge preview — predicts conflicts via `git merge-tree`
/// without touching the working tree. Never audit-logged (no mutation)
/// and never blocking: unsupported git falls back to `known: false`.
#[tauri::command]
pub fn merge_preflight(path: PathBuf, branch: String) -> AppResult<git_cli::MergePreflight> {
    git_cli::merge_preflight(&path, &branch)
}

/// Dirty-tree-aware branch switch: `action` says whether the working
/// changes ride along ("bring") or stay stashed on the source branch
/// ("leave"). Falls back to a plain switch when the tree is clean, so
/// callers don't need a fresh status to pick the right command.
#[tauri::command]
pub fn switch_branch_dirty(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    action: git_cli::DirtySwitchAction,
) -> AppResult<git_cli::DirtySwitchOutcome> {
    let result = git_cli::switch_branch_with_changes(&path, &name, action)?;
    config::append_audit(&format!(
        "branch.switch_dirty {} {} action={:?} outcome={}",
        path.display(),
        name,
        action,
        result.outcome
    ))?;
    Ok(result)
}

#[tauri::command]
pub fn read_gitignore(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<String> {
    git_cli::read_gitignore(&path)
}

#[tauri::command]
pub fn write_gitignore(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    content: String,
) -> AppResult<()> {
    git_cli::write_gitignore(&path, &content)?;
    config::append_audit(&format!(".gitignore.write {} ({} bytes)", path.display(), content.len()))?;
    Ok(())
}

#[tauri::command]
pub fn append_gitignore_patterns(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    patterns: Vec<String>,
) -> AppResult<usize> {
    let added = git_cli::append_gitignore_patterns(&path, &patterns)?;
    config::append_audit(&format!(
        ".gitignore.append {} added={}/{} ",
        path.display(),
        added,
        patterns.len()
    ))?;
    Ok(added)
}

#[tauri::command]
pub fn get_repo_git_user(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<RepoGitUser> {
    git_cli::get_repo_git_user(&path)
}

#[tauri::command]
pub fn set_repo_git_user(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: Option<String>,
    email: Option<String>,
) -> AppResult<()> {
    git_cli::set_repo_git_user(&path, name.as_deref(), email.as_deref())?;
    config::append_audit(&format!(
        "git.config.local {} name={} email={}",
        path.display(),
        name.as_deref().unwrap_or("<unset>"),
        email.as_deref().unwrap_or("<unset>"),
    ))?;
    Ok(())
}

#[tauri::command]
pub fn checkout_sha(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
) -> AppResult<()> {
    git_cli::checkout_sha(&path, &sha)?;
    config::append_audit(&format!("checkout_sha {} {}", path.display(), sha))?;
    Ok(())
}

/// Checkout a commit (detached HEAD) carrying a dirty working tree through a
/// stash. Invoked only after a plain `checkout_sha` refused with the
/// local-overwrite error and the user opted to stash-and-continue.
#[tauri::command]
pub fn checkout_sha_stashed(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
) -> AppResult<git_cli::DirtySwitchOutcome> {
    let outcome = git_cli::checkout_sha_with_stash(&path, &sha)?;
    config::append_audit(&format!(
        "checkout_sha_stashed {} {} outcome={}",
        path.display(),
        sha,
        outcome.outcome
    ))?;
    Ok(outcome)
}

#[tauri::command]
pub fn cherry_pick_commit(
    state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
    identity_id: Option<uuid::Uuid>,
) -> AppResult<()> {
    // Resolve identity exactly like revert_create_commit / commit:
    //   commit-time override → repo override → workspace default → git config fallback.
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    git_cli::cherry_pick(&canon, &sha, name.as_deref(), email.as_deref(), sign.as_ref())?;
    config::append_audit(&format!(
        "cherry_pick {} {} signed={}",
        canon.display(),
        sha,
        sign.is_some()
    ))?;
    Ok(())
}

#[tauri::command]
pub fn create_branch(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    base: Option<String>,
    switch_to_new: Option<bool>,
) -> AppResult<()> {
    git_cli::create_branch(&path, &name, base.as_deref(), switch_to_new.unwrap_or(true))?;
    config::append_audit(&format!("branch.create {} {}", path.display(), name))?;
    Ok(())
}

/// Start a new orphan branch (fresh, history-less root). Refuses on a dirty
/// tree — see `git_cli::create_orphan_branch`.
#[tauri::command]
pub fn create_orphan_branch(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
) -> AppResult<()> {
    git_cli::create_orphan_branch(&path, &name)?;
    config::append_audit(&format!("branch.create_orphan {} {}", path.display(), name))?;
    Ok(())
}

#[tauri::command]
pub fn delete_branch(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    force: Option<bool>,
) -> AppResult<()> {
    let force = force.unwrap_or(false);
    git_cli::delete_branch(&path, &name, force)?;
    config::append_audit(&format!(
        "branch.delete {} {} force={}",
        path.display(),
        name,
        force
    ))?;
    Ok(())
}

/// Delete a branch on a remote (`git push <remote> --delete <branch>`).
/// Resolves identity / ssh / TLS exactly like `push` so credentialed forges
/// work, and goes through `with_token_refresh` so an expiring OAuth token is
/// refreshed before the push. `branch` is the short server-side ref name.
#[tauri::command]
pub async fn delete_remote_branch(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: String,
    branch: String,
) -> AppResult<String> {
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    let path_b = path.clone();
    let remote_b = remote.clone();
    let branch_b = branch.clone();
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::delete_remote_branch(
            &path_b,
            &remote_b,
            &branch_b,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await?;
    config::append_audit(&format!(
        "branch.delete_remote {} {} {}",
        path.display(),
        remote,
        branch
    ))?;
    Ok(out)
}

#[tauri::command]
pub fn rename_branch(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    old_name: String,
    new_name: String,
) -> AppResult<()> {
    git_cli::rename_branch(&path, &old_name, &new_name)?;
    config::append_audit(&format!(
        "branch.rename {} {} -> {}",
        path.display(),
        old_name,
        new_name
    ))?;
    Ok(())
}

#[tauri::command]
pub fn merge_branch(
    state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    no_ff: Option<bool>,
    // When the plain merge refuses with "local changes would be overwritten",
    // the UI re-invokes with autostash=true to stash → merge → re-apply.
    autostash: Option<bool>,
) -> AppResult<String> {
    let no_ff = no_ff.unwrap_or(false);
    let autostash = autostash.unwrap_or(false);
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (id_name, id_email, sign) = resolve_identity_sign(&cfg, &canon, None);
    let author = id_name.zip(id_email);
    let author_ref = author.as_ref().map(|(n, e)| (n.as_str(), e.as_str()));
    let out = git_cli::merge_branch(&canon, &name, no_ff, autostash, author_ref, sign.as_ref())?;
    config::append_audit(&format!(
        "branch.merge {} {} no_ff={} autostash={} signed={}",
        canon.display(),
        name,
        no_ff,
        autostash,
        sign.is_some()
    ))?;
    Ok(out)
}

/// Squash-merge a branch into HEAD: stages the combined changes and returns a
/// suggested commit message. No commit is created here (that's why there's no
/// identity/sign resolution) — the user commits afterward through the normal
/// path, which applies identity + signing like any other commit.
#[tauri::command]
pub fn merge_squash(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
) -> AppResult<git_cli::SquashMergeResult> {
    let canon = std::fs::canonicalize(&path)?;
    let out = git_cli::merge_squash(&canon, &name)?;
    config::append_audit(&format!(
        "branch.merge_squash {} {} conflicted={} up_to_date={}",
        canon.display(),
        name,
        out.conflicted,
        out.already_up_to_date
    ))?;
    Ok(out)
}

/// Rebase the current branch onto another branch. On conflict the rebase
/// stays paused for the existing continue/abort surface. Signing + committer
/// identity resolved exactly like the sequencer commands.
#[tauri::command]
pub fn rebase_onto(
    state: State<'_, ConfigState>,
    path: PathBuf,
    onto: String,
) -> AppResult<git_cli::RebaseResult> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (id_name, id_email, sign) = resolve_identity_sign(&cfg, &canon, None);
    let author = id_name.zip(id_email);
    let author_ref = author.as_ref().map(|(n, e)| (n.as_str(), e.as_str()));
    let out = git_cli::rebase_onto(&canon, &onto, author_ref, sign.as_ref())?;
    config::append_audit(&format!(
        "branch.rebase_onto {} onto={} conflicted={} up_to_date={} signed={}",
        canon.display(),
        onto,
        out.conflicted,
        out.already_up_to_date,
        sign.is_some()
    ))?;
    Ok(out)
}

#[tauri::command]
pub fn check_git_available() -> AppResult<String> {
    let out = git_cli::git_command()
        .arg("--version")
        .output()
        .map_err(|e| crate::error::AppError::Git(format!("git not found: {}", e)))?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(v)
}

#[tauri::command]
pub fn init_repo(_state: State<'_, ConfigState>, path: PathBuf) -> AppResult<PathBuf> {
    git_cli::init_repo(&path)?;
    let canon = std::fs::canonicalize(&path)?;
    config::append_audit(&format!("repo.init {}", canon.display()))?;
    Ok(canon)
}

#[tauri::command]
pub async fn clone_repo(
    state: State<'_, ConfigState>,
    registry: State<'_, Arc<CloneRegistry>>,
    app: AppHandle,
    flow_id: String,
    url: String,
    target_dir: PathBuf,
    identity_id: Option<Uuid>,
) -> AppResult<PathBuf> {
    let flow_uuid = Uuid::parse_str(&flow_id)
        .map_err(|e| crate::error::AppError::Config(format!("bad flow_id: {}", e)))?;
    let cfg = snapshot_config(&state)?;
    // URL-tab clones arrive with no identity bound. Without one the askpass
    // shim is never installed and git falls back to system credential
    // helpers that know nothing about our tokens — so infer the signed-in
    // identity matching the URL's host (https only; ssh keeps its own path).
    // An explicit choice that has since been deleted, or that holds no credential,
    // would clear git's helpers and leave askpass nothing to serve. Treat it as no
    // choice, so a signed-in account for the host still answers.
    let identity_id = identity_id.filter(|id| {
        cfg.identities
            .iter()
            .find(|i| i.id == *id)
            .is_some_and(crate::identity_resolve::holds_credential)
    });
    let inferred = if identity_id.is_none() {
        git_cli::extract_https_host_from_url(&url)
            .and_then(|h| crate::identity_resolve::pick_identity_for_host(&cfg, &h))
    } else {
        None
    };
    let effective_id = identity_id.or(inferred);
    // Proactive refresh only: a streaming clone writes a partial target dir +
    // emits a progress stream, so a blind reactive retry isn't safe.
    if let Some(id) = effective_id {
        let _ = crate::token_refresh::ensure_fresh_token(&state, id, false).await;
    }
    let registry_for_task = Arc::clone(&*registry);
    let url_blk = url.clone();
    let target_blk = target_dir.clone();
    let app_blk = app.clone();
    let canon = run_blocking(move || {
        let tls_insecure = resolve_tls_insecure(&cfg, Some(&url_blk));
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, effective_id);
        clone_progress::run_streaming_clone(
            app_blk,
            flow_uuid,
            &url_blk,
            &target_blk,
            effective_id,
            ssh_cmd,
            tls_insecure,
            registry_for_task,
        )
    })
    .await?;
    config::append_audit(&format!(
        "repo.clone {} -> {} identity={}{}",
        url,
        canon.display(),
        effective_id
            .map(|i| i.to_string())
            .unwrap_or_else(|| "<none>".into()),
        if inferred.is_some() { " (inferred)" } else { "" }
    ))?;
    Ok(canon)
}

/// The identity a URL-tab clone would infer for `url` (host-matched against
/// signed-in identities), so CloneDialog can show "will authenticate as X"
/// before the attempt. Read-only; returns None for ssh/scp URLs and hosts
/// with no signed-in identity.
#[tauri::command]
pub fn resolve_identity_for_url(
    state: State<'_, ConfigState>,
    url: String,
) -> AppResult<Option<crate::config::Identity>> {
    let cfg = snapshot_config(&state)?;
    Ok(git_cli::extract_https_host_from_url(&url)
        .and_then(|h| crate::identity_resolve::pick_identity_for_host(&cfg, &h))
        .and_then(|id| cfg.identities.into_iter().find(|i| i.id == id)))
}

/// Every signed-in identity that could authenticate this URL, best first.
///
/// The head is what `resolve_identity_for_url` returns and what the backend
/// will use if the caller says nothing. The rest is what makes two accounts
/// on one forge usable: the clone dialog turns a list of more than one into a
/// picker instead of an assertion.
#[tauri::command]
pub fn list_identities_for_url(
    state: State<'_, ConfigState>,
    url: String,
) -> AppResult<Vec<crate::config::Identity>> {
    let cfg = snapshot_config(&state)?;
    Ok(git_cli::extract_https_host_from_url(&url)
        .map(|h| {
            crate::identity_resolve::identities_for_host(&cfg, &h)
                .into_iter()
                .cloned()
                .collect()
        })
        .unwrap_or_default())
}

#[tauri::command]
pub fn cancel_clone(
    registry: State<'_, Arc<CloneRegistry>>,
    flow_id: String,
) -> AppResult<bool> {
    let flow_uuid = Uuid::parse_str(&flow_id)
        .map_err(|e| crate::error::AppError::Config(format!("bad flow_id: {}", e)))?;
    Ok(registry.cancel(&flow_uuid))
}

#[tauri::command]
pub fn list_stashes(_state: State<'_, ConfigState>, path: PathBuf) -> AppResult<Vec<StashEntry>> {
    git_cli::stash_list(&path)
}

#[tauri::command]
pub fn stash_push(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    message: Option<String>,
    include_untracked: Option<bool>,
    // The repo's private exclude-from-commit list, passed by the caller that
    // already has it loaded. Those files stay in the working tree.
    exclude_paths: Option<Vec<String>>,
    // When non-empty, stash only these paths ("stash the files I selected").
    include_paths: Option<Vec<String>>,
) -> AppResult<bool> {
    let include_untracked = include_untracked.unwrap_or(false);
    let exclude_paths = exclude_paths.unwrap_or_default();
    let include_paths = include_paths.unwrap_or_default();
    let created = git_cli::stash_push(
        &path,
        message.as_deref(),
        include_untracked,
        &exclude_paths,
        &include_paths,
    )?;
    // `false` means git recorded nothing — every dirty file was on the
    // exclude list, or the only dirtiness was something stash won't take.
    // The caller has to say so: the dialog just promised a clean tree.
    config::append_audit(&format!(
        "stash.push {} msg={} excluded={} paths={} created={}",
        path.display(),
        message.as_deref().unwrap_or("<none>"),
        exclude_paths.len(),
        if include_paths.is_empty() {
            "<all>".to_string()
        } else {
            include_paths.len().to_string()
        },
        created.is_some()
    ))?;
    Ok(created.is_some())
}

// ===== Worktrees =====

#[tauri::command]
pub fn list_worktrees(
    _state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<Vec<crate::git_cli::WorktreeEntry>> {
    git_cli::list_worktrees(&path)
}

#[tauri::command]
pub fn add_worktree(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    worktree_path: PathBuf,
    new_branch: Option<String>,
    commitish: Option<String>,
) -> AppResult<()> {
    check_repo_path_alive(&path)?;
    git_cli::add_worktree(
        &path,
        &worktree_path,
        new_branch.as_deref(),
        commitish.as_deref(),
    )?;
    config::append_audit(&format!(
        "worktree.add {} at={} branch={}",
        path.display(),
        worktree_path.display(),
        new_branch.as_deref().unwrap_or("<existing>")
    ))?;
    Ok(())
}

#[tauri::command]
pub fn remove_worktree(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    worktree_path: PathBuf,
    force: Option<bool>,
) -> AppResult<()> {
    let force = force.unwrap_or(false);
    git_cli::remove_worktree(&path, &worktree_path, force)?;
    config::append_audit(&format!(
        "worktree.remove {} at={} force={}",
        path.display(),
        worktree_path.display(),
        force
    ))?;
    Ok(())
}

#[tauri::command]
pub fn prune_worktrees(_state: State<'_, ConfigState>, path: PathBuf) -> AppResult<()> {
    git_cli::prune_worktrees(&path)?;
    config::append_audit(&format!("worktree.prune {}", path.display()))?;
    Ok(())
}

/// Where a branch is already checked out, if anywhere other than here.
/// Read-only; used to explain git's refusal before the user hits it.
#[tauri::command]
pub fn branch_checked_out_elsewhere(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    branch: String,
) -> AppResult<Option<PathBuf>> {
    git_cli::branch_checked_out_elsewhere(&path, &branch)
}

/// Read-only stash inspection for the viewer dialog — no audit (no
/// mutation), reuses the FileDiff shape the DiffView already renders.
#[tauri::command]
pub fn stash_show(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
) -> AppResult<Vec<crate::git_cli::FileDiff>> {
    git_cli::stash_show_patch(&path, &sha)
}

// The stash mutations address their target by commit id, not by the
// `stash@{n}` position the UI happened to render — see
// `git_cli::resolve_stash_ref`. The short sha is also a more useful audit
// record than an index that means nothing after the next push.
#[tauri::command]
pub fn stash_rename(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
    message: String,
) -> AppResult<()> {
    git_cli::stash_rename(&path, &sha, &message)?;
    config::append_audit(&format!(
        "stash.rename {} sha={} msg={}",
        path.display(),
        &sha[..sha.len().min(12)],
        message.trim()
    ))?;
    Ok(())
}

#[tauri::command]
pub fn stash_pop(_state: State<'_, ConfigState>, path: PathBuf, sha: String) -> AppResult<()> {
    git_cli::stash_pop(&path, &sha)?;
    config::append_audit(&format!(
        "stash.pop {} sha={}",
        path.display(),
        &sha[..sha.len().min(12)]
    ))?;
    Ok(())
}

#[tauri::command]
pub fn restore_left_stash(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    sha: String,
    branch: String,
) -> AppResult<()> {
    git_cli::restore_left_stash(&path, &sha, &branch)?;
    config::append_audit(&format!(
        "stash.restore_left {} branch={} sha={}",
        path.display(),
        branch,
        &sha[..sha.len().min(12)]
    ))?;
    Ok(())
}

#[tauri::command]
pub fn stash_apply(_state: State<'_, ConfigState>, path: PathBuf, sha: String) -> AppResult<()> {
    git_cli::stash_apply(&path, &sha)?;
    config::append_audit(&format!(
        "stash.apply {} sha={}",
        path.display(),
        &sha[..sha.len().min(12)]
    ))?;
    Ok(())
}

#[tauri::command]
pub fn stash_drop(_state: State<'_, ConfigState>, path: PathBuf, sha: String) -> AppResult<()> {
    git_cli::stash_drop(&path, &sha)?;
    config::append_audit(&format!(
        "stash.drop {} sha={}",
        path.display(),
        &sha[..sha.len().min(12)]
    ))?;
    Ok(())
}

/// Audit wording for a multi-commit operation, so the log says whether the
/// run finished or is sitting paused on a conflict. Without it, a paused
/// operation and a clean one leave identical entries.
fn outcome_label(o: &git_cli::SequencerOutcome) -> &'static str {
    if o.conflicted {
        "conflicted"
    } else {
        "applied"
    }
}

/// Cherry-pick multiple commits onto the current branch. SHAs must
/// already be sorted in apply order (oldest first) — the UI does this.
/// Wraps `git_cli::cherry_pick_multi`; on conflict, the operation is
/// aborted so the working tree returns to its pre-op state.
#[tauri::command]
pub fn cherry_pick_commits(
    state: State<'_, ConfigState>,
    path: PathBuf,
    shas: Vec<String>,
    identity_id: Option<Uuid>,
) -> AppResult<git_cli::SequencerOutcome> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    let outcome = git_cli::cherry_pick_multi(
        &canon,
        &shas,
        name.as_deref(),
        email.as_deref(),
        sign.as_ref(),
    )?;
    config::append_audit(&format!(
        "cherry_pick_multi {} count={} first={} signed={} outcome={}",
        canon.display(),
        shas.len(),
        shas.first().map(String::as_str).unwrap_or("<none>"),
        sign.is_some(),
        outcome_label(&outcome)
    ))?;
    Ok(outcome)
}

/// Cherry-pick a set of commits onto a different branch. Requires a clean
/// working tree; switches to `target_branch`, applies the picks, and on
/// failure restores the original branch. The UI exposes this when the
/// user selects "Cherry-pick N commits → <other branch>" in the dialog.
#[tauri::command]
pub fn cherry_pick_commits_to_branch(
    state: State<'_, ConfigState>,
    path: PathBuf,
    target_branch: String,
    shas: Vec<String>,
    identity_id: Option<Uuid>,
) -> AppResult<git_cli::SequencerOutcome> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    let outcome = git_cli::cherry_pick_to_branch(
        &canon,
        &target_branch,
        &shas,
        name.as_deref(),
        email.as_deref(),
        sign.as_ref(),
    )?;
    config::append_audit(&format!(
        "cherry_pick_to_branch {} -> {} count={} signed={} outcome={}",
        canon.display(),
        target_branch,
        shas.len(),
        sign.is_some(),
        outcome_label(&outcome)
    ))?;
    Ok(outcome)
}

/// Squash the selected commits into a single commit using interactive
/// rebase. The oldest selected commit becomes the squash target; later
/// selected commits are pulled adjacent (mirrors GitHub Desktop's
/// "squash N commits" behaviour). `message` is the pre-authored combined
/// commit message that gets injected via GIT_EDITOR. On failure, the
/// rebase is aborted.
#[tauri::command]
pub fn squash_commits_cmd(
    state: State<'_, ConfigState>,
    path: PathBuf,
    shas: Vec<String>,
    message: String,
    identity_id: Option<Uuid>,
) -> AppResult<git_cli::SequencerOutcome> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    let outcome = git_cli::squash_commits(
        &canon,
        &shas,
        &message,
        name.as_deref(),
        email.as_deref(),
        sign.as_ref(),
    )?;
    config::append_audit(&format!(
        "squash {} count={} target={} signed={} outcome={}",
        canon.display(),
        shas.len(),
        shas.first().map(String::as_str).unwrap_or("<none>"),
        sign.is_some(),
        outcome_label(&outcome)
    ))?;
    Ok(outcome)
}

/// Run an interactive rebase with a per-commit action for each entry.
///
/// `entries` are in apply order (oldest first). Anything between the oldest
/// entry's parent and HEAD that is not listed is picked unchanged.
///
/// An `edit` entry reports `conflicted: true` — from the UI's point of view a
/// deliberate stop and a conflict are the same state, and the conflict banner
/// already drives both.
#[tauri::command]
pub fn rebase_todo(
    state: State<'_, ConfigState>,
    path: PathBuf,
    entries: Vec<git_cli::TodoEntry>,
    identity_id: Option<Uuid>,
) -> AppResult<git_cli::SequencerOutcome> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    // Audit before running: this rewrites history, and the record of what was
    // asked for is worth having even if the run then fails.
    config::append_audit(&format!(
        "rebase_todo {} actions=[{}] signed={}",
        canon.display(),
        entries
            .iter()
            .map(|e| format!(
                "{:?}:{}",
                e.action,
                &e.sha[..e.sha.len().min(8)]
            ))
            .collect::<Vec<_>>()
            .join(","),
        sign.is_some()
    ))?;
    let outcome = git_cli::rebase_todo(
        &canon,
        &entries,
        name.as_deref(),
        email.as_deref(),
        sign.as_ref(),
    )?;
    config::append_audit(&format!(
        "rebase_todo {} outcome={}",
        canon.display(),
        outcome_label(&outcome)
    ))?;
    Ok(outcome)
}

/// Reorder the selected commits among their original log positions.
/// `sorted_original_shas` is the selection in log order (oldest first);
/// `new_order_shas` is the same set in the user's desired order.
/// Non-selected commits keep their position. On failure, the rebase is
/// aborted.
#[tauri::command]
pub fn reorder_commits_cmd(
    state: State<'_, ConfigState>,
    path: PathBuf,
    sorted_original_shas: Vec<String>,
    new_order_shas: Vec<String>,
    identity_id: Option<Uuid>,
) -> AppResult<git_cli::SequencerOutcome> {
    let cfg = snapshot_config(&state)?;
    let canon = std::fs::canonicalize(&path)?;
    let (name, email, sign) = resolve_identity_sign(&cfg, &canon, identity_id);
    let outcome = git_cli::reorder_commits(
        &canon,
        &sorted_original_shas,
        &new_order_shas,
        name.as_deref(),
        email.as_deref(),
        sign.as_ref(),
    )?;
    config::append_audit(&format!(
        "reorder {} count={} signed={} outcome={}",
        canon.display(),
        sorted_original_shas.len(),
        sign.is_some(),
        outcome_label(&outcome)
    ))?;
    Ok(outcome)
}

#[tauri::command]
pub fn list_tags(_state: State<'_, ConfigState>, path: PathBuf) -> AppResult<Vec<git_cli::TagInfo>> {
    git_cli::list_tags(&path)
}

#[tauri::command]
pub fn create_tag(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
    sha: String,
    message: Option<String>,
) -> AppResult<()> {
    git_cli::create_tag(&path, &name, &sha, message.as_deref())?;
    config::append_audit(&format!("tag.create {} {} @{}", path.display(), name, sha))?;
    Ok(())
}

#[tauri::command]
pub fn delete_tag(
    _state: State<'_, ConfigState>,
    path: PathBuf,
    name: String,
) -> AppResult<()> {
    git_cli::delete_tag(&path, &name)?;
    config::append_audit(&format!("tag.delete {} {}", path.display(), name))?;
    Ok(())
}

/// Delete a tag on the remote too. Without this, the next `fetch --tags`
/// resurrects a locally-deleted tag that still exists on the server.
#[tauri::command]
pub async fn delete_remote_tag(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: String,
    name: String,
) -> AppResult<String> {
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    let path_b = path.clone();
    let remote_b = remote.clone();
    let name_b = name.clone();
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::delete_remote_tag(
            &path_b,
            &remote_b,
            &name_b,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await?;
    config::append_audit(&format!(
        "tag.delete_remote {} {} {}",
        path.display(),
        remote,
        name
    ))?;
    Ok(out)
}

/// Push one tag to `remote`. A tag the remote already has on another object
/// comes back as `TagExistsOnRemote`; the UI confirms, then calls again with
/// `force` and the remote sha it showed as the lease.
#[tauri::command]
pub async fn push_tag(
    state: State<'_, ConfigState>,
    path: PathBuf,
    remote: String,
    name: String,
    force: bool,
    expected_remote_sha: Option<String>,
) -> AppResult<String> {
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, &remote);
    let path_b = path.clone();
    let remote_b = remote.clone();
    let name_b = name.clone();
    let out = with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        git_cli::push_tag(
            &path_b,
            &remote_b,
            &name_b,
            force,
            expected_remote_sha.as_deref(),
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await?;
    config::append_audit(&format!(
        "tag.push{} {} {} {}",
        if force { "_force" } else { "" },
        path.display(),
        remote,
        name
    ))?;
    Ok(out)
}

/// Move `path` to the OS trash (Recycle Bin on Windows, Trash on macOS,
/// XDG Trash on Linux). Used by the Remove Repository flow when the
/// user opts in to "Also move folder to Trash". Treats a missing path
/// as a no-op so callers can sweep stale entries without surfacing
/// a confusing error.
#[tauri::command]
pub fn delete_path_to_trash(path: PathBuf) -> AppResult<()> {
    if !path.exists() {
        config::append_audit(&format!(
            "fs.trash skipped (missing) {}",
            path.display()
        ))?;
        return Ok(());
    }
    trash::delete(&path).map_err(|e| {
        AppError::InvalidPath(format!(
            "could not move {} to trash: {}",
            path.display(),
            e
        ))
    })?;
    config::append_audit(&format!("fs.trash {}", path.display()))?;
    Ok(())
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub copied: usize,
    pub skipped: usize,
    pub deletes: usize,
    pub renames: usize,
    pub dest: String,
    pub notes_path: Option<String>,
    pub errors: Vec<(String, String)>,
}

#[tauri::command]
pub fn get_last_export_target_dir(state: State<'_, ConfigState>) -> AppResult<Option<String>> {
    let cfg = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(cfg
        .last_export_target_dir
        .as_ref()
        .map(|p| p.display().to_string()))
}

/// Copy the working-tree version of every file touched by the selected
/// commits into `dest`. Renames are handled via `-M`. Deletes are listed
/// in `result.deletes` (and in PATCH-NOTES.md when `write_notes`) but
/// never written. Always overwrites — the destination is a scratch dir.
#[tauri::command]
pub async fn export_changed_files(
    state: State<'_, ConfigState>,
    path: PathBuf,
    shas: Vec<String>,
    dest: PathBuf,
    write_notes: bool,
) -> AppResult<ExportReport> {
    if shas.is_empty() {
        return Err(AppError::Config("no commits selected".into()));
    }
    check_repo_path_alive(&path)?;
    {
        let mut cfg = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let snapshot = cfg.clone();
        cfg.last_export_target_dir = Some(dest.clone());
        config::save_or_restore(&mut cfg, snapshot)?;
    }
    let path_for_blocking = path.clone();
    let dest_for_blocking = dest.clone();
    let shas_for_blocking = shas.clone();
    let report = run_blocking(move || -> AppResult<ExportReport> {
        std::fs::create_dir_all(&dest_for_blocking)?;
        let entries = git_cli::changed_files_union(&path_for_blocking, &shas_for_blocking)?;
        let mut copied = 0usize;
        let mut skipped = 0usize;
        let mut deletes = 0usize;
        let mut renames = 0usize;
        let mut errors: Vec<(String, String)> = Vec::new();
        for e in &entries {
            if e.status == 'D' {
                deletes += 1;
                continue;
            }
            if e.status == 'R' || e.status == 'C' {
                renames += 1;
            }
            let src = path_for_blocking.join(&e.path);
            if !src.is_file() {
                skipped += 1;
                continue;
            }
            let dst = dest_for_blocking.join(&e.path);
            if let Some(parent) = dst.parent() {
                if let Err(err) = std::fs::create_dir_all(parent) {
                    errors.push((e.path.clone(), err.to_string()));
                    continue;
                }
            }
            match std::fs::copy(&src, &dst) {
                Ok(_) => copied += 1,
                Err(err) => errors.push((e.path.clone(), err.to_string())),
            }
        }
        let notes_path = if write_notes {
            let summaries = git_cli::commit_summary_lines(&path_for_blocking, &shas_for_blocking)?;
            let body = render_patch_notes(&path_for_blocking, &shas_for_blocking, &summaries, &entries);
            let p = dest_for_blocking.join("PATCH-NOTES.md");
            std::fs::write(&p, body)?;
            Some(p.display().to_string())
        } else {
            None
        };
        Ok(ExportReport {
            copied,
            skipped,
            deletes,
            renames,
            dest: dest_for_blocking.display().to_string(),
            notes_path,
            errors,
        })
    })
    .await?;

    config::append_audit(&format!(
        "history.export {} commits={} copied={} skipped={} deletes={} renames={} errors={} notes={} dest={}",
        path.display(),
        shas.len(),
        report.copied,
        report.skipped,
        report.deletes,
        report.renames,
        report.errors.len(),
        report.notes_path.is_some(),
        report.dest,
    ))?;
    Ok(report)
}

fn render_patch_notes(
    repo: &Path,
    shas: &[String],
    summaries: &[String],
    entries: &[git_cli::ChangedFileEntry],
) -> String {
    let mut s = String::new();
    s.push_str(&format!("# Patchset from {}\n\n", repo.display()));
    s.push_str(&format!(
        "Generated by Gitsktop · {} commit{}\n\n",
        shas.len(),
        if shas.len() == 1 { "" } else { "s" }
    ));
    s.push_str("## Commits (oldest first)\n\n");
    for line in summaries {
        let mut it = line.splitn(4, '\t');
        let h = it.next().unwrap_or("");
        let sj = it.next().unwrap_or("");
        let au = it.next().unwrap_or("");
        let dt = it.next().unwrap_or("");
        s.push_str(&format!("- `{}` · {} · *{}* · {}\n", h, sj, au, dt));
    }
    s.push_str("\n## Changed files");
    let bucket = |name: &str, st: char, body: &mut String| {
        let v: Vec<&git_cli::ChangedFileEntry> =
            entries.iter().filter(|e| e.status == st).collect();
        if v.is_empty() {
            return;
        }
        body.push_str(&format!("\n\n### {} ({})\n", name, v.len()));
        for e in v {
            if let Some(old) = &e.old_path {
                body.push_str(&format!("- `{}` → `{}`\n", old, e.path));
            } else {
                body.push_str(&format!("- `{}`\n", e.path));
            }
        }
    };
    bucket("Modified", 'M', &mut s);
    bucket("Added", 'A', &mut s);
    bucket("Renamed", 'R', &mut s);
    bucket("Copied", 'C', &mut s);
    bucket("Type changed", 'T', &mut s);
    bucket("Deleted (must be removed in target)", 'D', &mut s);
    s.push('\n');
    s
}

#[cfg(test)]
mod discard_audit_tests {
    use super::*;
    use std::cell::Cell;
    use std::process::Command;

    struct Repo(PathBuf);

    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {args:?}");
    }

    /// `f.txt` committed as `a\nb\n`, edited to `a\nB\n`.
    fn edited_repo() -> Repo {
        let dir = std::env::temp_dir().join(format!("gitsktop-discard-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "--initial-branch=main"]);
        std::fs::write(dir.join("f.txt"), "a\nb\n").unwrap();
        git(&dir, &["add", "f.txt"]);
        git(&dir, &["commit", "-m", "base"]);
        std::fs::write(dir.join("f.txt"), "a\nB\n").unwrap();
        Repo(dir)
    }

    fn whole_change() -> Vec<git_cli::HunkLineSelection> {
        vec![git_cli::HunkLineSelection {
            hunk_index: 0,
            line_indices: vec![1, 2],
            expected_lines: vec!["-b".into(), "+B".into()],
        }]
    }

    /// An audit log that accepts `allowed` writes and then fails, like a full disk.
    fn audit_failing_after(allowed: usize) -> impl Fn(&str) -> AppResult<()> {
        let writes = Cell::new(0);
        move |_| {
            writes.set(writes.get() + 1);
            if writes.get() > allowed {
                Err(AppError::Config("disk full".into()))
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn a_failed_audit_after_a_restore_is_not_a_failed_restore() {
        let repo = edited_repo();
        let backup = git_cli::prepare_discard_lines(&repo.0, "f.txt", &whole_change())
            .and_then(|p| git_cli::finish_discard_lines(&repo.0, "f.txt", p))
            .unwrap();
        restore_discard_audited(&repo.0, "f.txt", &backup, audit_failing_after(0))
            .expect("the restore happened, so it must not report failure");
        assert!(std::fs::read_to_string(repo.0.join("f.txt")).unwrap().contains('B'));
    }

    #[test]
    fn a_failed_final_audit_still_returns_the_backup_undo_needs() {
        let repo = edited_repo();
        let backup =
            discard_lines_audited(&repo.0, "f.txt", &whole_change(), audit_failing_after(1))
                .expect("the discard happened, so the backup must come back");
        assert_eq!(std::fs::read_to_string(repo.0.join("f.txt")).unwrap(), "a\nb\n");

        git_cli::restore_discard(&repo.0, "f.txt", &backup).unwrap();
        assert_eq!(std::fs::read_to_string(repo.0.join("f.txt")).unwrap(), "a\nB\n");
    }

    #[test]
    fn a_failed_first_audit_refuses_before_touching_the_file() {
        let repo = edited_repo();
        assert!(
            discard_lines_audited(&repo.0, "f.txt", &whole_change(), audit_failing_after(0))
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(repo.0.join("f.txt")).unwrap(), "a\nB\n");
    }
}

#[cfg(test)]
mod default_branch_tests {
    use super::*;

    fn pick(has: bool, s: Option<&str>, r: Option<&str>, l: Option<&str>) -> DefaultBranch {
        choose_default_branch(has, s.map(Into::into), r.map(Into::into), l.map(Into::into))
    }

    #[test]
    fn precedence_is_setting_then_remote_then_local() {
        let got = pick(true, Some("set"), Some("rem"), Some("loc"));
        assert_eq!((got.branch.as_deref(), got.source), (Some("set"), Some("setting")));
        let got = pick(true, None, Some("rem"), Some("loc"));
        assert_eq!((got.branch.as_deref(), got.source), (Some("rem"), Some("remote")));
        let got = pick(true, None, None, Some("loc"));
        assert_eq!((got.branch.as_deref(), got.source), (Some("loc"), Some("local")));
    }

    #[test]
    fn no_origin_or_no_answer_gives_a_reason_and_no_branch() {
        let got = pick(false, Some("set"), Some("rem"), Some("loc"));
        assert_eq!(got.branch, None);
        assert!(got.reason.unwrap().contains("no origin"));
        let got = pick(true, None, None, None);
        assert_eq!(got.branch, None);
        assert!(got.reason.is_some());
    }
}
