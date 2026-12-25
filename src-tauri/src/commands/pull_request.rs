//! Pull / merge requests for the active repository. Origin only.
//!
//! The read commands answer with a status instead of failing, because the toolbar
//! indicator is decoration like the visibility badge: no account or a blip must
//! not surface as an error. `create_pr` and `checkout_pr` are clicks, and they do
//! return errors, including the `api_auth` shape the recovery UI routes on.

use crate::commands::account::{
    first_account_for_host, has_http_port, identity_has_api_for_host, resolve_origin_api,
    rest_with_refresh,
};
use crate::commands::repo::{
    resolve_remote_op_identity, resolve_tls_insecure, snapshot_config, with_token_refresh,
};
use crate::config::{self, Config, ConfigState, ProviderKind};
use crate::error::{AppError, AppResult};
use crate::git_cli::{self, DirtySwitchAction, RepoStatus};
use crate::identity_resolve::resolve_ssh_command_for_identity;
use crate::provider;
use crate::provider_pr::{compare_url, valid_repo_path, NewPr, PrChecks, PullRequest, PR_LIST_PAGE};
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::State;
use uuid::Uuid;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum PrStatus {
    Ok,
    Unsupported,
    NoAccount,
    RateLimited,
    Error,
}

#[derive(Debug, Serialize)]
pub struct PrEnvelope<T> {
    pub status: PrStatus,
    pub data: Option<T>,
    pub retry_after_secs: Option<u64>,
    pub message: Option<String>,
}

impl<T> PrEnvelope<T> {
    fn ok(data: T) -> Self {
        Self {
            status: PrStatus::Ok,
            data: Some(data),
            retry_after_secs: None,
            message: None,
        }
    }

    fn without_data(status: PrStatus) -> Self {
        Self {
            status,
            data: None,
            retry_after_secs: None,
            message: None,
        }
    }

    fn from_result(res: AppResult<T>) -> Self {
        match res {
            Ok(data) => Self::ok(data),
            Err(AppError::RateLimited { retry_after_secs }) => Self {
                retry_after_secs: Some(retry_after_secs),
                ..Self::without_data(PrStatus::RateLimited)
            },
            Err(e) => Self {
                message: Some(e.to_string()),
                ..Self::without_data(PrStatus::Error)
            },
        }
    }
}

#[derive(Debug, Serialize)]
pub struct CurrentPr {
    pub provider_kind: ProviderKind,
    pub pr: Option<PullRequest>,
    pub checks: Option<PrChecks>,
}

#[derive(Debug, Serialize)]
pub struct PrList {
    pub prs: Vec<PullRequest>,
    /// A full first page: there may be more than are shown.
    pub maybe_more: bool,
    pub host: String,
    /// With `host` and `provider_kind`, sent back to `checkout_pr`, which refuses
    /// if origin has changed since this list was read.
    pub repo_path: String,
    pub provider_kind: ProviderKind,
}

struct Target {
    host: String,
    repo_path: String,
    kind: ProviderKind,
    identity_id: Uuid,
}

enum Resolved {
    Ready(Target),
    Refused(PrStatus),
}

/// True when this forge has no PR API we speak, or we can't reach it safely: the
/// API is called on the default port with accounts keyed by bare host, so a remote
/// on an explicit port could send the token to a different server.
fn api_refused(kind: &ProviderKind, url: &str, repo_path: &str) -> bool {
    matches!(kind, ProviderKind::Generic | ProviderKind::Bitbucket)
        || has_http_port(url)
        || !valid_repo_path(kind, repo_path)
}

/// Origin, plus the account to ask with. The account that would do this repo's
/// pushes comes first, since a second account on the same host may not see a
/// private repository; any account on the host is the fallback.
fn resolve_target(cfg: &Config, path: &Path) -> Resolved {
    let Some(origin) = resolve_origin_api(cfg, path) else {
        return Resolved::Refused(PrStatus::Unsupported);
    };
    if api_refused(&origin.kind, &origin.url, &origin.repo_path) {
        return Resolved::Refused(PrStatus::Unsupported);
    }
    let (preferred, _) = resolve_remote_op_identity(cfg, path, "origin");
    let identity_id = preferred
        .filter(|want| {
            cfg.identities
                .iter()
                .any(|i| i.id == *want && identity_has_api_for_host(i, &origin.host))
        })
        .or_else(|| first_account_for_host(cfg, &origin.host));
    match identity_id {
        Some(identity_id) => Resolved::Ready(Target {
            host: origin.host,
            repo_path: origin.repo_path,
            kind: origin.kind,
            identity_id,
        }),
        None => Resolved::Refused(PrStatus::NoAccount),
    }
}

