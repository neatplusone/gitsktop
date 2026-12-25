use crate::config::{self, AuthMethod, Config, ConfigState, Identity, ProviderKind, TokenIssuer};
use crate::credentials;
use crate::error::{AppError, AppResult, AuthHint};
use crate::git_cli;
use crate::provider::{self, AuthSecret, ProviderEmail, RemoteRepoSummary, ValidatedAccount};
use crate::tls_config;
use serde::Serialize;
use tauri::State;
use uuid::Uuid;

/// Resolve the TLS-insecure flag for a host from the config snapshot. Tiny
/// helper so every account command does the same lookup.
fn resolve_insecure(state: &State<'_, ConfigState>, host: &str) -> AppResult<bool> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(tls_config::is_host_insecure(&guard, host))
}

#[derive(Debug, Serialize)]
pub struct ResolvedProvider {
    pub host: String,
    pub kind: ProviderKind,
}

// `async fn` + `spawn_blocking` deliberately. The provider's
// `list_user_repos` uses `ureq`, which is a blocking HTTP client.
// If this command were a plain sync `fn`, the Tauri runtime worker
// would be parked through DNS + TLS + the round-trip — on Linux +
// webkit2gtk that manifests as a frozen window for the duration of
// the call. Hoisting the HTTP into the blocking pool keeps the
// runtime free to dispatch other IPC (window controls, the loading-
// state re-render, the user clicking a different tab, etc.).
#[tauri::command]
pub async fn list_user_repos(
    state: State<'_, ConfigState>,
    identity_id: Uuid,
) -> AppResult<Vec<RemoteRepoSummary>> {
    rest_with_refresh(&state, identity_id, |host, kind, secret, insecure| {
        provider::for_kind(&kind).list_user_repos(&host, &secret, insecure)
    })
    .await
}

/// What `origin` says about where its API lives.
pub(crate) struct OriginApi {
    pub url: String,
    pub host: String,
    pub repo_path: String,
    pub kind: ProviderKind,
}

/// `None` when there is no origin, or its URL names no host and repository.
pub(crate) fn resolve_origin_api(cfg: &Config, path: &std::path::Path) -> Option<OriginApi> {
    let url = git_cli::list_remotes(path)
        .unwrap_or_default()
        .into_iter()
        .find(|r| r.name == "origin")
        .and_then(|r| r.fetch_url)?;
    let host = git_cli::extract_host_from_url(&url)?;
    let repo_path = git_cli::owner_repo_path(&url)?;
    let kind = config::provider_kind_for_host(cfg, &host);
    Some(OriginApi {
        url,
        host,
        repo_path,
        kind,
    })
}

/// True when this identity holds an API credential for exactly `host`.
pub(crate) fn identity_has_api_for_host(id: &Identity, host: &str) -> bool {
    let auth_host = match &id.auth {
        AuthMethod::Token { host, .. } => host,
        AuthMethod::UserPass { host, .. } => host,
        _ => return false,
    };
    !auth_host.is_empty() && auth_host.eq_ignore_ascii_case(host)
}

/// A signed-in Token/UserPass account whose host matches.
pub(crate) fn first_account_for_host(cfg: &Config, host: &str) -> Option<Uuid> {
    cfg.identities
        .iter()
        .find(|id| identity_has_api_for_host(id, host))
        .map(|id| id.id)
}

/// Visibility metadata (private/fork/archived) for a repo, from its `origin`
/// provider. Resolves host + owner/repo + a matching signed-in account, then
/// fetches the single repo. Soft-fails to `None` (no origin / no linked account
/// / unsupported provider / API error) — the result feeds decorative badges, so
/// it must never surface an auth error or break a row.
#[tauri::command]
pub async fn get_repo_visibility(
    state: State<'_, ConfigState>,
    path: std::path::PathBuf,
) -> AppResult<Option<RemoteRepoSummary>> {
    let (identity_id, repo_path) = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let Some(origin) = resolve_origin_api(&guard, &path) else {
            return Ok(None);
        };
        if matches!(
            origin.kind,
            ProviderKind::Generic | ProviderKind::Bitbucket
        ) {
            return Ok(None);
        }
        match first_account_for_host(&guard, &origin.host) {
            Some(i) => (i, origin.repo_path),
            None => return Ok(None),
        }
    };
    let res = rest_with_refresh(&state, identity_id, move |host, kind, secret, insecure| {
        provider::for_kind(&kind).fetch_repo_meta(&host, &repo_path, &secret, insecure)
    })
    .await;
    Ok(res.ok())
}

/// Whether this account can write to `branch` on origin, for the notice beside
/// the commit button. Soft-fails to `None` the same way `get_repo_visibility` does:
/// it's a heads-up, and the push itself remains what decides.
#[tauri::command]
pub async fn get_branch_access(
    state: State<'_, ConfigState>,
    path: std::path::PathBuf,
    branch: String,
) -> AppResult<Option<provider::BranchAccess>> {
    let (identity_id, repo_path) = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let Some(origin) = resolve_origin_api(&guard, &path) else {
            return Ok(None);
        };
        if matches!(origin.kind, ProviderKind::Generic | ProviderKind::Bitbucket) {
            return Ok(None);
        }
        match first_account_for_host(&guard, &origin.host) {
            Some(i) => (i, origin.repo_path),
            None => return Ok(None),
        }
    };
    let res = rest_with_refresh(&state, identity_id, move |host, kind, secret, insecure| {
        provider::for_kind(&kind).fetch_branch_access(&host, &repo_path, &branch, &secret, insecure)
    })
    .await;
    Ok(res.ok())
}

/// What "Fork and push" would do, shown in full before anything happens.
#[derive(Debug, Clone, Serialize)]
pub struct ForkPreview {
    pub host: String,
    pub owner: String,
    pub name: String,
    pub account: String,
    pub origin_url: String,
    pub remote_name: String,
    pub branch: String,
}

