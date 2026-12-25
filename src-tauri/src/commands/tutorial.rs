//! A local practice repository with a step panel. Nothing here touches a forge.
//!
//! Progress is read from the repository itself rather than stored, so it stays
//! right whatever the user does, in Gitsktop or in a terminal. The marker is local
//! config (`gitsktop.tutorial`), so removing the checkout removes every trace.

use crate::config;
use crate::error::{AppError, AppResult};
use crate::git_cli::run_git_str;
use serde::Serialize;
use std::path::{Path, PathBuf};

const MAIN: &str = "main";
const PRACTICE_FILE: &str = "practice.txt";
const README: &str = "# Gitsktop tutorial\n\n\
This repository exists only on your computer, for practising. Nothing here can\n\
reach a server, and you can delete the folder whenever you like.\n\n\
Change this line and save the file to begin.\n";

fn commit_initial(dir: &Path) -> AppResult<()> {
    run_git_str(dir, &["init"])?;
    // Rather than `init --initial-branch`, which needs git 2.28.
    run_git_str(dir, &["symbolic-ref", "HEAD", "refs/heads/main"])?;
    std::fs::write(dir.join("README.md"), README)?;
    run_git_str(dir, &["add", "README.md"])?;
    // Identity on this one command only: the practice repo must work before the
    // user has set anything up, and no config file gets written for it.
    run_git_str(
        dir,
        &[
            "-c",
            "user.name=Gitsktop Tutorial",
            "-c",
            "user.email=tutorial@gitsktop.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--no-verify",
            "-m",
            "Start the tutorial",
        ],
    )?;
    run_git_str(dir, &["config", "--local", "gitsktop.tutorial", "true"])?;
    Ok(())
}

