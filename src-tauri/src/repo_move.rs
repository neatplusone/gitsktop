//! Moving a checkout on disk, into its workspace's folder.
//!
//! An earlier review rejected moving repositories at all, because the same
//! path can belong to several workspaces and an automatic move on reassign
//! would pull it out from under the others. That objection is to *automatic*
//! moves. This is an explicit one: the user asks, sees every workspace the
//! checkout belongs to, and every entry is repointed together — the same
//! all-or-nothing repointing `relocate_repo` does after a manual move.
//!
//! The refusals are the point of the module. A rename is atomic, but the
//! things that hold *absolute* paths into a checkout are not moved with it:
//! a linked worktree's `.git` file and its admin directory's `gitdir` point at
//! each other by absolute path, an old-style submodule may carry an absolute
//! `core.worktree`, and a paused rebase is a set of state files someone is in
//! the middle of using. Each of those is refused rather than repaired —
//! repairing them is a second feature, and getting it wrong leaves a checkout
//! git cannot open.
//!
//! Same filesystem only. A cross-device move is a copy plus a delete, which
//! needs staging, verification and a recovery story for a half-copied tree;
//! `rename` gives atomicity for free, so the refusal is cheap and honest.

use crate::config::{self, Config};
use crate::error::{AppError, AppResult};
use crate::git_cli;
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
pub struct MovePlan {
    pub source: PathBuf,
    /// `None` when there is nowhere to move to (no folder, no base dir).
    pub destination: Option<PathBuf>,
    /// Reasons the move will not run. Non-empty means the button is off.
    pub blockers: Vec<String>,
    /// Things worth reading first that do not stop the move.
    pub warnings: Vec<String>,
    /// Every workspace that lists this checkout, by name. All of them follow.
    pub workspaces: Vec<String>,
}

impl MovePlan {
    fn block(&mut self, why: impl Into<String>) {
        self.blockers.push(why.into());
    }
}

