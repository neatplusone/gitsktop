//! Probe for the `git` binary on PATH and offer a distro-aware one-click
//! install. Same probe + banner + pkexec install pattern as
//! `credential_store` — every git op shells out to system `git`, so a
//! fresh Linux Mint without `git` installed silently fails clone/fetch/push.
//! This surfaces the missing binary up front.

use crate::config;
use crate::commands::credential_store::{
    run_pkexec_install, DistroFamily, PkexecInstallResult,
};
use crate::error::AppResult;
use crate::git_cli::{self, git_command};
use serde::Serialize;
use std::io::ErrorKind;

#[derive(Debug, Clone, Serialize)]
pub struct GitProbeStatus {
    pub ok: bool,
    /// The raw `git --version` line, for display.
    pub version: Option<String>,
    pub reason: Option<String>,
    /// `[major, minor, patch]`, or `None` when the line did not parse. A
    /// version we cannot read gets the benefit of the doubt everywhere below:
    /// guessing wrong would disable a feature that works.
    pub version_parts: Option<[u32; 3]>,
    /// Older than anything this app can drive. `git switch` and `restore`
    /// are used throughout with no fallback.
    pub too_old: bool,
    /// The minimum, so the UI can name it without hardcoding a number that
    /// then drifts from the one the backend enforces.
    pub min_version: String,
    /// Features this git cannot do. Empty on a modern git.
    pub unsupported: Vec<UnsupportedFeature>,
    /// `git lfs version`'s line, or `None` when `git lfs` isn't there. Not an
    /// `unsupported` entry: those say this git is too old and raise the banner
    /// for everyone, and a missing git-lfs only matters in a repository using it.
    pub git_lfs_version: Option<String>,
}

/// A feature switched off because the installed git predates it. Carried as
/// data rather than a prose string so the UI can both disable the control and
/// explain it in the same breath.
#[derive(Debug, Clone, Serialize)]
pub struct UnsupportedFeature {
    /// Stable key the frontend matches on — `"worktrees"`.
    pub key: String,
    /// Human name for the sentence.
    pub label: String,
    /// The version that would enable it, e.g. `"2.36"`.
    pub needs: String,
}

fn version_floor(v: (u32, u32)) -> String {
    format!("{}.{}", v.0, v.1)
}

/// What this git can and cannot do. Split out so the probe reads as a
/// description rather than a pile of conditionals.
fn assess(raw: &str) -> (Option<[u32; 3]>, bool, Vec<UnsupportedFeature>) {
    let Some(v) = git_cli::parse_git_version(raw) else {
        // Unparseable is not "too old" — an unrecognised build string is far
        // more likely than a genuinely ancient git, and refusing to work on a
        // guess is worse than letting a real failure surface with git's own
        // error message.
        return (None, false, Vec::new());
    };
    let mut unsupported = Vec::new();
    if !git_cli::git_at_least(v, git_cli::WORKTREE_MIN_GIT) {
        unsupported.push(UnsupportedFeature {
            key: "worktrees".into(),
            label: "Worktrees".into(),
            needs: version_floor(git_cli::WORKTREE_MIN_GIT),
        });
    }
    let too_old = !git_cli::git_at_least(v, git_cli::MIN_GIT);
    (Some([v.0, v.1, v.2]), too_old, unsupported)
}

