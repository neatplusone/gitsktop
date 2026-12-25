use crate::config::{
    self, AuthMethod, Config, ConfigState, Identity, OAuthAppOverride, ProviderKind, TokenIssuer,
};
use crate::credentials;
use crate::error::{AppError, AppResult};
use crate::oauth_listener::{self, ListenerHandle};
use crate::provider::{self, ProviderEmail, ValidatedAccount};
use crate::tls_config;
use base64::Engine;
use chrono::{Duration as ChronoDuration, Utc};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::State;
use uuid::Uuid;
use zeroize::Zeroizing;

const FLOW_DEADLINE: Duration = Duration::from_secs(5 * 60);

pub struct OAuthFlowState(pub Mutex<HashMap<Uuid, ActiveFlow>>);

pub struct ActiveFlow {
    pub provider: ProviderKind,
    pub host: String,
    pub client_id: String,
    pub client_secret: Option<Zeroizing<String>>,
    pub redirect_uri: String,
    pub state_value: String,
    pub code_verifier: Zeroizing<String>,
    pub listener: ListenerHandle,
    // Flips true on the first poll that observes a captured callback. We return
    // `Exchanging` on that tick (so the UI stops showing "listening for the
    // callback" the moment the browser lands on the success page) and only run
    // the actual token exchange on the next poll.
    pub callback_seen: bool,
    // Once the listener captures the code, we exchange it once and stash the
    // result here so subsequent poll calls observe the same outcome.
    pub completed: Option<CompletedFlow>,
    // A terminal exchange/validate failure. Set once so a stray re-poll can't
    // retry the exchange with an already-redeemed single-use `code`.
    pub terminal_error: Option<String>,
}

pub struct CompletedFlow {
    pub token: Zeroizing<String>,
    pub refresh_token: Option<Zeroizing<String>>,
    pub expires_at: Option<chrono::DateTime<Utc>>,
    pub scopes: Vec<String>,
    pub validated: ValidatedAccount,
}

#[derive(Debug, Serialize)]
pub struct OAuthStart {
    pub flow_id: Uuid,
    pub auth_url: String,
    pub redirect_uri: String,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum OAuthStatus {
    Pending,
    /// Callback captured; the authorization code is being exchanged for a token.
    Exchanging,
    Succeeded {
        login: String,
        name: Option<String>,
        email: Option<String>,
        avatar_url: Option<String>,
        scopes: Vec<String>,
        has_refresh: bool,
        available_emails: Vec<ProviderEmail>,
    },
    Failed {
        reason: String,
    },
}

#[derive(Debug, Serialize)]
pub struct OAuthClientInfo {
    pub client_id: String,
    pub is_override: bool,
}

/// Which OAuth app a sign-in on this host would use right now, so the UI can warn
/// before a re-sign-in moves an account to a different app. Mirrors the id half of
/// `resolve_client_creds`, without reading the secret from the keychain.
#[tauri::command]
pub fn oauth_client_info(
    cfg_state: State<'_, ConfigState>,
    provider: ProviderKind,
    host: String,
) -> AppResult<OAuthClientInfo> {
    let override_id = {
        let guard = cfg_state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        guard
            .oauth_overrides
            .get(&host.to_ascii_lowercase())
            .map(|o| o.client_id.clone())
    };
    if let Some(client_id) = override_id {
        return Ok(OAuthClientInfo {
            client_id,
            is_override: true,
        });
    }
    let client_id = provider::for_kind(&provider)
        .oauth_config(&host)?
        .default_client_id
        .ok_or_else(|| AppError::Config(format!("No OAuth client ID for {host}.")))?;
    Ok(OAuthClientInfo {
        client_id,
        is_override: false,
    })
}

#[tauri::command]
pub fn start_oauth_flow(
    cfg_state: State<'_, ConfigState>,
    flow_state: State<'_, OAuthFlowState>,
    provider: ProviderKind,
    host: String,
) -> AppResult<OAuthStart> {
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err(AppError::Config("Host is empty.".into()));
    }