/// What the forge knows this branch as. The upstream's name wins over the local
/// one, since `git push origin local:remote` is legal. `None` means it isn't on
/// origin, whatever a same-named branch there may be.
fn branch_on_origin(status: &RepoStatus) -> Option<String> {
    status
        .upstream
        .as_deref()
        .and_then(|u| u.strip_prefix("origin/"))
        .filter(|b| !b.is_empty())
        .map(str::to_string)
}

fn pr_branch_name(number: u64) -> String {
    format!("pr/{number}")
}

/// The number behind a branch `checkout_pr` made. Such a branch has no upstream,
/// and a fork's PR has no branch on origin to match by name.
fn pr_number_of_branch(branch: &str) -> Option<u64> {
    branch
        .strip_prefix("pr/")
        .filter(|n| !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|n| n.parse().ok())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Lookup {
    Nothing,
    Branch(String),
    Number(u64),
}

fn lookup_for(status: &RepoStatus) -> Lookup {
    if status.detached_head {
        return Lookup::Nothing;
    }
    if let Some(branch) = branch_on_origin(status) {
        return Lookup::Branch(branch);
    }
    match status.current_branch.as_deref().and_then(pr_number_of_branch) {
        Some(n) => Lookup::Number(n),
        None => Lookup::Nothing,
    }
}

/// The current branch's PR and its checks. Nothing is asked for a branch that
/// isn't on origin. A failed checks read leaves the PR showing without them,
/// unless it was a rate limit, which the caller has to hear.
#[tauri::command]
pub async fn get_current_pr(
    state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<PrEnvelope<CurrentPr>> {
    let cfg = snapshot_config(&state)?;
    let status = match git_cli::get_repo_status_background(&path) {
        Ok(s) => s,
        Err(e) => return Ok(PrEnvelope::from_result(Err(e))),
    };
    let target = match resolve_target(&cfg, &path) {
        Resolved::Ready(t) => t,
        Resolved::Refused(s) => return Ok(PrEnvelope::without_data(s)),
    };
    let lookup = lookup_for(&status);
    if lookup == Lookup::Nothing {
        return Ok(PrEnvelope::ok(CurrentPr {
            provider_kind: target.kind,
            pr: None,
            checks: None,
        }));
    }
    let repo_path = target.repo_path;
    let forge = target.kind;
    let res = rest_with_refresh(
        &state,
        target.identity_id,
        move |host, kind, secret, insecure| {
            let api = provider::for_kind(&kind);
            let pr = match &lookup {
                Lookup::Branch(b) => api.current_pr(&host, &repo_path, b, &secret, insecure)?,
                Lookup::Number(n) => Some(api.get_pr(&host, &repo_path, *n, &secret, insecure)?),
                Lookup::Nothing => None,
            };
            let checks = match &pr {
                Some(p) => {
                    match api.pr_checks(&host, &repo_path, p.number, &p.head_sha, &secret, insecure)
                    {
                        Ok(c) => Some(c),
                        Err(e @ AppError::RateLimited { .. }) => return Err(e),
                        Err(_) => None,
                    }
                }
                None => None,
            };
            Ok(CurrentPr {
                provider_kind: forge.clone(),
                pr,
                checks,
            })
        },
    )
    .await;
    Ok(PrEnvelope::from_result(res))
}

/// Checks only, for the polling while a PR's state is pending.
#[tauri::command]
pub async fn get_pr_checks(
    state: State<'_, ConfigState>,
    path: PathBuf,
    number: u64,
    sha: String,
) -> AppResult<PrEnvelope<PrChecks>> {
    let cfg = snapshot_config(&state)?;
    let target = match resolve_target(&cfg, &path) {
        Resolved::Ready(t) => t,
        Resolved::Refused(s) => return Ok(PrEnvelope::without_data(s)),
    };
    let repo_path = target.repo_path;
    let res = rest_with_refresh(
        &state,
        target.identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind)
                .pr_checks(&host, &repo_path, number, &sha, &secret, insecure)
        },
    )
    .await;
    Ok(PrEnvelope::from_result(res))
}

#[tauri::command]
pub async fn list_prs(
    state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<PrEnvelope<PrList>> {
    let cfg = snapshot_config(&state)?;
    let target = match resolve_target(&cfg, &path) {
        Resolved::Ready(t) => t,
        Resolved::Refused(s) => return Ok(PrEnvelope::without_data(s)),
    };
    let list_repo = target.repo_path.clone();
    let (repo_path, list_host, list_kind) = (target.repo_path, target.host, target.kind);
    let res = rest_with_refresh(
        &state,
        target.identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind).list_prs(&host, &repo_path, &secret, insecure)
        },
    )
    .await;
    Ok(PrEnvelope::from_result(res.map(|prs| PrList {
        maybe_more: prs.len() >= PR_LIST_PAGE,
        prs,
        host: list_host,
        repo_path: list_repo,
        provider_kind: list_kind,
    })))
}

