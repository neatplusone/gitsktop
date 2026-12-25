//! Git LFS: what a repository's state is, and tracking a staged file.
//!
//! Setup only ever runs `git lfs install --local`. Plain `git lfs install` writes
//! to `~/.gitconfig`, which this app doesn't touch without a click that says so.

use crate::error::{AppError, AppResult};
use crate::git_cli::{self, git_command, git_in};
use serde::Serialize;
use std::path::Path;
use std::process::Stdio;

/// A real pointer is under 200 bytes, and git-lfs itself won't parse past this.
const MAX_POINTER_BYTES: u64 = 1024;
const MAX_ATTRIBUTES_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LfsPattern {
    pub pattern: String,
    /// The `.gitattributes` it came from, relative to the repository.
    pub source: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LfsMismatch {
    None,
    /// Attributes route files through LFS, but this checkout's filter or
    /// `pre-push` hook is missing: files commit whole, or objects never upload.
    AttributesWithoutSetup,
    /// Harmless: set up here, with nothing tracked.
    SetupWithoutAttributes,
}

#[derive(Debug, Clone, Serialize)]
pub struct LfsStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub uses_lfs: bool,
    pub hooks_installed: bool,
    pub filter_configured: bool,
    pub mismatch: LfsMismatch,
    pub patterns: Vec<LfsPattern>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LfsTrackFilePreview {
    pub path: String,
    /// The working copy differs from the index, so the re-add stages that too.
    pub unstaged: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LfsTrackPreview {
    pub files: Vec<LfsTrackFilePreview>,
    /// `.gitattributes` holds edits that aren't staged, and staging it takes them.
    pub attributes_unstaged: bool,
}

/// `git lfs version`, or `None` when the subcommand isn't there. Any output from
/// a successful run counts: an unrecognised build string isn't a missing tool.
pub fn probe_version() -> Option<String> {
    let out = git_command()
        .args(["lfs", "version"])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The patterns in one `.gitattributes` whose final `filter` is `lfs`. A later
/// `-filter` or `!filter` on the line takes it back out, which is how a repository
/// excludes one file from a broad pattern.
pub fn parse_lfs_patterns(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("[attr]") {
            continue;
        }
        let Some((pattern, attrs)) = split_attribute_line(line) else {
            continue;
        };
        let mut lfs = false;
        for attr in attrs.split_whitespace() {
            if attr == "-filter" || attr == "!filter" || attr == "filter" {
                lfs = false;
            } else if let Some(value) = attr.strip_prefix("filter=") {
                lfs = value == "lfs";
            }
        }
        if lfs {
            out.push(pattern);
        }
    }
    out
}

/// A pattern is either bare up to the first whitespace or a C-style quoted string.
fn split_attribute_line(line: &str) -> Option<(String, &str)> {
    let Some(quoted) = line.strip_prefix('"') else {
        let (pattern, attrs) = line.split_once(char::is_whitespace)?;
        return Some((pattern.to_string(), attrs));
    };
    let mut pattern = String::new();
    let mut chars = quoted.char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '"' => return Some((pattern, &quoted[i + 1..])),
            '\\' => pattern.push(chars.next()?.1),
            c => pattern.push(c),
        }
    }
    None
}

pub fn assess_mismatch(
    uses_lfs: bool,
    filter_configured: bool,
    local_filter: bool,
    hooks_installed: bool,
) -> LfsMismatch {
    if uses_lfs && (!filter_configured || !hooks_installed) {
        LfsMismatch::AttributesWithoutSetup
    } else if !uses_lfs && (local_filter || hooks_installed) {
        LfsMismatch::SetupWithoutAttributes
    } else {
        LfsMismatch::None
    }
}

/// Whether these bytes are an LFS pointer rather than the content itself.
pub fn is_lfs_pointer(bytes: &[u8]) -> bool {
    if bytes.len() as u64 > MAX_POINTER_BYTES {
        return false;
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let mut lines = text.lines();
    if lines.next() != Some("version https://git-lfs.github.com/spec/v1") {
        return false;
    }
    let (mut oid, mut size) = (false, false);
    for line in lines {
        if let Some(hex) = line.strip_prefix("oid sha256:") {
            oid = hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit());
        } else if let Some(n) = line.strip_prefix("size ") {
            size = !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
        }
    }
    oid && size
}

fn hook_mentions_lfs(text: &str) -> bool {
    text.contains("git-lfs") || text.contains("git lfs")
}