    // Resolve client_id + secret: BYO override beats baked-in default. Shared
    // with `token_refresh::ensure_fresh_token` so a refresh presents exactly
    // the client_id that minted the grant (providers reject a mismatch).
    let (client_id, client_secret, auth_url_override, scopes_override) = {
        let guard = cfg_state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let backend = credentials::resolve_from_config(&guard);
        let override_entry = guard.oauth_overrides.get(&host.to_ascii_lowercase()).cloned();
        drop(guard);

        let provider_cfg = provider::for_kind(&provider).oauth_config(&host)?;
        let (client_id, client_secret) = crate::token_refresh::resolve_client_creds(
            override_entry.as_ref(),
            backend,
            &provider_cfg,
            &host,
        )?;
        let scopes_override = override_entry.as_ref().and_then(|o| o.scopes.clone());
        let auth_url_override = override_entry.as_ref().and_then(|o| o.auth_url.clone());
        (
            client_id,
            client_secret.map(Zeroizing::new),
            auth_url_override,
            scopes_override,
        )
    };

    // PKCE: 64 random bytes → base64url-no-pad verifier; sha256 → challenge.
    let mut raw = [0u8; 64];
    rand::thread_rng().fill_bytes(&mut raw);
    let code_verifier = Zeroizing::new(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw));
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(code_verifier.as_bytes()));

    // CSRF state: 32 random bytes.
    let mut state_raw = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut state_raw);
    let state_value = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(state_raw);

    // Spawn listener (port fixed or kernel-picked per provider).
    let provider_cfg = provider::for_kind(&provider).oauth_config(&host)?;
    let listener =
        oauth_listener::spawn(state_value.clone(), provider_cfg.fixed_redirect_port, FLOW_DEADLINE)?;
    // Most clients Gitsktop drives (its own Codeberg/GitHub/GitLab apps and
    // user-registered BYO apps) declare the `/callback` loopback redirect. But
    // the well-known git-credential-oauth / git-credential-manager client_ids
    // that Gitea/Forgejo pre-register declare a *bare* loopback URI
    // (`http://127.0.0.1`, no path); their loopback match ignores the port but
    // compares the path exactly, so `/callback` would be rejected. Key the path
    // off the resolved client_id so this is right for both the baked-in default
    // and a BYO paste of the same id.
    const WELL_KNOWN_LOOPBACK_CLIENT_IDS: [&str; 3] = [
        "a4792ccc-144e-407e-86c9-5e7d8d9c3269", // git-credential-oauth (Gitea/Forgejo)
        "e90ee53c-94e2-48ac-9358-a874fb9e0662", // git-credential-manager (Gitea/Forgejo)
        "b895675a4e2cf54d5c6c", // git-credential-oauth (GitHub) — registered bare root redirect
    ];
    let redirect_path = if WELL_KNOWN_LOOPBACK_CLIENT_IDS.contains(&client_id.as_str()) {
        ""
    } else {
        "/callback"
    };
    let redirect_uri = format!("http://127.0.0.1:{}{}", listener.port, redirect_path);

    let scopes = scopes_override
        .clone()
        .unwrap_or_else(|| provider_cfg.default_scopes.clone());
    let auth_url_base = auth_url_override.unwrap_or_else(|| provider_cfg.authorize_url.clone());
    let auth_url = build_authorize_url(
        &auth_url_base,
        &client_id,
        &redirect_uri,
        &scopes,
        &state_value,
        &challenge,
    );

    let flow_id = Uuid::new_v4();
    let active = ActiveFlow {
        provider: provider.clone(),
        host: host.clone(),
        client_id: client_id.clone(),
        client_secret,
        redirect_uri: redirect_uri.clone(),
        state_value,
        code_verifier,
        listener,
        callback_seen: false,
        completed: None,
        terminal_error: None,
    };
    flow_state
        .0
        .lock()
        .map_err(|_| AppError::Config("oauth flow mutex poisoned".into()))?
        .insert(flow_id, active);

    config::append_audit(&format!(
        "account.oauth_start provider={:?} host={} flow={} client_id_prefix={}",
        provider,
        host,
        flow_id,
        &client_id[..client_id.len().min(8)]
    ))?;
    Ok(OAuthStart {
        flow_id,
        auth_url,
        redirect_uri,
    })
}