/// A remote name not already in use: `fork`, then `fork-2`.
fn free_remote_name(existing: &[String]) -> String {
    let taken = |n: &str| existing.iter().any(|e| e == n);
    if !taken("fork") {
        return "fork".to_string();
    }
    (2..)
        .map(|i| format!("fork-{i}"))
        .find(|n| !taken(n))
        .expect("an unbounded range finds a free name")
}

/// The account's login and the origin it would fork. Errors say why not, since
/// this only runs because the user clicked and is owed an answer.
async fn fork_target(
    state: &State<'_, ConfigState>,
    path: &std::path::Path,
) -> AppResult<(OriginApi, Uuid, String)> {
    let (origin, identity_id) = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let origin = resolve_origin_api(&guard, path)
            .ok_or_else(|| AppError::Config("This repository has no origin to fork.".into()))?;
        if matches!(origin.kind, ProviderKind::Generic | ProviderKind::Bitbucket) {
            return Err(AppError::Config(format!("Forking isn't supported on {}.", origin.host)));
        }
        if has_http_port(&origin.url) {
            return Err(AppError::Config(
                "Forking isn't supported for a remote on a custom port.".into(),
            ));
        }
        let identity_id = first_account_for_host(&guard, &origin.host).ok_or_else(|| {
            AppError::Config(format!("Sign in to {} to fork this repository.", origin.host))
        })?;
        (origin, identity_id)
    };
    let owners = rest_with_refresh(state, identity_id, |host, kind, secret, insecure| {
        provider::for_kind(&kind).list_owner_options(&host, &secret, insecure)
    })
    .await?;
    let login = owners
        .into_iter()
        .find(|o| o.kind == provider::OwnerKind::User)
        .map(|o| o.login)
        .ok_or_else(|| AppError::Config("Couldn't read this account's own login.".into()))?;
    Ok((origin, identity_id, login))
}

fn split_repo_path(repo_path: &str) -> (String, String) {
    match repo_path.rsplit_once('/') {
        Some((owner, name)) => (owner.to_string(), name.to_string()),
        None => (String::new(), repo_path.to_string()),
    }
}

#[tauri::command]
pub async fn fork_preview(
    state: State<'_, ConfigState>,
    path: std::path::PathBuf,
) -> AppResult<ForkPreview> {
    let (origin, _, login) = fork_target(&state, &path).await?;
    let (owner, name) = split_repo_path(&origin.repo_path);
    if owner.eq_ignore_ascii_case(&login) {
        return Err(AppError::Config(format!(
            "{}/{name} is already {login}'s own, so a fork wouldn't help.",
            owner
        )));
    }
    let status = git_cli::get_repo_status_background(&path)?;
    let branch = status
        .current_branch
        .ok_or_else(|| AppError::Config("Switch to a branch before forking.".into()))?;
    let existing: Vec<String> = git_cli::list_remotes(&path)?.into_iter().map(|r| r.name).collect();
    Ok(ForkPreview {
        host: origin.host.clone(),
        owner,
        name,
        account: login,
        origin_url: git_cli::strip_url_credentials(&origin.url),
        remote_name: free_remote_name(&existing),
        branch,
    })
}

/// The result of a fork: the remote this branch now pushes to.
#[derive(Debug, Clone, Serialize)]
pub struct ForkResult {
    pub remote_name: String,
    pub remote_url: String,
    pub branch: String,
}

/// Fork origin, add it as a remote, and point this branch's pushes at it. Origin
/// is not touched, so pulls keep coming from where they did: `branch.<b>.pushRemote`
/// is the entire retarget, and it's one `git config --unset` from undone.
///
/// The dialog sends what it showed, compared to a fresh read, so a remote changed
/// behind it can't fork something nobody confirmed.
#[tauri::command]
pub async fn fork_and_retarget(
    state: State<'_, ConfigState>,
    path: std::path::PathBuf,
    expected_owner: String,
    expected_name: String,
    expected_branch: String,
    expected_host: String,
    expected_origin_url: String,
    expected_account: String,
) -> AppResult<ForkResult> {
    let (origin, identity_id, login) = fork_target(&state, &path).await?;
    let (owner, name) = split_repo_path(&origin.repo_path);
    let status = git_cli::get_repo_status_background(&path)?;
    if !owner.eq_ignore_ascii_case(&expected_owner)
        || !name.eq_ignore_ascii_case(&expected_name)
        || status.current_branch.as_deref() != Some(expected_branch.as_str())
        // The path alone isn't enough: o/r on a second forge reads the same.
        || !origin.host.eq_ignore_ascii_case(&expected_host)
        || git_cli::strip_url_credentials(&origin.url) != expected_origin_url
        || !login.eq_ignore_ascii_case(&expected_account)
    {
        return Err(AppError::Config(
            "This repository's origin, branch or account changed while the dialog was open. Close it and try again."
                .into(),
        ));
    }
    let repo_path = origin.repo_path.clone();
    let forked = rest_with_refresh(&state, identity_id, move |host, kind, secret, insecure| {
        provider::for_kind(&kind).fork_repository(&host, &repo_path, &secret, insecure)
    })
    .await?;

    // Forking is asynchronous on every forge we support: the answer can arrive
    // before the repository accepts a push. Best-effort, because a slow forge still
    // leaves a remote the user can retry against.
    let fork_path = forked.full_name.clone();
    for _ in 0..15 {
        let check = fork_path.clone();
        let ready = rest_with_refresh(&state, identity_id, move |host, kind, secret, insecure| {
            provider::for_kind(&kind).fetch_repo_meta(&host, &check, &secret, insecure)
        })
        .await;
        if ready.is_ok() {
            break;
        }
        let _ = tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_secs(2))
        })
        .await;
    }

    let is_ssh = !origin.url.trim().to_ascii_lowercase().starts_with("http");
    let url = match (is_ssh, forked.ssh_url.clone()) {
        (true, Some(ssh)) => ssh,
        _ => forked.clone_url.clone(),
    };
    let remotes = git_cli::list_remotes(&path)?;
    // The fork took a while, and retargeting is what sends this branch's code there.
    let origin_now = remotes
        .iter()
        .find(|r| r.name == "origin")
        .and_then(|r| r.fetch_url.as_deref())
        .map(git_cli::strip_url_credentials);
    let branch_now = git_cli::get_repo_status_background(&path)?.current_branch;
    if origin_now.as_deref() != Some(expected_origin_url.as_str())
        || branch_now.as_deref() != Some(expected_branch.as_str())
    {
        return Err(AppError::Config(format!(
            "The fork {} was created, but origin or the branch changed while it ran, so nothing was retargeted or pushed.",
            forked.full_name
        )));
    }
    // Forking twice lands on the same repository, so the same remote too.
    // Only if it also pushes there: one with its own push URL would send this code
    // and the fork account's token somewhere the dialog never named.
    let existing = remotes.iter().find(|r| {
        r.fetch_url.as_deref() == Some(url.as_str()) && r.push_urls.iter().all(|u| *u == url)
    });
    let remote_name = match existing {
        Some(r) => r.name.clone(),
        None => {
            let names: Vec<String> = remotes.iter().map(|r| r.name.clone()).collect();
            let chosen = free_remote_name(&names);
            git_cli::add_remote(&path, &chosen, &url)?;
            chosen
        }
    };
    git_cli::set_branch_push_remote(&path, &expected_branch, &remote_name)?;

    // Pushes to the fork must use the account that owns it, not whichever identity
    // origin just refused.
    with_config(&state, |cfg| {
        for repo in cfg.workspaces.iter_mut().flat_map(|w| w.repositories.iter_mut()) {
            if repo.path == path {
                repo.remote_identity_overrides.insert(remote_name.clone(), identity_id);
            }
        }
        config::append_audit(&format!(
            "fork_and_retarget {} from={} remote={} url={} branch={}",
            path.display(),
            origin.repo_path,
            remote_name,
            git_cli::strip_url_credentials(&url),
            expected_branch
        ))
    })?;
    Ok(ForkResult {
        remote_name,
        remote_url: git_cli::strip_url_credentials(&url),
        branch: expected_branch,
    })
}