/// Work out where `source` would go and whether it may. Read-only.
pub fn plan_move(cfg: &Config, source: &Path, dest_parent: Option<&Path>) -> MovePlan {
    let mut plan = MovePlan {
        source: source.to_path_buf(),
        destination: None,
        blockers: Vec::new(),
        warnings: Vec::new(),
        workspaces: cfg
            .workspaces
            .iter()
            .filter(|w| w.repositories.iter().any(|r| r.path == source))
            .map(|w| w.name.clone())
            .collect(),
    };

    let Some(dest_parent) = dest_parent else {
        plan.block("This workspace has no folder. Set one in its settings first.");
        return plan;
    };
    let Some(name) = source.file_name() else {
        plan.block("The repository path has no folder name.");
        return plan;
    };
    let destination = dest_parent.join(name);
    plan.destination = Some(destination.clone());

    if crate::repo_busy::is_busy(source) {
        plan.block("A fetch, pull or push is running in this repository. Wait for it to finish.");
    }

    // Existence and shape of the source.
    match std::fs::symlink_metadata(source) {
        Err(_) => {
            plan.block("The repository folder no longer exists.");
            return plan;
        }
        Ok(m) if m.file_type().is_symlink() => {
            plan.block("The repository path is a symlink. Move the folder it points at instead.");
            return plan;
        }
        Ok(m) if !m.is_dir() => {
            plan.block("The repository path is not a folder.");
            return plan;
        }
        Ok(_) => {}
    }
    // A stored path that only resolves through a symlinked parent would move
    // the link target's child while the config still names the link side.
    if std::fs::canonicalize(source).ok().as_deref() != Some(source) {
        plan.block("The repository path goes through a symlink. Move it by hand, then use Locate.");
        return plan;
    }
    let dot_git = source.join(".git");
    if dot_git.is_file() {
        plan.block(
            "This is a linked worktree or a submodule — its .git file holds an absolute \
             path. Use `git worktree move` for a worktree.",
        );
        return plan;
    }
    if !dot_git.is_dir() {
        plan.block("The folder is not a git repository.");
        return plan;
    }

    // Absolute paths into the checkout that a rename would strand.
    if dir_has_entries(&dot_git.join("worktrees")) {
        plan.block(
            "This repository has linked worktrees. Their paths are absolute and would break; \
             remove them (or move this one by hand and run `git worktree repair`).",
        );
    }
    if let Some(cfg_path) = absolute_submodule_worktree(&dot_git.join("modules")) {
        plan.block(format!(
            "A submodule records an absolute worktree path ({}) that would break.",
            cfg_path.display()
        ));
    }

    // Someone is in the middle of something.
    if let Some(op) = git_cli::detect_operation(source, None) {
        plan.block(format!(
            "An operation is in progress ({:?}). Finish or abort it before moving.",
            op.kind
        ));
    }
    let locks = lock_files(&dot_git);
    if !locks.is_empty() {
        plan.block(format!(
            "Git is busy here (lock file {}). Wait for it to finish; if nothing is running, \
             the lock is stale and git's own message will say how to clear it.",
            locks[0].display()
        ));
    }

    // Destination.
    if destination == source {
        plan.block("It is already in this workspace's folder.");
        return plan;
    }
    if destination.starts_with(source) {
        plan.block("The workspace folder is inside this repository.");
        return plan;
    }
    if std::fs::symlink_metadata(&destination).is_ok() {
        plan.block(format!(
            "{} already exists.",
            destination.display()
        ));
    }
    if !same_filesystem(source, dest_parent) {
        plan.block(
            "The workspace folder is on a different disk. Gitsktop only moves within one \
             disk, where a move is a single rename and cannot leave a half-copied repository.",
        );
    }

    if plan.workspaces.len() > 1 {
        plan.warnings.push(format!(
            "Also listed in {} — those entries move with it.",
            plan.workspaces
                .iter()
                .skip(1)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    let procs = processes_inside(source);
    if !procs.is_empty() {
        plan.warnings.push(format!(
            "Open in: {}. Terminals keep working but show the old path; an editor may \
             recreate files at the old location. Close them first if you can.",
            procs.join(", ")
        ));
    }
    plan
}

/// Run a plan: rename on disk, repoint every workspace entry, persist. If
/// persisting fails the rename is undone, so disk and config never disagree.
/// `save` is injected for the tests; the command passes `config::save`.
pub fn execute_move(
    cfg: &mut Config,
    source: &Path,
    dest_parent: &Path,
    save: impl FnOnce(&Config) -> AppResult<()>,
) -> AppResult<PathBuf> {
    let plan = plan_move(cfg, source, Some(dest_parent));
    if let Some(first) = plan.blockers.first() {
        return Err(AppError::Config(first.clone()));
    }
    let destination = plan
        .destination
        .ok_or_else(|| AppError::Config("no destination".into()))?;

    std::fs::create_dir_all(dest_parent)?;
    if let Err(e) = std::fs::rename(source, &destination) {
        return Err(AppError::Config(if is_cross_device(&e) {
            "The workspace folder is on a different disk; nothing was moved.".into()
        } else {
            format!("Move failed, nothing was changed: {e}")
        }));
    }
    let canon = std::fs::canonicalize(&destination).unwrap_or(destination.clone());

    let before = cfg.workspaces.clone();
    let hit = config::repoint_repo(cfg, source, &canon);
    if let Err(e) = save(cfg) {
        cfg.workspaces = before;
        let undo = std::fs::rename(&destination, source);
        return Err(AppError::Config(match undo {
            Ok(()) => format!("Couldn't save the new location ({e}); the move was undone."),
            Err(u) => format!(
                "Couldn't save the new location ({e}) and couldn't move it back ({u}). \
                 The repository is now at {} — use Locate to point Gitsktop at it.",
                destination.display()
            ),
        }));
    }
    let _ = config::append_audit(&format!(
        "repo.move {} -> {} (workspaces={})",
        source.display(),
        canon.display(),
        hit
    ));
    Ok(canon)
}

fn dir_has_entries(p: &Path) -> bool {
    std::fs::read_dir(p)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// Lock files git leaves while writing. Any of them means a git process is
/// mid-write (or died mid-write, which is git's to explain, not ours).
fn lock_files(git_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for name in ["index.lock", "HEAD.lock", "config.lock", "packed-refs.lock", "shallow.lock"] {
        let p = git_dir.join(name);
        if p.exists() {
            out.push(p);
        }
    }
    let mut stack = vec![git_dir.join("refs")];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => stack.push(p),
                Ok(_) if p.extension().is_some_and(|x| x == "lock") => out.push(p),
                _ => {}
            }
        }
    }
    out
}

/// Old git wrote `core.worktree = /abs/path` into each submodule's config
/// under `.git/modules`; current git writes a relative path, which survives a
/// move of the whole tree. Returns the first config file holding an absolute
/// one.
fn absolute_submodule_worktree(modules: &Path) -> Option<PathBuf> {
    let mut stack = vec![modules.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                stack.push(p);
            } else if p.file_name().is_some_and(|n| n == "config") {
                let body = std::fs::read_to_string(&p).unwrap_or_default();
                for line in body.lines() {
                    let line = line.trim();
                    if let Some(v) = line.strip_prefix("worktree") {
                        let v = v.trim_start().trim_start_matches('=').trim();
                        if Path::new(v).is_absolute() {
                            return Some(p);
                        }
                    }
                }
            }
        }
    }
    None
}

