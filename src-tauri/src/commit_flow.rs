//! `git commit` itself, and telling a hook's refusal from every other failure.
//!
//! The exit code and stderr can't make that distinction: a pre-commit hook may
//! print anything or nothing, and a signing failure also exits non-zero. Offering
//! "Ignore and continue" on a signing failure would be a button that can't work,
//! so the answer comes from git's own trace2 log, which records each hook it ran
//! and how that hook exited.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::git_cli::{self, SignConfig};

/// The only hooks `--no-verify` skips. `prepare-commit-msg` also runs under
/// `git commit` and can fail it, and `--no-verify` doesn't touch that one.
const BYPASSABLE_HOOKS: [&str; 2] = ["pre-commit", "commit-msg"];

/// A template bigger than this isn't a commit message template.
const MAX_TEMPLATE_BYTES: u64 = 64 * 1024;

const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_secs(5);

/// A hook refused the commit. Nothing was committed and the index is as the hook
/// left it.
#[derive(Debug, Clone, Serialize)]
pub struct HookFailure {
    pub hook: String,
    pub output: String,
    pub bypassable: bool,
    /// HEAD when the hook failed; a retry must find it unmoved.
    pub head: Option<String>,
}

/// Callers must branch on `hook_failure`: `Ok` doesn't mean a commit was made.
#[derive(Debug, Clone, Serialize)]
pub struct CommitOutcome {
    pub hook_failure: Option<HookFailure>,
}

/// The click on "Ignore and continue", for one commit. There is no way to ask for
/// `--no-verify` without naming the hook that failed and the HEAD it failed at.
#[derive(Debug, Clone, Deserialize)]
pub struct HookBypass {
    pub hook: String,
    pub expected_head: Option<String>,
}

pub struct CommitRequest<'a> {
    pub repo: &'a Path,
    pub message: &'a str,
    pub author: Option<(&'a str, &'a str)>,
    pub amend: bool,
    pub sign: Option<&'a SignConfig>,
    pub no_verify: bool,
    /// Applied under the identity variables, so it can't change who commits.
    pub hook_env: &'a [(String, String)],
}