#[derive(Debug, Serialize)]
pub struct PrCreateContext {
    /// `ok` means the API can create it. Anything else, the dialog offers the
    /// browser if `browser_available`.
    pub api: PrStatus,
    pub retry_after_secs: Option<u64>,
    pub provider_kind: Option<ProviderKind>,
    pub host: Option<String>,
    /// Sent back to `create_pr`, which refuses if origin has changed since.
    pub repo_path: Option<String>,
    pub local_branch: Option<String>,
    /// The branch's name on origin. `None`: not pushed.
    pub head: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub default_base: Option<String>,
    pub account_name: Option<String>,
    pub account_email: Option<String>,
    pub browser_available: bool,
}

/// origin's default branch as last fetched. A local fallback for when the API
/// can't answer.
fn local_default_branch(path: &Path) -> Option<String> {
    git_cli::local_origin_head(path)
}

/// What the create dialog shows. Read-only.
#[tauri::command]
pub async fn prepare_create_pr(
    state: State<'_, ConfigState>,
    path: PathBuf,
) -> AppResult<PrCreateContext> {
    let cfg = snapshot_config(&state)?;
    let status = git_cli::get_repo_status_background(&path)?;
    let origin = resolve_origin_api(&cfg, &path);
    let mut ctx = PrCreateContext {
        api: PrStatus::Unsupported,
        retry_after_secs: None,
        provider_kind: origin.as_ref().map(|o| o.kind.clone()),
        host: origin.as_ref().map(|o| o.host.clone()),
        repo_path: None,
        local_branch: status.current_branch.clone().filter(|_| !status.detached_head),
        head: branch_on_origin(&status).filter(|_| !status.detached_head),
        ahead: status.ahead,
        behind: status.behind,
        default_base: local_default_branch(&path),
        account_name: None,
        account_email: None,
        browser_available: origin
            .as_ref()
            .is_some_and(|o| !matches!(o.kind, ProviderKind::Generic)),
    };
    let target = match resolve_target(&cfg, &path) {
        Resolved::Ready(t) => t,
        Resolved::Refused(s) => {
            ctx.api = s;
            return Ok(ctx);
        }
    };
    if let Some(identity) = cfg.identities.iter().find(|i| i.id == target.identity_id) {
        ctx.account_name = Some(identity.display_name.clone());
        ctx.account_email = Some(identity.email.clone()).filter(|e| !e.is_empty());
    }
    ctx.repo_path = Some(target.repo_path.clone());
    let repo_path = target.repo_path;
    let meta = rest_with_refresh(
        &state,
        target.identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind).fetch_repo_meta(&host, &repo_path, &secret, insecure)
        },
    )
    .await;
    match meta {
        Ok(m) => {
            ctx.api = PrStatus::Ok;
            ctx.default_base = m.default_branch.or(ctx.default_base);
        }
        Err(AppError::RateLimited { retry_after_secs }) => {
            ctx.api = PrStatus::RateLimited;
            ctx.retry_after_secs = Some(retry_after_secs);
        }
        // The create is what decides, and it reports its own failure properly.
        // A token that can't read the metadata shouldn't block the attempt.
        Err(_) => ctx.api = PrStatus::Ok,
    }
    Ok(ctx)
}

/// The forge's own new-PR page for this branch. Nothing is sent to it until the
/// user's browser opens the URL, so it needs no account.
#[tauri::command]
pub fn pr_compare_url(
    state: State<'_, ConfigState>,
    path: PathBuf,
    base: String,
    head: String,
) -> AppResult<Option<String>> {
    let kind = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        match resolve_origin_api(&guard, &path) {
            Some(o) => o.kind,
            None => return Ok(None),
        }
    };
    let web_url = git_cli::list_remotes(&path)?
        .into_iter()
        .find(|r| r.name == "origin")
        .and_then(|r| r.web_url);
    Ok(web_url.and_then(|w| compare_url(&kind, &w, &head, &base)))
}

fn validate_create(title: &str, head: &str, base: &str) -> AppResult<()> {
    if title.trim().is_empty() {
        return Err(AppError::Config("A title is required.".into()));
    }
    if head.is_empty() || base.is_empty() {
        return Err(AppError::Config("Both branches are required.".into()));
    }
    if head == base {
        return Err(AppError::Config(format!(
            "\"{head}\" can't be merged into itself. Choose another target branch."
        )));
    }
    Ok(())
}

/// Refuses unless origin still resolves to the forge and repository the dialog
/// showed. The repository path alone isn't enough: `o/r` on a second forge reads
/// the same and would receive the title and body. The host compares without case
/// because hostnames have none, and the kind because it picks the API spoken.
fn ensure_target_unchanged(
    target: &Target,
    expected_host: &str,
    expected_kind: &ProviderKind,
    expected_repo: &str,
) -> AppResult<()> {
    ensure_origin_matches(
        &target.host,
        &target.kind,
        &target.repo_path,
        expected_host,
        expected_kind,
        expected_repo,
        "Nothing was created.",
    )
}