/// Re-fetch the linked commit emails (real + synthesized no-reply) for an
/// already-signed-in account identity. Powers the identity editor's "switch to
/// a linked address" picker — the emails aren't persisted at sign-in, so we
/// re-derive them on demand from the provider via the stored token. Same
/// async + `spawn_blocking` + OAuth-refresh shape as `list_user_repos`.
#[tauri::command]
pub async fn list_identity_emails(
    state: State<'_, ConfigState>,
    identity_id: Uuid,
) -> AppResult<Vec<ProviderEmail>> {
    rest_with_refresh(&state, identity_id, |host, kind, secret, insecure| {
        provider::for_kind(&kind).fetch_account_emails(&host, &secret, insecure)
    })
    .await
}

/// Resolve a stored identity into the host + provider kind + credential
/// material needed to call a provider's REST API. Reads the secret from the
/// configured credential backend. Shared by `list_user_repos`,
/// `list_owner_options`, and `publish_repository`. Must be called while holding
/// the config lock; the caller releases it before doing IO.
fn resolve_identity_secret(
    guard: &Config,
    identity_id: Uuid,
) -> AppResult<(String, ProviderKind, AuthSecret)> {
    let identity = guard
        .identities
        .iter()
        .find(|i| i.id == identity_id)
        .ok_or_else(|| AppError::Config(format!("identity not found: {identity_id}")))?;
    match &identity.auth {
        AuthMethod::Token {
            keychain_key,
            host,
            provider_kind,
            issuer,
            ..
        } => {
            if host.is_empty() {
                return Err(AppError::Config(
                    "This identity has no host set — sign in again to enable this action.".into(),
                ));
            }
            let kind = provider_kind.clone().ok_or_else(|| {
                AppError::Config(
                    "This identity has no provider kind — sign in again to enable this action."
                        .into(),
                )
            })?;
            let backend = credentials::resolve_from_config(guard);
            let token = credentials::read(backend, keychain_key)?;
            let is_oauth = matches!(issuer, TokenIssuer::OauthPkce);
            Ok((
                host.clone(),
                kind,
                AuthSecret::Token {
                    value: token,
                    is_oauth,
                },
            ))
        }
        AuthMethod::UserPass {
            username,
            password_keychain_key,
            host,
            provider_kind,
        } => {
            if host.is_empty() {
                return Err(AppError::Config(
                    "This identity has no host set — sign in again to enable this action.".into(),
                ));
            }
            let kind = provider_kind.clone().ok_or_else(|| {
                AppError::Config(
                    "This identity has no provider kind — sign in again to enable this action."
                        .into(),
                )
            })?;
            let backend = credentials::resolve_from_config(guard);
            let password = credentials::read(backend, password_keychain_key)?;
            Ok((
                host.clone(),
                kind,
                AuthSecret::UserPass {
                    username: username.clone(),
                    password,
                },
            ))
        }
        _ => Err(AppError::Config(
            "This identity has no usable credentials for this action.".into(),
        )),
    }
}

/// Look up just the host for an identity (no keychain read), for audit logs and
/// guard messages where the secret isn't needed.
fn host_for_identity(state: &State<'_, ConfigState>, identity_id: Uuid) -> AppResult<String> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let identity = guard
        .identities
        .iter()
        .find(|i| i.id == identity_id)
        .ok_or_else(|| AppError::Config(format!("identity not found: {identity_id}")))?;
    match &identity.auth {
        AuthMethod::Token { host, .. } | AuthMethod::UserPass { host, .. } => Ok(host.clone()),
        _ => Err(AppError::Config(
            "This identity has no usable credentials for this action.".into(),
        )),
    }
}