pub fn head_sha(repo: &Path) -> Option<String> {
    let out = git_cli::git_in(repo)
        .args(["rev-parse", "-q", "--verify", "HEAD"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!sha.is_empty()).then_some(sha)
}

/// Refuse a bypass that no longer describes this repository. While the dialog was
/// open the branch can have moved in a terminal, and `--amend --no-verify` would
/// then rewrite a commit nobody chose, past the hooks.
pub fn check_bypass(repo: &Path, bypass: &HookBypass) -> AppResult<()> {
    if !BYPASSABLE_HOOKS.contains(&bypass.hook.as_str()) {
        return Err(AppError::Git(format!(
            "--no-verify doesn't skip the {} hook.",
            bypass.hook
        )));
    }
    if head_sha(repo) != bypass.expected_head {
        return Err(AppError::Git(
            "HEAD moved after the hook failed, so nothing was committed. Check the branch and commit again."
                .into(),
        ));
    }
    Ok(())
}

pub fn run_commit(req: &CommitRequest<'_>) -> AppResult<CommitOutcome> {
    let trace = TraceFile::create();
    let mut cmd = git_cli::git_in(req.repo);
    cmd.envs(req.hook_env.iter().map(|(k, v)| (k, v)));
    if let Some((name, email)) = req.author {
        cmd.env("GIT_AUTHOR_NAME", name)
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_COMMITTER_NAME", name)
            .env("GIT_COMMITTER_EMAIL", email);
    }
    if let Some(t) = &trace {
        // A parent sid would make every event look nested. See parse_failed_hook.
        cmd.env("GIT_TRACE2_EVENT", &t.0)
            .env_remove("GIT_TRACE2_PARENT_SID");
    }
    git_cli::apply_sign_flags(&mut cmd, req.sign);
    cmd.arg("commit")
        .arg("-m")
        .arg(req.message)
        .stdin(Stdio::null());
    if req.amend {
        cmd.arg("--amend");
    }
    if req.no_verify {
        cmd.arg("--no-verify");
    }
    let out = cmd.output()?;
    if out.status.success() {
        return Ok(CommitOutcome { hook_failure: None });
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let stdout = String::from_utf8_lossy(&out.stdout);
    let failed_hook = trace.as_ref().and_then(|t| {
        let log = std::fs::read_to_string(&t.0).ok()?;
        parse_failed_hook(&log)
    });
    if let Some(hook) = failed_hook {
        return Ok(CommitOutcome {
            hook_failure: Some(HookFailure {
                bypassable: BYPASSABLE_HOOKS.contains(&hook.as_str()) && !req.no_verify,
                output: strip_ansi(stderr.trim()),
                head: head_sha(req.repo),
                hook,
            }),
        });
    }
    // "nothing to commit" goes to stdout.
    let detail = if stderr.trim().is_empty() {
        stdout.trim()
    } else {
        stderr.trim()
    };
    Err(AppError::Git(format!("git commit failed: {detail}")))
}

/// Which hook failed, from a `GIT_TRACE2_EVENT` log. `None` means the failure was
/// something else, or that the log doesn't say, and the commit then fails with
/// git's own message like any other.
///
/// A hook that runs git inherits the variable and appends to the same file, so a
/// `git diff --exit-code` inside a passing hook also logs a failed child. Those
/// processes have a `/` in their session id; only the top-level `git commit`'s
/// own events count.
fn parse_failed_hook(trace: &str) -> Option<String> {
    let mut running: Vec<(i64, String)> = Vec::new();
    let mut failed = None;
    for line in trace.lines() {
        let Ok(ev) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if ev["sid"].as_str().map_or(true, |sid| sid.contains('/')) {
            continue;
        }
        let Some(id) = ev["child_id"].as_i64() else {
            continue;
        };
        match ev["event"].as_str() {
            Some("child_start") if ev["child_class"] == "hook" => {
                if let Some(name) = ev["hook_name"].as_str() {
                    running.push((id, name.to_string()));
                }
            }
            Some("child_exit") if ev["code"].as_i64().unwrap_or(0) != 0 => {
                if let Some((_, name)) = running.iter().find(|(i, _)| *i == id) {
                    failed = Some(name.clone());
                }
            }
            _ => {}
        }
    }
    failed
}

/// A private temp file git appends to. Its events carry the commit's arguments,
/// message included, so it isn't left readable or left behind.
struct TraceFile(PathBuf);

impl TraceFile {
    fn create() -> Option<Self> {
        let path = std::env::temp_dir().join(format!("gitsktop-trace-{}", uuid::Uuid::new_v4()));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        opts.open(&path).ok()?;
        Some(Self(path))
    }
}

impl Drop for TraceFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Tools that force colour leave escape codes in captured output.
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            for p in chars.by_ref() {
                if ('@'..='~').contains(&p) {
                    break;
                }
            }
        }
    }
    out
}

/// Whether anything would read a hook environment, so that a repository with no
/// hooks doesn't pay for starting a login shell.
pub fn has_commit_hooks(repo: &Path) -> bool {
    let Ok(out) = crate::exec_policy::raw_git(repo)
        .args(["rev-parse", "--git-path", "hooks"])
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let dir = repo.join(String::from_utf8_lossy(&out.stdout).trim());
    ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"]
        .iter()
        .any(|h| dir.join(h).is_file())
}

const ENV_MARKER: &str = "__GITSKTOP_ENV_BEGIN__";

/// `$SHELL`'s login environment, for hooks that need what a terminal has (`nvm`,
/// `pyenv`). Opt-in, because it runs the user's profile. `None` on any failure:
/// the commit goes ahead with the app's own environment.
#[cfg(unix)]
pub fn user_login_shell_env() -> Option<Vec<(String, String)>> {
    let shell = PathBuf::from(std::env::var_os("SHELL")?);
    if !shell.is_absolute() {
        return None;
    }
    login_shell_env(&shell, LOGIN_SHELL_TIMEOUT)
}

#[cfg(not(unix))]
pub fn user_login_shell_env() -> Option<Vec<(String, String)>> {
    let _ = LOGIN_SHELL_TIMEOUT;
    None
}

