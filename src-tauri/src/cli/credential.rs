//! `gitsktop credential <get|store|erase>` — the git-credential helper.
//!
//! Configured once via:
//!
//! ```text
//! git config --global credential.helper '!gitsktop credential'
//! ```
//!
//! After that, plain `git push` over HTTPS asks us for username/password on
//! demand. We resolve the right Gitsktop identity (cwd-walk → repo identity,
//! else first identity matching the host), proactively refresh OAuth tokens
//! that are near expiry, and write `username=…\npassword=…\n\n` to stdout.
//! If we can't resolve an identity we exit 0 with empty stdout so git falls
//! through to the next configured helper (the documented protocol behaviour).

use super::discovery;
use crate::config::{self, AuthMethod, Config, Identity};
use crate::credentials;
use crate::error::{AppError, AppResult};
use crate::identity_resolve::{
    http_username_for_identity, pick_identity_for_host, resolve_identity_for_repo,
};
use crate::token_refresh;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use uuid::Uuid;

pub fn run(action: &str) -> ! {
    let input = read_input();
    let exit = match action {
        "get" => handle_get(&input),
        "store" | "erase" => {
            // Read-only on credentials per the spec. `read_input` already
            // drained stdin so git won't SIGPIPE us. Just exit 0.
            0
        }
        other => {
            eprintln!(
                "gitsktop credential: unknown action '{other}' (use get|store|erase)"
            );
            2
        }
    };
    std::process::exit(exit);
}

/// Parse git's credential protocol input: `key=value\n…\n\n`. Drained to EOF
/// even on actions we ignore, so git's writer never blocks.
fn read_input() -> HashMap<String, String> {
    let mut buf = String::new();
    let _ = io::stdin().read_to_string(&mut buf);
    let mut out = HashMap::new();
    for line in buf.lines() {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            out.insert(k.trim().to_string(), v.to_string());
        }
    }
    out
}

fn handle_get(input: &HashMap<String, String>) -> i32 {
    let host = match input.get("host") {
        Some(h) if !h.is_empty() => h.clone(),
        _ => return 0, // no host → blank stdout → git tries next helper
    };

    let mut cfg = match config::load_or_init() {
        Ok(c) => c,
        Err(_) => return 0,
    };

    // Step 1: cwd → repo → identity. Honor per-remote / per-repo / workspace
    // overrides. Only use if its host matches the requested one.
    let cwd_identity_id = discovery::repo_root_from_cwd()
        .and_then(|root| resolve_identity_for_repo(&cfg, &root, None))
        .filter(|id| identity_host_matches(&cfg, *id, &host));

    // Step 2: fallback to first identity in cfg.identities whose host matches
    // (shared with the GUI's clone-URL inference; prefers !needs_reauth).
    let chosen = cwd_identity_id.or_else(|| pick_identity_for_host(&cfg, &host));

    let identity_id = match chosen {
        Some(id) => id,
        None => return 0, // no match → empty stdout → next helper
    };

    // Step 3: serialize concurrent CLI invocations + run OAuth refresh if the
    // resolved identity is OAuth-backed and near/past expiry.
    let lock = acquire_cli_lock().ok().flatten();
    if lock.is_some() {
        // Re-read under the lock so we see any sibling CLI's just-rotated token.
        if let Ok(c) = config::load_or_init() {
            cfg = c;
        }
    }
    match token_refresh::ensure_fresh_token_inner_sync(&mut cfg, identity_id, false) {
        Ok(true) => {
            if let Err(e) = config::save(&cfg) {
                // Keychain has the fresh token even if config save flopped; warn
                // and proceed so git still gets the right password.
                eprintln!("gitsktop credential: save after refresh failed: {e}");
            }
        }
        Ok(false) => {}
        Err(AppError::OAuthInvalidGrant { raw, .. }) => {
            // Refresh token dead server-side (expired, or rotated on another
            // machine — common when hopping between VMs). We can't self-heal an
            // OAuth grant headlessly, so point at the durable fix: a PAT doesn't
            // expire or rotate and survives across machines. Still exit 0 (empty
            // stdout) so git falls through to the next helper.
            eprintln!(
                "gitsktop credential: the OAuth token for {host} can't be refreshed \
                 (its refresh token expired or was rotated on another machine). \
                 Re-sign-in in Gitsktop, or add a Personal Access Token for {host} \
                 (Identities → add account → Token) for a credential that doesn't \
                 expire across machines. ({raw})"
            );
            drop(lock);
            return 0;
        }
        Err(_) => {
            // Transient error (network, keychain). Proceed with the existing
            // token — it may still work, and if not the recovery banner fires.
        }
    }
    drop(lock);

    // Step 4: emit username + password.
    let identity = match cfg.identities.iter().find(|i| i.id == identity_id) {
        Some(i) => i,
        None => return 0,
    };
    let backend = credentials::resolve_from_config(&cfg);
    // GitLab OAuth tokens require the literal username "oauth2"; the helper
    // handles that plus the PAT/hint/userpass cases.
    let secret_key = match &identity.auth {
        AuthMethod::Token { keychain_key, .. } => keychain_key.clone(),
        AuthMethod::UserPass {
            password_keychain_key,
            ..
        } => password_keychain_key.clone(),
        AuthMethod::SshKey { .. } | AuthMethod::None => return 0,
    };
    let username = match http_username_for_identity(identity) {
        Some(u) => u,
        None => return 0,
    };
    let secret = match credentials::read(backend, &secret_key) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("gitsktop credential: keychain read failed: {e}");
            return 0;
        }
    };

    let stdout = io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(out, "username={username}");
    let _ = writeln!(out, "password={secret}");
    let _ = writeln!(out);

    let _ = config::append_audit(&format!(
        "cli.credential_served host={host} identity={identity_id}"
    ));
    0
}

fn identity_matches_host(identity: &Identity, host: &str) -> bool {
    match &identity.auth {
        AuthMethod::Token { host: ih, .. } if ih.eq_ignore_ascii_case(host) => true,
        AuthMethod::UserPass { host: ih, .. } if ih.eq_ignore_ascii_case(host) => true,
        _ => false,
    }
}

fn identity_host_matches(cfg: &Config, id: Uuid, host: &str) -> bool {
    cfg.identities
        .iter()
        .find(|i| i.id == id)
        .map(|i| identity_matches_host(i, host))
        .unwrap_or(false)
}

/// Exclusive flock on `~/.config/gitsktop/cli.lock`. Released when the
/// returned File is dropped. Best-effort: a failure returns Err and the
/// caller proceeds without the lock (worst case two CLI invocations both
/// refresh the same identity; rotation is idempotent — last writer wins
/// with an equally-valid newer token).
fn acquire_cli_lock() -> AppResult<Option<std::fs::File>> {
    use fs2::FileExt;
    let dir = config::config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let lock_path = dir.join("cli.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .read(true)
        .open(&lock_path)?;
    file.lock_exclusive()
        .map_err(|e| AppError::Config(format!("flock failed: {e}")))?;
    Ok(Some(file))
}
