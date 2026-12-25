//! OAuth access-token refresh.
//!
//! OAuth access tokens from Codeberg/Forgejo (and GitLab) expire after a short
//! TTL (~1h). Sign-in already captures the refresh token (keychain slot
//! `refresh:<uuid>`) and computes `expires_at`, but nothing renews them — so
//! once the TTL lapses the askpass shim keeps serving a dead token and every
//! git op 401s with "Bad credentials" until the user re-signs-in.
//!
//! `ensure_fresh_token` closes that gap. It's the **proactive** half of the
//! hybrid refresh: callers invoke it before a network git op, and if the token
//! is within `EXPIRY_BUFFER_SECS` of expiry it mints a fresh access token from
//! the refresh token and rotates both keychain slots + the stored `expires_at`
//! *before* git runs. The **reactive** half (retry-on-401) lives in
//! `commands::repo`, which calls this with `force = true` when a git op fails
//! with `BadCredentials` (covering clock skew, a missing `expires_in`, and
//! early server-side revocation that the expiry math can't see).
//!
//! Refresh runs through the same askpass keychain slot the shim reads, so no
//! shim changes are needed — the next git invocation reads the fresh token.

use crate::config::{
    AuthMethod, Config, ConfigState, CredentialBackend, OAuthAppOverride, ProviderKind, TokenIssuer,
};
use crate::credentials;
use crate::error::{AppError, AppResult};
use crate::provider::{self, OAuthConfig};
use crate::tls_config;
use crate::config;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use tauri::State;
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

/// Refresh slightly ahead of true expiry to absorb the round-trip and a small
/// amount of clock skew (a client clock a minute fast still refreshes in time).
const EXPIRY_BUFFER_SECS: i64 = 60;

/// The token fields `ensure_fresh_token` needs, extracted from config under a
/// brief lock so the mutex is never held across network / keychain IO.
#[derive(Clone)]
struct RefreshTarget {
    host: String,
    provider_kind: ProviderKind,
    keychain_key: String,
    refresh_keychain_key: String,
    expires_at: Option<DateTime<Utc>>,
    insecure: bool,
    /// The grant was already found dead (`invalid_grant`) — skip refresh so a
    /// periodic op doesn't re-hammer the dead refresh token every cycle.
    needs_reauth: bool,
    /// The app that minted the grant, when recorded. A refresh has to present it.
    minted_by: Option<String>,
}

/// Read the refreshable-token state for `id`, or `None` when refresh doesn't
/// apply: not an OAuth-PKCE token, no stored refresh token, or no known
/// provider. PATs (`issuer == Pat`) and GitHub default tokens (no refresh
/// slot) fall out here and are left to the existing recovery UX on failure.
fn read_target(cfg: &Config, id: Uuid) -> Option<RefreshTarget> {
    let identity = cfg.identities.iter().find(|i| i.id == id)?;
    let AuthMethod::Token {
        keychain_key,
        host,
        provider_kind,
        refresh_keychain_key,
        expires_at,
        issuer,
        oauth_client_id,
        ..
    } = &identity.auth
    else {
        return None;
    };
    if *issuer != TokenIssuer::OauthPkce {
        return None;
    }
    let refresh_keychain_key = refresh_keychain_key.clone()?;
    let provider_kind = provider_kind.clone()?;
    Some(RefreshTarget {
        host: host.clone(),
        provider_kind,
        keychain_key: keychain_key.clone(),
        refresh_keychain_key,
        expires_at: *expires_at,
        insecure: tls_config::is_host_insecure(cfg, host),
        needs_reauth: identity.needs_reauth,
        minted_by: oauth_client_id.clone(),
    })
}

/// True when the token is at/within the buffer of expiry. A `None` expiry
/// (provider returned no `expires_in`) is treated as non-expiring for the
/// proactive path — the reactive 401 path (`force`) handles those tokens.
fn is_expiring(expires_at: Option<DateTime<Utc>>) -> bool {
    match expires_at {
        Some(exp) => Utc::now() >= exp - ChronoDuration::seconds(EXPIRY_BUFFER_SECS),
        None => false,
    }
}