fn ensure_origin_matches(
    host: &str,
    kind: &ProviderKind,
    repo_path: &str,
    expected_host: &str,
    expected_kind: &ProviderKind,
    expected_repo: &str,
    consequence: &str,
) -> AppResult<()> {
    if host.eq_ignore_ascii_case(expected_host) && kind == expected_kind && repo_path == expected_repo
    {
        return Ok(());
    }
    Err(AppError::Config(format!(
        "origin now points at {repo_path} on {host}, not {expected_repo} on {expected_host}. {consequence}"
    )))
}

/// The dialog's title and fork warning describe a PR on the origin its list came
/// from. A number means nothing on any other origin, so this refuses rather than
/// fetching whatever that number is there. Needs no account, unlike the API calls.
fn origin_for_checkout(
    cfg: &Config,
    path: &Path,
    expected_host: &str,
    expected_kind: &ProviderKind,
    expected_repo: &str,
) -> AppResult<ProviderKind> {
    let origin = resolve_origin_api(cfg, path)
        .ok_or_else(|| AppError::Config("This repository has no usable origin.".into()))?;
    ensure_origin_matches(
        &origin.host,
        &origin.kind,
        &origin.repo_path,
        expected_host,
        expected_kind,
        expected_repo,
        "Nothing was checked out.",
    )?;
    Ok(origin.kind)
}

/// Create a PR for a branch that is already on origin. Never pushes: the dialog
/// shows unpushed work and offers a push as its own click.
///
/// The `expected_*` values are what the dialog showed. Origin is read again and
/// compared, so a remote changed while the dialog was open can't create something
/// nobody confirmed.
#[tauri::command]
pub async fn create_pr(
    state: State<'_, ConfigState>,
    path: PathBuf,
    expected_host: String,
    expected_kind: ProviderKind,
    expected_repo: String,
    head: String,
    base: String,
    title: String,
    body: String,
) -> AppResult<PullRequest> {
    validate_create(&title, &head, &base)?;
    let cfg = snapshot_config(&state)?;
    let target = match resolve_target(&cfg, &path) {
        Resolved::Ready(t) => t,
        Resolved::Refused(PrStatus::NoAccount) => {
            return Err(AppError::Config(
                "No signed-in account for this host. Sign in, or create it in the browser.".into(),
            ))
        }
        Resolved::Refused(_) => {
            return Err(AppError::Config(
                "Pull requests aren't supported for this repository's origin.".into(),
            ))
        }
    };
    ensure_target_unchanged(&target, &expected_host, &expected_kind, &expected_repo)?;
    let repo_path = target.repo_path.clone();
    let (head_c, base_c, title_c) = (head.clone(), base.clone(), title.trim().to_string());
    let created = rest_with_refresh(
        &state,
        target.identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind).create_pr(
                &host,
                &repo_path,
                &NewPr {
                    title: &title_c,
                    body: &body,
                    head: &head_c,
                    base: &base_c,
                },
                &secret,
                insecure,
            )
        },
    )
    .await?;
    // The PR exists now, so a full disk mustn't report this as a failure.
    let _ = config::append_audit(&format!(
        "pr.create {} {} #{} {} <- {}",
        path.display(),
        target.repo_path,
        created.number,
        base,
        head
    ));
    Ok(created)
}

#[derive(Debug, Serialize, PartialEq)]
pub struct PrCheckout {
    pub branch: String,
    /// `switched` / `stashed_on_source` / `carried_via_stash` /
    /// `carried_with_conflicts`, as `switch_branch_dirty`.
    pub outcome: String,
    pub kept_stash: Option<String>,
    /// The local branch has commits the PR doesn't, so it was left alone and
    /// does not match the PR's head.
    pub diverged: bool,
    /// Already on this branch with uncommitted changes: not fast-forwarded.
    pub behind_pr: bool,
}

fn private_ref(number: u64) -> String {
    format!("refs/gitsktop/pr/{number}")
}

/// `true` if the ref resolves.
fn resolve_commit(repo: &Path, rev: &str) -> Option<String> {
    git_cli::run_git_str(repo, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])
        .ok()
        .map(|s| s.trim().to_string())
}

fn is_ancestor(repo: &Path, older: &str, newer: &str) -> bool {
    git_cli::run_git_str(repo, &["merge-base", "--is-ancestor", older, newer]).is_ok()
}

