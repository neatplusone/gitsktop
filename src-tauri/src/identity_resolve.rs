//! Identity resolution helpers shared by the Tauri command layer and the
//! headless CLI. Lifted out of `commands/repo.rs` so the CLI dispatcher
//! (which runs before `tauri::Builder` and never sees `State<'_,
//! ConfigState>`) can resolve identities the same way the GUI does.
//!
//! Pure functions on `&Config` / `&Path` — no Tauri types, no IO except
//! `std::fs::canonicalize` for path comparison.

use crate::config::{AuthMethod, Config, Identity, ProviderKind, TokenIssuer};
use std::path::Path;
use uuid::Uuid;

/// Which tier of the resolution chain produced the effective identity. Mirrors
/// the order in [`resolve_identity_source_for_repo`]. Serialized snake_case for
/// the frontend so the UI can label an active override.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IdentitySource {
    RemoteOverride,
    RepoOverride,
    WorkspaceDefault,
    /// No explicit override applied and the workspace default was absent or
    /// couldn't authenticate to the remote's host — a signed-in identity
    /// matching that host was picked automatically.
    HostMatch,
    None,
}

/// Normalize a host for equality comparison: lowercase, drop a trailing dot
/// and a leading `www.`, ignore surrounding whitespace.
///
/// A `:port` suffix is part of the key, not noise: `extract_host_from_url`
/// keeps the port for http(s) remotes because a forge on `host:3000` is a
/// different endpoint from one on `host:443`, and two forges can share a
/// hostname on different ports. Identities signed in against a default-port
/// host still store a bare host, so those comparisons are unaffected.
pub fn normalize_host(h: &str) -> String {
    // Lowercase BEFORE stripping the www. prefix — trim_start_matches is
    // case-sensitive, so the old order left "WWW.Example.com" normalized to
    // "www.example.com" and it never matched "example.com".
    h.trim()
        .trim_end_matches('.')
        .to_ascii_lowercase()
        .trim_start_matches("www.")
        .to_string()
}

/// Single-quote a path for inclusion in GIT_SSH_COMMAND. Wraps in `'…'` and
/// escapes embedded single-quotes via `'\''`. Paths with spaces and other
/// shell metacharacters round-trip safely; git invokes the command via the
/// user's shell.
fn shell_escape_path(path: &Path) -> String {
    let s = path.to_string_lossy();
    let escaped = s.replace('\'', "'\\''");
    format!("'{}'", escaped)
}

/// When the resolved identity authenticates over SSH, return the
/// GIT_SSH_COMMAND string that forces the configured private key for
/// this op (skipping ssh-agent / the user's default identities). Returns
/// `None` for HTTPS / no-auth identities — those go through the askpass
/// shim path instead.
pub fn resolve_ssh_command_for_identity(
    cfg: &Config,
    identity_id: Option<Uuid>,
) -> Option<String> {
    let id = identity_id?;
    let identity = cfg.identities.iter().find(|i| i.id == id)?;
    match &identity.auth {
        AuthMethod::SshKey {
            private_key_path, ..
        } => Some(format!(
            "ssh -i {} -o IdentitiesOnly=yes -o BatchMode=yes",
            shell_escape_path(private_key_path)
        )),
        _ => None,
    }
}

/// Identity for a repo operation: per-remote override → repo override →
/// workspace default → None. `remote` is the remote name the op targets
/// (None for non-remote ops like commit authorship), and selects the
/// per-remote override when one is set.
pub fn resolve_identity_for_repo(
    cfg: &Config,
    repo_path: &Path,
    remote: Option<&str>,
) -> Option<Uuid> {
    resolve_identity_source_for_repo(cfg, repo_path, remote).0
}

/// Like [`resolve_identity_for_repo`] but also reports which tier of the chain
/// won, so the UI can tell "this is an active override" from "this is the
/// workspace default." Single source of truth — `resolve_identity_for_repo`
/// delegates here.
pub fn resolve_identity_source_for_repo(
    cfg: &Config,
    repo_path: &Path,
    remote: Option<&str>,
) -> (Option<Uuid>, IdentitySource) {
    resolve_identity_source_for_repo_with_host(cfg, repo_path, remote, None)
}