/// Per-identity single-flight: a fetch-all that fires N concurrent ops for the
/// same account refreshes exactly once. The async mutex is held across the
/// blocking refresh await; waiters re-check and find the token already fresh.
fn lock_for(id: Uuid) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<std::sync::Mutex<HashMap<Uuid, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().expect("refresh-locks mutex poisoned");
    guard
        .entry(id)
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

/// Resolve the OAuth client_id + optional client_secret for `host`, matching
/// exactly what minted the original grant (BYO override beats the baked-in
/// default). A refresh whose client_id differs from the issuer's is rejected,
/// so this MUST mirror `commands::oauth::start_oauth_flow`'s resolution — both
/// call here. The optional secret read hits the keychain, so callers must not
/// hold the config mutex when invoking this.
pub fn resolve_client_creds(
    override_entry: Option<&OAuthAppOverride>,
    backend: CredentialBackend,
    provider_cfg: &OAuthConfig,
    host: &str,
) -> AppResult<(String, Option<String>)> {
    // A BYO override pins its own id + secret; only when there's no override do
    // we fall back to the baked-in default pair. The default secret must never
    // be paired with an override's (different) client_id.
    let (client_id, client_secret) = match override_entry {
        Some(o) => {
            let secret = o
                .client_secret_keychain_key
                .as_deref()
                .map(|k| credentials::read(backend, k))
                .transpose()?;
            (o.client_id.clone(), secret)
        }
        None => {
            let id = provider_cfg.default_client_id.clone().ok_or_else(|| {
                AppError::Config(format!(
                    "No OAuth client ID for {host}. Add one in Preferences → Accounts → BYO OAuth app."
                ))
            })?;
            (id, provider_cfg.default_client_secret.clone())
        }
    };
    Ok((client_id, client_secret))
}

/// The Gitea/Forgejo client that minted every default-flow token from before
/// tokens recorded their app. No longer a default for new sign-ins (see
/// `GiteaApi::oauth_config`); kept so those grants still refresh rather than
/// sending everyone who signed in that way back to the sign-in dialog.
const LEGACY_FORGEJO_CLIENT_ID: &str = "a4792ccc-144e-407e-86c9-5e7d8d9c3269";

/// The client to present when refreshing a grant. Providers reject a refresh
/// from any client but the one that minted it, so the app recorded on the token
/// wins over whatever this build would use for a new sign-in. A different
/// build, a removed default or a changed BYO entry then can't strand the grant.
///
/// - Recorded and matching the BYO entry or the default: that pair, with its
///   secret.
/// - Recorded and matching neither: the id alone. Every client whose tokens
///   refresh here (Gitea/Forgejo, Codeberg, GitLab) is a public PKCE client; a
///   confidential one needs its secret configured again, as BYO.
/// - Not recorded: today's resolution, and for a Gitea/Forgejo host with no
///   default, the legacy client that minted those tokens.
pub fn refresh_client_creds(
    minted_by: Option<&str>,
    override_entry: Option<&OAuthAppOverride>,
    backend: CredentialBackend,
    provider_cfg: &OAuthConfig,
    provider_kind: &ProviderKind,
    host: &str,
) -> AppResult<(String, Option<String>)> {
    if let Some(id) = minted_by {
        if override_entry.is_some_and(|o| o.client_id == id) {
            return resolve_client_creds(override_entry, backend, provider_cfg, host);
        }
        if provider_cfg.default_client_id.as_deref() == Some(id) {
            return resolve_client_creds(None, backend, provider_cfg, host);
        }
        return Ok((id.to_string(), None));
    }
    match resolve_client_creds(override_entry, backend, provider_cfg, host) {
        Err(_)
            if override_entry.is_none()
                && provider_cfg.default_client_id.is_none()
                && matches!(provider_kind, ProviderKind::Forgejo | ProviderKind::Gitea) =>
        {
            Ok((LEGACY_FORGEJO_CLIENT_ID.to_string(), None))
        }
        other => other,
    }
}