/// Snapshot the per-call provider inputs (host, kind, secret, insecure) for an
/// identity, releasing the config lock before any IO. Re-run on the reactive
/// retry so a rotated access token is picked up.
fn snapshot_rest(
    state: &State<'_, ConfigState>,
    identity_id: Uuid,
) -> AppResult<(String, ProviderKind, AuthSecret, bool)> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let (host, kind, secret) = resolve_identity_secret(&guard, identity_id)?;
    let insecure = tls_config::is_host_insecure(&guard, &host);
    Ok((host, kind, secret, insecure))
}

/// A provider REST call rejected our access token (HTTP 401 `BadCredentials`) —
/// the signal to force-refresh the OAuth token and retry.
fn is_api_bad_credentials(e: &AppError) -> bool {
    matches!(
        e,
        AppError::ApiAuth {
            hint: AuthHint::BadCredentials,
            ..
        }
    )
}

/// Run a provider REST call with the same hybrid OAuth refresh git ops get.
/// Thin shim over `token_refresh::with_refresh`: without this, an expired access
/// token surfaces as a bare 401 (`ApiAuth`) even though a valid refresh token is
/// in the keychain — the bug behind "worked yesterday, 401 today" for REST flows
/// (listing repos, owner options, publish). Unlike the git path (which re-reads
/// the rotated token through the askpass shim), the secret is captured, so
/// `prepare` re-snapshots it before each attempt to pick up the rotated token.
pub(crate) async fn rest_with_refresh<T, F>(
    state: &State<'_, ConfigState>,
    identity_id: Uuid,
    call: F,
) -> AppResult<T>
where
    T: Send + 'static,
    F: Fn(String, ProviderKind, AuthSecret, bool) -> AppResult<T> + Send + Sync + 'static,
{
    crate::token_refresh::with_refresh(
        state,
        Some(identity_id),
        is_api_bad_credentials,
        || snapshot_rest(state, identity_id),
        move |(host, kind, secret, insecure)| call(host, kind, secret, insecure),
    )
    .await
}

/// List the namespaces (the user + their orgs/groups) under which a new
/// repository can be created with the given identity. Powers the publish
/// dialog's owner dropdown. Async + `spawn_blocking` for the same reason as
/// `list_user_repos` — the HTTP client is blocking.
#[tauri::command]
pub async fn list_owner_options(
    state: State<'_, ConfigState>,
    identity_id: Uuid,
) -> AppResult<Vec<provider::OwnerOption>> {
    rest_with_refresh(&state, identity_id, |host, kind, secret, insecure| {
        provider::for_kind(&kind).list_owner_options(&host, &secret, insecure)
    })
    .await
}

/// Create a new remote repository on the host with the given identity, then
/// wire it up as `origin` on the local repo. Returns the created repo's summary
/// so the frontend can push and offer "open in browser". The initial
/// `git push -u origin <branch>` is left to the caller (the frontend reuses its
/// existing push path). Audit-logged; the token never appears in the log.
#[tauri::command]
pub async fn publish_repository(
    state: State<'_, ConfigState>,
    repo_path: std::path::PathBuf,
    identity_id: Uuid,
    name: String,
    description: Option<String>,
    private: bool,
    owner: Option<String>,
    prefer_ssh: bool,
) -> AppResult<RemoteRepoSummary> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(AppError::Config("Repository name is empty.".into()));
    }
    // Guard: don't publish over an existing remote — the publish flow is only
    // for repos with no `origin` yet.
    if git_cli::list_remotes(&repo_path)?
        .iter()
        .any(|r| r.name == "origin")
    {
        return Err(AppError::Config(
            "This repository already has an 'origin' remote. Use Repository Settings to manage remotes."
                .into(),
        ));
    }

    let host = host_for_identity(&state, identity_id)?;

    let description_owned = description.clone();
    let owner_owned = owner.clone();
    let name_for_call = name.clone();
    let summary = rest_with_refresh(
        &state,
        identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind).create_repository(
                &host,
                &name_for_call,
                description_owned.as_deref(),
                private,
                owner_owned.as_deref(),
                false, // auto_init=false: we push existing local history
                &secret,
                insecure,
            )
        },
    )
    .await?;

    // Prefer the SSH URL when asked and the host returned one; else HTTPS.
    let remote_url = if prefer_ssh {
        summary
            .ssh_url
            .clone()
            .unwrap_or_else(|| summary.clone_url.clone())
    } else {
        summary.clone_url.clone()
    };
    git_cli::add_remote(&repo_path, "origin", &remote_url)?;

    // Pin the picked identity to `origin` so the follow-up push (and every
    // subsequent push against this remote) resolves to the same OAuth account
    // the user just authenticated with — otherwise resolve_identity_for_repo
    // would fall back to the workspace default (or git's global config) and
    // push would 401 / commit under the wrong identity.
    let override_written = pin_origin_identity(&state, &repo_path, identity_id)?;

    config::append_audit(&format!(
        "publish_repository {} host={} owner={} name={} private={}",
        repo_path.display(),
        host,
        owner.as_deref().unwrap_or("(self)"),
        name,
        private
    ))?;
    if override_written {
        config::append_audit(&format!(
            "repo.set_remote_identity_override {} remote=origin {}",
            repo_path.display(),
            identity_id
        ))?;
    }

    Ok(summary)
}

/// Point `origin` of the given checkout at `identity_id`. Returns whether a
/// workspace entry for the checkout was found and updated.
fn pin_origin_identity(
    state: &State<'_, ConfigState>,
    repo_path: &std::path::Path,
    identity_id: Uuid,
) -> AppResult<bool> {
    let canon = std::fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let snapshot = guard.clone();
    let mut found = false;
    'outer: for ws in guard.workspaces.iter_mut() {
        for repo in ws.repositories.iter_mut() {
            let r_canon = std::fs::canonicalize(&repo.path).unwrap_or_else(|_| repo.path.clone());
            if r_canon == canon {
                repo.remote_identity_overrides
                    .insert("origin".to_string(), identity_id);
                found = true;
                break 'outer;
            }
        }
    }
    if found {
        config::save_or_restore(&mut guard, snapshot)?;
    }
    Ok(found)
}