/// Host-aware resolver. `remote_http_host` is the host of the remote's URL
/// **only when that URL is http(s)** — pass `None` for ssh/scp/git/file
/// remotes (see `git_cli::extract_https_host_from_url`), which must keep the
/// plain chain. Tier order:
///
/// 1. per-remote override — explicit, always wins (the push guard still
///    warns on a mismatch), unless it holds no credential
/// 2. repo override — the same
/// 3. workspace default — unless *positively* mismatched: its auth host is
///    known AND the remote host is known AND they differ. A default whose
///    host is unknown (SSH key, legacy hostless PAT) is never demoted — if it
///    works today it keeps working. One with no credential at all is treated
///    as absent.
/// 4. host-matching signed-in identity (`HostMatch`) — engages when the
///    default is absent or positively mismatched, so "one workspace, mixed
///    providers" Just Works without per-repo overrides.
/// 5. the (mismatched) workspace default — nothing better; the guard's
///    host_mismatch warning fires, correctly.
/// 6. None. For a repo registered in no workspace, tier 4 still applies.
///
/// With an http(s) remote, an identity holding no credential is passed over at
/// every tier, overrides included: see [`holds_credential`]. Without one (ssh
/// remotes, and commit authorship, which passes no host) the chain is unchanged.
pub fn resolve_identity_source_for_repo_with_host(
    cfg: &Config,
    repo_path: &Path,
    remote: Option<&str>,
    remote_http_host: Option<&str>,
) -> (Option<Uuid>, IdentitySource) {
    let canon = std::fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
    let find = |id: Uuid| cfg.identities.iter().find(|i| i.id == id);
    let can_serve = |id: Uuid| remote_http_host.is_none() || find(id).is_some_and(holds_credential);
    for ws in &cfg.workspaces {
        for r in &ws.repositories {
            let r_canon = std::fs::canonicalize(&r.path).unwrap_or_else(|_| r.path.clone());
            if r_canon == canon {
                if let Some(rn) = remote {
                    if let Some(id) = r.remote_identity_overrides.get(rn).filter(|id| can_serve(**id)) {
                        return (Some(*id), IdentitySource::RemoteOverride);
                    }
                }
                if let Some(id) = r.identity_override_id.filter(|id| can_serve(*id)) {
                    return (Some(id), IdentitySource::RepoOverride);
                }
                let default_id = ws.default_identity_id.filter(|id| can_serve(*id));
                if let Some(rh) = remote_http_host {
                    let default_host = default_id.and_then(find).and_then(|i| identity_auth_host(i).0);
                    let default_usable = match (default_id, default_host) {
                        (None, _) => false,
                        (Some(_), Some(dh)) => normalize_host(&dh) == normalize_host(rh),
                        // Unknown-host default (SSH / hostless PAT): never demote.
                        (Some(_), None) => true,
                    };
                    if !default_usable {
                        if let Some(id) = pick_identity_for_host(cfg, rh) {
                            return (Some(id), IdentitySource::HostMatch);
                        }
                    }
                }
                if let Some(id) = default_id {
                    return (Some(id), IdentitySource::WorkspaceDefault);
                }
                return (None, IdentitySource::None);
            }
        }
    }
    // Repo not registered in any workspace — a host match is all we have.
    if let Some(rh) = remote_http_host {
        if let Some(id) = pick_identity_for_host(cfg, rh) {
            return (Some(id), IdentitySource::HostMatch);
        }
    }
    (None, IdentitySource::None)
}

/// Whether an identity has anything to authenticate with. `AuthMethod::None` is
/// a name and an email for commits, which onboarding creates and makes the first
/// workspace's default.
///
/// Binding one to an http(s) operation is never right. It clears git's credential
/// helpers (`NO_CREDENTIAL_HELPERS`) and points askpass at an identity that has
/// nothing to serve, so the shim exits non-zero and git fails with "unable to read
/// askpass response". Skipped, the host's signed-in identity answers if there is
/// one, and git's own helpers if not. An SSH key stays: it isn't bound to askpass,
/// so the helpers still answer an https remote for it.
pub fn holds_credential(identity: &Identity) -> bool {
    !matches!(identity.auth, AuthMethod::None)
}