/// A second client to try when refreshing an unrecorded grant fails: the legacy
/// Gitea/Forgejo client. An unrecorded grant predates tokens recording their
/// app, so `refresh_client_creds` can only guess, and a build that has since
/// gained its own default (or a BYO entry) guesses its own client for a grant
/// the legacy one minted. A rejected refresh consumes nothing, so one retry is
/// safe. Codeberg's grants were always minted by Gitsktop's own client.
pub fn legacy_retry_client(
    minted_by: Option<&str>,
    provider_kind: &ProviderKind,
    host: &str,
    tried: &str,
) -> Option<String> {
    (minted_by.is_none()
        && matches!(provider_kind, ProviderKind::Forgejo | ProviderKind::Gitea)
        && !host.eq_ignore_ascii_case("codeberg.org")
        && tried != LEGACY_FORGEJO_CLIENT_ID)
        .then(|| LEGACY_FORGEJO_CLIENT_ID.to_string())
}

/// Ensure the identity's OAuth access token is fresh enough to use.
///
/// Returns `Ok(true)` only when a refresh actually happened (token rotated +
/// persisted) — the reactive caller uses that as the signal to retry the git
/// op. `Ok(false)` means "no refresh needed / not applicable / refresh failed
/// but was swallowed" (the caller proceeds and lets the existing recovery UX
/// fire). The only `Err` is a poisoned config mutex (a programming bug).
///
/// `force = true` (reactive 401 path) skips the proactive expiry check and
/// refreshes unless a concurrent op already did so.
pub async fn ensure_fresh_token(
    state: &State<'_, ConfigState>,
    identity_id: Uuid,
    force: bool,
) -> AppResult<bool> {
    // 1. Snapshot the token fields; bail out fast if refresh doesn't apply.
    let target = {
        let guard = lock_cfg(state)?;
        match read_target(&guard, identity_id) {
            Some(t) => t,
            None => return Ok(false),
        }
    };
    // Grant already known-dead: don't re-hammer it (proactive *or* reactive) —
    // the UI's re-sign-in is the only thing that clears `needs_reauth`.
    if target.needs_reauth {
        return Ok(false);
    }
    if !force && !is_expiring(target.expires_at) {
        return Ok(false);
    }

    // 2. Single-flight: serialize same-identity refreshes.
    let flight = lock_for(identity_id);
    let _flight_guard = flight.lock().await;

    // 3. Re-check after acquiring the lock — a sibling may have just refreshed.
    let current = {
        let guard = lock_cfg(state)?;
        match read_target(&guard, identity_id) {
            Some(t) => t,
            None => return Ok(false),
        }
    };
    // A sibling that lost the same refresh-token race may have just discovered
    // the grant is dead — don't burn a second doomed attempt.
    if current.needs_reauth {
        return Ok(false);
    }
    if force {
        // A sibling op's reactive refresh between our 401 and this lock would
        // have advanced expires_at and made the token fresh — retry with theirs
        // rather than burning our (now-stale) refresh token a second time.
        if current.expires_at != target.expires_at && !is_expiring(current.expires_at) {
            return Ok(true);
        }
    } else if !is_expiring(current.expires_at) {
        return Ok(false);
    }

    // 4. Read the refresh token + resolve client creds (no config lock held).
    let backend = {
        let guard = lock_cfg(state)?;
        credentials::resolve_from_config(&guard)
    };
    let refresh_token = match credentials::read(backend, &current.refresh_keychain_key) {
        Ok(t) => t,
        Err(e) => return Ok(swallow(&current, identity_id, "read_refresh", &e)),
    };
    let override_entry = {
        let guard = lock_cfg(state)?;
        guard
            .oauth_overrides
            .get(&current.host.to_ascii_lowercase())
            .cloned()
    };
    let provider_cfg = provider::for_kind(&current.provider_kind).oauth_config(&current.host)?;
    let (client_id, client_secret) =
        match refresh_client_creds(
            current.minted_by.as_deref(),
            override_entry.as_ref(),
            backend,
            &provider_cfg,
            &current.provider_kind,
            &current.host,
        ) {
            Ok(c) => c,
            Err(e) => return Ok(swallow(&current, identity_id, "client_creds", &e)),
        };

    // 5. Refresh over the network on the blocking pool (ureq is sync).
    let kind = current.provider_kind.clone();
    let host = current.host.clone();
    let insecure = current.insecure;
    let retry = legacy_retry_client(current.minted_by.as_deref(), &kind, &host, &client_id);
    let (resp, used_client_id) = tauri::async_runtime::spawn_blocking(move || {
        let api = provider::for_kind(&kind);
        let first =
            api.refresh_oauth_token(&host, &refresh_token, &client_id, client_secret.as_deref(), insecure);
        match (first, retry) {
            (Err(_), Some(legacy)) => (
                api.refresh_oauth_token(&host, &refresh_token, &legacy, None, insecure),
                legacy,
            ),
            (r, _) => (r, client_id),
        }
    })
    .await
    .map_err(|e| AppError::Config(format!("token refresh task failed to join: {e}")))?;
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            // A dead grant (`invalid_grant`) is unrecoverable without re-auth:
            // flag the identity so the UI can prompt re-sign-in and so future
            // ops short-circuit instead of re-hitting the dead token. Transient
            // errors are left unflagged (the next op retries normally).
            if matches!(e, AppError::OAuthInvalidGrant { .. }) {
                mark_needs_reauth(state, identity_id)?;
            }
            return Ok(swallow(&current, identity_id, "refresh", &e));
        }
    };

    // 6. Write-back: secrets before config, so the keychain (what the askpass
    //    shim reads) is never staler than what config advertises.
    if let Err(e) = credentials::store(backend, &current.keychain_key, &resp.access_token) {
        return Ok(swallow(&current, identity_id, "store_access", &e));
    }
    if let Some(rt) = &resp.refresh_token {
        // Rotation: overwrite the same `refresh:<uuid>` slot in place. A
        // failure here leaves a fresh access token (good for this TTL) but a
        // stale refresh token (next refresh will fail → recovery UX); log it.
        if let Err(e) = credentials::store(backend, &current.refresh_keychain_key, rt) {
            let _ = config::append_audit(&format!(
                "account.token_refresh_rotate_fail host={} identity={} reason={}",
                current.host,
                identity_id,
                short(&e)
            ));
        }
    }
    let new_expires_at = resp
        .expires_in
        .and_then(|s| ChronoDuration::try_seconds(s as i64))
        .map(|d| Utc::now() + d);
    let new_scopes: Vec<String> = resp
        .scope
        .as_deref()
        .map(|s| {
            s.split(|c: char| c == ' ' || c == ',')
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    {
        let mut guard = lock_cfg(state)?;
        if let Some(identity) = guard.identities.iter_mut().find(|i| i.id == identity_id) {
            // A fresh token landed — any prior dead-grant flag is now stale.
            identity.needs_reauth = false;
            if let AuthMethod::Token {
                expires_at, scopes, oauth_client_id, ..
            } = &mut identity.auth
            {
                *expires_at = new_expires_at;
                // The refresh succeeded, so this client is the one that minted it.
                oauth_client_id.get_or_insert_with(|| used_client_id.clone());
                if !new_scopes.is_empty() {
                    *scopes = new_scopes;
                }
            }
        }
        config::save(&guard)?;
    }
    config::append_audit(&format!(
        "account.token_refresh provider={:?} host={} identity={}",
        current.provider_kind, current.host, identity_id
    ))?;
    Ok(true)
}

/// Iterate every identity and proactively refresh any OAuth access token that's
/// within `EXPIRY_BUFFER_SECS` of expiry. Driven by the window-focus / resume
/// handler in the frontend so an idle return to the app keeps the refresh-token
/// chain alive — without this the user only ever refreshes via a git op, and a
/// long idle gap can blow past the *refresh* token's own server-side TTL too
/// (Forgejo/Codeberg sessions are shorter than GitHub's never-expiring tokens).
///
/// Fire-and-forget: `ensure_fresh_token` already single-flights per identity,
/// audits failures, and short-circuits non-applicable identities (PATs, GitHub
/// default tokens, `needs_reauth = true`), so this helper only needs to feed it
/// every identity ID and swallow the result.
pub async fn refresh_all_oauth_identities(state: &State<'_, ConfigState>) {
    let ids: Vec<Uuid> = match lock_cfg(state) {
        Ok(guard) => guard.identities.iter().map(|i| i.id).collect(),
        Err(_) => return,
    };
    for id in ids {
        let _ = ensure_fresh_token(state, id, false).await;
    }
}

/// Find out which GitHub tokens from before `oauth_client_id` was recorded are
/// this build's own app's, and record it either way.
///
/// An org approves OAuth apps one at a time, so the app behind a token decides
/// what it can reach, and GitHub answers an unapproved app's request for a
/// private repository with "Repository not found". With the app unrecorded the
/// UI could only say "an unknown app". Needs this build's own GitHub app, since
/// GitHub only answers an app about its own tokens. Checked once per token: a
/// recorded id or the foreign flag ends it, and a re-sign-in replaces both.
pub async fn identify_legacy_github_apps(state: &State<'_, ConfigState>) {
    let Some(own_id) = provider::for_kind(&ProviderKind::GitHub)
        .oauth_config("github.com")
        .ok()
        .and_then(|c| c.default_client_id.zip(c.default_client_secret))
    else {
        return;
    };
    let (backend, targets) = match lock_cfg(state) {
        Ok(guard) => {
            let targets: Vec<(Uuid, String)> = guard
                .identities
                .iter()
                .filter_map(|i| match &i.auth {
                    AuthMethod::Token {
                        keychain_key,
                        host,
                        issuer: TokenIssuer::OauthPkce,
                        oauth_client_id: None,
                        oauth_app_foreign: false,
                        ..
                    } if host.eq_ignore_ascii_case("github.com") => {
                        Some((i.id, keychain_key.clone()))
                    }
                    _ => None,
                })
                .collect();
            (credentials::resolve_from_config(&guard), targets)
        }
        Err(_) => return,
    };
    for (id, keychain_key) in targets {
        let Ok(token) = credentials::read(backend, &keychain_key) else {
            continue;
        };
        let (app_id, app_secret) = own_id.clone();
        let asked = token.clone();
        let checked = tauri::async_runtime::spawn_blocking(move || {
            provider::github_token_is_from_app(&app_id, &app_secret, &asked)
        })
        .await;
        // A failure to ask (offline, rate limit) records nothing, so the next
        // launch asks again.
        let Ok(Ok(ours)) = checked else {
            continue;
        };
        let Ok(mut guard) = lock_cfg(state) else {
            return;
        };
        let snapshot = guard.clone();
        let mut changed = false;
        if let Some(identity) = guard.identities.iter_mut().find(|i| i.id == id) {
            if let AuthMethod::Token {
                keychain_key: k,
                issuer,
                oauth_client_id,
                oauth_app_foreign,
                ..
            } = &mut identity.auth
            {
                // Only if it's still the token that was checked. The keychain
                // slot is derived from the identity, so a sign-in during the
                // check (a PAT, or OAuth again) reuses it: compare the secret
                // itself, read under the lock so no sign-in can land between.
                if *k == keychain_key
                    && matches!(issuer, TokenIssuer::OauthPkce)
                    && oauth_client_id.is_none()
                    && !*oauth_app_foreign
                    && credentials::read(backend, &keychain_key).is_ok_and(|now| now == token)
                {
                    if ours {
                        *oauth_client_id = Some(own_id.0.clone());
                    } else {
                        *oauth_app_foreign = true;
                    }
                    changed = true;
                }
            }
        }
        if changed {
            let line = format!(
                "account.oauth_app_identified identity={id} app={}",
                if ours { own_id.0.as_str() } else { "other" }
            );
            if config::append_audit(&line).and_then(|_| config::save(&guard)).is_err() {
                *guard = snapshot;
            }
        }
    }
}

/// Run a network operation with hybrid OAuth token refresh — the single
/// orchestration shared by git ops (`commands::repo`) and provider REST calls
/// (`commands::account`):
///
/// 1. **Proactive** — refresh the identity's access token if it's near expiry
///    before the first attempt, so the common case never 401s.
/// 2. **Reactive** — if the attempt fails an auth check (`is_auth_failure`) and
///    a forced refresh actually succeeds, retry exactly once. Backstops clock
///    skew, a missing `expires_in`, and early server-side revocation.
///
/// `prepare` runs on the async side before each attempt to produce the owned
/// input the blocking `run` needs (git passes `()` and reads its token via the
/// askpass shim; REST snapshots host/kind/secret so the retry picks up the
/// rotated token). `run` executes on the blocking pool and may run twice, so it
/// is `Fn`. Retry is at-most-once and never recurses; only ops safe to re-run
/// on a failed-auth attempt (nothing transferred) should use this.
pub async fn with_refresh<I, T, P, R, Q>(
    state: &State<'_, ConfigState>,
    identity_id: Option<Uuid>,
    is_auth_failure: Q,
    prepare: P,
    run: R,
) -> AppResult<T>
where
    I: Send + 'static,
    T: Send + 'static,
    P: Fn() -> AppResult<I>,
    R: Fn(I) -> AppResult<T> + Send + Sync + 'static,
    Q: Fn(&AppError) -> bool,
{
    async fn spawn<T: Send + 'static>(
        f: impl FnOnce() -> AppResult<T> + Send + 'static,
    ) -> AppResult<T> {
        tauri::async_runtime::spawn_blocking(f)
            .await
            .map_err(|e| AppError::Config(format!("blocking task failed to join: {e}")))?
    }

    let run = Arc::new(run);

    // Proactive: swallowed failures (Ok(false)) just let the op proceed and the
    // recovery UX fire; only a poisoned mutex is Err — ignore it.
    if let Some(id) = identity_id {
        let _ = ensure_fresh_token(state, id, false).await;
    }

    let input = prepare()?;
    let first = {
        let r = Arc::clone(&run);
        spawn(move || r(input)).await
    };

    if first.as_ref().err().is_some_and(|e| is_auth_failure(e)) {
        if let Some(id) = identity_id {
            if ensure_fresh_token(state, id, true).await.unwrap_or(false) {
                let input = prepare()?;
                let r = Arc::clone(&run);
                return spawn(move || r(input)).await;
            }
        }
    }
    first
}