/// Where a push that answered "repository not found" was going, when that is a
/// repository we could offer to create.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct MissingRemote {
    /// Credentials stripped: this string is rendered.
    pub remote_url: String,
    pub host: String,
    pub provider_kind: ProviderKind,
    pub owner: String,
    pub name: String,
    pub can_create: bool,
    pub is_ssh: bool,
    pub branch: String,
    /// The push named origin explicitly (first publish), so git's push-remote
    /// configuration did not take part.
    pub explicit_origin: bool,
}

/// `owner/name` from a remote URL. Splits on the last `/` so a GitLab subgroup
/// stays in the owner. A path with no owner gives `None`.
fn split_owner_name(url: &str) -> Option<(String, String)> {
    let path = git_cli::owner_repo_path(url)?;
    let (owner, name) = path.rsplit_once('/')?;
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    Some((owner.to_string(), name.to_string()))
}

/// An http(s) remote on an explicit port. Accounts are keyed by bare host and the
/// provider API is called on the default port, so a create could reach a
/// different forge than the one origin names. An SSH port says nothing about the
/// API, so it doesn't count.
pub(crate) fn has_http_port(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let Some(rest) = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
    else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    host_port.contains(':')
}

/// Resolve the push destination, or `None` when it is not one single origin URL
/// we can name: a push going to another remote, or mirror push URLs, any of
/// which could be the missing one.
fn resolve_missing_target(
    state: &State<'_, ConfigState>,
    path: &std::path::Path,
    branch: &str,
    explicit_origin: bool,
) -> AppResult<Option<MissingRemote>> {
    if !explicit_origin && git_cli::push_remote_for_branch(path, branch) != "origin" {
        return Ok(None);
    }
    let Some(origin) = git_cli::list_remotes(path)?
        .into_iter()
        .find(|r| r.name == "origin")
    else {
        return Ok(None);
    };
    let Some(url) = origin.fetch_url else {
        return Ok(None);
    };
    if origin.push_urls.len() != 1 || origin.push_urls[0] != url {
        return Ok(None);
    }
    let Some(host) = git_cli::extract_host_from_url(&url) else {
        return Ok(None);
    };
    let Some((owner, name)) = split_owner_name(&url) else {
        return Ok(None);
    };
    let provider_kind = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        config::provider_kind_for_host(&guard, &host)
    };
    let lower = url.trim().to_ascii_lowercase();
    Ok(Some(MissingRemote {
        remote_url: git_cli::strip_url_credentials(&url),
        host,
        can_create: !matches!(provider_kind, ProviderKind::Generic | ProviderKind::Bitbucket)
            && !has_http_port(&url),
        provider_kind,
        owner,
        name,
        is_ssh: !(lower.starts_with("https://") || lower.starts_with("http://")),
        branch: branch.to_string(),
        explicit_origin,
    }))
}

/// Read-only: what a failed push was aimed at, for the "Create repository…"
/// offer. `None` means no offer.
#[tauri::command]
pub fn resolve_missing_remote(
    state: State<'_, ConfigState>,
    path: std::path::PathBuf,
    branch: String,
    explicit_origin: bool,
) -> AppResult<Option<MissingRemote>> {
    resolve_missing_target(&state, &path, &branch, explicit_origin)
}

/// Create the repository `origin` already points at. The remote URL is left
/// exactly as it is, and the follow-up push is the caller's.
///
/// `expected_owner` / `expected_name` are what the dialog showed. Origin is
/// re-resolved and compared before anything is created, so a remote changed
/// while the dialog was open cannot create a repository nobody confirmed.
#[tauri::command]
pub async fn create_missing_remote(
    state: State<'_, ConfigState>,
    repo_path: std::path::PathBuf,
    identity_id: Uuid,
    branch: String,
    explicit_origin: bool,
    expected_owner: String,
    expected_name: String,
    description: Option<String>,
    private: bool,
) -> AppResult<RemoteRepoSummary> {
    let target = resolve_missing_target(&state, &repo_path, &branch, explicit_origin)?
        .filter(|t| {
            t.owner.eq_ignore_ascii_case(&expected_owner)
                && t.name.eq_ignore_ascii_case(&expected_name)
        })
        .ok_or_else(|| {
            AppError::Config(
                "This repository's push destination changed while the dialog was open. Close it and push again."
                    .into(),
            )
        })?;
    // The follow-up push re-reads the checkout, so a branch switched behind the
    // dialog would create this repository and then push somewhere else.
    // Read the way the push decided: a configured upstream whose tracking ref is
    // gone still counts, and that is the usual state after a remote is deleted.
    let status = git_cli::get_repo_status_background(&repo_path)?;
    if status.current_branch.as_deref() != Some(target.branch.as_str())
        || status.upstream.is_some() == target.explicit_origin
    {
        return Err(AppError::Config(
            "This repository's push destination changed while the dialog was open. Close it and push again."
                .into(),
        ));
    }
    if !target.can_create {
        return Err(AppError::Config(
            "Creating repositories is not supported for this host.".into(),
        ));
    }
    let identity_host = host_for_identity(&state, identity_id)?;
    if !identity_host.eq_ignore_ascii_case(&target.host) {
        return Err(AppError::Config(format!(
            "That account signs in to {identity_host}, but origin is on {}.",
            target.host
        )));
    }

    // The owner list only decides whether this is the account's own namespace.
    // Org lists are paged and best-effort, so absence from them proves nothing:
    // the forge decides whether the account may create there.
    let owners = rest_with_refresh(&state, identity_id, |host, kind, secret, insecure| {
        provider::for_kind(&kind).list_owner_options(&host, &secret, insecure)
    })
    .await?;
    let own_login = owners
        .iter()
        .find(|o| o.kind == provider::OwnerKind::User)
        .map(|o| o.login.clone())
        .ok_or_else(|| AppError::Config("Couldn't read this account's own login.".into()))?;
    let owner_arg =
        (!own_login.eq_ignore_ascii_case(&target.owner)).then(|| target.owner.clone());

    let name = target.name.clone();
    let description_owned = description.clone();
    let owner_for_call = owner_arg.clone();
    let summary = rest_with_refresh(
        &state,
        identity_id,
        move |host, kind, secret, insecure| {
            provider::for_kind(&kind).create_repository(
                &host,
                &name,
                description_owned.as_deref(),
                private,
                owner_for_call.as_deref(),
                false, // auto_init=false: we push existing local history
                &secret,
                insecure,
            )
        },
    )
    .await?;

    config::append_audit(&format!(
        "create_missing_remote {} host={} owner={} name={} private={}",
        repo_path.display(),
        target.host,
        target.owner,
        target.name,
        private
    ))?;

    // A forge may normalise a name. Origin would still point at the old one and
    // the push would fail the same way, so say what actually got created.
    let created = git_cli::owner_repo_path(&summary.clone_url).unwrap_or_default();
    let wanted = format!("{}/{}", target.owner, target.name);
    if !created.eq_ignore_ascii_case(&wanted) {
        return Err(AppError::Config(format!(
            "The host created {} rather than {wanted}. Update origin in Repository Settings, then push.",
            summary.full_name
        )));
    }

    // Over SSH the push authenticates with a key, not this account, and pinning
    // could displace an SSH-key override that makes the push work at all.
    if !target.is_ssh && pin_origin_identity(&state, &repo_path, identity_id)? {
        config::append_audit(&format!(
            "repo.set_remote_identity_override {} remote=origin {}",
            repo_path.display(),
            identity_id
        ))?;
    }
    Ok(summary)
}