/// The host an identity authenticates against, plus a short account label, for
/// surfacing "where will this push go" and detecting identity/remote host
/// mismatches. Only `Token` / `UserPass` carry an explicit host; `SshKey` /
/// `None` return `(None, None)` — SSH host mapping is governed by the user's
/// ssh config, so it must never drive a mismatch warning (false positives).
/// Host is returned lowercased; empty stored hosts (legacy PATs) become `None`.
pub fn identity_auth_host(identity: &Identity) -> (Option<String>, Option<String>) {
    match &identity.auth {
        AuthMethod::Token {
            host,
            username_hint,
            ..
        } => {
            let h = (!host.is_empty()).then(|| host.to_ascii_lowercase());
            (h, username_hint.clone())
        }
        AuthMethod::UserPass { host, username, .. } => {
            let h = (!host.is_empty()).then(|| host.to_ascii_lowercase());
            (h, Some(username.clone()))
        }
        _ => (None, None),
    }
}

/// The HTTP username git should present for this identity over HTTPS.
///
/// GitLab accepts an **OAuth** access token only with the literal username
/// `oauth2` (a PAT works with any username) — serving the account's login
/// there yields `remote: HTTP Basic: Access denied`. The stored
/// `username_hint` stays the real login (it's load-bearing for sign-in dedup
/// and account-tab labels), so the substitution happens here at read time.
/// Covers self-hosted GitLab too: same `ProviderKind::GitLab`, any host.
pub fn http_username_for_identity(identity: &Identity) -> Option<String> {
    match &identity.auth {
        AuthMethod::Token {
            username_hint,
            provider_kind,
            issuer,
            ..
        } => {
            if *issuer == TokenIssuer::OauthPkce && *provider_kind == Some(ProviderKind::GitLab) {
                Some("oauth2".to_string())
            } else {
                username_hint.clone().or_else(|| Some("oauth2".to_string()))
            }
        }
        AuthMethod::UserPass { username, .. } => Some(username.clone()),
        AuthMethod::SshKey { .. } | AuthMethod::None => None,
    }
}

/// First identity whose Token/UserPass auth host equals `host`
/// (case-insensitive). Prefers identities that don't `needs_reauth` so a dead
/// OAuth grant never shadows a healthy sibling account on the same host, but
/// falls back to the first match regardless — a dead-grant identity still
/// resolves so the re-sign-in recovery UI has something to point at.
/// `SshKey` / `None` never match; their host mapping belongs to ssh config.
pub fn pick_identity_for_host(cfg: &Config, host: &str) -> Option<Uuid> {
    identities_for_host(cfg, host).first().map(|i| i.id)
}

