use serde::Serialize;
use thiserror::Error;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthScheme {
    Https,
    Ssh,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthHint {
    BadCredentials,
    NoCredentials,
    InsufficientScope,
    SshPubkey,
    TerminalPromptsDisabled,
    /// Server's TLS certificate failed verification — self-signed, expired,
    /// or wrong hostname. Recovery offers "Trust this host" → opens
    /// Preferences → Accounts → Trusted hosts.
    TlsCertInvalid,
    /// Signed in, but the forge refused this account or its OAuth app on this
    /// repository. Signing in again with the same app can't fix it.
    PermissionDenied,
    /// The org enforces SAML SSO and this token isn't authorized for it.
    SamlRequired,
    /// The server's SSH host key differs from the one on record. Either the server
    /// was rebuilt or something is intercepting the connection, and we can't tell
    /// which, so nothing in the app offers to accept it.
    SshHostKeyChanged,
    Generic,
}

#[derive(Debug, Error)]
pub enum AppError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("git error: {0}")]
    Git(String),
    #[error("git auth error: {raw}")]
    GitAuth {
        raw: String,
        scheme: AuthScheme,
        hint: AuthHint,
        operation: String,
        remote_url: Option<String>,
    },
    #[error("repo not found: {0}")]
    RepoNotFound(String),
    #[error("workspace not found: {0}")]
    WorkspaceNotFound(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("config error: {0}")]
    Config(String),
    /// A provider REST/API call rejected our credentials (HTTP 401) or the
    /// token is missing a required scope (403). Serialized as a tagged object
    /// (like `GitAuth`) so the frontend can route on it and offer host-tailored
    /// sign-in — distinct from `Config`, which would mislabel it "config error"
    /// and skip the recovery UX. `host` is parsed from the request URL so the
    /// banner can resolve the provider without a remote URL.
    #[error("api auth error: {raw}")]
    ApiAuth {
        raw: String,
        host: Option<String>,
        hint: AuthHint,
    },
    /// An OAuth refresh-token grant was rejected by the provider (HTTP 400
    /// `invalid_grant` / `invalid_token`) — the refresh token is expired or
    /// revoked server-side and no amount of retrying will recover it. Distinct
    /// from `Config` (a transient/network failure that's safe to retry) and
    /// from `ApiAuth` (the access token failed, but a refresh might still fix
    /// it): this one means the user must re-authenticate. The token-refresh
    /// path flags the identity `needs_reauth` on this, and the frontend routes
    /// it to the one-click re-sign-in recovery surface.
    #[error("oauth grant expired: {raw}")]
    OAuthInvalidGrant { raw: String, host: Option<String> },
    /// The stored repo path is gone or no longer a git checkout. Serialized
    /// as a tagged object (like `GitAuth`) so the frontend can route on it
    /// and render the `MissingRepoBanner` instead of a generic error.
    #[error("repo path missing: {path}")]
    RepoPathMissing { path: String },
    /// The chosen path is a real directory but has no `.git`. Serialized as
    /// a tagged object so `AddLocalRepositoryDialog` can route on it and
    /// offer a one-click "Initialize git repository and add" recovery
    /// instead of a dead-end error message. The other failure modes from
    /// `validate_repo_path` (path doesn't exist, not a directory) stay as
    /// `InvalidPath` — they aren't git-init-able.
    #[error("not a git repository: {path}")]
    NotAGitRepository { path: String },
    /// Spawning `git` returned `io::ErrorKind::NotFound` — the system has
    /// no `git` binary on PATH. Tagged so the frontend can route on it
    /// (CloneDialog shows a one-line "Git isn’t installed — see the
    /// banner above" instead of the cryptic raw `io::Error`).
    #[error("git binary not found on PATH")]
    GitMissing,
    /// A forge said to stop for a while (429, or a 403 carrying a rate-limit
    /// signal). Serialized flat like the other untagged variants; the PR
    /// commands read `retry_after_secs` before it ever crosses IPC.
    #[error("The forge's API rate limit was reached. Try again in about {retry_after_secs} seconds.")]
    RateLimited { retry_after_secs: u64 },
    /// A tag push refused because the remote already has a tag of that name
    /// on a different object. Tagged so the UI can offer a force push of just
    /// that tag. `remote_sha` is the remote tag ref's own object (what a lease
    /// must name); the `*_commit` fields are what each tag peels to, for
    /// display. Remote values are `None` when the follow-up ls-remote failed.
    /// Boxed so it doesn't grow every `AppResult`.
    #[error("tag {} already exists on {} and points elsewhere: {}", .0.name, .0.remote, .0.raw)]
    TagExistsOnRemote(Box<TagConflict>),
}

#[derive(Debug)]
pub struct TagConflict {
    pub raw: String,
    pub name: String,
    pub remote: String,
    pub local_commit: Option<String>,
    pub remote_sha: Option<String>,
    pub remote_commit: Option<String>,
}

// Selectively-tagged serialization: `GitAuth` emits a structured JSON object
// so the UI can route on it; every other variant emits a flat string for
// back-compat with consumers that today read the error as `String(e)`.
impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            AppError::GitAuth {
                raw,
                scheme,
                hint,
                operation,
                remote_url,
            } => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(6))?;
                m.serialize_entry("kind", "git_auth")?;
                m.serialize_entry("raw", raw)?;
                m.serialize_entry("scheme", scheme)?;
                m.serialize_entry("hint", hint)?;
                m.serialize_entry("operation", operation)?;
                m.serialize_entry("remote_url", remote_url)?;
                m.end()
            }
            AppError::RepoPathMissing { path } => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(2))?;
                m.serialize_entry("kind", "repo_path_missing")?;
                m.serialize_entry("path", path)?;
                m.end()
            }
            AppError::NotAGitRepository { path } => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(2))?;
                m.serialize_entry("kind", "not_a_git_repository")?;
                m.serialize_entry("path", path)?;
                m.end()
            }
            AppError::ApiAuth { raw, host, hint } => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(4))?;
                m.serialize_entry("kind", "api_auth")?;
                m.serialize_entry("raw", raw)?;
                m.serialize_entry("host", host)?;
                m.serialize_entry("hint", hint)?;
                m.end()
            }
            AppError::OAuthInvalidGrant { raw, host } => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(3))?;
                m.serialize_entry("kind", "oauth_invalid_grant")?;
                m.serialize_entry("raw", raw)?;
                m.serialize_entry("host", host)?;
                m.end()
            }
            AppError::GitMissing => {
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(2))?;
                m.serialize_entry("kind", "git_missing")?;
                m.serialize_entry(
                    "message",
                    "git binary not found on PATH — install git to clone, fetch, and push",
                )?;
                m.end()
            }
            AppError::TagExistsOnRemote(c) => {
                let TagConflict {
                    raw,
                    name,
                    remote,
                    local_commit,
                    remote_sha,
                    remote_commit,
                } = c.as_ref();
                use serde::ser::SerializeMap;
                let mut m = s.serialize_map(Some(7))?;
                m.serialize_entry("kind", "tag_exists_on_remote")?;
                m.serialize_entry("raw", raw)?;
                m.serialize_entry("name", name)?;
                m.serialize_entry("remote", remote)?;
                m.serialize_entry("local_commit", local_commit)?;
                m.serialize_entry("remote_sha", remote_sha)?;
                m.serialize_entry("remote_commit", remote_commit)?;
                m.end()
            }
            other => s.serialize_str(&other.to_string()),
        }
    }
}

pub type AppResult<T> = Result<T, AppError>;
