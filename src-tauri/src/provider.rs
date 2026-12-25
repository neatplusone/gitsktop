use crate::config::ProviderKind;
use crate::error::{AppError, AppResult, AuthHint};
use crate::provider_pr::{self, NewPr, PrChecks, PullRequest};
use crate::tls_config;
use serde::Serialize;
use serde_json::Value;

pub(crate) const USER_AGENT: &str = concat!("Gitsktop/", env!("CARGO_PKG_VERSION"));

#[derive(Debug, Clone, Serialize)]
pub struct ValidatedAccount {
    pub login: String,
    pub name: Option<String>,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    pub scopes: Vec<String>,
    /// All emails the account can commit as: the verified addresses fetched
    /// from the provider plus best-effort synthesized no-reply addresses. The
    /// sign-in email picker offers these; defaults to whichever is `primary`.
    /// Empty when the token lacks the email scope — the picker then falls back
    /// to free-text + `email`.
    #[serde(default)]
    pub available_emails: Vec<ProviderEmail>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProviderEmail {
    pub email: String,
    pub primary: bool,
    pub verified: bool,
    /// GitHub exposes "public"/"private"; other providers leave this `None`.
    pub visibility: Option<String>,
    /// True for no-reply addresses Gitsktop constructed from the user's
    /// id/login rather than read from the API. The UI labels these and (for
    /// GitLab/Forgejo) flags them as instance-config-dependent.
    pub synthesized: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct OAuthConfig {
    pub authorize_url: String,
    pub token_url: String,
    pub default_client_id: Option<String>,
    /// Paired secret for `default_client_id`. Only GitHub populates this: its
    /// auth-code exchange has no PKCE-only path, so a zero-config default must
    /// carry a (non-confidential, public-client) secret. Resolved alongside the
    /// id and only ever used when no BYO override supplied its own.
    pub default_client_secret: Option<String>,
    pub default_scopes: Vec<String>,
    /// Some providers (GitHub) only honour exactly-registered redirect URIs,
    /// not the RFC 8252 §7.3 loopback-wildcard. Bake the registered port here.
    pub fixed_redirect_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OAuthTokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
    pub scope: Option<String>,
    pub token_type: String,
}

/// What an account may do on one branch. Every field is `None` when the forge
/// didn't say, which callers must read as "unknown" rather than "no".
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct BranchAccess {
    pub can_push: Option<bool>,
    pub protected: Option<bool>,
}

fn nested_bool(v: &Value, path: &[&str]) -> Option<bool> {
    path.iter().try_fold(v, |v, k| v.get(k))?.as_bool()
}

/// GitHub and Gitea/Forgejo share `permissions.push` on the repository and
/// `protected` on the branch. Only Gitea has `user_can_push`, and it's the more
/// specific answer because it already accounts for the branch's protection.
pub(crate) fn parse_branch_access(repo: &Value, branch: Option<&Value>) -> BranchAccess {
    BranchAccess {
        can_push: branch
            .and_then(|b| nested_bool(b, &["user_can_push"]))
            .or_else(|| nested_bool(repo, &["permissions", "push"])),
        protected: branch.and_then(|b| nested_bool(b, &["protected"])),
    }
}

/// GitLab's access level: 30 is Developer, the first that can write. The branch's
/// own `can_push` wins when present.
pub(crate) fn parse_gitlab_branch_access(project: &Value, branch: Option<&Value>) -> BranchAccess {
    let level = |key: &str| {
        project
            .get("permissions")
            .and_then(|p| p.get(key))
            .and_then(|a| a.get("access_level"))
            .and_then(Value::as_u64)
    };
    let highest = level("project_access").max(level("group_access"));
    BranchAccess {
        can_push: branch
            .and_then(|b| nested_bool(b, &["can_push"]))
            .or(highest.map(|l| l >= 30)),
        protected: branch.and_then(|b| nested_bool(b, &["protected"])),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteRepoSummary {
    /// Bare repo name, e.g. `gitsktop`.
    pub name: String,
    /// Full namespaced name, e.g. `octocat/gitsktop`. Used as the row label
    /// in the CloneDialog account-tab repo list.
    pub full_name: String,
    /// `https://...git` (or per-provider clone URL). Fed to `clone_repo`.
    pub clone_url: String,
    pub ssh_url: Option<String>,
    pub description: Option<String>,
    pub private: bool,
    pub fork: bool,
    pub archived: bool,
    pub default_branch: Option<String>,
    /// RFC3339 timestamp for sort-by-recent.
    pub updated_at: Option<String>,
}

/// A possible owner namespace a new repository can be created under: either
/// the signed-in user themselves, or an organization / group they belong to
/// with create-repo rights. Powers the owner dropdown in the publish dialog.
#[derive(Debug, Clone, Serialize)]
pub struct OwnerOption {
    /// The user login (kind=User) or the org/group path (kind=Org). For GitLab
    /// this is the group's full path; the impl resolves it to a namespace_id
    /// at create time.
    pub login: String,
    pub kind: OwnerKind,
    pub avatar_url: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerKind {
    User,
    Org,
}

/// Credential material passed into `list_user_repos`. Per-provider impls pick
/// the right header format. This lets the trait method stay
/// auth-method-agnostic (callers don't need to know which header GitLab
/// wants for OAuth vs PAT, etc.).
#[derive(Debug, Clone)]
pub enum AuthSecret {
    /// Either a PAT or an OAuth access token. The `is_oauth` flag matters
    /// only for GitLab (Bearer for OAuth, PRIVATE-TOKEN for PAT); for the
    /// other providers, both paths use the same scheme.
    Token { value: String, is_oauth: bool },
    /// BasicAuth — Forgejo/Gitea only.
    UserPass { username: String, password: String },
}

pub trait ProviderApi {
    fn validate_pat(&self, host: &str, token: &str, insecure: bool) -> AppResult<ValidatedAccount>;

    fn oauth_config(&self, host: &str) -> AppResult<OAuthConfig> {
        let _ = host;
        Err(AppError::Config(
            "OAuth sign-in is not supported for this provider.".into(),
        ))
    }

    fn exchange_oauth_code(
        &self,
        host: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        let _ = (
            host,
            code,
            code_verifier,
            redirect_uri,
            client_id,
            client_secret,
            insecure,
        );
        Err(AppError::Config(
            "OAuth token exchange is not supported for this provider.".into(),
        ))
    }

    /// Exchange a refresh token for a fresh access token (`grant_type=
    /// refresh_token`). Only providers whose OAuth tokens expire implement
    /// this — the default errors so a provider that never expires (GitHub
    /// default OAuth apps) can't accidentally claim support. Implementations
    /// reuse `parse_oauth_token_response`, and for rotating providers (GitLab,
    /// Forgejo/Gitea) the response's `refresh_token` is the NEW one to persist.
    fn refresh_oauth_token(
        &self,
        host: &str,
        refresh_token: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        let _ = (host, refresh_token, client_id, client_secret, insecure);
        Err(AppError::Config(
            "OAuth token refresh is not supported for this provider.".into(),
        ))
    }

    fn validate_oauth_token(
        &self,
        host: &str,
        access_token: &str,
        insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        // For every provider whose `Authorization: Bearer ...` works the same
        // for OAuth tokens and PATs, this default does the right thing. Per-
        // impl overrides only when the protocol differs (GitLab does — its
        // PAT path uses `PRIVATE-TOKEN`, but OAuth uses Bearer).
        self.validate_pat(host, access_token, insecure)
    }

    fn validate_user_pass(
        &self,
        host: &str,
        username: &str,
        password: &str,
        insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        let _ = (host, username, password, insecure);
        Err(AppError::Config(
            "Username + password sign-in is not supported for this provider — use a PAT or OAuth.".into(),
        ))
    }

    fn list_user_repos(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<RemoteRepoSummary>> {
        let _ = (host, auth, insecure);
        Err(AppError::Config(
            "Repository listing is not supported for this provider.".into(),
        ))
    }

    /// Fetch metadata (private/fork/archived) for a single repo by its
    /// `<owner>/<repo>` path (for GitLab, the full project path, url-encoded by
    /// the impl). Used for visibility badges.
    fn fetch_repo_meta(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let _ = (host, repo_path, auth, insecure);
        Err(AppError::Config(
            "Fetching repository metadata is not supported for this provider.".into(),
        ))
    }

    /// Whether this account can write to `branch`. For a notice, so a caller treats
    /// any error as "don't know" and says nothing.
    fn fetch_branch_access(
        &self,
        host: &str,
        repo_path: &str,
        branch: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<BranchAccess> {
        let _ = (host, repo_path, branch, auth, insecure);
        Err(AppError::Config("Branch access isn't available for this provider.".into()))
    }

    /// Fork `repo_path` into the account's own namespace. A forge that already has
    /// that fork returns it rather than failing, on all three we support.
    fn fork_repository(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let _ = (host, repo_path, auth, insecure);
        Err(AppError::Config("Forking isn't supported for this provider.".into()))
    }

    /// Re-fetch the account's commit emails (verified addresses + synthesized
    /// no-reply) for an already-signed-in identity. Reuses the same
    /// `validate_*` logic the sign-in flow uses to build `available_emails`,
    /// dispatched on the stored credential kind so GitLab's PAT-vs-OAuth header
    /// difference is honoured. Powers the "switch to a linked address" picker
    /// in the identity editor. Best-effort: a missing email scope yields an
    /// empty list, and the UI falls back to free-text entry.
    fn fetch_account_emails(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<ProviderEmail>> {
        let account = match auth {
            AuthSecret::Token { value, is_oauth } => {
                if *is_oauth {
                    self.validate_oauth_token(host, value, insecure)?
                } else {
                    self.validate_pat(host, value, insecure)?
                }
            }
            AuthSecret::UserPass { username, password } => {
                self.validate_user_pass(host, username, password, insecure)?
            }
        };
        Ok(account.available_emails)
    }

    /// List the namespaces under which the authenticated user may create a new
    /// repository: themselves first, then the organizations / groups they can
    /// create in. Best-effort beyond the user — an impl may return just the
    /// user if the org/group lookup fails.
    fn list_owner_options(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<OwnerOption>> {
        let _ = (host, auth, insecure);
        Err(AppError::Config(
            "Listing repository owners is not supported for this provider.".into(),
        ))
    }

    /// Create a new remote repository and return its summary (so the caller has
    /// `clone_url` / `ssh_url` to wire up `origin`). `owner` is `None` for the
    /// user's own namespace, or the org/group login otherwise. `auto_init` asks
    /// the host to seed an initial commit — pass `false` when pushing existing
    /// local history (the push creates the branch).
    fn create_repository(
        &self,
        host: &str,
        name: &str,
        description: Option<&str>,
        private: bool,
        owner: Option<&str>,
        auto_init: bool,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let _ = (host, name, description, private, owner, auto_init, auth, insecure);
        Err(AppError::Config(
            "Creating repositories is not supported for this provider.".into(),
        ))
    }

    // Pull / merge requests. The forge-specific code is in `provider_pr`; only
    // GitHub, GitLab and Forgejo/Gitea override these.

    /// First page of open PRs, newest first where the forge sorts that way.
    fn list_prs(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<PullRequest>> {
        let _ = (host, repo_path, auth, insecure);
        Err(prs_unsupported())
    }

    /// One PR by number (GitLab: iid).
    fn get_pr(
        &self,
        host: &str,
        repo_path: &str,
        number: u64,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PullRequest> {
        let _ = (host, repo_path, number, auth, insecure);
        Err(prs_unsupported())
    }

    /// The open PR whose head is `branch` in this repository, not in a fork.
    fn current_pr(
        &self,
        host: &str,
        repo_path: &str,
        branch: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Option<PullRequest>> {
        let _ = (host, repo_path, branch, auth, insecure);
        Err(prs_unsupported())
    }

    /// Aggregate checks. GitLab reads the MR's pipeline, so it needs `number`;
    /// the others look up the commit, so they need `sha`.
    fn pr_checks(
        &self,
        host: &str,
        repo_path: &str,
        number: u64,
        sha: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PrChecks> {
        let _ = (host, repo_path, number, sha, auth, insecure);
        Err(prs_unsupported())
    }

    fn create_pr(
        &self,
        host: &str,
        repo_path: &str,
        new: &NewPr<'_>,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PullRequest> {
        let _ = (host, repo_path, new, auth, insecure);
        Err(prs_unsupported())
    }

    /// The server-side ref holding a PR's head. Built from the number alone, so
    /// a hostile branch name can't reach `git fetch`.
    fn pr_checkout_ref(&self, number: u64) -> AppResult<String> {
        let _ = number;
        Err(prs_unsupported())
    }
}

fn prs_unsupported() -> AppError {
    AppError::Config("Pull requests are not supported for this provider.".into())
}

/// `impl ProviderApi` body for the GitHub-shaped forges, where only the module
/// functions differ. `pr_checks` is written per forge, since GitLab differs.
macro_rules! pr_methods {
    ($list:path, $get:path, $current:path, $create:path, $checkout:literal) => {
        fn list_prs(
            &self,
            host: &str,
            repo_path: &str,
            auth: &AuthSecret,
            insecure: bool,
        ) -> AppResult<Vec<PullRequest>> {
            $list(host, repo_path, auth, insecure)
        }

        fn get_pr(
            &self,
            host: &str,
            repo_path: &str,
            number: u64,
            auth: &AuthSecret,
            insecure: bool,
        ) -> AppResult<PullRequest> {
            $get(host, repo_path, number, auth, insecure)
        }

        fn current_pr(
            &self,
            host: &str,
            repo_path: &str,
            branch: &str,
            auth: &AuthSecret,
            insecure: bool,
        ) -> AppResult<Option<PullRequest>> {
            $current(host, repo_path, branch, auth, insecure)
        }

        fn create_pr(
            &self,
            host: &str,
            repo_path: &str,
            new: &NewPr<'_>,
            auth: &AuthSecret,
            insecure: bool,
        ) -> AppResult<PullRequest> {
            $create(host, repo_path, new, auth, insecure)
        }

        fn pr_checkout_ref(&self, number: u64) -> AppResult<String> {
            Ok(format!($checkout, number))
        }
    };
}

pub fn for_kind(kind: &ProviderKind) -> Box<dyn ProviderApi> {
    match kind {
        ProviderKind::GitHub => Box::new(GitHubApi),
        ProviderKind::GitLab => Box::new(GitLabApi),
        // Gitea + Forgejo share the same REST surface (Forgejo is a Gitea
        // fork). Codeberg uses Forgejo. One impl covers all three.
        ProviderKind::Gitea | ProviderKind::Forgejo => Box::new(GiteaApi),
        // Bitbucket + Generic — not implemented; emit a clear error rather
        // than silently impersonating another provider.
        ProviderKind::Bitbucket => Box::new(UnsupportedApi("Bitbucket")),
        ProviderKind::Generic => Box::new(UnsupportedApi("Generic")),
    }
}

// -- GitHub -----------------------------------------------------------------

pub struct GitHubApi;

impl ProviderApi for GitHubApi {
    pr_methods!(
        provider_pr::github_list,
        provider_pr::github_get,
        provider_pr::github_current,
        provider_pr::github_create,
        "refs/pull/{}/head"
    );

    fn pr_checks(
        &self,
        host: &str,
        repo_path: &str,
        _number: u64,
        sha: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PrChecks> {
        provider_pr::github_checks(host, repo_path, sha, auth, insecure)
    }

    fn validate_pat(&self, host: &str, token: &str, insecure: bool) -> AppResult<ValidatedAccount> {
        let base = github_api_base(host);
        let (user, scopes) = http_get_json(
            &format!("{base}/user"),
            &[
                ("Accept", "application/vnd.github+json"),
                ("Authorization", &format!("Bearer {token}")),
                ("X-GitHub-Api-Version", "2022-11-28"),
            ],
            Some("X-OAuth-Scopes"),
            insecure,
        )?;

        let login = require_str(&user, "login", "GitHub /user response missing 'login'")?;
        let name = user.get("name").and_then(Value::as_str).map(str::to_string);
        let id = user.get("id").and_then(Value::as_u64);
        let avatar_url = user
            .get("avatar_url")
            .and_then(Value::as_str)
            .map(str::to_string);

        let real_emails = github_fetch_emails(&base, token, insecure).unwrap_or_default();
        let mut email = user.get("email").and_then(Value::as_str).map(str::to_string);
        if email.is_none() {
            email = real_emails
                .iter()
                .find(|e| e.primary && e.verified)
                .or_else(|| real_emails.first())
                .map(|e| e.email.clone());
        }
        let synthesized = synthesize_noreply(&ProviderKind::GitHub, host, &login, id);
        let available_emails = finalize_emails(real_emails, email.as_deref(), synthesized);

        Ok(ValidatedAccount {
            login,
            name,
            email,
            avatar_url,
            scopes,
            available_emails,
        })
    }

    fn oauth_config(&self, host: &str) -> AppResult<OAuthConfig> {
        let (auth_base, default_client_id, default_client_secret) = if host
            .eq_ignore_ascii_case("github.com")
        {
            // GitHub needs a *secret* too (no PKCE-only path; the auth-code
            // exchange fails with `incorrect_client_credentials` without it).
            // The embedded secret of a public native app is non-confidential by
            // design (RFC 6749 §2.1). Resolution: a personal-build entry (a
            // Gitsktop-owned app), then build-time env vars, each supplying id
            // and secret together. Nothing else.
            //
            // This used to fall back to git-credential-oauth's public app, so a
            // clean source build could sign in. It no longer does: the consent
            // screen named another project, and an org that approved only
            // Gitsktop's app answered that app's tokens with "Repository not
            // found" on its private repositories, which reads as a missing repo.
            // A build without an app gets the BYO / Personal Access Token path.
            let id = crate::personal_defaults::client_id_for(host, &ProviderKind::GitHub)
                .or_else(|| option_env!("GITSKTOP_GITHUB_OAUTH_CLIENT_ID").map(str::to_string));
            let secret = crate::personal_defaults::client_secret_for(host, &ProviderKind::GitHub)
                .or_else(|| option_env!("GITSKTOP_GITHUB_OAUTH_CLIENT_SECRET").map(str::to_string));
            // Only as a pair: a secret without its id, or the reverse, is a
            // half-configured build, and the exchange would fail confusingly.
            match (id, secret) {
                (Some(id), Some(secret)) => ("https://github.com".to_string(), Some(id), Some(secret)),
                _ => ("https://github.com".to_string(), None, None),
            }
        } else {
            // GHES uses the same OAuth path under the instance host. There is no
            // universal GitHub Enterprise OAuth client, so self-hosted stays BYO.
            (format!("https://{host}"), None, None)
        };
        Ok(OAuthConfig {
            authorize_url: format!("{auth_base}/login/oauth/authorize"),
            token_url: format!("{auth_base}/login/oauth/access_token"),
            default_client_id,
            default_client_secret,
            // `workflow` is required to push any change under
            // `.github/workflows/` — without it GitHub rejects the whole push
            // ("refusing to allow an OAuth App to create or update workflow").
            // GitHub Desktop requests it for the same reason.
            default_scopes: vec![
                "repo".into(),
                "workflow".into(),
                "read:user".into(),
                "user:email".into(),
            ],
            // GitHub OAuth Apps register an exact redirect URI; loopback wildcard
            // (RFC 8252 §7.3) isn't honoured by github.com. Pin a port.
            // NOTE: this port is hard-coded again in the frontend BYO-OAuth hint
            // (`redirectUriFor` in src/components/OAuthOverridesPane/OAuthOverridesPane.tsx),
            // which tells the user what redirect URI to register. Keep the two in sync.
            fixed_redirect_port: Some(43117),
        })
    }

    fn exchange_oauth_code(
        &self,
        host: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        // GitHub returns a 200 with `error` in body on failure, not a 4xx — so
        // we always read the body and check `access_token` / `error`.
        let auth_base = if host.eq_ignore_ascii_case("github.com") {
            "https://github.com".to_string()
        } else {
            format!("https://{host}")
        };
        let url = format!("{auth_base}/login/oauth/access_token");
        // GitHub OAuth Apps do NOT support secret-less PKCE: the web
        // (authorization-code) token exchange requires the registered
        // client_secret, or GitHub answers `incorrect_client_credentials`.
        // We still send code_verifier (harmless; GitHub ignores it) so a host
        // that does honour PKCE benefits. The secret is mandatory for github.com.
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier),
            ("grant_type", "authorization_code"),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }
        let resp = tls_config::agent_for(insecure)
            .post(&url)
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT)
            .send_form(&form)
            .map_err(|e| AppError::Config(format!("GitHub token exchange failed: {e}")))?;
        parse_oauth_token_response(resp)
    }
    // validate_oauth_token uses the Bearer-token default; identical to PAT path.

    fn list_user_repos(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<RemoteRepoSummary>> {
        let token = match auth {
            AuthSecret::Token { value, .. } => value.clone(),
            AuthSecret::UserPass { .. } => {
                return Err(AppError::Config(
                    "GitHub does not support username+password sign-in.".into(),
                ));
            }
        };
        let base = github_api_base(host);
        let mut out: Vec<RemoteRepoSummary> = Vec::new();
        let mut page: u32 = 1;
        // Cap at 5 pages × 100 = 500 repos. v1 limit — users with more will
        // search via the URL tab.
        while page <= 5 {
            let url = format!(
                "{base}/user/repos?per_page=100&page={page}&sort=updated&visibility=all&affiliation=owner,collaborator,organization_member"
            );
            let (val, _scopes) = http_get_json(
                &url,
                &[
                    ("Accept", "application/vnd.github+json"),
                    ("Authorization", &format!("Bearer {token}")),
                    ("X-GitHub-Api-Version", "2022-11-28"),
                ],
                None,
                insecure,
            )?;
            let arr = val
                .as_array()
                .ok_or_else(|| AppError::Config("GitHub /user/repos: expected array".into()))?;
            let n = arr.len();
            for item in arr {
                out.push(github_parse_repo(item)?);
            }
            if n < 100 {
                break;
            }
            page += 1;
        }
        Ok(out)
    }

    fn fetch_repo_meta(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let token = github_token(auth)?;
        let base = github_api_base(host);
        let url = format!("{base}/repos/{repo_path}");
        let (val, _scopes) = http_get_json(
            &url,
            &[
                ("Accept", "application/vnd.github+json"),
                ("Authorization", &format!("Bearer {token}")),
                ("X-GitHub-Api-Version", "2022-11-28"),
            ],
            None,
            insecure,
        )?;
        github_parse_repo(&val)
    }

    fn fetch_branch_access(
        &self,
        host: &str,
        repo_path: &str,
        branch: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<BranchAccess> {
        let token = github_token(auth)?;
        let base = github_api_base(host);
        let authz = format!("Bearer {token}");
        let headers = [
            ("Accept", "application/vnd.github+json"),
            ("Authorization", authz.as_str()),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ];
        let (repo, _) = http_get_json(&format!("{base}/repos/{repo_path}"), &headers, None, insecure)?;
        // An unpublished branch 404s, and the repository's answer still stands.
        let on_branch = http_get_json(
            &format!("{base}/repos/{repo_path}/branches/{}", urlencode(branch)),
            &headers,
            None,
            insecure,
        )
        .ok()
        .map(|(v, _)| v);
        Ok(parse_branch_access(&repo, on_branch.as_ref()))
    }

    fn fork_repository(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let token = github_token(auth)?;
        let base = github_api_base(host);
        let authz = format!("Bearer {token}");
        let created = http_post_json(
            &format!("{base}/repos/{repo_path}/forks"),
            &[
                ("Accept", "application/vnd.github+json"),
                ("Authorization", authz.as_str()),
                ("X-GitHub-Api-Version", "2022-11-28"),
            ],
            &serde_json::json!({}),
            insecure,
        )?;
        github_parse_repo(&created)
    }

    fn list_owner_options(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<OwnerOption>> {
        let token = github_token(auth)?;
        let base = github_api_base(host);
        let authz = format!("Bearer {token}");
        let headers = [
            ("Accept", "application/vnd.github+json"),
            ("Authorization", authz.as_str()),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ];
        // The authenticated user themselves, first.
        let (user, _scopes) = http_get_json(&format!("{base}/user"), &headers, None, insecure)?;
        let login = require_str(&user, "login", "GitHub /user response missing 'login'")?;
        let mut out = vec![OwnerOption {
            login,
            kind: OwnerKind::User,
            avatar_url: user.get("avatar_url").and_then(Value::as_str).map(str::to_string),
        }];
        // Organizations the user belongs to. Best-effort — a missing scope just
        // means no orgs are offered, not a hard failure.
        if let Ok((orgs, _)) =
            http_get_json(&format!("{base}/user/orgs?per_page=100"), &headers, None, insecure)
        {
            if let Some(arr) = orgs.as_array() {
                for org in arr {
                    if let Some(login) = org.get("login").and_then(Value::as_str) {
                        out.push(OwnerOption {
                            login: login.to_string(),
                            kind: OwnerKind::Org,
                            avatar_url: org
                                .get("avatar_url")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                        });
                    }
                }
            }
        }
        Ok(out)
    }

    fn create_repository(
        &self,
        host: &str,
        name: &str,
        description: Option<&str>,
        private: bool,
        owner: Option<&str>,
        auto_init: bool,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let token = github_token(auth)?;
        let base = github_api_base(host);
        let url = match owner {
            Some(org) => format!("{base}/orgs/{org}/repos"),
            None => format!("{base}/user/repos"),
        };
        let mut body = serde_json::json!({
            "name": name,
            "private": private,
            "auto_init": auto_init,
        });
        if let Some(desc) = description.filter(|d| !d.is_empty()) {
            body["description"] = Value::String(desc.to_string());
        }
        let authz = format!("Bearer {token}");
        let headers = [
            ("Accept", "application/vnd.github+json"),
            ("Authorization", authz.as_str()),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ];
        let created = http_post_json(&url, &headers, &body, insecure)?;
        github_parse_repo(&created)
    }
}

/// GitHub only authenticates via Bearer token (PAT or OAuth); reject UserPass.
pub(crate) fn github_token(auth: &AuthSecret) -> AppResult<String> {
    match auth {
        AuthSecret::Token { value, .. } => Ok(value.clone()),
        AuthSecret::UserPass { .. } => Err(AppError::Config(
            "GitHub does not support username+password sign-in.".into(),
        )),
    }
}

fn github_parse_repo(item: &Value) -> AppResult<RemoteRepoSummary> {
    let full_name = require_str(item, "full_name", "GitHub repo missing 'full_name'")?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| full_name.rsplit('/').next().unwrap_or("").to_string());
    let clone_url = require_str(item, "clone_url", "GitHub repo missing 'clone_url'")?;
    let ssh_url = item
        .get("ssh_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    let description = item
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let private = item
        .get("private")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let fork = item.get("fork").and_then(Value::as_bool).unwrap_or(false);
    let archived = item
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let default_branch = item
        .get("default_branch")
        .and_then(Value::as_str)
        .map(str::to_string);
    let updated_at = item
        .get("updated_at")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(RemoteRepoSummary {
        name,
        full_name,
        clone_url,
        ssh_url,
        description,
        private,
        fork,
        archived,
        default_branch,
        updated_at,
    })
}

pub(crate) fn github_api_base(host: &str) -> String {
    if host.eq_ignore_ascii_case("github.com") {
        "https://api.github.com".to_string()
    } else {
        // GHES convention — kept here so step 4+ can extend without refactor.
        format!("https://{host}/api/v3")
    }
}

/// Fetch the full `/user/emails` list as `ProviderEmail`s. The email picker
/// uses all of them; `validate_pat` also derives the primary fallback from it.
/// On any error (notably a token without the `user:email` scope → 403) this is
/// best-effort: callers `unwrap_or_default()` so sign-in never blocks.
fn github_fetch_emails(base: &str, token: &str, insecure: bool) -> AppResult<Vec<ProviderEmail>> {
    let (val, _scopes) = http_get_json(
        &format!("{base}/user/emails"),
        &[
            ("Accept", "application/vnd.github+json"),
            ("Authorization", &format!("Bearer {token}")),
            ("X-GitHub-Api-Version", "2022-11-28"),
        ],
        None,
        insecure,
    )?;
    let arr = val
        .as_array()
        .ok_or_else(|| AppError::Config("GitHub /user/emails: expected array".into()))?;
    Ok(arr
        .iter()
        .filter_map(|entry| {
            let email = entry.get("email").and_then(Value::as_str)?.to_string();
            Some(ProviderEmail {
                email,
                primary: entry.get("primary").and_then(Value::as_bool).unwrap_or(false),
                verified: entry.get("verified").and_then(Value::as_bool).unwrap_or(false),
                visibility: entry
                    .get("visibility")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                synthesized: false,
            })
        })
        .collect())
}

// -- GitLab -----------------------------------------------------------------

pub struct GitLabApi;

impl ProviderApi for GitLabApi {
    pr_methods!(
        provider_pr::gitlab_list,
        provider_pr::gitlab_get,
        provider_pr::gitlab_current,
        provider_pr::gitlab_create,
        "refs/merge-requests/{}/head"
    );

    fn pr_checks(
        &self,
        host: &str,
        repo_path: &str,
        number: u64,
        _sha: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PrChecks> {
        provider_pr::gitlab_checks(host, repo_path, number, auth, insecure)
    }

    fn validate_pat(&self, host: &str, token: &str, insecure: bool) -> AppResult<ValidatedAccount> {
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let (user, _scopes) = http_get_json(
            &format!("{base}/user"),
            &[("PRIVATE-TOKEN", token)],
            None,
            insecure,
        )?;
        let mut account = gitlab_parse_user(&user)?;
        gitlab_enrich_emails(&mut account, &user, host, ("PRIVATE-TOKEN", token), insecure);
        Ok(account)
    }

    fn oauth_config(&self, host: &str) -> AppResult<OAuthConfig> {
        // Three-tier id: personal-build entry → build-time env (gitlab.com only)
        // → none (BYO). A paired secret, when baked in, flips GitLab from the
        // public-PKCE flow to a confidential exchange; absent → None → PKCE.
        // GitLab OAuth apps created "Confidential" require the secret.
        let default_client_id = crate::personal_defaults::client_id_for(host, &ProviderKind::GitLab)
            .or_else(|| {
                if host.eq_ignore_ascii_case("gitlab.com") {
                    option_env!("GITSKTOP_GITLAB_OAUTH_CLIENT_ID").map(str::to_string)
                } else {
                    None
                }
            });
        let default_client_secret =
            crate::personal_defaults::client_secret_for(host, &ProviderKind::GitLab).or_else(|| {
                option_env!("GITSKTOP_GITLAB_OAUTH_CLIENT_SECRET").map(str::to_string)
            });
        Ok(OAuthConfig {
            authorize_url: format!("https://{host}/oauth/authorize"),
            token_url: format!("https://{host}/oauth/token"),
            default_client_id,
            default_client_secret,
            default_scopes: vec![
                "api".into(),
                "read_user".into(),
                "read_repository".into(),
                "write_repository".into(),
            ],
            fixed_redirect_port: None, // GitLab honours loopback wildcard.
        })
    }

    fn exchange_oauth_code(
        &self,
        host: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        let url = format!("https://{host}/oauth/token");
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("code", code),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }
        let resp = tls_config::agent_for(insecure)
            .post(&url)
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT)
            .send_form(&form)
            .map_err(|e| AppError::Config(format!("GitLab token exchange failed: {e}")))?;
        parse_oauth_token_response(resp)
    }

    fn refresh_oauth_token(
        &self,
        host: &str,
        refresh_token: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        // GitLab rotates the refresh token on every use — the caller persists
        // the response's `refresh_token` over the stored one.
        let url = format!("https://{host}/oauth/token");
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }
        post_oauth_token_form(&url, &form, insecure, host, "GitLab token refresh failed")
    }

    fn validate_oauth_token(
        &self,
        host: &str,
        access_token: &str,
        insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        // GitLab OAuth uses Bearer, not PRIVATE-TOKEN.
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let bearer = format!("Bearer {access_token}");
        let (user, _scopes) = http_get_json(
            &format!("{base}/user"),
            &[("Authorization", &bearer)],
            None,
            insecure,
        )?;
        let mut account = gitlab_parse_user(&user)?;
        gitlab_enrich_emails(&mut account, &user, host, ("Authorization", &bearer), insecure);
        Ok(account)
    }

    fn list_user_repos(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<RemoteRepoSummary>> {
        self.list_user_repos_impl(host, auth, insecure)
    }

    fn fetch_repo_meta(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let (hn, hv) = gitlab_auth_header(auth)?;
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let url = format!("{base}/projects/{}", urlencode(repo_path));
        let (val, _) = http_get_json(&url, &[(hn.as_str(), hv.as_str())], None, insecure)?;
        gitlab_parse_repo(&val)
    }

    fn fetch_branch_access(
        &self,
        host: &str,
        repo_path: &str,
        branch: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<BranchAccess> {
        let (hn, hv) = gitlab_auth_header(auth)?;
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let id = urlencode(repo_path);
        let headers = [(hn.as_str(), hv.as_str())];
        let (project, _) = http_get_json(&format!("{base}/projects/{id}"), &headers, None, insecure)?;
        let on_branch = http_get_json(
            &format!("{base}/projects/{id}/repository/branches/{}", urlencode(branch)),
            &headers,
            None,
            insecure,
        )
        .ok()
        .map(|(v, _)| v);
        Ok(parse_gitlab_branch_access(&project, on_branch.as_ref()))
    }

    fn fork_repository(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let (hn, hv) = gitlab_auth_header(auth)?;
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let created = http_post_json(
            &format!("{base}/projects/{}/fork", urlencode(repo_path)),
            &[(hn.as_str(), hv.as_str())],
            &serde_json::json!({}),
            insecure,
        )?;
        gitlab_parse_repo(&created)
    }

    fn list_owner_options(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<OwnerOption>> {
        let (hn, hv) = gitlab_auth_header(auth)?;
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let (user, _) = http_get_json(&format!("{base}/user"), &[(hn.as_str(), hv.as_str())], None, insecure)?;
        let login = require_str(&user, "username", "GitLab /user response missing 'username'")?;
        let mut out = vec![OwnerOption {
            login,
            kind: OwnerKind::User,
            avatar_url: user.get("avatar_url").and_then(Value::as_str).map(str::to_string),
        }];
        // Groups the user can create projects in (Developer access or above).
        if let Ok((groups, _)) = http_get_json(
            &format!("{base}/groups?min_access_level=30&per_page=100&order_by=path&sort=asc"),
            &[(hn.as_str(), hv.as_str())],
            None,
            insecure,
        ) {
            if let Some(arr) = groups.as_array() {
                for g in arr {
                    if let Some(path) = g.get("full_path").and_then(Value::as_str) {
                        out.push(OwnerOption {
                            login: path.to_string(),
                            kind: OwnerKind::Org,
                            avatar_url: g.get("avatar_url").and_then(Value::as_str).map(str::to_string),
                        });
                    }
                }
            }
        }
        Ok(out)
    }

    fn create_repository(
        &self,
        host: &str,
        name: &str,
        description: Option<&str>,
        private: bool,
        owner: Option<&str>,
        _auto_init: bool,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let (hn, hv) = gitlab_auth_header(auth)?;
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let mut body = serde_json::json!({
            "name": name,
            "path": name,
            "visibility": if private { "private" } else { "public" },
        });
        if let Some(desc) = description.filter(|d| !d.is_empty()) {
            body["description"] = Value::String(desc.to_string());
        }
        // Publishing under a group: resolve its full_path to a numeric
        // namespace_id (GitLab's create-project API keys on the id, not path).
        if let Some(group_path) = owner {
            let encoded = urlencode(group_path);
            let (group, _) = http_get_json(
                &format!("{base}/groups/{encoded}"),
                &[(hn.as_str(), hv.as_str())],
                None,
                insecure,
            )?;
            let nsid = group
                .get("id")
                .and_then(Value::as_u64)
                .ok_or_else(|| AppError::Config("GitLab group lookup missing numeric 'id'".into()))?;
            body["namespace_id"] = Value::from(nsid);
        }
        let created = http_post_json(
            &format!("{base}/projects"),
            &[(hn.as_str(), hv.as_str())],
            &body,
            insecure,
        )?;
        gitlab_parse_repo(&created)
    }
}

/// Select GitLab's auth header: OAuth tokens use `Authorization: Bearer`, PATs
/// use `PRIVATE-TOKEN`. UserPass is rejected (GitLab dropped basic auth).
pub(crate) fn gitlab_auth_header(auth: &AuthSecret) -> AppResult<(String, String)> {
    match auth {
        AuthSecret::Token { value, is_oauth } => {
            if *is_oauth {
                Ok(("Authorization".to_string(), format!("Bearer {value}")))
            } else {
                Ok(("PRIVATE-TOKEN".to_string(), value.clone()))
            }
        }
        AuthSecret::UserPass { .. } => Err(AppError::Config(
            "GitLab no longer supports username+password sign-in — use a PAT or OAuth.".into(),
        )),
    }
}

impl GitLabApi {
    fn list_user_repos_impl(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<RemoteRepoSummary>> {
        let (header_name, header_value) = match auth {
            AuthSecret::Token { value, is_oauth } => {
                if *is_oauth {
                    ("Authorization".to_string(), format!("Bearer {value}"))
                } else {
                    ("PRIVATE-TOKEN".to_string(), value.clone())
                }
            }
            AuthSecret::UserPass { .. } => {
                return Err(AppError::Config(
                    "GitLab no longer supports username+password sign-in — use a PAT or OAuth.".into(),
                ));
            }
        };
        let base = format!("https://{}/api/v4", host.trim_matches('/'));
        let mut out: Vec<RemoteRepoSummary> = Vec::new();
        let mut page: u32 = 1;
        while page <= 5 {
            let url = format!(
                "{base}/projects?membership=true&simple=false&order_by=updated_at&sort=desc&per_page=100&page={page}"
            );
            let (val, _scopes) = http_get_json(
                &url,
                &[(header_name.as_str(), header_value.as_str())],
                None,
                insecure,
            )?;
            let arr = val
                .as_array()
                .ok_or_else(|| AppError::Config("GitLab /projects: expected array".into()))?;
            let n = arr.len();
            for item in arr {
                out.push(gitlab_parse_repo(item)?);
            }
            if n < 100 {
                break;
            }
            page += 1;
        }
        Ok(out)
    }
}

fn gitlab_parse_repo(item: &Value) -> AppResult<RemoteRepoSummary> {
    let full_name = item
        .get("path_with_namespace")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AppError::Config("GitLab project missing 'path_with_namespace'".into()))?;
    let name = item
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| full_name.rsplit('/').next().unwrap_or("").to_string());
    let clone_url = item
        .get("http_url_to_repo")
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AppError::Config("GitLab project missing 'http_url_to_repo'".into()))?;
    let ssh_url = item
        .get("ssh_url_to_repo")
        .and_then(Value::as_str)
        .map(str::to_string);
    let description = item
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // GitLab visibility: "public" | "internal" | "private". We treat anything
    // other than public as "private" for the badge — internal is more like a
    // company-wide repo and renders the same way (not world-readable).
    let visibility = item
        .get("visibility")
        .and_then(Value::as_str)
        .unwrap_or("public");
    let private = visibility != "public";
    let fork = item.get("forked_from_project").is_some();
    let archived = item
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let default_branch = item
        .get("default_branch")
        .and_then(Value::as_str)
        .map(str::to_string);
    let updated_at = item
        .get("last_activity_at")
        .or_else(|| item.get("updated_at"))
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(RemoteRepoSummary {
        name,
        full_name,
        clone_url,
        ssh_url,
        description,
        private,
        fork,
        archived,
        default_branch,
        updated_at,
    })
}

fn gitlab_parse_user(user: &Value) -> AppResult<ValidatedAccount> {
    let login = require_str(user, "username", "GitLab /user response missing 'username'")?;
    let name = user.get("name").and_then(Value::as_str).map(str::to_string);
    let email = user.get("email").and_then(Value::as_str).map(str::to_string);
    let avatar_url = user
        .get("avatar_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(ValidatedAccount {
        login,
        name,
        email,
        avatar_url,
        scopes: Vec::new(),
        available_emails: Vec::new(),
    })
}

/// GET `/api/v4/user/emails` → `[{email, confirmed_at}]`. `verified` is derived
/// from a non-null `confirmed_at`. Best-effort; caller `unwrap_or_default()`s.
fn gitlab_fetch_emails(
    host: &str,
    header: (&str, &str),
    insecure: bool,
) -> AppResult<Vec<ProviderEmail>> {
    let base = format!("https://{}/api/v4", host.trim_matches('/'));
    let (val, _scopes) = http_get_json(&format!("{base}/user/emails"), &[header], None, insecure)?;
    let arr = val
        .as_array()
        .ok_or_else(|| AppError::Config("GitLab /user/emails: expected array".into()))?;
    Ok(arr
        .iter()
        .filter_map(|e| {
            let email = e.get("email").and_then(Value::as_str)?.to_string();
            let verified = e.get("confirmed_at").map(|v| !v.is_null()).unwrap_or(false);
            Some(ProviderEmail {
                email,
                primary: false,
                verified,
                visibility: None,
                synthesized: false,
            })
        })
        .collect())
}

/// Enrich `account.available_emails` with the fetched + synthesized list.
fn gitlab_enrich_emails(
    account: &mut ValidatedAccount,
    user: &Value,
    host: &str,
    header: (&str, &str),
    insecure: bool,
) {
    let real = gitlab_fetch_emails(host, header, insecure).unwrap_or_default();
    let id = user.get("id").and_then(Value::as_u64);
    let synth = synthesize_noreply(&ProviderKind::GitLab, host, &account.login, id);
    account.available_emails = finalize_emails(real, account.email.as_deref(), synth);
}

// -- Gitea / Forgejo / Codeberg ---------------------------------------------

pub struct GiteaApi;

impl ProviderApi for GiteaApi {
    pr_methods!(
        provider_pr::gitea_list,
        provider_pr::gitea_get,
        provider_pr::gitea_current,
        provider_pr::gitea_create,
        "refs/pull/{}/head"
    );

    fn pr_checks(
        &self,
        host: &str,
        repo_path: &str,
        _number: u64,
        sha: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<PrChecks> {
        provider_pr::gitea_checks(host, repo_path, sha, auth, insecure)
    }

    fn validate_pat(&self, host: &str, token: &str, insecure: bool) -> AppResult<ValidatedAccount> {
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let auth = format!("token {token}");
        let (user, _scopes) = http_get_json(
            &format!("{base}/user"),
            &[("Authorization", &auth)],
            None,
            insecure,
        )?;
        let mut account = gitea_parse_user(&user)?;
        gitea_enrich_emails(&mut account, host, ("Authorization", &auth), insecure);
        Ok(account)
    }

    fn oauth_config(&self, host: &str) -> AppResult<OAuthConfig> {
        let is_codeberg = host.eq_ignore_ascii_case("codeberg.org");
        // Tier 1 (a personal-build entry) wins for ANY host, incl. codeberg.org.
        // Otherwise Codeberg ships a hardcoded public PKCE client_id of
        // Gitsktop's own, env-overridable. Any other Gitea/Forgejo host has no
        // default: it used to borrow git-credential-oauth's well-known client,
        // which put another project's name on the consent screen. A build-time
        // env var, a BYO app or a token covers those hosts.
        let default_client_id = crate::personal_defaults::client_id_for(host, &ProviderKind::Forgejo)
            .or_else(|| {
                if is_codeberg {
                    Some(
                        option_env!("GITSKTOP_CODEBERG_OAUTH_CLIENT_ID")
                            .unwrap_or("43961cc5-6ece-400d-8044-ff636b3abca0")
                            .to_string(),
                    )
                } else {
                    option_env!("GITSKTOP_FORGEJO_OAUTH_CLIENT_ID").map(str::to_string)
                }
            });
        // Gitea/Forgejo default to public PKCE (no secret), but an OAuth app
        // created as a "Confidential Client" needs one. Send a baked secret
        // when present; absent → None → PKCE, unchanged.
        let default_client_secret =
            crate::personal_defaults::client_secret_for(host, &ProviderKind::Forgejo).or_else(|| {
                if is_codeberg {
                    option_env!("GITSKTOP_CODEBERG_OAUTH_CLIENT_SECRET").map(str::to_string)
                } else {
                    option_env!("GITSKTOP_FORGEJO_OAUTH_CLIENT_SECRET").map(str::to_string)
                }
            });
        Ok(OAuthConfig {
            authorize_url: format!("https://{host}/login/oauth/authorize"),
            token_url: format!("https://{host}/login/oauth/access_token"),
            default_client_id,
            default_client_secret,
            // Forgejo/Gitea OAuth scopes are empty by default (user-equivalent).
            default_scopes: Vec::new(),
            fixed_redirect_port: None, // Honours loopback wildcard.
        })
    }

    fn exchange_oauth_code(
        &self,
        host: &str,
        code: &str,
        code_verifier: &str,
        redirect_uri: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        let url = format!("https://{host}/login/oauth/access_token");
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("code", code),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri),
            ("code_verifier", code_verifier),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }
        let resp = tls_config::agent_for(insecure)
            .post(&url)
            .set("Accept", "application/json")
            .set("User-Agent", USER_AGENT)
            .send_form(&form)
            .map_err(|e| AppError::Config(format!("Forgejo/Gitea token exchange failed: {e}")))?;
        parse_oauth_token_response(resp)
    }

    fn refresh_oauth_token(
        &self,
        host: &str,
        refresh_token: &str,
        client_id: &str,
        client_secret: Option<&str>,
        insecure: bool,
    ) -> AppResult<OAuthTokenResponse> {
        // Forgejo/Gitea (and Codeberg) rotate the refresh token — caller
        // persists the response's `refresh_token`. Same endpoint as exchange.
        let url = format!("https://{host}/login/oauth/access_token");
        let mut form: Vec<(&str, &str)> = vec![
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ];
        if let Some(secret) = client_secret {
            form.push(("client_secret", secret));
        }
        post_oauth_token_form(
            &url,
            &form,
            insecure,
            host,
            "Forgejo/Gitea token refresh failed",
        )
    }

    fn validate_oauth_token(
        &self,
        host: &str,
        access_token: &str,
        insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let bearer = format!("Bearer {access_token}");
        let (user, _scopes) = http_get_json(
            &format!("{base}/user"),
            &[("Authorization", &bearer)],
            None,
            insecure,
        )?;
        let mut account = gitea_parse_user(&user)?;
        gitea_enrich_emails(&mut account, host, ("Authorization", &bearer), insecure);
        Ok(account)
    }

    fn validate_user_pass(
        &self,
        host: &str,
        username: &str,
        password: &str,
        insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        use base64::Engine;
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let creds = base64::engine::general_purpose::STANDARD
            .encode(format!("{username}:{password}"));
        let auth = format!("Basic {creds}");
        let (user, _scopes) = http_get_json(
            &format!("{base}/user"),
            &[("Authorization", &auth)],
            None,
            insecure,
        )?;
        let mut account = gitea_parse_user(&user)?;
        gitea_enrich_emails(&mut account, host, ("Authorization", &auth), insecure);
        Ok(account)
    }

    fn list_user_repos(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<RemoteRepoSummary>> {
        use base64::Engine;
        let auth_header_value = match auth {
            AuthSecret::Token { value, is_oauth } => {
                if *is_oauth {
                    format!("Bearer {value}")
                } else {
                    format!("token {value}")
                }
            }
            AuthSecret::UserPass { username, password } => {
                let creds = base64::engine::general_purpose::STANDARD
                    .encode(format!("{username}:{password}"));
                format!("Basic {creds}")
            }
        };
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let mut out: Vec<RemoteRepoSummary> = Vec::new();
        let mut page: u32 = 1;
        while page <= 5 {
            // `/user/repos` returns repos the authenticated user can access
            // (including org repos via membership). Pagination uses Gitea's
            // `page` + `limit` params.
            let url = format!("{base}/user/repos?limit=50&page={page}");
            let (val, _scopes) = http_get_json(
                &url,
                &[("Authorization", auth_header_value.as_str())],
                None,
                insecure,
            )?;
            let arr = val
                .as_array()
                .ok_or_else(|| AppError::Config("Gitea /user/repos: expected array".into()))?;
            let n = arr.len();
            for item in arr {
                out.push(gitea_parse_repo(item)?);
            }
            if n < 50 {
                break;
            }
            page += 1;
        }
        Ok(out)
    }

    fn fetch_repo_meta(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let authz = gitea_auth_header(auth);
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let url = format!("{base}/repos/{repo_path}");
        let (val, _) = http_get_json(&url, &[("Authorization", authz.as_str())], None, insecure)?;
        gitea_parse_repo(&val)
    }

    fn fetch_branch_access(
        &self,
        host: &str,
        repo_path: &str,
        branch: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<BranchAccess> {
        let authz = gitea_auth_header(auth);
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let headers = [("Authorization", authz.as_str())];
        let (repo, _) = http_get_json(&format!("{base}/repos/{repo_path}"), &headers, None, insecure)?;
        let on_branch = http_get_json(
            &format!("{base}/repos/{repo_path}/branches/{}", urlencode(branch)),
            &headers,
            None,
            insecure,
        )
        .ok()
        .map(|(v, _)| v);
        Ok(parse_branch_access(&repo, on_branch.as_ref()))
    }

    fn fork_repository(
        &self,
        host: &str,
        repo_path: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let authz = gitea_auth_header(auth);
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let created = http_post_json(
            &format!("{base}/repos/{repo_path}/forks"),
            &[("Authorization", authz.as_str())],
            &serde_json::json!({}),
            insecure,
        )?;
        gitea_parse_repo(&created)
    }

    fn list_owner_options(
        &self,
        host: &str,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<Vec<OwnerOption>> {
        let authz = gitea_auth_header(auth);
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let (user, _) =
            http_get_json(&format!("{base}/user"), &[("Authorization", authz.as_str())], None, insecure)?;
        let login = require_str(&user, "login", "Gitea /user response missing 'login'")?;
        let mut out = vec![OwnerOption {
            login,
            kind: OwnerKind::User,
            avatar_url: user.get("avatar_url").and_then(Value::as_str).map(str::to_string),
        }];
        // Orgs are best-effort EXCEPT for auth failures — those must propagate
        // so the publish dialog can offer re-sign-in instead of silently
        // dropping the org list (would otherwise look like "you have no orgs").
        match http_get_json(
            &format!("{base}/user/orgs?limit=100"),
            &[("Authorization", authz.as_str())],
            None,
            insecure,
        ) {
            Ok((orgs, _)) => {
                if let Some(arr) = orgs.as_array() {
                    for org in arr {
                        // Gitea organizations carry their login under `username`
                        // (older) or `name` (newer); accept either.
                        let login = org
                            .get("username")
                            .or_else(|| org.get("name"))
                            .and_then(Value::as_str);
                        if let Some(login) = login {
                            out.push(OwnerOption {
                                login: login.to_string(),
                                kind: OwnerKind::Org,
                                avatar_url: org.get("avatar_url").and_then(Value::as_str).map(str::to_string),
                            });
                        }
                    }
                }
            }
            Err(e @ AppError::ApiAuth { .. }) | Err(e @ AppError::OAuthInvalidGrant { .. }) => {
                return Err(e);
            }
            Err(_) => {
                // Network / parse error — keep the user-only fallback so the
                // dialog still works for a personal-namespace publish.
            }
        }
        Ok(out)
    }

    fn create_repository(
        &self,
        host: &str,
        name: &str,
        description: Option<&str>,
        private: bool,
        owner: Option<&str>,
        auto_init: bool,
        auth: &AuthSecret,
        insecure: bool,
    ) -> AppResult<RemoteRepoSummary> {
        let authz = gitea_auth_header(auth);
        let base = format!("https://{}/api/v1", host.trim_matches('/'));
        let url = match owner {
            Some(org) => format!("{base}/orgs/{org}/repos"),
            None => format!("{base}/user/repos"),
        };
        let mut body = serde_json::json!({
            "name": name,
            "private": private,
            "auto_init": auto_init,
        });
        if let Some(desc) = description.filter(|d| !d.is_empty()) {
            body["description"] = Value::String(desc.to_string());
        }
        let created = http_post_json(&url, &[("Authorization", authz.as_str())], &body, insecure)?;
        gitea_parse_repo(&created)
    }
}

/// Gitea/Forgejo Authorization header value for the given secret: `Bearer` for
/// OAuth, `token` for a PAT, `Basic` for username+password.
pub(crate) fn gitea_auth_header(auth: &AuthSecret) -> String {
    use base64::Engine;
    match auth {
        AuthSecret::Token { value, is_oauth } => {
            if *is_oauth {
                format!("Bearer {value}")
            } else {
                format!("token {value}")
            }
        }
        AuthSecret::UserPass { username, password } => {
            let creds =
                base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
            format!("Basic {creds}")
        }
    }
}

fn gitea_parse_repo(item: &Value) -> AppResult<RemoteRepoSummary> {
    let full_name = require_str(item, "full_name", "Gitea repo missing 'full_name'")?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| full_name.rsplit('/').next().unwrap_or("").to_string());
    let clone_url = require_str(item, "clone_url", "Gitea repo missing 'clone_url'")?;
    let ssh_url = item
        .get("ssh_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    let description = item
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let private = item
        .get("private")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let fork = item.get("fork").and_then(Value::as_bool).unwrap_or(false);
    let archived = item
        .get("archived")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let default_branch = item
        .get("default_branch")
        .and_then(Value::as_str)
        .map(str::to_string);
    let updated_at = item
        .get("updated_at")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(RemoteRepoSummary {
        name,
        full_name,
        clone_url,
        ssh_url,
        description,
        private,
        fork,
        archived,
        default_branch,
        updated_at,
    })
}

fn gitea_parse_user(user: &Value) -> AppResult<ValidatedAccount> {
    let login = require_str(user, "login", "Gitea /user response missing 'login'")?;
    let name = user
        .get("full_name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let email = user
        .get("email")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let avatar_url = user
        .get("avatar_url")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok(ValidatedAccount {
        login,
        name,
        email,
        avatar_url,
        scopes: Vec::new(),
        available_emails: Vec::new(),
    })
}

/// GET `/api/v1/user/emails` → `[{email, primary, verified}]` (already the
/// shape we want). Best-effort; caller `unwrap_or_default()`s.
fn gitea_fetch_emails(
    host: &str,
    header: (&str, &str),
    insecure: bool,
) -> AppResult<Vec<ProviderEmail>> {
    let base = format!("https://{}/api/v1", host.trim_matches('/'));
    let (val, _scopes) = http_get_json(&format!("{base}/user/emails"), &[header], None, insecure)?;
    let arr = val
        .as_array()
        .ok_or_else(|| AppError::Config("Gitea /user/emails: expected array".into()))?;
    Ok(arr
        .iter()
        .filter_map(|e| {
            let email = e.get("email").and_then(Value::as_str)?.to_string();
            Some(ProviderEmail {
                email,
                primary: e.get("primary").and_then(Value::as_bool).unwrap_or(false),
                verified: e.get("verified").and_then(Value::as_bool).unwrap_or(false),
                visibility: None,
                synthesized: false,
            })
        })
        .collect())
}

fn gitea_enrich_emails(
    account: &mut ValidatedAccount,
    host: &str,
    header: (&str, &str),
    insecure: bool,
) {
    let real = gitea_fetch_emails(host, header, insecure).unwrap_or_default();
    // Gitea + Forgejo share an identical no-reply scheme, so the kind passed
    // here only selects that arm — Forgejo covers Codeberg, the common case.
    let synth = synthesize_noreply(&ProviderKind::Forgejo, host, &account.login, None);
    account.available_emails = finalize_emails(real, account.email.as_deref(), synth);
}

// -- Unsupported (Bitbucket / Generic) --------------------------------------

struct UnsupportedApi(&'static str);

impl ProviderApi for UnsupportedApi {
    fn validate_pat(
        &self,
        _host: &str,
        _token: &str,
        _insecure: bool,
    ) -> AppResult<ValidatedAccount> {
        Err(AppError::Config(format!(
            "{} PAT sign-in is not implemented yet.",
            self.0
        )))
    }
}

// -- Shared helpers ---------------------------------------------------------

/// Percent-encode a path segment for use in a URL (RFC 3986 unreserved chars
/// pass through; everything else — notably `/` in a nested GitLab group path —
/// becomes `%XX`). Small in-tree helper so we don't pull in a crate for one use.
pub(crate) fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn require_str(val: &Value, key: &str, err: &str) -> AppResult<String> {
    val.get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| AppError::Config(err.to_string()))
}

/// Construct the provider's no-reply commit address(es) from the user's
/// id/login. These are never returned by the emails API — they're synthesized.
/// GitHub's form is reliably correct on github.com; GitLab and Forgejo/Gitea
/// depend on instance config (the `users.noreply.<host>` / `noreply.<host>`
/// subdomain), so they're offered as best-effort and flagged `synthesized`.
fn synthesize_noreply(
    kind: &ProviderKind,
    host: &str,
    login: &str,
    user_id: Option<u64>,
) -> Vec<ProviderEmail> {
    let mk = |email: String| ProviderEmail {
        email,
        primary: false,
        // No-reply addresses are accepted for commits; don't badge them "unverified".
        verified: true,
        visibility: None,
        synthesized: true,
    };
    match kind {
        ProviderKind::GitHub => {
            // Only github.com has the well-known domain; GHES is instance-set.
            if !host.eq_ignore_ascii_case("github.com") {
                return Vec::new();
            }
            let mut v = Vec::new();
            if let Some(id) = user_id {
                v.push(mk(format!("{id}+{login}@users.noreply.github.com")));
            }
            v.push(mk(format!("{login}@users.noreply.github.com")));
            v
        }
        ProviderKind::GitLab => match user_id {
            Some(id) => vec![mk(format!("{id}-{login}@users.noreply.{host}"))],
            None => Vec::new(),
        },
        ProviderKind::Gitea | ProviderKind::Forgejo => {
            vec![mk(format!("{login}@noreply.{host}"))]
        }
        _ => Vec::new(),
    }
}

/// Assemble the picker list: ensure the account's primary email is present and
/// flagged `primary`, guarantee exactly one primary among the real addresses,
/// then append the synthesized no-reply addresses (skipping any already present).
fn finalize_emails(
    mut emails: Vec<ProviderEmail>,
    primary_email: Option<&str>,
    synthesized: Vec<ProviderEmail>,
) -> Vec<ProviderEmail> {
    if let Some(pe) = primary_email {
        if let Some(existing) = emails.iter_mut().find(|e| e.email.eq_ignore_ascii_case(pe)) {
            existing.primary = true;
        } else {
            emails.insert(
                0,
                ProviderEmail {
                    email: pe.to_string(),
                    primary: true,
                    verified: true,
                    visibility: None,
                    synthesized: false,
                },
            );
        }
    }
    if !emails.iter().any(|e| e.primary) {
        if let Some(first) = emails.iter_mut().find(|e| !e.synthesized) {
            first.primary = true;
        }
    }
    for e in synthesized {
        if !emails.iter().any(|x| x.email.eq_ignore_ascii_case(&e.email)) {
            emails.push(e);
        }
    }
    emails
}

/// Best-effort host extraction for `ApiAuth.host`. Every caller passes a
/// `https://{host}/...` URL, so slice between the scheme and the next `/`.
fn host_from_url(url: &str) -> Option<String> {
    let host = url.split("://").nth(1)?.split('/').next()?;
    (!host.is_empty()).then(|| host.to_string())
}

/// Whether `token` was minted by the GitHub OAuth app `client_id`.
///
/// `POST /applications/{client_id}/token`, authenticated as the app: GitHub
/// answers 200 for one of the app's own tokens and 404 for any other, including
/// another app's. It can't say which app that is, only that it isn't this one.
/// github.com only; GHES has no built-in app to ask about.
pub fn github_token_is_from_app(
    client_id: &str,
    client_secret: &str,
    token: &str,
) -> AppResult<bool> {
    use base64::Engine as _;
    let basic = base64::engine::general_purpose::STANDARD.encode(format!("{client_id}:{client_secret}"));
    let resp = tls_config::agent_for(false)
        .post(&format!("https://api.github.com/applications/{client_id}/token"))
        .set("User-Agent", USER_AGENT)
        .set("Accept", "application/vnd.github+json")
        .set("Authorization", &format!("Basic {basic}"))
        .send_json(serde_json::json!({ "access_token": token }));
    match resp {
        Ok(_) => Ok(true),
        Err(ureq::Error::Status(404, _)) => Ok(false),
        Err(ureq::Error::Status(status, _)) => Err(AppError::Config(format!(
            "GitHub answered {status} when asked which app a token belongs to."
        ))),
        Err(ureq::Error::Transport(t)) => Err(AppError::Config(format!(
            "Couldn't reach GitHub to check a token's app: {t}"
        ))),
    }
}

fn http_get_json(
    url: &str,
    headers: &[(&str, &str)],
    scopes_header: Option<&str>,
    insecure: bool,
) -> AppResult<(Value, Vec<String>)> {
    let agent = tls_config::agent_for(insecure);
    let mut req = agent.get(url).set("User-Agent", USER_AGENT);
    for (k, v) in headers {
        req = req.set(k, v);
    }

    match req.call() {
        Ok(resp) => {
            let scopes = scopes_header
                .and_then(|h| resp.header(h))
                .map(parse_scopes)
                .unwrap_or_default();
            let body: Value = resp
                .into_json()
                .map_err(|e| AppError::Config(format!("Provider returned invalid JSON: {e}")))?;
            Ok((body, scopes))
        }
        Err(ureq::Error::Status(401, _)) => Err(AppError::ApiAuth {
            raw: "Bad credentials — the token was rejected (401).".into(),
            host: host_from_url(url),
            hint: AuthHint::BadCredentials,
        }),
        Err(ureq::Error::Status(403, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            if body.to_ascii_lowercase().contains("rate limit") {
                Err(AppError::Config(
                    "Provider API rate limit exceeded. Try again in a few minutes.".into(),
                ))
            } else {
                Err(AppError::ApiAuth {
                    raw: format!(
                        "Forbidden (403). The token may be missing required scopes. {body}"
                    ),
                    host: host_from_url(url),
                    hint: AuthHint::InsufficientScope,
                })
            }
        }
        Err(ureq::Error::Status(404, _)) => Err(AppError::Config(
            "Endpoint not found (404). Check the host URL is correct and points at a supported forge.".into(),
        )),
        Err(ureq::Error::Status(status, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            Err(AppError::Config(format!(
                "Unexpected HTTP {status} from provider: {body}"
            )))
        }
        Err(ureq::Error::Transport(t)) => {
            Err(AppError::Config(format!("Network error: {t}")))
        }
    }
}

/// POST a JSON body and return the parsed JSON response. Mirrors
/// `http_get_json`'s status-code → friendly-error mapping, with one extra arm:
/// GitHub/Gitea answer **422** when a repo with that name already exists, and
/// GitLab uses **400** with a `name has already been taken` message — both are
/// mapped to a clear "already exists" error so the dialog can surface it.
fn http_post_json(
    url: &str,
    headers: &[(&str, &str)],
    body: &Value,
    insecure: bool,
) -> AppResult<Value> {
    let agent = tls_config::agent_for(insecure);
    let mut req = agent
        .post(url)
        .set("User-Agent", USER_AGENT)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json");
    for (k, v) in headers {
        req = req.set(k, v);
    }

    match req.send_json(body.clone()) {
        Ok(resp) => resp
            .into_json()
            .map_err(|e| AppError::Config(format!("Provider returned invalid JSON: {e}"))),
        Err(ureq::Error::Status(400, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            if body.to_ascii_lowercase().contains("already been taken")
                || body.to_ascii_lowercase().contains("already exists")
            {
                Err(AppError::Config(
                    "A repository with that name already exists in the chosen namespace.".into(),
                ))
            } else {
                Err(AppError::Config(format!("Provider rejected the request (400): {body}")))
            }
        }
        Err(ureq::Error::Status(401, _)) => Err(AppError::ApiAuth {
            raw: "Bad credentials — the token was rejected (401).".into(),
            host: host_from_url(url),
            hint: AuthHint::BadCredentials,
        }),
        Err(ureq::Error::Status(403, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            Err(AppError::ApiAuth {
                raw: format!(
                    "Forbidden (403). The token may be missing the scope needed to create repositories. {body}"
                ),
                host: host_from_url(url),
                hint: AuthHint::InsufficientScope,
            })
        }
        Err(ureq::Error::Status(404, _)) => Err(AppError::Config(
            "Endpoint not found (404). Check the host URL and that the owner exists.".into(),
        )),
        Err(ureq::Error::Status(422, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            if body.to_ascii_lowercase().contains("already exists")
                || body.to_ascii_lowercase().contains("name already")
            {
                Err(AppError::Config(
                    "A repository with that name already exists in the chosen namespace.".into(),
                ))
            } else {
                Err(AppError::Config(format!(
                    "Provider rejected the repository details (422): {body}"
                )))
            }
        }
        Err(ureq::Error::Status(status, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            Err(AppError::Config(format!(
                "Unexpected HTTP {status} from provider: {body}"
            )))
        }
        Err(ureq::Error::Transport(t)) => Err(AppError::Config(format!("Network error: {t}"))),
    }
}

fn parse_scopes(header: &str) -> Vec<String> {
    header
        .split(',')
        .map(|p| p.trim().to_string())
        .filter(|p| !p.is_empty())
        .collect()
}

/// `true` for OAuth error codes that mean the grant is dead and the user must
/// re-authenticate (RFC 6749 §5.2) — as opposed to transient/server failures.
fn is_invalid_grant(err_code: &str) -> bool {
    matches!(err_code, "invalid_grant" | "invalid_token")
}

/// POST an OAuth **refresh** form and parse the response, distinguishing a dead
/// refresh grant — which only re-auth can fix — from transient/network
/// failures, which are safe to retry and stay `AppError::Config`. `label`
/// prefixes the error for the audit log (e.g. "Forgejo/Gitea token refresh
/// failed").
///
/// Both callers are `refresh_oauth_token` (GitLab + Gitea/Forgejo), so the
/// dead-grant classification here is refresh-scoped: besides the RFC 6749
/// `invalid_grant`/`invalid_token`, Forgejo signals a used/expired refresh
/// token with `unauthorized_client` ("token was already used" after another
/// machine rotated the shared grant counter, or "unable to parse refresh
/// token" when the ~30-day refresh token expired). We treat that as a dead
/// grant too, so the multi-machine case routes to a clean re-sign-in instead of
/// silently retrying a dead token. The code-exchange path uses
/// `parse_oauth_token_response` directly and is unaffected, so `unauthorized_
/// client` during initial auth is NOT misread as a dead grant.
fn post_oauth_token_form(
    url: &str,
    form: &[(&str, &str)],
    insecure: bool,
    host: &str,
    label: &str,
) -> AppResult<OAuthTokenResponse> {
    match tls_config::agent_for(insecure)
        .post(url)
        .set("Accept", "application/json")
        .set("User-Agent", USER_AGENT)
        .send_form(form)
    {
        Ok(resp) => parse_oauth_token_response(resp),
        Err(ureq::Error::Status(status, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            let err_code = serde_json::from_str::<Value>(&body)
                .ok()
                .as_ref()
                .and_then(|v| v.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string);
            // `unauthorized_client` is refresh-scoped here (see fn doc) — a dead
            // refresh token, so re-auth is the fix.
            let dead_grant = err_code
                .as_deref()
                .is_some_and(|c| is_invalid_grant(c) || c == "unauthorized_client");
            if dead_grant {
                return Err(AppError::OAuthInvalidGrant {
                    raw: format!("{label}: {status} {}", err_code.unwrap_or_default()),
                    host: Some(host.to_string()),
                });
            }
            Err(AppError::Config(format!(
                "{label}: status code {status}: {body}"
            )))
        }
        Err(ureq::Error::Transport(t)) => {
            Err(AppError::Config(format!("{label}: network error: {t}")))
        }
    }
}

fn parse_oauth_token_response(resp: ureq::Response) -> AppResult<OAuthTokenResponse> {
    let body: Value = resp
        .into_json()
        .map_err(|e| AppError::Config(format!("OAuth token endpoint returned invalid JSON: {e}")))?;
    if let Some(err) = body.get("error").and_then(Value::as_str) {
        let desc = body
            .get("error_description")
            .and_then(Value::as_str)
            .unwrap_or("");
        // Some providers answer a dead refresh grant with HTTP 200 + an error
        // body; surface it as re-auth-needed too (host unknown here — the
        // frontend falls back to the active identity's host).
        if is_invalid_grant(err) {
            return Err(AppError::OAuthInvalidGrant {
                raw: format!("OAuth token exchange rejected: {err} — {desc}"),
                host: None,
            });
        }
        return Err(AppError::Config(format!(
            "OAuth token exchange rejected: {err} — {desc}"
        )));
    }
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Config("OAuth token response missing access_token".into()))?
        .to_string();
    let refresh_token = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string);
    let expires_in = body.get("expires_in").and_then(Value::as_u64);
    let scope = body
        .get("scope")
        .and_then(Value::as_str)
        .map(str::to_string);
    let token_type = body
        .get("token_type")
        .and_then(Value::as_str)
        .unwrap_or("bearer")
        .to_string();
    Ok(OAuthTokenResponse {
        access_token,
        refresh_token,
        expires_in,
        scope,
        token_type,
    })
}

#[cfg(test)]
mod branch_access_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn github_style_answers_read_from_repo_and_branch() {
        let repo = json!({"permissions": {"push": false, "pull": true}});
        let branch = json!({"protected": true});
        assert_eq!(
            parse_branch_access(&repo, Some(&branch)),
            BranchAccess { can_push: Some(false), protected: Some(true) }
        );
    }

    #[test]
    fn gitea_user_can_push_outranks_the_repository_permission() {
        let repo = json!({"permissions": {"push": true}});
        let branch = json!({"protected": true, "user_can_push": false});
        assert_eq!(parse_branch_access(&repo, Some(&branch)).can_push, Some(false));
    }

    #[test]
    fn an_unpublished_branch_keeps_the_repository_answer_and_silence_stays_unknown() {
        let repo = json!({"permissions": {"push": true}});
        assert_eq!(
            parse_branch_access(&repo, None),
            BranchAccess { can_push: Some(true), protected: None }
        );
        assert_eq!(parse_branch_access(&json!({}), None), BranchAccess::default());
    }

    #[test]
    fn gitlab_uses_the_higher_of_project_and_group_access() {
        let reporter = json!({"permissions": {"project_access": {"access_level": 20}, "group_access": null}});
        assert_eq!(parse_gitlab_branch_access(&reporter, None).can_push, Some(false));
        let via_group = json!({"permissions": {"project_access": null, "group_access": {"access_level": 40}}});
        assert_eq!(parse_gitlab_branch_access(&via_group, None).can_push, Some(true));
        let branch = json!({"protected": true, "can_push": false});
        assert_eq!(
            parse_gitlab_branch_access(&via_group, Some(&branch)),
            BranchAccess { can_push: Some(false), protected: Some(true) }
        );
    }
}

#[cfg(test)]
mod borrowed_client_tests {
    use super::*;

    // git-credential-oauth's public apps. Signing in through them put another
    // project's name on the consent screen and gave tokens an org may not have
    // approved, so no build may fall back to them.
    const BORROWED: [&str; 2] = ["b895675a4e2cf54d5c6c", "a4792ccc-144e-407e-86c9-5e7d8d9c3269"];

    #[test]
    fn no_default_is_a_borrowed_client() {
        for (kind, host) in [
            (ProviderKind::GitHub, "github.com"),
            (ProviderKind::Forgejo, "forgejo.example"),
            (ProviderKind::Gitea, "gitea.example"),
        ] {
            let c = for_kind(&kind).oauth_config(host).unwrap();
            if let Some(id) = &c.default_client_id {
                assert!(!BORROWED.contains(&id.as_str()), "{host} defaults to {id}");
            }
        }
    }

    #[test]
    fn github_has_both_halves_or_neither() {
        let c = for_kind(&ProviderKind::GitHub).oauth_config("github.com").unwrap();
        assert_eq!(c.default_client_id.is_some(), c.default_client_secret.is_some());
    }
}