#[cfg(test)]
mod missing_remote_tests {
    use super::{has_http_port, split_owner_name};

    #[test]
    fn only_an_http_port_blocks_creating() {
        assert!(has_http_port("https://forge.example:8443/a/b.git"));
        assert!(has_http_port("http://user:pw@forge.example:3000/a/b.git"));
        assert!(!has_http_port("https://user:pw@forge.example/a/b.git"));
        assert!(!has_http_port("https://github.com/a/b.git"));
        assert!(!has_http_port("ssh://git@forge.example:2222/a/b.git"));
        assert!(!has_http_port("git@forge.example:a/b.git"));
    }

    fn split(u: &str) -> Option<(String, String)> {
        split_owner_name(u)
    }
    fn pair(a: &str, b: &str) -> Option<(String, String)> {
        Some((a.to_string(), b.to_string()))
    }

    #[test]
    fn splits_every_remote_shape() {
        let want = pair("Euroton", "openapi-spec");
        assert_eq!(split("https://github.com/Euroton/openapi-spec.git"), want);
        assert_eq!(split("https://github.com/Euroton/openapi-spec.git/"), want);
        assert_eq!(split("git@github.com:Euroton/openapi-spec.git"), want);
        assert_eq!(split("ssh://git@github.com:2222/Euroton/openapi-spec.git"), want);
        assert_eq!(split("https://oauth2:secret@github.com/Euroton/openapi-spec"), want);
    }

    #[test]
    fn a_gitlab_subgroup_stays_in_the_owner() {
        assert_eq!(
            split("https://gitlab.com/group/sub/repo.git"),
            pair("group/sub", "repo")
        );
    }

    #[test]
    fn push_remote_follows_gits_precedence() {
        use crate::git_cli::push_remote_for_branch as remote;
        use std::process::Command;
        let dir = std::env::temp_dir().join(format!("gitsktop-pushremote-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            assert!(Command::new("git").arg("-C").arg(&dir).args(args).status().unwrap().success());
        };
        git(&["init", "-q"]);
        assert_eq!(remote(&dir, "main"), "origin");
        git(&["config", "branch.main.remote", "upstream"]);
        assert_eq!(remote(&dir, "main"), "upstream");
        git(&["config", "remote.pushDefault", "backup"]);
        assert_eq!(remote(&dir, "main"), "backup");
        git(&["config", "branch.main.pushRemote", "mirror"]);
        assert_eq!(remote(&dir, "main"), "mirror");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_path_without_an_owner_is_refused() {
        assert_eq!(split("https://example.org/repo.git"), None);
    }
}

#[tauri::command]
pub fn resolve_provider_for_url(
    state: State<'_, ConfigState>,
    url: String,
) -> AppResult<Option<ResolvedProvider>> {
    let host = match git_cli::extract_host_from_url(&url) {
        Some(h) => h,
        None => return Ok(None),
    };
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let kind = config::provider_kind_for_host(&guard, &host);
    Ok(Some(ResolvedProvider { host, kind }))
}

/// Built-in provider hosts — not user-editable / removable.
const BUILT_IN_HOSTS: &[&str] = &["github.com", "gitlab.com", "codeberg.org"];

#[tauri::command]
pub fn list_provider_profiles(
    state: State<'_, ConfigState>,
) -> AppResult<Vec<config::ProviderProfile>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.provider_profiles.clone())
}