#[tauri::command]
pub fn poll_oauth_flow(
    cfg_state: State<'_, ConfigState>,
    flow_state: State<'_, OAuthFlowState>,
    flow_id: Uuid,
) -> AppResult<OAuthStatus> {
    // Quick check: do we already have a captured callback?
    let mut guard = flow_state
        .0
        .lock()
        .map_err(|_| AppError::Config("oauth flow mutex poisoned".into()))?;
    let flow = guard
        .get_mut(&flow_id)
        .ok_or_else(|| AppError::Config("oauth flow not found (already finalized?)".into()))?;

    if let Some(c) = &flow.completed {
        return Ok(OAuthStatus::Succeeded {
            login: c.validated.login.clone(),
            name: c.validated.name.clone(),
            email: c.validated.email.clone(),
            avatar_url: c.validated.avatar_url.clone(),
            scopes: c.scopes.clone(),
            has_refresh: c.refresh_token.is_some(),
            available_emails: c.validated.available_emails.clone(),
        });
    }

    // A prior poll already exchanged the code and it failed terminally — don't
    // re-attempt (the single-use `code` is spent).
    if let Some(reason) = &flow.terminal_error {
        return Ok(OAuthStatus::Failed {
            reason: reason.clone(),
        });
    }

    let result_opt = flow.listener.result.lock().unwrap().clone();
    let callback = match result_opt {
        None => return Ok(OAuthStatus::Pending),
        Some(Err(reason)) => return Ok(OAuthStatus::Failed { reason }),
        Some(Ok(cb)) => cb,
    };

    // First tick we see the captured callback: report `Exchanging` immediately
    // (flipping the UI off the "listening for the callback" message) and defer
    // the blocking token exchange to the next poll.
    if !flow.callback_seen {
        flow.callback_seen = true;
        return Ok(OAuthStatus::Exchanging);
    }

    // Hand-off: exchange the code (releases the lock briefly via owned clones).
    let provider = flow.provider.clone();
    let host = flow.host.clone();
    let client_id = flow.client_id.clone();
    let client_secret = flow.client_secret.as_ref().map(|s| s.to_string());
    let redirect_uri = flow.redirect_uri.clone();
    let code_verifier = flow.code_verifier.to_string();
    drop(guard);

    // Resolve TLS-insecure once for this host before either HTTP call. We
    // re-read the config snapshot fresh so a user toggling "Trust this host"
    // mid-flow takes effect on the next poll tick.
    let insecure = {
        let cfg_guard = cfg_state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        tls_config::is_host_insecure(&cfg_guard, &host)
    };
    let api = provider::for_kind(&provider);
    let token_resp = match api.exchange_oauth_code(
        &host,
        &callback.code,
        &code_verifier,
        &redirect_uri,
        &client_id,
        client_secret.as_deref(),
        insecure,
    ) {
        Ok(t) => t,
        Err(e) => {
            let _ = config::append_audit(&format!(
                "account.oauth_exchange_fail provider={:?} host={} reason={}",
                provider,
                host,
                short_err(&e)
            ));
            let reason = format!("Token exchange failed: {e}");
            record_terminal_error(&flow_state, flow_id, &reason);
            return Ok(OAuthStatus::Failed { reason });
        }
    };
    let validated = match api.validate_oauth_token(&host, &token_resp.access_token, insecure) {
        Ok(v) => v,
        Err(e) => {
            let reason = format!("Token verification failed: {e}");
            record_terminal_error(&flow_state, flow_id, &reason);
            return Ok(OAuthStatus::Failed { reason });
        }
    };

    let scopes_vec: Vec<String> = token_resp
        .scope
        .as_deref()
        .map(|s| {
            s.split(|c: char| c == ' ' || c == ',')
                .filter(|x| !x.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let expires_at = token_resp
        .expires_in
        .and_then(|s| ChronoDuration::try_seconds(s as i64))
        .map(|d| Utc::now() + d);

    config::append_audit(&format!(
        "account.oauth_exchange_ok provider={:?} host={} login={}",
        provider, host, validated.login
    ))?;

    // Store the result back in the flow entry.
    let mut guard = flow_state
        .0
        .lock()
        .map_err(|_| AppError::Config("oauth flow mutex poisoned".into()))?;
    let flow = guard
        .get_mut(&flow_id)
        .ok_or_else(|| AppError::Config("oauth flow vanished mid-exchange".into()))?;
    flow.completed = Some(CompletedFlow {
        token: Zeroizing::new(token_resp.access_token.clone()),
        refresh_token: token_resp.refresh_token.clone().map(Zeroizing::new),
        expires_at,
        scopes: scopes_vec.clone(),
        validated: validated.clone(),
    });

    Ok(OAuthStatus::Succeeded {
        login: validated.login,
        name: validated.name,
        email: validated.email,
        avatar_url: validated.avatar_url,
        scopes: scopes_vec,
        has_refresh: token_resp.refresh_token.is_some(),
        available_emails: validated.available_emails,
    })
}

#[tauri::command]
pub fn finalize_oauth_signin(
    cfg_state: State<'_, ConfigState>,
    flow_state: State<'_, OAuthFlowState>,
    flow_id: Uuid,
    display_name: String,
    email: String,
) -> AppResult<Identity> {
    let display_name = display_name.trim().to_string();
    let email = email.trim().to_string();
    if display_name.is_empty() {
        return Err(AppError::Config("Display name is required.".into()));
    }
    if email.is_empty() {
        return Err(AppError::Config("Email is required.".into()));
    }

    // Pop the flow entry — we don't want it lingering after finalize.
    let flow = {
        let mut guard = flow_state
            .0
            .lock()
            .map_err(|_| AppError::Config("oauth flow mutex poisoned".into()))?;
        guard
            .remove(&flow_id)
            .ok_or_else(|| AppError::Config("oauth flow not found".into()))?
    };
    flow.listener.cancel();
    let completed = flow
        .completed
        .ok_or_else(|| AppError::Config("oauth flow not yet succeeded".into()))?;

    let provider_kind = flow.provider.clone();
    let host = flow.host.clone();
    let client_id = flow.client_id.clone();
    let scopes = completed.scopes.clone();
    let expires_at = completed.expires_at;
    let login = completed.validated.login.clone();

    // Look up an existing identity for (host, kind, login) under the same
    // lock that will commit the upsert — prevents two concurrent OAuth
    // finalizes for the same account from racing into duplicate rows.
    let mut cfg_guard = cfg_state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let target_id =
        config::find_existing_signin_target(&cfg_guard, &host, &provider_kind, &login)
            .unwrap_or_else(Uuid::new_v4);

    let backend = credentials::resolve_from_config(&cfg_guard);
    let keychain_key = credentials::account_for_token(target_id);
    credentials::store(backend, &keychain_key, &completed.token)?;

    let refresh_keychain_key = if let Some(rt) = &completed.refresh_token {
        let k = credentials::account_for_refresh(target_id);
        if let Err(e) = credentials::store(backend, &k, rt) {
            // Clean up the access-token entry to avoid orphan secrets.
            // Safe even on a refresh-target slot: we just overwrote it
            // microseconds ago; restoring requires another sign-in either
            // way.
            let _ = credentials::delete(backend, &keychain_key);
            return Err(e);
        }
        Some(k)
    } else {
        None
    };

    let incoming = Identity {
        id: target_id,
        display_name: display_name.clone(),
        email: email.clone(),
        auth: AuthMethod::Token {
            keychain_key: keychain_key.clone(),
            username_hint: Some(login.clone()),
            host: host.clone(),
            provider_kind: Some(provider_kind.clone()),
            refresh_keychain_key: refresh_keychain_key.clone(),
            expires_at,
            scopes: scopes.clone(),
            issuer: TokenIssuer::OauthPkce,
            oauth_client_id: Some(client_id.clone()),
            oauth_app_foreign: false,
        },
        signing_key: None,
        sign_commits: false,
        signing_format: config::SigningFormat::default(),
        display_avatar_url: completed.validated.avatar_url.clone(),
        needs_reauth: false,
    };
    let snapshot = cfg_guard.clone();
    let (final_id, outcome) = config::upsert_identity_for_signin(
        &mut cfg_guard,
        &host,
        &provider_kind,
        &login,
        incoming,
    );

    let save_result = config::save(&cfg_guard);
    // A re-sign-in has already rotated the secrets in place, so its metadata stays
    // to match: restoring the old record could pair a PAT's with an OAuth token.
    if let (Err(e), config::UpsertOutcome::Inserted) = (&save_result, &outcome) {
        config::restore_after_failed_save(&mut cfg_guard, snapshot, e);
    }
    let saved = cfg_guard.identities.iter().find(|i| i.id == final_id).cloned();
    drop(cfg_guard);

    if let Err(e) = save_result {
        // Only roll back the keyring writes on Inserted failure. On Refreshed
        // we just rotated an existing user's secrets in place — deleting
        // them would lock them out, while the rotated value is recoverable
        // by re-running sign-in.
        if matches!(outcome, config::UpsertOutcome::Inserted) {
            let _ = credentials::delete(backend, &keychain_key);
            if let Some(rk) = &refresh_keychain_key {
                let _ = credentials::delete(backend, rk);
            }
        }
        return Err(e);
    }

    let verb = match &outcome {
        config::UpsertOutcome::Inserted => "account.sign_in_oauth",
        config::UpsertOutcome::Refreshed { .. } => "account.sign_in_oauth_refresh",
    };
    config::append_audit(&format!(
        "{verb} provider={:?} host={} login={} identity={} scopes={} client_id_prefix={}",
        provider_kind,
        host,
        login,
        final_id,
        scopes.join(","),
        &client_id[..client_id.len().min(8)]
    ))?;
    if let config::UpsertOutcome::Refreshed {
        stale_refresh_slot: Some(rk),
    } = &outcome
    {
        let _ = credentials::delete(backend, rk);
    }

    saved.ok_or_else(|| AppError::Config("identity vanished after save".into()))
}

#[tauri::command]
pub fn cancel_oauth_flow(
    flow_state: State<'_, OAuthFlowState>,
    flow_id: Uuid,
    reason: Option<String>,
) -> AppResult<()> {
    let mut guard = flow_state
        .0
        .lock()
        .map_err(|_| AppError::Config("oauth flow mutex poisoned".into()))?;
    if let Some(flow) = guard.remove(&flow_id) {
        flow.listener.cancel();
        let _ = config::append_audit(&format!(
            "account.oauth_cancel flow={} reason={}",
            flow_id,
            reason.as_deref().unwrap_or("user")
        ));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct OAuthOverrideInput {
    pub host: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub scopes: Option<Vec<String>>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub provider_kind: ProviderKind,
}

#[tauri::command]
pub fn upsert_oauth_override(
    state: State<'_, ConfigState>,
    input: OAuthOverrideInput,
) -> AppResult<()> {
    let host = input.host.trim().to_ascii_lowercase();
    if host.is_empty() {
        return Err(AppError::Config("Host is required.".into()));
    }
    let client_id = input.client_id.trim().to_string();
    if client_id.is_empty() {
        return Err(AppError::Config("Client ID is required.".into()));
    }

    // Resolve the active backend first so the secret write below routes
    // to the same store the readers will consult. Short lock; released
    // before the secret IO so we never hold the mutex across blocking
    // writes (keyring/file/etc).
    let backend = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        credentials::resolve_from_config(&guard)
    };

    // Secret first (in the active backend), then config update — so the
    // credential entry is always at least as fresh as what's in config.
    let secret_account = if let Some(s) = input.client_secret.as_deref() {
        let s = s.trim();
        if !s.is_empty() {
            let account = credentials::account_for_oauth_secret(&host);
            credentials::store(backend, &account, s)?;
            Some(account)
        } else {
            None
        }
    } else {
        None
    };

    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;

    // A previous secret that's no longer needed goes once the new record is
    // saved: a failed save restores the old record, which still points at it.
    let stale_secret = guard
        .oauth_overrides
        .get(&host)
        .and_then(|prev| prev.client_secret_keychain_key.clone())
        .filter(|prev_key| {
            secret_account.as_deref() != Some(prev_key.as_str())
                && input.client_secret.is_some()
                && input.client_secret.as_deref().map(str::trim).unwrap_or("").is_empty()
        });
    let snapshot = guard.clone();

    let override_entry = OAuthAppOverride {
        client_id: client_id.clone(),
        client_secret_keychain_key: secret_account,
        scopes: input.scopes,
        auth_url: input.auth_url,
        token_url: input.token_url,
        provider_kind: input.provider_kind.clone(),
        created_at: Utc::now(),
    };
    guard.oauth_overrides.insert(host.clone(), override_entry);
    config::save_or_restore(&mut guard, snapshot)?;
    drop(guard);
    if let Some(key) = stale_secret {
        let _ = credentials::delete(backend, &key);
    }

    config::append_audit(&format!(
        "oauth_override.upsert host={} kind={:?} client_id_prefix={}",
        host,
        input.provider_kind,
        &client_id[..client_id.len().min(8)]
    ))?;
    Ok(())
}

#[tauri::command]
pub fn delete_oauth_override(state: State<'_, ConfigState>, host: String) -> AppResult<()> {
    let host = host.trim().to_ascii_lowercase();
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let backend = credentials::resolve_from_config(&guard);
    let snapshot = guard.clone();
    if let Some(prev) = guard.oauth_overrides.remove(&host) {
        config::save_or_restore(&mut guard, snapshot)?;
        drop(guard);
        if let Some(key) = &prev.client_secret_keychain_key {
            let _ = credentials::delete(backend, key);
        }
        config::append_audit(&format!("oauth_override.delete host={}", host))?;
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct OAuthOverrideView {
    pub host: String,
    pub client_id: String,
    pub has_secret: bool,
    pub scopes: Option<Vec<String>>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub provider_kind: ProviderKind,
    pub created_at: chrono::DateTime<Utc>,
}

#[tauri::command]
pub fn list_oauth_overrides(state: State<'_, ConfigState>) -> AppResult<Vec<OAuthOverrideView>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let mut out: Vec<OAuthOverrideView> = guard
        .oauth_overrides
        .iter()
        .map(|(host, o)| OAuthOverrideView {
            host: host.clone(),
            client_id: o.client_id.clone(),
            has_secret: o.client_secret_keychain_key.is_some(),
            scopes: o.scopes.clone(),
            auth_url: o.auth_url.clone(),
            token_url: o.token_url.clone(),
            provider_kind: o.provider_kind.clone(),
            created_at: o.created_at,
        })
        .collect();
    out.sort_by(|a, b| a.host.cmp(&b.host));
    Ok(out)
}

// ─── Trusted-hosts (TLS-insecure) CRUD ────────────────────────────────────

#[tauri::command]
pub fn list_tls_insecure_hosts(state: State<'_, ConfigState>) -> AppResult<Vec<String>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let mut out = guard.tls_insecure_hosts.clone();
    out.sort();
    Ok(out)
}

#[tauri::command]
pub fn add_tls_insecure_host(state: State<'_, ConfigState>, host: String) -> AppResult<()> {
    let normalized = host.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(AppError::Config("Host is required.".into()));
    }
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    if !guard
        .tls_insecure_hosts
        .iter()
        .any(|h| h.eq_ignore_ascii_case(&normalized))
    {
        let snapshot = guard.clone();
        guard.tls_insecure_hosts.push(normalized.clone());
        config::save_or_restore(&mut guard, snapshot)?;
    }
    drop(guard);
    config::append_audit(&format!("tls.trust_host host={}", normalized))?;
    Ok(())
}

#[tauri::command]
pub fn remove_tls_insecure_host(state: State<'_, ConfigState>, host: String) -> AppResult<()> {
    let normalized = host.trim().to_ascii_lowercase();
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    let snapshot = guard.clone();
    let before = guard.tls_insecure_hosts.len();
    guard
        .tls_insecure_hosts
        .retain(|h| !h.eq_ignore_ascii_case(&normalized));
    if guard.tls_insecure_hosts.len() != before {
        config::save_or_restore(&mut guard, snapshot)?;
        drop(guard);
        config::append_audit(&format!("tls.untrust_host host={}", normalized))?;
    }
    Ok(())
}

fn build_authorize_url(
    base: &str,
    client_id: &str,
    redirect_uri: &str,
    scopes: &[String],
    state: &str,
    code_challenge: &str,
) -> String {
    let scope_str = scopes.join(" ");
    let pairs: Vec<(&str, &str)> = vec![
        ("response_type", "code"),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
        ("scope", &scope_str),
        ("state", state),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
    ];
    let mut url = url::Url::parse(base).unwrap_or_else(|_| {
        url::Url::parse("https://example.invalid/").expect("static url parse")
    });
    for (k, v) in &pairs {
        url.query_pairs_mut().append_pair(k, v);
    }
    url.into()
}

/// Stamp a terminal exchange/validate failure onto the flow so a subsequent
/// poll returns the same failure instead of re-redeeming the spent auth code.
/// Best-effort: if the flow vanished or the mutex is poisoned there's nothing
/// to protect anyway.
fn record_terminal_error(flow_state: &State<'_, OAuthFlowState>, flow_id: Uuid, reason: &str) {
    if let Ok(mut guard) = flow_state.0.lock() {
        if let Some(flow) = guard.get_mut(&flow_id) {
            if flow.terminal_error.is_none() {
                flow.terminal_error = Some(reason.to_string());
            }
        }
    }
}

fn short_err(e: &AppError) -> String {
    let s = e.to_string();
    s.chars().take(80).collect()
}

// Suppress unused-Config warning when nothing else in this module imports it
// by referencing the type at module level. (No-op; let-binding is elided.)
#[allow(dead_code)]
fn _config_link(_c: &Config) {}
