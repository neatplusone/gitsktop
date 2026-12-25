use crate::config::{self, AuthMethod, Config, ConfigState, Identity, SigningFormat};
use crate::error::{AppError, AppResult};
use crate::git_cli;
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
pub fn list_identities(state: State<'_, ConfigState>) -> AppResult<Vec<Identity>> {
    let guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    Ok(guard.identities.clone())
}

#[tauri::command]
pub fn create_identity(
    state: State<'_, ConfigState>,
    display_name: String,
    email: String,
    auth: Option<AuthMethod>,
) -> AppResult<Identity> {
    with_config(&state, |cfg| {
        let auth = auth.unwrap_or(AuthMethod::None);
        // The same name and email with no credential is the same row again:
        // onboarding run twice, or Import from git config added twice. Hand back
        // the one that exists. See `config::merge_duplicate_bare_identities`.
        if matches!(auth, AuthMethod::None) {
            let probe = Identity {
                id: Uuid::nil(),
                display_name: display_name.clone(),
                email: email.clone(),
                auth: AuthMethod::None,
                signing_key: None,
                sign_commits: false,
                signing_format: SigningFormat::default(),
                display_avatar_url: None,
                needs_reauth: false,
            };
            if let Some(existing) =
                cfg.identities.iter().find(|i| config::same_bare_identity(i, &probe))
            {
                return Ok(existing.clone());
            }
        }
        let id = Identity {
            id: Uuid::new_v4(),
            display_name,
            email,
            auth,
            signing_key: None,
            sign_commits: false,
            signing_format: SigningFormat::default(),
            display_avatar_url: None,
            needs_reauth: false,
        };
        cfg.identities.push(id.clone());
        let auth_tag = match &id.auth {
            AuthMethod::None => "none",
            AuthMethod::Token { .. } => "token",
            AuthMethod::SshKey { .. } => "ssh_key",
            AuthMethod::UserPass { .. } => "user_pass",
        };
        config::append_audit(&format!(
            "identity.create {} {} auth={}",
            id.id, id.email, auth_tag
        ))?;
        Ok(id)
    })
}

/// Rename an identity / correct its commit email. Workspace defaults, repo
/// overrides, and per-remote overrides all key on the identity's UUID, so
/// changing the display name or email leaves every assignment intact — no
/// re-pointing needed. The auth/signing fields are untouched (those have their
/// own commands). Returns the updated identity so the UI can refresh in place.
#[tauri::command]
pub fn update_identity(
    state: State<'_, ConfigState>,
    id: Uuid,
    display_name: String,
    email: String,
) -> AppResult<Identity> {
    let display_name = display_name.trim().to_string();
    let email = email.trim().to_string();
    if display_name.is_empty() || email.is_empty() {
        return Err(AppError::Config("name and email are required".into()));
    }
    with_config(&state, |cfg| {
        let row = cfg
            .identities
            .iter_mut()
            .find(|i| i.id == id)
            .ok_or_else(|| AppError::Config(format!("identity not found: {}", id)))?;
        row.display_name = display_name.clone();
        row.email = email.clone();
        config::append_audit(&format!("identity.update {} {}", id, email))?;
        Ok(row.clone())
    })
}

/// Replace an identity's auth method (e.g. user picked a new SSH key pair,
/// or cleared SSH back to None). Distinct from the OAuth/PAT sign-in path
/// in `commands::account` — that handles forge-API tokens via the keyring;
/// this command writes the path-only `SshKey` and `None` variants set from
/// IdentitiesModal directly.
#[tauri::command]
pub fn set_identity_auth(
    state: State<'_, ConfigState>,
    id: Uuid,
    auth: AuthMethod,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let row = cfg
            .identities
            .iter_mut()
            .find(|i| i.id == id)
            .ok_or_else(|| AppError::Config(format!("identity not found: {}", id)))?;
        let tag = match &auth {
            AuthMethod::None => "none",
            AuthMethod::Token { .. } => "token",
            AuthMethod::SshKey { .. } => "ssh_key",
            AuthMethod::UserPass { .. } => "user_pass",
        };
        row.auth = auth;
        config::append_audit(&format!("identity.set_auth {} auth={}", id, tag))?;
        Ok(())
    })
}

/// Set the commit-signing settings on an identity. `signing_key` is the key
/// id (GPG) or path-to-pubkey (SSH); we don't validate the contents here —
/// `git commit -S` will fail loudly if the key isn't usable.
#[tauri::command]
pub fn set_identity_signing(
    state: State<'_, ConfigState>,
    id: Uuid,
    signing_key: Option<String>,
    sign_commits: bool,
    signing_format: SigningFormat,
) -> AppResult<()> {
    with_config(&state, |cfg| {
        let row = cfg
            .identities
            .iter_mut()
            .find(|i| i.id == id)
            .ok_or_else(|| AppError::Config(format!("identity not found: {}", id)))?;
        row.signing_key = signing_key.and_then(|s| {
            let trimmed = s.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        });
        row.sign_commits = sign_commits && row.signing_key.is_some();
        row.signing_format = signing_format;
        let fmt_tag = match signing_format {
            SigningFormat::Openpgp => "openpgp",
            SigningFormat::Ssh => "ssh",
            SigningFormat::X509 => "x509",
        };
        config::append_audit(&format!(
            "identity.set_signing {} sign_commits={} format={} key_set={}",
            id,
            row.sign_commits,
            fmt_tag,
            row.signing_key.is_some()
        ))?;
        Ok(())
    })
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct GitGlobalUser {
    pub name: Option<String>,
    pub email: Option<String>,
}

#[tauri::command]
pub fn get_global_git_user() -> AppResult<GitGlobalUser> {
    let get = |key: &str| -> Option<String> {
        let out = git_cli::git_command()
            .args(["config", "--global", key])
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
    };
    Ok(GitGlobalUser {
        name: get("user.name"),
        email: get("user.email"),
    })
}

#[tauri::command]
pub fn set_global_git_config(name: String, email: String) -> AppResult<()> {
    let name = name.trim().to_string();
    let email = email.trim().to_string();
    if name.is_empty() || email.is_empty() {
        return Err(AppError::Config("name and email are required".into()));
    }
    let set = |key: &str, val: &str| -> AppResult<()> {
        let out = git_cli::git_command()
            .arg("config")
            .arg("--global")
            .arg(key)
            .arg(val)
            .output()?;
        if !out.status.success() {
            return Err(AppError::Git(format!(
                "git config --global {} failed: {}",
                key,
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        Ok(())
    };
    set("user.name", &name)?;
    set("user.email", &email)?;
    config::append_audit(&format!("git.config.global user.name={} user.email={}", name, email))?;
    Ok(())
}

#[tauri::command]
pub fn delete_identity(state: State<'_, ConfigState>, id: Uuid) -> AppResult<()> {
    with_config(&state, |cfg| {
        let len_before = cfg.identities.len();
        cfg.identities.retain(|i| i.id != id);
        if cfg.identities.len() == len_before {
            return Err(AppError::Config(format!("identity not found: {}", id)));
        }
        for ws in &mut cfg.workspaces {
            if ws.default_identity_id == Some(id) {
                ws.default_identity_id = None;
            }
            for repo in &mut ws.repositories {
                if repo.identity_override_id == Some(id) {
                    repo.identity_override_id = None;
                }
                repo.remote_identity_overrides
                    .retain(|_, v| *v != id);
            }
        }
        config::append_audit(&format!("identity.delete {}", id))?;
        Ok(())
    })
}