/// Whether a rename from `source` into `dest_parent` stays on one device.
/// The destination may not exist yet, so its nearest existing ancestor
/// stands in for it. Non-unix answers `true` and lets `rename` report.
#[cfg(unix)]
fn same_filesystem(source: &Path, dest_parent: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let mut probe = dest_parent.to_path_buf();
    let dest_dev = loop {
        if let Ok(m) = std::fs::metadata(&probe) {
            break m.dev();
        }
        if !probe.pop() {
            return true;
        }
    };
    std::fs::metadata(source)
        .map(|m| m.dev() == dest_dev)
        .unwrap_or(true)
}

#[cfg(not(unix))]
fn same_filesystem(_source: &Path, _dest_parent: &Path) -> bool {
    true
}

/// EXDEV on unix, ERROR_NOT_SAME_DEVICE on Windows. Per platform because the
/// numbers collide: 17 is EEXIST on unix.
fn is_cross_device(e: &std::io::Error) -> bool {
    let code = if cfg!(windows) { 17 } else { 18 };
    e.raw_os_error() == Some(code)
}

/// Names of processes whose working directory is inside `dir`, this one
/// excluded. Linux only, via `/proc/<pid>/cwd`; elsewhere there is no cheap
/// equivalent and the warning simply does not appear.
#[cfg(target_os = "linux")]
fn processes_inside(dir: &Path) -> Vec<String> {
    let me = std::process::id().to_string();
    let mut names: Vec<String> = Vec::new();
    let Ok(rd) = std::fs::read_dir("/proc") else { return names };
    for e in rd.flatten() {
        let pid = e.file_name().to_string_lossy().to_string();
        if pid == me || !pid.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(cwd) = std::fs::read_link(e.path().join("cwd")) else { continue };
        if cwd.starts_with(dir) {
            let comm = std::fs::read_to_string(e.path().join("comm"))
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|_| format!("pid {pid}"));
            if !names.contains(&comm) {
                names.push(comm);
            }
        }
    }
    names
}