/// Every signed-in identity whose auth host matches, best first.
///
/// `pick_identity_for_host` is this list's head. The list itself exists
/// because "best" is a guess whenever someone holds two accounts on the same
/// forge — two GitHub logins is ordinary, not exotic — and a clone that
/// silently picks one of them with no way to say otherwise is a dead end.
///
/// Healthy identities come before ones needing re-auth, and within each group
/// the config's own order is preserved so the answer is stable between calls.
pub fn identities_for_host<'a>(cfg: &'a Config, host: &str) -> Vec<&'a Identity> {
    let wanted = normalize_host(host);
    let matches = |i: &Identity| {
        identity_auth_host(i)
            .0
            .is_some_and(|h| normalize_host(&h) == wanted)
    };
    let mut out: Vec<&Identity> = cfg.identities.iter().filter(|i| matches(i)).collect();
    // A stable partition, not a sort: `sort_by_key` on a bool is stable in
    // std, and relying on that keeps the config order inside each group.
    out.sort_by_key(|i| i.needs_reauth);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn identity(auth: serde_json::Value) -> Identity {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "display_name": "Test",
            "email": "t@example.com",
            "auth": auth,
        }))
        .expect("identity fixture")
    }

    fn token(host: &str, provider: &str, issuer: &str, hint: Option<&str>) -> Identity {
        identity(json!({
            "kind": "token",
            "keychain_key": "token:x",
            "username_hint": hint,
            "host": host,
            "provider_kind": provider,
            "issuer": issuer,
        }))
    }

    #[test]
    fn normalize_host_strips_www_case_insensitively() {
        assert_eq!(normalize_host("WWW.Example.COM."), "example.com");
        assert_eq!(normalize_host(" gitlab.com "), "gitlab.com");
        assert_eq!(normalize_host("www.gitlab.com"), "gitlab.com");
    }

    #[test]
    fn gitlab_oauth_forces_oauth2_username() {
        let i = token("gitlab.com", "gitlab", "oauth_pkce", Some("viddla"));
        assert_eq!(http_username_for_identity(&i).as_deref(), Some("oauth2"));
    }

    #[test]
    fn gitlab_selfhosted_oauth_forces_oauth2_username() {
        let i = token("gitlab.example.org", "gitlab", "oauth_pkce", Some("dev"));
        assert_eq!(http_username_for_identity(&i).as_deref(), Some("oauth2"));
    }

    #[test]
    fn gitlab_pat_keeps_hint() {
        let i = token("gitlab.com", "gitlab", "pat", Some("viddla"));
        assert_eq!(http_username_for_identity(&i).as_deref(), Some("viddla"));
    }

    #[test]
    fn github_oauth_keeps_hint() {
        let i = token("github.com", "github", "oauth_pkce", Some("octo"));
        assert_eq!(http_username_for_identity(&i).as_deref(), Some("octo"));
    }

    #[test]
    fn hintless_token_defaults_to_oauth2() {
        // Legacy PATs stored before hints existed: keep today's fallback.
        let i = token("github.com", "github", "pat", None);
        assert_eq!(http_username_for_identity(&i).as_deref(), Some("oauth2"));
    }

    fn workspace_with_repo(
        repo_path: &str,
        default_identity_id: Option<Uuid>,
    ) -> crate::config::Workspace {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "name": "WS",
            "color": "#123456",
            "default_identity_id": default_identity_id,
            "repositories": [{
                "path": repo_path,
                "identity_override_id": null,
            }],
            "created_at": "2026-01-01T00:00:00Z",
        }))
        .expect("workspace fixture")
    }

    #[test]
    fn host_match_displaces_positively_mismatched_default() {
        // Workspace default = GitHub identity; remote = gitlab.com → the
        // signed-in GitLab identity wins as HostMatch.
        let gh = token("github.com", "github", "oauth_pkce", Some("octo"));
        let gl = token("gitlab.com", "gitlab", "oauth_pkce", Some("viddla"));
        let repo = "/nonexistent/gitsktop-test-repo";
        let cfg = Config {
            identities: vec![gh.clone(), gl.clone()],
            workspaces: vec![workspace_with_repo(repo, Some(gh.id))],
            ..Default::default()
        };
        let path = Path::new(repo);
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            path,
            Some("origin"),
            Some("gitlab.com"),
        );
        assert_eq!((id, src), (Some(gl.id), IdentitySource::HostMatch));
        // Matching default stays the default (no UI churn).
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            path,
            Some("origin"),
            Some("github.com"),
        );
        assert_eq!((id, src), (Some(gh.id), IdentitySource::WorkspaceDefault));
        // No host info (ssh remote) → plain chain, default wins.
        let (id, src) =
            resolve_identity_source_for_repo_with_host(&cfg, path, Some("origin"), None);
        assert_eq!((id, src), (Some(gh.id), IdentitySource::WorkspaceDefault));
        // Mismatched default but no identity for the host → default anyway
        // (tier 5) so the push guard warns instead of silently going tokenless.
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            path,
            Some("origin"),
            Some("codeberg.org"),
        );
        assert_eq!((id, src), (Some(gh.id), IdentitySource::WorkspaceDefault));
    }

    #[test]
    fn unknown_host_default_is_never_demoted() {
        // An SSH-key workspace default has no auth host — it must keep
        // winning even when another identity matches the remote host.
        let ssh = identity(json!({
            "kind": "ssh_key",
            "public_key_path": "/tmp/id.pub",
            "private_key_path": "/tmp/id",
            "passphrase_keychain_key": null,
        }));
        let gl = token("gitlab.com", "gitlab", "pat", Some("v"));
        let repo = "/nonexistent/gitsktop-test-repo-2";
        let cfg = Config {
            identities: vec![ssh.clone(), gl],
            workspaces: vec![workspace_with_repo(repo, Some(ssh.id))],
            ..Default::default()
        };
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            Path::new(repo),
            Some("origin"),
            Some("gitlab.com"),
        );
        assert_eq!((id, src), (Some(ssh.id), IdentitySource::WorkspaceDefault));
    }

    fn userpass(host: &str) -> Identity {
        identity(json!({
            "kind": "user_pass",
            "username": "alice",
            "password_keychain_key": "password:x",
            "host": host,
            "provider_kind": "forgejo",
        }))
    }

    fn workspace_with_overrides(
        repo_path: &str,
        default_identity_id: Option<Uuid>,
        repo_override: Option<Uuid>,
        origin_override: Option<Uuid>,
    ) -> crate::config::Workspace {
        let remotes = match origin_override {
            Some(id) => json!({ "origin": id }),
            None => json!({}),
        };
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "name": "WS",
            "color": "#123456",
            "default_identity_id": default_identity_id,
            "repositories": [{
                "path": repo_path,
                "identity_override_id": repo_override,
                "remote_identity_overrides": remotes,
            }],
            "created_at": "2026-01-01T00:00:00Z",
        }))
        .expect("workspace fixture")
    }

    // The Windows report: onboarding's name+email identity is the workspace
    // default, the user is signed in to the forge as a second identity, and fetch
    // bound the first. With helpers cleared, the shim had nothing to answer.
    #[test]
    fn credentialless_default_yields_to_the_signed_in_host_identity() {
        let bare = identity(json!({ "kind": "none" }));
        let forge = userpass("git.example.net");
        let repo = "/nonexistent/gitsktop-test-repo-3";
        let cfg = Config {
            identities: vec![bare.clone(), forge.clone()],
            workspaces: vec![workspace_with_repo(repo, Some(bare.id))],
            ..Default::default()
        };
        let path = Path::new(repo);
        let (id, src) =
            resolve_identity_source_for_repo_with_host(&cfg, path, Some("origin"), Some("git.example.net"));
        assert_eq!((id, src), (Some(forge.id), IdentitySource::HostMatch));
        // Commit authorship passes no host, and keeps its name and email.
        assert_eq!(resolve_identity_for_repo(&cfg, path, None), Some(bare.id));
        // So does an ssh remote, where nothing is bound to askpass anyway.
        let (id, src) = resolve_identity_source_for_repo_with_host(&cfg, path, Some("origin"), None);
        assert_eq!((id, src), (Some(bare.id), IdentitySource::WorkspaceDefault));
    }

    #[test]
    fn credentialless_default_with_no_host_identity_binds_nothing() {
        // Unbound, git's own helpers answer, as they did before an identity
        // started clearing them. Bound, the op could only fail.
        let bare = identity(json!({ "kind": "none" }));
        let other = token("github.com", "github", "oauth_pkce", Some("octo"));
        let repo = "/nonexistent/gitsktop-test-repo-4";
        let cfg = Config {
            identities: vec![bare.clone(), other],
            workspaces: vec![workspace_with_repo(repo, Some(bare.id))],
            ..Default::default()
        };
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            Path::new(repo),
            Some("origin"),
            Some("git.example.net"),
        );
        assert_eq!((id, src), (None, IdentitySource::None));
    }

    #[test]
    fn credentialless_overrides_are_passed_over_for_http() {
        // An override picked for its commit email says nothing about which
        // account should authenticate.
        let bare = identity(json!({ "kind": "none" }));
        let forge = userpass("git.example.net");
        let repo = "/nonexistent/gitsktop-test-repo-5";
        for (repo_override, origin_override) in
            [(Some(bare.id), None), (None, Some(bare.id)), (Some(bare.id), Some(bare.id))]
        {
            let cfg = Config {
                identities: vec![bare.clone(), forge.clone()],
                workspaces: vec![workspace_with_overrides(repo, None, repo_override, origin_override)],
                ..Default::default()
            };
            let (id, src) = resolve_identity_source_for_repo_with_host(
                &cfg,
                Path::new(repo),
                Some("origin"),
                Some("git.example.net"),
            );
            assert_eq!((id, src), (Some(forge.id), IdentitySource::HostMatch));
        }
        // A credentialled override still wins outright.
        let cfg = Config {
            identities: vec![bare.clone(), forge.clone()],
            workspaces: vec![workspace_with_overrides(repo, Some(bare.id), Some(forge.id), None)],
            ..Default::default()
        };
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            Path::new(repo),
            Some("origin"),
            Some("git.example.net"),
        );
        assert_eq!((id, src), (Some(forge.id), IdentitySource::RepoOverride));
    }

    #[test]
    fn dangling_default_yields_to_the_host_identity() {
        let forge = userpass("git.example.net");
        let repo = "/nonexistent/gitsktop-test-repo-6";
        let cfg = Config {
            identities: vec![forge.clone()],
            workspaces: vec![workspace_with_repo(repo, Some(Uuid::new_v4()))],
            ..Default::default()
        };
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            Path::new(repo),
            Some("origin"),
            Some("git.example.net"),
        );
        assert_eq!((id, src), (Some(forge.id), IdentitySource::HostMatch));
    }

    #[test]
    fn unregistered_repo_still_host_matches() {
        let gl = token("gitlab.com", "gitlab", "pat", Some("v"));
        let cfg = Config {
            identities: vec![gl.clone()],
            ..Default::default()
        };
        let (id, src) = resolve_identity_source_for_repo_with_host(
            &cfg,
            Path::new("/nonexistent/not-in-any-workspace"),
            Some("origin"),
            Some("gitlab.com"),
        );
        assert_eq!((id, src), (Some(gl.id), IdentitySource::HostMatch));
    }

    #[test]
    fn pick_prefers_healthy_identity_on_same_host() {
        let mut dead = token("gitlab.com", "gitlab", "oauth_pkce", Some("a"));
        dead.needs_reauth = true;
        let healthy = token("gitlab.com", "gitlab", "pat", Some("b"));
        let cfg = Config {
            identities: vec![dead.clone(), healthy.clone()],
            ..Default::default()
        };
        assert_eq!(pick_identity_for_host(&cfg, "gitlab.com"), Some(healthy.id));
        // …but a dead grant still resolves when it's all we have.
        let cfg = Config {
            identities: vec![dead.clone()],
            ..Default::default()
        };
        assert_eq!(pick_identity_for_host(&cfg, "GitLab.com"), Some(dead.id));
        assert_eq!(pick_identity_for_host(&cfg, "github.com"), None);
    }

    #[test]
    fn every_account_on_a_host_is_offered_not_just_the_chosen_one() {
        // Two logins on one forge is ordinary. Returning only the pick left
        // the second account unreachable from the clone dialog entirely.
        let work = token("github.com", "github", "pat", Some("work"));
        let personal = token("github.com", "github", "pat", Some("personal"));
        let elsewhere = token("gitlab.com", "gitlab", "pat", Some("x"));
        let cfg = Config {
            identities: vec![work.clone(), personal.clone(), elsewhere.clone()],
            ..Default::default()
        };
        let ids: Vec<Uuid> = identities_for_host(&cfg, "github.com")
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(ids, vec![work.id, personal.id]);
        // Host matching is the same comparison `pick` uses, case included.
        assert_eq!(identities_for_host(&cfg, "GitHub.com").len(), 2);
        assert!(identities_for_host(&cfg, "codeberg.org").is_empty());
    }

    #[test]
    fn the_list_head_is_exactly_what_pick_returns() {
        // The dialog shows the head as "will authenticate as" and only turns
        // the list into a picker when there is more than one. If the two ever
        // disagreed it would name one account and use another.
        let mut dead = token("github.com", "github", "oauth_pkce", Some("a"));
        dead.needs_reauth = true;
        let healthy = token("github.com", "github", "pat", Some("b"));
        let cfg = Config {
            identities: vec![dead.clone(), healthy.clone()],
            ..Default::default()
        };
        let list = identities_for_host(&cfg, "github.com");
        assert_eq!(list.len(), 2, "a dead grant is still offered, just last");
        assert_eq!(
            Some(list[0].id),
            pick_identity_for_host(&cfg, "github.com")
        );
        assert_eq!(list[0].id, healthy.id);
        assert_eq!(list[1].id, dead.id);
    }

    #[test]
    fn config_order_survives_within_each_health_group() {
        // A picker that reshuffles between renders is unusable, so the order
        // has to be stable rather than merely correct.
        let a = token("github.com", "github", "pat", Some("a"));
        let b = token("github.com", "github", "pat", Some("b"));
        let mut c = token("github.com", "github", "pat", Some("c"));
        c.needs_reauth = true;
        let mut d = token("github.com", "github", "pat", Some("d"));
        d.needs_reauth = true;
        let cfg = Config {
            identities: vec![c.clone(), a.clone(), d.clone(), b.clone()],
            ..Default::default()
        };
        let ids: Vec<Uuid> = identities_for_host(&cfg, "github.com")
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(ids, vec![a.id, b.id, c.id, d.id]);
    }
}