/// Register (or update) a self-hosted host so sign-in / provider resolution
/// knows its kind. Upserts a single-host profile keyed by host; built-ins are
/// rejected.
#[tauri::command]
pub fn register_provider_host(
    state: State<'_, ConfigState>,
    name: String,
    host: String,
    kind: ProviderKind,
) -> AppResult<()> {
    let host_l = host.trim().to_ascii_lowercase();
    if host_l.is_empty() {
        return Err(AppError::Config("Host is required.".into()));
    }
    if BUILT_IN_HOSTS.contains(&host_l.as_str()) {
        return Err(AppError::Config(format!(
            "{host_l} is a built-in provider and can't be re-registered."
        )));
    }
    let trimmed = name.trim();
    let name = if trimmed.is_empty() {
        host_l.clone()
    } else {
        trimmed.to_string()
    };
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let snapshot = guard.clone();
    if let Some(p) = guard
        .provider_profiles
        .iter_mut()
        .find(|p| p.hosts.iter().any(|h| h.eq_ignore_ascii_case(&host_l)))
    {
        p.name = name;
        p.kind = kind.clone();
    } else {
        guard.provider_profiles.push(config::ProviderProfile {
            name,
            hosts: vec![host_l.clone()],
            kind: kind.clone(),
        });
    }
    config::save_or_restore(&mut guard, snapshot)?;
    config::append_audit(&format!("provider.register host={host_l} kind={kind:?}"))?;
    Ok(())
}

#[tauri::command]
pub fn remove_provider_host(state: State<'_, ConfigState>, host: String) -> AppResult<()> {
    let host_l = host.trim().to_ascii_lowercase();
    if BUILT_IN_HOSTS.contains(&host_l.as_str()) {
        return Err(AppError::Config(format!(
            "{host_l} is a built-in provider and can't be removed."
        )));
    }
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let snapshot = guard.clone();
    let before = guard.provider_profiles.len();
    guard
        .provider_profiles
        .retain(|p| !p.hosts.iter().any(|h| h.eq_ignore_ascii_case(&host_l)));
    if guard.provider_profiles.len() != before {
        config::save_or_restore(&mut guard, snapshot)?;
        config::append_audit(&format!("provider.remove host={host_l}"))?;
    }
    Ok(())
}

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
pub fn validate_pat(
    state: State<'_, ConfigState>,
    provider: ProviderKind,
    host: String,
    token: String,
) -> AppResult<ValidatedAccount> {
    if token.trim().is_empty() {
        return Err(AppError::Config("Token is empty.".into()));
    }
    let insecure = resolve_insecure(&state, &host)?;
    provider::for_kind(&provider).validate_pat(&host, token.trim(), insecure)
}

#[tauri::command]
pub fn sign_in_with_pat(
    state: State<'_, ConfigState>,
    provider: ProviderKind,
    host: String,
    token: String,
    display_name: String,
    email: String,
) -> AppResult<Identity> {
    let token = token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::Config("Token is empty.".into()));
    }

    // Defence-in-depth: never trust the JS-side preview alone.
    let insecure = resolve_insecure(&state, &host)?;
    let validated = provider::for_kind(&provider).validate_pat(&host, &token, insecure)?;

    let display_name = display_name.trim().to_string();
    let email = email.trim().to_string();
    if display_name.is_empty() {
        return Err(AppError::Config("Display name is required.".into()));
    }
    if email.is_empty() {
        return Err(AppError::Config("Email is required.".into()));
    }

    let scopes = validated.scopes.clone();
    let login = validated.login.clone();

    // Single-lock window so a concurrent sign-in of the same
    // (host, kind, login) can't race us between lookup and upsert.
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let target_id =
        config::find_existing_signin_target(&guard, &host, &provider, &login)
            .unwrap_or_else(Uuid::new_v4);
    let backend = credentials::resolve_from_config(&guard);
    let keychain_key = credentials::account_for_token(target_id);
    credentials::store(backend, &keychain_key, &token)?;

    let incoming = Identity {
        id: target_id,
        display_name: display_name.clone(),
        email: email.clone(),
        auth: AuthMethod::Token {
            keychain_key: keychain_key.clone(),
            username_hint: Some(login.clone()),
            host: host.clone(),
            provider_kind: Some(provider.clone()),
            refresh_keychain_key: None,
            expires_at: None,
            scopes,
            issuer: TokenIssuer::Pat,
            oauth_client_id: None,
            oauth_app_foreign: false,
        },
        signing_key: None,
        sign_commits: false,
        signing_format: config::SigningFormat::default(),
        display_avatar_url: validated.avatar_url.clone(),
        needs_reauth: false,
    };
    let snapshot = guard.clone();
    let (final_id, outcome) =
        config::upsert_identity_for_signin(&mut guard, &host, &provider, &login, incoming);

    let verb = match &outcome {
        config::UpsertOutcome::Inserted => "account.sign_in",
        config::UpsertOutcome::Refreshed { .. } => "account.sign_in_refresh",
    };
    let commit_result = config::append_audit(&format!(
        "{verb} provider={:?} host={} login={} identity={}",
        provider, host, login, final_id
    ))
    .and_then(|_| config::save(&guard));
    // A re-sign-in has already rotated the secret in place, so its metadata stays
    // to match: restoring the old record could pair a PAT's with an OAuth token.
    if let (Err(e), config::UpsertOutcome::Inserted) = (&commit_result, &outcome) {
        config::restore_after_failed_save(&mut guard, snapshot, e);
    }
    let saved = guard.identities.iter().find(|i| i.id == final_id).cloned();
    drop(guard);

    if let Err(e) = commit_result {
        // Only roll back the keyring write on Inserted failure. On Refreshed
        // we just rotated an existing user's secret in place — deleting it
        // would lock them out, and the rotated token is recoverable by
        // re-running sign-in.
        if matches!(outcome, config::UpsertOutcome::Inserted) {
            let _ = credentials::delete(backend, &keychain_key);
        }
        return Err(e);
    }

    saved.ok_or_else(|| AppError::Config("identity vanished after save".into()))
}

#[tauri::command]
pub fn validate_user_pass(
    state: State<'_, ConfigState>,
    provider: ProviderKind,
    host: String,
    username: String,
    password: String,
) -> AppResult<ValidatedAccount> {
    if username.trim().is_empty() || password.is_empty() {
        return Err(AppError::Config("Username and password are required.".into()));
    }
    let insecure = resolve_insecure(&state, &host)?;
    provider::for_kind(&provider).validate_user_pass(&host, username.trim(), &password, insecure)
}