fn attribute_files(repo: &Path) -> AppResult<Vec<String>> {
    let raw = git_cli::run_git_bytes(
        repo,
        &["ls-files", "--cached", "-z", "--", ":(glob)**/.gitattributes"],
    )?;
    let mut files: Vec<String> = raw
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .map(|p| String::from_utf8_lossy(p).into_owned())
        .collect();
    // The root one counts before it's committed: tracking creates it there.
    files.push(".gitattributes".to_string());
    files.sort();
    files.dedup();
    Ok(files)
}

/// The patterns routed through LFS, from the files on disk. Git ignores a
/// symlinked `.gitattributes`, so this does too.
fn tracked_patterns(repo: &Path) -> AppResult<Vec<LfsPattern>> {
    let mut out = Vec::new();
    for source in attribute_files(repo)? {
        let Ok(target) = git_cli::checked_worktree_path(repo, &source) else {
            continue;
        };
        let Ok(meta) = std::fs::symlink_metadata(&target) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_ATTRIBUTES_BYTES {
            continue;
        }
        let Ok(bytes) = std::fs::read(&target) else {
            continue;
        };
        for pattern in parse_lfs_patterns(&String::from_utf8_lossy(&bytes)) {
            out.push(LfsPattern {
                pattern,
                source: source.clone(),
            });
        }
    }
    Ok(out)
}

fn config_is_set(repo: &Path, args: &[&str]) -> bool {
    git_in(repo)
        .arg("config")
        .args(args)
        .stdin(Stdio::null())
        .output()
        .is_ok_and(|o| o.status.success() && !o.stdout.iter().all(u8::is_ascii_whitespace))
}

/// Only `pre-push`: it's the hook that uploads objects, and without it a push
/// leaves pointers the server has no content for. The others serve file locking.
fn hooks_installed(repo: &Path) -> AppResult<bool> {
    // The repository's own hooks folder, not the one a blocked run points at.
    let out = crate::exec_policy::raw_git(repo)
        .args(["rev-parse", "--git-path", "hooks"])
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    let hooks = String::from_utf8_lossy(&out.stdout);
    let hook = repo.join(hooks.trim()).join("pre-push");
    Ok(std::fs::read(hook).is_ok_and(|b| hook_mentions_lfs(&String::from_utf8_lossy(&b))))
}

pub fn status(repo: &Path) -> AppResult<LfsStatus> {
    let version = probe_version();
    let patterns = tracked_patterns(repo)?;
    let uses_lfs = !patterns.is_empty();
    let filter_configured = config_is_set(repo, &["--get", "filter.lfs.clean"]);
    let local_filter = config_is_set(repo, &["--local", "--get", "filter.lfs.clean"]);
    let hooks = hooks_installed(repo)?;
    Ok(LfsStatus {
        installed: version.is_some(),
        version,
        uses_lfs,
        hooks_installed: hooks,
        filter_configured,
        mismatch: assess_mismatch(uses_lfs, filter_configured, local_filter, hooks),
        patterns,
    })
}

pub fn install_local(repo: &Path) -> AppResult<()> {
    // Unguarded: git-lfs writes its hooks wherever core.hooksPath points, and with
    // the blocked override in effect that would be Gitsktop's empty folder rather
    // than the repository's own.
    let out = crate::exec_policy::raw_git(repo)
        .args(["lfs", "install", "--local"])
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git lfs install --local failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let _ = crate::exec_policy::refresh(repo);
    Ok(())
}