/// Everything after the fetch. The branch name is only ever `pr/<number>`, never
/// the name from the API, so a hostile head ref has nothing to inject into. A
/// branch the user may have committed to is never moved backwards or sideways.
///
/// A branch checked out in another worktree is refused before anything moves. Its
/// ref is shared, so an update here would move that worktree's HEAD under files
/// that stay put, and git would then refuse the switch anyway. Only an existing
/// branch can be occupied, so a first checkout doesn't depend on the worktree
/// listing, which needs git 2.36.
fn switch_to_fetched_pr(
    repo: &Path,
    number: u64,
    sha: &str,
    action: DirtySwitchAction,
) -> AppResult<PrCheckout> {
    let branch = pr_branch_name(number);
    let full_ref = format!("refs/heads/{branch}");
    let status = git_cli::get_repo_status(repo)?;
    let on_branch = status.current_branch.as_deref() == Some(branch.as_str());
    let existing = resolve_commit(repo, &full_ref);
    if existing.is_some() {
        let elsewhere = git_cli::branch_checked_out_elsewhere(repo, &branch).map_err(|e| {
            AppError::Git(format!(
                "Couldn't check whether {branch} is in use by another worktree, so it was left alone: {e}"
            ))
        })?;
        if let Some(worktree) = elsewhere {
            return Err(AppError::Git(format!(
                "{branch} is checked out in another worktree at {}. Nothing was changed. Update it from there, or switch that worktree to another branch first.",
                worktree.display()
            )));
        }
    }
    let mut diverged = false;
    let mut behind_pr = false;
    let mut created = false;

    match existing.as_deref() {
        None => {
            git_cli::run_git_str(repo, &["branch", "--no-track", &branch, sha])?;
            created = true;
        }
        Some(tip) if tip == sha || is_ancestor(repo, sha, tip) => {
            // Up to date, or the user's commits sit on top of the PR's head.
            diverged = tip != sha;
        }
        Some(tip) if is_ancestor(repo, tip, sha) => {
            if !on_branch {
                git_cli::run_git_str(repo, &["update-ref", &full_ref, sha, tip])?;
            } else if status.working_tree_clean {
                git_cli::run_git_str(repo, &["merge", "--ff-only", sha])?;
            } else {
                behind_pr = true;
            }
        }
        Some(_) => diverged = true,
    }

    if on_branch {
        return Ok(PrCheckout {
            branch,
            outcome: "switched".into(),
            kept_stash: None,
            diverged,
            behind_pr,
        });
    }
    match git_cli::switch_branch_with_changes(repo, &branch, action) {
        Ok(result) => Ok(PrCheckout {
            branch,
            outcome: result.outcome,
            kept_stash: result.kept_stash,
            diverged,
            behind_pr,
        }),
        Err(e) => {
            if created {
                let _ = git_cli::run_git_str(repo, &["branch", "-D", &branch]);
            }
            Err(e)
        }
    }
}

/// Fetch a PR's numeric ref into a local `pr/<N>` and switch to it, dirty tree
/// handled like any other switch.
///
/// The fetch lands in a private ref rather than `FETCH_HEAD`, which a background
/// fetch could overwrite before it is read, and the private ref is removed at the
/// end so it doesn't show up in `log --all`. Submodule recursion is off because a
/// fork controls `.gitmodules`.
///
/// The `expected_*` values name the origin the confirmed list came from. They are
/// checked before the fetch, and again before anything switches, because a token
/// refresh can hold the fetch open. The fetch still names `origin` rather than the
/// checked URL: a URL on the command line would show an embedded token to `ps`,
/// and would drop the remote's own config such as its proxy.
#[tauri::command]
pub async fn checkout_pr(
    state: State<'_, ConfigState>,
    path: PathBuf,
    expected_host: String,
    expected_kind: ProviderKind,
    expected_repo: String,
    number: u64,
    action: DirtySwitchAction,
) -> AppResult<PrCheckout> {
    if number == 0 {
        return Err(AppError::Config("Not a pull request number.".into()));
    }
    let _busy = crate::repo_busy::mark(&path);
    let cfg = snapshot_config(&state)?;
    let status = git_cli::get_repo_status(&path)?;
    if status.operation.is_some() || status.has_conflicts {
        return Err(AppError::Config(
            "Finish or abort the operation in progress before checking out a pull request.".into(),
        ));
    }
    let kind = origin_for_checkout(&cfg, &path, &expected_host, &expected_kind, &expected_repo)?;
    let source_ref = provider::for_kind(&kind).pr_checkout_ref(number)?;
    let refspec = format!("+{source_ref}:{}", private_ref(number));

    let (identity, remote_url) = resolve_remote_op_identity(&cfg, &path, "origin");
    let path_for_fetch = path.clone();
    with_token_refresh(&state, identity, move || {
        let ssh_cmd = resolve_ssh_command_for_identity(&cfg, identity);
        let tls_insecure = resolve_tls_insecure(&cfg, remote_url.as_deref());
        fetch_pr_ref(
            &path_for_fetch,
            &refspec,
            remote_url.as_deref(),
            identity,
            ssh_cmd.as_deref(),
            tls_insecure,
        )
    })
    .await?;

    let repo = path.clone();
    let cfg_after_fetch = snapshot_config(&state)?;
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let private = private_ref(number);
        let result = origin_for_checkout(
            &cfg_after_fetch,
            &repo,
            &expected_host,
            &expected_kind,
            &expected_repo,
        )
        .and_then(|_| match resolve_commit(&repo, &private) {
            Some(sha) => switch_to_fetched_pr(&repo, number, &sha, action).map(|c| (c, sha)),
            None => Err(AppError::Git(format!(
                "Fetching {private} produced no commit."
            ))),
        });
        let _ = git_cli::run_git_str(&repo, &["update-ref", "-d", &private]);
        result
    })
    .await
    .map_err(|e| AppError::Config(format!("blocking task failed to join: {e}")))??;

    let (checkout, sha) = outcome;
    let _ = config::append_audit(&format!(
        "pr.checkout {} #{} branch={} sha={} action={:?} outcome={} diverged={}",
        path.display(),
        number,
        checkout.branch,
        sha,
        action,
        checkout.outcome,
        checkout.diverged
    ));
    Ok(checkout)
}