#[cfg(not(target_os = "linux"))]
fn processes_inside(_dir: &Path) -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Workspace, WorkspaceRepo};
    use std::process::Command;
    use uuid::Uuid;

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(out.status.success(), "git {:?}: {}", args, String::from_utf8_lossy(&out.stderr));
    }

    /// A temp root with one committed repository at `<root>/proj`.
    fn fixture() -> (PathBuf, PathBuf) {
        let root = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("gitsktop-move-{}", Uuid::new_v4()));
        let repo = root.join("proj");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "--initial-branch=main"]);
        std::fs::write(repo.join("a.txt"), "A").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "init"]);
        (root, repo)
    }

    fn cfg_with(repo: &Path, workspaces: &[&str]) -> Config {
        let mut cfg = Config::default();
        for name in workspaces {
            let mut ws: Workspace = serde_json::from_value(serde_json::json!({
                "id": Uuid::new_v4(),
                "name": name,
                "color": "#123456",
                "default_identity_id": null,
                "repositories": [],
                "created_at": "2026-01-01T00:00:00Z",
            }))
            .unwrap();
            ws.repositories.push(WorkspaceRepo {
                path: repo.to_path_buf(),
                identity_override_id: None,
                remote_identity_overrides: Default::default(),
                settings: Default::default(),
                excluded_paths: Vec::new(),
                display_alias: None,
                pinned: false,
                external_editor: None,
            });
            cfg.workspaces.push(ws);
        }
        cfg
    }

    #[test]
    fn a_checkout_with_a_network_operation_running_is_refused() {
        let (root, repo) = fixture();
        let mut cfg = cfg_with(&repo, &["Day job"]);
        let dest_parent = root.join("Day job");
        let busy = crate::repo_busy::mark(&repo);

        assert!(!plan_move(&cfg, &repo, Some(&dest_parent)).blockers.is_empty());
        assert!(execute_move(&mut cfg, &repo, &dest_parent, |_| Ok(())).is_err());
        assert!(repo.exists());

        drop(busy);
        assert!(execute_move(&mut cfg, &repo, &dest_parent, |_| Ok(())).is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A workspace can list a destination that is missing on disk, which
    /// `plan_move` has no reason to refuse.
    #[test]
    fn a_destination_the_workspace_already_lists_stays_one_entry() {
        let (root, repo) = fixture();
        let mut cfg = cfg_with(&repo, &["Day job"]);
        let dest_parent = root.join("Day job");
        let mut listed = cfg.workspaces[0].repositories[0].clone();
        listed.path = dest_parent.join("proj");
        listed.display_alias = Some("already listed".into());
        cfg.workspaces[0].repositories.push(listed);

        let moved = execute_move(&mut cfg, &repo, &dest_parent, |_| Ok(())).unwrap();
        let repos = &cfg.workspaces[0].repositories;
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].path, moved);
        assert_eq!(repos[0].display_alias.as_deref(), Some("already listed"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn moves_and_repoints_every_workspace_that_lists_it() {
        let (root, repo) = fixture();
        let mut cfg = cfg_with(&repo, &["Day job", "Open source"]);
        cfg.workspaces[0].repositories[0].external_editor = Some("code".into());
        let dest_parent = root.join("Day job");

        let plan = plan_move(&cfg, &repo, Some(&dest_parent));
        assert!(plan.blockers.is_empty(), "{:?}", plan.blockers);
        assert_eq!(plan.workspaces.len(), 2);
        assert_eq!(plan.warnings.len(), 1, "multi-membership is worth a warning");

        let moved = execute_move(&mut cfg, &repo, &dest_parent, |_| Ok(())).unwrap();
        assert_eq!(moved, dest_parent.join("proj"));
        assert!(moved.join(".git").is_dir());
        assert!(!repo.exists());
        for ws in &cfg.workspaces {
            assert_eq!(ws.repositories[0].path, moved, "{} not repointed", ws.name);
        }
        assert_eq!(
            cfg.workspaces[0].repositories[0].external_editor.as_deref(),
            Some("code"),
            "a move keeps the membership's settings"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_failed_save_puts_the_repository_back() {
        let (root, repo) = fixture();
        let mut cfg = cfg_with(&repo, &["WS"]);
        let dest_parent = root.join("WS");

        let err = execute_move(&mut cfg, &repo, &dest_parent, |_| {
            Err(AppError::Config("disk full".into()))
        })
        .unwrap_err();
        assert!(err.to_string().contains("undone"), "{err}");
        assert!(repo.join(".git").is_dir(), "repository was not moved back");
        assert!(!dest_parent.join("proj").exists());
        assert_eq!(cfg.workspaces[0].repositories[0].path, repo, "config not restored");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_a_repository_with_linked_worktrees() {
        let (root, repo) = fixture();
        let wt = root.join("proj-review");
        git(&repo, &["worktree", "add", "-q", wt.to_str().unwrap(), "-b", "review"]);
        let cfg = cfg_with(&repo, &["WS"]);

        let plan = plan_move(&cfg, &repo, Some(&root.join("WS")));
        assert!(plan.blockers.iter().any(|b| b.contains("linked worktrees")), "{:?}", plan.blockers);
        // And the worktree itself, from the other side.
        let plan = plan_move(&cfg, &wt, Some(&root.join("WS")));
        assert!(plan.blockers.iter().any(|b| b.contains("linked worktree")), "{:?}", plan.blockers);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_while_git_holds_a_lock_or_a_rebase_is_paused() {
        let (root, repo) = fixture();
        let cfg = cfg_with(&repo, &["WS"]);
        let dest = root.join("WS");

        std::fs::write(repo.join(".git/index.lock"), "").unwrap();
        let plan = plan_move(&cfg, &repo, Some(&dest));
        assert!(plan.blockers.iter().any(|b| b.contains("index.lock")), "{:?}", plan.blockers);
        std::fs::remove_file(repo.join(".git/index.lock")).unwrap();

        std::fs::create_dir_all(repo.join(".git/rebase-merge")).unwrap();
        let plan = plan_move(&cfg, &repo, Some(&dest));
        assert!(plan.blockers.iter().any(|b| b.contains("in progress")), "{:?}", plan.blockers);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_an_occupied_destination_and_a_no_op() {
        let (root, repo) = fixture();
        let cfg = cfg_with(&repo, &["WS"]);

        std::fs::create_dir_all(root.join("WS/proj")).unwrap();
        let plan = plan_move(&cfg, &repo, Some(&root.join("WS")));
        assert!(plan.blockers.iter().any(|b| b.contains("already exists")), "{:?}", plan.blockers);

        let plan = plan_move(&cfg, &repo, Some(&root));
        assert!(plan.blockers.iter().any(|b| b.contains("already in")), "{:?}", plan.blockers);

        let plan = plan_move(&cfg, &repo, None);
        assert!(plan.blockers.iter().any(|b| b.contains("no folder")), "{:?}", plan.blockers);
        let _ = std::fs::remove_dir_all(&root);
    }
}