fn has_unstaged(repo: &Path, file: &str) -> AppResult<bool> {
    let out = git_in(repo)
        .args(["--literal-pathspecs", "diff", "--quiet", "--", file])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()?;
    match out.status.code() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(AppError::Git(format!(
            "Couldn't compare {file} with the index: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))),
    }
}

/// The file's only index entry, which has to be a resolved stage 0. Returns its oid.
fn staged_oid(repo: &Path, file: &str) -> AppResult<String> {
    let raw = git_cli::run_git_bytes(
        repo,
        &["--literal-pathspecs", "ls-files", "--stage", "-z", "--", file],
    )?;
    let entry = String::from_utf8_lossy(&raw);
    let meta = entry.split('\t').next().unwrap_or("");
    match meta.split(' ').collect::<Vec<_>>()[..] {
        [_, oid, "0"] => Ok(oid.to_string()),
        _ => Err(AppError::Git(format!(
            "{file} isn't staged as a single resolved file, so it can't be tracked with LFS."
        ))),
    }
}

fn check_trackable(repo: &Path, file: &str) -> AppResult<()> {
    let target = git_cli::checked_worktree_path(repo, file)?;
    let meta = std::fs::symlink_metadata(&target)
        .map_err(|_| AppError::Git(format!("{file} isn't in the working tree any more.")))?;
    if !meta.is_file() {
        return Err(AppError::Git(format!("{file} isn't a regular file.")));
    }
    staged_oid(repo, file).map(|_| ())
}

fn attributes_unstaged(repo: &Path) -> AppResult<bool> {
    let name = ".gitattributes";
    match std::fs::symlink_metadata(repo.join(name)) {
        Err(_) => Ok(false),
        Ok(meta) if !meta.is_file() => Err(AppError::Git(
            "This repository's .gitattributes isn't a regular file.".into(),
        )),
        Ok(_) => Ok(git_cli::is_untracked_path(repo, name)? || has_unstaged(repo, name)?),
    }
}

pub fn track_preview(repo: &Path, files: &[String]) -> AppResult<LfsTrackPreview> {
    let mut out = Vec::with_capacity(files.len());
    for file in files {
        check_trackable(repo, file)?;
        out.push(LfsTrackFilePreview {
            path: file.clone(),
            unstaged: has_unstaged(repo, file)?,
        });
    }
    Ok(LfsTrackPreview {
        files: out,
        attributes_unstaged: attributes_unstaged(repo)?,
    })
}

/// Track staged files and replace their staged blobs with pointers. Re-reads what
/// the confirmation was about, so a file edited behind the dialog can't have its
/// new content staged on a stale yes.
///
/// `--renormalize` rather than a plain add: git skips a file whose stat data
/// matches the index, and that is what a just-staged file looks like, so a plain
/// add can leave the whole blob staged and report success.
///
/// `--filename` makes a name containing `[` or `*` match itself rather than be
/// read as a glob. `git lfs track` has had it since 2.9.
pub fn track_files(repo: &Path, files: &[String], confirmed_unstaged: bool) -> AppResult<()> {
    if files.is_empty() {
        return Err(AppError::Git("No files to track.".into()));
    }
    let preview = track_preview(repo, files)?;
    if !confirmed_unstaged && (preview.attributes_unstaged || preview.files.iter().any(|f| f.unstaged)) {
        return Err(AppError::Git(
            "Unstaged changes would be staged by this, and that wasn't confirmed.".into(),
        ));
    }
    install_local(repo)?;

    let run = |prefix: &[&str]| -> AppResult<()> {
        let mut args: Vec<&str> = prefix.to_vec();
        args.extend(files.iter().map(String::as_str));
        git_cli::run_git_str(repo, &args).map(|_| ())
    };
    run(&["lfs", "track", "--filename", "--"])?;
    git_cli::run_git_str(repo, &["add", "--", ".gitattributes"])?;
    run(&["--literal-pathspecs", "add", "--renormalize", "--"])?;

    for file in files {
        let oid = staged_oid(repo, file)?;
        let blob = git_cli::run_git_bytes(repo, &["cat-file", "blob", &oid])?;
        if !is_lfs_pointer(&blob) {
            return Err(AppError::Git(format!(
                "{file} is tracked now, but its staged content still isn't an LFS pointer. \
                 Nothing was committed. .gitattributes has the new rule staged."
            )));
        }
    }
    Ok(())
}

#[cfg(test)]
mod pure_tests {
    use super::*;

    #[test]
    fn patterns_follow_the_last_filter_on_the_line() {
        let text = "# comment\n\
            *.psd filter=lfs diff=lfs merge=lfs -text\n\
            *.txt text\n\
            big[[:space:]]file.bin filter=lfs\n\
            keep.psd filter=lfs -filter\n\
            other.bin filter=custom\n\
            [attr]bin filter=lfs\n\
            \"quoted \\\"name\\\".iso\" filter=lfs\n\
            lonely-pattern\n\
            \"unterminated filter=lfs\n";
        assert_eq!(
            parse_lfs_patterns(text),
            vec!["*.psd", "big[[:space:]]file.bin", "quoted \"name\".iso"]
        );
    }

    #[test]
    fn mismatch_covers_each_direction() {
        use LfsMismatch::*;
        assert_eq!(assess_mismatch(true, true, true, true), None);
        assert_eq!(assess_mismatch(false, false, false, false), None);
        // Global `git lfs install` with no use here isn't this repository's doing.
        assert_eq!(assess_mismatch(false, true, false, false), None);
        assert_eq!(assess_mismatch(true, false, false, true), AttributesWithoutSetup);
        assert_eq!(assess_mismatch(true, true, false, false), AttributesWithoutSetup);
        assert_eq!(assess_mismatch(false, true, true, false), SetupWithoutAttributes);
        assert_eq!(assess_mismatch(false, false, false, true), SetupWithoutAttributes);
    }

    #[test]
    fn a_pointer_has_all_three_fields() {
        let oid = "a".repeat(64);
        let good = format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize 12345\n"
        );
        assert!(is_lfs_pointer(good.as_bytes()));
        assert!(!is_lfs_pointer(b"version https://git-lfs.github.com/spec/v1\nsize 1\n"));
        assert!(!is_lfs_pointer(b"plain text\n"));
        assert!(!is_lfs_pointer(&[0xff, 0xfe, 0x00]));
        let bad_oid = good.replace(&oid, "xyz");
        assert!(!is_lfs_pointer(bad_oid.as_bytes()));
        let mut long = good.into_bytes();
        long.extend(std::iter::repeat_n(b'\n', 2000));
        assert!(!is_lfs_pointer(&long));
    }
}

/// Real git and real git-lfs. Each skips when git-lfs is absent, so a machine
/// without it isn't told something failed.
#[cfg(test)]
mod real_git_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use uuid::Uuid;

    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn scratch() -> Scratch {
        let dir = std::env::temp_dir().join(format!("gitsktop-lfs-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let out = git_in(repo).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn new_repo(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "t"]);
        git(dir, &["config", "user.email", "t@t"]);
        git(dir, &["config", "lfs.locksverify", "false"]);
    }

    fn staged_blob(repo: &Path, file: &str) -> Vec<u8> {
        let oid = staged_oid(repo, file).unwrap();
        git_cli::run_git_bytes(repo, &["cat-file", "blob", &oid]).unwrap()
    }

    macro_rules! require_lfs {
        () => {
            if probe_version().is_none() {
                eprintln!("skipped: git-lfs is not installed");
                return;
            }
        };
    }

    #[test]
    fn a_just_staged_file_becomes_a_pointer_with_its_content_on_disk() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        let content = vec![7u8; 4096];
        for name in ["big.bin", "odd [1] name.bin"] {
            std::fs::write(repo.join(name), &content).unwrap();
            git(&repo, &["--literal-pathspecs", "add", "--", name]);
            assert!(!is_lfs_pointer(&staged_blob(&repo, name)));
        }
        let files = vec!["big.bin".to_string(), "odd [1] name.bin".to_string()];

        let preview = track_preview(&repo, &files).unwrap();
        assert!(preview.files.iter().all(|f| !f.unstaged));
        assert!(!preview.attributes_unstaged);
        track_files(&repo, &files, false).unwrap();

        for name in &files {
            assert!(is_lfs_pointer(&staged_blob(&repo, name)), "{name}");
            assert_eq!(std::fs::read(repo.join(name)).unwrap(), content);
        }
        assert!(git(&repo, &["diff", "--cached", "--name-only"]).contains(".gitattributes"));

        let st = status(&repo).unwrap();
        assert!(st.installed && st.uses_lfs && st.hooks_installed && st.filter_configured);
        assert_eq!(st.mismatch, LfsMismatch::None);
        assert_eq!(st.patterns.len(), 2);

        // The warning rerun sees the pointer, though the file on disk is still big.
        git_cli::staged_precommit_warnings(&repo, 1024)
            .map(|w| assert!(w.oversized_files.is_empty()))
            .unwrap();
    }

    #[test]
    fn unstaged_differences_need_confirmation_and_are_then_staged() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        std::fs::write(repo.join("big.bin"), vec![1u8; 2048]).unwrap();
        git(&repo, &["add", "big.bin"]);
        std::fs::write(repo.join("big.bin"), vec![2u8; 2048]).unwrap();
        let files = vec!["big.bin".to_string()];

        assert!(track_preview(&repo, &files).unwrap().files[0].unstaged);
        let err = track_files(&repo, &files, false).unwrap_err().to_string();
        assert!(err.contains("wasn't confirmed"), "{err}");
        assert!(!repo.join(".gitattributes").exists(), "refused means nothing changed");
        assert!(!is_lfs_pointer(&staged_blob(&repo, "big.bin")));

        track_files(&repo, &files, true).unwrap();
        let pointer = String::from_utf8(staged_blob(&repo, "big.bin")).unwrap();
        let expected = git_cli::run_git_str(&repo, &["lfs", "pointer", "--file=big.bin"]).unwrap();
        assert_eq!(pointer.trim(), expected.trim());
    }

    #[test]
    fn unstaged_gitattributes_edits_count_as_needing_confirmation() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        std::fs::write(repo.join(".gitattributes"), "*.txt text\n").unwrap();
        std::fs::write(repo.join("big.bin"), vec![1u8; 2048]).unwrap();
        git(&repo, &["add", "big.bin"]);
        let files = vec!["big.bin".to_string()];
        assert!(track_preview(&repo, &files).unwrap().attributes_unstaged);
        assert!(track_files(&repo, &files, false).is_err());
    }

    #[test]
    fn a_file_that_isnt_staged_or_isnt_there_is_refused() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        std::fs::write(repo.join("loose.bin"), b"x").unwrap();
        assert!(track_files(&repo, &["loose.bin".to_string()], true).is_err());
        assert!(track_files(&repo, &["../escape".to_string()], true).is_err());
        assert!(track_files(&repo, &[], true).is_err());
    }

    #[test]
    fn local_setup_leaves_global_config_alone() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        let home = s.0.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let out = git_in(&repo)
            .args(["lfs", "install", "--local"])
            .env("HOME", &home)
            .env("XDG_CONFIG_HOME", home.join(".config"))
            .output()
            .unwrap();
        assert!(out.status.success());
        assert!(!home.join(".gitconfig").exists());
        assert!(!home.join(".config/git/config").exists());
        assert!(git(&repo, &["config", "--local", "--get", "filter.lfs.clean"]).contains("git-lfs"));
    }

    #[test]
    fn mismatch_appears_when_attributes_arrive_without_setup() {
        require_lfs!();
        let s = scratch();
        let repo = s.0.join("r");
        new_repo(&repo);
        std::fs::write(repo.join(".gitattributes"), "*.bin filter=lfs -text\n").unwrap();
        let st = status(&repo).unwrap();
        assert!(st.uses_lfs);
        assert!(!st.hooks_installed);
        assert_eq!(st.mismatch, LfsMismatch::AttributesWithoutSetup);

        install_local(&repo).unwrap();
        assert_eq!(status(&repo).unwrap().mismatch, LfsMismatch::None);
        std::fs::remove_file(repo.join(".gitattributes")).unwrap();
        assert_eq!(status(&repo).unwrap().mismatch, LfsMismatch::SetupWithoutAttributes);
    }

    /// Enough of the LFS batch API for one upload: everything answers 401 until
    /// the expected Basic credentials arrive. Records the auth it was offered.
    fn spawn_lfs_server(expected_auth: String) -> (u16, Arc<Mutex<Vec<String>>>, Arc<Mutex<u32>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let uploads = Arc::new(Mutex::new(0));
        let (seen2, uploads2) = (seen.clone(), uploads.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let (seen2, uploads2, expected_auth) =
                    (seen2.clone(), uploads2.clone(), expected_auth.clone());
                // One thread each: git-lfs holds idle connections open, and a
                // single-threaded accept loop deadlocks reading from one.
                std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(20)));
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                let header_end = loop {
                    if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        break i + 4;
                    }
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break 0,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                };
                if header_end == 0 {
                    return;
                }
                let head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                let header = |name: &str| {
                    head.lines().find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
                    })
                };
                let length: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                while buf.len() < header_end + length {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let body = &buf[header_end..];
                let auth = header("authorization");
                if let Some(a) = &auth {
                    seen2.lock().unwrap().push(a.clone());
                }
                let request_line = head.lines().next().unwrap_or("");
                let is_upload = request_line.starts_with("PUT ");
                let response = if !is_upload && auth.as_deref() != Some(expected_auth.as_str()) {
                    "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"lfs\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else if is_upload {
                    *uploads2.lock().unwrap() += 1;
                    "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    let req: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
                    let objects: Vec<serde_json::Value> = req["objects"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|o| {
                            serde_json::json!({
                                "oid": o["oid"],
                                "size": o["size"],
                                "actions": {"upload": {
                                    "href": format!("http://127.0.0.1:{port}/upload/{}", o["oid"].as_str().unwrap_or("")),
                                }},
                            })
                        })
                        .collect();
                    let json = serde_json::json!({"transfer": "basic", "objects": objects}).to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.git-lfs+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    )
                };
                let _ = stream.write_all(response.as_bytes());
                });
            }
        });
        (port, seen, uploads)
    }

    fn basic(user: &str, pass: &str) -> String {
        use base64::Engine;
        format!(
            "Basic {}",
            base64::engine::general_purpose::STANDARD.encode(format!("{user}:{pass}"))
        )
    }

    /// Pushes through the pre-push hook the way a bound identity does, with a
    /// helper in the repository's config holding another account's password.
    /// Returns what the helper and askpass were each asked.
    fn push_bound(
        s: &Scratch,
        override_helpers: bool,
        server_accepts: String,
    ) -> (Option<bool>, Vec<String>, u32, bool, Vec<String>, String) {
        let repo = s.0.join("r");
        let bare = s.0.join("bare.git");
        new_repo(&repo);
        git(&s.0, &["init", "-q", "--bare", bare.to_str().unwrap()]);

        let (port, seen, uploads) = spawn_lfs_server(server_accepts);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        git(&repo, &["config", "lfs.url", &format!("http://127.0.0.1:{port}/")]);

        let helper_ran = s.0.join("helper-ran");
        git(&repo, &[
            "config",
            "credential.helper",
            &format!(
                "!f() {{ touch '{}'; echo username=other-user; echo password=other-token; }}; f",
                helper_ran.display()
            ),
        ]);

        // The real decision, run in a process of its own the way the shim does:
        // the origin check and the per-operation budget, then its answer.
        let prompts = s.0.join("prompts");
        let askpass = s.0.join("askpass.sh");
        std::fs::write(
            &askpass,
            format!(
                "#!/bin/sh\necho \"$1\" >> '{}'\n\
                 out=$(LFS_TEST_PROMPT=\"$1\" {:?} --exact lfs::real_git_tests::askpass_entry \
                 --ignored --nocapture 2>/dev/null | sed -n 's/^SERVE=//p')\n\
                 [ -n \"$out\" ] || exit 1\necho \"$out\"\n",
                prompts.display(),
                std::env::current_exe().unwrap(),
            ),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&askpass, std::fs::Permissions::from_mode(0o700)).unwrap();
        }

        std::fs::write(repo.join("big.bin"), vec![9u8; 2048]).unwrap();
        git(&repo, &["add", "big.bin"]);
        track_files(&repo, &["big.bin".to_string()], false).unwrap();
        git(&repo, &["commit", "-qm", "big"]);

        // Through `git_in`, as the app's own push goes, so the hook policy applies.
        let mut cmd = git_in(&repo);
        if override_helpers {
            cmd.arg("-c").arg(git_cli::NO_CREDENTIAL_HELPERS);
        }
        let log = s.0.join("push.log");
        let session = crate::askpass::AskpassSession::new().unwrap();
        let mut child = cmd
            .args(["push", "origin", "main"])
            .env("GIT_ASKPASS", &askpass)
            .env(crate::askpass::ORIGIN_ENV, format!("http://127.0.0.1:{port}"))
            .env(crate::askpass::BUDGET_ENV, session.path())
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("NO_PROXY", "127.0.0.1")
            .env("no_proxy", "127.0.0.1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(std::fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        // A hang here must fail the test rather than wedge the whole suite.
        let started = std::time::Instant::now();
        let status = loop {
            if let Some(st) = child.try_wait().unwrap() {
                break Some(st);
            }
            if started.elapsed().as_secs() > 60 {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        };
        let stderr = std::fs::read_to_string(&log).unwrap_or_default();
        let finished = status.map(|st| st.success());
        let seen = seen.lock().unwrap().clone();
        let uploads = *uploads.lock().unwrap();
        let asked = std::fs::read_to_string(&prompts)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect();
        (finished, seen, uploads, helper_ran.exists(), asked, stderr)
    }

    /// Wave 1 passes `-c credential.helper=` so only askpass answers. git-lfs runs
    /// from a hook and fills credentials through its own subprocess, so the override
    /// has to survive that trip, and askpass has to be reached at the end of it.
    #[cfg(unix)]
    #[test]
    fn a_bound_push_authenticates_lfs_through_askpass_and_not_a_helper() {
        require_lfs!();
        let s = scratch();
        let (finished, seen, uploads, helper_ran, asked, stderr) =
            push_bound(&s, true, basic("bound-user", "bound-token"));
        assert_eq!(finished, Some(true), "{stderr}");
        assert!(!helper_ran, "a configured helper answered for the bound identity");
        assert_eq!(uploads, 1, "the object should reach the server");
        assert!(seen.contains(&basic("bound-user", "bound-token")), "offered: {seen:?}");
        assert!(!seen.contains(&basic("other-user", "other-token")));
        // The shim picks its answer from the prompt's first word.
        assert!(asked.iter().any(|p| p.starts_with("Username")), "{asked:?}");
        assert!(asked.iter().any(|p| p.starts_with("Password")), "{asked:?}");
    }

    /// The control: without the override the same helper does answer, so the test
    /// above is measuring the override rather than a helper that never runs.
    /// With the repository's hooks blocked, git-lfs's pre-push still has to run, or
    /// the push lands commits whose objects the server never received.
    #[cfg(unix)]
    #[test]
    fn a_push_with_hooks_blocked_still_uploads_lfs_objects() {
        require_lfs!();
        let s = scratch();
        crate::exec_policy::set_test_policy(
            crate::exec_policy::HookMode::Off,
            vec![],
            &s.0.join("hook-data"),
        );
        let (finished, _seen, uploads, _helper_ran, _asked, stderr) =
            push_bound(&s, true, basic("bound-user", "bound-token"));
        assert_eq!(finished, Some(true), "{stderr}");
        assert!(uploads > 0, "no LFS upload with hooks blocked: {stderr}");
        assert!(s.0.join("r/.git/hooks/pre-push").is_file(), "lfs install missed the repository");
        let blocked = s.0.join("hook-data/blocked");
        assert_eq!(std::fs::read_dir(&blocked).map(|d| d.count()).unwrap_or(0), 0);
    }

    #[cfg(unix)]
    #[test]
    fn without_the_override_the_helper_answers_lfs() {
        require_lfs!();
        let s = scratch();
        let (finished, seen, _, helper_ran, _, stderr) =
            push_bound(&s, false, basic("other-user", "other-token"));
        assert_eq!(finished, Some(true), "{stderr}");
        assert!(helper_ran, "control: helper should run");
        assert!(seen.contains(&basic("other-user", "other-token")), "{seen:?}");
    }

    /// git-lfs asks again on every 401, and without a limit askpass answers the
    /// same each time, measured at about 127 refused requests a second until killed.
    /// The budget is what ends it. The classification matters as much as the exit:
    /// a push that stops without the auth banner still leaves the user stuck.
    #[cfg(unix)]
    #[test]
    fn a_refused_bound_token_ends_the_push() {
        require_lfs!();
        let s = scratch();
        let (finished, seen, uploads, _, asked, stderr) =
            push_bound(&s, true, basic("nobody", "nothing"));
        assert_eq!(finished, Some(false), "hung, or succeeded: {stderr}");
        assert_eq!(uploads, 0);
        assert!(asked.len() < 40, "kept asking: {} prompts", asked.len());
        assert!(seen.len() < 40, "the forge saw {} refused requests", seen.len());
        assert!(
            git_cli::classify_git_failure(stderr.trim()).is_some(),
            "no auth banner for: {stderr}"
        );
    }

    /// The askpass process in `push_bound`. Ignored so a normal run never takes it.
    #[test]
    #[ignore = "entry point for the askpass stand-in; not a test by itself"]
    fn askpass_entry() {
        use crate::askpass::{decide_prompt, CredentialField, BUDGET_ENV, ORIGIN_ENV};
        let prompt = std::env::var("LFS_TEST_PROMPT").unwrap_or_default();
        let origins = std::env::var(ORIGIN_ENV).ok();
        let ledger = std::env::var_os(BUDGET_ENV).map(std::path::PathBuf::from);
        match decide_prompt(&prompt, origins.as_deref(), ledger.as_deref()).map(|a| a.field) {
            Some(CredentialField::Password) => println!("SERVE=bound-token"),
            Some(CredentialField::Username) => println!("SERVE=bound-user"),
            None => {}
        }
    }
}