/// Persist `needs_reauth = true` for `id` and audit it. Called when a refresh
/// fails with `invalid_grant`: the refresh token is dead server-side, so we
/// record that the identity needs re-sign-in (the UI watches this flag) and
/// stop further refresh attempts until it's cleared.
fn mark_needs_reauth(state: &State<'_, ConfigState>, id: Uuid) -> AppResult<()> {
    {
        let mut guard = lock_cfg(state)?;
        if let Some(identity) = guard.identities.iter_mut().find(|i| i.id == id) {
            if identity.needs_reauth {
                return Ok(());
            }
            identity.needs_reauth = true;
        }
        config::save(&guard)?;
    }
    config::append_audit(&format!("account.needs_reauth identity={id}"))?;
    Ok(())
}

fn lock_cfg<'a>(
    state: &'a State<'_, ConfigState>,
) -> AppResult<std::sync::MutexGuard<'a, Config>> {
    state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))
}

/// Sync, single-threaded variant of `ensure_fresh_token` for the headless CLI.
///
/// Operates on a `&mut Config` the caller has already loaded (and ideally is
/// holding an exclusive `flock` on `config.json` around), skips the in-process
/// single-flight async mutex (CLI processes are short-lived and independent —
/// cross-process serialization is the caller's flock job), and runs the ureq
/// HTTP call inline instead of `tauri::async_runtime::spawn_blocking`. The
/// caller is responsible for `config::save(cfg)` after a successful return;
/// keychain rotation has already happened.
///
/// Same return-shape contract as `ensure_fresh_token`: `Ok(true)` means a
/// refresh actually happened (token rotated + cfg mutated), `Ok(false)` means
/// no refresh needed / not applicable / failure swallowed for recovery UX.
pub fn ensure_fresh_token_inner_sync(
    cfg: &mut Config,
    identity_id: Uuid,
    force: bool,
) -> AppResult<bool> {
    let target = match read_target(cfg, identity_id) {
        Some(t) => t,
        None => return Ok(false),
    };
    if target.needs_reauth {
        return Ok(false);
    }
    if !force && !is_expiring(target.expires_at) {
        return Ok(false);
    }

    let backend = credentials::resolve_from_config(cfg);
    let refresh_token = match credentials::read(backend, &target.refresh_keychain_key) {
        Ok(t) => t,
        Err(e) => return Ok(swallow(&target, identity_id, "read_refresh", &e)),
    };
    let override_entry = cfg
        .oauth_overrides
        .get(&target.host.to_ascii_lowercase())
        .cloned();
    let provider_cfg = provider::for_kind(&target.provider_kind).oauth_config(&target.host)?;
    let (client_id, client_secret) =
        match refresh_client_creds(
            target.minted_by.as_deref(),
            override_entry.as_ref(),
            backend,
            &provider_cfg,
            &target.provider_kind,
            &target.host,
        ) {
            Ok(c) => c,
            Err(e) => return Ok(swallow(&target, identity_id, "client_creds", &e)),
        };
    let api = provider::for_kind(&target.provider_kind);
    let first = api.refresh_oauth_token(
        &target.host,
        &refresh_token,
        &client_id,
        client_secret.as_deref(),
        target.insecure,
    );
    let retry =
        legacy_retry_client(target.minted_by.as_deref(), &target.provider_kind, &target.host, &client_id);
    let (resp, used_client_id) = match (first, retry) {
        (Err(_), Some(legacy)) => (
            api.refresh_oauth_token(&target.host, &refresh_token, &legacy, None, target.insecure),
            legacy,
        ),
        (r, _) => (r, client_id),
    };
    let resp = match resp {
        Ok(r) => r,
        Err(e) => {
            if matches!(e, AppError::OAuthInvalidGrant { .. }) {
                if let Some(identity) = cfg.identities.iter_mut().find(|i| i.id == identity_id) {
                    if !identity.needs_reauth {
                        identity.needs_reauth = true;
                        let _ = config::append_audit(&format!(
                            "cli.needs_reauth identity={identity_id}"
                        ));
                    }
                }
            }
            return Ok(swallow(&target, identity_id, "refresh", &e));
        }
    };

    if let Err(e) = credentials::store(backend, &target.keychain_key, &resp.access_token) {
        return Ok(swallow(&target, identity_id, "store_access", &e));
    }
    if let Some(rt) = &resp.refresh_token {
        if let Err(e) = credentials::store(backend, &target.refresh_keychain_key, rt) {
            let _ = config::append_audit(&format!(
                "cli.token_refresh_rotate_fail host={} identity={} reason={}",
                target.host,
                identity_id,
                short(&e)
            ));
        }
    }
    let new_expires_at = resp
        .expires_in
        .and_then(|s| ChronoDuration::try_seconds(s as i64))
        .map(|d| Utc::now() + d);
    let new_scopes: Vec<String> = resp
        .scope
        .as_deref()
        .map(|s| {
            s.split(|c: char| c == ' ' || c == ',')
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if let Some(identity) = cfg.identities.iter_mut().find(|i| i.id == identity_id) {
        identity.needs_reauth = false;
        if let AuthMethod::Token {
            expires_at, scopes, oauth_client_id, ..
        } = &mut identity.auth
        {
            *expires_at = new_expires_at;
            // The refresh succeeded, so this client is the one that minted it.
            oauth_client_id.get_or_insert_with(|| used_client_id.clone());
            if !new_scopes.is_empty() {
                *scopes = new_scopes;
            }
        }
    }
    config::append_audit(&format!(
        "cli.token_refresh provider={:?} host={} identity={}",
        target.provider_kind, target.host, identity_id
    ))?;
    Ok(true)
}

/// Audit a swallowed refresh failure and return `false` (don't retry). The git
/// op proceeds with the existing token and, if it really is dead, surfaces the
/// established `BadCredentials` recovery banner — no loop, no new error surface.
fn swallow(target: &RefreshTarget, id: Uuid, stage: &str, e: &AppError) -> bool {
    let _ = config::append_audit(&format!(
        "account.token_refresh_fail stage={} provider={:?} host={} identity={} reason={}",
        stage,
        target.provider_kind,
        target.host,
        id,
        short(e)
    ));
    false
}

fn short(e: &AppError) -> String {
    e.to_string().chars().take(120).collect()
}

#[cfg(test)]
mod client_choice_tests {
    use super::*;

    fn cfg(default: Option<&str>, secret: Option<&str>) -> OAuthConfig {
        OAuthConfig {
            authorize_url: String::new(),
            token_url: String::new(),
            default_client_id: default.map(str::to_string),
            default_client_secret: secret.map(str::to_string),
            default_scopes: vec![],
            fixed_redirect_port: None,
        }
    }

    fn byo(id: &str) -> OAuthAppOverride {
        OAuthAppOverride {
            client_id: id.into(),
            client_secret_keychain_key: None,
            scopes: None,
            auth_url: None,
            token_url: None,
            provider_kind: ProviderKind::Forgejo,
            created_at: Utc::now(),
        }
    }

    const B: CredentialBackend = CredentialBackend::InMemory;

    #[test]
    fn the_app_that_minted_the_grant_refreshes_it() {
        // A different default (another build, or the borrowed one removed)
        // can't take over a grant it didn't mint.
        let c = cfg(Some("ours"), None);
        let got = refresh_client_creds(Some("theirs"), None, B, &c, &ProviderKind::Forgejo, "h").unwrap();
        assert_eq!(got, ("theirs".into(), None));
        // Matching the default keeps the default's secret.
        let c = cfg(Some("ours"), Some("s"));
        let got = refresh_client_creds(Some("ours"), None, B, &c, &ProviderKind::GitLab, "h").unwrap();
        assert_eq!(got, ("ours".into(), Some("s".into())));
        // A BYO entry for some other app doesn't hijack it either.
        let got = refresh_client_creds(Some("theirs"), Some(&byo("mine")), B, &c, &ProviderKind::Forgejo, "h")
            .unwrap();
        assert_eq!(got.0, "theirs");
        // A BYO entry for this very app is used, secret and all.
        let got = refresh_client_creds(Some("mine"), Some(&byo("mine")), B, &c, &ProviderKind::Forgejo, "h")
            .unwrap();
        assert_eq!(got, ("mine".into(), None));
    }

    #[test]
    fn unrecorded_forgejo_grants_fall_back_to_the_legacy_client() {
        // Minted by the borrowed default before tokens recorded their app.
        let none = cfg(None, None);
        let got = refresh_client_creds(None, None, B, &none, &ProviderKind::Forgejo, "h").unwrap();
        assert_eq!(got.0, LEGACY_FORGEJO_CLIENT_ID);
        // Not for providers that never had that default.
        assert!(refresh_client_creds(None, None, B, &none, &ProviderKind::GitHub, "h").is_err());
        // And not when this build has a default of its own: that's today's rule.
        let ours = cfg(Some("ours"), None);
        let got = refresh_client_creds(None, None, B, &ours, &ProviderKind::Forgejo, "h").unwrap();
        assert_eq!(got.0, "ours");
    }

    #[test]
    fn a_failed_guess_on_an_unrecorded_forgejo_grant_retries_the_legacy_client() {
        let legacy = Some(LEGACY_FORGEJO_CLIENT_ID.to_string());
        assert_eq!(legacy_retry_client(None, &ProviderKind::Forgejo, "git.example", "ours"), legacy);
        assert_eq!(legacy_retry_client(None, &ProviderKind::Gitea, "git.example", "ours"), legacy);
        // Recorded grants know their client; nothing to guess.
        assert_eq!(legacy_retry_client(Some("ours"), &ProviderKind::Forgejo, "git.example", "ours"), None);
        // Already tried, or never minted by it.
        assert_eq!(
            legacy_retry_client(None, &ProviderKind::Forgejo, "git.example", LEGACY_FORGEJO_CLIENT_ID),
            None
        );
        assert_eq!(legacy_retry_client(None, &ProviderKind::Forgejo, "Codeberg.org", "ours"), None);
        assert_eq!(legacy_retry_client(None, &ProviderKind::GitLab, "gitlab.com", "ours"), None);
    }
}
