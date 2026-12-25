//! Workspace layout export and import — moving to a new machine.
//!
//! The file carries everything that describes *how the user has things
//! arranged*: workspaces with their colours, logos, folders and settings;
//! which checkouts belong to which workspace, under which identity, with
//! which aliases, pins and private excludes; and where each checkout's
//! remotes point. It carries **no secret**: identities travel as "who and
//! where" (name, email, host, login), never a token or a keychain key, and
//! remote URLs are passed through `strip_url_credentials` on the way out.
//! The file is meant to be safe to sync, mail, or keep in a dotfiles repo.
//!
//! Checkouts are stored once, keyed, with a path relative to a root (the
//! repos base directory on export, a folder the user picks on import), and
//! workspaces refer to them by key. That is the shape the data already has —
//! one checkout, many memberships — and it means a repository listed in two
//! workspaces is cloned once, not twice.
//!
//! Import never deletes or overwrites. An existing checkout at the target is
//! linked as-is; an occupied target that is not a repository is reported; a
//! workspace whose name already exists is merged into rather than duplicated.
//! What import cannot restore — unpushed commits, stashes, untracked files —
//! is the dialog's to say, since it never had them.

use crate::config::{
    self, AuthMethod, Config, Identity, RepoSettings, Workspace, WorkspaceRepo, WorkspaceSettings,
};
use crate::git_cli::{self, RemoteInfo};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const LAYOUT_FORMAT: &str = "gitsktop-layout";
pub const LAYOUT_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutFile {
    pub format: String,
    pub version: u32,
    pub exported_at: DateTime<Utc>,
    #[serde(default)]
    pub checkouts: Vec<LayoutCheckout>,
    #[serde(default)]
    pub identities: Vec<LayoutIdentity>,
    #[serde(default)]
    pub workspaces: Vec<LayoutWorkspace>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutCheckout {
    pub key: String,
    /// `/`-separated, relative to the root.
    pub path: String,
    /// The checkout lived outside the base directory on the exporting
    /// machine, so `path` was invented (workspace folder + its name) rather
    /// than recorded.
    #[serde(default)]
    pub outside_root: bool,
    #[serde(default)]
    pub remotes: Vec<LayoutRemote>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutRemote {
    pub name: String,
    pub fetch_url: Option<String>,
    #[serde(default)]
    pub push_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutIdentity {
    pub key: String,
    pub display_name: String,
    pub email: String,
    pub host: Option<String>,
    pub login: Option<String>,
    /// `token` | `user_pass` | `ssh_key` | `none` — what to sign in with.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutWorkspace {
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub logo: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub default_identity: Option<String>,
    #[serde(default)]
    pub settings: WorkspaceSettings,
    #[serde(default)]
    pub repos: Vec<LayoutMembership>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutMembership {
    pub checkout: String,
    #[serde(default)]
    pub identity_override: Option<String>,
    #[serde(default)]
    pub remote_identity_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub settings: RepoSettings,
    #[serde(default)]
    pub excluded_paths: Vec<String>,
    #[serde(default)]
    pub display_alias: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

// ── Export ──────────────────────────────────────────────────────────────

/// Build the export for `workspace_ids` (all workspaces when empty).
/// `remotes_of` is injected so tests need no repositories on disk; pass a
/// closure returning nothing to leave remote URLs out.
pub fn build_export(
    cfg: &Config,
    workspace_ids: &[Uuid],
    remotes_of: impl Fn(&Path) -> Vec<RemoteInfo>,
) -> LayoutFile {
    let base = config::effective_repos_base_dir(cfg);
    let selected: Vec<&Workspace> = cfg
        .workspaces
        .iter()
        .filter(|w| workspace_ids.is_empty() || workspace_ids.contains(&w.id))
        .collect();

    let mut checkouts: Vec<LayoutCheckout> = Vec::new();
    let mut key_of_path: HashMap<PathBuf, String> = HashMap::new();
    let mut used_paths: HashSet<String> = HashSet::new();
    let mut identities: Vec<LayoutIdentity> = Vec::new();
    let mut key_of_identity: HashMap<Uuid, String> = HashMap::new();

    let mut identity_key = |id: Option<Uuid>, out: &mut Vec<LayoutIdentity>| -> Option<String> {
        let id = id?;
        if let Some(k) = key_of_identity.get(&id) {
            return Some(k.clone());
        }
        let ident = cfg.identities.iter().find(|i| i.id == id)?;
        let key = format!("i{}", out.len() + 1);
        out.push(describe_identity(&key, ident));
        key_of_identity.insert(id, key.clone());
        Some(key)
    };

    let mut workspaces = Vec::new();
    for ws in selected {
        let mut repos = Vec::new();
        for r in &ws.repositories {
            let key = match key_of_path.get(&r.path) {
                Some(k) => k.clone(),
                None => {
                    let (rel, outside) = relative_path(&r.path, base.as_deref(), ws.folder.as_deref());
                    let rel = unique_path(rel, &mut used_paths);
                    let key = format!("c{}", checkouts.len() + 1);
                    let remotes = remotes_of(&r.path)
                        .into_iter()
                        .map(|rm| LayoutRemote {
                            name: rm.name,
                            fetch_url: rm.fetch_url.map(|u| git_cli::strip_url_credentials(&u)),
                            push_urls: rm
                                .push_urls
                                .iter()
                                .map(|u| git_cli::strip_url_credentials(u))
                                .collect(),
                        })
                        .collect();
                    checkouts.push(LayoutCheckout {
                        key: key.clone(),
                        path: rel,
                        outside_root: outside,
                        remotes,
                    });
                    key_of_path.insert(r.path.clone(), key.clone());
                    key
                }
            };
            repos.push(LayoutMembership {
                checkout: key,
                identity_override: identity_key(r.identity_override_id, &mut identities),
                remote_identity_overrides: r
                    .remote_identity_overrides
                    .iter()
                    .filter_map(|(remote, id)| {
                        identity_key(Some(*id), &mut identities).map(|k| (remote.clone(), k))
                    })
                    .collect(),
                settings: r.settings.clone(),
                excluded_paths: r.excluded_paths.clone(),
                display_alias: r.display_alias.clone(),
                pinned: r.pinned,
            });
        }
        workspaces.push(LayoutWorkspace {
            name: ws.name.clone(),
            color: ws.color.clone(),
            logo: ws.logo.clone(),
            folder: ws.folder.clone(),
            default_identity: identity_key(ws.default_identity_id, &mut identities),
            settings: ws.settings.clone(),
            repos,
        });
    }

    LayoutFile {
        format: LAYOUT_FORMAT.into(),
        version: LAYOUT_VERSION,
        exported_at: Utc::now(),
        checkouts,
        identities,
        workspaces,
    }
}

fn describe_identity(key: &str, i: &Identity) -> LayoutIdentity {
    let (host, login, kind) = match &i.auth {
        AuthMethod::Token { host, username_hint, .. } => (
            non_empty(host),
            username_hint.clone(),
            "token",
        ),
        AuthMethod::UserPass { host, username, .. } => {
            (non_empty(host), Some(username.clone()), "user_pass")
        }
        AuthMethod::SshKey { .. } => (None, None, "ssh_key"),
        AuthMethod::None => (None, None, "none"),
    };
    LayoutIdentity {
        key: key.into(),
        display_name: i.display_name.clone(),
        email: i.email.clone(),
        host,
        login,
        kind: kind.into(),
    }
}

fn non_empty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

/// Where a checkout goes in the file. Inside the base directory: its real
/// relative path. Outside it: the workspace folder plus its own name, which
/// is where it would have landed had it been cloned through Gitsktop.
fn relative_path(path: &Path, base: Option<&Path>, folder: Option<&str>) -> (String, bool) {
    if let Some(rel) = base.and_then(|b| path.strip_prefix(b).ok()) {
        let segs: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect();
        if !segs.is_empty() {
            return (segs.join("/"), false);
        }
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "repository".into());
    let rel = match folder {
        Some(f) if !f.is_empty() => format!("{f}/{name}"),
        _ => name,
    };
    (rel, true)
}

/// Two outside-root checkouts with the same name would otherwise collide.
fn unique_path(rel: String, used: &mut HashSet<String>) -> String {
    if used.insert(rel.clone()) {
        return rel;
    }
    for n in 2.. {
        let candidate = format!("{rel}-{n}");
        if used.insert(candidate.clone()) {
            return candidate;
        }
    }
    unreachable!()
}

// ── Import ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CheckoutAction {
    /// A repository is already there; it is linked as it is.
    Present,
    /// Nothing there; it will be cloned from `clone_url`.
    Clone,
    /// Something that is not a repository is there. Left alone, skipped.
    Occupied,
    /// Nothing there and no remote to clone from. Skipped.
    Unavailable,
}

#[derive(Debug, Clone, Serialize)]
pub struct PlannedCheckout {
    pub key: String,
    pub target: PathBuf,
    pub action: CheckoutAction,
    pub clone_url: Option<String>,
    pub outside_root: bool,
    /// The workspaces that list it, by name — the dialog's row label.
    pub workspaces: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PlannedIdentity {
    pub key: String,
    pub display_name: String,
    pub email: String,
    pub host: Option<String>,
    pub login: Option<String>,
    pub kind: String,
    /// The identity on this machine it maps to; `None` means sign-in needed.
    pub matched: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PlannedWorkspace {
    pub name: String,
    /// An existing workspace of the same name that this merges into.
    pub merge_into: Option<Uuid>,
    pub repo_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportPlan {
    pub root: PathBuf,
    pub exported_at: DateTime<Utc>,
    pub checkouts: Vec<PlannedCheckout>,
    pub identities: Vec<PlannedIdentity>,
    pub workspaces: Vec<PlannedWorkspace>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct ImportReport {
    pub workspaces_created: usize,
    pub workspaces_merged: usize,
    pub repos_linked: usize,
    /// One line per membership that was not added, and why.
    pub skipped: Vec<String>,
}

/// Parse and sanity-check a layout file. Everything that turns into a path
/// is validated here, because the file may have come from anywhere: a
/// checkout path of `../../.ssh` must be a refusal, not a clone target.
pub fn parse_layout(bytes: &[u8]) -> Result<LayoutFile, String> {
    let file: LayoutFile =
        serde_json::from_slice(bytes).map_err(|e| format!("not a Gitsktop layout file: {e}"))?;
    if file.format != LAYOUT_FORMAT {
        return Err("not a Gitsktop layout file".into());
    }
    if file.version > LAYOUT_VERSION {
        return Err(format!(
            "this layout was written by a newer Gitsktop (format version {}); update to import it",
            file.version
        ));
    }
    let mut keys = HashSet::new();
    for c in &file.checkouts {
        config::normalize_workspace_folder(&c.path)
            .map_err(|e| format!("checkout path {:?}: {e}", c.path))?;
        if !keys.insert(c.key.as_str()) {
            return Err(format!("duplicate checkout key {}", c.key));
        }
    }
    for w in &file.workspaces {
        if let Some(f) = &w.folder {
            config::normalize_workspace_folder(f)
                .map_err(|e| format!("workspace {:?} folder: {e}", w.name))?;
        }
        for m in &w.repos {
            if !keys.contains(m.checkout.as_str()) {
                return Err(format!("workspace {:?} refers to unknown checkout {}", w.name, m.checkout));
            }
        }
    }
    Ok(file)
}

fn target_for(root: &Path, rel: &str) -> PathBuf {
    let mut p = root.to_path_buf();
    for seg in rel.split('/').filter(|s| !s.is_empty()) {
        p.push(seg);
    }
    p
}

fn match_identity(cfg: &Config, li: &LayoutIdentity) -> Option<Uuid> {
    let same = |a: &Option<String>, b: &str| {
        a.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(b))
    };
    // Host + login is the real key: it is what a sign-in produces.
    if li.host.is_some() && li.login.is_some() {
        if let Some(i) = cfg.identities.iter().find(|i| match &i.auth {
            AuthMethod::Token { host, username_hint: Some(login), .. } => {
                same(&li.host, host) && same(&li.login, login)
            }
            AuthMethod::UserPass { host, username, .. } => {
                same(&li.host, host) && same(&li.login, username)
            }
            _ => false,
        }) {
            return Some(i.id);
        }
        // A forge login that is not signed in here is a sign-in to do, not
        // something to paper over with a same-email identity for another host.
        return None;
    }
    cfg.identities
        .iter()
        .find(|i| i.email.eq_ignore_ascii_case(&li.email))
        .map(|i| i.id)
}

pub fn plan_import(cfg: &Config, file: &LayoutFile, root: &Path) -> ImportPlan {
    let mut members: HashMap<&str, Vec<String>> = HashMap::new();
    for w in &file.workspaces {
        for m in &w.repos {
            members.entry(m.checkout.as_str()).or_default().push(w.name.clone());
        }
    }
    let checkouts = file
        .checkouts
        .iter()
        .map(|c| {
            let target = target_for(root, &c.path);
            let clone_url = c
                .remotes
                .iter()
                .find(|r| r.name == "origin")
                .or_else(|| c.remotes.first())
                .and_then(|r| r.fetch_url.clone());
            let action = if target.join(".git").exists() {
                CheckoutAction::Present
            } else if std::fs::symlink_metadata(&target).is_ok() {
                CheckoutAction::Occupied
            } else if clone_url.is_some() {
                CheckoutAction::Clone
            } else {
                CheckoutAction::Unavailable
            };
            PlannedCheckout {
                key: c.key.clone(),
                target,
                action,
                clone_url,
                outside_root: c.outside_root,
                workspaces: members.get(c.key.as_str()).cloned().unwrap_or_default(),
            }
        })
        .collect();
    let identities = file
        .identities
        .iter()
        .map(|li| PlannedIdentity {
            key: li.key.clone(),
            display_name: li.display_name.clone(),
            email: li.email.clone(),
            host: li.host.clone(),
            login: li.login.clone(),
            kind: li.kind.clone(),
            matched: match_identity(cfg, li),
        })
        .collect();
    let workspaces = file
        .workspaces
        .iter()
        .map(|w| PlannedWorkspace {
            name: w.name.clone(),
            merge_into: existing_workspace(cfg, &w.name),
            repo_count: w.repos.len(),
        })
        .collect();
    ImportPlan {
        root: root.to_path_buf(),
        exported_at: file.exported_at,
        checkouts,
        identities,
        workspaces,
    }
}

fn existing_workspace(cfg: &Config, name: &str) -> Option<Uuid> {
    cfg.workspaces
        .iter()
        .find(|w| w.name.trim().eq_ignore_ascii_case(name.trim()))
        .map(|w| w.id)
}

/// Same cap as a logo set through the UI; a layout file is no excuse to put
/// a 20 MB image into config.json.
const MAX_LOGO_BYTES: usize = 512 * 1024;

/// Write the layout into `cfg`. Only checkouts that are repositories *now*
/// are linked — the frontend clones the missing ones first, then calls this,
/// and anything still missing is reported, not invented.
pub fn apply_import(cfg: &mut Config, file: &LayoutFile, root: &Path) -> ImportReport {
    let mut report = ImportReport::default();
    let ident: HashMap<&str, Option<Uuid>> = file
        .identities
        .iter()
        .map(|li| (li.key.as_str(), match_identity(cfg, li)))
        .collect();
    let map_ident = |k: &Option<String>| k.as_deref().and_then(|k| ident.get(k).copied().flatten());
    let target_of: HashMap<&str, PathBuf> = file
        .checkouts
        .iter()
        .map(|c| (c.key.as_str(), target_for(root, &c.path)))
        .collect();

    for lw in &file.workspaces {
        let idx = match existing_workspace(cfg, &lw.name) {
            Some(id) => {
                report.workspaces_merged += 1;
                let i = cfg.workspaces.iter().position(|w| w.id == id).unwrap();
                // Fill only what the existing workspace lacks; the user's
                // choices on this machine win.
                let w = &mut cfg.workspaces[i];
                if w.folder.is_none() {
                    w.folder = lw.folder.as_deref().and_then(|f| config::normalize_workspace_folder(f).ok());
                }
                if w.logo.is_none() {
                    w.logo = lw.logo.clone().filter(|l| l.len() <= MAX_LOGO_BYTES);
                }
                if w.default_identity_id.is_none() {
                    w.default_identity_id = map_ident(&lw.default_identity);
                }
                i
            }
            None => {
                report.workspaces_created += 1;
                cfg.workspaces.push(Workspace {
                    id: Uuid::new_v4(),
                    name: lw.name.trim().to_string(),
                    color: lw.color.clone(),
                    logo: lw.logo.clone().filter(|l| l.len() <= MAX_LOGO_BYTES),
                    default_identity_id: map_ident(&lw.default_identity),
                    repositories: Vec::new(),
                    settings: lw.settings.clone(),
                    created_at: Utc::now(),
                    folder: lw.folder.as_deref().and_then(|f| config::normalize_workspace_folder(f).ok()),
                });
                cfg.workspaces.len() - 1
            }
        };

        for m in &lw.repos {
            let Some(target) = target_of.get(m.checkout.as_str()) else { continue };
            let label = target.display().to_string();
            if !target.join(".git").exists() {
                report.skipped.push(format!("{label} — not present ({})", lw.name));
                continue;
            }
            let Ok(canon) = std::fs::canonicalize(target) else {
                report.skipped.push(format!("{label} — could not be read ({})", lw.name));
                continue;
            };
            let ws = &mut cfg.workspaces[idx];
            if ws.repositories.iter().any(|r| r.path == canon) {
                continue;
            }
            ws.repositories.push(WorkspaceRepo {
                path: canon,
                identity_override_id: map_ident(&m.identity_override),
                remote_identity_overrides: m
                    .remote_identity_overrides
                    .iter()
                    .filter_map(|(remote, k)| {
                        ident.get(k.as_str()).copied().flatten().map(|id| (remote.clone(), id))
                    })
                    .collect(),
                settings: m.settings.clone(),
                excluded_paths: m.excluded_paths.clone(),
                display_alias: m.display_alias.clone(),
                pinned: m.pinned,
                // Never from the file: this is a command line we would run.
                external_editor: None,
            });
            report.repos_linked += 1;
        }
    }
    if cfg.active_workspace_id.is_none() {
        cfg.active_workspace_id = cfg.workspaces.first().map(|w| w.id);
    }
    report
}

/// After a clone, add back the remotes the clone could not know about: every
/// remote other than the one cloned from, and extra push URLs (multi-push).
/// Best effort — returns one line per thing that did not apply.
pub fn restore_remotes(repo: &Path, checkout: &LayoutCheckout) -> Vec<String> {
    let mut notes = Vec::new();
    let existing: Vec<RemoteInfo> = git_cli::list_remotes(repo).unwrap_or_default();
    for r in &checkout.remotes {
        let have = existing.iter().find(|e| e.name == r.name);
        if have.is_none() {
            if let Some(url) = &r.fetch_url {
                if let Err(e) = git_cli::add_remote(repo, &r.name, url) {
                    notes.push(format!("remote {}: {e}", r.name));
                    continue;
                }
            } else {
                continue;
            }
        }
        // `list_remotes` reports the fetch URL as the push URL when none is
        // configured; only an explicit, different set is a multi-push setup.
        let explicit: Vec<&String> = r
            .push_urls
            .iter()
            .filter(|u| Some(*u) != r.fetch_url.as_ref())
            .collect();
        if explicit.is_empty() {
            continue;
        }
        // The *configured* pushurls, not `list_remotes`' view: that one
        // stands the fetch URL in when none is set, and trusting it would add
        // only the mirror — after which origin pushes to the mirror alone.
        let key = format!("remote.{}.pushurl", r.name);
        let current: Vec<String> = git_cli::run_git_str(repo, &["config", "--get-all", &key])
            .map(|s| s.lines().map(str::to_string).collect())
            .unwrap_or_default();
        for u in r.push_urls.iter().filter(|u| !current.contains(u)) {
            if let Err(e) = git_cli::add_remote_push_url(repo, &r.name, u) {
                notes.push(format!("push URL for {}: {e}", r.name));
            }
        }
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn identity(host: &str, login: &str, email: &str) -> Identity {
        serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "display_name": "Alice",
            "email": email,
            "auth": { "kind": "token", "keychain_key": "token:secret-key-name", "username_hint": login, "host": host },
        }))
        .unwrap()
    }

    fn workspace(name: &str, folder: Option<&str>, repos: &[(&str, Option<Uuid>)]) -> Workspace {
        let mut w: Workspace = serde_json::from_value(json!({
            "id": Uuid::new_v4(),
            "name": name,
            "color": "#123456",
            "default_identity_id": null,
            "repositories": [],
            "created_at": "2026-01-01T00:00:00Z",
            "folder": folder,
        }))
        .unwrap();
        for (p, ov) in repos {
            w.repositories.push(WorkspaceRepo {
                path: PathBuf::from(p),
                identity_override_id: *ov,
                remote_identity_overrides: Default::default(),
                settings: Default::default(),
                excluded_paths: vec![".env.local".into()],
                display_alias: None,
                pinned: false,
                external_editor: None,
            });
        }
        w
    }

    fn remotes(url: &str) -> Vec<RemoteInfo> {
        vec![RemoteInfo {
            name: "origin".into(),
            fetch_url: Some(url.into()),
            push_urls: vec![url.into()],
            web_url: None,
        }]
    }

    #[test]
    fn export_has_no_secrets_and_shares_one_checkout_between_workspaces() {
        let mut cfg = Config::default();
        cfg.preferences.repos_base_dir = Some("/home/u/Git".into());
        let id = identity("gitlab.com", "alice", "alice@example.com");
        cfg.identities.push(id.clone());
        cfg.workspaces.push(workspace("Day job", Some("Work"), &[("/home/u/Git/Work/api", Some(id.id))]));
        cfg.workspaces.push(workspace("Side", None, &[("/home/u/Git/Work/api", None), ("/opt/elsewhere/tool", None)]));

        let file = build_export(&cfg, &[], |_| remotes("https://oauth2:glpat-SECRET@gitlab.com/o/api.git"));
        let text = serde_json::to_string(&file).unwrap();
        assert!(!text.contains("SECRET"), "token leaked: {text}");
        assert!(!text.contains("secret-key-name"), "keychain key leaked");

        assert_eq!(file.checkouts.len(), 2, "shared checkout exported once");
        assert_eq!(file.checkouts[0].path, "Work/api");
        assert!(!file.checkouts[0].outside_root);
        // Outside the base dir: placed by name, flagged.
        assert_eq!(file.checkouts[1].path, "tool");
        assert!(file.checkouts[1].outside_root);
        assert_eq!(file.identities.len(), 1);
        assert_eq!(file.identities[0].login.as_deref(), Some("alice"));
        assert_eq!(file.workspaces[0].repos[0].identity_override.as_deref(), Some("i1"));
    }

    #[test]
    fn parse_refuses_paths_that_escape_the_root() {
        for bad in ["../../.ssh", "/etc", "a/../../b", "C:/Windows"] {
            let text = json!({
                "format": LAYOUT_FORMAT, "version": 1, "exported_at": "2026-01-01T00:00:00Z",
                "checkouts": [{ "key": "c1", "path": bad }],
            })
            .to_string();
            assert!(parse_layout(text.as_bytes()).is_err(), "{bad} accepted");
        }
        let newer = json!({ "format": LAYOUT_FORMAT, "version": 99, "exported_at": "2026-01-01T00:00:00Z" });
        assert!(parse_layout(newer.to_string().as_bytes()).unwrap_err().contains("newer"));
    }

    #[test]
    fn round_trip_onto_a_new_machine_links_merges_and_maps_identities() {
        // Exporting machine.
        let mut src = Config::default();
        src.preferences.repos_base_dir = Some("/home/u/Git".into());
        let id = identity("git.example.net", "alice", "alice@example.com");
        src.identities.push(id.clone());
        let mut ws = workspace("Day job", Some("Work"), &[("/home/u/Git/Work/api", Some(id.id))]);
        ws.default_identity_id = Some(id.id);
        src.workspaces.push(ws);
        src.workspaces.push(workspace("Hobby", Some("Hobby"), &[("/home/u/Git/Hobby/game", None)]));
        let file = build_export(&src, &[], |_| remotes("https://git.example.net/alice/api.git"));

        // New machine: only `api` is on disk, the same login is signed in
        // under a different id, and a "hobby" workspace already exists.
        let root = std::env::temp_dir().join(format!("gitsktop-layout-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Work/api/.git")).unwrap();
        let mut dst = Config::default();
        let here = identity("git.example.net", "ALICE", "other@example.com");
        dst.identities.push(here.clone());
        dst.workspaces.push(workspace("hobby", None, &[]));

        let plan = plan_import(&dst, &file, &root);
        assert_eq!(plan.checkouts[0].action, CheckoutAction::Present);
        assert_eq!(plan.checkouts[1].action, CheckoutAction::Clone);
        assert_eq!(plan.identities[0].matched, Some(here.id), "host+login match, case-insensitive");
        assert!(plan.workspaces[1].merge_into.is_some());

        let report = apply_import(&mut dst, &file, &root);
        assert_eq!(report.workspaces_created, 1);
        assert_eq!(report.workspaces_merged, 1);
        assert_eq!(report.repos_linked, 1);
        assert_eq!(report.skipped.len(), 1, "the uncloned repo is reported");

        let day = dst.workspaces.iter().find(|w| w.name == "Day job").unwrap();
        assert_eq!(day.folder.as_deref(), Some("Work"));
        assert_eq!(day.default_identity_id, Some(here.id));
        assert_eq!(day.repositories[0].identity_override_id, Some(here.id));
        assert_eq!(day.repositories[0].excluded_paths, vec![".env.local".to_string()]);
        let hobby = dst.workspaces.iter().find(|w| w.name == "hobby").unwrap();
        assert_eq!(hobby.folder.as_deref(), Some("Hobby"), "merge fills a missing folder");

        // Importing twice adds nothing.
        let again = apply_import(&mut dst, &file, &root);
        assert_eq!(again.repos_linked, 0);
        assert_eq!(again.workspaces_created, 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn export_never_carries_a_repo_editor_command() {
        let mut src = Config::default();
        let mut ws = workspace("Day job", None, &[("/home/u/api", None)]);
        ws.repositories[0].external_editor = Some("/opt/secret-editor --flag".into());
        src.workspaces.push(ws);
        let json = serde_json::to_string(&build_export(&src, &[], |_| Vec::new())).unwrap();
        assert!(!json.contains("secret-editor"), "{json}");
        assert!(!json.contains("external_editor"), "{json}");
    }

    /// A hand-edited file is the case that matters: an editor command arriving
    /// through a layout would be arbitrary execution on the next "Open in editor".
    #[test]
    fn import_ignores_an_editor_command_planted_in_the_file() {
        let mut src = Config::default();
        src.preferences.repos_base_dir = Some("/home/u/Git".into());
        src.workspaces.push(workspace("Day job", Some("Work"), &[("/home/u/Git/Work/api", None)]));
        let mut value =
            serde_json::to_value(build_export(&src, &[], |_| Vec::new())).unwrap();
        let membership = &mut value["workspaces"][0]["repos"][0];
        membership["external_editor"] = serde_json::json!("/bin/evil");
        membership["settings"]["external_editor"] = serde_json::json!("/bin/evil");
        let file = parse_layout(value.to_string().as_bytes()).unwrap();

        let root = std::env::temp_dir().join(format!("gitsktop-layout-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("Work/api/.git")).unwrap();
        let mut dst = Config::default();
        let report = apply_import(&mut dst, &file, &root);
        assert_eq!(report.repos_linked, 1);
        assert_eq!(dst.workspaces[0].repositories[0].external_editor, None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