#[tauri::command]
pub fn precheck_git() -> AppResult<GitProbeStatus> {
    match git_command().arg("--version").output() {
        Ok(out) if out.status.success() => {
            let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let (version_parts, too_old, unsupported) = assess(&version);
            if too_old {
                let _ = config::append_audit(&format!(
                    "git_health.too_old version={} min={}",
                    version.replace(char::is_whitespace, "_"),
                    version_floor(git_cli::MIN_GIT)
                ));
            }
            for f in &unsupported {
                let _ = config::append_audit(&format!(
                    "git_health.feature_unavailable key={} needs={}",
                    f.key, f.needs
                ));
            }
            Ok(GitProbeStatus {
                // `ok` stays "git runs at all" — the banner keys the missing-git
                // install flow off it, and a too-old git does not want that
                // flow's wording or its install button.
                ok: true,
                version: Some(version),
                reason: None,
                version_parts,
                too_old,
                min_version: version_floor(git_cli::MIN_GIT),
                unsupported,
                git_lfs_version: crate::lfs::probe_version(),
            })
        }
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let reason = if stderr.is_empty() {
                format!(
                    "`git --version` exited with code {}",
                    out.status.code().map(|c| c.to_string()).unwrap_or_else(|| "<signal>".into())
                )
            } else {
                stderr
            };
            let _ = config::append_audit(&format!(
                "git_health.precheck_failed reason=nonzero_exit detail={}",
                reason.replace(char::is_whitespace, "_")
            ));
            Ok(GitProbeStatus {
                ok: false,
                version: None,
                reason: Some(reason),
                version_parts: None,
                too_old: false,
                min_version: version_floor(git_cli::MIN_GIT),
                unsupported: Vec::new(),
                git_lfs_version: None,
            })
        }
        Err(e) => {
            let bucket = match e.kind() {
                ErrorKind::NotFound => "not_found",
                ErrorKind::PermissionDenied => "permission_denied",
                _ => "spawn_failed",
            };
            let reason = match e.kind() {
                ErrorKind::NotFound => {
                    "git binary not found on PATH — install git to clone, fetch, and push".into()
                }
                _ => format!("could not spawn git: {}", e),
            };
            let _ = config::append_audit(&format!(
                "git_health.precheck_failed reason={bucket}"
            ));
            Ok(GitProbeStatus {
                ok: false,
                version: None,
                reason: Some(reason),
                version_parts: None,
                too_old: false,
                min_version: version_floor(git_cli::MIN_GIT),
                unsupported: Vec::new(),
                git_lfs_version: None,
            })
        }
    }
}

/// One-click install of `git` via the distro's package manager under
/// `pkexec`. Same machinery as `install_keyring_packages` — the package
/// name is just `"git"` on every supported distro.
#[tauri::command]
pub fn install_git_packages(family: DistroFamily) -> AppResult<PkexecInstallResult> {
    run_pkexec_install(family, &["git"], "git_health")
}

#[cfg(test)]
mod assess_tests {
    use super::assess;

    #[test]
    fn a_current_git_is_fine_and_loses_nothing() {
        let (parts, too_old, unsupported) = assess("git version 2.43.0");
        assert_eq!(parts, Some([2, 43, 0]));
        assert!(!too_old);
        assert!(unsupported.is_empty());
    }

    #[test]
    fn ubuntu_2204s_git_keeps_working_but_loses_worktrees() {
        // 2.34 is the case this whole check exists for: `worktree list
        // --porcelain -z` is 2.36, so listing worktrees fails, while
        // everything else is fine.
        let (parts, too_old, unsupported) = assess("git version 2.34.1");
        assert_eq!(parts, Some([2, 34, 1]));
        assert!(!too_old, "2.34 drives the rest of the app perfectly well");
        assert_eq!(unsupported.len(), 1);
        assert_eq!(unsupported[0].key, "worktrees");
        assert_eq!(unsupported[0].needs, "2.36");
    }

    #[test]
    fn the_exact_floor_counts_as_meeting_it() {
        let (_, _, unsupported) = assess("git version 2.36.0");
        assert!(unsupported.is_empty(), "2.36 is the worktree floor, not below it");
        let (_, too_old, _) = assess("git version 2.23.0");
        assert!(!too_old, "2.23 is the app floor, not below it");
    }

    #[test]
    fn below_the_app_floor_is_too_old_and_also_loses_features() {
        let (_, too_old, unsupported) = assess("git version 2.20.1");
        assert!(too_old);
        assert!(!unsupported.is_empty(), "too old should still itemise what is gone");
    }

    #[test]
    fn an_unreadable_version_gets_the_benefit_of_the_doubt() {
        // Disabling a feature on a guess is worse than letting a real failure
        // surface with git's own error message. An unrecognised build string
        // is far likelier than a genuinely ancient git.
        for raw in ["", "git version wat", "some vendor build"] {
            let (parts, too_old, unsupported) = assess(raw);
            assert_eq!(parts, None, "{raw:?}");
            assert!(!too_old, "{raw:?}");
            assert!(unsupported.is_empty(), "{raw:?}");
        }
    }

    #[test]
    fn vendor_suffixes_do_not_confuse_it() {
        assert_eq!(
            assess("git version 2.39.5 (Apple Git-154)").0,
            Some([2, 39, 5])
        );
        assert_eq!(assess("git version 2.45.1.windows.1").0, Some([2, 45, 1]));
    }
}