#[tauri::command]
pub fn sign_in_with_user_pass(
    state: State<'_, ConfigState>,
    provider: ProviderKind,
    host: String,
    username: String,
    password: String,
    display_name: String,
    email: String,
) -> AppResult<Identity> {
    let username = username.trim().to_string();
    if username.is_empty() {
        return Err(AppError::Config("Username is required.".into()));
    }
    if password.is_empty() {
        return Err(AppError::Config("Password is required.".into()));
    }

    let insecure = resolve_insecure(&state, &host)?;
    let validated =
        provider::for_kind(&provider).validate_user_pass(&host, &username, &password, insecure)?;
    let display_name = display_name.trim().to_string();
    let email = email.trim().to_string();
    if display_name.is_empty() {
        return Err(AppError::Config("Display name is required.".into()));
    }
    if email.is_empty() {
        return Err(AppError::Config("Email is required.".into()));
    }

    // `validated.login` may be the canonical case from the provider; the
    // `username` arg is what the user typed. Match on `username` to stay
    // consistent with what gets stored in `AuthMethod::UserPass.username`.
    let login = username.clone();
    let avatar_url = validated.avatar_url.clone();

    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let target_id =
        config::find_existing_signin_target(&guard, &host, &provider, &login)
            .unwrap_or_else(Uuid::new_v4);
    let backend = credentials::resolve_from_config(&guard);
    let password_keychain_key = credentials::account_for_password(target_id);
    credentials::store(backend, &password_keychain_key, &password)?;

    let incoming = Identity {
        id: target_id,
        display_name: display_name.clone(),
        email: email.clone(),
        auth: AuthMethod::UserPass {
            username: username.clone(),
            password_keychain_key: password_keychain_key.clone(),
            host: host.clone(),
            provider_kind: Some(provider.clone()),
        },
        signing_key: None,
        sign_commits: false,
        signing_format: config::SigningFormat::default(),
        display_avatar_url: avatar_url,
        needs_reauth: false,
    };
    let snapshot = guard.clone();
    let (final_id, outcome) =
        config::upsert_identity_for_signin(&mut guard, &host, &provider, &login, incoming);

    let verb = match &outcome {
        config::UpsertOutcome::Inserted => "account.sign_in_user_pass",
        config::UpsertOutcome::Refreshed { .. } => "account.sign_in_user_pass_refresh",
    };
    let commit_result = config::append_audit(&format!(
        "{verb} provider={:?} host={} username={} identity={}",
        provider, host, login, final_id
    ))
    .and_then(|_| config::save(&guard));
    // A re-sign-in has already rotated the secret in place, so its metadata stays
    // to match: restoring the old record could pair a PAT's with an OAuth token.
    if let (Err(e), config::UpsertOutcome::Inserted) = (&commit_result, &outcome) {
        config::restore_after_failed_save(&mut guard, snapshot, e);
    }
    let saved = guard.identities.iter().find(|i| i.id == final_id).cloned();
    drop(guard);

    if let Err(e) = commit_result {
        if matches!(outcome, config::UpsertOutcome::Inserted) {
            let _ = credentials::delete(backend, &password_keychain_key);
        }
        return Err(e);
    }

    saved.ok_or_else(|| AppError::Config("identity vanished after save".into()))
}

#[tauri::command]
pub fn sign_out(state: State<'_, ConfigState>, identity_id: Uuid) -> AppResult<Identity> {
    let (backend, auth, identity) = with_config(&state, |cfg| {
        let backend = credentials::resolve_from_config(cfg);
        let id = cfg
            .identities
            .iter_mut()
            .find(|i| i.id == identity_id)
            .ok_or_else(|| AppError::Config(format!("identity not found: {identity_id}")))?;
        let auth = std::mem::replace(&mut id.auth, AuthMethod::None);
        id.display_avatar_url = None;
        config::append_audit(&format!("account.sign_out identity={}", identity_id))?;
        Ok((backend, auth, id.clone()))
    })?;
    // Only once the signed-out config is saved. A failed save rolls the identity
    // back to signed in, and deleted secrets can't be rolled back with it.
    match &auth {
        AuthMethod::Token {
            keychain_key,
            refresh_keychain_key,
            ..
        } => {
            let _ = credentials::delete(backend, keychain_key);
            if let Some(rk) = refresh_keychain_key {
                let _ = credentials::delete(backend, rk);
            }
        }
        AuthMethod::UserPass {
            password_keychain_key,
            ..
        } => {
            let _ = credentials::delete(backend, password_keychain_key);
        }
        _ => {}
    }
    Ok(identity)
}

/// Fire-and-forget bulk refresh, called by the frontend's window-focus handler.
/// The heavy lifting is in `token_refresh::refresh_all_oauth_identities`; this
/// command just exposes it to JS.
#[tauri::command]
pub async fn refresh_all_oauth_identities(state: State<'_, ConfigState>) -> AppResult<()> {
    crate::token_refresh::refresh_all_oauth_identities(&state).await;
    crate::token_refresh::identify_legacy_github_apps(&state).await;
    Ok(())
}

#[cfg(test)]
mod fork_tests {
    use super::*;

    #[test]
    fn a_fork_remote_never_takes_a_name_in_use() {
        assert_eq!(free_remote_name(&["origin".into()]), "fork");
        assert_eq!(free_remote_name(&["origin".into(), "fork".into()]), "fork-2");
        assert_eq!(free_remote_name(&["fork".into(), "fork-2".into()]), "fork-3");
    }

    #[test]
    fn nested_gitlab_paths_split_on_the_last_segment() {
        assert_eq!(split_repo_path("a/b/c"), ("a/b".to_string(), "c".to_string()));
    }
}