#[cfg_attr(not(unix), allow(dead_code))]
fn login_shell_env(shell: &Path, timeout: Duration) -> Option<Vec<(String, String)>> {
    use std::io::Read;
    let mut child = Command::new(shell)
        .args(["-l", "-c", &format!("printf '%s' {ENV_MARKER}; env -0")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    // On a thread, since a profile that starts a daemon can hold the pipe open
    // long after the shell has gone.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = tx.send(buf);
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return None,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
        }
    }
    let buf = rx.recv_timeout(Duration::from_secs(1)).ok()?;
    Some(parse_login_env(&buf))
}

/// Everything after the marker, because a profile may print a banner first. A
/// `GIT_*` from a profile could redirect the commit (`GIT_DIR`, `GIT_INDEX_FILE`)
/// or change its author, and the rest describe the shell rather than the user.
fn parse_login_env(output: &[u8]) -> Vec<(String, String)> {
    let marker = ENV_MARKER.as_bytes();
    let Some(at) = output.windows(marker.len()).rposition(|w| w == marker) else {
        return Vec::new();
    };
    output[at + marker.len()..]
        .split(|b| *b == 0)
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .filter_map(|entry| entry.split_once('='))
        .filter(|(k, _)| {
            !k.is_empty()
                && !k.starts_with("GIT_")
                && !matches!(*k, "PWD" | "OLDPWD" | "SHLVL" | "_")
        })
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// The text of git's `commit.template`, or `None` if it isn't set or can't be
/// read as a small text file. A template is a convenience: nothing about one
/// being broken should get between the user and a commit.
pub fn git_commit_template(repo: &Path) -> Option<String> {
    let out = git_cli::git_in(repo)
        .args(["config", "--path", "--get", "commit.template"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if raw.is_empty() {
        return None;
    }
    let mut path = PathBuf::from(&raw);
    if path.is_relative() {
        // `git commit` resolves it against where it runs, which for us is the top.
        let top = git_cli::git_in(repo)
            .args(["rev-parse", "--show-toplevel"])
            .output()
            .ok()?;
        path = PathBuf::from(String::from_utf8_lossy(&top.stdout).trim()).join(path);
    }
    let meta = std::fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > MAX_TEMPLATE_BYTES {
        return None;
    }
    let text = String::from_utf8(std::fs::read(&path).ok()?).ok()?;
    (!text.contains('\0')).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const WHO: Option<(&str, &str)> = Some(("T", "t@example.com"));

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let out = git_cli::git_in(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn repo() -> Repo {
        let dir = std::env::temp_dir().join(format!("gitsktop-cf-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        git(&dir, &["config", "commit.gpgsign", "false"]);
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-qm", "first"]);
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        git(&dir, &["add", "."]);
        Repo(dir)
    }

    fn hook(repo: &Path, name: &str, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        let path = repo.join(".git/hooks").join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn req<'a>(repo: &'a Path, no_verify: bool) -> CommitRequest<'a> {
        CommitRequest {
            repo,
            message: "second",
            author: WHO,
            amend: false,
            sign: None,
            no_verify,
            hook_env: &[],
        }
    }

    fn subject(repo: &Path) -> String {
        git(repo, &["log", "-1", "--format=%s"])
    }

    #[test]
    fn a_failing_pre_commit_is_reported_and_only_no_verify_gets_past_it() {
        let r = repo();
        hook(&r.0, "pre-commit", "echo 'lint: 3 errors' >&2; exit 1");
        let before = head_sha(&r.0);

        let failure = run_commit(&req(&r.0, false)).unwrap().hook_failure.unwrap();
        assert_eq!(failure.hook, "pre-commit");
        assert!(failure.bypassable);
        assert_eq!(failure.output, "lint: 3 errors");
        assert_eq!(failure.head, before);
        assert_eq!(subject(&r.0), "first");

        let done = run_commit(&req(&r.0, true)).unwrap();
        assert!(done.hook_failure.is_none());
        assert_eq!(subject(&r.0), "second");
    }

    #[test]
    fn a_failing_commit_msg_hook_is_named() {
        let r = repo();
        hook(&r.0, "commit-msg", "exit 3");
        let failure = run_commit(&req(&r.0, false)).unwrap().hook_failure.unwrap();
        assert_eq!(failure.hook, "commit-msg");
        assert!(failure.bypassable);
    }

    #[test]
    fn prepare_commit_msg_is_not_offered_a_bypass_it_would_not_get() {
        let r = repo();
        hook(&r.0, "prepare-commit-msg", "exit 1");
        let failure = run_commit(&req(&r.0, false)).unwrap().hook_failure.unwrap();
        assert_eq!(failure.hook, "prepare-commit-msg");
        assert!(!failure.bypassable);
        // And that's the truth: --no-verify still fails on it.
        let again = run_commit(&req(&r.0, true)).unwrap().hook_failure.unwrap();
        assert_eq!(again.hook, "prepare-commit-msg");
        assert_eq!(subject(&r.0), "first");
    }

    #[test]
    fn a_failure_that_isnt_a_hook_stays_an_error() {
        let r = repo();
        // Passes, after a failing git of its own, so its trace events are in the file.
        hook(&r.0, "pre-commit", "git rev-parse --verify nope 2>/dev/null; exit 0");
        git(&r.0, &["config", "gpg.program", "false"]);
        let sign = SignConfig {
            format: crate::config::SigningFormat::Openpgp,
            key: "ABC".into(),
        };
        let err = run_commit(&CommitRequest {
            sign: Some(&sign),
            ..req(&r.0, false)
        })
        .unwrap_err();
        assert!(format!("{err:?}").contains("git commit failed"), "{err:?}");
        assert_eq!(subject(&r.0), "first");
    }

    #[test]
    fn a_git_failing_inside_a_passing_hook_doesnt_read_as_the_hook_failing() {
        // The nested git process's own hook fails, inside a pre-commit that passes.
        let trace = [
            r#"{"event":"child_start","sid":"a","child_id":0,"child_class":"hook","hook_name":"pre-commit"}"#,
            r#"{"event":"child_start","sid":"a/b","child_id":0,"child_class":"hook","hook_name":"pre-push"}"#,
            r#"{"event":"child_exit","sid":"a/b","child_id":0,"code":1}"#,
            r#"{"event":"child_exit","sid":"a","child_id":0,"code":0}"#,
        ]
        .join("\n");
        assert_eq!(parse_failed_hook(&trace), None);
    }

    #[test]
    fn a_trace_with_junk_or_nothing_in_it_names_no_hook() {
        assert_eq!(parse_failed_hook(""), None);
        assert_eq!(parse_failed_hook("not json\n{}\n"), None);
        // A non-hook child failing is not a hook failing.
        let trace = [
            r#"{"event":"child_start","sid":"a","child_id":1,"child_class":"?","argv":["gpg"]}"#,
            r#"{"event":"child_exit","sid":"a","child_id":1,"code":2}"#,
        ]
        .join("\n");
        assert_eq!(parse_failed_hook(&trace), None);
    }

    #[test]
    fn a_bypass_is_refused_when_head_moved() {
        let r = repo();
        let stale = HookBypass {
            hook: "pre-commit".into(),
            expected_head: head_sha(&r.0),
        };
        check_bypass(&r.0, &stale).unwrap();
        git(&r.0, &["commit", "-qm", "from a terminal"]);
        assert!(check_bypass(&r.0, &stale).is_err());
    }

    #[test]
    fn a_bypass_is_refused_for_a_hook_it_cant_skip() {
        let r = repo();
        let b = HookBypass {
            hook: "prepare-commit-msg".into(),
            expected_head: head_sha(&r.0),
        };
        assert!(check_bypass(&r.0, &b).is_err());
    }

    #[test]
    fn colour_codes_come_out_of_hook_output() {
        assert_eq!(strip_ansi("\u{1b}[31;1mbad\u{1b}[0m thing"), "bad thing");
    }

    #[test]
    fn the_trace_file_is_gone_afterwards() {
        let t = TraceFile::create().unwrap();
        let path = t.0.clone();
        assert!(path.exists());
        drop(t);
        assert!(!path.exists());
    }

    #[test]
    fn login_env_keeps_real_variables_and_drops_the_dangerous_ones() {
        let mut out = b"Welcome!\n".to_vec();
        out.extend_from_slice(ENV_MARKER.as_bytes());
        out.extend_from_slice(b"PATH=/nvm/bin\0GIT_DIR=/evil\0PWD=/x\0MULTI=a\nb\0");
        assert_eq!(
            parse_login_env(&out),
            vec![
                ("PATH".to_string(), "/nvm/bin".to_string()),
                ("MULTI".to_string(), "a\nb".to_string())
            ]
        );
        assert!(parse_login_env(b"no marker at all").is_empty());
    }

    #[cfg(unix)]
    fn fake_shell(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-shell");
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn a_hook_sees_the_login_environment_but_the_author_doesnt_change() {
        let r = repo();
        let shell = fake_shell(
            &r.0.join(".git"),
            "export FROM_PROFILE=yes GIT_AUTHOR_NAME=Mallory; echo banner; exec /bin/sh -c \"$3\"",
        );
        let env = login_shell_env(&shell, Duration::from_secs(5)).unwrap();
        hook(&r.0, "pre-commit", "[ \"$FROM_PROFILE\" = yes ] || exit 1");
        assert!(run_commit(&req(&r.0, false)).unwrap().hook_failure.is_some());
        let done = run_commit(&CommitRequest {
            hook_env: &env,
            ..req(&r.0, false)
        })
        .unwrap();
        assert!(done.hook_failure.is_none());
        assert_eq!(git(&r.0, &["log", "-1", "--format=%an"]), "T");
    }

    #[cfg(unix)]
    #[test]
    fn a_login_shell_that_hangs_or_fails_gives_no_environment() {
        let r = repo();
        let dir = r.0.join(".git");
        let hang = fake_shell(&dir, "sleep 30");
        let started = Instant::now();
        assert!(login_shell_env(&hang, Duration::from_millis(100)).is_none());
        assert!(started.elapsed() < Duration::from_secs(5));
        let fail = fake_shell(&dir, "exit 1");
        assert!(login_shell_env(&fail, Duration::from_secs(5)).is_none());
    }

    #[test]
    fn hooks_are_found_through_core_hookspath() {
        let r = repo();
        assert!(!has_commit_hooks(&r.0));
        fs::create_dir_all(r.0.join("myhooks")).unwrap();
        fs::write(r.0.join("myhooks/commit-msg"), "").unwrap();
        git(&r.0, &["config", "core.hooksPath", "myhooks"]);
        assert!(has_commit_hooks(&r.0));
    }

    #[test]
    fn the_git_template_is_read_relative_to_the_top_and_absent_is_none() {
        let r = repo();
        assert_eq!(git_commit_template(&r.0), None);
        fs::write(r.0.join("tmpl.txt"), "feat: \n\n# why\n").unwrap();
        git(&r.0, &["config", "commit.template", "tmpl.txt"]);
        assert_eq!(git_commit_template(&r.0).as_deref(), Some("feat: \n\n# why\n"));
        // From a subdirectory, too.
        fs::create_dir_all(r.0.join("sub")).unwrap();
        assert!(git_commit_template(&r.0.join("sub")).is_some());
    }

    #[test]
    fn a_template_that_cant_be_used_is_none_rather_than_an_error() {
        let r = repo();
        git(&r.0, &["config", "commit.template", "missing.txt"]);
        assert_eq!(git_commit_template(&r.0), None);
        fs::write(r.0.join("big"), vec![b'x'; MAX_TEMPLATE_BYTES as usize + 1]).unwrap();
        git(&r.0, &["config", "commit.template", "big"]);
        assert_eq!(git_commit_template(&r.0), None);
        fs::write(r.0.join("bin"), [0xff, 0xfe, 0x00]).unwrap();
        git(&r.0, &["config", "commit.template", "bin"]);
        assert_eq!(git_commit_template(&r.0), None);
    }
}
