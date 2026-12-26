use crate::error::{AppError, AppResult};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use uuid::Uuid;

pub const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    pub schema_version: u32,
    pub workspaces: Vec<Workspace>,
    pub identities: Vec<Identity>,
    pub provider_profiles: Vec<ProviderProfile>,
    pub preferences: Preferences,
    #[serde(default)]
    pub active_workspace_id: Option<Uuid>,
    #[serde(default)]
    pub oauth_overrides: HashMap<String, OAuthAppOverride>,
    /// Hosts where Gitsktop should skip TLS verification (both for its own
    /// HTTP calls via `ureq` and for spawned `git` ops via
    /// `-c http.sslVerify=false`). Opt-in only; managed by Preferences →
    /// Accounts → Trusted hosts. Lowercased.
    #[serde(default)]
    pub tls_insecure_hosts: Vec<String>,
    /// Last destination folder used by "Export changed files" in History.
    /// Pre-fills the dialog on next open.
    #[serde(default)]
    pub last_export_target_dir: Option<PathBuf>,
    /// Most recently opened first. Separate from the workspaces' own lists, so
    /// opening a repository can never reorder what the user arranged.
    #[serde(default)]
    pub recent_repos: Vec<RecentRepo>,
    /// Repositories whose hooks the user allowed, each for one fingerprint of
    /// them. Keyed by path rather than living on `WorkspaceRepo`, because one
    /// checkout can sit in several workspaces and runs the same hooks in all.
    #[serde(default)]
    pub hook_allows: Vec<crate::exec_policy::HookAllow>,
    /// Set when the file on disk was written by a *newer* Gitsktop than this
    /// one. Never serialized — it describes this run, not the config.
    ///
    /// The danger a `schema_version` protects against is not reading a newer
    /// file; serde already ignores fields it does not know. It is *writing*
    /// one back, because the round trip silently drops every field the older
    /// binary has never heard of. So the newer config still loads and the user
    /// still sees their workspaces; `save` is what refuses.
    #[serde(skip)]
    pub read_only: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            workspaces: Vec::new(),
            identities: Vec::new(),
            provider_profiles: ProviderProfile::built_in(),
            preferences: Preferences::default(),
            active_workspace_id: None,
            oauth_overrides: HashMap::new(),
            tls_insecure_hosts: Vec::new(),
            last_export_target_dir: None,
            recent_repos: Vec::new(),
            hook_allows: Vec::new(),
            read_only: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: Uuid,
    pub name: String,
    pub color: String,
    /// Optional image for the workspace avatar — stored as a base64
    /// `data:image/<kind>;base64,<...>` URL so it lives entirely in
    /// `config.json` with no second on-disk location to keep in sync.
    /// When set, the color still shows through transparent pixels.
    #[serde(default)]
    pub logo: Option<String>,
    pub default_identity_id: Option<Uuid>,
    pub repositories: Vec<WorkspaceRepo>,
    #[serde(default)]
    pub settings: WorkspaceSettings,
    pub created_at: DateTime<Utc>,
    /// This workspace's folder on disk, relative to the repos base directory
    /// (`repos_base_dir`, else `default_repos_dir`). New clones and inits for
    /// the workspace default into it, and "Move into workspace folder" moves
    /// checkouts there.
    ///
    /// Stored, not derived from `name`: renaming a workspace must never
    /// re-point where its repositories live, and nothing about a rename or a
    /// delete touches the folder. It is a *home*, not a mirror — a repository
    /// can belong to several workspaces but sits in exactly one place, so
    /// membership elsewhere is never a reason to move it. `None` keeps the
    /// flat layout every workspace had before this existed.
    #[serde(default)]
    pub folder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceRepo {
    pub path: PathBuf,
    pub identity_override_id: Option<Uuid>,
    #[serde(default)]
    pub remote_identity_overrides: HashMap<String, Uuid>,
    #[serde(default)]
    pub settings: RepoSettings,
    /// Paths (relative to the repo root) the user has chosen to hide from the
    /// Changes view and never include in a Gitsktop-driven commit. Distinct from
    /// `.gitignore` — these are private to this user/install and tracked in
    /// `~/.config/gitsktop/config.json` only.
    #[serde(default)]
    pub excluded_paths: Vec<String>,
    /// Display-only alias for list rows and filtering. Per workspace-entry
    /// on purpose: the same path can live in two workspaces under
    /// different names ("day-job fork" vs "upstream"). Never touches git.
    #[serde(default)]
    pub display_alias: Option<String>,
    /// Float this repo to the top of the workspace's list. Per
    /// workspace-entry for the same reason as `display_alias`: a repo can
    /// be the one you live in for the day job and an also-ran in another
    /// workspace.
    #[serde(default)]
    pub pinned: bool,
    /// Editor for this checkout, overriding `Preferences::external_editor`.
    /// A command line that gets executed, which is why it sits here and not on
    /// `RepoSettings`: `layout.rs` copies `settings` through export and import,
    /// and a layout file may come from anywhere. Only
    /// `set_repo_external_editor` writes it. `None` inherits.
    #[serde(default)]
    pub external_editor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RepoSettings {
    #[serde(default)]
    pub autostash_on_pull: bool,
    #[serde(default)]
    pub prune_on_fetch: bool,
    #[serde(default = "default_true")]
    pub fetch_tags: bool,
    #[serde(default)]
    pub default_upstream_branch: Option<String>,
    /// This repository's default branch, when the remote's answer isn't the one
    /// the user wants. A name and not a command, so unlike the editor it's fine
    /// for this to travel through a layout file. Wins over the remote's HEAD.
    #[serde(default)]
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceSettings {
    #[serde(default = "default_true")]
    pub confirm_force_push: bool,
    #[serde(default = "default_true")]
    pub confirm_history_rewrite: bool,
    #[serde(default)]
    pub default_commit_template: Option<String>,
    /// Shape for new branch names in this workspace, e.g.
    /// `feature/{user}/{name}`. `None` (and empty) means names are used
    /// exactly as typed.
    ///
    /// A template rather than a script on purpose: running user-supplied code
    /// to produce a branch name is a real execution surface needing a sandbox
    /// and an error UI, for a feature whose actual use is "prefix everything
    /// with `feature/alice/`". Expansion lives in `src/utils/branchTemplate.ts`
    /// — the backend only stores the string, since the placeholders resolve
    /// against UI state (the typed name, the workspace's identity, today).
    #[serde(default)]
    pub branch_name_template: Option<String>,
    /// Add a `Signed-off-by:` trailer for the committing identity to every commit
    /// made in this workspace. Composed in `src/utils/commitMessage.ts`.
    #[serde(default)]
    pub sign_off: bool,
}

impl Default for WorkspaceSettings {
    fn default() -> Self {
        Self {
            confirm_force_push: true,
            confirm_history_rewrite: true,
            default_commit_template: None,
            branch_name_template: None,
            sign_off: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Identity {
    pub id: Uuid,
    pub display_name: String,
    pub email: String,
    pub auth: AuthMethod,
    #[serde(default)]
    pub signing_key: Option<String>,
    #[serde(default)]
    pub sign_commits: bool,
    #[serde(default)]
    pub signing_format: SigningFormat,
    #[serde(default)]
    pub display_avatar_url: Option<String>,
    /// Set when this identity's OAuth refresh grant was rejected server-side
    /// (`invalid_grant`) — the refresh token is dead and only re-sign-in can
    /// recover it. While `true`, `token_refresh` skips refresh attempts (no
    /// thrash) and the UI surfaces a one-click re-sign-in. A successful
    /// re-sign-in / refresh clears it.
    #[serde(default)]
    pub needs_reauth: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SigningFormat {
    #[default]
    Openpgp,
    Ssh,
    X509,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthMethod {
    Token {
        keychain_key: String,
        username_hint: Option<String>,
        // Below are #[serde(default)] so old configs (PATs created before the
        // OAuth chunk) keep deserializing. `host` is empty for those — UI
        // surfaces them under any provider with a "needs host" hint.
        #[serde(default)]
        host: String,
        #[serde(default)]
        provider_kind: Option<ProviderKind>,
        #[serde(default)]
        refresh_keychain_key: Option<String>,
        #[serde(default)]
        expires_at: Option<DateTime<Utc>>,
        #[serde(default)]
        scopes: Vec<String>,
        #[serde(default)]
        issuer: TokenIssuer,
        /// The OAuth app that minted this token. Public, unlike its secret. An org
        /// approves apps one at a time, so a re-sign-in through a different app
        /// can lose access. `None` for PATs and tokens from before this field.
        #[serde(default)]
        oauth_client_id: Option<String>,
        /// Checked against this build's own GitHub app and it isn't one of its
        /// tokens. Set only for tokens with no recorded `oauth_client_id`, from
        /// before that was recorded: GitHub says whether a token is an app's own,
        /// not which app minted a stranger's, so this is all that can be known.
        #[serde(default)]
        oauth_app_foreign: bool,
    },
    SshKey {
        public_key_path: PathBuf,
        private_key_path: PathBuf,
        passphrase_keychain_key: Option<String>,
    },
    UserPass {
        username: String,
        password_keychain_key: String,
        #[serde(default)]
        host: String,
        #[serde(default)]
        provider_kind: Option<ProviderKind>,
    },
    None,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TokenIssuer {
    #[default]
    Pat,
    OauthPkce,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthAppOverride {
    pub client_id: String,
    #[serde(default)]
    pub client_secret_keychain_key: Option<String>,
    #[serde(default)]
    pub scopes: Option<Vec<String>>,
    #[serde(default)]
    pub auth_url: Option<String>,
    #[serde(default)]
    pub token_url: Option<String>,
    pub provider_kind: ProviderKind,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderProfile {
    pub name: String,
    pub hosts: Vec<String>,
    pub kind: ProviderKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    #[serde(rename = "github", alias = "git_hub")]
    GitHub,
    #[serde(rename = "gitlab", alias = "git_lab")]
    GitLab,
    Gitea,
    Forgejo,
    Bitbucket,
    Generic,
}

impl Config {
    /// Look up a provider profile by host. Case-insensitive exact match.
    /// Searches user-defined `provider_profiles` first, then built-ins —
    /// the user list typically *is* the built-ins (cloned at first launch),
    /// so this is a single pass. Returns the profile and its kind.
    pub fn match_host_to_provider(&self, host: &str) -> Option<(&ProviderProfile, ProviderKind)> {
        let h = host.to_ascii_lowercase();
        self.provider_profiles
            .iter()
            .find(|p| p.hosts.iter().any(|hh| hh.eq_ignore_ascii_case(&h)))
            .map(|p| (p, p.kind.clone()))
    }
}

/// Resolve a host to its ProviderKind. Generic if unrecognised.
///
/// Lookup order: a registered `ProviderProfile` first, then two softer
/// signals that mean "we already know this host does more than generic auth":
/// a BYO OAuth app the user added for it, then any signed-in identity that
/// recorded a kind (e.g. an OAuth sign-in to a self-hosted Forgejo). Without
/// these fallbacks a custom host like a private Forgejo resolves to Generic —
/// even when the user has a working OAuth app + identity for it — and the
/// auth-recovery UI wrongly offers PAT only.
pub fn provider_kind_for_host(cfg: &Config, host: &str) -> ProviderKind {
    if let Some((_, k)) = cfg.match_host_to_provider(host) {
        return k;
    }
    let h = host.to_ascii_lowercase();
    if let Some(ovr) = cfg.oauth_overrides.get(&h) {
        return ovr.provider_kind.clone();
    }
    for id in &cfg.identities {
        if let AuthMethod::Token {
            host: ih,
            provider_kind: Some(pk),
            ..
        } = &id.auth
        {
            if !ih.is_empty() && ih.eq_ignore_ascii_case(&h) {
                return pk.clone();
            }
        }
    }
    ProviderKind::Generic
}

/// Outcome of `upsert_identity_for_signin`. `Refreshed.stale_refresh_slot`
/// is `Some` when the old auth carried a refresh-token slot AND the new
/// auth does not — caller deletes that orphaned slot post-save (best-effort).
#[derive(Debug, Clone)]
pub enum UpsertOutcome {
    Inserted,
    Refreshed { stale_refresh_slot: Option<String> },
}

/// Look up an existing identity that matches `(host, provider_kind, login)`.
/// Matches `Token` rows by `username_hint` and `UserPass` rows by `username`,
/// both case-insensitive alongside host. Returns the identity UUID so the
/// caller can derive keyring slot names from it before building the
/// `Identity` it will hand to `upsert_identity_for_signin`. Legacy `Token`
/// rows with `username_hint: None` are intentionally NOT matched — the
/// false-positive risk (collapsing distinct accounts) outweighs the legacy
/// heal.
pub fn find_existing_signin_target(
    cfg: &Config,
    host: &str,
    provider_kind: &ProviderKind,
    login: &str,
) -> Option<Uuid> {
    cfg.identities.iter().find_map(|i| match &i.auth {
        AuthMethod::Token {
            host: h,
            provider_kind: pk,
            username_hint: Some(u),
            ..
        } if h.eq_ignore_ascii_case(host)
            && pk.as_ref() == Some(provider_kind)
            && u.eq_ignore_ascii_case(login) =>
        {
            Some(i.id)
        }
        AuthMethod::UserPass {
            host: h,
            provider_kind: pk,
            username: u,
            ..
        } if h.eq_ignore_ascii_case(host)
            && pk.as_ref() == Some(provider_kind)
            && u.eq_ignore_ascii_case(login) =>
        {
            Some(i.id)
        }
        _ => None,
    })
}

/// Re-sign-in dedup. If `(host, provider_kind, login)` matches an existing
/// `Token`/`UserPass` identity (same match rule as `find_existing_signin_target`),
/// rewrite that row's `auth` + `display_avatar_url` in place — preserving
/// `id`, `display_name`, `email`, `signing_key`, `sign_commits`. Otherwise
/// push `incoming`. Returns the persisted `Uuid` and the outcome.
///
/// Caller MUST have already built `incoming.auth`'s keychain-key fields
/// against the id returned by `find_existing_signin_target` (or a fresh
/// UUID when None). The two-step dance lets the caller write the keyring
/// slot at the final id before this call commits, so on `Refreshed` the
/// slot rotates in place rather than orphaning the previous one.
pub fn upsert_identity_for_signin(
    cfg: &mut Config,
    host: &str,
    provider_kind: &ProviderKind,
    login: &str,
    incoming: Identity,
) -> (Uuid, UpsertOutcome) {
    let match_id = find_existing_signin_target(cfg, host, provider_kind, login);
    if let Some(target_id) = match_id {
        let idx = cfg
            .identities
            .iter()
            .position(|i| i.id == target_id)
            .expect("find_existing_signin_target returned an id not present in cfg.identities");
        let stale_refresh_slot = match (&cfg.identities[idx].auth, &incoming.auth) {
            (
                AuthMethod::Token {
                    refresh_keychain_key: Some(old),
                    ..
                },
                AuthMethod::Token {
                    refresh_keychain_key: None,
                    ..
                },
            ) => Some(old.clone()),
            _ => None,
        };
        let existing = &mut cfg.identities[idx];
        existing.auth = incoming.auth;
        existing.display_avatar_url = incoming.display_avatar_url;
        // A successful sign-in mints a fresh token + refresh grant, so any
        // prior dead-grant flag is now stale — clear it.
        existing.needs_reauth = false;
        (
            existing.id,
            UpsertOutcome::Refreshed { stale_refresh_slot },
        )
    } else {
        let final_id = incoming.id;
        cfg.identities.push(incoming);
        (final_id, UpsertOutcome::Inserted)
    }
}

impl ProviderProfile {
    pub fn built_in() -> Vec<Self> {
        let mut profiles = vec![
            Self {
                name: "GitHub".into(),
                hosts: vec!["github.com".into()],
                kind: ProviderKind::GitHub,
            },
            Self {
                name: "GitLab".into(),
                hosts: vec!["gitlab.com".into()],
                kind: ProviderKind::GitLab,
            },
            Self {
                name: "Codeberg".into(),
                hosts: vec!["codeberg.org".into()],
                kind: ProviderKind::Forgejo,
            },
        ];
        // Append any personal-build bake-ins from personal-build.toml.
        // Empty in --no-default-features builds (build.rs emits no entries).
        for entry in crate::personal_defaults::entries() {
            let display_name = entry
                .name
                .map(|s| s.to_string())
                .or_else(|| entry.hosts.first().map(|h| h.to_string()))
                .unwrap_or_default();
            profiles.push(Self {
                name: display_name,
                hosts: entry.hosts.iter().map(|h| (*h).to_string()).collect(),
                kind: entry.kind.clone(),
            });
        }
        profiles
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preferences {
    #[serde(default)]
    pub theme: Theme,
    #[serde(default)]
    pub external_editor: Option<String>,
    /// Command used to launch a terminal in a repo's working directory
    /// (the "Open in shell" repo right-click). Empty / None means the
    /// menu item is greyed and points the user at Preferences.
    #[serde(default)]
    pub shell: Option<String>,
    /// Set once the first-launch auto-pick for `external_editor` / `shell`
    /// has run. Without it we cannot tell "never configured" from "the user
    /// deliberately chose None", and every launch would re-seed over their
    /// choice. Old configs deserialize this as `false` and get seeded once.
    #[serde(default)]
    pub tools_seeded: bool,
    #[serde(default)]
    pub diff_tool: Option<String>,
    #[serde(default)]
    pub hint_mode: bool,
    /// Give commit hooks `$SHELL`'s login environment. Off by default because it
    /// runs the user's profile.
    #[serde(default)]
    pub hooks_use_login_shell_env: bool,
    /// Whether repositories' git hooks run: never, once allowed per repository
    /// (until they change), or always. See `exec_policy`.
    #[serde(default)]
    pub run_git_hooks: crate::exec_policy::HookMode,
    /// Show the "you have changes in progress" warning before undoing the
    /// tip commit when the working tree is dirty. Defaults to true so the
    /// safety prompt fires until the user opts out.
    #[serde(default = "default_true")]
    pub confirm_undo_commit: bool,
    /// Show the discard-changes confirmation dialog before discarding a file.
    /// Discarded files move to the OS Trash (recoverable), but the prompt
    /// still fires by default until the user opts out via "Do not show this
    /// message again".
    #[serde(default = "default_true")]
    pub confirm_discard_changes: bool,
    /// Confirm before force-pushing (rewrites the remote branch). Fires by
    /// default; power users who force-push routinely can opt out. (Distinct
    /// from the dormant per-workspace `WorkspaceSettings::confirm_force_push`
    /// — this global pref is the one the force-push flow actually reads.)
    #[serde(default = "default_true")]
    pub confirm_force_push: bool,
    /// Confirm before checking out a commit into a detached HEAD.
    #[serde(default = "default_true")]
    pub confirm_checkout_commit: bool,
    /// Confirm before dropping a stash entry (irreversible — no Trash for
    /// stashes, git deletes the ref).
    #[serde(default = "default_true")]
    pub confirm_discard_stash: bool,
    /// Parent directory used as the default when creating or cloning new
    /// repositories. `None` means "use the OS-derived suggestion at read
    /// time" — see `default_repos_dir`. Existing repos are never moved or
    /// re-rooted; this only affects the pre-fill in Clone/New dialogs.
    #[serde(default)]
    pub repos_base_dir: Option<PathBuf>,
    /// When true, the frontend blurs email addresses in every visible
    /// surface (commits, identities, accounts pane, etc.) until the user
    /// hovers them. Useful for screenshots, screen-shares, and
    /// pair-programming sessions. The blur is a CSS filter only —
    /// nothing about how identities resolve or how commits are signed
    /// changes.
    #[serde(default)]
    pub blur_emails: bool,
    /// Phase 3 of the credential-store UX: where Gitsktop persists
    /// secrets (PAT/OAuth tokens, OAuth refresh tokens, UserPass passwords,
    /// BYO OAuth app client_secrets). System keyring is the default and
    /// best on a graphical session with an unlocked Login keyring.
    /// App-encrypted file is the GitKraken-style fallback for headless,
    /// Crostini, or KDE-no-KWallet setups — file lives at
    /// `~/.config/gitsktop/credentials.enc`, AES-256-GCM with a
    /// machine-bound key. In-memory loses every secret on restart;
    /// useful for ephemeral / public-machine sessions only.
    #[serde(default)]
    pub credential_backend: CredentialBackend,
    /// True once the user has been through (or skipped) the first-run wizard.
    /// Gates the onboarding flow so it only ever appears on a fresh install.
    #[serde(default)]
    pub onboarded: bool,
    /// The account PublishDialog pre-selects. `None` (default) keeps the
    /// buildAccountTabs order (GitHub first); a stale UUID (identity deleted)
    /// silently falls through to that order too.
    #[serde(default)]
    pub default_publish_identity_id: Option<Uuid>,
    /// What happens when the user switches branches with uncommitted
    /// changes: ask each time (default), always bring the changes to the
    /// target branch, or always leave them stashed on the source branch.
    #[serde(default)]
    pub branch_switch_dirty_strategy: BranchSwitchDirtyStrategy,
    /// Render diffs with `-w` (whitespace-only changes hidden). While on,
    /// hunk-level staging is hidden — the on-screen hunk indices wouldn't
    /// match the plain diff the staging commands re-fetch.
    #[serde(default)]
    pub hide_whitespace_in_diffs: bool,
    /// Show diffs side by side rather than unified.
    #[serde(default)]
    pub diff_split_view: bool,
    /// CSS `tab-size` for diff text. Git conventionally renders tabs at 8,
    /// but 4 reads better in the narrow diff pane.
    #[serde(default = "default_tab_size")]
    pub diff_tab_size: u32,
    /// Wrap long diff lines. On by default, because the diff viewer has
    /// always wrapped and turning that off for everyone is not this
    /// setting's job. Off gives the conventional diff behaviour: long lines
    /// run off to the side inside a horizontal scroller, and columns stay
    /// aligned across rows.
    #[serde(default = "default_true")]
    pub diff_wrap_lines: bool,
    /// Order of the branch picker's list when no filter is typed.
    #[serde(default)]
    pub branch_sort: BranchSort,
    /// Draw the commit-graph gutter in the history list. Off by default:
    /// the gutter is only interesting on a branchy history, and on a linear
    /// one it is a column of dots that costs horizontal space the commit
    /// message wants more.
    #[serde(default)]
    pub commit_graph: bool,
    /// Show each sidebar repository's branch, divergence and dirty state.
    /// On by default: it is the reason to look at the list rather than at one
    /// repository. Escapable because the cost scales with the number of
    /// repositories in the workspace — one `git status` each — and a
    /// workspace full of large repositories on a network mount is a case
    /// where the user should be able to say no.
    #[serde(default = "default_true")]
    pub sidebar_repo_status: bool,
    /// Render a `feat(scope):` prefix in the history as a coloured badge
    /// instead of leaving it inline. On by default: a non-conventional
    /// message parses to nothing and renders exactly as before, so there is
    /// no cost to repos that don't use the convention.
    #[serde(default = "default_true")]
    pub conventional_commit_badges: bool,
    /// Colour diff text by language. Parsing runs in a worker and plain text
    /// always renders first, so this is taste rather than a performance need.
    #[serde(default = "default_true")]
    pub diff_syntax_highlighting: bool,
    /// Font family for diff text. `None` follows the app's own monospace
    /// stack. Free text rather than an enum: the set of installed fonts is
    /// the user's business, and the picker only suggests.
    #[serde(default)]
    pub diff_font_family: Option<String>,
    /// Font size for diff text, in px.
    #[serde(default = "default_diff_font_size")]
    pub diff_font_size: u32,
    /// Initial branch name pre-filled in NewRepositoryDialog. `None` means
    /// "main". Gitsktop-only — never writes git's global
    /// `init.defaultBranch` (the no-implicit-gitconfig rule).
    #[serde(default)]
    pub default_branch_name: Option<String>,
    /// Webview zoom, 1.0 being 100%. Applied from the frontend.
    #[serde(default = "default_zoom")]
    pub zoom_level: f64,
    /// Desktop notifications. Opt-in: an app shouldn't start talking to the
    /// notification daemon, or polling checks while unfocused, unasked.
    #[serde(default)]
    pub notifications_enabled: bool,
    /// Check for updates on launch and every few hours. Means nothing in a build
    /// with no updater configured; see `commands::updater`.
    #[serde(default = "default_true")]
    pub update_check_automatically: bool,
    #[serde(default)]
    pub underline_links: bool,
    #[serde(default)]
    pub reduce_motion: bool,
    /// The close button hides the window and the process keeps running. Launching
    /// again brings it back through single-instance; File → Exit really quits.
    #[serde(default)]
    pub hide_on_close: bool,
    #[serde(default)]
    pub prefer_absolute_dates: bool,
}

fn default_zoom() -> f64 {
    1.0
}

fn default_tab_size() -> u32 {
    4
}

/// How the branch picker orders branches when no filter is typed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BranchSort {
    /// Most recently committed first — what you usually want mid-task.
    #[default]
    LastModified,
    /// Alphabetical, which is easier to scan in a repo with many branches.
    Name,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BranchSwitchDirtyStrategy {
    #[default]
    Ask,
    AlwaysBring,
    AlwaysLeave,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CredentialBackend {
    #[default]
    SystemKeyring,
    EncryptedFile,
    InMemory,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            theme: Theme::default(),
            external_editor: None,
            shell: None,
            tools_seeded: false,
            diff_tool: None,
            hint_mode: false,
            hooks_use_login_shell_env: false,
            run_git_hooks: crate::exec_policy::HookMode::Off,
            confirm_undo_commit: true,
            confirm_discard_changes: true,
            confirm_force_push: true,
            confirm_checkout_commit: true,
            confirm_discard_stash: true,
            repos_base_dir: None,
            blur_emails: false,
            credential_backend: CredentialBackend::default(),
            onboarded: false,
            default_publish_identity_id: None,
            branch_switch_dirty_strategy: BranchSwitchDirtyStrategy::default(),
            hide_whitespace_in_diffs: false,
            diff_split_view: false,
            diff_tab_size: default_tab_size(),
            diff_wrap_lines: true,
            branch_sort: BranchSort::default(),
            commit_graph: false,
            sidebar_repo_status: true,
            conventional_commit_badges: true,
            diff_syntax_highlighting: true,
            diff_font_family: None,
            diff_font_size: default_diff_font_size(),
            default_branch_name: None,
            zoom_level: default_zoom(),
            notifications_enabled: false,
            update_check_automatically: true,
            underline_links: false,
            reduce_motion: false,
            hide_on_close: false,
            prefer_absolute_dates: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

fn default_diff_font_size() -> u32 {
    12
}

fn default_true() -> bool {
    true
}

pub struct ConfigState(pub Mutex<Config>);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentRepo {
    pub workspace_id: Uuid,
    pub path: PathBuf,
    /// RFC 3339.
    pub opened_at: String,
}

pub fn config_dir() -> AppResult<PathBuf> {
    let base = dirs::config_dir()
        .ok_or_else(|| AppError::Config("XDG_CONFIG_HOME unavailable".into()))?;
    Ok(base.join("gitsktop"))
}

pub fn config_path() -> AppResult<PathBuf> {
    Ok(config_dir()?.join("config.json"))
}

/// Default parent directory for new clones / inits when the user hasn't set
/// `Preferences.repos_base_dir`. Mirrors GitHub Desktop's `~/Documents/GitHub/`
/// convention. Returns `None` only on the rare platforms where the OS has no
/// Documents folder; callers should fall back to `homeDir()` in that case.
pub fn default_repos_dir() -> Option<PathBuf> {
    dirs::document_dir().map(|d| d.join("Gitsktop"))
}

/// The repos base directory actually in effect: the preference when set,
/// else the OS-derived default. The one place both halves are consulted, so
/// workspace folders and the layout export cannot disagree about the root.
pub fn effective_repos_base_dir(cfg: &Config) -> Option<PathBuf> {
    cfg.preferences
        .repos_base_dir
        .clone()
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(default_repos_dir)
}

/// Absolute folder for a workspace, or `None` when it has no folder or there
/// is no base directory to hang it from.
pub fn workspace_dir(cfg: &Config, ws: &Workspace) -> Option<PathBuf> {
    let folder = ws.folder.as_deref()?;
    let mut out = effective_repos_base_dir(cfg)?;
    for seg in folder.split('/') {
        out.push(seg);
    }
    Some(out)
}

/// Characters no portable folder name may contain. Windows forbids these;
/// the rest of the world tolerates them, but a layout exported on Linux has
/// to import on Windows.
const FOLDER_FORBIDDEN: &[char] = &['<', '>', ':', '"', '|', '?', '*', '\\'];

/// Reserved device names on Windows, case-insensitively and with or without
/// an extension (`con.txt` is as unusable as `con`).
const FOLDER_RESERVED: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7",
    "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// Normalise and validate a workspace folder: a relative path of one or more
/// `/`-separated segments, each portable. Returns the normalised form
/// (trimmed segments, no empty ones). Mirrored by
/// `validateWorkspaceFolder` in `src/utils/workspaceFolder.ts`.
///
/// Also the gate on the layout import, where the value comes from a file
/// someone else may have written — so `..` and absolute paths are refusals,
/// not normalisations.
pub fn normalize_workspace_folder(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("folder is empty".into());
    }
    if trimmed.starts_with('/') || trimmed.starts_with('\\') || trimmed.contains(':') {
        return Err("folder must be relative to the repositories folder".into());
    }
    let mut segs = Vec::new();
    for seg in trimmed.split('/') {
        let seg = seg.trim();
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err("folder may not contain . or .. segments".into());
        }
        if let Some(c) = seg.chars().find(|c| FOLDER_FORBIDDEN.contains(c) || c.is_control()) {
            return Err(format!("folder may not contain {c:?}"));
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err("a folder name may not end in a dot or a space".into());
        }
        let stem = seg.split('.').next().unwrap_or(seg).to_ascii_lowercase();
        if FOLDER_RESERVED.contains(&stem.as_str()) {
            return Err(format!("{seg} is a reserved name on Windows"));
        }
        segs.push(seg.to_string());
    }
    if segs.is_empty() {
        return Err("folder is empty".into());
    }
    Ok(segs.join("/"))
}

/// The folder a new workspace gets from its name: forbidden characters
/// dropped, runs of whitespace kept as single spaces. People name folders
/// "Day job", not "day-job", so this does not slugify. `None` when nothing
/// usable is left.
pub fn folder_from_workspace_name(name: &str) -> Option<String> {
    let cleaned: String = name
        .chars()
        .map(|c| if c == '/' { ' ' } else { c })
        .filter(|c| !FOLDER_FORBIDDEN.contains(c) && !c.is_control())
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let collapsed = collapsed.trim_end_matches(['.', ' ']).to_string();
    normalize_workspace_folder(&collapsed).ok()
}

pub fn audit_log_path() -> AppResult<PathBuf> {
    Ok(config_dir()?.join("audit.log"))
}

pub fn load_or_init() -> AppResult<Config> {
    let dir = config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let path = config_path()?;
    if !path.exists() {
        let cfg = Config::default();
        save(&cfg)?;
        return Ok(cfg);
    }
    let bytes = std::fs::read(&path)?;
    let mut cfg: Config = serde_json::from_slice(&bytes)?;
    dedupe_workspace_repos(&mut cfg);
    let merged = merge_duplicate_bare_identities(&mut cfg);
    if cfg.schema_version > SCHEMA_VERSION {
        // Loading is safe — serde drops what it does not recognise. Saving is
        // not, so that is where the refusal lives. Audit-logged because the
        // user's first sign of this will be a write failing, and the log is
        // where they (or a future session) find out why.
        cfg.read_only = true;
        let _ = append_audit(&format!(
            "config.read_only schema_version {} > supported {}",
            cfg.schema_version, SCHEMA_VERSION
        ));
    }
    // Saved straight away, so the merge happens and is logged once rather than on
    // every load until something else saves. Best effort: unsaved, the next load
    // merges again.
    if !merged.is_empty() && !cfg.read_only && save(&cfg).is_ok() {
        for (gone, kept) in &merged {
            let _ = append_audit(&format!("identity.merge_duplicate {gone} into {kept}"));
        }
    }
    Ok(cfg)
}

/// Run a config mutation and save it, or leave `cfg` as it was. Without the
/// rollback, a failed audit write or save reports an error while the live config
/// keeps the change, and the next successful save persists what was refused.
pub fn commit_or_rollback<T>(
    cfg: &mut Config,
    mutate: impl FnOnce(&mut Config) -> AppResult<T>,
    save: impl FnOnce(&Config) -> AppResult<()>,
) -> AppResult<T> {
    let snapshot = cfg.clone();
    let value = match mutate(cfg) {
        Ok(value) => value,
        Err(e) => {
            *cfg = snapshot;
            return Err(e);
        }
    };
    match save(cfg) {
        Ok(()) => Ok(value),
        Err(e) => {
            restore_after_failed_save(cfg, snapshot, &e);
            Err(e)
        }
    }
}

/// `save`, for a command that locks the config itself: take `snapshot` before
/// mutating. The rollback of `commit_or_rollback` without the closure, for
/// commands that only sometimes have anything to save.
pub fn save_or_restore(cfg: &mut Config, snapshot: Config) -> AppResult<()> {
    let result = save(cfg);
    if let Err(e) = &result {
        restore_after_failed_save(cfg, snapshot, e);
    }
    result
}

/// Most commands audit before saving, so the log already claims a change that
/// is about to be undone. Best-effort: the save failing suggests this may too.
pub fn restore_after_failed_save(cfg: &mut Config, snapshot: Config, error: &AppError) {
    *cfg = snapshot;
    let _ = append_audit(&format!(
        "config.save_failed change above rolled back: {error}"
    ));
}

/// Repoint every workspace's entry for `old_path` at `new_path`, returning how
/// many workspaces listed it. A workspace already listing `new_path` keeps that
/// entry and loses the old one, the same way `move_repos_between_workspaces`
/// dedupes, so a path is never listed twice.
pub fn repoint_repo(cfg: &mut Config, old_path: &Path, new_path: &Path) -> usize {
    let mut hit = 0;
    for ws in cfg.workspaces.iter_mut() {
        if !ws.repositories.iter().any(|r| r.path == old_path) {
            continue;
        }
        hit += 1;
        if old_path == new_path {
            continue;
        }
        if ws.repositories.iter().any(|r| r.path == new_path) {
            ws.repositories.retain(|r| r.path != old_path);
        } else if let Some(r) = ws.repositories.iter_mut().find(|r| r.path == old_path) {
            r.path = new_path.to_path_buf();
        }
    }
    hit
}

/// Drop repeat listings of a path within a workspace, keeping the first. Older
/// builds could create them when relocating or moving a repository onto a path
/// the workspace already listed, and every per-path operation assumes they don't
/// exist.
fn dedupe_workspace_repos(cfg: &mut Config) {
    for ws in &mut cfg.workspaces {
        let mut seen = std::collections::HashSet::new();
        ws.repositories.retain(|r| seen.insert(r.path.clone()));
    }
}

/// Two identities nothing can tell apart: no credential, same name, same email,
/// same signing setup.
pub fn same_bare_identity(a: &Identity, b: &Identity) -> bool {
    matches!(a.auth, AuthMethod::None)
        && matches!(b.auth, AuthMethod::None)
        && a.display_name.trim() == b.display_name.trim()
        && a.email.trim().eq_ignore_ascii_case(b.email.trim())
        && a.signing_key == b.signing_key
        && a.sign_commits == b.sign_commits
        && a.signing_format == b.signing_format
}

/// Collapse identities that are the same row twice: no credential, same name,
/// same email, same signing setup. Nothing can tell them apart, so which one a
/// workspace or repository points at is an accident. Every reference moves to
/// the first, then the rest go. Returns `(removed, kept)` pairs.
///
/// A no-credential identity is never folded into a signed-in one with the same
/// name and email. That would make the account the default wherever the bare
/// identity was, and a mismatched default with a credential is bound for any
/// remote with no account of its own (tier 5 in `identity_resolve`), so its
/// secret would be offered to that other forge.
pub fn merge_duplicate_bare_identities(cfg: &mut Config) -> Vec<(Uuid, Uuid)> {
    let same = same_bare_identity;
    let mut merged: Vec<(Uuid, Uuid)> = Vec::new();
    for (i, later) in cfg.identities.iter().enumerate() {
        if let Some(first) = cfg.identities[..i].iter().find(|e| same(e, later)) {
            // `first` may itself be merged away; follow it to the survivor.
            let kept = merged.iter().find(|(g, _)| *g == first.id).map_or(first.id, |(_, k)| *k);
            merged.push((later.id, kept));
        }
    }
    if merged.is_empty() {
        return merged;
    }
    let target = |id: Uuid| merged.iter().find(|(g, _)| *g == id).map_or(id, |(_, k)| *k);
    for ws in &mut cfg.workspaces {
        ws.default_identity_id = ws.default_identity_id.map(target);
        for repo in &mut ws.repositories {
            repo.identity_override_id = repo.identity_override_id.map(target);
            for v in repo.remote_identity_overrides.values_mut() {
                *v = target(*v);
            }
        }
    }
    cfg.identities.retain(|i| !merged.iter().any(|(g, _)| *g == i.id));
    merged
}

pub fn save(cfg: &Config) -> AppResult<()> {
    if cfg.read_only {
        return Err(AppError::Config(format!(
            "This config was written by a newer Gitsktop (schema {} — this build understands {}). \
             Nothing was saved, so your settings are intact. Update Gitsktop, or move \
             ~/.config/gitsktop/config.json aside to start fresh.",
            cfg.schema_version, SCHEMA_VERSION
        )));
    }
    let dir = config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let final_path = config_path()?;
    let tmp_path = dir.join("config.json.tmp");
    let json = serde_json::to_vec_pretty(cfg)?;
    std::fs::write(&tmp_path, &json)?;
    std::fs::rename(&tmp_path, &final_path)?;
    Ok(())
}

pub fn append_audit(line: &str) -> AppResult<()> {
    use std::io::Write;
    let path = audit_log_path()?;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)?;
    let stamp = Utc::now().to_rfc3339();
    writeln!(f, "{}\t{}", stamp, line)?;
    Ok(())
}

pub fn crash_log_path() -> AppResult<PathBuf> {
    Ok(config_dir()?.join("crash.log"))
}

/// Append a Rust panic record to `crash.log` (the durable place the panic
/// hook writes to). Timestamped, one panic per stanza. Best-effort by
/// design — the caller ignores errors since it runs from a panic hook.
pub fn append_crash(info: &str) -> AppResult<()> {
    use std::io::Write;
    let path = crash_log_path()?;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let mut f = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&path)?;
    let stamp = Utc::now().to_rfc3339();
    writeln!(f, "==== panic {} ====\n{}\n", stamp, info)?;
    Ok(())
}

pub fn validate_repo_path(path: &Path) -> AppResult<()> {
    if !path.exists() {
        return Err(AppError::InvalidPath(format!(
            "path does not exist: {}",
            path.display()
        )));
    }
    if !path.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "path is not a directory: {}",
            path.display()
        )));
    }
    let dot_git = path.join(".git");
    if !dot_git.exists() {
        return Err(AppError::NotAGitRepository {
            path: path.display().to_string(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod commit_tests {
    use super::*;

    fn with_one_workspace() -> Config {
        let mut cfg = Config::default();
        cfg.workspaces.push(
            serde_json::from_value(serde_json::json!({
                "id": Uuid::new_v4(),
                "name": "before",
                "color": "#000",
                "default_identity_id": null,
                "repositories": [],
                "created_at": Utc::now(),
            }))
            .unwrap(),
        );
        cfg
    }

    fn rename(cfg: &mut Config) {
        cfg.workspaces[0].name = "after".into();
    }

    #[test]
    fn a_saved_change_stays() {
        let mut cfg = with_one_workspace();
        let out = commit_or_rollback(&mut cfg, |c| { rename(c); Ok(7) }, |_| Ok(()));
        assert_eq!(out.unwrap(), 7);
        assert_eq!(cfg.workspaces[0].name, "after");
    }

    #[test]
    fn a_failure_after_mutating_restores_the_config() {
        let mut cfg = with_one_workspace();
        let out: AppResult<()> = commit_or_rollback(
            &mut cfg,
            |c| {
                rename(c);
                Err(AppError::Config("audit log unwritable".into()))
            },
            |_| panic!("must not save after a failed mutation"),
        );
        assert!(out.is_err());
        assert_eq!(cfg.workspaces[0].name, "before");
    }

    #[test]
    fn a_failed_save_restores_the_config() {
        let mut cfg = with_one_workspace();
        let out = commit_or_rollback(
            &mut cfg,
            |c| { rename(c); Ok(()) },
            |_| Err(AppError::Config("disk full".into())),
        );
        assert!(out.is_err());
        assert_eq!(cfg.workspaces[0].name, "before");
    }

    #[test]
    fn restoring_after_a_failed_save_puts_the_snapshot_back() {
        let mut cfg = with_one_workspace();
        let snapshot = cfg.clone();
        rename(&mut cfg);
        restore_after_failed_save(&mut cfg, snapshot, &AppError::Config("disk full".into()));
        assert_eq!(cfg.workspaces[0].name, "before");
    }

    #[test]
    fn repeat_listings_are_dropped_keeping_the_first() {
        let mut cfg = with_one_workspace();
        cfg.workspaces[0].repositories = serde_json::from_value(serde_json::json!([
            { "path": "/a", "identity_override_id": null, "display_alias": "first" },
            { "path": "/b", "identity_override_id": null },
            { "path": "/a", "identity_override_id": null, "display_alias": "second" },
        ]))
        .unwrap();
        dedupe_workspace_repos(&mut cfg);
        let repos = &cfg.workspaces[0].repositories;
        assert_eq!(repos.len(), 2);
        assert_eq!(repos[0].display_alias.as_deref(), Some("first"));
    }
}

#[cfg(test)]
mod settings_compat_tests {
    use super::*;

    /// Every field added to a settings struct carries `#[serde(default)]` so
    /// an existing `config.json` keeps loading. That is easy to state and easy
    /// to forget — a missed one turns a routine field addition into "the app
    /// launched with no workspaces", which reads as data loss.
    #[test]
    fn workspace_settings_written_before_a_field_existed_still_load() {
        let old = r#"{"confirm_force_push":false,"confirm_history_rewrite":true}"#;
        let s: WorkspaceSettings = serde_json::from_str(old).unwrap();
        assert!(!s.confirm_force_push);
        assert!(s.branch_name_template.is_none());
        assert!(s.default_commit_template.is_none());
        assert!(!s.sign_off);
    }

    #[test]
    fn an_entirely_absent_settings_object_falls_back_to_defaults() {
        let s: WorkspaceSettings = serde_json::from_str("{}").unwrap();
        assert!(s.confirm_force_push);
        assert!(s.confirm_history_rewrite);
        assert!(s.branch_name_template.is_none());
    }

    #[test]
    fn a_config_from_a_newer_gitsktop_loads_but_refuses_to_save() {
        // Reading is safe — serde drops what it does not recognise. Writing
        // is not, because the round trip would silently delete every field
        // this build has never heard of. So the user still sees their data
        // and the write is what fails.
        let newer = format!(
            r#"{{"schema_version":{},"workspaces":[],"identities":[],
                 "provider_profiles":[],"preferences":{{}}}}"#,
            SCHEMA_VERSION + 1
        );
        let cfg: Config = serde_json::from_str(&newer).unwrap();
        assert_eq!(cfg.schema_version, SCHEMA_VERSION + 1);
        // `read_only` is set by `load_or_init`, which touches the real config
        // directory; the flag itself is what `save` gates on.
        assert!(!cfg.read_only, "deserializing must not set it — loading does");

        let mut blocked = cfg.clone();
        blocked.read_only = true;
        let err = save(&blocked).unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("newer Gitsktop"), "unhelpful message: {msg}");
        assert!(msg.contains("Nothing was saved"), "must say data is intact");
    }

    #[test]
    fn read_only_is_never_written_to_the_file() {
        // It describes this run, not the config. Serializing it would make
        // the flag sticky across upgrades — the app would refuse to save
        // forever, long after the newer build was gone.
        let cfg = Config {
            read_only: true,
            ..Config::default()
        };
        let json = serde_json::to_string(&cfg).unwrap();
        assert!(!json.contains("read_only"));
        let back: Config = serde_json::from_str(&json).unwrap();
        assert!(!back.read_only);
    }

    #[test]
    fn a_branch_template_round_trips() {
        let s = WorkspaceSettings {
            branch_name_template: Some("feature/{user}/{name}".into()),
            ..Default::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        let back: WorkspaceSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(
            back.branch_name_template.as_deref(),
            Some("feature/{user}/{name}")
        );
    }
}

#[cfg(test)]
mod duplicate_identity_tests {
    use super::*;
    use serde_json::json;

    fn ident(name: &str, email: &str, auth: serde_json::Value) -> Identity {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "display_name": name,
            "email": email,
            "auth": auth,
        }))
        .unwrap()
    }

    fn workspace(default: Uuid, repo_override: Uuid, remote_override: Uuid) -> Workspace {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "name": "WS",
            "color": "#123456",
            "default_identity_id": default,
            "repositories": [{
                "path": "/nonexistent/r",
                "identity_override_id": repo_override,
                "remote_identity_overrides": { "origin": remote_override },
            }],
            "created_at": "2026-01-01T00:00:00Z",
        }))
        .unwrap()
    }

    #[test]
    fn identical_bare_identities_collapse_and_references_follow() {
        let a = ident("alice", "alice@noreply.git.example.net", json!({ "kind": "none" }));
        let b = ident(" alice ", "ALICE@noreply.git.example.net", json!({ "kind": "none" }));
        let c = ident("alice", "alice@noreply.git.example.net", json!({ "kind": "none" }));
        let mut cfg = Config {
            identities: vec![a.clone(), b.clone(), c.clone()],
            workspaces: vec![workspace(b.id, c.id, b.id)],
            ..Default::default()
        };
        let merged = merge_duplicate_bare_identities(&mut cfg);
        assert_eq!(merged, vec![(b.id, a.id), (c.id, a.id)]);
        assert_eq!(cfg.identities.len(), 1);
        let ws = &cfg.workspaces[0];
        assert_eq!(ws.default_identity_id, Some(a.id));
        assert_eq!(ws.repositories[0].identity_override_id, Some(a.id));
        assert_eq!(ws.repositories[0].remote_identity_overrides["origin"], a.id);
        assert!(merge_duplicate_bare_identities(&mut cfg).is_empty());
    }

    #[test]
    fn a_bare_identity_is_never_folded_into_an_account() {
        // Same name and email, but one can authenticate: folding the bare one in
        // would make the account a default for hosts it has nothing to do with.
        let bare = ident("alice", "alice@noreply.git.example.net", json!({ "kind": "none" }));
        let forge = ident(
            "alice",
            "alice@noreply.git.example.net",
            json!({ "kind": "user_pass", "username": "alice", "password_keychain_key": "k", "host": "git.example.net" }),
        );
        let legacy = ident(
            "alice",
            "alice@noreply.git.example.net",
            json!({ "kind": "user_pass", "username": "alice", "password_keychain_key": "k2", "host": "legacygit.example.net" }),
        );
        let mut cfg = Config {
            identities: vec![bare, forge, legacy],
            ..Default::default()
        };
        assert!(merge_duplicate_bare_identities(&mut cfg).is_empty());
        assert_eq!(cfg.identities.len(), 3);
    }

    #[test]
    fn different_signing_keeps_them_apart() {
        let a = ident("alice", "e@x", json!({ "kind": "none" }));
        let mut b = ident("alice", "e@x", json!({ "kind": "none" }));
        b.signing_key = Some("ABC".into());
        b.sign_commits = true;
        let mut cfg = Config { identities: vec![a, b], ..Default::default() };
        assert!(merge_duplicate_bare_identities(&mut cfg).is_empty());
    }
}