fn fetch_pr_ref(
    repo: &Path,
    refspec: &str,
    remote_url: Option<&str>,
    identity: Option<Uuid>,
    ssh_cmd: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    git_cli::run_git_network(
        Some(repo),
        &[
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--",
            "origin",
            refspec,
        ],
        "fetch",
        remote_url,
        identity,
        ssh_cmd,
        tls_insecure,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn status(branch: Option<&str>, upstream: Option<&str>, detached: bool) -> RepoStatus {
        RepoStatus {
            current_branch: branch.map(str::to_string),
            detached_head: detached,
            ahead: 0,
            behind: 0,
            has_conflicts: false,
            working_tree_clean: true,
            upstream: upstream.map(str::to_string),
            operation: None,
        }
    }

    #[test]
    fn a_branch_is_looked_up_by_its_name_on_origin() {
        assert_eq!(
            lookup_for(&status(Some("local"), Some("origin/remote/name"), false)),
            Lookup::Branch("remote/name".into())
        );
        // Not on origin: a same-named branch there is somebody else's.
        assert_eq!(lookup_for(&status(Some("fix"), None, false)), Lookup::Nothing);
        assert_eq!(
            lookup_for(&status(Some("fix"), Some("upstream/fix"), false)),
            Lookup::Nothing
        );
        assert_eq!(lookup_for(&status(None, None, true)), Lookup::Nothing);
        assert_eq!(lookup_for(&status(Some("pr/42"), None, false)), Lookup::Number(42));
    }

    #[test]
    fn only_a_plain_number_names_a_pr_branch() {
        assert_eq!(pr_number_of_branch("pr/42"), Some(42));
        assert_eq!(pr_number_of_branch("pr/"), None);
        assert_eq!(pr_number_of_branch("pr/4x"), None);
        assert_eq!(pr_number_of_branch("pr/04"), None);
        assert_eq!(pr_number_of_branch("pr/4/x"), None);
    }

    #[test]
    fn unsupported_forges_ports_and_odd_paths_are_refused_before_any_call() {
        let gh = ProviderKind::GitHub;
        assert!(!api_refused(&gh, "https://github.com/o/r.git", "o/r"));
        assert!(!api_refused(&gh, "ssh://git@github.com:2222/o/r.git", "o/r"));
        assert!(api_refused(&gh, "https://forge.example:3000/o/r.git", "o/r"));
        assert!(api_refused(&ProviderKind::Generic, "https://x/o/r", "o/r"));
        assert!(api_refused(&ProviderKind::Bitbucket, "https://x/o/r", "o/r"));
        assert!(api_refused(&gh, "https://github.com/o/..", "o/.."));
    }

    #[test]
    fn create_refuses_a_branch_into_itself_and_an_empty_title() {
        assert!(validate_create("t", "a", "b").is_ok());
        assert!(validate_create("  ", "a", "b").is_err());
        assert!(validate_create("t", "a", "a").is_err());
        assert!(validate_create("t", "", "a").is_err());
    }

    #[test]
    fn rate_limits_keep_their_wait_in_the_envelope() {
        let e: PrEnvelope<()> =
            PrEnvelope::from_result(Err(AppError::RateLimited { retry_after_secs: 90 }));
        assert_eq!(e.status, PrStatus::RateLimited);
        assert_eq!(e.retry_after_secs, Some(90));
        let e: PrEnvelope<()> = PrEnvelope::from_result(Err(AppError::Config("boom".into())));
        assert_eq!(e.status, PrStatus::Error);
    }

    #[test]
    fn create_refuses_when_the_host_or_forge_changed() {
        let target = Target {
            host: "forge-b.example".into(),
            repo_path: "o/r".into(),
            kind: ProviderKind::Gitea,
            identity_id: Uuid::nil(),
        };
        let gitea = ProviderKind::Gitea;
        assert!(ensure_target_unchanged(&target, "forge-b.example", &gitea, "o/r").is_ok());
        assert!(ensure_target_unchanged(&target, "FORGE-B.example", &gitea, "o/r").is_ok());
        // Same owner and name on another forge: the case a path check can't see.
        let moved = ensure_target_unchanged(&target, "forge-a.example", &gitea, "o/r");
        assert!(moved.unwrap_err().to_string().contains("Nothing was created"));
        assert!(ensure_target_unchanged(&target, "forge-b.example", &ProviderKind::Forgejo, "o/r").is_err());
        assert!(ensure_target_unchanged(&target, "forge-b.example", &gitea, "o/other").is_err());
    }

    // -- Real git ------------------------------------------------------------

    #[test]
    fn checkout_refuses_an_origin_other_than_the_one_listed() {
        let (fx, _) = fixture();
        let cfg = Config::default();
        git(&fx.repo, &["remote", "set-url", "origin", "https://github.com/o/r.git"]);
        let gh = ProviderKind::GitHub;
        assert_eq!(
            origin_for_checkout(&cfg, &fx.repo, "GitHub.com", &gh, "o/r").unwrap(),
            gh
        );

        // Same number, different code: another repository, then another forge.
        git(&fx.repo, &["remote", "set-url", "origin", "https://github.com/o/other.git"]);
        let err = origin_for_checkout(&cfg, &fx.repo, "github.com", &gh, "o/r").unwrap_err();
        assert!(err.to_string().contains("Nothing was checked out"), "{err}");
        git(&fx.repo, &["remote", "set-url", "origin", "https://gitlab.com/o/r.git"]);
        assert!(origin_for_checkout(&cfg, &fx.repo, "github.com", &gh, "o/r").is_err());

        // No origin left at all.
        git(&fx.repo, &["remote", "remove", "origin"]);
        assert!(origin_for_checkout(&cfg, &fx.repo, "github.com", &gh, "o/r").is_err());
    }

    struct Fixture {
        dir: PathBuf,
        repo: PathBuf,
        origin: PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .expect("git runs");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn commit(dir: &Path, file: &str, content: &str) -> String {
        std::fs::write(dir.join(file), content).unwrap();
        git(dir, &["add", file]);
        git(dir, &["commit", "-m", file]);
        git(dir, &["rev-parse", "HEAD"])
    }

    /// A clone whose bare origin has `refs/pull/5/head`, as a forge exposes it,
    /// under a head branch name no local command should ever see.
    fn fixture() -> (Fixture, String) {
        let dir = std::env::temp_dir().join(format!("gitsktop-pr-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let origin = dir.join("origin.git");
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&dir, &["init", "--bare", "--initial-branch=main", "origin.git"]);
        git(&repo, &["init", "--initial-branch=main"]);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        commit(&repo, "base.txt", "base\n");
        git(&repo, &["push", "-u", "origin", "main"]);
        git(&repo, &["switch", "-c", "work"]);
        let sha = commit(&repo, "pr.txt", "pr\n");
        git(&repo, &["push", "origin", "work:refs/pull/5/head"]);
        git(&repo, &["switch", "main"]);
        git(&repo, &["branch", "-D", "work"]);
        (
            Fixture {
                dir,
                repo,
                origin,
            },
            sha,
        )
    }

    fn fetch(fx: &Fixture, number: u64) {
        fetch_pr_ref(
            &fx.repo,
            &format!("+refs/pull/{number}/head:{}", private_ref(number)),
            None,
            None,
            None,
            false,
        )
        .unwrap();
    }

    #[test]
    fn fetch_guards_accept_a_numeric_ref_and_ignore_tags() {
        let (fx, sha) = fixture();
        git(&fx.origin, &["tag", "evil-tag", &sha]);
        fetch(&fx, 5);
        assert_eq!(resolve_commit(&fx.repo, &private_ref(5)).as_deref(), Some(sha.as_str()));
        assert!(resolve_commit(&fx.repo, "refs/tags/evil-tag").is_none());
    }

    #[test]
    fn checkout_creates_the_branch_and_switches() {
        let (fx, sha) = fixture();
        fetch(&fx, 5);
        let out = switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).unwrap();
        assert_eq!(out.branch, "pr/5");
        assert_eq!(out.outcome, "switched");
        assert!(!out.diverged);
        assert_eq!(git(&fx.repo, &["branch", "--show-current"]), "pr/5");
        assert_eq!(git(&fx.repo, &["rev-parse", "HEAD"]), sha);
    }

    #[test]
    fn a_dirty_tree_goes_through_the_normal_switch_choice() {
        let (fx, sha) = fixture();
        fetch(&fx, 5);
        std::fs::write(fx.repo.join("base.txt"), "edited\n").unwrap();
        let out = switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Leave).unwrap();
        assert_eq!(out.outcome, "stashed_on_source");
        assert_eq!(git(&fx.repo, &["branch", "--show-current"]), "pr/5");
        assert_eq!(std::fs::read_to_string(fx.repo.join("base.txt")).unwrap(), "base\n");
        assert!(!git(&fx.repo, &["stash", "list"]).is_empty());
    }

    #[test]
    fn a_branch_with_the_users_commits_is_never_moved() {
        let (fx, sha) = fixture();
        git(&fx.repo, &["switch", "-c", "pr/5"]);
        let mine = commit(&fx.repo, "mine.txt", "mine\n");
        git(&fx.repo, &["switch", "main"]);
        let out = switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).unwrap();
        assert!(out.diverged);
        assert_eq!(git(&fx.repo, &["rev-parse", "pr/5"]), mine);
    }

    #[test]
    fn a_new_pr_head_fast_forwards_the_branch() {
        let (fx, sha) = fixture();
        fetch(&fx, 5);
        switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).unwrap();
        git(&fx.repo, &["switch", "-c", "next"]);
        let newer = commit(&fx.repo, "next.txt", "next\n");
        git(&fx.repo, &["switch", "pr/5"]);
        git(&fx.repo, &["branch", "-D", "next"]);

        // On the branch, clean: fast-forward in place.
        let out = switch_to_fetched_pr(&fx.repo, 5, &newer, DirtySwitchAction::Bring).unwrap();
        assert!(!out.diverged && !out.behind_pr);
        assert_eq!(git(&fx.repo, &["rev-parse", "HEAD"]), newer);

        // Elsewhere: the ref just moves.
        git(&fx.repo, &["reset", "--hard", &sha]);
        git(&fx.repo, &["switch", "main"]);
        switch_to_fetched_pr(&fx.repo, 5, &newer, DirtySwitchAction::Bring).unwrap();
        assert_eq!(git(&fx.repo, &["rev-parse", "pr/5"]), newer);
    }

    #[test]
    fn a_branch_held_by_another_worktree_is_refused_before_it_moves() {
        let (fx, sha) = fixture();
        git(&fx.repo, &["branch", "pr/5", &sha]);
        let wt = fx.dir.join("wt");
        git(&fx.repo, &["worktree", "add", wt.to_str().unwrap(), "pr/5"]);
        git(&fx.repo, &["switch", "--detach", &sha]);
        let newer = commit(&fx.repo, "next.txt", "next\n");
        git(&fx.repo, &["switch", "main"]);

        // The fast-forward case, which is the one that used to move the ref.
        let err = switch_to_fetched_pr(&fx.repo, 5, &newer, DirtySwitchAction::Bring).unwrap_err();
        assert!(err.to_string().contains("another worktree"), "{err}");
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]), sha);
        assert_eq!(git(&fx.repo, &["rev-parse", "pr/5"]), sha);
        assert_eq!(git(&wt, &["status", "--porcelain"]), "");
        assert_eq!(git(&fx.repo, &["branch", "--show-current"]), "main");

        // Already up to date is refused too, with the same explanation.
        let err = switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).unwrap_err();
        assert!(err.to_string().contains("another worktree"), "{err}");
        assert_eq!(git(&fx.repo, &["rev-parse", "pr/5"]), sha);
    }

    #[test]
    fn on_the_branch_with_edits_it_reports_behind_rather_than_merging() {
        let (fx, sha) = fixture();
        fetch(&fx, 5);
        switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).unwrap();
        git(&fx.repo, &["switch", "-c", "next"]);
        let newer = commit(&fx.repo, "next.txt", "next\n");
        git(&fx.repo, &["switch", "pr/5"]);
        std::fs::write(fx.repo.join("base.txt"), "edited\n").unwrap();
        let out = switch_to_fetched_pr(&fx.repo, 5, &newer, DirtySwitchAction::Bring).unwrap();
        assert!(out.behind_pr);
        assert_eq!(git(&fx.repo, &["rev-parse", "HEAD"]), sha);
    }

    #[test]
    fn a_branch_that_cannot_be_created_leaves_everything_alone() {
        let (fx, sha) = fixture();
        // A branch named `pr` occupies the directory `pr/5` needs, so the create
        // itself is what fails: the user's `pr` must survive it.
        git(&fx.repo, &["branch", "pr"]);
        assert!(switch_to_fetched_pr(&fx.repo, 5, &sha, DirtySwitchAction::Bring).is_err());
        assert_eq!(git(&fx.repo, &["branch", "--show-current"]), "main");
        assert!(resolve_commit(&fx.repo, "refs/heads/pr").is_some());
    }

    #[test]
    fn the_local_default_branch_reads_origin_head() {
        let (fx, _) = fixture();
        assert_eq!(local_default_branch(&fx.repo), None);
        git(&fx.repo, &["remote", "set-head", "origin", "main"]);
        assert_eq!(local_default_branch(&fx.repo).as_deref(), Some("main"));
    }
}