/// Picks an unused name under `parent`. `create_dir` fails on anything that exists,
/// so this can never adopt or overwrite a folder.
fn create_in(parent: &Path) -> AppResult<PathBuf> {
    if !parent.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "not a folder: {}",
            parent.display()
        )));
    }
    for n in 0..100 {
        let name = if n == 0 {
            "gitsktop-tutorial".to_string()
        } else {
            format!("gitsktop-tutorial-{}", n + 1)
        };
        let dir = parent.join(name);
        match std::fs::create_dir(&dir) {
            Ok(()) => {
                if let Err(e) = commit_initial(&dir) {
                    // We made this folder a moment ago, so it holds nothing else.
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err(e);
                }
                return Ok(dir);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Err(AppError::InvalidPath(format!(
        "too many tutorial folders in {}",
        parent.display()
    )))
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct TutorialState {
    pub is_tutorial: bool,
    pub branch: Option<String>,
    pub dirty: bool,
    pub commits_on_main: u32,
    pub has_other_branch: bool,
    pub branch_has_practice_file: bool,
    pub main_has_practice_file: bool,
}

fn has_file(dir: &Path, rev: &str) -> bool {
    run_git_str(dir, &["cat-file", "-e", &format!("{rev}:{PRACTICE_FILE}")]).is_ok()
}

fn read_state(dir: &Path) -> AppResult<TutorialState> {
    let marked = run_git_str(dir, &["config", "--local", "--get", "gitsktop.tutorial"])
        .map(|v| v.trim() == "true")
        .unwrap_or(false);
    if !marked {
        return Ok(TutorialState::default());
    }
    let branch = run_git_str(dir, &["branch", "--show-current"])?;
    let dirty = run_git_str(dir, &["--no-optional-locks", "status", "--porcelain"])?;
    let count = run_git_str(dir, &["rev-list", "--count", MAIN]).unwrap_or_default();
    let refs = run_git_str(dir, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?;
    let others: Vec<&str> = refs
        .lines()
        .map(str::trim)
        .filter(|b| !b.is_empty() && *b != MAIN)
        .collect();
    Ok(TutorialState {
        is_tutorial: true,
        branch: Some(branch.trim().to_string()).filter(|b| !b.is_empty()),
        dirty: !dirty.trim().is_empty(),
        commits_on_main: count.trim().parse().unwrap_or(0),
        has_other_branch: !others.is_empty(),
        branch_has_practice_file: others.iter().any(|b| has_file(dir, b)),
        main_has_practice_file: has_file(dir, MAIN),
    })
}

/// Only ever runs from a click, in the folder that click picked.
#[tauri::command]
pub fn create_tutorial_repo(parent: PathBuf) -> AppResult<PathBuf> {
    let dir = create_in(&parent)?;
    let canon = std::fs::canonicalize(&dir)?;
    config::append_audit(&format!("tutorial.create {}", canon.display()))?;
    Ok(canon)
}

#[tauri::command]
pub fn tutorial_state(path: PathBuf) -> AppResult<TutorialState> {
    read_state(&path)
}

/// Stops the panel. Leaves the repository alone: it's the user's now.
#[tauri::command]
pub fn end_tutorial(path: PathBuf) -> AppResult<()> {
    run_git_str(&path, &["config", "--local", "--unset", "gitsktop.tutorial"])?;
    config::append_audit(&format!("tutorial.end {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod real_git_tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("gitsktop-tut-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn commit(dir: &Path, msg: &str) {
        run_git_str(dir, &["add", "-A"]).unwrap();
        run_git_str(
            dir,
            &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", msg],
        )
        .unwrap();
    }

    #[test]
    fn a_full_run_is_detected_step_by_step() {
        let parent = tmp();
        let dir = create_in(&parent).unwrap();
        let s = read_state(&dir).unwrap();
        assert!(s.is_tutorial);
        assert_eq!(s.branch.as_deref(), Some("main"));
        assert_eq!(s.commits_on_main, 1);
        assert!(!s.dirty);

        std::fs::write(dir.join("README.md"), "changed\n").unwrap();
        assert!(read_state(&dir).unwrap().dirty);

        commit(&dir, "edit");
        assert_eq!(read_state(&dir).unwrap().commits_on_main, 2);

        run_git_str(&dir, &["switch", "-c", "my-branch"]).unwrap();
        let s = read_state(&dir).unwrap();
        assert!(s.has_other_branch);
        assert_eq!(s.branch.as_deref(), Some("my-branch"));
        assert!(!s.branch_has_practice_file);

        std::fs::write(dir.join(PRACTICE_FILE), "x\n").unwrap();
        commit(&dir, "practice");
        let s = read_state(&dir).unwrap();
        assert!(s.branch_has_practice_file);
        assert!(!s.main_has_practice_file);

        run_git_str(&dir, &["switch", "main"]).unwrap();
        run_git_str(&dir, &["merge", "my-branch"]).unwrap();
        assert!(read_state(&dir).unwrap().main_has_practice_file);
        std::fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn never_touches_an_existing_folder() {
        let parent = tmp();
        let first = parent.join("gitsktop-tutorial");
        std::fs::create_dir(&first).unwrap();
        std::fs::write(first.join("mine.txt"), "keep").unwrap();
        let made = create_in(&parent).unwrap();
        assert_eq!(made, parent.join("gitsktop-tutorial-2"));
        assert_eq!(std::fs::read_to_string(first.join("mine.txt")).unwrap(), "keep");
        assert!(!first.join(".git").exists());
        std::fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn writes_no_identity_into_the_repository_config() {
        let parent = tmp();
        let dir = create_in(&parent).unwrap();
        assert!(run_git_str(&dir, &["config", "--local", "--get", "user.email"]).is_err());
        std::fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn an_ordinary_repository_is_not_a_tutorial() {
        let d = tmp();
        run_git_str(&d, &["init"]).unwrap();
        assert_eq!(read_state(&d).unwrap(), TutorialState::default());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn ending_it_turns_the_panel_off_and_keeps_the_repo() {
        let parent = tmp();
        let dir = create_in(&parent).unwrap();
        run_git_str(&dir, &["config", "--local", "--unset", "gitsktop.tutorial"]).unwrap();
        assert!(!read_state(&dir).unwrap().is_tutorial);
        assert!(dir.join("README.md").exists());
        std::fs::remove_dir_all(&parent).unwrap();
    }

    #[test]
    fn a_missing_parent_is_refused() {
        assert!(create_in(Path::new("/nonexistent/gitsktop/parent")).is_err());
    }
}
