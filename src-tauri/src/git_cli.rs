use crate::askpass;
use crate::config::{self, AuthMethod, SigningFormat};
use crate::error::{AppError, AppResult, AuthHint, AuthScheme};
use crate::process_ext::CommandExt as _;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

/// Build a `git` Command with CREATE_NO_WINDOW on Windows so the GUI host's
/// console-subsystem children never flash a cmd window. Use everywhere
/// `git` is shelled out from this module.
pub(crate) fn git_command() -> Command {
    let mut c = Command::new("git");
    c.no_window();
    // Hooks and a repository's fsmonitor stay off unless `exec_policy::permit`
    // says otherwise for a named repository. Use `git_in` for repository work.
    crate::exec_policy::apply_blocked(&mut c);
    #[cfg(test)]
    TEST_GIT_ENV.with(|e| {
        for (k, v) in e.borrow().iter() {
            c.env(k, v);
        }
    });
    c
}

/// `git -C <repo>`, with that repository's hook policy applied. The one way to
/// build a git command that may run the repository's hooks or fsmonitor.
pub(crate) fn git_in(repo: impl AsRef<Path>) -> Command {
    let mut c = git_command();
    let repo = repo.as_ref();
    c.arg("-C").arg(repo);
    crate::exec_policy::permit(&mut c, repo);
    c
}

// Extra environment for every git this thread spawns, so a test can hide the
// developer's own git config without touching other tests' process env.
#[cfg(test)]
thread_local! {
    static TEST_GIT_ENV: std::cell::RefCell<Vec<(String, String)>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Run `f` with extra environment on every git this thread spawns.
#[cfg(test)]
pub(crate) fn with_git_env<T>(env: Vec<(String, String)>, f: impl FnOnce() -> T) -> T {
    TEST_GIT_ENV.with(|e| *e.borrow_mut() = env);
    let out = f();
    TEST_GIT_ENV.with(|e| e.borrow_mut().clear());
    out
}

/// Run `f` with global and system git config out of reach for this thread.
#[cfg(test)]
pub(crate) fn with_isolated_git_home<T>(dir: &Path, f: impl FnOnce() -> T) -> T {
    let global = dir.join("no-such-gitconfig").to_string_lossy().into_owned();
    TEST_GIT_ENV.with(|e| {
        *e.borrow_mut() = vec![
            ("GIT_CONFIG_GLOBAL".into(), global),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
        ]
    });
    let out = f();
    TEST_GIT_ENV.with(|e| e.borrow_mut().clear());
    out
}

/// Sign-config passed to `commit()` and friends. When `Some`, we add
/// `-c gpg.format=<format> -c user.signingkey=<key> -S` to the command,
/// matching git's own behaviour for an identity that committed with
/// these settings in `~/.gitconfig`. Using `-c` flags rather than
/// mutating ~/.gitconfig upholds the project's "never mutate global
/// git config implicitly" rule.
#[derive(Debug, Clone)]
pub struct SignConfig {
    pub format: SigningFormat,
    pub key: String,
}

fn signing_format_str(fmt: SigningFormat) -> &'static str {
    match fmt {
        SigningFormat::Openpgp => "openpgp",
        SigningFormat::Ssh => "ssh",
        SigningFormat::X509 => "x509",
    }
}

/// Inject per-invocation signing config. Must be applied BEFORE the
/// subcommand arg. Uses `commit.gpgsign=true` (not `-S`) so it covers
/// sequencer-created commits uniformly — rebase -i replays, cherry-pick,
/// revert and merge commits all honor it, while `-S` only attaches to
/// `commit`. Deliberate consequence: unlike a forced `--gpg-sign`, leading
/// picks that fast-forward keep their original objects un-re-signed —
/// untouched commits are not rewritten.
pub(crate) fn apply_sign_flags(cmd: &mut Command, sign: Option<&SignConfig>) {
    if let Some(s) = sign {
        cmd.arg("-c").arg("commit.gpgsign=true");
        cmd.arg("-c")
            .arg(format!("gpg.format={}", signing_format_str(s.format)));
        cmd.arg("-c").arg(format!("user.signingkey={}", s.key));
    }
}

const FIELD_SEP: char = '\x1f';
const RECORD_SEP: char = '\x1e';
/// Git's well-known empty-tree object (the hash of an empty tree). Diffing
/// against it yields "everything added", used as the base when a range starts
/// at a root commit that has no parent.
const EMPTY_TREE_OID: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Debug, Clone, Serialize)]
pub struct CommitSummary {
    pub sha: String,
    pub short_sha: String,
    /// Parent shas, oldest-first as git reports them: empty for a root
    /// commit, one for an ordinary commit, two or more for a merge. This is
    /// what any graph rendering needs — lane assignment is a walk over
    /// parent edges — and it also lets the UI recognise a merge without
    /// re-shelling out.
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    pub committer_name: String,
    pub committer_email: String,
    pub timestamp: String,
    pub message: String,
    /// Full commit body (everything after the subject line). Co-authored-by
    /// trailers are parsed out of this on the frontend for the collaborators
    /// display; the raw text is kept here so the description block can render
    /// the message as the author wrote it.
    pub body: String,
    pub refs: Vec<String>,
    /// Tag names decorating this commit (also present in `refs` for the
    /// badge row, prefix-stripped). Lets the UI offer tag actions without
    /// guessing which ref is a tag.
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
    Merge,
    CherryPick,
    Revert,
    Rebase,
}

#[derive(Debug, Clone, Serialize)]
pub struct OperationStep {
    pub current: u32,
    pub total: u32,
}

/// An in-progress git operation that left the working tree paused (usually on a
/// conflict). Derived from `.git` sentinel files every status call, so a
/// quit-mid-merge relaunch still surfaces it. `ours_label`/`theirs_label` are
/// concrete branch/commit names computed here — the frontend renders them
/// verbatim and never reasons about ours/theirs polarity (which inverts under
/// rebase).
#[derive(Debug, Clone, Serialize)]
pub struct OperationState {
    pub kind: OperationKind,
    pub ours_label: String,
    pub theirs_label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step: Option<OperationStep>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoStatus {
    pub current_branch: Option<String>,
    pub detached_head: bool,
    pub ahead: u32,
    pub behind: u32,
    pub has_conflicts: bool,
    pub working_tree_clean: bool,
    pub upstream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<OperationState>,
}

/// The fields `git status --porcelain=v2 --branch -z` answers, before the
/// in-progress-operation check is folded in.
struct StatusV2 {
    current_branch: Option<String>,
    detached_head: bool,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    working_tree_clean: bool,
    has_conflicts: bool,
}

/// Parse `git status --porcelain=v2 --branch -z`.
///
/// This one command replaces the four that `get_repo_status` used to run —
/// `symbolic-ref`, `rev-parse @{u}`, `rev-list --left-right --count` and
/// `status --porcelain=v1` — because the `--branch` headers already carry the
/// branch, the upstream and the ahead/behind counts, and the entries that
/// follow answer clean and conflicted. That matters twice over: the active
/// repository re-reads its status on every local write, and the sidebar reads
/// every repository in the workspace at once.
///
/// `-z` is not optional, for the usual reason: a path may contain a newline,
/// and the non-`-z` form quotes and escapes instead.
fn parse_status_v2(out: &str) -> StatusV2 {
    let mut current_branch = None;
    let mut detached_head = false;
    let mut upstream = None;
    let (mut ahead, mut behind) = (0u32, 0u32);
    let (mut dirty, mut has_conflicts) = (false, false);

    // A rename/copy entry ("2 ") carries two NUL-separated paths, so the token
    // after it is the *original* path rather than a new record. Counting it as
    // an entry would be harmless, but a file whose old name begins with "u "
    // would then read as an unmerged entry and put a conflict marker on a
    // repository that has none.
    let mut skip_next = false;
    for rec in out.split('\0') {
        if rec.is_empty() {
            continue;
        }
        if skip_next {
            skip_next = false;
            continue;
        }
        if let Some(hdr) = rec.strip_prefix("# ") {
            if let Some(v) = hdr.strip_prefix("branch.head ") {
                if v == "(detached)" {
                    detached_head = true;
                } else {
                    current_branch = Some(v.to_string());
                }
            } else if let Some(v) = hdr.strip_prefix("branch.upstream ") {
                upstream = Some(v.to_string());
            } else if let Some(v) = hdr.strip_prefix("branch.ab ") {
                // "+3 -1". Both headers are absent entirely when there is no
                // upstream, which is why nothing here defaults to anything
                // but zero.
                for part in v.split_whitespace() {
                    let (sign, n) = part.split_at(1);
                    let n: u32 = n.parse().unwrap_or(0);
                    match sign {
                        "+" => ahead = n,
                        "-" => behind = n,
                        _ => {}
                    }
                }
            }
            continue;
        }
        dirty = true;
        if rec.starts_with("u ") {
            has_conflicts = true;
        }
        if rec.starts_with("2 ") {
            skip_next = true;
        }
    }

    StatusV2 {
        current_branch,
        detached_head,
        upstream,
        ahead,
        behind,
        working_tree_clean: !dirty,
        has_conflicts,
    }
}

/// Read one repository's status — the repository the user is looking at.
pub fn get_repo_status(repo: &Path) -> AppResult<RepoStatus> {
    status_inner(repo, false)
}

/// The same, for a repository the user is *not* looking at.
///
/// The difference is `--no-optional-locks`, and it is not politeness. The
/// sidebar re-reads every repository in the workspace when the window regains
/// focus; a sweep like that must not take `index.lock` or rewrite the index of
/// a repository someone may have a terminal open in. The cost is that git
/// cannot refresh the index's stat cache, so a later status in that repository
/// does more work — which is exactly the trade to make for a repository being
/// glanced at rather than worked in, and exactly the wrong one for the active
/// repository, whose status is re-read after every local write.
pub fn get_repo_status_background(repo: &Path) -> AppResult<RepoStatus> {
    status_inner(repo, true)
}

fn status_inner(repo: &Path, no_optional_locks: bool) -> AppResult<RepoStatus> {
    let mut args: Vec<&str> = Vec::with_capacity(5);
    if no_optional_locks {
        args.push("--no-optional-locks");
    }
    args.extend(["status", "--porcelain=v2", "--branch", "-z"]);
    let out = run_git(repo, &args)?;
    let v2 = parse_status_v2(&out);
    let operation = detect_operation(repo, v2.current_branch.as_deref());
    Ok(RepoStatus {
        current_branch: v2.current_branch,
        detached_head: v2.detached_head,
        ahead: v2.ahead,
        behind: v2.behind,
        has_conflicts: v2.has_conflicts,
        working_tree_clean: v2.working_tree_clean,
        upstream: v2.upstream,
        operation,
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitDiff {
    pub sha: String,
    pub files: Vec<FileDiff>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub hunks: Vec<DiffHunk>,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
pub struct StashEntry {
    /// Position in `git stash list` **at the moment it was read**. Display
    /// only — never address a stash by it. The list renumbers whenever
    /// anything pushes or drops a stash (a terminal, or one of gitsktop's
    /// own dirty-switch flows), so a dialog holding an index from an
    /// earlier refresh will act on the wrong entry. Use `sha`.
    pub idx: usize,
    /// The stash commit's object id. Stable for the entry's whole life, so
    /// it is what every mutation resolves through.
    pub sha: String,
    pub label: String,
    pub message: String,
    pub branch: Option<String>,
    /// When the stash commit was made, ISO-8601. `git stash list` is already
    /// newest-first, but the date is what lets the UI say *how* old an entry
    /// is — the difference between "yesterday's WIP" and one from March.
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub content: String,
    /// git printed `\\ No newline at end of file` right after this line.
    pub no_newline: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffLineKind {
    Context,
    Add,
    Del,
}

/// The oldest git this app works against at all.
///
/// `git switch` and `git restore` landed in **2.23** (August 2019) and are
/// used throughout with no fallback, so below this nothing works. Everything
/// else in use is older: `--porcelain=v2` is 2.11, `stash push` 2.13,
/// `--no-optional-locks` 2.15, `cherry-pick --skip` 2.20.
pub const MIN_GIT: (u32, u32) = (2, 23);

/// Worktree support needs `worktree list --porcelain -z`, which arrived in
/// **2.36** (April 2022). The `-z` is not negotiable — the newline-delimited
/// form is genuinely unparseable for a path containing a newline — so rather
/// than keep a second parser around for old git, the feature is switched off
/// and says why. Ubuntu 22.04 ships 2.34, which is the case this exists for.
pub const WORKTREE_MIN_GIT: (u32, u32) = (2, 36);

/// Parse the `major.minor.patch` out of `git --version` output.
///
/// The suffixes are the interesting part. Apple ships
/// `git version 2.39.5 (Apple Git-154)`; git for Windows ships
/// `git version 2.45.1.windows.1`; distributions add their own. Only the
/// first three dotted numbers are ours, and anything that does not start with
/// two of them is not a version we can reason about — `None` rather than a
/// guess, because a wrong guess disables a feature that would have worked.
pub fn parse_git_version(raw: &str) -> Option<(u32, u32, u32)> {
    let after = raw.split("version").nth(1)?.trim();
    let token = after.split_whitespace().next()?;
    let mut parts = token.split('.');
    let major: u32 = parts.next()?.parse().ok()?;
    let minor: u32 = parts.next()?.parse().ok()?;
    // A missing or non-numeric patch is fine — "2.36" and "2.45.1.windows.1"
    // both mean something. A missing *minor* does not.
    let patch: u32 = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

/// Is `have` at least `want`? Patch level is never part of a floor here, so
/// the comparison is deliberately on the first two components only.
pub fn git_at_least(have: (u32, u32, u32), want: (u32, u32)) -> bool {
    (have.0, have.1) >= want
}

pub fn run_git_str(repo: &Path, args: &[&str]) -> AppResult<String> {
    run_git(repo, args)
}

fn run_git(repo: &Path, args: &[&str]) -> AppResult<String> {
    let out = git_in(repo)
        .args(args)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        return Err(AppError::Git(format!(
            "git {} failed: {}",
            args.join(" "),
            stderr.trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// `run_git` without the lossy decode. A patch has to go back to `git apply`
/// byte for byte: one U+FFFD in place of a Latin-1 byte and the context no
/// longer matches the file.
pub(crate) fn run_git_bytes(repo: &Path, args: &[&str]) -> AppResult<Vec<u8>> {
    let out = git_in(repo)
        .args(args)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(out.stdout)
}

/// Like `run_git`, but for network ops that may surface auth errors and that
/// should be dispatched through our GIT_ASKPASS shim when an identity is bound.
///
/// - `operation` is one of `"clone" | "fetch" | "pull" | "push"`. Used to tag
///   the `AppError::GitAuth` payload.
/// - `remote_url` is captured for the UI to extract the host for recovery
///   actions.
/// - `identity_id` selects which credential the askpass shim should serve;
///   when `None`, git falls back to its system credential helpers / ssh-agent.
/// - `tls_insecure` injects `-c http.sslVerify=false` when the host is on
///   the Trusted-hosts list (resolved by the caller from `Config`).
/// Config that makes the askpass shim the only source of credentials. git asks
/// credential helpers before askpass, so a helper holding another account's
/// token would otherwise answer for the identity the UI says it's using. An
/// empty value resets git's whole helper list, including `credential.<url>.helper`,
/// because `-c` is read last.
pub const NO_CREDENTIAL_HELPERS: &str = "credential.helper=";

/// The remote a network command's argv names: its first positional argument.
/// `None` when it names none, as a bare `git pull` or `git fetch --all`.
fn positional_remote<'a>(args: &[&'a str]) -> Option<&'a str> {
    args.iter().skip(1).find(|a| !a.starts_with('-')).copied()
}

/// One config value, or `None` when unset. Never an error: every caller has a
/// sensible next step when config can't be read.
fn config_value(repo: &Path, key: &str) -> Option<String> {
    run_git(repo, &["config", "--get", key])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Where a bare `git pull` fetches from: the current branch's remote, else origin.
/// `.` means the branch tracks another local branch, so nothing remote is involved
/// and origin stays the best guess at an identity.
pub fn pull_remote_name(repo: &Path) -> String {
    current_branch_config(repo, "remote")
        .filter(|r| r != ".")
        .unwrap_or_else(|| "origin".to_string())
}

/// Where a bare `git push` goes, in git's own order of precedence.
pub fn push_remote_name(repo: &Path) -> String {
    current_branch_config(repo, "pushRemote")
        .or_else(|| config_value(repo, "remote.pushDefault"))
        .unwrap_or_else(|| pull_remote_name(repo))
}

fn current_branch_config(repo: &Path, field: &str) -> Option<String> {
    let branch = run_git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok()?;
    config_value(repo, &format!("branch.{}.{}", branch.trim(), field))
}

/// A remote name or URL with `url.<base>.insteadOf` applied, which is the URL
/// git's prompt will actually name.
fn resolved_fetch_url(repo: Option<&Path>, remote_or_url: &str) -> Option<String> {
    let mut cmd = git_command();
    if let Some(r) = repo {
        cmd.arg("-C").arg(r);
    }
    let out = cmd
        .args(["ls-remote", "--get-url", "--", remote_or_url])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

/// The origins this operation legitimately talks to, for the askpass check.
///
/// Read from the operation's own remote rather than from whatever host the
/// identity was looked up by. A push spans every push URL of its remote, each
/// its own origin. `fetch --all` authorizes origin only: the identity was
/// resolved for origin, so a remote on another server gets no secret from it.
/// Nothing here reads `.gitmodules`, which is the point.
pub(crate) fn authorized_origins(
    repo: Option<&Path>,
    args: &[&str],
    remote_url: Option<&str>,
) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    let named = positional_remote(args).map(str::to_string);
    if args.first() == Some(&"push") {
        if let Some(r) = repo {
            let remote = named.clone().unwrap_or_else(|| push_remote_name(r));
            if let Ok(out) = run_git(r, &["remote", "get-url", "--push", "--all", "--", &remote]) {
                urls.extend(out.lines().map(str::to_string));
            }
        }
    }
    if urls.is_empty() {
        let target = named.or_else(|| match (args.first(), repo) {
            (Some(&"pull"), Some(r)) => Some(pull_remote_name(r)),
            (Some(&"fetch"), Some(_)) => Some("origin".to_string()),
            _ => None,
        });
        // A bare `submodule update` and the like has no remote of its own; what
        // it was given is what it's authorized for.
        let takes_a_remote = matches!(args.first(), Some(&"push" | &"pull" | &"fetch" | &"ls-remote"));
        if let Some(url) = target
            .filter(|_| takes_a_remote)
            .and_then(|t| resolved_fetch_url(repo, &t))
        {
            urls.push(url);
        }
    }
    if urls.is_empty() {
        urls.extend(remote_url.map(str::to_string));
    }
    let mut origins: Vec<String> = urls
        .iter()
        .filter_map(|u| askpass::origin_of_url(u))
        .collect();
    origins.sort();
    origins.dedup();
    origins
}

/// The longest a network operation may run, when nothing else ends it.
///
/// A ceiling for what the other limits miss, not a performance expectation. The
/// transfer has `http.lowSpeedTime`; a loop has the askpass budget. What's left is
/// something like a hook that never exits, which would hold `networkOp` and
/// `repo_busy` forever. Six hours is deliberately past any push worth waiting
/// for at home-connection speeds, because killing a real one costs far more than
/// a wedged button that restarting the app clears.
const NETWORK_OP_DEADLINE: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);

thread_local! {
    /// Set by `with_network_progress`. A thread-local because every network
    /// helper already funnels into `run_git_network`, with a dozen signatures
    /// between it and the command that wants the progress.
    static PROGRESS_SINK: std::cell::RefCell<Option<Box<dyn FnMut(&str)>>> =
        const { std::cell::RefCell::new(None) };
}

/// Run `f` with progress streaming on for any `fetch`, `pull` or `push` it starts on
/// this thread, reporting each git progress line to `sink`.
pub fn with_network_progress<T>(sink: impl FnMut(&str) + 'static, f: impl FnOnce() -> T) -> T {
    PROGRESS_SINK.with(|s| *s.borrow_mut() = Some(Box::new(sink)));
    let out = f();
    PROGRESS_SINK.with(|s| *s.borrow_mut() = None);
    out
}

/// What a git process left behind. `timed_out` means it was killed by the deadline.
struct CapturedRun {
    success: bool,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    timed_out: bool,
}

/// End the process and whatever it started. A hook's child holding our pipes is
/// exactly what could outlive git, so the process group goes, not just the leader.
fn kill_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-KILL", "--", &format!("-{}", child.id())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

/// Spawn and capture, like `Command::output` but bounded, and streaming stderr as
/// it arrives. With `sink`, git progress lines go to it and are left out of the
/// captured stderr: error text, `classify_git_failure` and the reconcile logic must
/// see what they saw before `--progress` was added, not pages of percentages.
fn run_captured(
    cmd: &mut Command,
    deadline: std::time::Duration,
    mut sink: Option<&mut dyn FnMut(&str)>,
) -> std::io::Result<CapturedRun> {
    use std::io::Read;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn()?;
    let mut stdout_pipe = child.stdout.take().expect("stdout was piped");
    let mut stderr_pipe = child.stderr.take().expect("stderr was piped");
    let (stdout_tx, stdout_rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        let _ = stdout_tx.send(buf);
    });
    // Whole segments, terminator included: git overwrites a progress line with
    // `\r`, so a line-based reader would see nothing until it finished.
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        let mut pending = Vec::new();
        loop {
            let n = match stderr_pipe.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            for &b in &chunk[..n] {
                pending.push(b);
                if (b == b'\r' || b == b'\n') && tx.send(std::mem::take(&mut pending)).is_err() {
                    return;
                }
            }
        }
        if !pending.is_empty() {
            let _ = tx.send(pending);
        }
    });

    let started = Instant::now();
    let mut stderr = Vec::new();
    let mut timed_out = false;
    // Pipes closing and git exiting are separate events. A hook can close stderr and
    // hang, and a daemon it started can hold the pipe after git has gone. The first
    // has to stay under the deadline, the second must not wait for it.
    let mut stderr_open = true;
    let mut exited: Option<(std::process::ExitStatus, Instant)> = None;
    const PIPE_GRACE: Duration = Duration::from_secs(5);
    loop {
        if exited.is_none() {
            if let Some(status) = child.try_wait()? {
                exited = Some((status, Instant::now()));
            }
        }
        match exited {
            Some(_) if !stderr_open => break,
            Some((_, at)) if at.elapsed() >= PIPE_GRACE => break,
            None if !timed_out && started.elapsed() >= deadline => {
                timed_out = true;
                kill_process_tree(&mut child);
            }
            // Killed and it still hasn't gone: stop rather than swap one hang for another.
            None if timed_out && started.elapsed() >= deadline + PIPE_GRACE => break,
            _ => {}
        }
        if !stderr_open {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(segment) => {
                let text = String::from_utf8_lossy(&segment);
                let line = text.trim();
                // Two lines only `--progress` prints that don't parse as progress.
                let is_noise = line.starts_with("Total ")
                    || line.starts_with("Delta compression using");
                let is_progress = sink.is_some()
                    && (is_noise || crate::clone_progress::parse_progress_line(line).is_some());
                if is_progress {
                    if let Some(s) = sink.as_mut() {
                        s(line);
                    }
                } else {
                    stderr.extend_from_slice(&segment);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => stderr_open = false,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
    let status = match exited {
        Some((status, _)) => status,
        None => child.wait()?,
    };
    let stdout = if timed_out {
        Vec::new()
    } else {
        stdout_rx.recv_timeout(PIPE_GRACE).unwrap_or_default()
    };
    Ok(CapturedRun {
        success: status.success() && !timed_out,
        stdout,
        stderr,
        timed_out,
    })
}

pub fn run_git_network(
    repo: Option<&Path>,
    args: &[&str],
    operation: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let mut cmd = git_command();
    // -c flags must come BEFORE the subcommand, but we already accept the
    // full args slice starting at the subcommand. Insert -c at the start of
    // the arg list via prefix, with `-C <repo>` after for compatibility.
    if tls_insecure {
        cmd.arg("-c").arg("http.sslVerify=false");
    }
    // Bound a black-holed connection: abort only if throughput stays under
    // ~1KB/s for a sustained 10 minutes. Long enough to never kill a
    // legitimately slow large push (server-side delta resolution can pause
    // the byte stream for stretches), but it converts an indefinite hang —
    // which would wedge the shared `networkOp` state forever — into a
    // bounded failure. HTTP(S) transports only; inert for SSH.
    cmd.arg("-c").arg("http.lowSpeedLimit=1000");
    cmd.arg("-c").arg("http.lowSpeedTime=600");
    if ssh_command.is_none() && identity_id.is_some() {
        cmd.arg("-c").arg(NO_CREDENTIAL_HELPERS);
    }
    if let Some(r) = repo {
        cmd.arg("-C").arg(r);
        crate::exec_policy::permit(&mut cmd, r);
    }
    // `--progress` directly after the subcommand: git suppresses progress when
    // stderr isn't a terminal unless told otherwise.
    let wants_progress = matches!(args.first(), Some(&"fetch" | &"pull" | &"push"))
        && PROGRESS_SINK.with(|s| s.borrow().is_some());
    match args.split_first() {
        Some((sub, rest)) if wants_progress => {
            cmd.arg(sub).arg("--progress").args(rest);
        }
        _ => {
            cmd.args(args);
        }
    }
    cmd.stdin(Stdio::null());

    // Held until git has exited: the shim reads this operation's ledger.
    let mut _askpass_session = None;
    crate::ssh_prompt::configure_ssh(&mut cmd, ssh_command, repo);
    if ssh_command.is_some() {
        // SshKey identity: drive SSH transport with the user's chosen key. No
        // credential askpass, which keeps a misclassified HTTPS retry from looking
        // up a token that doesn't exist. ssh's own prompts are `configure_ssh`'s.
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    } else if let Some(id) = identity_id {
        let origins = authorized_origins(repo, args, remote_url);
        _askpass_session = Some(askpass::apply_askpass_env(&mut cmd, id, &origins)?);
        // Suppress terminal prompts entirely — if the shim can't supply, fail
        // loudly so the UI surfaces the recovery banner.
        cmd.env("GIT_TERMINAL_PROMPT", "0");
    }

    // Taken for the run, so a sink can't be re-entered and is put back afterwards.
    let mut sink = if wants_progress {
        PROGRESS_SINK.with(|s| s.borrow_mut().take())
    } else {
        None
    };
    let run = run_captured(
        &mut cmd,
        NETWORK_OP_DEADLINE,
        sink.as_mut().map(|s| s.as_mut() as &mut dyn FnMut(&str)),
    );
    if sink.is_some() {
        PROGRESS_SINK.with(|s| *s.borrow_mut() = sink);
    }
    let out = run?;
    if out.success {
        return Ok(String::from_utf8_lossy(&out.stdout).into_owned());
    }
    if out.timed_out {
        return Err(AppError::Git(format!(
            "git {} was stopped after {} hours without finishing.",
            args.join(" "),
            NETWORK_OP_DEADLINE.as_secs() / 3600
        )));
    }

    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let trimmed = stderr.trim();
    if let Some((scheme, hint)) = classify_git_failure(trimmed) {
        return Err(AppError::GitAuth {
            raw: trimmed.to_string(),
            scheme,
            hint,
            operation: operation.to_string(),
            remote_url: remote_url.map(str::to_string),
        });
    }
    Err(AppError::Git(format!(
        "git {} failed: {}",
        args.join(" "),
        trimmed
    )))
}

/// Inspect a git stderr to see if it looks like an auth failure. Returns
/// `None` for anything we don't recognise so callers fall back to plain
/// `AppError::Git`.
pub fn classify_git_failure(stderr: &str) -> Option<(AuthScheme, AuthHint)> {
    let s = stderr.to_ascii_lowercase();
    // TLS first — these would otherwise be misclassified as auth failures
    // because git often reports "could not read Username" after a TLS abort.
    if s.contains("ssl certificate problem")
        || s.contains("ssl: certificate verify failed")
        || s.contains("unable to get local issuer certificate")
        || s.contains("self-signed certificate")
        || s.contains("self signed certificate")
        || s.contains("certificate has expired")
        || s.contains("server certificate verification failed")
    {
        return Some((AuthScheme::Https, AuthHint::TlsCertInvalid));
    }
    // SSH-side patterns first — they shouldn't match the HTTP patterns below.
    // A changed key before the generic "verification failed" that ends the same
    // message: one is a question for the user, the other is a refusal.
    if s.contains("remote host identification has changed")
        || s.contains("possible dns spoofing")
    {
        return Some((AuthScheme::Ssh, AuthHint::SshHostKeyChanged));
    }
    if s.contains("permission denied (publickey)")
        || s.contains("host key verification failed")
    {
        return Some((AuthScheme::Ssh, AuthHint::SshPubkey));
    }
    // GitHub refuses pushes touching `.github/workflows/` from a token without
    // the `workflow` scope. Authentication succeeded, so no 401/403 appears —
    // without this the push looks like a transport failure and gets the
    // reconcile banner instead of a re-sign-in prompt.
    if s.contains("without `workflow` scope")
        || s.contains("refusing to allow an oauth app")
        || s.contains("refusing to allow a personal access token")
    {
        return Some((AuthScheme::Https, AuthHint::InsufficientScope));
    }
    // SSO next: GitHub's SAML refusal also ends in a 403.
    if s.contains("saml sso") {
        return Some((AuthScheme::Https, AuthHint::SamlRequired));
    }
    // Authentication worked and the forge said no. git's HTTP transport words
    // this "returned error: 403", which the `http 403` check below never sees.
    // Reconciling it would only offer retries that can't help.
    let denied = s.contains("permission to ") && s.contains(" denied to ");
    if denied || s.contains("returned error: 403") {
        let scheme = if s.contains("could not read from remote repository") {
            AuthScheme::Ssh
        } else {
            AuthScheme::Https
        };
        return Some((scheme, AuthHint::PermissionDenied));
    }
    if s.contains("terminal prompts disabled") {
        return Some((AuthScheme::Https, AuthHint::TerminalPromptsDisabled));
    }
    if s.contains("could not read username") || s.contains("could not read password") {
        return Some((AuthScheme::Https, AuthHint::NoCredentials));
    }
    if s.contains("http 401")
        || s.contains("http/2 401")
        || s.contains("authentication failed")
        || s.contains("bad credentials")
        || s.contains("invalid username or password")
        || s.contains("remote: http basic: access denied")
        || s.contains("token_expired")
        // git-lfs 3.7+ when its credential attempts run out on a refused token.
        || s.contains("too many authentication attempts")
    {
        return Some((AuthScheme::Https, AuthHint::BadCredentials));
    }
    if s.contains("http 403")
        || s.contains("http/2 403")
        || s.contains("insufficient scope")
        || s.contains("resource not accessible")
    {
        return Some((AuthScheme::Https, AuthHint::InsufficientScope));
    }
    // Forgejo/Gitea "repository does not exist or you do not have access".
    if s.contains("repository does not exist") && s.contains("access") {
        return Some((AuthScheme::Https, AuthHint::NoCredentials));
    }
    None
}

/// Best-effort host extraction from a git remote URL. Shares its scheme
/// dispatch with `owner_repo_path` and `derive_web_url`.
///
/// **`ssh://` is tested BEFORE the scp-like form.** An `ssh://user@host:22/p`
/// URL contains both `@` and `:`, so a scp-first parser claims it and turns
/// the port into the first path segment.
///
/// The result is a **bare host, port stripped** — this string is a *lookup
/// key*, not an endpoint. It is compared against hosts stored by the sign-in,
/// custom-host and trusted-host panes, all of which normalise through
/// `src/lib/host.ts` and drop the port; keeping it here would make every one
/// of those lookups miss on a non-default-port forge (provider kind, identity
/// host-match, repo visibility, TLS trust, push host-mismatch). Supporting a
/// forge on a custom port needs a coordinated read+write change plus a config
/// migration. When you need a browsable *endpoint* rather
/// than a key, use `web_host_from_url`.
pub fn extract_host_from_url(git_url: &str) -> Option<String> {
    let s = git_url.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(rest) = s.strip_prefix("ssh://") {
        let after_user = rest.split_once('@').map(|(_, r)| r).unwrap_or(rest);
        let host_port = after_user.split('/').next().unwrap_or("");
        let host = host_port.split(':').next().unwrap_or("");
        if host.is_empty() {
            return None;
        }
        return Some(host.to_ascii_lowercase());
    }
    for scheme in ["https://", "http://", "git://"] {
        if let Some(rest) = s.strip_prefix(scheme) {
            let host = rest.split('/').next().unwrap_or("");
            // Drop any `user:token@` userinfo, then the `:port`.
            let host = host.split('@').next_back().unwrap_or(host);
            let host = host.split(':').next().unwrap_or(host);
            if host.is_empty() {
                return None;
            }
            return Some(host.to_ascii_lowercase());
        }
    }
    // scp-like: [user@]host:owner/repo.git (no scheme). scp syntax has no
    // port field — the ':' introduces the path.
    if !s.contains("://") {
        if let Some((_, rest)) = s.split_once('@') {
            if let Some((host, _path)) = rest.split_once(':') {
                if !host.contains('/') && !host.is_empty() {
                    return Some(host.to_ascii_lowercase());
                }
            }
        }
    }
    None
}

/// A remote URL with any secret in its userinfo removed, for writing somewhere
/// that outlives this machine (the layout export). For http(s) and git:// the
/// whole userinfo goes — `https://oauth2:<token>@host/…` is the shape our own
/// GitLab rule produces, and even a bare username there is usually a token
/// login. For `ssh://user:pass@` only the password goes, because the user is
/// what the server authenticates the key against. scp-like `user@host:path`
/// has no password field and is returned unchanged, as are local paths.
pub fn strip_url_credentials(git_url: &str) -> String {
    let s = git_url.trim();
    let Some((scheme, rest)) = s.split_once("://") else {
        return s.to_string();
    };
    let (authority, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, ""),
    };
    let Some((userinfo, host)) = authority.rsplit_once('@') else {
        return s.to_string();
    };
    if scheme.eq_ignore_ascii_case("ssh") {
        let user = userinfo.split(':').next().unwrap_or("");
        if user.is_empty() {
            return format!("{scheme}://{host}{path}");
        }
        return format!("{scheme}://{user}@{host}{path}");
    }
    format!("{scheme}://{host}{path}")
}

/// Host **as a browsable endpoint**: like `extract_host_from_url`, but an
/// http(s) port is preserved because a forge served on `:3000` really is
/// reached there. Deliberately not used for lookup keys (see above), and
/// deliberately not applied to the ssh forms — an SSH port says nothing
/// about where the web UI answers.
fn web_host_from_url(git_url: &str) -> Option<String> {
    let s = git_url.trim();
    for scheme in ["https://", "http://"] {
        if let Some(rest) = s.strip_prefix(scheme) {
            let host = rest.split('/').next().unwrap_or("");
            let host = host.split('@').next_back().unwrap_or(host);
            if host.is_empty() {
                return None;
            }
            return Some(host.to_ascii_lowercase());
        }
    }
    extract_host_from_url(s)
}

/// Host of an **http(s)** remote URL; `None` for ssh://, scp-like, git://,
/// and local paths. The scheme gate is load-bearing for identity inference:
/// stored identity hosts describe HTTPS token/password auth, and matching
/// them against an ssh remote would pick a Token identity whose askpass
/// credentials ssh never consults — ssh remotes must keep today's behavior.
pub fn extract_https_host_from_url(git_url: &str) -> Option<String> {
    let s = git_url.trim();
    if !(s.starts_with("https://") || s.starts_with("http://")) {
        return None;
    }
    extract_host_from_url(s)
}

/// The `<owner>/<repo>` path of a remote URL (for GitLab, the full nested
/// project path), with a `.git` suffix stripped. `None` if unparseable. Mirrors
/// `derive_web_url`'s scheme handling but returns just the path after the host.
pub fn owner_repo_path(git_url: &str) -> Option<String> {
    let s = git_url.trim();
    if s.is_empty() {
        return None;
    }
    let clean = |p: &str| -> Option<String> {
        let p = p.trim_start_matches('/').trim_end_matches('/');
        let p = p.strip_suffix(".git").unwrap_or(p);
        if p.is_empty() {
            None
        } else {
            Some(p.to_string())
        }
    };
    // ssh://[user@]host[:port]/path — checked before the scp form, since these
    // also contain '@'/':' and would otherwise be misparsed by it.
    if let Some(rest) = s.strip_prefix("ssh://") {
        let after_user = rest.split_once('@').map(|(_, r)| r).unwrap_or(rest);
        if let Some((_, path)) = after_user.split_once('/') {
            return clean(path);
        }
    }
    // http(s):// / git:// host/path
    for scheme in ["https://", "http://", "git://"] {
        if let Some(rest) = s.strip_prefix(scheme) {
            if let Some((_, path)) = rest.split_once('/') {
                return clean(path);
            }
        }
    }
    // scp-like: git@host:owner/repo.git (no scheme).
    if !s.contains("://") {
        if let Some((_, rest)) = s.split_once('@') {
            if let Some((host, path)) = rest.split_once(':') {
                if !host.contains('/') && !host.is_empty() && !path.is_empty() {
                    return clean(path);
                }
            }
        }
    }
    None
}

// Force the `config` and `AuthMethod` imports to be "used" — they're consumed
// by callers via downstream commands but rustc warns when the module-level
// imports themselves aren't referenced inside git_cli.rs. The two-line
// dead-code marker keeps the imports honest without scattering #[allow].
#[allow(dead_code)]
fn _config_link(_a: &AuthMethod, _b: &config::Config) {}

pub fn init_repo(path: &Path) -> AppResult<()> {
    if !path.exists() {
        return Err(AppError::InvalidPath(format!(
            "path does not exist: {}",
            path.display()
        )));
    }
    if !path.is_dir() {
        return Err(AppError::InvalidPath(format!(
            "not a directory: {}",
            path.display()
        )));
    }
    if path.join(".git").exists() {
        return Ok(()); // already a repo — idempotent success
    }
    let out = git_command()
        .arg("init")
        .arg(path)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git init failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct BranchInfo {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    /// The configured upstream, which git keeps reporting after the remote
    /// ref is deleted. Read it together with `upstream_gone`.
    pub upstream: Option<String>,
    /// The configured upstream no longer exists on the remote — git's
    /// `[gone]` marker. The usual cause is someone merging and deleting your
    /// branch server-side, which leaves the branch looking published when
    /// there is nothing left to pull.
    pub upstream_gone: bool,
    /// Commits ahead of / behind the upstream, from the same
    /// `%(upstream:track)` read. `None` when there is no upstream, or when
    /// the two have not diverged in that direction.
    pub ahead: Option<u32>,
    pub behind: Option<u32>,
    pub last_commit_sha: Option<String>,
    pub last_commit_subject: Option<String>,
    pub last_commit_timestamp: Option<String>,
}

/// Parse git's `%(upstream:track)` field: `[gone]`, `[ahead 3]`,
/// `[behind 2]`, `[ahead 1, behind 4]`, or empty when in sync.
fn parse_upstream_track(track: &str) -> (bool, Option<u32>, Option<u32>) {
    let t = track.trim();
    if t.is_empty() {
        return (false, None, None);
    }
    let inner = t.trim_start_matches('[').trim_end_matches(']');
    if inner == "gone" {
        return (true, None, None);
    }
    let mut ahead = None;
    let mut behind = None;
    for part in inner.split(',') {
        let part = part.trim();
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.trim().parse::<u32>().ok();
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.trim().parse::<u32>().ok();
        }
    }
    (false, ahead, behind)
}

#[derive(Debug, Clone, Serialize)]
pub struct RemoteInfo {
    pub name: String,
    pub fetch_url: Option<String>,
    /// All push URLs configured for the remote — git natively supports
    /// multiple push URLs per remote (via `git remote set-url --add --push`).
    pub push_urls: Vec<String>,
    /// Best-effort derived web URL for a "Open in browser" action.
    pub web_url: Option<String>,
}

const ON_DEMAND: &str = "--recurse-submodules=on-demand";

/// Whether to pass recursion ourselves. Only when the user hasn't said anything:
/// a `submodule.recurse` or `fetch.recurseSubmodules` of either value is theirs to
/// have, and passing our flag would override it because the command line wins.
fn submodule_recursion_is_ours(repo: &Path, fetch_key: &str) -> bool {
    config_value(repo, "submodule.recurse").is_none() && config_value(repo, fetch_key).is_none()
}

/// `git clone` has no repository to read yet, so only global config can object.
pub(crate) fn clone_recursion_allowed() -> bool {
    let out = git_command()
        .args(["config", "--global", "--type=bool", "--get", "submodule.recurse"])
        .stdin(Stdio::null())
        .output();
    !matches!(out, Ok(o) if String::from_utf8_lossy(&o.stdout).trim() == "false")
}

/// The branch `ls-remote --symref <remote> HEAD` says HEAD points at. `None` when
/// the server didn't advertise one: empty repository, detached HEAD, dumb HTTP.
pub fn parse_symref_head(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let (reference, name) = line.split_once('\t')?;
        if name.trim() != "HEAD" {
            return None;
        }
        let branch = reference.strip_prefix("ref:")?.trim().strip_prefix("refs/heads/")?;
        (!branch.is_empty()).then(|| branch.to_string())
    })
}

/// What origin itself says its default branch is.
pub fn remote_default_branch(
    repo: &Path,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<Option<String>> {
    let out = run_git_network(
        Some(repo),
        &["ls-remote", "--symref", "origin", "HEAD"],
        "fetch",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )?;
    Ok(parse_symref_head(&out))
}

/// What this checkout last recorded as origin's default branch. Can be missing,
/// and stale, which is why the remote is asked first.
pub fn local_origin_head(repo: &Path) -> Option<String> {
    run_git(repo, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        .ok()
        .and_then(|s| s.trim().strip_prefix("origin/").map(str::to_string))
        .filter(|s| !s.is_empty())
}

/// A name usable as a branch. Goes to git as an argument and into a refspec.
pub fn check_branch_name(repo: &Path, name: &str) -> AppResult<()> {
    if name.is_empty()
        || name.starts_with('-')
        || run_git(repo, &["check-ref-format", "--branch", name]).is_err()
    {
        return Err(AppError::Git(format!("\"{name}\" isn't a valid branch name.")));
    }
    Ok(())
}

/// Fetch one of origin's branches into its tracking ref. The explicit refspec means
/// this works in a single-branch clone, where git's configured one wouldn't.
pub fn fetch_origin_branch(
    repo: &Path,
    branch: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    check_branch_name(repo, branch)?;
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    run_git_network(
        Some(repo),
        &["fetch", "origin", &refspec],
        "fetch",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

/// Send this branch's pushes to `remote`, leaving where it pulls from alone.
pub fn set_branch_push_remote(repo: &Path, branch: &str, remote: &str) -> AppResult<()> {
    run_git(repo, &["config", &format!("branch.{branch}.pushRemote"), remote])?;
    Ok(())
}

pub fn fetch(
    repo: &Path,
    remote: Option<&str>,
    prune: bool,
    fetch_tags: bool,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let mut args: Vec<&str> = vec!["fetch"];
    if prune {
        args.push("--prune");
    }
    if fetch_tags {
        // `--force` because tags do move: CI's rolling `v<version>-dev`
        // prerelease re-points its tag on every develop push. Since git 2.20
        // fetch refuses to update an existing tag without it, and that one
        // "would clobber existing tag" rejection fails the whole fetch even
        // though every branch updated. Branch refspecs are `+` already, so
        // this only changes tags — and only ones the remote also has; a
        // local-only tag is never touched.
        args.push("--tags");
        args.push("--force");
    }
    if submodule_recursion_is_ours(repo, "fetch.recurseSubmodules") {
        args.push(ON_DEMAND);
    }
    match remote {
        Some(r) => args.push(r),
        None => args.push("--all"),
    }
    run_git_network(
        Some(repo),
        &args,
        "fetch",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

pub fn pull(
    repo: &Path,
    autostash: bool,
    // Reconcile strategy for diverged branches: "merge" (--no-rebase),
    // "rebase" (--rebase), "ff-only" (--ff-only), or None to let git's config
    // decide (errors on divergence when unset — the UI passes an explicit choice).
    strategy: Option<&str>,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let mut args: Vec<&str> = vec!["pull"];
    if autostash {
        args.push("--autostash");
    }
    match strategy {
        Some("merge") => args.push("--no-rebase"),
        Some("rebase") => args.push("--rebase"),
        Some("ff-only") => args.push("--ff-only"),
        _ => {}
    }
    if submodule_recursion_is_ours(repo, "fetch.recurseSubmodules") {
        args.push(ON_DEMAND);
    }
    run_git_network(
        Some(repo),
        &args,
        "pull",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

pub fn push(
    repo: &Path,
    remote: Option<&str>,
    branch: Option<&str>,
    force_with_lease: bool,
    set_upstream: bool,
    // Ship annotated tags reachable from the pushed commits alongside the
    // push. Gitsktop creates tags annotated precisely so this works;
    // lightweight tags made outside the app don't ride along (same
    // limitation GitHub Desktop has). Not applied to push_refspec — tags
    // ride the next normal push, never a chunked recovery.
    follow_tags: bool,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let mut args: Vec<&str> = vec!["push"];
    if set_upstream {
        args.push("-u");
    }
    if force_with_lease {
        args.push("--force-with-lease");
    }
    if follow_tags {
        args.push("--follow-tags");
    }
    if let Some(r) = remote {
        args.push(r);
    }
    if let Some(b) = branch {
        args.push(b);
    }
    run_git_network(
        Some(repo),
        &args,
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

pub fn current_head_sha(repo: &Path) -> AppResult<String> {
    let s = run_git(repo, &["rev-parse", "HEAD"])?;
    Ok(s.trim().to_string())
}

/// True if the repo has at least one commit reachable from HEAD. False for an
/// unborn HEAD (freshly `git init`'d / empty clone). Uses `--quiet` so the
/// command stays silent on the expected failure.
pub fn has_head_commit(repo: &Path) -> bool {
    run_git(repo, &["rev-parse", "--verify", "--quiet", "HEAD"])
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
}

/// Push a raw refspec (e.g. `<sha>:refs/heads/master`) to a remote. Used by the
/// chunked-push recovery path to fast-forward the remote ref one batch at a
/// time. Never pass a force refspec here — chunking is fast-forward only.
pub fn push_refspec(
    repo: &Path,
    remote: &str,
    refspec: &str,
    // `Some("refs/heads/<branch>:<expected-old-sha>")` makes this a forced
    // (non-fast-forward) update guarded by a lease — used for the FIRST chunk of
    // a chunked force-push, which must move the ref off a diverged remote tip.
    // Later chunks pass `None` (they fast-forward the ref we just planted).
    force_with_lease: Option<&str>,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let lease_arg = force_with_lease.map(|l| format!("--force-with-lease={l}"));
    let mut args: Vec<&str> = vec!["push"];
    if let Some(l) = lease_arg.as_deref() {
        args.push(l);
    }
    args.push(remote);
    args.push(refspec);
    run_git_network(
        Some(repo),
        &args,
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

/// Enumerate commits in `range` in **reverse topological order** (oldest first,
/// every commit after all its ancestors). `range` is `<remoteSha>..HEAD` for an
/// existing branch or `HEAD` for a first publish. Topo order is load-bearing:
/// it guarantees every prefix of the list is ancestor-closed, so pushing the
/// Nth commit only uploads objects already implied by earlier chunks (a plain
/// `--reverse` / date order could make a chunk drag in an unpushed merge
/// second-parent).
pub fn rev_list_pending(repo: &Path, range: &str) -> AppResult<Vec<String>> {
    let out = run_git(repo, &["rev-list", "--topo-order", "--reverse", range])?;
    Ok(out.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

/// True when `maybe_ancestor` is an ancestor of `descendant` (i.e. advancing
/// the ref would be a fast-forward). The chunked-push fast-forward gate: if the
/// remote tip is NOT an ancestor of HEAD the branch has diverged and chunking
/// must bail rather than force.
pub fn is_ancestor(repo: &Path, maybe_ancestor: &str, descendant: &str) -> AppResult<bool> {
    let mut cmd = git_in(repo);
    cmd
        .args(["merge-base", "--is-ancestor", maybe_ancestor, descendant])
        .stdin(Stdio::null());
    let status = cmd.status()?;
    Ok(status.success())
}

pub fn revert_create_commit(repo: &Path, sha: &str, author_name: Option<&str>, author_email: Option<&str>) -> AppResult<()> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    // A merge commit needs an explicit mainline or git refuses with
    // "is a merge but no -m option was given". Revert against the first
    // parent, same convention as cherry_pick_multi.
    let parents = run_git(repo, &["rev-list", "--parents", "-n", "1", sha])?;
    let is_merge = parents.split_whitespace().count() > 2;
    let mut cmd = git_in(repo);
    cmd.arg("revert").arg("--no-edit");
    if is_merge {
        cmd.args(["-m", "1"]);
    }
    cmd.arg(sha).stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git revert failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

pub fn cherry_pick(
    repo: &Path,
    sha: &str,
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<()> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    let mut cmd = git_in(repo);
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("cherry-pick").arg(sha).stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git cherry-pick failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

/// Refuse before an operation that creates commits when git has no one to
/// record as their author or committer.
///
/// With no identity from the app, git falls back to `user.name` / `user.email`
/// and stops with "Please tell me who you are" when there are none. In a
/// rebase or a multi-commit cherry-pick that stop leaves the operation in
/// progress, and since a conflict leaves the same state, it used to come back as
/// a pause: the conflict banner over a branch half rewritten, with nothing to
/// resolve. Asking first means nothing has started. `git var` applies git's own
/// rules (`user.useConfigOnly`, `GIT_*` in the environment, the auto-detected
/// fallback), so this refuses exactly when the commit would.
pub(crate) fn require_commit_identity(repo: &Path, from_app: bool) -> AppResult<()> {
    if from_app {
        return Ok(());
    }
    for var in ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"] {
        let out = git_in(repo)
            .args(["var", var])
            .stdin(Stdio::null())
            .output()?;
        if !out.status.success() {
            return Err(AppError::Git(NO_COMMIT_IDENTITY.to_string()));
        }
    }
    Ok(())
}

/// What the user sees for `require_commit_identity`. Says what to do, in the app first.
pub const NO_COMMIT_IDENTITY: &str = "Git doesn't know whose name to put on the new commits. \
Set a default identity for this workspace (Options → Identities), or set user.name and \
user.email in git config, then try again. Nothing was changed.";

/// Cherry-pick multiple commits onto the current branch in one git
/// invocation. SHAs should already be in apply order (oldest first).
/// `--keep-redundant-commits` keeps picks that resolve to empty commits
/// visible instead of failing; `-m 1` lets merge commits be picked against
/// their first-parent diff.
///
/// A **conflict pauses**; only a hard failure aborts. See `SequencerOutcome`.
pub fn cherry_pick_multi(
    repo: &Path,
    shas: &[String],
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<SequencerOutcome> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    if shas.is_empty() {
        return Err(AppError::Git("cherry_pick_multi: no commits given".into()));
    }
    let mut cmd = git_in(repo);
    apply_sign_flags(&mut cmd, sign);
    // `--keep-redundant-commits`, not `--empty=keep`. They mean the same
    // thing, but `--empty` for cherry-pick only arrived in git 2.45 (May
    // 2024) — on anything older, including the git that ships with Ubuntu
    // 24.04, the flag is a *usage* error, so multi-commit cherry-pick failed
    // outright and showed the user a page of git's own help text. The older
    // spelling is still accepted by current git.
    cmd.arg("cherry-pick")
        .arg("--keep-redundant-commits")
        .arg("-m")
        .arg("1");
    for sha in shas {
        cmd.arg(sha);
    }
    cmd.stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output()?;
    if !out.status.success() {
        // A conflict leaves git's sequencer state on disk and is the case
        // worth keeping: earlier commits in the run already applied, and
        // aborting would throw them away without saying so.
        if sequencer_in_progress(repo) {
            return Ok(SequencerOutcome::paused());
        }
        let _ = run_git(repo, &["cherry-pick", "--abort"]);
        return Err(AppError::Git(format!(
            "git cherry-pick failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(SequencerOutcome::done(current_head_sha(repo)?))
}

/// Cherry-pick a set of commits onto `target_branch`. Pre-checks the
/// working tree is clean, switches to the target branch, then runs the
/// multi cherry-pick. On a hard failure the cherry-pick is aborted and the
/// original branch is restored; on a **conflict** the user is deliberately
/// left standing on the target branch, because that is where the resolution
/// has to happen and git would refuse to switch away mid-sequence anyway.
///
/// For the simple "current branch" case, the UI calls cherry_pick_multi
/// directly. This wrapper is invoked when the user picked a different
/// branch in the dialog.
pub fn cherry_pick_to_branch(
    repo: &Path,
    target_branch: &str,
    shas: &[String],
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<SequencerOutcome> {
    if shas.is_empty() {
        return Err(AppError::Git(
            "cherry_pick_to_branch: no commits given".into(),
        ));
    }
    // Before the switch, so a refusal doesn't move the user between branches.
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    // Refuse if the working tree isn't clean — switching would either
    // fail or carry dirty changes onto the target branch.
    let status = get_repo_status(repo)?;
    if !status.working_tree_clean {
        return Err(AppError::Git(
            "Working tree is not clean. Commit, stash, or discard changes before cherry-picking to a different branch.".into(),
        ));
    }
    let original_branch = status.current_branch.clone();
    let on_target = original_branch.as_deref() == Some(target_branch);
    if !on_target {
        switch_branch(repo, target_branch)?;
    }
    let result = cherry_pick_multi(repo, shas, author_name, author_email, sign);
    if result.is_err() && !on_target {
        if let Some(orig) = original_branch {
            // Best-effort: get the user back to where they started. Only for a
            // hard failure — a conflicted pick must stay put.
            let _ = switch_branch(repo, &orig);
        }
    }
    result
}

/// Write `content` to a unique file in the OS temp dir. Used by squash /
/// reorder to stage the todo + commit-message files we feed git via its
/// sequence-editor / editor env hooks. Caller is responsible for
/// removing the file when done.
fn write_temp_file(prefix: &str, content: &str) -> AppResult<std::path::PathBuf> {
    let dir = std::env::temp_dir();
    let name = format!("gitsktop-{}-{}.tmp", prefix, Uuid::new_v4());
    let path = dir.join(name);
    let mut f = std::fs::File::create(&path)?;
    f.write_all(content.as_bytes())?;
    Ok(path)
}

/// POSIX shell-quote `s` so it can be embedded in a `sh -c` string. Used
/// to safely build `sequence.editor=cat <path> >` even when the temp
/// path has spaces or unusual characters.
fn shell_quote(s: &str) -> String {
    match shlex::try_quote(s) {
        Ok(cow) => cow.into_owned(),
        // shlex rejects strings with control chars (NUL etc.); fall
        // back to manual single-quoting which is correct for any
        // printable path on POSIX.
        Err(_) => format!("'{}'", s.replace('\'', "'\\''")),
    }
}

/// List the commits in `<base>..HEAD` oldest-first as `(sha, summary)`
/// pairs. Used by the squash/reorder todo generators.
fn list_range_oldest_first(repo: &Path, base: &str) -> AppResult<Vec<(String, String)>> {
    list_range_from(repo, Some(base))
}

/// The same, with `None` meaning "from the root commit" — the case
/// `<base>..HEAD` cannot express, because the root has no parent to name.
fn list_range_from(repo: &Path, base: Option<&str>) -> AppResult<Vec<(String, String)>> {
    let range = base.map(|b| format!("{}..HEAD", b));
    let mut args = vec!["log", "--reverse", "--no-merges", "--format=%H%x09%s"];
    match range.as_deref() {
        Some(r) => args.push(r),
        None => args.push("HEAD"),
    }
    let out = run_git(repo, &args)?;
    let mut result = Vec::new();
    for line in out.lines() {
        if let Some((sha, summary)) = line.split_once('\t') {
            result.push((sha.to_string(), summary.to_string()));
        } else if !line.is_empty() {
            result.push((line.to_string(), String::new()));
        }
    }
    Ok(result)
}

/// Refuse a history rewrite when `base..HEAD` contains a merge commit.
/// The injected rebase todo is built with `--no-merges`, so replaying it
/// would silently drop the merge and linearize both sides of it —
/// flattened topology with no warning.
fn ensure_no_merges_in_range(repo: &Path, base: &str, op: &str) -> AppResult<()> {
    ensure_no_merges_from(repo, Some(base), op)
}

fn ensure_no_merges_from(repo: &Path, base: Option<&str>, op: &str) -> AppResult<()> {
    let spec = match base {
        Some(b) => format!("{}..HEAD", b),
        None => "HEAD".to_string(),
    };
    let merges = run_git(repo, &["rev-list", "--merges", &spec])?;
    if !merges.trim().is_empty() {
        return Err(AppError::Git(format!(
            "Cannot {} across a merge commit — rewriting this range would flatten the merge into linear history. Select commits below the merge instead.",
            op
        )));
    }
    Ok(())
}

/// Sort `selected_shas` into log order (oldest first) using a recent
/// HEAD window. Returns an error if any sha isn't found within that
/// window. The window is generous (1000 commits) so this should cover
/// any realistic multi-select on the loaded UI page.
fn sort_shas_by_log_order(
    repo: &Path,
    selected_shas: &[String],
    window: usize,
) -> AppResult<Vec<String>> {
    let win_arg = format!("-n{}", window);
    let log = run_git(
        repo,
        &["log", "--reverse", &win_arg, "--format=%H", "HEAD"],
    )?;
    let log_shas: Vec<&str> = log.lines().collect();
    let mut indexed: Vec<(usize, String)> = Vec::with_capacity(selected_shas.len());
    for sha in selected_shas {
        let idx = log_shas
            .iter()
            .position(|s| *s == sha.as_str())
            .ok_or_else(|| {
                AppError::Git(format!(
                    "Commit {} is not within the last {} commits on HEAD",
                    sha, window
                ))
            })?;
        indexed.push((idx, sha.clone()));
    }
    indexed.sort_by_key(|(i, _)| *i);
    Ok(indexed.into_iter().map(|(_, s)| s).collect())
}

/// Squash the selected commits into a single commit with `message`.
/// The oldest selected commit becomes the squash target; any later
/// selected commits are pulled adjacent to it via interactive rebase
/// (matching GitHub Desktop's "squash N commits" behaviour). Non-selected
/// commits in the rebased range are preserved in their original order.
///
/// Mechanism: generate a rebase-i todo file, then feed it to git via
/// `-c sequence.editor=cat <todo> >`, which git executes through
/// `/bin/sh -c` so the redirect overwrites the editor's target file.
/// The combined message is injected the same way via `GIT_EDITOR`.
/// On any failure mid-rebase, `git rebase --abort` is run so the repo
/// returns to its pre-op state.
pub fn squash_commits(
    repo: &Path,
    selected_shas: &[String],
    message: &str,
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<SequencerOutcome> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    if selected_shas.len() < 2 {
        return Err(AppError::Git(
            "Squash requires at least two commits.".into(),
        ));
    }
    let sorted = sort_shas_by_log_order(repo, selected_shas, 1000)?;
    let target = sorted[0].clone();
    let rest: Vec<String> = sorted[1..].to_vec();

    let parent = run_git(repo, &["rev-parse", &format!("{}^", target)])?
        .trim()
        .to_string();
    ensure_no_merges_in_range(repo, &parent, "squash")?;
    let range = list_range_oldest_first(repo, &parent)?;

    let pending: std::collections::HashSet<&str> =
        rest.iter().map(|s| s.as_str()).collect();
    let mut todo = String::new();
    let mut emitted_target = false;
    // Picks emitted after the squash group — lets us name the squashed
    // commit afterwards as HEAD~picks_after (every entry is a rewritten
    // replay, so the offset is exact).
    let mut picks_after: usize = 0;
    for (sha, summary) in &range {
        if sha == &target {
            todo.push_str(&format!("pick {} {}\n", sha, summary));
            for s in &rest {
                let s_summary = range
                    .iter()
                    .find(|(rs, _)| rs == s)
                    .map(|(_, ss)| ss.as_str())
                    .unwrap_or("");
                todo.push_str(&format!("squash {} {}\n", s, s_summary));
            }
            emitted_target = true;
        } else if pending.contains(sha.as_str()) {
            // Pulled up next to the squash target above; skip in place.
            continue;
        } else {
            todo.push_str(&format!("pick {} {}\n", sha, summary));
            if emitted_target {
                picks_after += 1;
            }
        }
    }
    if !emitted_target {
        return Err(AppError::Git(
            "Squash target was not found in HEAD ancestry.".into(),
        ));
    }

    let todo_path = write_temp_file("squash-todo", &todo)?;
    let msg_path = write_temp_file("squash-msg", message)?;
    let todo_q = shell_quote(&todo_path.to_string_lossy());
    let msg_q = shell_quote(&msg_path.to_string_lossy());

    let mut cmd = git_in(repo);
    cmd
        .arg("-c")
        .arg(format!("sequence.editor=cat {} >", todo_q));
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("rebase")
        .arg("-i")
        .arg(&parent)
        .env("GIT_EDITOR", format!("cat {} >", msg_q))
        // GIT_SEQUENCE_EDITOR in the user's env would override our -c
        // flag; clear it so our todo is the one that lands.
        .env_remove("GIT_SEQUENCE_EDITOR")
        .stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output();
    let _ = std::fs::remove_file(&todo_path);
    let _ = std::fs::remove_file(&msg_path);
    let out = out?;
    if !out.status.success() {
        if rebase_in_progress(repo) {
            // Paused replaying one of the picks. `picks_after` cannot be
            // resolved yet — there is no finished history to count back
            // through — so the caller reloads the log once the user finishes.
            return Ok(SequencerOutcome::paused());
        }
        let _ = run_git(repo, &["rebase", "--abort"]);
        return Err(AppError::Git(format!(
            "git rebase (squash) failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let squashed = run_git(repo, &["rev-parse", &format!("HEAD~{}", picks_after)])?
        .trim()
        .to_string();
    Ok(SequencerOutcome::done(squashed))
}

/// What to do with one commit in an interactive rebase.
///
/// Deliberately smaller than git's own todo vocabulary. `exec` as a
/// *user-supplied* action is not here: it runs arbitrary shell in the
/// repository, needs its output surfaced somewhere, and turns a failed
/// command into a paused rebase the UI would have to explain. Recorded as a
/// rider rather than half-built.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TodoAction {
    /// Keep it as it is.
    Pick,
    /// Keep it, change its message.
    Reword,
    /// Keep it, then **stop** so the user can amend the tree. The rebase
    /// pauses exactly the way a conflict does, so the existing banner's
    /// Continue / Skip / Abort drives it with no new UI.
    Edit,
    /// Meld into the commit before it, and set that commit's message.
    Squash,
    /// Meld into the commit before it, discarding this message.
    Fixup,
    /// Remove it from history.
    Drop,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TodoEntry {
    pub sha: String,
    pub action: TodoAction,
    /// The new message for `Reword`, and the resulting commit's message for
    /// `Squash`. Ignored otherwise.
    pub message: Option<String>,
}

/// Messages for an in-flight rebase, on disk because a todo line cannot
/// carry a newline.
///
/// The directory outlives the `rebase` invocation on purpose: an `edit` entry
/// or a conflict *pauses* the rebase, and the `exec` lines further down the
/// todo still have to find their files when the user continues. It is removed
/// when the run finishes cleanly; a paused run that is never resumed leaves it
/// in the OS temp directory, which is the right place for something with that
/// lifetime.
struct MessageFiles {
    dir: std::path::PathBuf,
    count: usize,
}

impl MessageFiles {
    fn new() -> AppResult<Self> {
        let dir = std::env::temp_dir().join(format!("gitsktop-rebase-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir, count: 0 })
    }

    /// Write `message` and return the `exec` line that applies it to whatever
    /// commit the rebase has just produced.
    ///
    /// `git commit --amend -F <file>` rather than an editor: git invokes the
    /// editor once per reword with no way to tell it *which* reword it is, so
    /// feeding messages through `GIT_EDITOR` only works when there is exactly
    /// one. An `exec` line is addressed to a specific point in the todo.
    fn amend_line(&mut self, message: &str) -> AppResult<String> {
        let path = self.dir.join(format!("msg-{}", self.count));
        self.count += 1;
        std::fs::write(&path, message)?;
        Ok(format!(
            "exec git commit --amend --allow-empty -F {}\n",
            shell_quote(&path.to_string_lossy())
        ))
    }

    fn cleanup(&self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Run an interactive rebase with a per-commit action for each entry.
///
/// `entries` are in apply order (oldest first) and need not cover the whole
/// range: any commit between the oldest entry's parent and HEAD that is not
/// mentioned is picked unchanged, the same convention squash and reorder use.
///
/// **No editor is ever invoked.** The todo uses only `pick`, `edit`, `fixup`
/// and `drop`, and every message change is an `exec git commit --amend -F`
/// line. `reword` and `squash` in git's own vocabulary both open an editor,
/// and there is no way to tell that editor which of several commits it is
/// being run for — so a `squash` becomes a `fixup` followed by an amend, which
/// gives exactly the same history with the message under our control.
///
/// An `Edit` entry pauses the rebase. That is not a failure and is reported as
/// `conflicted: true`, because from the UI's point of view it is the same
/// state: git is stopped mid-sequence and the banner's Continue finishes it.
pub fn rebase_todo(
    repo: &Path,
    entries: &[TodoEntry],
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<SequencerOutcome> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    if entries.is_empty() {
        return Err(AppError::Git("Nothing selected to rebase.".into()));
    }
    for e in entries {
        let needs_message = matches!(e.action, TodoAction::Reword | TodoAction::Squash);
        if needs_message && e.message.as_deref().map(str::trim).unwrap_or("").is_empty() {
            return Err(AppError::Git(format!(
                "{} needs a message.",
                match e.action {
                    TodoAction::Reword => "Reword",
                    _ => "Squash",
                }
            )));
        }
    }

    // The commit the rebase replays onto. Normally the oldest entry's parent,
    // but a squash or fixup on the *oldest* entry melds it into the commit
    // before it — so that commit has to be inside the range as a `pick`, and
    // the base moves one further back.
    let oldest = &entries[0].sha;
    let melds_first = matches!(entries[0].action, TodoAction::Squash | TodoAction::Fixup);
    let anchor = if melds_first {
        match run_git(repo, &["rev-parse", &format!("{}^", oldest)]) {
            Ok(p) => p.trim().to_string(),
            Err(_) => {
                return Err(AppError::Git(
                    "The oldest commit in the selection has nothing above it to meld into. Include the commit before it, or squash downward instead."
                        .into(),
                ))
            }
        }
    } else {
        oldest.clone()
    };
    // `None` when the anchor is the repository's first commit: it has no
    // parent to name, so the rebase runs `--root`. Rewording or dropping the
    // very first commit is a real thing to want, and `<sha>^..HEAD` cannot
    // express it.
    let base: Option<String> = run_git(repo, &["rev-parse", &format!("{}^", anchor)])
        .ok()
        .map(|p| p.trim().to_string());
    ensure_no_merges_from(repo, base.as_deref(), "rebase")?;
    let range = list_range_from(repo, base.as_deref())?;

    let by_sha: std::collections::HashMap<&str, &TodoEntry> =
        entries.iter().map(|e| (e.sha.as_str(), e)).collect();
    for e in entries {
        if !range.iter().any(|(sha, _)| sha == &e.sha) {
            return Err(AppError::Git(format!(
                "Commit {} is not in the range being rebased.",
                &e.sha[..e.sha.len().min(8)]
            )));
        }
    }

    let mut files = MessageFiles::new()?;
    let mut todo = String::new();
    let mut kept = 0usize;
    // Tracks whether any line so far produces a commit to meld *into*. A
    // squash or fixup at the very top of the todo is a git error with a
    // famously unhelpful message; catching it here says what to do instead.
    let mut has_preceding_commit = false;

    for (sha, summary) in &range {
        let action = by_sha.get(sha.as_str()).map(|e| e.action).unwrap_or(TodoAction::Pick);
        let message = by_sha.get(sha.as_str()).and_then(|e| e.message.as_deref());
        match action {
            TodoAction::Drop => {
                todo.push_str(&format!("drop {} {}\n", sha, summary));
            }
            TodoAction::Squash | TodoAction::Fixup => {
                if !has_preceding_commit {
                    files.cleanup();
                    return Err(AppError::Git(
                        "The oldest commit in the selection has nothing above it to meld into. Include the commit before it, or squash downward instead."
                            .into(),
                    ));
                }
                todo.push_str(&format!("fixup {} {}\n", sha, summary));
                kept += 1;
                if action == TodoAction::Squash {
                    // The combined message belongs to the commit this melded
                    // into, so it is applied straight after the meld. Two
                    // squashes in a row each amend; the later message wins.
                    todo.push_str(&files.amend_line(message.unwrap_or_default().trim())?);
                }
            }
            TodoAction::Edit => {
                todo.push_str(&format!("edit {} {}\n", sha, summary));
                kept += 1;
                has_preceding_commit = true;
            }
            TodoAction::Reword => {
                todo.push_str(&format!("pick {} {}\n", sha, summary));
                todo.push_str(&files.amend_line(message.unwrap_or_default().trim())?);
                kept += 1;
                has_preceding_commit = true;
            }
            TodoAction::Pick => {
                todo.push_str(&format!("pick {} {}\n", sha, summary));
                kept += 1;
                has_preceding_commit = true;
            }
        }
    }

    if kept == 0 {
        files.cleanup();
        return Err(AppError::Git(
            "That would drop every commit in the range. Reset the branch instead if that is what you want."
                .into(),
        ));
    }

    let todo_path = write_temp_file("rebase-todo", &todo)?;
    let todo_q = shell_quote(&todo_path.to_string_lossy());

    let mut cmd = git_in(repo);
    cmd
        .arg("-c")
        .arg(format!("sequence.editor=cat {} >", todo_q));
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("rebase").arg("-i");
    match base.as_deref() {
        Some(b) => {
            cmd.arg(b);
        }
        None => {
            cmd.arg("--root");
        }
    }
    cmd
        // Belt and braces: nothing in the generated todo should reach an
        // editor, but a conflict resolution path might, and a rebase that
        // blocks on a hidden editor looks like a hang.
        .env("GIT_EDITOR", ":")
        .env_remove("GIT_SEQUENCE_EDITOR")
        .stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output();
    let _ = std::fs::remove_file(&todo_path);
    let out = out?;

    if !out.status.success() {
        if rebase_in_progress(repo) {
            // Either a conflict or an `edit` entry doing its job. Both are the
            // same state to the UI, and the message files have to survive so
            // the exec lines below the stop can still find them.
            return Ok(SequencerOutcome::paused());
        }
        files.cleanup();
        return Err(AppError::Git(format!(
            "git rebase failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    // An `edit` entry stops with a zero exit — the rebase has not failed, it
    // is waiting. `rebase_in_progress` is the authority, not the exit code.
    if rebase_in_progress(repo) {
        return Ok(SequencerOutcome::paused());
    }
    files.cleanup();
    Ok(SequencerOutcome::done(current_head_sha(repo)?))
}

/// Reorder the given selected commits among their original log positions
/// using the user-supplied permutation. `sorted_original` is the
/// selection in log order (oldest first); `new_order` is the same set
/// in the user's desired order. Non-selected commits keep their position.
///
/// Example: selection (oldest→newest) is [A, B, C], user reorders to
/// [C, A, B]. At A's position we now pick C; at B's position we pick A;
/// at C's position we pick B.
pub fn reorder_commits(
    repo: &Path,
    sorted_original: &[String],
    new_order: &[String],
    author_name: Option<&str>,
    author_email: Option<&str>,
    sign: Option<&SignConfig>,
) -> AppResult<SequencerOutcome> {
    require_commit_identity(repo, author_name.is_some() && author_email.is_some())?;
    if sorted_original.len() < 2 {
        return Err(AppError::Git(
            "Reorder requires at least two commits.".into(),
        ));
    }
    if sorted_original.len() != new_order.len() {
        return Err(AppError::Git(
            "Reorder: new order length mismatch.".into(),
        ));
    }
    let original_set: std::collections::HashSet<&str> =
        sorted_original.iter().map(|s| s.as_str()).collect();
    for s in new_order {
        if !original_set.contains(s.as_str()) {
            return Err(AppError::Git(format!(
                "Reorder: commit {} is not part of the original selection.",
                s
            )));
        }
    }

    let oldest = &sorted_original[0];
    let parent = run_git(repo, &["rev-parse", &format!("{}^", oldest)])?
        .trim()
        .to_string();
    ensure_no_merges_in_range(repo, &parent, "reorder")?;
    let range = list_range_oldest_first(repo, &parent)?;

    // For commit at original position i (in log order), pick the new
    // SHA at new_order[i].
    let mut idx_by_sha: std::collections::HashMap<&str, usize> =
        std::collections::HashMap::new();
    for (i, s) in sorted_original.iter().enumerate() {
        idx_by_sha.insert(s.as_str(), i);
    }

    let mut todo = String::new();
    for (sha, summary) in &range {
        if let Some(&i) = idx_by_sha.get(sha.as_str()) {
            let new_sha = &new_order[i];
            let new_summary = range
                .iter()
                .find(|(rs, _)| rs == new_sha)
                .map(|(_, ss)| ss.as_str())
                .unwrap_or(summary.as_str());
            todo.push_str(&format!("pick {} {}\n", new_sha, new_summary));
        } else {
            todo.push_str(&format!("pick {} {}\n", sha, summary));
        }
    }

    let todo_path = write_temp_file("reorder-todo", &todo)?;
    let todo_q = shell_quote(&todo_path.to_string_lossy());

    let mut cmd = git_in(repo);
    cmd
        .arg("-c")
        .arg(format!("sequence.editor=cat {} >", todo_q));
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("rebase")
        .arg("-i")
        .arg(&parent)
        .env_remove("GIT_SEQUENCE_EDITOR")
        .stdin(Stdio::null());
    if let (Some(n), Some(e)) = (author_name, author_email) {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output();
    let _ = std::fs::remove_file(&todo_path);
    let out = out?;
    if !out.status.success() {
        if rebase_in_progress(repo) {
            return Ok(SequencerOutcome::paused());
        }
        let _ = run_git(repo, &["rebase", "--abort"]);
        return Err(AppError::Git(format!(
            "git rebase (reorder) failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(SequencerOutcome::done(current_head_sha(repo)?))
}

/// The outcome of a multi-commit sequencer operation — cherry-pick, squash,
/// reorder.
///
/// These used to return only a sha and treat *every* non-zero exit as a hard
/// failure, aborting so the working tree was restored. That threw away the
/// most valuable case: a conflict on the third of five commits, where the
/// first two applied cleanly and git is waiting for a resolution. Aborting
/// discarded that work silently and told the user their operation "failed".
///
/// A conflict is now a pause. `git`'s own state directory stays on disk,
/// `detect_operation` picks it up, and the existing conflict banner offers
/// continue / skip / abort — the same UI single-commit operations have always
/// had. Only a genuine failure still aborts.
#[derive(Debug, Clone, Serialize)]
pub struct SequencerOutcome {
    /// Paused on a conflict. There is no new HEAD yet; the user resolves and
    /// then continues, skips, or aborts.
    pub conflicted: bool,
    /// The resulting commit after a clean run. `None` when conflicted.
    pub head: Option<String>,
}

impl SequencerOutcome {
    fn done(head: String) -> Self {
        Self { conflicted: false, head: Some(head) }
    }
    fn paused() -> Self {
        Self { conflicted: true, head: None }
    }
}

/// The git dir for `repo`, resolved through `rev-parse` so it is correct for a
/// linked worktree (whose `.git` is a file pointing elsewhere).
fn git_dir_of(repo: &Path) -> Option<std::path::PathBuf> {
    let raw = run_git(repo, &["rev-parse", "--git-dir"]).ok()?;
    let p = std::path::PathBuf::from(raw.trim());
    Some(if p.is_absolute() { p } else { repo.join(p) })
}

/// True while a cherry-pick or revert is paused mid-sequence. `.git/sequencer`
/// holds the remaining todo; `CHERRY_PICK_HEAD` marks the commit being applied
/// when only one is left, which is the single-commit case where git writes no
/// sequencer directory at all.
pub fn sequencer_in_progress(repo: &Path) -> bool {
    let Some(git_dir) = git_dir_of(repo) else {
        return false;
    };
    git_dir.join("sequencer").is_dir()
        || git_dir.join("CHERRY_PICK_HEAD").is_file()
        || git_dir.join("REVERT_HEAD").is_file()
}

/// True while a rebase is paused mid-flight (either backend leaves a state
/// directory in the git dir). Used to tell a rebase conflict-pause apart from
/// a hard rebase failure.
pub fn rebase_in_progress(repo: &Path) -> bool {
    let Some(git_dir) = git_dir_of(repo) else {
        return false;
    };
    git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir()
}

#[derive(Debug, Clone, Serialize)]
pub struct RebaseResult {
    /// The rebase paused on a conflict — the existing operation UI
    /// (continue / abort) takes over from here.
    pub conflicted: bool,
    /// HEAD was already based on the target — nothing to replay.
    pub already_up_to_date: bool,
    /// New HEAD after a clean rebase (None when conflicted).
    pub new_head: Option<String>,
}

/// Rebase the current branch onto `onto` (`git rebase --autostash <onto>`).
/// Signing is applied so replayed commits sign uniformly, exactly like the
/// sequencer paths. Unlike `reorder_commits`, a conflict is NOT aborted:
/// the rebase stays paused and `conflicted: true` is returned so the user can
/// resolve through the existing continue/abort surface. `--autostash` keeps a
/// dirty tree from dead-ending the rebase before it starts.
pub fn rebase_onto(
    repo: &Path,
    onto: &str,
    author: Option<(&str, &str)>,
    sign: Option<&SignConfig>,
) -> AppResult<RebaseResult> {
    require_commit_identity(repo, author.is_some())?;
    let mut cmd = git_in(repo);
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("rebase")
        .arg("--autostash")
        .arg("--")
        .arg(onto)
        .stdin(Stdio::null());
    // Rebase preserves each commit's author; the committer is stamped from
    // the env, so pass the resolved identity for a consistent committer.
    if let Some((n, e)) = author {
        cmd.env("GIT_COMMITTER_NAME", n).env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output()?;
    if out.status.success() {
        let stdout = String::from_utf8_lossy(&out.stdout);
        let already = stdout.contains("is up to date")
            || stdout.contains("up to date");
        return Ok(RebaseResult {
            conflicted: false,
            already_up_to_date: already,
            new_head: Some(current_head_sha(repo)?),
        });
    }
    // Non-zero exit: a conflict leaves the rebase in progress; anything else
    // (dirty tree it couldn't autostash, bad ref, unrelated history) is a
    // hard failure to surface.
    if rebase_in_progress(repo) {
        return Ok(RebaseResult {
            conflicted: true,
            already_up_to_date: false,
            new_head: None,
        });
    }
    Err(AppError::Git(format!(
        "git rebase failed: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    )))
}

pub fn reset_hard(repo: &Path, target: &str) -> AppResult<()> {
    run_git(repo, &["reset", "--hard", target])?;
    Ok(())
}

pub fn reset_mixed(repo: &Path, target: &str) -> AppResult<()> {
    // --mixed (the default) moves HEAD and resets the index, but leaves the
    // working tree alone — the commit's diff comes back as unstaged edits.
    run_git(repo, &["reset", "--mixed", target])?;
    Ok(())
}

/// Returns (subject, body) for the given rev. Both are trimmed of trailing
/// newlines; the body may be empty.
pub fn read_commit_subject_body(repo: &Path, rev: &str) -> AppResult<(String, String)> {
    let subject = run_git(repo, &["log", "-1", "--format=%s", rev])?;
    let body = run_git(repo, &["log", "-1", "--format=%b", rev])?;
    Ok((
        subject.trim_end_matches('\n').to_string(),
        body.trim_end_matches('\n').to_string(),
    ))
}

pub fn push_force_with_lease(
    repo: &Path,
    remote: &str,
    branch: &str,
    expected_remote_sha: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let lease = format!("--force-with-lease={}:{}", branch, expected_remote_sha);
    run_git_network(
        Some(repo),
        &["push", &lease, remote, branch],
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )
}

pub fn ls_remote_sha(
    repo: &Path,
    remote: &str,
    ref_name: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<Option<String>> {
    let out = run_git_network(
        Some(repo),
        &["ls-remote", remote, ref_name],
        "fetch",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )?;
    let line = out.lines().next();
    let sha = line.and_then(|l| l.split_whitespace().next()).map(|s| s.to_string());
    Ok(sha)
}

/// Like `ls_remote_sha` but against a raw URL instead of a configured remote
/// name. The SSH preflight: it exercises the exact transport + auth (same
/// `GIT_SSH_COMMAND`) the real push would, so we can verify an SSH URL is
/// reachable BEFORE mutating `origin`. The url doubles as `remote_url` for
/// error classification.
pub fn ls_remote_url(
    repo: &Path,
    url: &str,
    ref_name: &str,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<Option<String>> {
    let out = run_git_network(
        Some(repo),
        &["ls-remote", url, ref_name],
        "fetch",
        Some(url),
        identity_id,
        ssh_command,
        tls_insecure,
    )?;
    let line = out.lines().next();
    let sha = line.and_then(|l| l.split_whitespace().next()).map(|s| s.to_string());
    Ok(sha)
}

pub fn add_remote(repo: &Path, name: &str, url: &str) -> AppResult<()> {
    run_git(repo, &["remote", "add", "--", name, url])?;
    Ok(())
}

pub fn remove_remote(repo: &Path, name: &str) -> AppResult<()> {
    run_git(repo, &["remote", "remove", name])?;
    Ok(())
}

pub fn rename_remote(repo: &Path, old_name: &str, new_name: &str) -> AppResult<()> {
    run_git(repo, &["remote", "rename", old_name, new_name])?;
    Ok(())
}

pub fn set_remote_fetch_url(repo: &Path, name: &str, url: &str) -> AppResult<()> {
    run_git(repo, &["remote", "set-url", "--", name, url])?;
    Ok(())
}

pub fn add_remote_push_url(repo: &Path, name: &str, url: &str) -> AppResult<()> {
    // `git remote set-url --add --push <name> <url>` adds an additional push
    // URL without replacing the existing one. After this, `git push <name>`
    // pushes to every configured push URL.
    run_git(repo, &["remote", "set-url", "--add", "--push", "--", name, url])?;
    Ok(())
}

/// Add a push URL *beside* wherever the remote pushes today.
///
/// Without a `pushurl` git pushes to the fetch URL, but the first `pushurl`
/// replaces that instead of adding to it. So the current target is written out
/// first; adding only the mirror left origin pushing to the mirror alone while
/// the app still reported success.
pub fn add_extra_push_url(repo: &Path, name: &str, url: &str) -> AppResult<()> {
    if configured_urls(repo, name, "pushurl").is_empty() {
        let current = implicit_push_urls(repo, name)?;
        for u in &current {
            add_remote_push_url(repo, name, u)?;
        }
        if current.iter().any(|u| u == url) {
            return Ok(());
        }
    }
    add_remote_push_url(repo, name, url)
}

/// `remote.<name>.<key>` as written in the config, without `insteadOf` applied.
fn configured_urls(repo: &Path, name: &str, key: &str) -> Vec<String> {
    // `--get-all` exits 1 when the key isn't set.
    run_git(repo, &["config", "--get-all", &format!("remote.{name}.{key}")])
        .map(|s| s.lines().map(str::to_string).collect())
        .unwrap_or_default()
}

/// Where a remote with no `pushurl` pushes, in the form to write as one. That is
/// the configured URL, unless a `pushInsteadOf` rule redirects it: git doesn't
/// apply those to an explicit `pushurl`, so the redirected URL is needed.
fn implicit_push_urls(repo: &Path, name: &str) -> AppResult<Vec<String>> {
    let push = run_git(repo, &["remote", "get-url", "--push", "--all", "--", name])?;
    let fetch = run_git(repo, &["remote", "get-url", "--all", "--", name])?;
    if push == fetch {
        return Ok(configured_urls(repo, name, "url"));
    }
    Ok(push.lines().map(str::to_string).collect())
}

pub fn remove_remote_push_url(repo: &Path, name: &str, url: &str) -> AppResult<()> {
    run_git(
        repo,
        &["remote", "set-url", "--delete", "--push", "--", name, url],
    )?;
    // Back to only the fetch URL: drop the written-out copy, or a later change of
    // the fetch URL would leave pushes going to the old address.
    let left = configured_urls(repo, name, "pushurl");
    if !left.is_empty() && left == configured_urls(repo, name, "url") {
        run_git(
            repo,
            &["config", "--unset-all", &format!("remote.{name}.pushurl")],
        )?;
    }
    Ok(())
}

/// The remote a plain `git push` on `branch` goes to, by git's own precedence:
/// `branch.<b>.pushRemote`, then `remote.pushDefault`, then `branch.<b>.remote`,
/// then `origin`. An upstream on origin does not prove a push targets origin.
pub fn push_remote_for_branch(repo: &Path, branch: &str) -> String {
    let get = |key: String| {
        run_git(repo, &["config", "--get", &key])
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    get(format!("branch.{branch}.pushRemote"))
        .or_else(|| get("remote.pushDefault".to_string()))
        .or_else(|| get(format!("branch.{branch}.remote")))
        .unwrap_or_else(|| "origin".to_string())
}

pub fn list_remotes(repo: &Path) -> AppResult<Vec<RemoteInfo>> {
    let out = run_git(repo, &["remote", "-v"])?;
    // Map of name -> (fetch, push_urls). git's `remote -v` is plain text:
    //   origin\thttps://github.com/foo/bar.git (fetch)
    //   origin\thttps://github.com/foo/bar.git (push)
    // Multiple `(push)` lines = multiple push URLs.
    let mut map: std::collections::BTreeMap<String, (Option<String>, Vec<String>)> =
        std::collections::BTreeMap::new();
    for line in out.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        // Split on whitespace; expect at least name, url, "(fetch)" or "(push)".
        let mut it = line.split_whitespace();
        let name = it.next();
        let url = it.next();
        let kind = it.next();
        let (Some(name), Some(url), Some(kind)) = (name, url, kind) else {
            continue;
        };
        let entry = map.entry(name.to_string()).or_default();
        if kind == "(fetch)" {
            if entry.0.is_none() {
                entry.0 = Some(url.to_string());
            }
        } else if kind == "(push)" {
            if !entry.1.iter().any(|u| u == url) {
                entry.1.push(url.to_string());
            }
        }
    }
    let mut remotes: Vec<RemoteInfo> = map
        .into_iter()
        .map(|(name, (fetch_url, push_urls))| {
            // If no explicit push URL, git uses the fetch URL for pushes.
            let push = if push_urls.is_empty() {
                fetch_url.iter().cloned().collect()
            } else {
                push_urls
            };
            let web_url = fetch_url
                .as_deref()
                .and_then(derive_web_url)
                .or_else(|| push.first().and_then(|u| derive_web_url(u)));
            RemoteInfo {
                name,
                fetch_url,
                push_urls: push,
                web_url,
            }
        })
        .collect();
    // Stable, predictable order: origin first, then alphabetical.
    remotes.sort_by(|a, b| {
        let ao = a.name == "origin";
        let bo = b.name == "origin";
        bo.cmp(&ao).then_with(|| a.name.cmp(&b.name))
    });
    Ok(remotes)
}

/// Best-effort: turn a git remote URL into a browsable web URL.
/// Returns None for forms we don't recognise (file://, weird ssh paths, etc.)
/// Best-effort browsable web URL for a remote. Composed from the two
/// helpers above rather than re-implementing their scheme dispatch a third
/// time — the hand-rolled version got the ordering wrong (an
/// `ssh://git@host:2222/o/r.git` remote came out as
/// `https://host/2222/o/r`, with the SSH port as a path segment) and, for
/// http(s), returned the raw remote string, so a URL carrying credentials
/// (`https://oauth2:<token>@host/o/r.git` — the shape gitsktop's own GitLab
/// rule encourages) leaked the token into the link we render, hand to
/// `openUrl`, and use as the base for commit permalinks.
fn derive_web_url(git_url: &str) -> Option<String> {
    let s = git_url.trim();
    // git://, file:// and bare local paths aren't browsable.
    if s.is_empty() || s.starts_with("git://") || s.starts_with("file://") {
        return None;
    }
    let host = web_host_from_url(s)?;
    let path = owner_repo_path(s)?;
    // Keep a plain-http remote on http: a self-host without TLS is still
    // browsable, just not over https. Everything else assumes https.
    let scheme = if s.starts_with("http://") {
        "http"
    } else {
        "https"
    };
    Some(format!("{}://{}/{}", scheme, host, path))
}

pub fn list_branches(repo: &Path) -> AppResult<Vec<BranchInfo>> {
    // `%(upstream:track)` is free ahead/behind data plus the `[gone]` marker
    // that tells a merged-and-deleted branch apart from a live one — both of
    // which the branch list previously had to guess at (or pay extra
    // `rev-list` calls for).
    let format = format!(
        "%(refname){f}%(upstream:short){f}%(objectname){f}%(subject){f}%(committerdate:iso-strict){f}%(upstream:track)",
        f = FIELD_SEP,
    );
    let format_arg = format!("--format={}", format);
    let out = run_git(
        repo,
        &[
            "for-each-ref",
            &format_arg,
            "refs/heads",
            "refs/remotes",
        ],
    )?;
    let current = run_git(repo, &["symbolic-ref", "--short", "--quiet", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string());
    let mut branches = Vec::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split(FIELD_SEP).collect();
        if parts.len() < 5 {
            continue;
        }
        let refname = parts[0];
        let upstream = parts[1].trim();
        let sha = parts[2].trim();
        let subject = parts[3].trim();
        let ts = parts[4].trim();
        // Older refs may not emit the trailing field at all; treat a missing
        // track as "in sync", the same as an empty one.
        let (upstream_gone, ahead, behind) =
            parse_upstream_track(parts.get(5).copied().unwrap_or(""));
        let (is_remote, name) = if let Some(rest) = refname.strip_prefix("refs/heads/") {
            (false, rest.to_string())
        } else if let Some(rest) = refname.strip_prefix("refs/remotes/") {
            // Skip the "<remote>/HEAD" symbolic ref.
            if rest.ends_with("/HEAD") {
                continue;
            }
            (true, rest.to_string())
        } else {
            continue;
        };
        let is_current = !is_remote && current.as_deref() == Some(name.as_str());
        branches.push(BranchInfo {
            name,
            is_current,
            is_remote,
            upstream: if upstream.is_empty() { None } else { Some(upstream.to_string()) },
            upstream_gone,
            ahead,
            behind,
            last_commit_sha: if sha.is_empty() { None } else { Some(sha.to_string()) },
            last_commit_subject: if subject.is_empty() {
                None
            } else {
                Some(subject.to_string())
            },
            last_commit_timestamp: if ts.is_empty() { None } else { Some(ts.to_string()) },
        });
    }
    Ok(branches)
}

pub fn switch_branch(repo: &Path, name: &str) -> AppResult<()> {
    // `git switch` is the modern checkout-branch verb; available since git 2.23.
    run_git(repo, &["switch", "--", name])?;
    Ok(())
}

/// One-click fix for git's "detected dubious ownership" refusal (repo on
/// a mount or folder owned by another uid — external drives, shared
/// folders, sudo-created checkouts). Runs `git config --global --add
/// safe.directory <path>` WITHOUT `-C` — the config write must not touch
/// the untrusted repo itself. This is one of the two sanctioned global
/// gitconfig writes (the other is "Also set as global git config"):
/// explicit user click + audit entry required at the command layer.
pub fn add_safe_directory(repo: &Path) -> AppResult<()> {
    let out = git_command()
        .args(["config", "--global", "--add", "safe.directory"])
        .arg(repo)
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git config --global --add safe.directory failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

/// Path git uses to lock this repo's config file during a write
/// (`<config>.lock`). `git rev-parse --git-path config` resolves the config
/// location robustly even for worktrees / submodules where `.git` is a file
/// pointer rather than a directory — we just append `.lock`, which is exactly
/// the name git's `lockfile` API creates.
pub fn config_lock_path(repo: &Path) -> AppResult<std::path::PathBuf> {
    let rel = run_git(repo, &["rev-parse", "--git-path", "config"])?;
    let rel = rel.trim();
    let config = {
        let p = Path::new(rel);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            repo.join(rel)
        }
    };
    // Append literally (not `with_extension`, which would clobber a dotted
    // filename like `.gitconfig` → `.lock`). Repo config is `config`, but be
    // safe regardless.
    Ok(std::path::PathBuf::from(format!("{}.lock", config.display())))
}

/// When this checkout last fetched, from `FETCH_HEAD`'s mtime, as RFC 3339.
/// `None` when it never has, which is an ordinary state rather than an error.
///
/// Resolved through `rev-parse --git-path` because `FETCH_HEAD` is per-worktree:
/// a linked checkout's lives under `.git/worktrees/<name>/`, and its `.git` is a
/// file, so joining the path by hand would be wrong there.
pub fn last_fetched_at(repo: &Path) -> AppResult<Option<String>> {
    let rel = run_git(repo, &["rev-parse", "--git-path", "FETCH_HEAD"])?;
    let rel = rel.trim_end_matches(['\r', '\n']);
    let fetch_head = {
        let p = Path::new(rel);
        if p.is_absolute() {
            p.to_path_buf()
        } else {
            repo.join(rel)
        }
    };
    match std::fs::metadata(&fetch_head) {
        Ok(meta) => {
            let modified: chrono::DateTime<chrono::Utc> = meta.modified()?.into();
            Ok(Some(modified.to_rfc3339()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Where a path from a commit lives in the working tree, or `None` if there is
/// no regular file there that stays inside the repository.
///
/// A path out of a commit is repository content, not something we chose, and
/// the result goes to an external program. So anything but plain components is
/// refused, and the check is repeated on the canonical path because a tracked
/// symlink can leave the tree with no `..` in sight. `root` is the repository's
/// canonical path. The returned path is the uncanonicalized join: an editor
/// should show the name in the repository, not the link's target.
pub fn worktree_file_path(repo: &Path, root: &Path, rel: &str) -> Option<std::path::PathBuf> {
    use std::path::Component;
    let mut joined = repo.to_path_buf();
    let mut any = false;
    for part in Path::new(rel).components() {
        match part {
            Component::Normal(name) => {
                joined.push(name);
                any = true;
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    if !any {
        return None;
    }
    let real = std::fs::canonicalize(&joined).ok()?;
    (real.starts_with(root) && real.is_file()).then_some(joined)
}

/// Delete a stale `<repo>/.git/config.lock` left behind by a crashed git
/// process, which otherwise wedges every subsequent config write with "could
/// not lock config file". Returns whether a lock file was actually removed
/// (false = nothing to clear). User-initiated only — the caller confirms no
/// other git process is running before calling this.
pub fn clear_config_lock(repo: &Path) -> AppResult<bool> {
    let lock = config_lock_path(repo)?;
    if lock.exists() {
        std::fs::remove_file(&lock)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// True when git refused a checkout/switch because uncommitted local
/// changes (tracked or untracked) would be overwritten by the target.
pub fn is_local_overwrite_error(msg: &str) -> bool {
    msg.contains("would be overwritten by")
        || msg.contains("Please commit your changes or stash them")
}

#[derive(Debug, Clone, Serialize)]
pub struct MergePreflight {
    /// False when the prediction couldn't run (git < 2.38 lacks
    /// `merge-tree --write-tree`, unrelated histories, bad ref) —
    /// callers fall back to their plain confirm text.
    pub known: bool,
    pub clean: bool,
    pub conflicted_files: Vec<String>,
}

/// Predict whether merging `branch` into HEAD would conflict, without
/// touching the working tree: `git merge-tree --write-tree --name-only
/// HEAD <branch>` (git ≥ 2.38). Exit 0 = clean; exit 1 = conflicts, and
/// stdout carries the result OID line followed by the conflicted paths
/// up to a blank line (informational messages follow it). Anything else
/// reports `known: false` rather than erroring — this is a preview, it
/// must never block the merge itself.
pub fn merge_preflight(repo: &Path, branch: &str) -> AppResult<MergePreflight> {
    let out = git_in(repo)
        .args(["merge-tree", "--write-tree", "--name-only", "HEAD"])
        .arg(branch)
        .stdin(Stdio::null())
        .output()?;
    match out.status.code() {
        Some(0) => Ok(MergePreflight {
            known: true,
            clean: true,
            conflicted_files: Vec::new(),
        }),
        Some(1) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let conflicted_files = stdout
                .lines()
                .skip(1) // result-tree OID
                .take_while(|l| !l.trim().is_empty())
                .map(|l| l.to_string())
                .collect();
            Ok(MergePreflight {
                known: true,
                clean: false,
                conflicted_files,
            })
        }
        _ => Ok(MergePreflight {
            known: false,
            clean: false,
            conflicted_files: Vec::new(),
        }),
    }
}

/// What to do with a dirty working tree when switching branches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DirtySwitchAction {
    /// Carry the changes onto the target branch (stash → switch → pop
    /// when a plain switch would overwrite them).
    Bring,
    /// Stash the changes on the source branch and switch clean.
    Leave,
}

#[derive(Debug, Clone, Serialize)]
pub struct DirtySwitchOutcome {
    /// `"switched"` (tree was clean, or git carried the changes itself) ·
    /// `"stashed_on_source"` (Leave) · `"carried_via_stash"` (Bring with a
    /// clean pop) · `"carried_with_conflicts"` (Bring; the pop conflicted,
    /// git kept the stash, conflict markers are in the tree).
    pub outcome: String,
    /// Message of a stash this operation left behind, when it did.
    pub kept_stash: Option<String>,
}

/// Branch switch that survives a dirty working tree. GH Desktop's
/// "Leave my changes / Bring my changes" semantics:
///
/// - Bring: try the plain switch first — git carries non-conflicting
///   changes natively. Only on the local-overwrite refusal do we
///   stash(-u) → switch → pop. A conflicted pop is NOT an error: the
///   changes are in the tree as conflict markers and git keeps the
///   stash as backup (`carried_with_conflicts`).
/// - Leave: stash(-u) with a labelled message → switch. The stash shows
///   up in the toolbar stash popover for whenever the user returns.
///
/// Every failure path restores the pre-op state by popping the stash we
/// just pushed (popping onto the identical base never conflicts).
pub fn switch_branch_with_changes(
    repo: &Path,
    name: &str,
    action: DirtySwitchAction,
) -> AppResult<DirtySwitchOutcome> {
    let status = get_repo_status(repo)?;
    if status.working_tree_clean {
        switch_branch(repo, name)?;
        return Ok(DirtySwitchOutcome {
            outcome: "switched".into(),
            kept_stash: None,
        });
    }
    let source = status
        .current_branch
        .clone()
        .unwrap_or_else(|| "detached HEAD".into());
    match action {
        DirtySwitchAction::Leave => {
            let msg = left_stash_message(&source, name);
            let stashed = stash_push(repo, Some(&msg), true, &[], &[])?;
            if let Err(e) = switch_branch(repo, name) {
                // Roll back by sha, not by stash@{0}: the entry we just made
                // is the one to restore even if the list moved under us.
                if let Some(sha) = stashed.as_deref() {
                    let _ = stash_pop(repo, sha);
                }
                return Err(e);
            }
            Ok(DirtySwitchOutcome {
                outcome: "stashed_on_source".into(),
                kept_stash: Some(msg),
            })
        }
        DirtySwitchAction::Bring => {
            match switch_branch(repo, name) {
                Ok(()) => {
                    return Ok(DirtySwitchOutcome {
                        outcome: "switched".into(),
                        kept_stash: None,
                    });
                }
                Err(AppError::Git(msg)) if is_local_overwrite_error(&msg) => {}
                Err(e) => return Err(e),
            }
            let msg = format!("Gitsktop: carrying changes from {} to {}", source, name);
            let stashed = stash_push(repo, Some(&msg), true, &[], &[])?;
            if let Err(e) = switch_branch(repo, name) {
                if let Some(sha) = stashed.as_deref() {
                    let _ = stash_pop(repo, sha);
                }
                return Err(e);
            }
            let popped = match stashed.as_deref() {
                Some(sha) => stash_pop(repo, sha),
                // Nothing was stashed, so there is nothing to carry.
                None => Ok(()),
            };
            match popped {
                Ok(()) => Ok(DirtySwitchOutcome {
                    outcome: "carried_via_stash".into(),
                    kept_stash: None,
                }),
                // Pop failures keep the stash entry (git's own guarantee),
                // so whether it was a real content conflict or something
                // rarer, the user's changes are safe in the stash.
                Err(_) => Ok(DirtySwitchOutcome {
                    outcome: "carried_with_conflicts".into(),
                    kept_stash: Some(msg),
                }),
            }
        }
    }
}

pub fn delete_branch(repo: &Path, name: &str, force: bool) -> AppResult<()> {
    // -d refuses if the branch is not fully merged into HEAD or its upstream;
    // -D bypasses the check. The frontend uses the refusal message as a
    // signal to prompt the user before force-deleting.
    let flag = if force { "-D" } else { "-d" };
    run_git(repo, &["branch", flag, "--", name])?;
    Ok(())
}

/// Delete a branch on the remote with `git push <remote> --delete <branch>`.
/// This is a network op, so it routes through `run_git_network` for auth
/// (token askpass / ssh) and per-host TLS handling, exactly like `push`.
/// `branch` is the short ref on the server (no `<remote>/` prefix).
pub fn delete_remote_branch(
    repo: &Path,
    remote: &str,
    branch: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    match run_git_network(
        Some(repo),
        &["push", remote, "--delete", "--", branch],
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    ) {
        Ok(out) => Ok(out),
        // The branch was already deleted on the remote (e.g. a teammate
        // removed it). Git aborts the delete-push with "remote ref does not
        // exist", but our local remote-tracking ref lingers. Prune it so the
        // UI reflects reality — this mirrors a successful delete rather than
        // surfacing a confusing error. (GitHub Desktop does the same.)
        Err(AppError::Git(msg)) if remote_ref_already_gone(&msg) => {
            let tracking = format!("refs/remotes/{}/{}", remote, branch);
            // Best-effort: the ref may already be absent, which is fine.
            let _ = run_git(repo, &["update-ref", "-d", &tracking]);
            Ok(format!(
                "{}/{} was already gone on the remote; pruned the stale local tracking ref",
                remote, branch
            ))
        }
        Err(e) => Err(e),
    }
}

/// True when a delete-push failed only because the remote ref is already
/// absent. Phrasing varies across git versions, so match the stable core.
fn remote_ref_already_gone(msg: &str) -> bool {
    let s = msg.to_ascii_lowercase();
    s.contains("remote ref does not exist")
        || (s.contains("unable to delete") && s.contains("does not exist"))
}

pub fn rename_branch(repo: &Path, old_name: &str, new_name: &str) -> AppResult<()> {
    // `git branch -m <old> <new>` renames; with -M it would overwrite an
    // existing branch of the same target name. Keep -m for safety.
    run_git(repo, &["branch", "-m", old_name, new_name])?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct TagInfo {
    pub name: String,
    /// The commit the tag points at (annotated tags dereferenced).
    pub target_sha: String,
    pub annotated: bool,
}

/// List all tags with their target commits, name-sorted. Annotated tags
/// dereference to the tagged commit via `%(*objectname)`; lightweight tags
/// point at the commit directly. Empty repo → empty list.
pub fn list_tags(repo: &Path) -> AppResult<Vec<TagInfo>> {
    let format = format!(
        "%(refname:short){f}%(objecttype){f}%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)",
        f = FIELD_SEP
    );
    let format_arg = format!("--format={}", format);
    let out = run_git(repo, &["for-each-ref", "refs/tags", &format_arg])?;
    let mut tags = Vec::new();
    for line in out.lines() {
        let mut parts = line.split(FIELD_SEP);
        let name = parts.next().unwrap_or("").trim().to_string();
        let objecttype = parts.next().unwrap_or("").trim().to_string();
        let target = parts.next().unwrap_or("").trim().to_string();
        if name.is_empty() || target.is_empty() {
            continue;
        }
        tags.push(TagInfo {
            name,
            target_sha: target,
            annotated: objecttype == "tag",
        });
    }
    Ok(tags)
}

/// Create an ANNOTATED tag pointing at `sha` (empty message unless given —
/// exact GitHub Desktop behaviour). Annotated rather than lightweight so
/// `push --follow-tags` carries it on the next push.
pub fn create_tag(repo: &Path, name: &str, sha: &str, message: Option<&str>) -> AppResult<()> {
    run_git(repo, &["tag", "-a", "-m", message.unwrap_or(""), name, sha])?;
    Ok(())
}

pub fn delete_tag(repo: &Path, name: &str) -> AppResult<()> {
    run_git(repo, &["tag", "-d", name])?;
    Ok(())
}

/// Delete a tag on the remote (`git push <remote> --delete refs/tags/<n>`),
/// modeled on `delete_remote_branch`. Needed for coherent deletion because
/// every fetch passes `--tags`, which resurrects a locally-deleted tag that
/// still exists remotely. Tolerates an already-gone remote ref.
pub fn delete_remote_tag(
    repo: &Path,
    remote: &str,
    name: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    let refspec = format!("refs/tags/{}", name);
    match run_git_network(
        Some(repo),
        &["push", remote, "--delete", "--", &refspec],
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    ) {
        Ok(out) => Ok(out),
        Err(AppError::Git(msg)) if remote_ref_already_gone(&msg) => Ok(format!(
            "tag {} was already gone on {}",
            name, remote
        )),
        Err(e) => Err(e),
    }
}

/// A name usable as a tag. It goes into a refspec, so `:` or a leading `-`
/// must never reach git; `check-ref-format` refuses the first, we the second.
pub fn check_tag_name(repo: &Path, name: &str) -> AppResult<()> {
    if name.is_empty()
        || name.starts_with('-')
        || run_git(repo, &["check-ref-format", &format!("refs/tags/{name}")]).is_err()
    {
        return Err(AppError::Git(format!("\"{name}\" isn't a valid tag name.")));
    }
    Ok(())
}

/// True when a tag push was refused only because the remote already has a
/// tag of that name on another object. Git prints `! [rejected] … (already
/// exists)` and, on newer versions, a hint saying so.
fn remote_tag_already_exists(msg: &str) -> bool {
    let s = msg.to_ascii_lowercase();
    (s.contains("[rejected]") && s.contains("(already exists)"))
        || s.contains("tag already exists in the remote")
}

/// The remote tag ref's own object and the commit it peels to, from one
/// ls-remote. An annotated tag lists both lines; a lightweight one only the
/// first, which is then also the commit. `None` when the remote has no such tag.
pub fn ls_remote_tag(
    repo: &Path,
    remote: &str,
    name: &str,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<Option<(String, String)>> {
    let refname = format!("refs/tags/{name}");
    // The peeled line is only listed when asked for by its own name.
    let peeled_name = format!("{refname}^{{}}");
    let out = run_git_network(
        Some(repo),
        &["ls-remote", "--tags", remote, &refname, &peeled_name],
        "fetch",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    )?;
    let mut own = None;
    let mut peeled = None;
    for line in out.lines() {
        let mut parts = line.split_whitespace();
        let (Some(sha), Some(r)) = (parts.next(), parts.next()) else {
            continue;
        };
        if r == refname {
            own = Some(sha.to_string());
        } else if r == peeled_name {
            peeled = Some(sha.to_string());
        }
    }
    Ok(own.map(|o| {
        let commit = peeled.unwrap_or_else(|| o.clone());
        (o, commit)
    }))
}

/// Push one tag (`refs/tags/<n>:refs/tags/<n>`). Without `force`, a remote tag
/// of the same name on another object comes back as `TagExistsOnRemote`,
/// carrying both sides so the UI can say what a force push would replace.
///
/// With `force` it's a lease, never a bare `--force`: `expected_remote_sha` is
/// the remote tag object the user was shown, and the push fails if the remote
/// moved since. Without one the remote is asked now. A remote with no such tag
/// takes a plain push.
#[allow(clippy::too_many_arguments)]
pub fn push_tag(
    repo: &Path,
    remote: &str,
    name: &str,
    force: bool,
    expected_remote_sha: Option<&str>,
    remote_url: Option<&str>,
    identity_id: Option<Uuid>,
    ssh_command: Option<&str>,
    tls_insecure: bool,
) -> AppResult<String> {
    check_tag_name(repo, name)?;
    if let Some(sha) = expected_remote_sha {
        if !(sha.len() == 40 || sha.len() == 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(AppError::Git(format!("\"{sha}\" isn't a full object id.")));
        }
    }
    let refname = format!("refs/tags/{name}");
    // Refuse a tag that isn't here rather than let git say "src refspec does not match".
    if run_git(repo, &["rev-parse", "--verify", "--quiet", &refname]).is_err() {
        return Err(AppError::Git(format!("There's no local tag named \"{name}\".")));
    }
    let refspec = format!("{refname}:{refname}");
    let lease = if force {
        let expected = match expected_remote_sha {
            Some(s) => Some(s.to_string()),
            None => ls_remote_tag(
                repo,
                remote,
                name,
                remote_url,
                identity_id,
                ssh_command,
                tls_insecure,
            )?
            .map(|(own, _)| own),
        };
        expected.map(|sha| format!("--force-with-lease={refname}:{sha}"))
    } else {
        None
    };
    let mut args: Vec<&str> = vec!["push"];
    if let Some(l) = &lease {
        args.push(l);
    }
    args.extend([remote, "--", &refspec]);
    match run_git_network(
        Some(repo),
        &args,
        "push",
        remote_url,
        identity_id,
        ssh_command,
        tls_insecure,
    ) {
        Ok(out) => Ok(out),
        Err(AppError::Git(msg)) if !force && remote_tag_already_exists(&msg) => {
            let local_commit = run_git(repo, &["rev-parse", &format!("{refname}^{{commit}}")])
                .ok()
                .map(|s| s.trim().to_string());
            let remote_side = ls_remote_tag(
                repo,
                remote,
                name,
                remote_url,
                identity_id,
                ssh_command,
                tls_insecure,
            )
            .ok()
            .flatten();
            Err(AppError::TagExistsOnRemote(Box::new(crate::error::TagConflict {
                raw: msg,
                name: name.to_string(),
                remote: remote.to_string(),
                local_commit,
                remote_sha: remote_side.as_ref().map(|(own, _)| own.clone()),
                remote_commit: remote_side.map(|(_, c)| c),
            })))
        }
        Err(e) => Err(e),
    }
}

pub fn merge_branch(
    repo: &Path,
    name: &str,
    no_ff: bool,
    // Stash dirty changes before merging and re-apply them after (native
    // `git merge --autostash`). Used only on the "local changes would be
    // overwritten" recovery — a plain merge never sets it. Git owns the
    // stash lifecycle: on a merge conflict it defers the re-apply until the
    // merge concludes, and keeps the stash as a backup if the re-apply
    // itself conflicts, so we don't hand-roll any of that here.
    autostash: bool,
    author: Option<(&str, &str)>,
    sign: Option<&SignConfig>,
) -> AppResult<String> {
    // A fast-forward makes no commit, so it needs no identity.
    let fast_forward = !no_ff
        && run_git(repo, &["merge-base", "--is-ancestor", "HEAD", name]).is_ok();
    if !fast_forward {
        require_commit_identity(repo, author.is_some())?;
    }
    let mut cmd = git_in(repo);
    apply_sign_flags(&mut cmd, sign);
    cmd.arg("merge");
    if no_ff {
        cmd.arg("--no-ff");
    }
    if autostash {
        cmd.arg("--autostash");
    }
    cmd.arg("--").arg(name).stdin(Stdio::null());
    // Merge commits previously got no identity at all (plain run_git) —
    // inject author/committer like every other commit-creating helper.
    // A fast-forward merge creates no commit; the envs are then inert.
    if let Some((n, e)) = author {
        cmd.env("GIT_AUTHOR_NAME", n)
            .env("GIT_AUTHOR_EMAIL", e)
            .env("GIT_COMMITTER_NAME", n)
            .env("GIT_COMMITTER_EMAIL", e);
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git merge failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[derive(Debug, Clone, Serialize)]
pub struct SquashMergeResult {
    /// The squash staged changes but left conflict markers to resolve. The
    /// changes are in the working tree either way; the caller routes the user
    /// to the Changes tab to review/resolve, then commit.
    pub conflicted: bool,
    /// `<branch>` had nothing ahead of HEAD — no changes were staged. The
    /// caller informs the user instead of jumping into a commit.
    pub already_up_to_date: bool,
    /// Suggested commit summary (the single squashed subject, or a count).
    pub summary: String,
    /// Suggested commit description (a bullet list when squashing >1 commit).
    pub description: String,
}

/// Squash-merge `branch` into HEAD: `git merge --squash <branch>` stages the
/// combined changes and writes `.git/SQUASH_MSG` but creates NO commit and
/// does NOT move HEAD — the user writes a single commit afterward through the
/// normal path. We pre-compute a commit message from the subjects being
/// squashed (`HEAD..branch`, captured before the merge since HEAD doesn't
/// move) rather than parsing git's verbose SQUASH_MSG dump. A conflict is a
/// "successful start": changes are staged with markers, so it returns
/// `conflicted: true` rather than erroring; only a real failure (bad ref,
/// dirty-tree overwrite, unrelated histories) is an `Err`.
pub fn merge_squash(repo: &Path, branch: &str) -> AppResult<SquashMergeResult> {
    let subjects_raw = run_git(
        repo,
        &["log", "--format=%s", "--reverse", &format!("HEAD..{}", branch)],
    )
    .unwrap_or_default();
    let subjects: Vec<&str> = subjects_raw
        .lines()
        .map(|l| l.trim_end())
        .filter(|l| !l.is_empty())
        .collect();
    let (summary, description) = build_squash_message(branch, &subjects);

    let out = git_in(repo)
        .args(["merge", "--squash", "--"])
        .arg(branch)
        .stdin(Stdio::null())
        .output()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);

    if out.status.success() {
        let up_to_date = subjects.is_empty() || stdout.contains("Already up to date");
        return Ok(SquashMergeResult {
            conflicted: false,
            already_up_to_date: up_to_date,
            summary,
            description,
        });
    }
    let combined = format!("{}\n{}", stdout, stderr);
    if combined.contains("CONFLICT") || combined.contains("Automatic merge failed") {
        return Ok(SquashMergeResult {
            conflicted: true,
            already_up_to_date: false,
            summary,
            description,
        });
    }
    Err(AppError::Git(format!(
        "git merge --squash failed: {}",
        stderr.trim()
    )))
}

/// Build a (summary, description) pair from the subjects being squashed. One
/// commit → its subject is the summary. Many → a count summary and a
/// bullet-list description. None → empties (already-up-to-date).
fn build_squash_message(branch: &str, subjects: &[&str]) -> (String, String) {
    match subjects.len() {
        0 => (String::new(), String::new()),
        1 => (subjects[0].to_string(), String::new()),
        n => (
            format!("Squash merge of {} commits from '{}'", n, branch),
            subjects
                .iter()
                .map(|s| format!("- {}", s))
                .collect::<Vec<_>>()
                .join("\n"),
        ),
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct RepoGitUser {
    pub name: Option<String>,
    pub email: Option<String>,
    /// This checkout is a **linked worktree**, so `--local` git config is
    /// not local to it: `.git/config` lives in the main checkout and is
    /// shared by every worktree of the repository. Setting an identity here
    /// silently retargets the others too, which the settings UI has to say
    /// out loud. (gitsktop's own per-repo identity override is unaffected —
    /// it is keyed on the WorkspaceRepo entry, so each worktree row really
    /// does get its own.)
    #[serde(default)]
    pub shared_across_worktrees: bool,
    /// Sibling worktree paths, so the warning can name them. Empty unless
    /// `shared_across_worktrees`.
    #[serde(default)]
    pub sibling_worktrees: Vec<String>,
}

/// Which repository a checkout belongs to, and whether it is the main one.
///
/// Two rows in the sidebar are checkouts of the same repository when their
/// `common_dir` matches — that is the whole basis for nesting worktrees under
/// their parent.
#[derive(Debug, Clone, Serialize)]
pub struct CheckoutInfo {
    /// Canonicalized `--git-common-dir`. The shared `.git` for every checkout
    /// of one repository.
    pub common_dir: String,
    /// A linked worktree rather than the main checkout.
    pub linked: bool,
}

/// Read a checkout's shared git directory.
///
/// `--git-common-dir` deliberately **without** `--path-format=absolute`: that
/// flag is git 2.31 and this only needs 2.5, so resolving a relative answer
/// against the repo path by hand buys six years of compatibility for two
/// lines. Canonicalized so two spellings of the same directory — a symlinked
/// home, a trailing slash — still match.
pub fn checkout_info(repo: &Path) -> Option<CheckoutInfo> {
    let raw = run_git(repo, &["rev-parse", "--git-common-dir"]).ok()?;
    let p = std::path::PathBuf::from(raw.trim());
    let abs = if p.is_absolute() { p } else { repo.join(p) };
    let common = std::fs::canonicalize(abs).ok()?;
    Some(CheckoutInfo {
        common_dir: common.to_string_lossy().into_owned(),
        linked: is_linked_worktree(repo),
    })
}

/// True when `repo` is a linked worktree rather than the main checkout.
/// `--git-dir` points into `<main>/.git/worktrees/<name>` while
/// `--git-common-dir` points at `<main>/.git`; they differ only for a
/// linked worktree.
pub fn is_linked_worktree(repo: &Path) -> bool {
    let one = |args: &[&str]| -> Option<String> {
        let out = git_in(repo)
            .args(args)
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    match (
        one(&["rev-parse", "--path-format=absolute", "--git-dir"]),
        one(&["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    ) {
        (Some(a), Some(b)) => !a.is_empty() && !b.is_empty() && a != b,
        // Older gits without --path-format: a linked worktree's `.git` is a
        // file, a normal checkout's is a directory.
        _ => repo.join(".git").is_file(),
    }
}

/// Paths of the repository's other worktrees, main checkout included.
/// Empty on any failure — this only feeds an advisory message.
fn other_worktree_paths(repo: &Path) -> Vec<String> {
    let out = match run_git(repo, &["worktree", "list", "--porcelain"]) {
        Ok(o) => o,
        Err(_) => return Vec::new(),
    };
    let here = std::fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf());
    out.lines()
        .filter_map(|l| l.strip_prefix("worktree "))
        .filter(|p| {
            let c = std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
            c != here
        })
        .map(|p| p.to_string())
        .collect()
}

pub fn read_gitignore(repo: &Path) -> AppResult<String> {
    let path = repo.join(".gitignore");
    if !path.exists() {
        return Ok(String::new());
    }
    let bytes = std::fs::read(&path)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

pub fn write_gitignore(repo: &Path, content: &str) -> AppResult<()> {
    let path = repo.join(".gitignore");
    // Trim trailing whitespace + ensure single trailing newline (POSIX-y file).
    let mut normalised = content.trim_end().to_string();
    if !normalised.is_empty() {
        normalised.push('\n');
    }
    std::fs::write(path, normalised)?;
    Ok(())
}

/// Append one or more patterns to `.gitignore`, skipping any that already
/// match an existing line (whitespace-trimmed comparison). Returns the
/// number of new lines actually written.
pub fn append_gitignore_patterns(repo: &Path, patterns: &[String]) -> AppResult<usize> {
    let current = read_gitignore(repo)?;
    let existing: std::collections::HashSet<&str> =
        current.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let mut to_add: Vec<&str> = Vec::new();
    for p in patterns {
        let trimmed = p.trim();
        if trimmed.is_empty() {
            continue;
        }
        if existing.contains(trimmed) {
            continue;
        }
        if to_add.contains(&trimmed) {
            continue;
        }
        to_add.push(trimmed);
    }
    if to_add.is_empty() {
        return Ok(0);
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    for line in &to_add {
        next.push_str(line);
        next.push('\n');
    }
    write_gitignore(repo, &next)?;
    Ok(to_add.len())
}

pub fn get_repo_git_user(repo: &Path) -> AppResult<RepoGitUser> {
    let read = |key: &str| -> Option<String> {
        let out = git_in(repo)
            .args(["config", "--local", "--get", key])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if s.is_empty() {
            None
        } else {
            Some(s)
        }
    };
    let shared_across_worktrees = is_linked_worktree(repo);
    Ok(RepoGitUser {
        name: read("user.name"),
        email: read("user.email"),
        sibling_worktrees: if shared_across_worktrees {
            other_worktree_paths(repo)
        } else {
            Vec::new()
        },
        shared_across_worktrees,
    })
}

pub fn set_repo_git_user(
    repo: &Path,
    name: Option<&str>,
    email: Option<&str>,
) -> AppResult<()> {
    let set = |key: &str, val: &str| -> AppResult<()> {
        let out = git_in(repo)
            .args(["config", "--local", key, val])
            .output()?;
        if !out.status.success() {
            return Err(AppError::Git(format!(
                "git config --local {} failed: {}",
                key,
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        Ok(())
    };
    let unset = |key: &str| -> AppResult<()> {
        // Ignore failures — unsetting an absent key just means there was
        // nothing to remove.
        let _ = git_in(repo)
            .args(["config", "--local", "--unset", key])
            .output();
        Ok(())
    };
    match name {
        Some(n) if !n.trim().is_empty() => set("user.name", n.trim())?,
        _ => unset("user.name")?,
    }
    match email {
        Some(e) if !e.trim().is_empty() => set("user.email", e.trim())?,
        _ => unset("user.email")?,
    }
    Ok(())
}

pub fn checkout_sha(repo: &Path, sha: &str) -> AppResult<()> {
    // Detached-HEAD checkout: `git checkout <sha>`. Refuses if the working
    // tree would be overwritten, same as git's default.
    run_git(repo, &["checkout", sha])?;
    Ok(())
}

/// Detached-HEAD checkout that carries a dirty working tree through, for the
/// "local changes would be overwritten by checkout" recovery. Unlike merge
/// (`--autostash`), `git checkout` has no autostash flag, so we drive it by
/// hand: stash(-u) → checkout → pop. A checkout can't pause mid-op the way a
/// merge can — it either swaps the tree wholesale or refuses up front — so on
/// a checkout failure we pop straight back to restore the pre-op state
/// (popping onto the unchanged base can't conflict). Only the final pop of
/// the carried changes onto the *new* commit can conflict; when it does, git
/// keeps the stash and leaves the markers in the tree
/// (`checked_out_with_conflicts`), exactly like the Bring branch-switch path.
pub fn checkout_sha_with_stash(repo: &Path, sha: &str) -> AppResult<DirtySwitchOutcome> {
    let status = get_repo_status(repo)?;
    if status.working_tree_clean {
        checkout_sha(repo, sha)?;
        return Ok(DirtySwitchOutcome {
            outcome: "switched".into(),
            kept_stash: None,
        });
    }
    let msg = format!("Gitsktop: carrying changes onto {}", sha);
    let stashed = stash_push(repo, Some(&msg), true, &[], &[])?;
    if let Err(e) = checkout_sha(repo, sha) {
        if let Some(s) = stashed.as_deref() {
            let _ = stash_pop(repo, s);
        }
        return Err(e);
    }
    let popped = match stashed.as_deref() {
        Some(s) => stash_pop(repo, s),
        None => Ok(()),
    };
    match popped {
        Ok(()) => Ok(DirtySwitchOutcome {
            outcome: "carried_via_stash".into(),
            kept_stash: None,
        }),
        Err(_) => Ok(DirtySwitchOutcome {
            outcome: "carried_with_conflicts".into(),
            kept_stash: Some(msg),
        }),
    }
}

/// Start a new orphan branch — a fresh root with no history — via
/// `git switch --orphan <name>` (git ≥ 2.27; never `checkout --orphan`).
/// The command clears tracked files from the working tree to begin the new
/// history, so we refuse up front unless the tree is clean (otherwise
/// uncommitted work would be lost). Untracked files are left in place. The
/// first commit on the branch becomes the disconnected root.
pub fn create_orphan_branch(repo: &Path, name: &str) -> AppResult<()> {
    let status = get_repo_status(repo)?;
    if !status.working_tree_clean {
        return Err(AppError::Git(
            "The working tree has uncommitted changes. Commit or stash them \
             first — starting an orphan branch clears tracked files to begin a \
             fresh history."
                .into(),
        ));
    }
    run_git(repo, &["switch", "--orphan", name])?;
    Ok(())
}

pub fn create_branch(repo: &Path, name: &str, base: Option<&str>, switch_to_new: bool) -> AppResult<()> {
    // Goes to git as a positional, so it must not be able to read as a flag.
    if base.is_some_and(|b| b.starts_with('-')) {
        return Err(AppError::Git("That isn't a commit or branch git can start from.".into()));
    }
    if switch_to_new {
        let mut args: Vec<&str> = vec!["switch", "-c", name];
        if let Some(b) = base {
            args.push(b);
        }
        run_git(repo, &args)?;
    } else {
        let mut args: Vec<&str> = vec!["branch", name];
        if let Some(b) = base {
            args.push(b);
        }
        run_git(repo, &args)?;
    }
    Ok(())
}

/// Branches in the order they were most recently checked out, parsed from
/// HEAD's reflog ("checkout: moving from X to Y" → Y). Most-recent-first,
/// deduplicated, detached-HEAD SHAs skipped. The result may name branches
/// that have since been deleted — the caller intersects it with the live
/// branch list. Best-effort: a repo with no reflog (fresh clone) yields an
/// empty vec rather than an error.
pub fn recent_branches(repo: &Path, limit: usize) -> AppResult<Vec<String>> {
    let out = match run_git(repo, &["reflog", "--format=%gs"]) {
        Ok(o) => o,
        Err(_) => return Ok(Vec::new()),
    };
    let mut seen = std::collections::HashSet::new();
    let mut result = Vec::new();
    for line in out.lines() {
        // "checkout: moving from <from> to <to>". Ref names can't contain
        // spaces, so splitting on the final " to " is unambiguous.
        let rest = match line.strip_prefix("checkout: moving from ") {
            Some(r) => r,
            None => continue,
        };
        let to = match rest.rsplit_once(" to ") {
            Some((_, to)) => to.trim(),
            None => continue,
        };
        // Skip detached-HEAD checkouts (a bare 40-hex SHA is not a branch).
        if to.len() == 40 && to.chars().all(|c| c.is_ascii_hexdigit()) {
            continue;
        }
        if seen.insert(to.to_string()) {
            result.push(to.to_string());
            if result.len() >= limit {
                break;
            }
        }
    }
    Ok(result)
}

#[derive(Debug, Clone, Serialize)]
pub struct BranchDivergence {
    /// Short local branch name.
    pub name: String,
    /// Commits on this branch not on `base` (how far ahead of base it is).
    pub ahead: u32,
    /// Commits on `base` not on this branch (how far behind base it is).
    pub behind: u32,
}

/// Ahead/behind counts of every LOCAL branch relative to `base` (usually the
/// current branch), for the badges in the branch picker. One
/// `git rev-list --left-right --count base...branch` per branch — cheap
/// individually, and there are rarely many local branches. `base` itself is
/// omitted. Branches that can't be compared (e.g. unrelated histories that
/// make the command error) are skipped rather than failing the whole set.
pub fn branch_divergence(repo: &Path, base: &str) -> AppResult<Vec<BranchDivergence>> {
    let out = run_git(
        repo,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )?;
    let mut result = Vec::new();
    for name in out.lines().map(|l| l.trim()).filter(|l| !l.is_empty()) {
        if name == base {
            continue;
        }
        // `base...name` symmetric difference: left = base-only (behind),
        // right = name-only (ahead). `--left-right --count` prints "L\tR".
        let counts = match run_git(
            repo,
            &[
                "rev-list",
                "--left-right",
                "--count",
                &format!("{}...{}", base, name),
            ],
        ) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let mut nums = counts.split_whitespace();
        let behind = nums.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        let ahead = nums.next().and_then(|s| s.parse().ok()).unwrap_or(0);
        result.push(BranchDivergence {
            name: name.to_string(),
            ahead,
            behind,
        });
    }
    Ok(result)
}

/// Local branches fully merged into HEAD (their tip is an ancestor of the
/// current branch) and therefore safe to delete with `git branch -d`. The
/// current branch and the well-known protected names (main/master/develop/
/// trunk) are excluded so the "prune merged" action never offers to delete
/// the branch you're on or the mainline.
pub fn merged_branches(repo: &Path) -> AppResult<Vec<String>> {
    const PROTECTED: [&str; 4] = ["main", "master", "develop", "trunk"];
    // `--format` before `--merged`: otherwise git reads the `--format=…`
    // token as the optional <commit> argument to `--merged` and errors.
    let out = run_git(repo, &["branch", "--format=%(refname:short)", "--merged"])?;
    let current = run_git(repo, &["symbolic-ref", "--short", "--quiet", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string());
    let merged = out
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .filter(|l| current.as_deref() != Some(l))
        .filter(|l| !PROTECTED.contains(l))
        .map(|l| l.to_string())
        .collect();
    Ok(merged)
}

/// Total number of commits reachable from `refspec` (`git rev-list --count`).
/// Returns 0 for an empty repo / unborn HEAD (where the command errors) so the
/// caller can render "0 commits" rather than failing the whole history load.
pub fn count_commits(repo: &Path, refspec: &str) -> AppResult<u32> {
    match run_git(repo, &["rev-list", "--count", refspec]) {
        Ok(out) => Ok(out.trim().parse::<u32>().unwrap_or(0)),
        Err(_) => Ok(0),
    }
}

/// The `--format` string for a full `CommitSummary` record.
///
/// `%b` (body) is intentionally last so its embedded newlines stay inside
/// the record: records split on RECORD_SEP (0x1e) and fields on FIELD_SEP
/// (0x1f), neither of which appears in normal commit text. `%P` is the
/// parent list, space-separated — empty for a root commit, one sha for an
/// ordinary commit, two or more for a merge — and sits BEFORE `%s`/`%d`/`%b`
/// for the same reason `%b` stays last: only the body can contain newlines,
/// so everything with a fixed shape has to precede it.
fn commit_record_format() -> String {
    format!(
        "{f}%H{f}%h{f}%P{f}%an{f}%ae{f}%cn{f}%ce{f}%aI{f}%s{f}%d{f}%b{r}",
        f = FIELD_SEP,
        r = RECORD_SEP
    )
}

/// Parse `git log` output produced with `commit_record_format()`. Shared by
/// `list_commits` and `search_commits` so the two can never drift.
fn parse_commit_records(stdout: &str) -> Vec<CommitSummary> {
    let mut commits = Vec::new();
    for rec in stdout.split(RECORD_SEP) {
        let rec = rec.trim_start_matches('\n');
        if rec.is_empty() {
            continue;
        }
        let mut parts = rec.split(FIELD_SEP);
        let _empty = parts.next();
        let sha = parts.next().unwrap_or("").trim().to_string();
        let short = parts.next().unwrap_or("").to_string();
        let parents: Vec<String> = parts
            .next()
            .unwrap_or("")
            .split_whitespace()
            .map(|p| p.to_string())
            .collect();
        let an = parts.next().unwrap_or("").to_string();
        let ae = parts.next().unwrap_or("").to_string();
        let cn = parts.next().unwrap_or("").to_string();
        let ce = parts.next().unwrap_or("").to_string();
        let ts = parts.next().unwrap_or("").to_string();
        let subject = parts.next().unwrap_or("").to_string();
        let decorations = parts.next().unwrap_or("").to_string();
        // git appends a trailing newline after the format; trim it off the body.
        let body = parts.next().unwrap_or("").trim_end().to_string();
        if sha.is_empty() {
            continue;
        }
        let (refs, tags) = parse_decorations(&decorations);
        commits.push(CommitSummary {
            sha,
            short_sha: short,
            parents,
            author_name: an,
            author_email: ae,
            committer_name: cn,
            committer_email: ce,
            timestamp: ts,
            message: subject,
            body,
            refs,
            tags,
        });
    }
    commits
}

pub fn list_commits(repo: &Path, refspec: &str, limit: u32) -> AppResult<Vec<CommitSummary>> {
    let limit_arg = format!("-n{}", limit);
    let format_arg = format!("--format={}", commit_record_format());
    let stdout = match run_git(repo, &["log", &limit_arg, &format_arg, refspec]) {
        Ok(out) => out,
        // Empty repo / unborn HEAD: no commits to list yet. Mirror count_commits'
        // graceful behaviour rather than surfacing the raw git error. Any other
        // failure (bad refspec, corrupt repo) still propagates.
        Err(_) if !has_head_commit(repo) => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    Ok(parse_commit_records(&stdout))
}

// ===== Commit search =====

/// How many matches a search will collect before it stops looking. A
/// bounded scan keeps a one-character query on a 100k-commit repo from
/// building a vector of the entire history; the UI says when it truncated.
const SEARCH_MATCH_CAP: usize = 2000;

#[derive(Debug, Clone, Serialize)]
pub struct CommitSearchPage {
    pub commits: Vec<CommitSummary>,
    /// Total matches found, across every predicate, before paging.
    pub total: usize,
    /// The scan hit `SEARCH_MATCH_CAP` — there may be older matches the
    /// user cannot reach. Say so rather than implying the list is complete.
    pub truncated: bool,
}

/// Run one `git log` predicate and collect `(sha, author date)` pairs.
/// A failing predicate contributes nothing rather than failing the search:
/// `--author` on a pattern git dislikes, say, should not take the message
/// results down with it.
fn search_pass(repo: &Path, refspec: &str, extra: &[&str]) -> (Vec<(String, i64)>, bool) {
    // `%ct` — committer date as a Unix timestamp. Two deliberate choices.
    // Numeric, because `%cI` strings carry each commit's own UTC offset and
    // comparing them lexically puts `…T10:00+05:00` ahead of `…T06:00Z`
    // although the second is newer. And *committer* date, because that is
    // what `git log` orders by, so a rebased or cherry-picked commit sits
    // in the same place in search results as it does in the history list.
    let fmt = format!("--format=%H{f}%ct", f = FIELD_SEP);
    let cap = format!("-n{}", SEARCH_MATCH_CAP);
    let mut args: Vec<&str> = vec!["log", &cap, &fmt];
    args.extend_from_slice(extra);
    args.push(refspec);
    let out = match run_git(repo, &args) {
        Ok(o) => o,
        Err(_) => return (Vec::new(), false),
    };
    let found: Vec<(String, i64)> = out
        .lines()
        .filter_map(|l| {
            let mut it = l.splitn(2, FIELD_SEP);
            let sha = it.next()?.trim();
            let ts = it.next().unwrap_or("").trim().parse::<i64>().unwrap_or(0);
            (!sha.is_empty()).then(|| (sha.to_string(), ts))
        })
        .collect();
    // Exactly at the cap means git had more to give. Reporting truncation
    // from the size of the *union* instead would claim a truncated scan
    // whenever several predicates each returned a lot without any of them
    // hitting its limit.
    let capped = found.len() >= SEARCH_MATCH_CAP;
    (found, capped)
}

/// Search the whole history rather than the loaded page.
///
/// git ANDs `--grep` with `--author`, and there is no way to express "message
/// OR author OR ref OR hash" in a single invocation — so each predicate runs
/// as its own cheap `--format=%H` pass and the results are unioned here.
/// Only the requested page is then hydrated into full records, so the
/// expensive formatting is bounded by page size, not by match count.
///
/// `search_contents` adds git's pickaxe (`-S`), which diffs every commit it
/// walks and is by far the slowest predicate. It is opt-in for that reason.
pub fn search_commits(
    repo: &Path,
    refspec: &str,
    query: &str,
    search_contents: bool,
    limit: u32,
    skip: u32,
) -> AppResult<CommitSearchPage> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(CommitSearchPage {
            commits: Vec::new(),
            total: 0,
            truncated: false,
        });
    }
    if !has_head_commit(repo) {
        return Ok(CommitSearchPage {
            commits: Vec::new(),
            total: 0,
            truncated: false,
        });
    }

    // Insertion order is preserved so equal-dated commits keep a stable
    // position across repeated searches.
    let mut hits: Vec<(String, i64)> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    // Set by any pass that came back exactly at its cap — i.e. git had more
    // to give. Derived per pass rather than from the union's size.
    let mut any_capped = false;
    let mut push_all = |found: Vec<(String, i64)>,
                        hits: &mut Vec<(String, i64)>,
                        seen: &mut std::collections::HashSet<String>| {
        for (sha, ts) in found {
            if seen.insert(sha.clone()) {
                hits.push((sha, ts));
            }
        }
    };

    // Message: `--grep` matches subject AND body, which is exactly the gap
    // the in-memory filter had. `--fixed-strings` so a query containing
    // regex metacharacters means what the user typed.
    let grep = format!("--grep={}", q);
    {
        let (found, capped) = search_pass(repo, refspec, &["-i", "--fixed-strings", &grep]);
        any_capped |= capped;
        push_all(found, &mut hits, &mut seen);
    }

    // Author: git matches this against name and email together.
    // `--fixed-strings` applies to `--author` as well as `--grep`, and it
    // has to: without it the query is a POSIX regex, so searching "a.b"
    // also returns "a-b", and a query containing a stray `[` makes git
    // fatal — which `search_pass` would swallow into silence.
    let author = format!("--author={}", q);
    {
        let (found, capped) = search_pass(repo, refspec, &["-i", "--fixed-strings", &author]);
        any_capped |= capped;
        push_all(found, &mut hits, &mut seen);
    }

    // Refs: branch and tag names containing the query, resolved to the
    // commits they point at.
    //
    // Enumerated and matched in Rust rather than with a `refs/heads/*q*`
    // glob, for two reasons found the hard way. for-each-ref's wildmatch
    // does not let `*` cross a `/`, so `refs/remotes/*main*` never matches
    // `refs/remotes/origin/main` and no remote-tracking branch was findable
    // at all — nor was a local `feature/login` findable by "login". And the
    // glob is case-sensitive while every other predicate here passes `-i`.
    //
    // The `%(if)` dance is equally load-bearing: for an annotated tag,
    // `%(*objectname)` is the commit and `%(objectname)` is the tag object,
    // and concatenating them yields one 80-character string that makes the
    // hydration call below fatal — taking every other ref down with it,
    // since one bad argument fails the whole `git log`.
    let ref_fmt = format!(
        "--format=%(refname){f}%(if)%(*objectname)%(then)%(*objectname)%(else)%(objectname)%(end)",
        f = FIELD_SEP
    );
    let needle = q.to_lowercase();
    if let Ok(out) = run_git(
        repo,
        &[
            "for-each-ref",
            &ref_fmt,
            "refs/heads",
            "refs/tags",
            "refs/remotes",
        ],
    ) {
        // A ref sha is not necessarily reachable from `refspec`, and it has
        // no date yet — one `--no-walk` pass settles both. Only well-formed
        // object ids are passed on, so a surprise in the ref list degrades
        // to a missing ref rather than a failed predicate.
        let ref_shas: Vec<String> = out
            .lines()
            .filter_map(|l| {
                let (name, oid) = l.trim().split_once(FIELD_SEP)?;
                let oid = oid.trim();
                let matches = name.to_lowercase().contains(&needle);
                let well_formed =
                    oid.len() == 40 && oid.chars().all(|c| c.is_ascii_hexdigit());
                (matches && well_formed).then(|| oid.to_string())
            })
            .collect();
        if !ref_shas.is_empty() {
            let fmt = format!("--format=%H{f}%ct", f = FIELD_SEP);
            let mut args: Vec<&str> = vec!["log", "--no-walk=unsorted", &fmt];
            for r in &ref_shas {
                args.push(r);
            }
            if let Ok(o) = run_git(repo, &args) {
                let found: Vec<(String, i64)> = o
                    .lines()
                    .filter_map(|l| {
                        let mut it = l.splitn(2, FIELD_SEP);
                        let sha = it.next()?.trim();
                        let ts =
                            it.next().unwrap_or("").trim().parse::<i64>().unwrap_or(0);
                        (!sha.is_empty()).then(|| (sha.to_string(), ts))
                    })
                    .collect();
                push_all(found, &mut hits, &mut seen);
            }
        }
    }

    // Hash: git resolves a unique abbreviated sha on its own, so this covers
    // both a pasted short sha and a full one. `^{commit}` keeps a tag or
    // tree oid from sneaking in.
    if q.len() >= 4 && q.chars().all(|c| c.is_ascii_hexdigit()) {
        let spec = format!("{}^{{commit}}", q);
        if let Ok(out) = run_git(repo, &["rev-parse", "--verify", "--quiet", &spec]) {
            let sha = out.trim().to_string();
            if !sha.is_empty() {
                let fmt = format!("--format=%H{f}%ct", f = FIELD_SEP);
                if let Ok(o) = run_git(repo, &["log", "--no-walk", &fmt, &sha]) {
                    let found: Vec<(String, i64)> = o
                        .lines()
                        .filter_map(|l| {
                            let mut it = l.splitn(2, FIELD_SEP);
                            let s = it.next()?.trim();
                            let d =
                                it.next().unwrap_or("").trim().parse::<i64>().unwrap_or(0);
                            (!s.is_empty()).then(|| (s.to_string(), d))
                        })
                        .collect();
                    push_all(found, &mut hits, &mut seen);
                }
            }
        }
    }

    // Contents (pickaxe): commits that changed the number of occurrences of
    // the string. Opt-in — it diffs every commit it walks.
    if search_contents {
        let pickaxe = format!("-S{}", q);
        let (found, capped) = search_pass(repo, refspec, &[&pickaxe]);
        any_capped |= capped;
        push_all(found, &mut hits, &mut seen);
    }

    // Newest first, matching the plain history order. Each pass is already
    // sorted, but the union of several is not.
    hits.sort_by(|a, b| b.1.cmp(&a.1));
    let truncated = any_capped;
    let total = hits.len();

    let page: Vec<&str> = hits
        .iter()
        .skip(skip as usize)
        .take(limit as usize)
        .map(|(sha, _)| sha.as_str())
        .collect();
    if page.is_empty() {
        return Ok(CommitSearchPage {
            commits: Vec::new(),
            total,
            truncated,
        });
    }

    // Hydrate only the page. `--no-walk=unsorted` keeps the order we pass in,
    // which is the date order computed above.
    let format_arg = format!("--format={}", commit_record_format());
    let mut args: Vec<&str> = vec!["log", "--no-walk=unsorted", &format_arg];
    args.extend_from_slice(&page);
    let stdout = run_git(repo, &args)?;
    Ok(CommitSearchPage {
        commits: parse_commit_records(&stdout),
        total,
        truncated,
    })
}

/// Split `%d` decorations into (all refs, tag names). Tags land in BOTH —
/// prefix-stripped in `refs` so the badge row keeps rendering them, and
/// separately in `tags` so the UI knows which decorations are tags without
/// the old v-prefix heuristic.
fn parse_decorations(s: &str) -> (Vec<String>, Vec<String>) {
    let s = s.trim();
    if s.is_empty() {
        return (Vec::new(), Vec::new());
    }
    // Only the wrapping pair: `%d` is ` (a, b)`, and a ref name may itself end
    // in a bracket. A leftover "(" also hid a leading `tag: ` or `HEAD -> `.
    let inner = s
        .strip_prefix('(')
        .and_then(|s| s.strip_suffix(')'))
        .unwrap_or(s);
    let mut refs = Vec::new();
    let mut tags = Vec::new();
    for raw in inner.split(',') {
        let entry = raw.trim().trim_start_matches("HEAD -> ");
        if entry.is_empty() {
            continue;
        }
        if let Some(tag) = entry.strip_prefix("tag: ") {
            if !tag.is_empty() {
                tags.push(tag.to_string());
                refs.push(tag.to_string());
            }
        } else {
            refs.push(entry.to_string());
        }
    }
    (refs, tags)
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkingChange {
    pub path: String,
    pub old_path: Option<String>,
    pub index_status: String,
    pub worktree_status: String,
    pub kind: ChangeKind,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Conflicted,
    StagedAndUnstaged,
    Staged,
    Unstaged,
    Untracked,
    Ignored,
}

fn classify(x: char, y: char) -> ChangeKind {
    if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        return ChangeKind::Conflicted;
    }
    if x == '?' && y == '?' {
        return ChangeKind::Untracked;
    }
    if x == '!' && y == '!' {
        return ChangeKind::Ignored;
    }
    let staged = x != ' ' && x != '?' && x != '!';
    let unstaged = y != ' ' && y != '?' && y != '!';
    match (staged, unstaged) {
        (true, true) => ChangeKind::StagedAndUnstaged,
        (true, false) => ChangeKind::Staged,
        (false, true) => ChangeKind::Unstaged,
        (false, false) => ChangeKind::Unstaged, // shouldn't happen with porcelain v1
    }
}

pub fn get_working_diff(
    repo: &Path,
    file: &str,
    staged: bool,
    is_untracked: bool,
    ignore_whitespace: bool,
) -> AppResult<FileDiff> {
    if is_untracked {
        return diff_for_untracked(repo, file);
    }
    // -w hides whitespace-only changes for READING. Hunk indices no longer
    // line up with the plain diff that the staging commands re-fetch, so the
    // frontend hides hunk and line staging while this is on.
    let source = selection_source_diff_with(repo, file, staged, ignore_whitespace)?;
    let text = String::from_utf8_lossy(&source.raw);
    let mut diff = parse_unified_diff(&text)
        .into_iter()
        .next()
        .unwrap_or_else(|| FileDiff {
            path: file.to_string(),
            old_path: None,
            status: FileStatus::Modified,
            hunks: Vec::new(),
            is_binary: false,
        });
    // The caller named exactly one path, so that is the path. The `diff --git`
    // line is ambiguous for a name with a space and is quoted for a non-ASCII one.
    diff.path = file.to_string();
    match source.rename_old {
        Some(old) => {
            diff.old_path = Some(old);
            diff.status = FileStatus::Renamed;
        }
        None => {
            if diff.old_path.is_some() {
                diff.old_path = Some(file.to_string());
            }
        }
    }
    Ok(diff)
}

fn diff_for_untracked(repo: &Path, file: &str) -> AppResult<FileDiff> {
    let target = repo.join(file);
    let mut is_binary = false;
    let mut hunk_lines: Vec<DiffLine> = Vec::new();
    let mut new_line_count: u32 = 0;
    if target.is_file() {
        let bytes = std::fs::read(&target).unwrap_or_default();
        // Treat as binary if any NUL byte in the first ~8 KB.
        let head = &bytes[..bytes.len().min(8192)];
        if head.iter().any(|&b| b == 0) {
            is_binary = true;
        } else {
            // Split on LF only, as git does: `\r` stays part of the line, and
            // the indices here have to match the patch line staging builds.
            let lines = split_blob_lines(&bytes);
            let no_final_newline = !bytes.is_empty() && !bytes.ends_with(b"\n");
            for (i, line) in lines.iter().enumerate() {
                // Hard cap on lines so we don't explode the renderer for huge files.
                if i >= UNTRACKED_DISPLAY_CAP {
                    hunk_lines.push(DiffLine {
                        kind: DiffLineKind::Context,
                        content: format!("… ({} more lines)", lines.len() - UNTRACKED_DISPLAY_CAP),
                        no_newline: false,
                    });
                    break;
                }
                hunk_lines.push(DiffLine {
                    kind: DiffLineKind::Add,
                    content: String::from_utf8_lossy(line).into_owned(),
                    no_newline: no_final_newline && i + 1 == lines.len(),
                });
                new_line_count += 1;
            }
        }
    }
    let hunks = if is_binary || hunk_lines.is_empty() {
        Vec::new()
    } else {
        vec![DiffHunk {
            header: format!("@@ -0,0 +1,{} @@ (new file)", new_line_count),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: new_line_count,
            lines: hunk_lines,
        }]
    };
    Ok(FileDiff {
        path: file.to_string(),
        old_path: None,
        status: FileStatus::Added,
        hunks,
        is_binary,
    })
}

pub fn stage_file(repo: &Path, file: &str) -> AppResult<()> {
    run_git(repo, &["add", "--", file])?;
    Ok(())
}

/// Build a minimal unified-diff patch that contains the file header(s) plus
/// only the selected hunks. Line numbers in retained hunks stay the same as
/// the original diff — `git apply --cached` reads them against HEAD/index,
/// so skipping a sibling hunk does not require renumbering.
fn extract_hunk_patch(raw_diff: &[u8], indices: &[usize]) -> Option<Vec<u8>> {
    if indices.is_empty() {
        return None;
    }
    let lines: Vec<&[u8]> = raw_diff.split_inclusive(|&b| b == b'\n').collect();
    let hunk_starts: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.starts_with(b"@@"))
        .map(|(i, _)| i)
        .collect();
    let first_hunk = *hunk_starts.first()?;
    let mut out = Vec::new();
    for line in &lines[..first_hunk] {
        out.extend_from_slice(line);
    }
    let mut wrote_any = false;
    for &idx in indices {
        if idx >= hunk_starts.len() {
            continue;
        }
        let start = hunk_starts[idx];
        let end = if idx + 1 < hunk_starts.len() {
            hunk_starts[idx + 1]
        } else {
            lines.len()
        };
        for line in &lines[start..end] {
            out.extend_from_slice(line);
        }
        wrote_any = true;
    }
    if !wrote_any {
        return None;
    }
    Some(out)
}

fn apply_cached_patch(repo: &Path, patch: &[u8], reverse: bool) -> AppResult<()> {
    // Try the strict path first (>0 context, standard apply). If that fails,
    // retry with --unidiff-zero so zero-context patches (rare with -U3 but
    // possible for first/last-line edits) still go through.
    apply_cached_patch_inner(repo, patch, reverse, false)
        .or_else(|_| apply_cached_patch_inner(repo, patch, reverse, true))
}

fn apply_cached_patch_inner(
    repo: &Path,
    patch: &[u8],
    reverse: bool,
    unidiff_zero: bool,
) -> AppResult<()> {
    let mut cmd = git_in(repo);
    cmd
        .arg("apply")
        .arg("--cached")
        .arg("--whitespace=nowarn");
    if unidiff_zero {
        cmd.arg("--unidiff-zero");
    }
    if reverse {
        cmd.arg("--reverse");
    }
    cmd.arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| AppError::Git("could not open stdin to git apply".into()))?;
        stdin.write_all(patch)?;
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git apply failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

pub fn stage_hunks(repo: &Path, file: &str, indices: &[usize]) -> AppResult<()> {
    let source = selection_source_diff(repo, file, false)?;
    let patch = extract_hunk_patch(&source.raw, indices)
        .ok_or_else(|| AppError::Git("nothing to stage (no matching hunks)".into()))?;
    apply_cached_patch(repo, &patch, false)
}

/// If `file` is the new path of a staged rename, return the old path.
fn staged_rename_old_path(repo: &Path, file: &str) -> AppResult<Option<String>> {
    // `-z` because the default output quotes any non-ASCII path, and a quoted
    // name never equals `file`.
    let out = run_git(
        repo,
        &["diff", "--cached", "--name-status", "--find-renames", "-z"],
    )?;
    let mut parts = out.split('\0');
    while let Some(status) = parts.next() {
        if status.starts_with('R') || status.starts_with('C') {
            let (Some(old), Some(new)) = (parts.next(), parts.next()) else {
                break;
            };
            if status.starts_with('R') && new == file {
                return Ok(Some(old.to_string()));
            }
        } else {
            parts.next();
        }
    }
    Ok(None)
}

/// A path as a patch header spells it, C-quoted when git would quote it.
fn patch_path(prefix: &str, file: &str) -> Vec<u8> {
    let bytes = file.as_bytes();
    let needs_quote = bytes
        .iter()
        .any(|&b| b < 0x20 || b == 0x7f || b == b'"' || b == b'\\');
    if !needs_quote {
        return [prefix.as_bytes(), bytes].concat();
    }
    let mut out = vec![b'"'];
    out.extend_from_slice(prefix.as_bytes());
    for &b in bytes {
        match b {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\t' => out.extend_from_slice(b"\\t"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b if b < 0x20 || b == 0x7f => out.extend_from_slice(format!("\\{:03o}", b).as_bytes()),
            b => out.push(b),
        }
    }
    out.push(b'"');
    out
}

/// Rewrite a rename-paired patch into a plain modify of the new path: the
/// header is regenerated and the hunks are kept byte for byte. Reverse-applying
/// the result touches only the staged *content* — the rename pair itself (old
/// deleted, new present) stays in the index.
fn rewrite_rename_patch_to_modify(patch: &[u8], new: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(patch.len());
    let (a, b) = (patch_path("a/", new), patch_path("b/", new));
    out.extend_from_slice(b"diff --git ");
    out.extend_from_slice(&a);
    out.push(b' ');
    out.extend_from_slice(&b);
    out.extend_from_slice(b"\n--- ");
    out.extend_from_slice(&a);
    out.extend_from_slice(b"\n+++ ");
    out.extend_from_slice(&b);
    out.push(b'\n');
    let mut in_hunks = false;
    for line in patch.split_inclusive(|&c| c == b'\n') {
        in_hunks = in_hunks || line.starts_with(b"@@");
        if in_hunks {
            out.extend_from_slice(line);
        }
    }
    out
}

/// The one diff a path's lines are displayed from and acted on.
struct SelectionSource {
    /// Unmodified `git diff` output. A staged rename keeps its rename headers
    /// here, so the display can say so; acting on it rewrites them first.
    raw: Vec<u8>,
    rename_old: Option<String>,
}

fn selection_source_diff(repo: &Path, file: &str, staged: bool) -> AppResult<SelectionSource> {
    selection_source_diff_with(repo, file, staged, false)
}

/// Display and action must share this. `git diff` alone honours `diff.context`,
/// `diff.noprefix`, a configured external diff and textconv, and a staged rename
/// under its new path alone is a whole-file addition, so two separately written
/// command lines give two different sets of hunks for the same indices.
///
/// The `-c` settings are configuration on purpose. `--no-relative` would be the
/// flag, but it is much newer than the git this app supports.
fn selection_source_diff_with(
    repo: &Path,
    file: &str,
    staged: bool,
    ignore_whitespace: bool,
) -> AppResult<SelectionSource> {
    let rename_old = if staged {
        staged_rename_old_path(repo, file)?
    } else {
        None
    };
    let mut args: Vec<&str> = vec![
        "--literal-pathspecs",
        "-c",
        "diff.suppressBlankEmpty=false",
        "-c",
        "diff.relative=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "-U3",
        "--src-prefix=a/",
        "--dst-prefix=b/",
    ];
    if staged {
        args.push("--cached");
    }
    if ignore_whitespace {
        args.push("-w");
    }
    if rename_old.is_some() {
        args.push("--find-renames");
    } else {
        args.push("--no-renames");
    }
    args.push("--");
    if let Some(old) = rename_old.as_deref() {
        args.push(old);
    }
    args.push(file);
    Ok(SelectionSource {
        raw: run_git_bytes(repo, &args)?,
        rename_old,
    })
}

pub fn unstage_hunks(repo: &Path, file: &str, indices: &[usize]) -> AppResult<()> {
    // A staged rename diffed under its new-path pathspec alone degrades to
    // a whole-file "new file" diff, and reverse-applying any hunk of that
    // REMOVES the file from the index (rename destroyed, file untracked).
    // Pair the rename explicitly and rewrite the patch to a plain modify
    // of the new path so only the selected content unstages.
    let source = selection_source_diff(repo, file, true)?;
    let raw = match source.rename_old {
        Some(_) => rewrite_rename_patch_to_modify(&source.raw, file),
        None => source.raw,
    };
    let patch = extract_hunk_patch(&raw, indices)
        .ok_or_else(|| AppError::Git("nothing to unstage (no matching hunks)".into()))?;
    apply_cached_patch(repo, &patch, true)
}

// ===== Line staging =====

/// Refusal for anything the on-screen selection no longer describes.
const STALE_SELECTION: &str =
    "The file changed since this diff was shown. Refresh and select the lines again.";

/// `diff_for_untracked` shows this many lines, then a fake context line.
const UNTRACKED_DISPLAY_CAP: usize = 2000;

/// Lines picked from one hunk of the displayed diff.
#[derive(Debug, Clone, Deserialize)]
pub struct HunkLineSelection {
    pub hunk_index: usize,
    /// Indices into `DiffHunk.lines`. Only added and deleted lines can be picked.
    pub line_indices: Vec<usize>,
    /// What the UI showed at those indices, prefix included (`+foo`), parallel
    /// to `line_indices`. A difference means the file moved under the selection.
    pub expected_lines: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinePatchDirection {
    /// Stage. The patch applies as written, onto the diff's old side.
    Forward,
    /// Unstage, discard. The patch applies with `--reverse`, onto the new side.
    Reverse,
}

struct RawLine<'a> {
    kind: DiffLineKind,
    /// The whole line after its prefix, `\r` included, without the LF.
    body: &'a [u8],
    /// The verbatim `\ No newline` line following this one.
    marker: Option<&'a [u8]>,
}

struct RawHunk<'a> {
    old_start: u32,
    old_lines: u32,
    new_start: u32,
    new_lines: u32,
    lines: Vec<RawLine<'a>>,
}

struct RawPatch<'a> {
    /// Header lines without their LF: `diff --git` through `+++`.
    header: Vec<&'a [u8]>,
    hunks: Vec<RawHunk<'a>>,
}

/// Split one file's diff into bytes, on the same counting as `parse_unified_diff`.
fn parse_raw_patch(raw: &[u8]) -> AppResult<RawPatch<'_>> {
    let mut patch = RawPatch {
        header: Vec::new(),
        hunks: Vec::new(),
    };
    let mut counter = HunkBodyCounter { old: 0, new: 0 };
    let body = raw.strip_suffix(b"\n").unwrap_or(raw);
    if body.is_empty() {
        return Err(AppError::Git(STALE_SELECTION.into()));
    }
    let malformed = || AppError::Git("could not read git's diff output".to_string());
    for line in body.split(|&b| b == b'\n') {
        if let Some(hunk) = patch.hunks.last_mut() {
            match counter.next(line) {
                HunkBodyLine::Line(kind) => {
                    hunk.lines.push(RawLine {
                        kind,
                        body: line.get(1..).unwrap_or(&[]),
                        marker: None,
                    });
                    continue;
                }
                HunkBodyLine::NoNewlineMarker => {
                    hunk.lines.last_mut().ok_or_else(malformed)?.marker = Some(line);
                    continue;
                }
                HunkBodyLine::End => {
                    if counter.old != 0 || counter.new != 0 {
                        return Err(malformed());
                    }
                }
            }
        }
        if line.starts_with(b"@@") {
            let h = parse_hunk_header(&String::from_utf8_lossy(line)).ok_or_else(malformed)?;
            counter = HunkBodyCounter {
                old: h.old_lines,
                new: h.new_lines,
            };
            patch.hunks.push(RawHunk {
                old_start: h.old_start,
                old_lines: h.old_lines,
                new_start: h.new_start,
                new_lines: h.new_lines,
                lines: Vec::new(),
            });
        } else if patch.hunks.is_empty() {
            patch.header.push(line);
        } else {
            // A second file's header after hunks: not one file's diff.
            return Err(AppError::Git(
                "This path has more than one diff section (a type change?), so it can't be \
                 staged by line."
                    .into(),
            ));
        }
    }
    if counter.old != 0 || counter.new != 0 {
        return Err(malformed());
    }
    Ok(patch)
}

/// `--- /dev/null` / `+++ b/x` (or the mirror image) as a plain modify header.
/// The name comes from the side that has one, so its quoting is git's own.
fn modify_header_lines(header: &[&[u8]]) -> AppResult<Vec<Vec<u8>>> {
    let named = header
        .iter()
        .find_map(|l| {
            l.strip_prefix(b"+++ ")
                .or_else(|| l.strip_prefix(b"--- "))
                .filter(|n| !n.starts_with(b"/dev/null"))
        })
        .ok_or_else(|| AppError::Git("could not read git's diff output".to_string()))?;
    let (quote, rest): (&[u8], &[u8]) = match named.strip_prefix(b"\"") {
        Some(r) => (b"\"", r),
        None => (b"", named),
    };
    let path = rest
        .strip_prefix(b"a/")
        .or_else(|| rest.strip_prefix(b"b/"))
        .ok_or_else(|| AppError::Git("could not read git's diff output".to_string()))?;
    let spelled = |prefix: &[u8]| [quote, prefix, path].concat();
    let mut out = Vec::new();
    for line in header {
        if line.starts_with(b"diff --git ") {
            out.push(line.to_vec());
        }
    }
    out.push([b"--- ".as_slice(), &spelled(b"a/")].concat());
    out.push([b"+++ ".as_slice(), &spelled(b"b/")].concat());
    Ok(out)
}

/// Check the selection against the fresh diff and index it by hunk.
fn validated_line_sets(
    patch: &RawPatch<'_>,
    selection: &[HunkLineSelection],
    tolerate_cr: bool,
) -> AppResult<Vec<std::collections::BTreeSet<usize>>> {
    let stale = || AppError::Git(STALE_SELECTION.to_string());
    let mut sets = vec![std::collections::BTreeSet::new(); patch.hunks.len()];
    let trim_cr = |s: String| -> String {
        if tolerate_cr {
            s.trim_end_matches('\r').to_string()
        } else {
            s
        }
    };
    for sel in selection {
        let hunk = patch.hunks.get(sel.hunk_index).ok_or_else(stale)?;
        if sel.line_indices.len() != sel.expected_lines.len() {
            return Err(stale());
        }
        for (&li, expected) in sel.line_indices.iter().zip(&sel.expected_lines) {
            let line = hunk.lines.get(li).ok_or_else(stale)?;
            let prefix = match line.kind {
                DiffLineKind::Add => '+',
                DiffLineKind::Del => '-',
                DiffLineKind::Context => return Err(stale()),
            };
            let actual = format!("{prefix}{}", String::from_utf8_lossy(line.body));
            if trim_cr(actual) != trim_cr(expected.clone()) {
                return Err(stale());
            }
            sets[sel.hunk_index].insert(li);
        }
    }
    if sets.iter().all(|s| s.is_empty()) {
        return Err(AppError::Git("No lines are selected.".into()));
    }
    Ok(sets)
}

/// `-x` and `+x` differing only in the final newline are one change. Taking
/// half of it either deletes the line or duplicates it.
fn check_newline_pairs(hunk: &RawHunk<'_>, set: &std::collections::BTreeSet<usize>) -> AppResult<()> {
    let mut i = 0;
    while i < hunk.lines.len() {
        if hunk.lines[i].kind == DiffLineKind::Context {
            i += 1;
            continue;
        }
        let mut end = i;
        while end < hunk.lines.len() && hunk.lines[end].kind != DiffLineKind::Context {
            end += 1;
        }
        for d in i..end {
            for a in i..end {
                let (del, add) = (&hunk.lines[d], &hunk.lines[a]);
                if del.kind == DiffLineKind::Del
                    && add.kind == DiffLineKind::Add
                    && del.body == add.body
                    && del.marker.is_some() != add.marker.is_some()
                    && set.contains(&d) != set.contains(&a)
                {
                    return Err(AppError::Git(
                        "These two lines differ only by the newline at the end of the file. \
                         Select both."
                            .into(),
                    ));
                }
            }
        }
        i = end;
    }
    Ok(())
}

/// The selected lines of a one-file diff, as a patch for `git apply`.
///
/// Forward (stage): an unselected `+` is dropped and an unselected `-` becomes
/// context. Reverse (unstage, discard): an unselected `+` becomes context and an
/// unselected `-` is dropped. The rules really do differ: the side the patch
/// applies onto has to keep matching the file, and that is the old side going
/// forward and the new side going backward.
pub fn build_line_patch(
    raw: &[u8],
    selection: &[HunkLineSelection],
    direction: LinePatchDirection,
) -> AppResult<Vec<u8>> {
    build_line_patch_inner(raw, selection, direction, false)
}

fn build_line_patch_inner(
    raw: &[u8],
    selection: &[HunkLineSelection],
    direction: LinePatchDirection,
    tolerate_cr: bool,
) -> AppResult<Vec<u8>> {
    let patch = parse_raw_patch(raw)?;
    let sets = validated_line_sets(&patch, selection, tolerate_cr)?;

    let has_header = |prefix: &[u8]| patch.header.iter().any(|l| l.starts_with(prefix));
    let is_new = has_header(b"new file mode ");
    let is_deleted = has_header(b"deleted file mode ");
    let changed_total: usize = patch
        .hunks
        .iter()
        .map(|h| h.lines.iter().filter(|l| l.kind != DiffLineKind::Context).count())
        .sum();
    let selected_total: usize = sets.iter().map(|s| s.len()).sum();
    let partial = selected_total < changed_total;

    // The file survives a partial stage of a deletion or a partial unstage of an
    // addition, so those are modifies. The other two keep their headers: a
    // partial stage of an addition still creates the file, and a partial reverse
    // of a deletion still restores one that isn't there.
    let rewrite = partial
        && match direction {
            LinePatchDirection::Forward => is_deleted,
            LinePatchDirection::Reverse => is_new,
        };

    let mut out: Vec<u8> = Vec::with_capacity(raw.len());
    if rewrite {
        for line in modify_header_lines(&patch.header)? {
            out.extend_from_slice(&line);
            out.push(b'\n');
        }
    } else {
        for line in &patch.header {
            // A chmod in the same diff is not one of the selected lines.
            if line.starts_with(b"old mode ") || line.starts_with(b"new mode ") {
                continue;
            }
            out.extend_from_slice(line);
            out.push(b'\n');
        }
    }

    let no_newline_refusal = || {
        AppError::Git(
            "The last line of this file has no newline, so these lines can't be separated. \
             Select the changes around it together."
                .to_string(),
        )
    };

    // How far the side being produced has drifted from the side being matched.
    let mut offset: i64 = 0;
    for (hi, hunk) in patch.hunks.iter().enumerate() {
        let set = &sets[hi];
        if set.is_empty() {
            continue;
        }
        check_newline_pairs(hunk, set)?;
        let mut body: Vec<u8> = Vec::new();
        let (mut old_count, mut new_count) = (0u32, 0u32);
        let (mut old_ended, mut new_ended) = (false, false);
        for (li, line) in hunk.lines.iter().enumerate() {
            let selected = set.contains(&li);
            let kind = match (line.kind, selected, direction) {
                (DiffLineKind::Context, _, _) => DiffLineKind::Context,
                (DiffLineKind::Add, true, _) => DiffLineKind::Add,
                (DiffLineKind::Del, true, _) => DiffLineKind::Del,
                (DiffLineKind::Add, false, LinePatchDirection::Forward) => continue,
                (DiffLineKind::Del, false, LinePatchDirection::Reverse) => continue,
                (_, false, _) => DiffLineKind::Context,
            };
            let on_old = kind != DiffLineKind::Add;
            let on_new = kind != DiffLineKind::Del;
            // Nothing can follow a line with no newline on the same side: git
            // would run the two together ("foo" + "bar\n" = "foobar\n"), and it
            // does so without an error. A context line sits on both sides, which
            // is how converting an unselected line produces this.
            if (on_old && old_ended) || (on_new && new_ended) {
                return Err(no_newline_refusal());
            }
            if line.marker.is_some() {
                old_ended = old_ended || on_old;
                new_ended = new_ended || on_new;
            }
            old_count += on_old as u32;
            new_count += on_new as u32;
            body.push(match kind {
                DiffLineKind::Context => b' ',
                DiffLineKind::Add => b'+',
                DiffLineKind::Del => b'-',
            });
            body.extend_from_slice(line.body);
            body.push(b'\n');
            if let Some(marker) = line.marker {
                body.extend_from_slice(marker);
                body.push(b'\n');
            }
        }
        // One side is the source's own, untouched, so its numbers stand. The
        // other is recomputed, and a zero-count side names the line before.
        let (old_start, new_start) = match direction {
            LinePatchDirection::Forward => {
                let first = hunk.old_start as i64
                    + if hunk.old_lines == 0 { 1 } else { 0 }
                    + offset;
                offset += new_count as i64 - old_count as i64;
                (
                    hunk.old_start as i64,
                    if new_count == 0 { first - 1 } else { first },
                )
            }
            LinePatchDirection::Reverse => {
                let first = hunk.new_start as i64
                    + if hunk.new_lines == 0 { 1 } else { 0 }
                    + offset;
                offset += old_count as i64 - new_count as i64;
                (
                    if old_count == 0 { first - 1 } else { first },
                    hunk.new_start as i64,
                )
            }
        };
        out.extend_from_slice(
            format!("@@ -{old_start},{old_count} +{new_start},{new_count} @@\n").as_bytes(),
        );
        out.extend_from_slice(&body);
    }
    Ok(out)
}

/// Split into LF-terminated lines, without the terminators or a trailing empty.
fn split_blob_lines(bytes: &[u8]) -> Vec<&[u8]> {
    let body = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    if bytes.is_empty() {
        return Vec::new();
    }
    body.split(|&b| b == b'\n').collect()
}

/// A path relative to the repository, refused if it could reach outside it:
/// the restore command writes to it. Parents are checked because a symlinked
/// directory would carry the write somewhere else.
pub(crate) fn checked_worktree_path(repo: &Path, file: &str) -> AppResult<PathBuf> {
    use std::path::Component;
    let refuse = || AppError::Git(format!("{file} is not a path inside this repository"));
    let rel = Path::new(file);
    let mut at = repo.to_path_buf();
    let mut parts = rel.components().peekable();
    if parts.peek().is_none() {
        return Err(refuse());
    }
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            return Err(refuse());
        };
        if name.to_string_lossy().eq_ignore_ascii_case(".git") {
            return Err(refuse());
        }
        at.push(name);
        if parts.peek().is_some() {
            if let Ok(meta) = std::fs::symlink_metadata(&at) {
                if meta.file_type().is_symlink() {
                    return Err(refuse());
                }
            }
        }
    }
    Ok(at)
}

#[cfg(unix)]
fn fs_file_mode(meta: &std::fs::Metadata) -> &'static str {
    use std::os::unix::fs::PermissionsExt;
    if meta.permissions().mode() & 0o111 != 0 {
        "100755"
    } else {
        "100644"
    }
}

#[cfg(not(unix))]
fn fs_file_mode(_meta: &std::fs::Metadata) -> &'static str {
    "100644"
}

/// The refusals every line action shares. `git apply` runs at the repository
/// root, and a patch whose paths it can't place there is skipped with exit 0.
fn ensure_lines_actionable(repo: &Path, file: &str) -> AppResult<()> {
    checked_worktree_path(repo, file)?;
    let prefix = run_git(repo, &["rev-parse", "--show-prefix"])?;
    if !prefix.trim().is_empty() {
        return Err(AppError::Git(
            "Line staging needs the repository's top-level folder to be the one that's open."
                .into(),
        ));
    }
    let unmerged = run_git(repo, &["--literal-pathspecs", "ls-files", "-u", "--", file])?;
    if !unmerged.trim().is_empty() {
        return Err(AppError::Git(
            "This file has conflicts. Resolve them before staging by line.".into(),
        ));
    }
    Ok(())
}

/// Binary, symlink and submodule diffs print as text or nearly so, but their
/// lines aren't lines of a file.
fn ensure_patch_is_text(raw: &[u8]) -> AppResult<()> {
    let patch = parse_raw_patch(raw)?;
    for line in &patch.header {
        let s = String::from_utf8_lossy(line);
        if s.starts_with("Binary files ") || s.starts_with("GIT binary patch") {
            return Err(AppError::Git("Binary files can't be staged by line.".into()));
        }
        let is_mode_line = s.starts_with("new file mode ")
            || s.starts_with("deleted file mode ")
            || s.starts_with("old mode ")
            || s.starts_with("new mode ")
            || s.starts_with("index ");
        if is_mode_line && s.contains("120000") {
            return Err(AppError::Git("Symlinks can't be staged by line.".into()));
        }
        if is_mode_line && s.contains("160000") {
            return Err(AppError::Git("Submodules can't be staged by line.".into()));
        }
    }
    if patch.hunks.is_empty() {
        return Err(AppError::Git(STALE_SELECTION.into()));
    }
    Ok(())
}

pub(crate) fn is_untracked_path(repo: &Path, file: &str) -> AppResult<bool> {
    let cached = run_git_bytes(
        repo,
        &["--literal-pathspecs", "ls-files", "--cached", "--", file],
    )?;
    Ok(cached.is_empty())
}

/// A `new file` patch for an untracked file, as git would diff it: from the
/// blob `git add` would store, so a clean filter and autocrlf are already
/// applied. Truncated displays are refused because the visible indices stop
/// partway through the file.
fn untracked_source_patch(repo: &Path, file: &str) -> AppResult<Vec<u8>> {
    let target = checked_worktree_path(repo, file)?;
    let meta = std::fs::symlink_metadata(&target).map_err(|_| AppError::Git(STALE_SELECTION.into()))?;
    if meta.file_type().is_symlink() {
        return Err(AppError::Git("Symlinks can't be staged by line.".into()));
    }
    if !meta.is_file() {
        return Err(AppError::Git(format!("{file} is not a regular file.")));
    }
    let on_disk = std::fs::read(&target)?;
    if split_blob_lines(&on_disk).len() > UNTRACKED_DISPLAY_CAP {
        return Err(AppError::Git(format!(
            "This file is longer than the {UNTRACKED_DISPLAY_CAP} lines shown, so it can't be \
             staged by line. Stage the whole file instead."
        )));
    }
    let path_arg = format!("--path={file}");
    let oid = run_git(
        repo,
        &["hash-object", "-w", path_arg.as_str(), "--", file],
    )?;
    let blob = run_git_bytes(repo, &["cat-file", "blob", oid.trim()])?;
    if blob.iter().any(|&b| b == 0) {
        return Err(AppError::Git("Binary files can't be staged by line.".into()));
    }
    let lines = split_blob_lines(&blob);
    if lines.is_empty() {
        return Err(AppError::Git(STALE_SELECTION.into()));
    }
    let (a, b) = (patch_path("a/", file), patch_path("b/", file));
    let mut out = Vec::with_capacity(blob.len() + 256);
    out.extend_from_slice(b"diff --git ");
    out.extend_from_slice(&a);
    out.push(b' ');
    out.extend_from_slice(&b);
    out.extend_from_slice(format!("\nnew file mode {}\n--- /dev/null\n+++ ", fs_file_mode(&meta)).as_bytes());
    out.extend_from_slice(&b);
    out.extend_from_slice(format!("\n@@ -0,0 +1,{} @@\n", lines.len()).as_bytes());
    for line in &lines {
        out.push(b'+');
        out.extend_from_slice(line);
        out.push(b'\n');
    }
    if !blob.ends_with(b"\n") {
        out.extend_from_slice(b"\\ No newline at end of file\n");
    }
    Ok(out)
}

fn run_git_apply(repo: &Path, patch: &[u8], cached: bool, reverse: bool, check: bool) -> AppResult<()> {
    let mut cmd = git_in(repo);
    cmd
        .args(["-c", "apply.ignoreWhitespace=no", "apply"]);
    if cached {
        cmd.arg("--cached");
    }
    if check {
        cmd.arg("--check");
    }
    cmd.arg("--whitespace=nowarn");
    if reverse {
        cmd.arg("--reverse");
    }
    cmd.arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| AppError::Git("could not open stdin to git apply".into()))?;
        stdin.write_all(patch)?;
    }
    let out = child.wait_with_output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git apply failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(())
}

/// The patch for the unstaged side of `file`, tracked or not.
fn worktree_line_patch(
    repo: &Path,
    file: &str,
    selection: &[HunkLineSelection],
    direction: LinePatchDirection,
) -> AppResult<Vec<u8>> {
    ensure_lines_actionable(repo, file)?;
    if is_untracked_path(repo, file)? {
        let raw = untracked_source_patch(repo, file)?;
        // The display reads the file as it is on disk and the patch reads the
        // normalised blob, so with autocrlf the two differ by exactly this.
        return build_line_patch_inner(&raw, selection, direction, true);
    }
    let source = selection_source_diff(repo, file, false)?;
    ensure_patch_is_text(&source.raw)?;
    build_line_patch(&source.raw, selection, direction)
}

pub fn stage_lines(repo: &Path, file: &str, selection: &[HunkLineSelection]) -> AppResult<()> {
    let patch = worktree_line_patch(repo, file, selection, LinePatchDirection::Forward)?;
    run_git_apply(repo, &patch, true, false, false)
}

pub fn unstage_lines(repo: &Path, file: &str, selection: &[HunkLineSelection]) -> AppResult<()> {
    ensure_lines_actionable(repo, file)?;
    let source = selection_source_diff(repo, file, true)?;
    let raw = match source.rename_old {
        Some(_) => rewrite_rename_patch_to_modify(&source.raw, file),
        None => source.raw,
    };
    ensure_patch_is_text(&raw)?;
    let patch = build_line_patch(&raw, selection, LinePatchDirection::Reverse)?;
    run_git_apply(repo, &patch, true, true, false)
}

/// A worktree path's state, stated rather than implied: a deleted file has no
/// pre-image to hash, and a fully discarded addition has no post-image.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum FileSnapshot {
    Absent,
    Present {
        oid: String,
        /// Git's view, `100644` or `100755`.
        mode: String,
        /// The file's own permission bits, which git's two modes can't express.
        /// `None` where the platform has none.
        #[serde(default)]
        perms: Option<u32>,
    },
    /// The file couldn't be read after a discard had already changed it. Only
    /// ever a post-image, and restoring from one saves what's there first,
    /// because nothing can show that it's what the discard left.
    Unknown,
}

impl FileSnapshot {
    pub fn describe(&self) -> String {
        match self {
            FileSnapshot::Absent => "absent".to_string(),
            FileSnapshot::Unknown => "unknown".to_string(),
            FileSnapshot::Present {
                oid,
                mode,
                perms: Some(perms),
            } => format!("{oid}:{mode}:{perms:03o}"),
            FileSnapshot::Present { oid, mode, perms: None } => format!("{oid}:{mode}"),
        }
    }
}

/// Both sides of one line discard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscardBackup {
    pub pre: FileSnapshot,
    pub post: FileSnapshot,
    /// What went wrong after the lines were already gone, for the user to read.
    /// The backup still restores them.
    #[serde(default)]
    pub warning: Option<String>,
}

/// Read a path's state. `--no-filters` because the backup has to be the file's
/// own bytes, not what a clean filter would store. Only `write` stores the blob.
fn snapshot_worktree_file(repo: &Path, file: &str, write: bool) -> AppResult<FileSnapshot> {
    let target = checked_worktree_path(repo, file)?;
    let meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(FileSnapshot::Absent),
        Err(e) => return Err(e.into()),
    };
    if !meta.is_file() {
        return Err(AppError::Git(format!(
            "{file} is not a regular file, so its lines can't be discarded."
        )));
    }
    let mut args = vec!["hash-object"];
    if write {
        args.push("-w");
    }
    args.extend_from_slice(&["--no-filters", "--", file]);
    let oid = run_git(repo, &args)?.trim().to_string();
    Ok(FileSnapshot::Present {
        oid,
        mode: fs_file_mode(&meta).to_string(),
        perms: fs_file_perms(&meta),
    })
}

#[cfg(unix)]
fn fs_file_perms(meta: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(meta.permissions().mode() & 0o777)
}

#[cfg(not(unix))]
fn fs_file_perms(_meta: &std::fs::Metadata) -> Option<u32> {
    None
}

/// `git apply` replaces the file and keeps only git's idea of its mode, so a
/// `0600` file comes out `0644`. A discard removes lines; it shouldn't also widen
/// who can read what's left.
#[cfg(unix)]
fn reapply_perms(repo: &Path, file: &str, pre: &FileSnapshot) -> AppResult<()> {
    use std::os::unix::fs::PermissionsExt;
    let FileSnapshot::Present { perms: Some(perms), .. } = pre else {
        return Ok(());
    };
    let target = checked_worktree_path(repo, file)?;
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if meta.is_file() && fs_file_perms(&meta) != Some(*perms) => {
            std::fs::set_permissions(&target, std::fs::Permissions::from_mode(*perms))?;
            Ok(())
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

#[cfg(not(unix))]
fn reapply_perms(_repo: &Path, _file: &str, _pre: &FileSnapshot) -> AppResult<()> {
    Ok(())
}

/// A discard checked and ready, with its backup already in the object database.
pub struct PreparedDiscard {
    patch: Vec<u8>,
    pub pre: FileSnapshot,
}

/// Everything short of touching the file. Split from `finish_discard_lines` so
/// the caller can write the backup's oid to the audit log before there is
/// anything to recover.
pub fn prepare_discard_lines(
    repo: &Path,
    file: &str,
    selection: &[HunkLineSelection],
) -> AppResult<PreparedDiscard> {
    let pre = snapshot_worktree_file(repo, file, true)?;
    let patch = worktree_line_patch(repo, file, selection, LinePatchDirection::Reverse)?;
    run_git_apply(repo, &patch, false, true, true)?;
    Ok(PreparedDiscard { patch, pre })
}

pub fn finish_discard_lines(
    repo: &Path,
    file: &str,
    prepared: PreparedDiscard,
) -> AppResult<DiscardBackup> {
    run_git_apply(repo, &prepared.patch, false, true, false)?;
    let perms = reapply_perms(repo, file, &prepared.pre);
    Ok(settle_discard(prepared.pre, perms, |write| {
        snapshot_worktree_file(repo, file, write)
    }))
}

/// Past the apply the lines are gone, so an error here would throw away the only
/// way back. Nothing below can fail the discard. Restore only compares the
/// post-image and never reads its blob, so a store that can't take the write
/// (a full disk) still yields a usable oid from the read-only attempt.
fn settle_discard(
    pre: FileSnapshot,
    perms: AppResult<()>,
    mut snapshot: impl FnMut(bool) -> AppResult<FileSnapshot>,
) -> DiscardBackup {
    let mut problems = Vec::new();
    if let Err(e) = perms {
        problems.push(format!(
            "The lines were discarded, but the file's permissions couldn't be put back: {e}"
        ));
    }
    let post = snapshot(true).or_else(|_| snapshot(false)).unwrap_or_else(|e| {
        problems.push(format!(
            "The lines were discarded, but the result couldn't be read: {e}. \
             Undo saves whatever is there now before restoring."
        ));
        FileSnapshot::Unknown
    });
    DiscardBackup {
        pre,
        post,
        warning: (!problems.is_empty()).then(|| problems.join(" ")),
    }
}

fn is_hex_oid(oid: &str) -> bool {
    matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Undo a line discard, only if the path is exactly as the discard left it:
/// same bytes, mode and permissions when it existed, still gone when it didn't. Anything
/// else is later work that this would overwrite, so it refuses.
///
/// With an `Unknown` post-image there's nothing to compare, so what's there is
/// stored as a blob first and returned for the audit log. A failed store refuses.
pub fn restore_discard(
    repo: &Path,
    file: &str,
    backup: &DiscardBackup,
) -> AppResult<Option<FileSnapshot>> {
    let target = checked_worktree_path(repo, file)?;
    let unverified = backup.post == FileSnapshot::Unknown;
    let now = snapshot_worktree_file(repo, file, unverified)?;
    if !unverified && now != backup.post {
        return Err(AppError::Git(format!(
            "{file} changed after the discard, so it was not restored."
        )));
    }
    let replaced = unverified.then(|| now.clone());
    match &backup.pre {
        FileSnapshot::Absent => {
            if now != FileSnapshot::Absent {
                std::fs::remove_file(&target)?;
            }
        }
        FileSnapshot::Unknown => {
            return Err(AppError::Git("The discard's backup record is invalid.".into()));
        }
        FileSnapshot::Present { oid, mode, perms } => {
            if !is_hex_oid(oid)
                || (mode != "100644" && mode != "100755")
                || perms.is_some_and(|p| p > 0o777)
            {
                return Err(AppError::Git("The discard's backup record is invalid.".into()));
            }
            let bytes = run_git_bytes(repo, &["cat-file", "blob", oid])?;
            let dir = target
                .parent()
                .ok_or_else(|| AppError::Git(format!("{file} has no parent folder")))?;
            std::fs::create_dir_all(dir)?;
            // Same directory, so the rename is atomic and an interrupted write
            // leaves the post-image in place rather than half a file.
            let tmp = dir.join(format!(".gitsktop-restore-{}", Uuid::new_v4()));
            let written = write_restore_file(&tmp, &bytes, mode, *perms).and_then(|_| {
                std::fs::rename(&tmp, &target)?;
                Ok(())
            });
            if written.is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
            written?;
        }
    }
    Ok(replaced)
}

/// Private from creation, because the bytes may be from a private file, and at
/// its final permissions before the rename puts it in place. `chmod` rather than
/// a create mode, so the umask can't change the result. A snapshot with no
/// permissions on a platform that has them stays owner-only.
fn write_restore_file(path: &Path, bytes: &[u8], mode: &str, perms: Option<u32>) -> AppResult<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fallback = if mode == "100755" { 0o700 } else { 0o600 };
        file.set_permissions(std::fs::Permissions::from_mode(perms.unwrap_or(fallback)))?;
    }
    #[cfg(not(unix))]
    let _ = (mode, perms);
    Ok(())
}

pub fn unstage_file(repo: &Path, file: &str) -> AppResult<()> {
    if has_head_commit(repo) {
        run_git(repo, &["restore", "--staged", "--", file])?;
    } else {
        // Unborn HEAD: `restore --staged` can't resolve HEAD. `rm --cached`
        // removes the path from the index while leaving the working-tree
        // copy intact — same outcome the user expects from "uncheck".
        run_git(repo, &["rm", "--cached", "--", file])?;
    }
    Ok(())
}

pub fn discard_file_changes(repo: &Path, file: &str, is_untracked: bool) -> AppResult<()> {
    if is_untracked {
        // Move the untracked file/dir to the OS Trash so the discard stays
        // recoverable (matches GitHub Desktop). Reuses the same `trash` crate
        // as the Remove Repository flow. A missing path is a no-op so callers
        // don't surface a confusing error on an already-gone file.
        let target = repo.join(file);
        if target.exists() {
            trash::delete(&target).map_err(|e| {
                AppError::InvalidPath(format!(
                    "could not move {} to trash: {}",
                    target.display(),
                    e
                ))
            })?;
        }
    } else {
        // Restore from index (the staged content) or from HEAD if no index entry.
        run_git(repo, &["restore", "--", file])?;
    }
    Ok(())
}

/// Fallback for when the Trash move in `discard_file_changes` fails
/// (locked file, mount with no Trash dir, permissions): explicit,
/// unrecoverable deletion of an untracked path. Only ever reached from
/// the retry dialog — never the default discard route. Guards: the
/// resolved path must stay inside the repo (`..` escapes refused) and
/// must not be tracked (tracked files restore via git instead).
pub fn delete_untracked_permanently(repo: &Path, file: &str) -> AppResult<()> {
    let repo_canon = repo.canonicalize()?;
    let target = repo.join(file);
    let target_canon = match target.canonicalize() {
        Ok(t) => t,
        // Already gone — the discard's goal state; not an error.
        Err(_) => return Ok(()),
    };
    if !target_canon.starts_with(&repo_canon) {
        return Err(AppError::InvalidPath(format!(
            "refusing to delete outside the repository: {}",
            target_canon.display()
        )));
    }
    if run_git(repo, &["ls-files", "--error-unmatch", "--", file]).is_ok() {
        return Err(AppError::Git(format!(
            "{} is tracked — discard it normally so git restores it instead",
            file
        )));
    }
    if target_canon.is_dir() {
        std::fs::remove_dir_all(&target_canon)?;
    } else {
        std::fs::remove_file(&target_canon)?;
    }
    Ok(())
}

/// Bulk discard: one-shot `git restore` for tracked paths (chunked so a huge
/// selection can't hit OS arg-length limits) + per-path Trash move for
/// untracked (same recoverable contract as `discard_file_changes` — never
/// `git clean`). Partial failures are collected and reported once so a single
/// locked file doesn't strand the rest of the batch.
pub fn discard_changes_bulk(
    repo: &Path,
    tracked: &[String],
    untracked: &[String],
) -> AppResult<()> {
    let mut failures: Vec<String> = Vec::new();
    for chunk in tracked.chunks(100) {
        let mut args: Vec<&str> = vec!["restore", "--"];
        args.extend(chunk.iter().map(|s| s.as_str()));
        if let Err(e) = run_git(repo, &args) {
            failures.push(format!("restore ({} paths): {}", chunk.len(), e));
        }
    }
    for file in untracked {
        let target = repo.join(file);
        if !target.exists() {
            continue; // already gone — no-op, same as the per-file helper
        }
        if let Err(e) = trash::delete(&target) {
            failures.push(format!("{}: could not move to trash: {}", file, e));
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(AppError::Git(format!(
            "bulk discard finished with {} failure(s):\n{}",
            failures.len(),
            failures.join("\n")
        )))
    }
}

/// Continue a paused operation after its conflicts are resolved. Creates a
/// commit, so identity + signing are injected exactly like `commit()`. No
/// interactive editor (`GIT_EDITOR=:`); signing uses `commit.gpgsign` config so
/// it applies uniformly to merge-commit / cherry-pick --continue / revert
/// --continue (the `-S` flag only attaches to `commit`).
pub fn continue_operation(
    repo: &Path,
    kind: &str,
    author: Option<(&str, &str)>,
    sign: Option<&SignConfig>,
) -> AppResult<String> {
    require_commit_identity(repo, author.is_some())?;
    let mut cmd = git_in(repo);
    cmd.env("GIT_EDITOR", ":").stdin(Stdio::null());
    if let Some((name, email)) = author {
        cmd.env("GIT_AUTHOR_NAME", name)
            .env("GIT_AUTHOR_EMAIL", email)
            .env("GIT_COMMITTER_NAME", name)
            .env("GIT_COMMITTER_EMAIL", email);
    }
    apply_sign_flags(&mut cmd, sign);
    match kind {
        // merge/pull: the merge message is prepared; --no-edit finishes it.
        "merge" => {
            cmd.args(["commit", "--no-edit"]);
        }
        "cherry_pick" => {
            cmd.args(["cherry-pick", "--continue"]);
        }
        "revert" => {
            cmd.args(["revert", "--continue"]);
        }
        "rebase" => {
            cmd.args(["rebase", "--continue"]);
        }
        other => {
            return Err(AppError::Git(format!("unknown operation kind: {other}")));
        }
    }
    let out = cmd.output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git {kind} continue failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Drop the commit a paused operation is stuck on and carry on with the rest.
///
/// The case this exists for: cherry-picking five commits, and the third turns
/// out to already be on this branch, so every hunk conflicts against itself.
/// Continue is wrong (there is nothing to resolve) and abort throws away the
/// two that already applied. Skip is the only correct answer, and until now
/// there was no way to say it without a terminal.
///
/// `merge` has no `--skip` — a merge is one commit, so skipping it *is*
/// aborting it, and offering both would be a lie about what the button does.
pub fn skip_operation(repo: &Path, kind: &str) -> AppResult<()> {
    let sub: &[&str] = match kind {
        "cherry_pick" => &["cherry-pick", "--skip"],
        "revert" => &["revert", "--skip"],
        "rebase" => &["rebase", "--skip"],
        "merge" => {
            return Err(AppError::Git(
                "A merge is a single commit — there is nothing to skip past. Abort it instead."
                    .into(),
            ))
        }
        other => return Err(AppError::Git(format!("unknown operation kind: {other}"))),
    };
    run_git(repo, sub)?;
    Ok(())
}

/// Abort a paused operation, restoring the pre-operation state. Returns an
/// optional note if an autostash entry was left behind (a conflicted
/// `pull --autostash` whose stash git couldn't auto-restore), so the user is
/// never left thinking their changes vanished.
pub fn abort_operation(repo: &Path, kind: &str) -> AppResult<Option<String>> {
    let sub: &[&str] = match kind {
        "merge" => &["merge", "--abort"],
        "cherry_pick" => &["cherry-pick", "--abort"],
        "revert" => &["revert", "--abort"],
        "rebase" => &["rebase", "--abort"],
        other => return Err(AppError::Git(format!("unknown operation kind: {other}"))),
    };
    run_git(repo, sub)?;
    // Best-effort: surface a leftover autostash.
    let note = run_git(repo, &["stash", "list"]).ok().and_then(|list| {
        list.lines()
            .find(|l| l.to_lowercase().contains("autostash"))
            .and_then(|l| l.split(':').next())
            .map(|slot| format!("Your stashed changes were left in {} — pop it to restore them.", slot.trim()))
    });
    Ok(note)
}

/// Resolve a conflicted path by taking one side wholesale. Keyed off the index
/// stages (`git ls-files -u`: stage 2 = ours, stage 3 = theirs) so it handles
/// delete/modify and add/add correctly — `checkout --ours/--theirs` only works
/// when that side has a blob; when the chosen side deleted the file, the
/// resolution is `git rm`. `side` is "ours" | "theirs".
pub fn resolve_conflict_side(repo: &Path, path: &str, side: &str) -> AppResult<()> {
    let want_ours = match side {
        "ours" => true,
        "theirs" => false,
        other => return Err(AppError::Git(format!("unknown conflict side: {other}"))),
    };
    let ls = run_git(repo, &["ls-files", "-u", "--", path])?;
    let mut has_ours = false;
    let mut has_theirs = false;
    for line in ls.lines() {
        // "<mode> <sha> <stage>\t<path>"
        if let Some(meta) = line.split('\t').next() {
            match meta.split_whitespace().nth(2) {
                Some("2") => has_ours = true,
                Some("3") => has_theirs = true,
                _ => {}
            }
        }
    }
    let chosen_has_blob = if want_ours { has_ours } else { has_theirs };
    if chosen_has_blob {
        let flag = if want_ours { "--ours" } else { "--theirs" };
        run_git(repo, &["checkout", flag, "--", path])?;
        run_git(repo, &["add", "--", path])?;
    } else {
        // The chosen side deleted the file — take the deletion.
        run_git(repo, &["rm", "--", path])?;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct OversizedFile {
    pub path: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PrecommitWarnings {
    /// Staged files that still contain `<<<<<<<`-style conflict markers.
    pub conflict_marker_files: Vec<String>,
    /// Staged files whose blob is over the caller's size threshold. The blob,
    /// not the file on disk: an LFS-tracked file stays huge in the working tree
    /// and its pointer is what gets committed.
    pub oversized_files: Vec<OversizedFile>,
}

/// Cheap pre-commit sanity probe: leftover conflict markers in the index
/// (`git diff --cached --check` — only the marker lines; --check also
/// reports whitespace errors, which are none of our business here) and
/// staged files over `size_threshold` bytes (provider push limits — GitHub
/// hard-rejects >100 MB, making the repo unpushable after the fact).
pub fn staged_precommit_warnings(
    repo: &Path,
    size_threshold: u64,
) -> AppResult<PrecommitWarnings> {
    let out = git_in(repo)
        .args(["diff", "--cached", "--check"])
        .stdin(Stdio::null())
        .output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut conflict_marker_files: Vec<String> = text
        .lines()
        .filter(|l| l.contains("leftover conflict marker"))
        .filter_map(|l| l.split(':').next())
        .map(|s| s.to_string())
        .collect();
    conflict_marker_files.sort();
    conflict_marker_files.dedup();

    let oversized_files = staged_blob_sizes(repo)?
        .into_iter()
        .filter(|f| f.bytes > size_threshold)
        .collect();
    Ok(PrecommitWarnings {
        conflict_marker_files,
        oversized_files,
    })
}

/// Every staged path with the size of the blob it would commit. Deletions have
/// no blob, and a gitlink's object is in another repository.
fn staged_blob_sizes(repo: &Path) -> AppResult<Vec<OversizedFile>> {
    let raw = run_git_bytes(
        repo,
        &["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=d"],
    )?;
    let entries = parse_raw_diff_blobs(&raw);
    if entries.is_empty() {
        return Ok(Vec::new());
    }
    let mut child = git_in(repo)
        .args(["cat-file", "--batch-check=%(objectsize)"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| AppError::Git("could not open stdin to git cat-file".into()))?;
    let input: String = entries.iter().map(|(oid, _)| format!("{oid}\n")).collect();
    // On a thread: a long list would fill both pipes with nobody reading stdout.
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    let out = child.wait_with_output()?;
    let _ = writer.join();
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(entries
        .into_iter()
        .zip(text.lines())
        .filter_map(|((_, path), size)| {
            size.trim().parse().ok().map(|bytes| OversizedFile { path, bytes })
        })
        .collect())
}

/// `(oid, path)` from `diff --raw -z --no-renames`, which alternates a
/// `:<mode> <mode> <oid> <oid> <status>` record with its path.
fn parse_raw_diff_blobs(raw: &[u8]) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut fields = raw.split(|b| *b == 0);
    while let (Some(meta), Some(path)) = (fields.next(), fields.next()) {
        let meta = String::from_utf8_lossy(meta);
        let parts: Vec<&str> = meta.trim_start_matches(':').split(' ').collect();
        if let [_, new_mode, _, new_oid, _] = parts[..] {
            if new_mode != "160000" {
                out.push((new_oid.to_string(), String::from_utf8_lossy(path).into_owned()));
            }
        }
    }
    out
}

/// True if a file still contains conflict markers (the "Mark resolved" guard).
/// Uses `git diff --check`, which prints "<path>:<line>: leftover conflict
/// marker" for each marker line.
pub fn has_conflict_markers(repo: &Path, path: &str) -> AppResult<bool> {
    // --check exits non-zero when it finds markers/whitespace errors, so we read
    // stdout rather than relying on the status.
    let out = git_in(repo)
        .args(["diff", "--check", "--", path])
        .stdin(Stdio::null())
        .output()?;
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text.contains("leftover conflict marker"))
}

pub fn list_working_changes(repo: &Path) -> AppResult<Vec<WorkingChange>> {
    let out = git_in(repo)
        // --untracked-files=all so a wholly-untracked directory lists each file
        // individually instead of collapsing into one "dir/" record (git's
        // default "normal" mode). The UI stages/diffs/discards per file, so a
        // bare directory entry isn't actionable.
        .args(["status", "--porcelain=v1", "--untracked-files=all", "-z"])
        .stdin(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(AppError::Git(format!(
            "git status failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let bytes = out.stdout;
    let mut changes = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        // find NUL terminator of this record
        let end = bytes[i..]
            .iter()
            .position(|&b| b == 0)
            .map(|p| i + p)
            .unwrap_or(bytes.len());
        if end - i < 3 {
            i = end + 1;
            continue;
        }
        let x = bytes[i] as char;
        let y = bytes[i + 1] as char;
        let path = String::from_utf8_lossy(&bytes[i + 3..end]).into_owned();
        i = end + 1;
        let mut old_path = None;
        if x == 'R' || x == 'C' {
            let old_end = bytes[i..]
                .iter()
                .position(|&b| b == 0)
                .map(|p| i + p)
                .unwrap_or(bytes.len());
            old_path = Some(String::from_utf8_lossy(&bytes[i..old_end]).into_owned());
            i = old_end + 1;
        }
        let kind = classify(x, y);
        changes.push(WorkingChange {
            path,
            old_path,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            kind,
        });
    }
    Ok(changes)
}

/// Resolve a revision to a human ref name (e.g. `main`, `origin/main`), or None.
fn rev_name(repo: &Path, rev: &str) -> Option<String> {
    let out = run_git(repo, &["name-rev", "--name-only", "--no-undefined", rev]).ok()?;
    let t = out.trim();
    if t.is_empty() {
        return None;
    }
    Some(t.trim_start_matches("remotes/").to_string())
}

/// Short SHA of a revision, or None.
fn rev_short(repo: &Path, rev: &str) -> Option<String> {
    let out = run_git(repo, &["rev-parse", "--short", rev]).ok()?;
    let t = out.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

/// Subject line of a commit, truncated, or None.
fn commit_subject(repo: &Path, rev: &str) -> Option<String> {
    let out = run_git(repo, &["show", "-s", "--format=%s", rev]).ok()?;
    let t = out.trim();
    if t.is_empty() {
        return None;
    }
    Some(if t.chars().count() > 60 {
        format!("{}…", t.chars().take(60).collect::<String>())
    } else {
        t.to_string()
    })
}

/// Detect an in-progress operation by stat-ing `.git` sentinel files. Checked in
/// priority order — rebase before merge, because a rebase's merge steps can
/// transiently create MERGE_HEAD.
pub(crate) fn detect_operation(repo: &Path, current_branch: Option<&str>) -> Option<OperationState> {
    let git_dir_raw = run_git(repo, &["rev-parse", "--git-dir"]).ok()?;
    let git_dir = {
        let p = std::path::PathBuf::from(git_dir_raw.trim());
        if p.is_absolute() {
            p
        } else {
            repo.join(p)
        }
    };
    let ours = current_branch
        .map(str::to_string)
        .unwrap_or_else(|| "current branch".to_string());

    let rebase_merge = git_dir.join("rebase-merge");
    let rebase_apply = git_dir.join("rebase-apply");
    if rebase_merge.is_dir() || rebase_apply.is_dir() {
        let interactive = rebase_merge.is_dir();
        let dir = if interactive { &rebase_merge } else { &rebase_apply };
        let read_num = |name: &str| {
            std::fs::read_to_string(dir.join(name))
                .ok()
                .and_then(|s| s.trim().parse::<u32>().ok())
        };
        let (cur, end) = if interactive {
            (read_num("msgnum"), read_num("end"))
        } else {
            (read_num("next"), read_num("last"))
        };
        let step = match (cur, end) {
            (Some(current), Some(total)) => Some(OperationStep { current, total }),
            _ => None,
        };
        // During a rebase, ours = the base being replayed onto; theirs = the
        // branch/commits being applied.
        let onto = std::fs::read_to_string(rebase_merge.join("onto"))
            .ok()
            .and_then(|s| rev_name(repo, s.trim()).or_else(|| Some(s.trim().chars().take(8).collect())));
        let head_name = std::fs::read_to_string(rebase_merge.join("head-name"))
            .ok()
            .map(|s| s.trim().trim_start_matches("refs/heads/").to_string());
        return Some(OperationState {
            kind: OperationKind::Rebase,
            ours_label: onto.unwrap_or_else(|| "base".to_string()),
            theirs_label: head_name.unwrap_or_else(|| "rebased commits".to_string()),
            step,
        });
    }

    if git_dir.join("CHERRY_PICK_HEAD").is_file() {
        let theirs = commit_subject(repo, "CHERRY_PICK_HEAD")
            .or_else(|| rev_short(repo, "CHERRY_PICK_HEAD"))
            .unwrap_or_else(|| "the commit being applied".to_string());
        return Some(OperationState {
            kind: OperationKind::CherryPick,
            ours_label: ours,
            theirs_label: theirs,
            step: None,
        });
    }

    if git_dir.join("REVERT_HEAD").is_file() {
        let theirs = commit_subject(repo, "REVERT_HEAD")
            .map(|s| format!("reverting \"{s}\""))
            .unwrap_or_else(|| "the change being reverted".to_string());
        return Some(OperationState {
            kind: OperationKind::Revert,
            ours_label: ours,
            theirs_label: theirs,
            step: None,
        });
    }

    if git_dir.join("MERGE_HEAD").is_file() {
        let theirs = rev_name(repo, "MERGE_HEAD")
            .or_else(|| rev_short(repo, "MERGE_HEAD"))
            .unwrap_or_else(|| "the merged branch".to_string());
        return Some(OperationState {
            kind: OperationKind::Merge,
            ours_label: ours,
            theirs_label: theirs,
            step: None,
        });
    }

    None
}

pub fn get_commit_diff(repo: &Path, sha: &str, ignore_whitespace: bool) -> AppResult<CommitDiff> {
    let mut args: Vec<&str> = vec!["show", "--no-color", "--format=", "-M", "-C", "--patch"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.push(sha);
    let stdout = run_git(repo, &args)?;
    let files = parse_unified_diff(&stdout);
    Ok(CommitDiff {
        sha: sha.to_string(),
        files,
    })
}

/// Combined diff across a span of selected commits: everything introduced from
/// the parent of the oldest (`from`) through the newest (`to`), i.e.
/// `git diff <from>^ <to>`. Used when the history list has a multi-commit
/// selection. `from` and `to` are the range endpoints in commit order (oldest,
/// newest); when they're the same commit this equals that commit's own diff.
/// If `from` has no parent (root commit) we fall back to the empty tree so the
/// initial commit still renders.
pub fn get_range_diff(
    repo: &Path,
    from: &str,
    to: &str,
    ignore_whitespace: bool,
) -> AppResult<CommitDiff> {
    // Resolve the base: parent of `from`, or the empty-tree object when `from`
    // is a root commit (rev-parse of `<root>^` fails).
    let base = match run_git(repo, &["rev-parse", "--verify", "--quiet", &format!("{from}^")]) {
        Ok(p) if !p.trim().is_empty() => p.trim().to_string(),
        _ => EMPTY_TREE_OID.to_string(),
    };
    let mut args: Vec<&str> = vec!["diff", "--no-color", "-M", "-C"];
    if ignore_whitespace {
        args.push("-w");
    }
    args.push(&base);
    args.push(to);
    let stdout = run_git(repo, &args)?;
    let files = parse_unified_diff(&stdout);
    Ok(CommitDiff {
        sha: to.to_string(),
        files,
    })
}

/// Most commits a side of a branch comparison lists. The totals are counted
/// separately, so the UI can say when a list was cut short.
const COMPARE_COMMIT_LIMIT: u32 = 500;

#[derive(Debug, Clone, Serialize)]
pub struct BranchCompare {
    pub base_sha: String,
    pub head_sha: String,
    /// `None` for unrelated histories, which have commit lists and no diff.
    /// In a criss-cross merge git has several best bases; this is the one
    /// `git merge-base` picks.
    pub merge_base: Option<String>,
    /// On head but not base, oldest first. Newest `COMPARE_COMMIT_LIMIT` only.
    pub ahead: Vec<CommitSummary>,
    /// On base but not head, oldest first. Newest `COMPARE_COMMIT_LIMIT` only.
    pub behind: Vec<CommitSummary>,
    pub ahead_total: u32,
    pub behind_total: u32,
    /// What head changed since the merge base, so base's own later work is
    /// not shown as a reverse change.
    pub diff: CommitDiff,
}

/// A compare endpoint, as a commit sha. Branches are tried first because a tag
/// with the same name would otherwise win in plain `rev-parse`. Everything
/// after this point uses the sha, so a name can't be read as a flag later.
fn resolve_compare_ref(repo: &Path, name: &str) -> AppResult<String> {
    if name.is_empty() || name.starts_with('-') {
        return Err(AppError::Git(format!("\"{name}\" isn't a valid ref name.")));
    }
    for candidate in [
        format!("refs/heads/{name}^{{commit}}"),
        format!("refs/remotes/{name}^{{commit}}"),
        format!("{name}^{{commit}}"),
    ] {
        if let Ok(sha) = run_git(repo, &["rev-parse", "--verify", "--quiet", &candidate]) {
            let sha = sha.trim();
            if !sha.is_empty() {
                return Ok(sha.to_string());
            }
        }
    }
    Err(AppError::Git(format!(
        "\"{name}\" no longer exists, or has no commits yet."
    )))
}

/// `None` when the histories are unrelated: exit 1 with no output, which is an
/// answer rather than a failure. Both arguments are verified shas.
fn merge_base_of(repo: &Path, a: &str, b: &str) -> AppResult<Option<String>> {
    let out = git_in(repo)
        .args(["merge-base", a, b])
        .stdin(Stdio::null())
        .output()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    if out.status.success() {
        return Ok(stdout.lines().next().map(|l| l.trim().to_string()));
    }
    if out.status.code() == Some(1) && stdout.trim().is_empty() {
        return Ok(None);
    }
    Err(AppError::Git(format!(
        "git merge-base failed: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    )))
}

/// Compare two refs the way a pull request would: commits each way, and the
/// diff from their merge base to head. Not `diff --merge-base`, which needs a
/// newer git than we can assume.
pub fn get_branch_compare(
    repo: &Path,
    base: &str,
    head: &str,
    ignore_whitespace: bool,
) -> AppResult<BranchCompare> {
    let base_sha = resolve_compare_ref(repo, base)?;
    let head_sha = resolve_compare_ref(repo, head)?;
    let merge_base = merge_base_of(repo, &base_sha, &head_sha)?;

    let side = |from: &str, to: &str| -> AppResult<(Vec<CommitSummary>, u32)> {
        let range = format!("{from}..{to}");
        let mut commits = list_commits(repo, &range, COMPARE_COMMIT_LIMIT)?;
        commits.reverse();
        let total = run_git(repo, &["rev-list", "--count", &range])?
            .trim()
            .parse()
            .unwrap_or(commits.len() as u32);
        Ok((commits, total))
    };
    let (ahead, ahead_total) = side(&base_sha, &head_sha)?;
    let (behind, behind_total) = side(&head_sha, &base_sha)?;

    let files = match &merge_base {
        Some(mb) => {
            let mut args: Vec<&str> = vec![
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                "-M",
                "-C",
            ];
            if ignore_whitespace {
                args.push("-w");
            }
            args.push(mb);
            args.push(&head_sha);
            parse_unified_diff(&run_git(repo, &args)?)
        }
        None => Vec::new(),
    };

    Ok(BranchCompare {
        diff: CommitDiff {
            sha: head_sha.clone(),
            files,
        },
        base_sha,
        head_sha,
        merge_base,
        ahead,
        behind,
        ahead_total,
        behind_total,
    })
}

/// What one line means inside a hunk. Both parsers go through this, so the
/// line indices the UI shows are the line indices the patch builder reads.
enum HunkBodyLine {
    Line(DiffLineKind),
    NoNewlineMarker,
    /// Not part of this hunk: the counts are used up, or the line is malformed.
    End,
}

/// The header's remaining line counts. These, not the shape of the line, say
/// where a body ends: a deleted `-- x` prints as `--- x` and an added `++ x`
/// as `+++ x`, and both look exactly like file headers.
#[derive(Clone, Copy)]
struct HunkBodyCounter {
    old: u32,
    new: u32,
}

impl HunkBodyCounter {
    fn next(&mut self, line: &[u8]) -> HunkBodyLine {
        // The marker follows its line, so it is valid right after the counts
        // run out. Anything else needs a count left.
        if line.first() == Some(&b'\\') {
            return HunkBodyLine::NoNewlineMarker;
        }
        match line.first() {
            Some(b'+') if self.new > 0 => {
                self.new -= 1;
                HunkBodyLine::Line(DiffLineKind::Add)
            }
            Some(b'-') if self.old > 0 => {
                self.old -= 1;
                HunkBodyLine::Line(DiffLineKind::Del)
            }
            // `diff.suppressBlankEmpty` prints a blank context line as empty.
            Some(b' ') | None if self.old > 0 && self.new > 0 => {
                self.old -= 1;
                self.new -= 1;
                HunkBodyLine::Line(DiffLineKind::Context)
            }
            _ => HunkBodyLine::End,
        }
    }
}

fn parse_unified_diff(input: &str) -> Vec<FileDiff> {
    let mut files: Vec<FileDiff> = Vec::new();
    let mut cur: Option<FileDiff> = None;
    let mut cur_hunk: Option<DiffHunk> = None;
    let mut counter = HunkBodyCounter { old: 0, new: 0 };

    let finalize_hunk = |cur: &mut Option<FileDiff>, h: &mut Option<DiffHunk>| {
        if let (Some(file), Some(hunk)) = (cur.as_mut(), h.take()) {
            file.hunks.push(hunk);
        }
    };

    // The newline ending the last line is not a blank line after it.
    for line in input.strip_suffix('\n').unwrap_or(input).split('\n') {
        if let Some(hunk) = cur_hunk.as_mut() {
            match counter.next(line.as_bytes()) {
                HunkBodyLine::Line(kind) => {
                    hunk.lines.push(DiffLine {
                        kind,
                        content: line.get(1..).unwrap_or("").to_string(),
                        no_newline: false,
                    });
                    continue;
                }
                HunkBodyLine::NoNewlineMarker => {
                    if let Some(last) = hunk.lines.last_mut() {
                        last.no_newline = true;
                    }
                    continue;
                }
                HunkBodyLine::End => finalize_hunk(&mut cur, &mut cur_hunk),
            }
        }
        if line.starts_with("diff --git ") {
            if let Some(f) = cur.take() {
                files.push(f);
            }
            let (a, b) = parse_diff_git_line(line);
            cur = Some(FileDiff {
                path: b.unwrap_or_else(|| a.clone().unwrap_or_default()),
                old_path: a,
                status: FileStatus::Modified,
                hunks: Vec::new(),
                is_binary: false,
            });
            continue;
        }
        let Some(file) = cur.as_mut() else {
            continue;
        };
        if line.starts_with("new file") {
            file.status = FileStatus::Added;
            continue;
        }
        if line.starts_with("deleted file") {
            file.status = FileStatus::Deleted;
            continue;
        }
        if line.starts_with("rename from ") {
            file.status = FileStatus::Renamed;
            file.old_path = Some(unquote_git_path(line.trim_start_matches("rename from ")));
            continue;
        }
        if line.starts_with("rename to ") {
            file.path = unquote_git_path(line.trim_start_matches("rename to "));
            continue;
        }
        if line.starts_with("copy from ") || line.starts_with("copy to ") {
            file.status = FileStatus::Copied;
            continue;
        }
        if line.starts_with("Binary files ") {
            file.is_binary = true;
            continue;
        }
        if line.starts_with("@@") {
            cur_hunk = parse_hunk_header(line);
            if let Some(h) = cur_hunk.as_ref() {
                counter = HunkBodyCounter {
                    old: h.old_lines,
                    new: h.new_lines,
                };
            }
        }
    }
    finalize_hunk(&mut cur, &mut cur_hunk);
    if let Some(f) = cur.take() {
        files.push(f);
    }
    files
}

/// The two paths on a `diff --git` line. Git quotes a path only for control
/// characters, quotes and (with `core.quotePath`) non-ASCII, so a space leaves
/// the separator ambiguous. Without a rename both sides are the same path, so
/// the line splits exactly in half. A rename can't be told apart here, and
/// doesn't need to be: `rename from` / `rename to` overwrite both values.
fn parse_diff_git_line(line: &str) -> (Option<String>, Option<String>) {
    let rest = line.strip_prefix("diff --git ").unwrap_or(line);
    let strip = |p: String, prefix: &str| match p.strip_prefix(prefix) {
        Some(stripped) => stripped.to_string(),
        None => p,
    };
    let (a, b) = split_diff_git_paths(rest);
    (
        a.map(|p| strip(unquote_git_path(&p), "a/")),
        b.map(|p| strip(unquote_git_path(&p), "b/")),
    )
}

fn split_diff_git_paths(rest: &str) -> (Option<String>, Option<String>) {
    // At least one side is quoted: the quotes delimit it.
    if rest.starts_with('"') {
        if let Some(end) = closing_quote(rest) {
            let b = rest[end + 1..].trim_start();
            return (Some(rest[..=end].to_string()), Some(b.to_string()));
        }
    }
    if rest.ends_with('"') {
        if let Some(start) = rest.rfind(" \"") {
            return (
                Some(rest[..start].to_string()),
                Some(rest[start + 1..].to_string()),
            );
        }
    }
    // Same path both sides: `<prefix>P <prefix>P`.
    let mid = rest.len() / 2;
    if rest.len() % 2 == 1 && rest.as_bytes()[mid] == b' ' {
        if let (Some(left), Some(right)) = (rest.get(..mid), rest.get(mid + 1..)) {
            let same = left == right
                || matches!(
                    (left.strip_prefix("a/"), right.strip_prefix("b/")),
                    (Some(l), Some(r)) if l == r
                );
            if same {
                return (Some(left.to_string()), Some(right.to_string()));
            }
        }
    }
    // A rename, or a custom prefix: best effort. Prefer the standard separator.
    let split = rest.find(" b/").or_else(|| rest.find(' '));
    match split {
        Some(i) => (
            Some(rest[..i].to_string()),
            Some(rest[i + 1..].to_string()),
        ),
        None if rest.is_empty() => (None, None),
        None => (Some(rest.to_string()), None),
    }
}

/// Byte index of the quote closing the one `s` starts with.
fn closing_quote(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some(i),
            _ => i += 1,
        }
    }
    None
}

/// Undo git's C-style path quoting. Octal escapes are raw bytes, usually UTF-8.
/// Anything not fully quoted comes back unchanged.
fn unquote_git_path(p: &str) -> String {
    let Some(inner) = p
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    else {
        return p.to_string();
    };
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' || i + 1 == bytes.len() {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let c = bytes[i + 1];
        i += 2;
        match c {
            b'a' => out.push(7),
            b'b' => out.push(8),
            b't' => out.push(b'\t'),
            b'n' => out.push(b'\n'),
            b'v' => out.push(11),
            b'f' => out.push(12),
            b'r' => out.push(b'\r'),
            b'0'..=b'3' if i + 2 <= bytes.len() => {
                let value = (c - b'0') as u32 * 64
                    + (bytes[i].wrapping_sub(b'0')) as u32 * 8
                    + (bytes[i + 1].wrapping_sub(b'0')) as u32;
                out.push(value as u8);
                i += 2;
            }
            other => out.push(other),
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_hunk_header(line: &str) -> Option<DiffHunk> {
    let between_at = line.split("@@").nth(1)?.trim();
    let mut parts = between_at.split_whitespace();
    let old = parts.next()?;
    let new = parts.next()?;
    let old = old.trim_start_matches('-');
    let new = new.trim_start_matches('+');
    let (os, ol) = parse_range(old);
    let (ns, nl) = parse_range(new);
    Some(DiffHunk {
        header: line.to_string(),
        old_start: os,
        old_lines: ol,
        new_start: ns,
        new_lines: nl,
        lines: Vec::new(),
    })
}

fn parse_range(s: &str) -> (u32, u32) {
    let mut it = s.split(',');
    let start: u32 = it.next().and_then(|x| x.parse().ok()).unwrap_or(0);
    let count: u32 = it.next().and_then(|x| x.parse().ok()).unwrap_or(1);
    (start, count)
}

// ===== Worktrees =====

#[derive(Debug, Clone, Serialize)]
pub struct WorktreeEntry {
    pub path: PathBuf,
    /// Commit the worktree has checked out. Empty for a brand-new one that
    /// has no commit yet.
    pub head: String,
    /// Short branch name, or `None` when the worktree is on a detached HEAD.
    pub branch: Option<String>,
    /// The repository's own checkout, always the first entry git reports.
    pub is_main: bool,
    pub is_bare: bool,
    pub is_detached: bool,
    /// `git worktree lock`ed — removal refuses until it is unlocked.
    pub is_locked: bool,
    pub lock_reason: Option<String>,
    /// git considers the working tree gone and the admin entry stale.
    pub is_prunable: bool,
}

/// List the repository's worktrees, main checkout first.
///
/// `-z` is not optional. The newline-delimited form is genuinely
/// unparseable for a path containing a newline, which is legal on every
/// platform gitsktop targets; with `-z`, fields are NUL-terminated and
/// records separated by one extra NUL.
pub fn list_worktrees(repo: &Path) -> AppResult<Vec<WorktreeEntry>> {
    let out = run_git(repo, &["worktree", "list", "--porcelain", "-z"])?;
    let mut entries = Vec::new();
    for (i, block) in out.split("\0\0").enumerate() {
        if block.trim_matches('\0').is_empty() {
            continue;
        }
        let mut e = WorktreeEntry {
            path: PathBuf::new(),
            head: String::new(),
            branch: None,
            // git always reports the main checkout first.
            is_main: i == 0,
            is_bare: false,
            is_detached: false,
            is_locked: false,
            lock_reason: None,
            is_prunable: false,
        };
        for field in block.split('\0') {
            // Only strip the record framing. The value itself is NOT
            // trimmed: git emits the path verbatim under `-z`, and a
            // directory name may legally end in a space — trimming it
            // produced a path that does not exist, so Remove targeted the
            // wrong thing and the dirty-worktree message never matched.
            let field = field.trim_matches('\n');
            if field.is_empty() {
                continue;
            }
            let (key, value) = match field.split_once(' ') {
                Some((k, v)) => (k, v),
                // Bare markers carry no value: `bare`, `detached`.
                None => (field, ""),
            };
            match key {
                "worktree" => e.path = PathBuf::from(value),
                "HEAD" => e.head = value.trim().to_string(),
                "branch" => {
                    e.branch = Some({
                        let v = value.trim();
                        v.strip_prefix("refs/heads/").unwrap_or(v).to_string()
                    })
                }
                "bare" => e.is_bare = true,
                "detached" => e.is_detached = true,
                "locked" => {
                    e.is_locked = true;
                    e.lock_reason =
                        (!value.trim().is_empty()).then(|| value.trim().to_string());
                }
                "prunable" => e.is_prunable = true,
                _ => {}
            }
        }
        if !e.path.as_os_str().is_empty() {
            entries.push(e);
        }
    }
    Ok(entries)
}

/// Create a worktree. `branch` names a new branch to create there; without
/// it the worktree checks out `commitish` (detached unless that names a
/// branch not already checked out elsewhere).
pub fn add_worktree(
    repo: &Path,
    path: &Path,
    new_branch: Option<&str>,
    commitish: Option<&str>,
) -> AppResult<()> {
    let path_s = path.to_string_lossy().to_string();
    let mut args: Vec<&str> = vec!["worktree", "add"];
    if let Some(b) = new_branch {
        args.push("-b");
        args.push(b);
    }
    args.push(&path_s);
    if let Some(c) = commitish {
        if !c.is_empty() {
            args.push(c);
        }
    }
    run_git(repo, &args)?;
    Ok(())
}

/// Remove a worktree. Without `force`, git refuses when the worktree has
/// uncommitted changes — which is the guard rail, so it is surfaced rather
/// than always forcing.
pub fn remove_worktree(repo: &Path, worktree: &Path, force: bool) -> AppResult<()> {
    let p = worktree.to_string_lossy().to_string();
    let mut args: Vec<&str> = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.push(&p);
    run_git(repo, &args)?;
    Ok(())
}

/// Drop admin entries for worktrees whose directory is gone.
pub fn prune_worktrees(repo: &Path) -> AppResult<()> {
    run_git(repo, &["worktree", "prune"])?;
    Ok(())
}

/// Which worktree, if any, already has `branch` checked out. git refuses to
/// check a branch out twice, so this is what lets the UI say *where* it is
/// instead of surfacing a raw refusal.
pub fn branch_checked_out_elsewhere(
    repo: &Path,
    branch: &str,
) -> AppResult<Option<PathBuf>> {
    let here = std::fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf());
    Ok(list_worktrees(repo)?.into_iter().find_map(|w| {
        let same_branch = w.branch.as_deref() == Some(branch);
        let elsewhere =
            std::fs::canonicalize(&w.path).unwrap_or_else(|_| w.path.clone()) != here;
        (same_branch && elsewhere).then_some(w.path)
    }))
}

// ===== Stash =====

pub fn stash_list(repo: &Path) -> AppResult<Vec<StashEntry>> {
    // Format: stash@{N}<FS><sha><FS><iso date><FS>WIP on <branch>: …
    //
    // `%gs` (reflog subject), not `%s` (commit subject). They start out
    // identical, but `git stash store -m` — which is how rename is
    // implemented — rewrites only the reflog entry, so `%s` would keep
    // showing the original message forever. `%gs` is also what plain
    // `git stash list` displays.
    // Both subjects: `%gs` is the message we display (renaming rewrites it),
    // `%s` is the commit's own subject, which keeps git's original
    // `WIP on <branch>:` prefix for the life of the stash and is therefore
    // the only reliable source for the branch name. Parsing the branch out
    // of `%gs` would lose it on rename and invent one from a user message
    // that happens to read "On the login refactor: …".
    let fmt = format!("--format=%gd{f}%H{f}%cI{f}%s{f}%gs", f = FIELD_SEP);
    let out = run_git(repo, &["stash", "list", &fmt])?;
    let mut entries = Vec::new();
    for line in out.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(5, FIELD_SEP);
        let label = parts.next().unwrap_or("").to_string();
        let sha = parts.next().unwrap_or("").to_string();
        let created_at = parts
            .next()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        let commit_subject = parts.next().unwrap_or("").to_string();
        let message = parts.next().unwrap_or("").to_string();
        let idx = label
            .trim_start_matches("stash@{")
            .trim_end_matches('}')
            .parse::<usize>()
            .unwrap_or(0);
        // "WIP on <branch>: …" or "On <branch>: …", read from the commit
        // subject so a rename can't erase or fabricate it.
        let branch = commit_subject
            .strip_prefix("WIP on ")
            .or_else(|| commit_subject.strip_prefix("On "))
            .and_then(|s| s.split(':').next())
            .map(|s| s.trim().to_string());
        entries.push(StashEntry {
            idx,
            sha,
            label,
            message,
            branch,
            created_at,
        });
    }
    Ok(entries)
}

/// Push a stash and return the new stash commit's sha, or `None` when git
/// found nothing to stash. Callers that immediately pop what they just
/// created must use the returned sha rather than assuming `stash@{0}` —
/// anything else touching the stash list in between would shift it.
pub fn stash_push(
    repo: &Path,
    message: Option<&str>,
    include_untracked: bool,
    exclude_paths: &[String],
    include_paths: &[String],
) -> AppResult<Option<String>> {
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    if let Some(m) = message {
        if !m.is_empty() {
            args.push("-m");
            args.push(m);
        }
    }
    // Leave the repo's private exclude-from-commit entries in the working
    // tree. Those files are deliberately parked there forever; sweeping them
    // into a stash makes them vanish behind the user's back, and dropping
    // that stash later loses them for good — there is no .gitignore entry and
    // no commit to recover from.
    //
    // Only the user-facing "Stash current changes" passes exclusions today.
    // The dirty-switch and checkout-with-stash paths pass none on purpose:
    // they stash to get a clean tree for a checkout, and holding files back
    // would make git refuse the switch they exist to perform.
    let excludes: Vec<String> = exclude_paths
        .iter()
        .filter(|p| !p.is_empty())
        .map(|p| format!(":(exclude){}", p))
        .collect();
    let includes: Vec<&str> = include_paths
        .iter()
        .map(|p| p.as_str())
        .filter(|p| !p.is_empty())
        .collect();
    if !includes.is_empty() || !excludes.is_empty() {
        args.push("--");
        if includes.is_empty() {
            // A bare `.` alongside the exclusions keeps "everything else" in
            // scope; a pathspec of exclusions only would match nothing.
            args.push(".");
        } else {
            // An explicit file list — "stash just these". Exclusions still
            // apply on top, so a selected file that is also on the private
            // exclude list stays put.
            for p in &includes {
                args.push(p);
            }
        }
        for e in &excludes {
            args.push(e);
        }
    }
    // Read the stash tip on both sides. `git stash push` exits 0 while
    // printing "No local changes to save" when it records nothing — a dirty
    // submodule, or an exclude pathspec that leaves nothing in scope — and
    // `refs/stash` then still names the PREVIOUS entry. Returning that sha
    // would claim we created a stash we didn't, and make the `None` arms in
    // the callers dead exactly when they matter.
    let tip = |r: &Path| -> Option<String> {
        run_git(r, &["rev-parse", "--verify", "--quiet", "refs/stash"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let before = tip(repo);
    run_git(repo, &args)?;
    let after = tip(repo);
    Ok(match after {
        Some(a) if Some(&a) != before.as_ref() => Some(a),
        _ => None,
    })
}

/// Re-resolve a stash commit id to its **current** `stash@{n}` name.
///
/// Every stash mutation goes through this immediately before running, so a
/// list that renumbered since the UI last read it cannot make us pop, apply
/// or drop the wrong entry. A stash that has since been dropped fails here
/// with a message the user can act on, rather than silently hitting its
/// neighbour.
fn resolve_stash_ref(repo: &Path, sha: &str) -> AppResult<String> {
    let entries = stash_list(repo)?;
    entries
        .into_iter()
        .find(|e| e.sha == sha)
        .map(|e| e.label)
        .ok_or_else(|| {
            AppError::Git(
                "That stash no longer exists — the stash list changed since it was shown. \
                 Refresh and try again."
                    .to_string(),
            )
        })
}

/// The stash's diff against its parent commit, for the read-only viewer.
/// `--include-untracked` (git ≥ 2.32) folds the stash's untracked third
/// parent into the patch; retried without the flag for older gits.
pub fn stash_show_patch(repo: &Path, sha: &str) -> AppResult<Vec<FileDiff>> {
    let r = resolve_stash_ref(repo, sha)?;
    let attempt = |include_untracked: bool| -> AppResult<String> {
        let mut args: Vec<&str> = vec!["stash", "show", "-p", "--no-color"];
        if include_untracked {
            args.push("--include-untracked");
        }
        args.push(&r);
        run_git(repo, &args)
    };
    let stdout = attempt(true).or_else(|_| attempt(false))?;
    Ok(parse_unified_diff(&stdout))
}

/// Rename a stash entry's message.
///
/// git has no rename verb. `git stash store -m` adds a new reflog entry for
/// an existing commit, so a rename is store-then-drop-the-old — with one
/// trap that costs a stash if you miss it:
///
/// **`stash store` is a silent no-op when the sha is already `refs/stash`.**
/// It is an update-ref to the value the ref already holds, so git writes no
/// new reflog entry and exits 0. Renaming the *top* stash — by far the
/// common case, since it is the one you just made — therefore leaves the
/// list unshifted, and a blind `drop stash@{old_idx + 1}` deletes an
/// unrelated stash. That path is handled by dropping first and re-storing
/// the commit we are holding by sha; the object stays recoverable in the
/// gap (git keeps unreachable objects for two weeks, and `stash store` is
/// git's own documented way to re-attach a dropped stash).
///
/// For any other position the store does prepend, and the result is
/// verified before anything is dropped.
///
/// The renamed entry ends up at `stash@{0}` either way.
pub fn stash_rename(repo: &Path, sha: &str, message: &str) -> AppResult<()> {
    let msg = message.trim();
    if msg.is_empty() {
        return Err(AppError::Git("A stash needs a message.".to_string()));
    }
    let before = stash_list(repo)?;
    let old_idx = before
        .iter()
        .position(|e| e.sha == sha)
        .ok_or_else(|| {
            AppError::Git(
                "That stash no longer exists — the stash list changed since it was shown. \
                 Refresh and try again."
                    .to_string(),
            )
        })?;

    if old_idx == 0 {
        // Drop first: while this sha IS refs/stash, store cannot prepend.
        run_git(repo, &["stash", "drop", "stash@{0}"])?;
        run_git(repo, &["stash", "store", "-m", msg, sha])?;
        return Ok(());
    }

    run_git(repo, &["stash", "store", "-m", msg, sha])?;
    let after = stash_list(repo)?;
    if after.len() != before.len() + 1 || after.first().map(|e| e.sha.as_str()) != Some(sha) {
        // The store didn't do what we expected. Dropping now could destroy
        // an unrelated entry, so stop with both copies intact.
        return Err(AppError::Git(
            "Renaming the stash didn't take effect — the stash list is unchanged. \
             Nothing was dropped."
                .to_string(),
        ));
    }
    // Everything below the new top entry shifted down by one.
    let shifted = format!("stash@{{{}}}", old_idx + 1);
    run_git(repo, &["stash", "drop", &shifted])?;
    Ok(())
}

pub fn stash_pop(repo: &Path, sha: &str) -> AppResult<()> {
    let r = resolve_stash_ref(repo, sha)?;
    run_git(repo, &["stash", "pop", &r])?;
    Ok(())
}

pub fn stash_apply(repo: &Path, sha: &str) -> AppResult<()> {
    let r = resolve_stash_ref(repo, sha)?;
    run_git(repo, &["stash", "apply", &r])?;
    Ok(())
}

/// What a "Leave on branch" stash is called. `findLeftStashes` in
/// `utils/leftStash.ts` recognises it by this text, so it is pinned by a test.
const LEFT_STASH_MARKER: &str = "Gitsktop: changes left on ";

fn left_stash_message(source: &str, target: &str) -> String {
    format!("{LEFT_STASH_MARKER}{source} (switched to {target})")
}

/// Put back what "Leave on branch" parked, once the user is on that branch again.
///
/// Separate from `stash_pop`, which keeps its plain semantics for the stash list:
/// `git stash pop` succeeds on top of unrelated local edits and mixes the two,
/// with nothing to tell them apart afterwards. So this refuses a dirty tree, and
/// re-checks the branch because the prompt may have sat there through a checkout
/// in a terminal. Every refusal leaves the stash alone. A conflicted pop keeps
/// it as well, which is git's own guarantee.
///
/// The conflict is detected from the status because `git stash pop` reports it
/// on stdout, which `run_git` doesn't keep. None of the refusals may contain the
/// word "conflict": `friendlyStashError` keys on it.
pub fn restore_left_stash(repo: &Path, sha: &str, branch: &str) -> AppResult<()> {
    let status = get_repo_status(repo)?;
    if status.current_branch.as_deref() != Some(branch) {
        return Err(AppError::Git(format!(
            "Not restored: the repository is no longer on {branch}. Your changes are still in the stash."
        )));
    }
    if status.operation.is_some() {
        return Err(AppError::Git(
            "Not restored: another git operation is in progress. Your changes are still in the stash."
                .to_string(),
        ));
    }
    if !status.working_tree_clean {
        return Err(AppError::Git(format!(
            "Not restored: {branch} has uncommitted changes, and restoring would mix the two. \
             Commit or stash them, then restore from the stash list."
        )));
    }
    let marker = format!("{LEFT_STASH_MARKER}{branch} (");
    let entry = stash_list(repo)?
        .into_iter()
        .find(|e| e.sha == sha)
        .ok_or_else(|| {
            AppError::Git("That stash no longer exists, so there is nothing to restore.".to_string())
        })?;
    if entry.branch.as_deref() != Some(branch) || !entry.message.contains(&marker) {
        return Err(AppError::Git(format!(
            "Not restored: that stash wasn't left on {branch}."
        )));
    }
    if let Err(e) = run_git(repo, &["stash", "pop", &entry.label]) {
        if get_repo_status(repo).map(|s| s.has_conflicts).unwrap_or(false) {
            return Err(AppError::Git(
                "The stashed changes conflict with this branch. The stash entry was kept.".to_string(),
            ));
        }
        return Err(e);
    }
    Ok(())
}

pub fn stash_drop(repo: &Path, sha: &str) -> AppResult<()> {
    let r = resolve_stash_ref(repo, sha)?;
    run_git(repo, &["stash", "drop", &r])?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
pub struct ChangedFileEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub status: char,
    pub contributing_short_shas: Vec<String>,
}

/// Union of paths touched by any of `shas`, parsed from
/// `git show --name-status -M`. Renames yield (old, new). Deletes are
/// retained so the notes formatter can list them. Dedup key is the new
/// path. Status collapses across commits (D-then-A becomes M, etc.).
pub fn changed_files_union(repo: &Path, shas: &[String]) -> AppResult<Vec<ChangedFileEntry>> {
    use std::collections::BTreeMap;
    let mut acc: BTreeMap<String, ChangedFileEntry> = BTreeMap::new();
    for sha in shas {
        let short = run_git(repo, &["rev-parse", "--short", sha])?
            .trim()
            .to_string();
        let raw = run_git(
            repo,
            &[
                "show",
                "--no-color",
                "-M",
                "--name-status",
                "--format=",
                sha,
            ],
        )?;
        for line in raw.lines().filter(|l| !l.is_empty()) {
            let mut parts = line.split('\t');
            let tok = parts.next().unwrap_or("");
            let status = tok.chars().next().unwrap_or('?');
            let (old_path, path) = if status == 'R' || status == 'C' {
                let o = parts.next().unwrap_or("").to_string();
                let n = parts.next().unwrap_or("").to_string();
                (Some(o), n)
            } else {
                (None, parts.next().unwrap_or("").to_string())
            };
            if path.is_empty() {
                continue;
            }
            acc.entry(path.clone())
                .and_modify(|e| {
                    e.contributing_short_shas.push(short.clone());
                    e.status = collapse_status(e.status, status);
                    if e.old_path.is_none() && old_path.is_some() {
                        e.old_path = old_path.clone();
                    }
                })
                .or_insert(ChangedFileEntry {
                    path,
                    old_path,
                    status,
                    contributing_short_shas: vec![short.clone()],
                });
        }
    }
    Ok(acc.into_values().collect())
}

fn collapse_status(prev: char, next: char) -> char {
    match (prev, next) {
        ('D', 'A') | ('A', 'D') => 'M',
        (_, 'D') => 'D',
        ('D', _) => 'M',
        _ => next,
    }
}

/// One tab-separated line per commit: `%h\t%s\t%an <%ae>\t%aI`.
/// Caller orders `shas` (oldest first, in our case).
pub fn commit_summary_lines(repo: &Path, shas: &[String]) -> AppResult<Vec<String>> {
    let mut out = Vec::with_capacity(shas.len());
    for sha in shas {
        let raw = run_git(
            repo,
            &[
                "log",
                "-n",
                "1",
                "--format=%h%x09%s%x09%an <%ae>%x09%aI",
                sha,
            ],
        )?;
        out.push(raw.trim().to_string());
    }
    Ok(out)
}

#[cfg(test)]
mod multiop_tests {
    use super::*;

    fn sh(repo: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// The sha a clean multi-commit run produced. Panics on a paused run,
    /// which is what these tests want: a fixture that starts conflicting
    /// should fail loudly rather than compare `None` against something.
    fn applied(o: SequencerOutcome) -> String {
        assert!(!o.conflicted, "expected a clean run, got a conflict pause");
        o.head.expect("a clean run has a head")
    }

    fn commit_file(repo: &Path, name: &str, msg: &str) -> String {
        std::fs::write(repo.join(name), msg).unwrap();
        sh(repo, &["add", "."]);
        sh(repo, &["commit", "-m", msg]);
        current_head_sha(repo).unwrap()
    }

    fn scratch() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gitsktop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-b", "main"]);
        // The code under test commits without passing an identity whenever the
        // app has none to give, so git falls back to config. Without these a
        // machine with no ~/.gitconfig (a fresh container, CI) fails every
        // replaying test, and a rebase stopped on "who are you" reads as a pause.
        sh(&dir, &["config", "user.name", "T"]);
        sh(&dir, &["config", "user.email", "t@example.com"]);
        dir
    }

    #[test]
    fn decorations_lose_their_wrapping_and_a_leading_tag_is_a_tag() {
        let parse = |s: &str| parse_decorations(s);
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(parse(""), (v(&[]), v(&[])));
        assert_eq!(parse(" (tag: v1.0)"), (v(&["v1.0"]), v(&["v1.0"])));
        assert_eq!(
            parse(" (HEAD -> main, tag: v2, origin/main)"),
            (v(&["main", "v2", "origin/main"]), v(&["v2"]))
        );
        assert_eq!(parse(" (fix(ui))"), (v(&["fix(ui)"]), v(&[])));

        // And what git really prints.
        let repo = scratch();
        commit_file(&repo, "a.txt", "one");
        sh(&repo, &["tag", "v1.0"]);
        commit_file(&repo, "b.txt", "two");
        let out = run_git(&repo, &["log", "--format=%d"]).unwrap();
        let got: Vec<_> = out.lines().map(parse_decorations).collect();
        assert_eq!(got, [(v(&["main"]), v(&[])), (v(&["v1.0"]), v(&["v1.0"]))]);
        std::fs::remove_dir_all(repo).ok();
    }

    #[test]
    fn a_second_push_url_keeps_the_first() {
        let repo = scratch();
        let (main, mirror) = (scratch_bare(), scratch_bare());
        let (main_url, mirror_url) = (main.to_str().unwrap(), mirror.to_str().unwrap());
        add_remote(&repo, "origin", main_url).unwrap();
        let sha = commit_file(&repo, "a.txt", "one");

        add_extra_push_url(&repo, "origin", mirror_url).unwrap();
        assert_eq!(configured_urls(&repo, "origin", "pushurl"), [main_url, mirror_url]);
        sh(&repo, &["push", "origin", "main"]);
        for server in [&main, &mirror] {
            assert_eq!(run_git(server, &["rev-parse", "main"]).unwrap().trim(), sha);
        }

        // Already explicit: a third one is only added.
        add_extra_push_url(&repo, "origin", "/tmp/third.git").unwrap();
        assert_eq!(
            configured_urls(&repo, "origin", "pushurl"),
            [main_url, mirror_url, "/tmp/third.git"]
        );

        // Down to the fetch URL, pushes follow it again when it changes.
        remove_remote_push_url(&repo, "origin", "/tmp/third.git").unwrap();
        remove_remote_push_url(&repo, "origin", mirror_url).unwrap();
        assert!(configured_urls(&repo, "origin", "pushurl").is_empty());
        set_remote_fetch_url(&repo, "origin", mirror_url).unwrap();
        assert_eq!(list_remotes(&repo).unwrap()[0].push_urls, [mirror_url]);

        for d in [repo, main, mirror] {
            std::fs::remove_dir_all(d).ok();
        }
    }

    #[test]
    fn a_second_push_url_keeps_a_push_instead_of_target() {
        let repo = scratch();
        add_remote(&repo, "origin", "https://example.com/o/r.git").unwrap();
        sh(&repo, &["config", "url.git@example.com:.pushInsteadOf", "https://example.com/"]);
        add_extra_push_url(&repo, "origin", "git@backup.example:o/r.git").unwrap();
        assert_eq!(
            list_remotes(&repo).unwrap()[0].push_urls,
            ["git@example.com:o/r.git", "git@backup.example:o/r.git"]
        );
        std::fs::remove_dir_all(repo).ok();
    }

    #[test]
    fn adding_the_fetch_url_as_a_push_url_lists_it_once() {
        let repo = scratch();
        add_remote(&repo, "origin", "https://example.com/o/r.git").unwrap();
        add_extra_push_url(&repo, "origin", "https://example.com/o/r.git").unwrap();
        assert_eq!(
            configured_urls(&repo, "origin", "pushurl"),
            ["https://example.com/o/r.git"]
        );
        std::fs::remove_dir_all(repo).ok();
    }

    fn scratch_bare() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gitsktop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "--bare", "-b", "main"]);
        dir
    }

    #[test]
    fn no_identity_refuses_before_anything_starts() {
        // The bug: git stopped mid-rebase on "who are you", and that reads as a
        // conflict pause. Now the op refuses and the branch is untouched.
        let (repo, shas) = four_commits();
        sh(&repo, &["config", "--unset", "user.name"]);
        sh(&repo, &["config", "--unset", "user.email"]);
        sh(&repo, &["config", "user.useConfigOnly", "true"]);
        let before = current_head_sha(&repo).unwrap();
        let isolated = |f: &dyn Fn() -> AppResult<SequencerOutcome>| {
            // HOME and XDG point nowhere, so a developer's ~/.gitconfig can't
            // supply what the test removed.
            let empty = std::env::temp_dir().join(format!("gitsktop-nohome-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&empty).unwrap();
            let r = with_isolated_git_home(&empty, f);
            std::fs::remove_dir_all(&empty).ok();
            r
        };
        let err = isolated(&|| {
            rebase_todo(&repo, &[entry(&shas[1], TodoAction::Drop, None)], None, None, None)
        })
        .unwrap_err();
        assert!(err.to_string().contains("whose name"), "{err}");
        assert!(!rebase_in_progress(&repo));
        assert_eq!(current_head_sha(&repo).unwrap(), before);

        let err = isolated(&|| cherry_pick_multi(&repo, &[shas[1].clone()], None, None, None))
            .unwrap_err();
        assert!(err.to_string().contains("whose name"), "{err}");
        assert!(!sequencer_in_progress(&repo));

        // An identity from the app is enough on its own.
        let ok = isolated(&|| {
            rebase_todo(
                &repo,
                &[entry(&shas[1], TodoAction::Drop, None)],
                Some("T"),
                Some("t@example.com"),
                None,
            )
        })
        .unwrap();
        assert!(!ok.conflicted);
        assert_eq!(subjects(&repo), vec!["d", "c", "a"]);
        std::fs::remove_dir_all(&repo).ok();
    }

    // ----- Diff parser and line staging -----

    fn write(repo: &Path, name: &str, bytes: &[u8]) {
        std::fs::write(repo.join(name), bytes).unwrap();
    }

    fn index_bytes(repo: &Path, name: &str) -> Vec<u8> {
        run_git_bytes(repo, &["show", &format!(":{name}")]).unwrap()
    }

    fn index_has(repo: &Path, name: &str) -> bool {
        !run_git_bytes(repo, &["ls-files", "--cached", "--", name])
            .unwrap()
            .is_empty()
    }

    fn committed(repo: &Path, name: &str, bytes: &[u8]) {
        write(repo, name, bytes);
        sh(repo, &["add", "--", name]);
        sh(repo, &["commit", "-m", "base", "--allow-empty"]);
    }

    /// Select by what the UI shows, the way the frontend does: read the
    /// displayed diff and take the lines whose prefixed text is in `wanted`.
    fn pick(repo: &Path, file: &str, staged: bool, untracked: bool, wanted: &[&str]) -> Vec<HunkLineSelection> {
        let diff = get_working_diff(repo, file, staged, untracked, false).unwrap();
        let mut out = Vec::new();
        let mut found = 0;
        for (hi, hunk) in diff.hunks.iter().enumerate() {
            let mut sel = HunkLineSelection {
                hunk_index: hi,
                line_indices: Vec::new(),
                expected_lines: Vec::new(),
            };
            for (li, line) in hunk.lines.iter().enumerate() {
                let prefix = match line.kind {
                    DiffLineKind::Add => "+",
                    DiffLineKind::Del => "-",
                    DiffLineKind::Context => continue,
                };
                let shown = format!("{prefix}{}", line.content);
                if wanted.contains(&shown.as_str()) {
                    sel.line_indices.push(li);
                    sel.expected_lines.push(shown);
                    found += 1;
                }
            }
            if !sel.line_indices.is_empty() {
                out.push(sel);
            }
        }
        assert_eq!(found, wanted.len(), "selection fixture missed: {wanted:?} in {diff:?}");
        out
    }

    fn numbered(n: usize) -> String {
        (1..=n).map(|i| format!("line {i}\n")).collect()
    }

    /// Discard, then assert undo returns the exact bytes.
    fn discard_and_undo(repo: &Path, file: &str, sel: &[HunkLineSelection]) -> DiscardBackup {
        let prepared = prepare_discard_lines(repo, file, sel).unwrap();
        finish_discard_lines(repo, file, prepared).unwrap()
    }

    #[test]
    fn parser_keeps_body_lines_that_look_like_file_headers() {
        let repo = scratch();
        committed(&repo, "a.sql", b"keep\n-- comment\nend\n");
        write(&repo, "a.sql", b"keep\n++ added\nend\n");
        let diff = get_working_diff(&repo, "a.sql", false, false, false).unwrap();
        let shown: Vec<_> = diff.hunks[0].lines.iter().map(|l| (l.kind, l.content.as_str())).collect();
        assert_eq!(
            shown,
            vec![
                (DiffLineKind::Context, "keep"),
                (DiffLineKind::Del, "-- comment"),
                (DiffLineKind::Add, "++ added"),
                (DiffLineKind::Context, "end"),
            ]
        );
    }

    #[test]
    fn parser_marks_no_newline_on_the_line_it_follows() {
        let parsed = parse_unified_diff(
            "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n-x\n\\ No newline at end of file\n+x\n",
        );
        let lines = &parsed[0].hunks[0].lines;
        assert_eq!(lines.len(), 2);
        assert!(lines[0].no_newline);
        assert!(!lines[1].no_newline);
    }

    #[test]
    fn parser_reads_a_blank_context_line_and_the_next_file() {
        let parsed = parse_unified_diff(
            "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n\n-x\n+y\ndiff --git a/g b/g\n--- a/g\n+++ b/g\n@@ -1 +1 @@\n-p\n+q\n",
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].hunks[0].lines.len(), 3);
        assert_eq!(parsed[1].hunks[0].lines.len(), 2);
    }

    #[test]
    fn display_and_hunk_staging_agree_under_diff_context() {
        let repo = scratch();
        committed(&repo, "a.txt", numbered(40).as_bytes());
        sh(&repo, &["config", "diff.context", "9"]);
        let edited = numbered(40)
            .replace("line 5\n", "line 5 EDIT\n")
            .replace("line 20\n", "line 20 EDIT\n");
        write(&repo, "a.txt", edited.as_bytes());
        // At -U9 these two edits would be one hunk.
        let diff = get_working_diff(&repo, "a.txt", false, false, false).unwrap();
        assert_eq!(diff.hunks.len(), 2);
        stage_hunks(&repo, "a.txt", &[1]).unwrap();
        let staged = String::from_utf8(index_bytes(&repo, "a.txt")).unwrap();
        assert!(staged.contains("line 20 EDIT") && !staged.contains("line 5 EDIT"));
    }

    #[test]
    fn staged_rename_displays_paired_with_its_old_path() {
        let repo = scratch();
        committed(&repo, "a.txt", numbered(40).as_bytes());
        sh(&repo, &["mv", "a.txt", "b.txt"]);
        write(&repo, "b.txt", numbered(40).replace("line 3\n", "line 3 EDIT\n").as_bytes());
        sh(&repo, &["add", "b.txt"]);
        let diff = get_working_diff(&repo, "b.txt", true, false, false).unwrap();
        assert!(matches!(diff.status, FileStatus::Renamed));
        assert_eq!(diff.old_path.as_deref(), Some("a.txt"));
        assert_eq!(diff.hunks.len(), 1);
        assert!(diff.hunks[0].lines.len() < 10, "not a whole-file diff");
    }

    #[test]
    fn forward_drops_unselected_adds_and_keeps_unselected_dels() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\nthree\nfour\n");
        write(&repo, "a.txt", b"one\nTWO\nthree\nFOUR\n");
        let sel = pick(&repo, "a.txt", false, false, &["+TWO", "-four"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        // -two stays (now context), +TWO arrives; -four goes, +FOUR doesn't.
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\nTWO\nthree\n");
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\nTWO\nthree\nFOUR\n");
    }

    #[test]
    fn reverse_unstage_keeps_unselected_adds_and_drops_unselected_dels() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\nthree\nfour\n");
        write(&repo, "a.txt", b"one\nTWO\nthree\nFOUR\n");
        sh(&repo, &["add", "a.txt"]);
        let sel = pick(&repo, "a.txt", true, false, &["+TWO", "-four"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        // +TWO is taken out of the index; -four is put back; the rest stays staged.
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\nthree\nfour\nFOUR\n");
    }

    #[test]
    fn discard_reverts_only_the_selected_lines_and_leaves_the_index() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\nthree\n");
        write(&repo, "a.txt", b"one\nTWO\nthree\nnew\n");
        let sel = pick(&repo, "a.txt", false, false, &["+new"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\nTWO\nthree\n");
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\nthree\n");
        restore_discard(&repo, "a.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\nTWO\nthree\nnew\n");
    }

    #[test]
    fn later_hunks_get_cumulative_offsets_both_ways() {
        let base = numbered(60);
        let edited = base
            .replace("line 5\n", "line 5\nadd a\nadd b\nadd c\n")
            .replace("line 30\n", "")
            .replace("line 50\n", "line 50\nadd z\n");
        let raw = {
            let repo = scratch();
            committed(&repo, "a.txt", base.as_bytes());
            write(&repo, "a.txt", edited.as_bytes());
            selection_source_diff(&repo, "a.txt", false).unwrap().raw
        };
        let header_of = |patch: &[u8]| -> Vec<String> {
            String::from_utf8_lossy(patch)
                .lines()
                .filter(|l| l.starts_with("@@"))
                .map(str::to_string)
                .collect()
        };
        let sel = |hunk: usize, li: usize, text: &str| HunkLineSelection {
            hunk_index: hunk,
            line_indices: vec![li],
            expected_lines: vec![text.to_string()],
        };
        // Hunk 0 keeps one of three adds; hunk 2 starts one line later.
        let forward = build_line_patch(
            &raw,
            &[sel(0, 3, "+add a"), sel(2, 3, "+add z")],
            LinePatchDirection::Forward,
        )
        .unwrap();
        assert_eq!(
            header_of(&forward),
            vec!["@@ -3,6 +3,7 @@", "@@ -48,6 +49,7 @@"]
        );
        // Reverse: the new side keeps its numbers, the old side has lost the add.
        let reverse = build_line_patch(
            &raw,
            &[sel(0, 3, "+add a"), sel(2, 3, "+add z")],
            LinePatchDirection::Reverse,
        )
        .unwrap();
        assert_eq!(
            header_of(&reverse),
            vec!["@@ -3,8 +3,9 @@", "@@ -49,6 +50,7 @@"]
        );
    }

    /// What the rules say should come out, worked out from the parsed diff
    /// without going near the patch builder or `git apply`.
    fn model_result(
        side: &[String],
        hunks: &[DiffHunk],
        chosen: &std::collections::BTreeSet<(usize, usize)>,
        reverse: bool,
    ) -> Vec<String> {
        let mut out = Vec::new();
        let mut pos = 0usize;
        for (hi, h) in hunks.iter().enumerate() {
            let (start, count) = if reverse {
                (h.new_start, h.new_lines)
            } else {
                (h.old_start, h.old_lines)
            };
            let first = if count == 0 { start as usize } else { start as usize - 1 };
            out.extend_from_slice(&side[pos..first]);
            pos = first;
            for (li, l) in h.lines.iter().enumerate() {
                let on = chosen.contains(&(hi, li));
                match (l.kind, reverse) {
                    (DiffLineKind::Context, _) => {
                        out.push(l.content.clone());
                        pos += 1;
                    }
                    // The line the patch applies onto: selected means it goes.
                    (DiffLineKind::Del, false) | (DiffLineKind::Add, true) => {
                        if !on {
                            out.push(l.content.clone());
                        }
                        pos += 1;
                    }
                    // The line from the other side: selected means it arrives.
                    (DiffLineKind::Add, false) | (DiffLineKind::Del, true) => {
                        if on {
                            out.push(l.content.clone());
                        }
                    }
                }
            }
        }
        out.extend_from_slice(&side[pos..]);
        out
    }

    /// Many random edits and selections, each checked against that model in
    /// all three actions. Fixed seed, so a failure reproduces.
    #[test]
    fn random_selections_match_the_model_in_every_direction() {
        let mut seed: u64 = 0x5eed_1234;
        let mut rnd = move |n: u64| {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 33) % n
        };
        let join = |ls: &[String]| -> Vec<u8> {
            ls.iter().flat_map(|l| format!("{l}\n").into_bytes()).collect()
        };
        let read_lines = |b: Vec<u8>| -> Vec<String> {
            String::from_utf8(b).unwrap().lines().map(str::to_string).collect()
        };
        for round in 0..40 {
            let repo = scratch();
            let base: Vec<String> = (0..50 + rnd(60)).map(|i| format!("base {i}")).collect();
            committed(&repo, "f.txt", &join(&base));
            let mut edited = Vec::new();
            for (i, l) in base.iter().enumerate() {
                match rnd(14) {
                    0 => {}
                    1 => edited.push(format!("changed {i}")),
                    2 => {
                        edited.push(l.clone());
                        edited.push(format!("added {i} a"));
                        edited.push(format!("added {i} b"));
                    }
                    _ => edited.push(l.clone()),
                }
            }
            if edited == base {
                continue;
            }
            let choose = |hunks: &[DiffHunk], rnd: &mut dyn FnMut(u64) -> u64| {
                let mut chosen = std::collections::BTreeSet::new();
                let mut sel = Vec::new();
                for (hi, h) in hunks.iter().enumerate() {
                    let mut one = HunkLineSelection {
                        hunk_index: hi,
                        line_indices: vec![],
                        expected_lines: vec![],
                    };
                    for (li, l) in h.lines.iter().enumerate() {
                        let prefix = match l.kind {
                            DiffLineKind::Add => "+",
                            DiffLineKind::Del => "-",
                            DiffLineKind::Context => continue,
                        };
                        if rnd(2) == 0 {
                            chosen.insert((hi, li));
                            one.line_indices.push(li);
                            one.expected_lines.push(format!("{prefix}{}", l.content));
                        }
                    }
                    if !one.line_indices.is_empty() {
                        sel.push(one);
                    }
                }
                (chosen, sel)
            };

            // Discard, checked against the model, then undone.
            write(&repo, "f.txt", &join(&edited));
            let hunks = get_working_diff(&repo, "f.txt", false, false, false).unwrap().hunks;
            let (chosen, sel) = choose(&hunks, &mut rnd);
            if sel.is_empty() {
                continue;
            }
            let backup = discard_and_undo(&repo, "f.txt", &sel);
            assert_eq!(
                read_lines(std::fs::read(repo.join("f.txt")).unwrap()),
                model_result(&edited, &hunks, &chosen, true),
                "discard, round {round}"
            );
            restore_discard(&repo, "f.txt", &backup).unwrap();
            assert_eq!(std::fs::read(repo.join("f.txt")).unwrap(), join(&edited));

            // Stage, checked against the model.
            let (chosen, sel) = choose(&hunks, &mut rnd);
            if sel.is_empty() {
                continue;
            }
            stage_lines(&repo, "f.txt", &sel).unwrap();
            let staged = model_result(&base, &hunks, &chosen, false);
            assert_eq!(read_lines(index_bytes(&repo, "f.txt")), staged, "stage, round {round}");

            // Unstage part of what is now staged, checked against the model.
            let shown = get_working_diff(&repo, "f.txt", true, false, false).unwrap().hunks;
            let (chosen, sel) = choose(&shown, &mut rnd);
            if sel.is_empty() {
                continue;
            }
            unstage_lines(&repo, "f.txt", &sel).unwrap();
            assert_eq!(
                read_lines(index_bytes(&repo, "f.txt")),
                model_result(&staged, &shown, &chosen, true),
                "unstage, round {round}"
            );
            let _ = std::fs::remove_dir_all(&repo);
        }
    }

    #[test]
    fn multi_hunk_selection_applies_both_ways() {
        let repo = scratch();
        let base = numbered(60);
        committed(&repo, "a.txt", base.as_bytes());
        let edited = base
            .replace("line 5\n", "line 5\nadd a\nadd b\n")
            .replace("line 50\n", "line 50\nadd z\n");
        write(&repo, "a.txt", edited.as_bytes());
        let sel = pick(&repo, "a.txt", false, false, &["+add b", "+add z"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        let want = base
            .replace("line 5\n", "line 5\nadd b\n")
            .replace("line 50\n", "line 50\nadd z\n");
        assert_eq!(index_bytes(&repo, "a.txt"), want.as_bytes());

        let sel = pick(&repo, "a.txt", true, false, &["+add b", "+add z"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), base.as_bytes());

        let sel = pick(&repo, "a.txt", false, false, &["+add a", "+add z"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        assert_eq!(
            std::fs::read(repo.join("a.txt")).unwrap(),
            base.replace("line 5\n", "line 5\nadd b\n").as_bytes()
        );
        restore_discard(&repo, "a.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), edited.as_bytes());
    }

    #[test]
    fn comment_deletion_stages_and_discards() {
        let repo = scratch();
        committed(&repo, "a.sql", b"a\n-- comment\n++ plus\nb\n");
        std::fs::remove_file(repo.join("a.sql")).unwrap();
        write(&repo, "a.sql", b"a\nb\n");
        let sel = pick(&repo, "a.sql", false, false, &["--- comment"]);
        stage_lines(&repo, "a.sql", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.sql"), b"a\n++ plus\nb\n");
        // The remaining `++ plus` deletion, discarded, comes back in the file.
        let sel = pick(&repo, "a.sql", false, false, &["-++ plus"]);
        let backup = discard_and_undo(&repo, "a.sql", &sel);
        assert_eq!(std::fs::read(repo.join("a.sql")).unwrap(), b"a\n++ plus\nb\n");
        restore_discard(&repo, "a.sql", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("a.sql")).unwrap(), b"a\nb\n");
    }

    #[test]
    fn noprefix_config_changes_nothing() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\n");
        sh(&repo, &["config", "diff.noprefix", "true"]);
        sh(&repo, &["config", "diff.mnemonicPrefix", "true"]);
        write(&repo, "a.txt", b"one\ntwo\nthree\nfour\n");
        let sel = pick(&repo, "a.txt", false, false, &["+three"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\nthree\n");
        let sel = pick(&repo, "a.txt", true, false, &["+three"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\n");
        let sel = pick(&repo, "a.txt", false, false, &["+four"]);
        discard_and_undo(&repo, "a.txt", &sel);
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo\nthree\n");
    }

    #[test]
    fn diff_context_config_keeps_indices_in_sync() {
        let repo = scratch();
        committed(&repo, "a.txt", numbered(30).as_bytes());
        sh(&repo, &["config", "diff.context", "5"]);
        let edited = numbered(30).replace("line 10\n", "line 10\nadded 1\nadded 2\n");
        write(&repo, "a.txt", edited.as_bytes());
        let sel = pick(&repo, "a.txt", false, false, &["+added 2"]);
        // Three lines of context, whatever the config says.
        assert_eq!(sel[0].line_indices, vec![4]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(
            index_bytes(&repo, "a.txt"),
            numbered(30).replace("line 10\n", "line 10\nadded 2\n").as_bytes()
        );
        let sel = pick(&repo, "a.txt", true, false, &["+added 2"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), numbered(30).as_bytes());
    }

    #[test]
    fn latin1_bytes_survive_both_directions() {
        let repo = scratch();
        let base = b"caf\xe9 one\nsame \xfc\ncaf\xe9 two\n".to_vec();
        committed(&repo, "l.txt", &base);
        let edited = b"caf\xe9 ONE\nsame \xfc\ncaf\xe9 two\nnew \xe9\nnext\n".to_vec();
        write(&repo, "l.txt", &edited);
        let sel = pick(&repo, "l.txt", false, false, &["+next"]);
        stage_lines(&repo, "l.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "l.txt"), b"caf\xe9 one\nsame \xfc\ncaf\xe9 two\nnext\n");
        let sel = pick(&repo, "l.txt", true, false, &["+next"]);
        unstage_lines(&repo, "l.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "l.txt"), base);
        let sel = pick(&repo, "l.txt", false, false, &["+next"]);
        let backup = discard_and_undo(&repo, "l.txt", &sel);
        assert_eq!(
            std::fs::read(repo.join("l.txt")).unwrap(),
            b"caf\xe9 ONE\nsame \xfc\ncaf\xe9 two\nnew \xe9\n"
        );
        restore_discard(&repo, "l.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("l.txt")).unwrap(), edited);
    }

    #[test]
    fn stale_selection_is_refused_and_nothing_changes() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\n");
        write(&repo, "a.txt", b"one\ntwo\nthree\n");
        let sel = pick(&repo, "a.txt", false, false, &["+three"]);
        write(&repo, "a.txt", b"one\ntwo\nTHREE\n");
        let msg = |e: AppError| e.to_string();
        assert!(msg(stage_lines(&repo, "a.txt", &sel).unwrap_err()).contains("changed since"));
        assert!(msg(prepare_discard_lines(&repo, "a.txt", &sel).err().unwrap()).contains("changed since"));
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\n");
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo\nTHREE\n");
        // An index past the hunk, a hunk past the diff, and a context line.
        let wrong = |h, l, t: &str| {
            vec![HunkLineSelection {
                hunk_index: h,
                line_indices: vec![l],
                expected_lines: vec![t.to_string()],
            }]
        };
        assert!(stage_lines(&repo, "a.txt", &wrong(0, 99, "+x")).is_err());
        assert!(stage_lines(&repo, "a.txt", &wrong(9, 0, "+x")).is_err());
        assert!(stage_lines(&repo, "a.txt", &wrong(0, 0, " one")).is_err());
        assert!(stage_lines(&repo, "a.txt", &[]).is_err());
    }

    #[test]
    fn staged_rename_unstages_by_line_and_stays_a_rename() {
        let repo = scratch();
        committed(&repo, "a.txt", numbered(40).as_bytes());
        sh(&repo, &["mv", "a.txt", "b.txt"]);
        let edited = numbered(40)
            .replace("line 3\n", "line 3\nadded 3\n")
            .replace("line 35\n", "line 35\nadded 35\n");
        write(&repo, "b.txt", edited.as_bytes());
        sh(&repo, &["add", "b.txt"]);
        let sel = pick(&repo, "b.txt", true, false, &["+added 3"]);
        unstage_lines(&repo, "b.txt", &sel).unwrap();
        let status = run_git(&repo, &["status", "--porcelain"]).unwrap();
        assert!(status.contains("a.txt -> b.txt"), "rename lost: {status}");
        assert_eq!(
            index_bytes(&repo, "b.txt"),
            numbered(40).replace("line 35\n", "line 35\nadded 35\n").as_bytes()
        );
    }

    #[test]
    fn non_ascii_rename_keeps_its_pair_when_unstaging() {
        let repo = scratch();
        committed(&repo, "ä.txt", numbered(40).as_bytes());
        sh(&repo, &["mv", "ä.txt", "ö x.txt"]);
        write(&repo, "ö x.txt", numbered(40).replace("line 3\n", "line 3\nadded\n").as_bytes());
        sh(&repo, &["add", "ö x.txt"]);
        let sel = pick(&repo, "ö x.txt", true, false, &["+added"]);
        unstage_lines(&repo, "ö x.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "ö x.txt"), numbered(40).as_bytes());
    }

    #[test]
    fn path_with_space_and_glob_is_taken_literally() {
        let repo = scratch();
        committed(&repo, "a b*.txt", b"one\n");
        committed(&repo, "a bc.txt", b"keep\n");
        write(&repo, "a b*.txt", b"one\ntwo\n");
        write(&repo, "a bc.txt", b"keep\nother\n");
        let sel = pick(&repo, "a b*.txt", false, false, &["+two"]);
        stage_lines(&repo, "a b*.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a b*.txt"), b"one\ntwo\n");
        assert_eq!(index_bytes(&repo, "a bc.txt"), b"keep\n");
    }

    #[test]
    fn partial_unstage_of_a_new_file_keeps_it_and_complete_removes_it() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "n.txt", b"one\ntwo\nthree\n");
        sh(&repo, &["add", "n.txt"]);
        let sel = pick(&repo, "n.txt", true, false, &["+two"]);
        unstage_lines(&repo, "n.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "n.txt"), b"one\nthree\n");
        let sel = pick(&repo, "n.txt", true, false, &["+one", "+three"]);
        unstage_lines(&repo, "n.txt", &sel).unwrap();
        assert!(!index_has(&repo, "n.txt"));
        assert_eq!(std::fs::read(repo.join("n.txt")).unwrap(), b"one\ntwo\nthree\n");
    }

    #[test]
    fn partial_stage_of_a_deletion_keeps_the_file_and_complete_deletes() {
        let repo = scratch();
        committed(&repo, "d.txt", b"one\ntwo\nthree\n");
        std::fs::remove_file(repo.join("d.txt")).unwrap();
        let sel = pick(&repo, "d.txt", false, false, &["-two"]);
        stage_lines(&repo, "d.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "d.txt"), b"one\nthree\n");
        assert!(!repo.join("d.txt").exists());
        let sel = pick(&repo, "d.txt", false, false, &["-one", "-three"]);
        stage_lines(&repo, "d.txt", &sel).unwrap();
        assert!(!index_has(&repo, "d.txt"));
    }

    #[test]
    fn partial_unstage_of_a_staged_deletion_restores_those_lines_to_the_index() {
        let repo = scratch();
        committed(&repo, "d.txt", b"one\ntwo\nthree\n");
        sh(&repo, &["rm", "-q", "d.txt"]);
        let sel = pick(&repo, "d.txt", true, false, &["-two"]);
        unstage_lines(&repo, "d.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "d.txt"), b"two\n");
        assert!(!repo.join("d.txt").exists());
    }

    #[test]
    fn discarding_part_of_a_deletion_restores_those_lines_and_undo_removes_them() {
        let repo = scratch();
        let name = "d.txt";
        committed(&repo, name, b"one\ntwo\nthree\n");
        std::fs::remove_file(repo.join(name)).unwrap();
        let sel = pick(&repo, name, false, false, &["-one", "-three"]);
        let backup = discard_and_undo(&repo, name, &sel);
        assert_eq!(backup.pre, FileSnapshot::Absent);
        assert!(matches!(backup.post, FileSnapshot::Present { .. }));
        assert_eq!(std::fs::read(repo.join(name)).unwrap(), b"one\nthree\n");
        restore_discard(&repo, name, &backup).unwrap();
        assert!(!repo.join(name).exists());
    }

    #[test]
    fn undo_of_a_partial_restoration_refuses_if_the_file_was_edited() {
        let repo = scratch();
        committed(&repo, "d.txt", b"one\ntwo\n");
        std::fs::remove_file(repo.join("d.txt")).unwrap();
        let sel = pick(&repo, "d.txt", false, false, &["-one"]);
        let backup = discard_and_undo(&repo, "d.txt", &sel);
        write(&repo, "d.txt", b"one\nhand edit\n");
        assert!(restore_discard(&repo, "d.txt", &backup).is_err());
        assert_eq!(std::fs::read(repo.join("d.txt")).unwrap(), b"one\nhand edit\n");
    }

    #[test]
    fn discarding_a_whole_untracked_file_is_undoable_and_undo_needs_it_absent() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        std::fs::create_dir_all(repo.join("dir")).unwrap();
        let content: &[u8] = b"one\ntwo\n";
        write(&repo, "dir/u.txt", content);
        let sel = pick(&repo, "dir/u.txt", false, true, &["+one", "+two"]);
        let backup = discard_and_undo(&repo, "dir/u.txt", &sel);
        assert_eq!(backup.post, FileSnapshot::Absent);
        assert!(!repo.join("dir/u.txt").exists());

        // Existence counts: something new in its place blocks the restore.
        std::fs::create_dir_all(repo.join("dir")).unwrap();
        write(&repo, "dir/u.txt", b"someone else\n");
        assert!(restore_discard(&repo, "dir/u.txt", &backup).is_err());
        assert_eq!(std::fs::read(repo.join("dir/u.txt")).unwrap(), b"someone else\n");

        std::fs::remove_file(repo.join("dir/u.txt")).unwrap();
        let _ = std::fs::remove_dir(repo.join("dir"));
        restore_discard(&repo, "dir/u.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("dir/u.txt")).unwrap(), content);
    }

    #[test]
    fn partial_discard_of_an_untracked_file_keeps_the_rest() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "u.txt", b"one\ntwo\nthree\n");
        let sel = pick(&repo, "u.txt", false, true, &["+two"]);
        let backup = discard_and_undo(&repo, "u.txt", &sel);
        assert_eq!(std::fs::read(repo.join("u.txt")).unwrap(), b"one\nthree\n");
        assert!(!index_has(&repo, "u.txt"));
        restore_discard(&repo, "u.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("u.txt")).unwrap(), b"one\ntwo\nthree\n");
    }

    #[test]
    fn undo_is_refused_after_an_edit_and_keeps_the_edit() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\n");
        write(&repo, "a.txt", b"one\ntwo\nthree\n");
        let sel = pick(&repo, "a.txt", false, false, &["+three"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        write(&repo, "a.txt", b"one\ntwo\nedited later\n");
        let err = restore_discard(&repo, "a.txt", &backup).unwrap_err().to_string();
        assert!(err.contains("changed after"), "{err}");
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo\nedited later\n");
        // The file being gone is a difference too.
        std::fs::remove_file(repo.join("a.txt")).unwrap();
        assert!(restore_discard(&repo, "a.txt", &backup).is_err());
        assert!(!repo.join("a.txt").exists());
    }

    #[test]
    fn a_failure_after_the_apply_still_returns_a_backup() {
        let pre = FileSnapshot::Absent;
        let ok_post = FileSnapshot::Present { oid: "a".repeat(40), mode: "100644".into(), perms: None };

        // Permissions failed: the snapshot still runs and the user is told.
        let b = settle_discard(pre.clone(), Err(AppError::Git("no perms".into())), |_| Ok(ok_post.clone()));
        assert_eq!(b.post, ok_post);
        assert!(b.warning.unwrap().contains("permissions"));

        // Blob store full: the read-only attempt gives an oid that compares just
        // as well, so this isn't worth a warning.
        let b = settle_discard(pre.clone(), Ok(()), |write| {
            if write { Err(AppError::Git("disk full".into())) } else { Ok(ok_post.clone()) }
        });
        assert_eq!(b.post, ok_post);
        assert_eq!(b.warning, None);

        // Neither: still a backup.
        let b = settle_discard(pre.clone(), Ok(()), |_| Err(AppError::Git("gone".into())));
        assert_eq!(b.pre, pre);
        assert_eq!(b.post, FileSnapshot::Unknown);
        assert!(b.warning.is_some());
    }

    #[test]
    fn an_unknown_post_image_restores_and_saves_what_it_replaced() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\n");
        write(&repo, "a.txt", b"one\ntwo\n");
        let pre = snapshot_worktree_file(&repo, "a.txt", true).unwrap();
        write(&repo, "a.txt", b"edited since\n");
        let backup = DiscardBackup { pre, post: FileSnapshot::Unknown, warning: Some("x".into()) };

        let replaced = restore_discard(&repo, "a.txt", &backup).unwrap().unwrap();
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo\n");
        let FileSnapshot::Present { oid, .. } = replaced else { panic!("it was there") };
        assert_eq!(run_git_bytes(&repo, &["cat-file", "blob", &oid]).unwrap(), b"edited since\n");

        // And an unknown pre-image is never something to restore.
        let bad = DiscardBackup { pre: FileSnapshot::Unknown, post: FileSnapshot::Unknown, warning: None };
        assert!(restore_discard(&repo, "a.txt", &bad).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn undo_compares_and_restores_the_mode() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "a.sh", b"one\n");
        write(&repo, "a.sh", b"one\ntwo\n");
        let set = |m| std::fs::set_permissions(repo.join("a.sh"), std::fs::Permissions::from_mode(m)).unwrap();
        set(0o755);
        let sel = pick(&repo, "a.sh", false, false, &["+two"]);
        let backup = discard_and_undo(&repo, "a.sh", &sel);
        set(0o644);
        assert!(restore_discard(&repo, "a.sh", &backup).is_err());
        set(0o755);
        restore_discard(&repo, "a.sh", &backup).unwrap();
        let mode = std::fs::metadata(repo.join("a.sh")).unwrap().permissions().mode();
        assert_ne!(mode & 0o100, 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_private_file_stays_private_through_discard_and_undo() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "secret.txt", b"one\n");
        write(&repo, "secret.txt", b"one\ntwo\n");
        let path = repo.join("secret.txt");
        let perms = || std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let sel = pick(&repo, "secret.txt", false, false, &["+two"]);
        let backup = discard_and_undo(&repo, "secret.txt", &sel);
        assert_eq!(perms(), 0o600, "the discard widened the file");
        assert!(matches!(backup.pre, FileSnapshot::Present { perms: Some(0o600), .. }));
        restore_discard(&repo, "secret.txt", &backup).unwrap();
        assert_eq!(perms(), 0o600, "the undo widened the file");
        assert_eq!(std::fs::read(&path).unwrap(), b"one\ntwo\n");
    }

    #[cfg(unix)]
    #[test]
    fn undo_restores_group_bits_git_cannot_express() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "a.txt", b"one\n");
        write(&repo, "a.txt", b"one\ntwo\n");
        let path = repo.join("a.txt");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o664)).unwrap();
        let sel = pick(&repo, "a.txt", false, false, &["+two"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        restore_discard(&repo, "a.txt", &backup).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o664);
    }

    /// Same git mode both ways, so only the separate permissions can catch it.
    #[cfg(unix)]
    #[test]
    fn a_permission_only_change_after_the_discard_refuses_the_undo() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "a.txt", b"one\n");
        write(&repo, "a.txt", b"one\ntwo\n");
        let path = repo.join("a.txt");
        let set = |m| std::fs::set_permissions(&path, std::fs::Permissions::from_mode(m)).unwrap();
        set(0o644);
        let sel = pick(&repo, "a.txt", false, false, &["+two"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        set(0o600);
        assert!(restore_discard(&repo, "a.txt", &backup).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"one\n");
        set(0o644);
        restore_discard(&repo, "a.txt", &backup).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn restore_files_ignore_the_umask_and_default_to_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        let mode_of = |name: &str, git_mode: &str, perms| {
            let path = repo.join(name);
            write_restore_file(&path, b"x", git_mode, perms).unwrap();
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777
        };
        assert_eq!(mode_of("a", "100644", Some(0o666)), 0o666);
        assert_eq!(mode_of("b", "100644", Some(0o400)), 0o400);
        assert_eq!(mode_of("c", "100644", None), 0o600);
        assert_eq!(mode_of("d", "100755", None), 0o700);
    }

    #[test]
    fn restore_refuses_a_record_with_impossible_permissions() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\n");
        let post = snapshot_worktree_file(&repo, "a.txt", true).unwrap();
        let backup = DiscardBackup {
            pre: FileSnapshot::Present {
                oid: "a".repeat(40),
                mode: "100644".into(),
                perms: Some(0o4755),
            },
            post,
            warning: None,
        };
        let err = restore_discard(&repo, "a.txt", &backup).unwrap_err();
        assert!(err.to_string().contains("invalid"), "{err}");
    }

    #[test]
    fn restore_refuses_paths_outside_the_repository() {
        let repo = scratch();
        let backup = DiscardBackup {
            pre: FileSnapshot::Absent,
            post: FileSnapshot::Absent,
            warning: None,
        };
        for bad in ["../x", "/etc/passwd", ".git/config", "a/../../x", ""] {
            assert!(restore_discard(&repo, bad, &backup).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_chmod_alongside_the_lines_is_left_out_both_ways() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "a.sh", b"one\n");
        write(&repo, "a.sh", b"one\ntwo\nthree\n");
        std::fs::set_permissions(repo.join("a.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let sel = pick(&repo, "a.sh", false, false, &["+two"]);
        stage_lines(&repo, "a.sh", &sel).unwrap();
        let entry = run_git(&repo, &["ls-files", "-s", "--", "a.sh"]).unwrap();
        assert!(entry.starts_with("100644"), "{entry}");
        let sel = pick(&repo, "a.sh", false, false, &["+three"]);
        discard_and_undo(&repo, "a.sh", &sel);
        let mode = std::fs::metadata(repo.join("a.sh")).unwrap().permissions().mode();
        assert_ne!(mode & 0o100, 0, "discard reverted the chmod");
    }

    #[test]
    fn crlf_bytes_are_kept_both_ways_without_autocrlf() {
        let repo = scratch();
        sh(&repo, &["config", "core.autocrlf", "false"]);
        committed(&repo, "c.txt", b"one\r\ntwo\r\n");
        write(&repo, "c.txt", b"one\r\ntwo\r\nthree\r\nfour\r\n");
        let sel = pick(&repo, "c.txt", false, false, &["+three\r"]);
        stage_lines(&repo, "c.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "c.txt"), b"one\r\ntwo\r\nthree\r\n");
        let sel = pick(&repo, "c.txt", true, false, &["+three\r"]);
        unstage_lines(&repo, "c.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "c.txt"), b"one\r\ntwo\r\n");
        let sel = pick(&repo, "c.txt", false, false, &["+four\r"]);
        let backup = discard_and_undo(&repo, "c.txt", &sel);
        assert_eq!(std::fs::read(repo.join("c.txt")).unwrap(), b"one\r\ntwo\r\nthree\r\n");
        restore_discard(&repo, "c.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("c.txt")).unwrap(), b"one\r\ntwo\r\nthree\r\nfour\r\n");
    }

    #[test]
    fn autocrlf_true_works_both_ways() {
        let repo = scratch();
        sh(&repo, &["config", "core.autocrlf", "true"]);
        committed(&repo, "c.txt", b"one\r\ntwo\r\n");
        // The index holds LF, the worktree CRLF.
        assert_eq!(index_bytes(&repo, "c.txt"), b"one\ntwo\n");
        write(&repo, "c.txt", b"one\r\ntwo\r\nthree\r\nfour\r\n");
        let sel = pick(&repo, "c.txt", false, false, &["+three"]);
        stage_lines(&repo, "c.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "c.txt"), b"one\ntwo\nthree\n");
        let sel = pick(&repo, "c.txt", true, false, &["+three"]);
        unstage_lines(&repo, "c.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "c.txt"), b"one\ntwo\n");
        let sel = pick(&repo, "c.txt", false, false, &["+four"]);
        let backup = discard_and_undo(&repo, "c.txt", &sel);
        assert_eq!(std::fs::read(repo.join("c.txt")).unwrap(), b"one\r\ntwo\r\nthree\r\n");
        restore_discard(&repo, "c.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("c.txt")).unwrap(), b"one\r\ntwo\r\nthree\r\nfour\r\n");
    }

    #[test]
    fn autocrlf_true_untracked_display_and_blob_agree() {
        let repo = scratch();
        sh(&repo, &["config", "core.autocrlf", "true"]);
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "u.txt", b"one\r\ntwo\r\n");
        // Display shows the file's own CRLF; the patch comes from the LF blob.
        let sel = pick(&repo, "u.txt", false, true, &["+two\r"]);
        stage_lines(&repo, "u.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "u.txt"), b"two\n");
    }

    #[test]
    fn intent_to_add_file_stages_and_discards_by_line() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "n.txt", b"one\ntwo\nthree\n");
        sh(&repo, &["add", "-N", "n.txt"]);
        let sel = pick(&repo, "n.txt", false, false, &["+one"]);
        stage_lines(&repo, "n.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "n.txt"), b"one\n");
        let sel = pick(&repo, "n.txt", false, false, &["+three"]);
        let backup = discard_and_undo(&repo, "n.txt", &sel);
        assert_eq!(std::fs::read(repo.join("n.txt")).unwrap(), b"one\ntwo\n");
        restore_discard(&repo, "n.txt", &backup).unwrap();
        assert_eq!(std::fs::read(repo.join("n.txt")).unwrap(), b"one\ntwo\nthree\n");
    }

    #[test]
    fn unstage_by_line_works_before_the_first_commit() {
        let repo = scratch();
        write(&repo, "n.txt", b"one\ntwo\n");
        sh(&repo, &["add", "n.txt"]);
        let sel = pick(&repo, "n.txt", true, false, &["+one"]);
        unstage_lines(&repo, "n.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "n.txt"), b"two\n");
    }

    #[test]
    fn staged_and_unstaged_edits_stay_apart() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo\n");
        write(&repo, "a.txt", b"one\ntwo\nthree\nfour\n");
        let sel = pick(&repo, "a.txt", false, false, &["+three"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        // The unstaged side is now only +four, and that is all a discard can reach.
        let sel = pick(&repo, "a.txt", false, false, &["+four"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo\nthree\n");
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\nthree\n");
        restore_discard(&repo, "a.txt", &backup).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\nthree\n");
    }

    #[test]
    fn newline_only_pair_is_atomic_in_both_directions() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\ntwo");
        write(&repo, "a.txt", b"one\ntwo\n");
        for half in ["-two", "+two"] {
            let sel = pick(&repo, "a.txt", false, false, &[half]);
            let err = stage_lines(&repo, "a.txt", &sel).unwrap_err().to_string();
            assert!(err.contains("Select both"), "{err}");
            assert!(prepare_discard_lines(&repo, "a.txt", &sel).is_err());
        }
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo");
        let sel = pick(&repo, "a.txt", false, false, &["-two", "+two"]);
        let backup = discard_and_undo(&repo, "a.txt", &sel);
        assert_eq!(std::fs::read(repo.join("a.txt")).unwrap(), b"one\ntwo");
        restore_discard(&repo, "a.txt", &backup).unwrap();

        let sel = pick(&repo, "a.txt", false, false, &["-two", "+two"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo\n");
        let sel = pick(&repo, "a.txt", true, false, &["-two"]);
        assert!(unstage_lines(&repo, "a.txt", &sel).is_err());
        let sel = pick(&repo, "a.txt", true, false, &["-two", "+two"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\ntwo");
    }

    #[test]
    fn nothing_is_glued_onto_a_line_without_a_newline() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\nfoo");
        write(&repo, "a.txt", b"one\nbar\n");
        // -foo would become context with its marker, and +bar would run into it.
        let sel = pick(&repo, "a.txt", false, false, &["+bar"]);
        let err = stage_lines(&repo, "a.txt", &sel).unwrap_err().to_string();
        assert!(err.contains("no newline"), "{err}");
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\nfoo");
        // The other half alone is legal: the line goes, nothing is added.
        let sel = pick(&repo, "a.txt", false, false, &["-foo"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\n");
    }

    #[test]
    fn an_added_last_line_without_newline_can_be_taken_alone() {
        let repo = scratch();
        committed(&repo, "a.txt", b"one\nfoo\n");
        write(&repo, "a.txt", b"one\nbar");
        let sel = pick(&repo, "a.txt", false, false, &["+bar"]);
        stage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\nfoo\nbar");
        let sel = pick(&repo, "a.txt", true, false, &["+bar"]);
        unstage_lines(&repo, "a.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "a.txt"), b"one\nfoo\n");
    }

    #[test]
    fn untracked_partial_stage_keeps_the_rest_out_of_the_index() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "u.txt", b"one\ntwo\nthree");
        let sel = pick(&repo, "u.txt", false, true, &["+one", "+three"]);
        assert!(get_working_diff(&repo, "u.txt", false, true, false).unwrap().hunks[0].lines[2].no_newline);
        stage_lines(&repo, "u.txt", &sel).unwrap();
        assert_eq!(index_bytes(&repo, "u.txt"), b"one\nthree");
        assert_eq!(std::fs::read(repo.join("u.txt")).unwrap(), b"one\ntwo\nthree");
    }

    #[cfg(unix)]
    #[test]
    fn untracked_stage_takes_the_mode_from_the_filesystem() {
        use std::os::unix::fs::PermissionsExt;
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "u.sh", b"one\ntwo\n");
        std::fs::set_permissions(repo.join("u.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let sel = pick(&repo, "u.sh", false, true, &["+one"]);
        stage_lines(&repo, "u.sh", &sel).unwrap();
        let entry = run_git(&repo, &["ls-files", "-s", "--", "u.sh"]).unwrap();
        assert!(entry.starts_with("100755"), "{entry}");
    }

    #[test]
    fn truncated_untracked_file_is_refused() {
        let repo = scratch();
        committed(&repo, "base.txt", b"x\n");
        write(&repo, "big.txt", numbered(UNTRACKED_DISPLAY_CAP + 1).as_bytes());
        let sel = pick(&repo, "big.txt", false, true, &["+line 1"]);
        let err = stage_lines(&repo, "big.txt", &sel).unwrap_err().to_string();
        assert!(err.contains("longer than"), "{err}");
        assert!(prepare_discard_lines(&repo, "big.txt", &sel).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_refused_tracked_and_untracked() {
        let repo = scratch();
        committed(&repo, "t.txt", b"x\n");
        std::os::unix::fs::symlink("t.txt", repo.join("u-link")).unwrap();
        let sel = vec![HunkLineSelection {
            hunk_index: 0,
            line_indices: vec![0],
            expected_lines: vec!["+t.txt".to_string()],
        }];
        let err = stage_lines(&repo, "u-link", &sel).unwrap_err().to_string();
        assert!(err.contains("Symlinks"), "{err}");

        sh(&repo, &["add", "u-link"]);
        sh(&repo, &["commit", "-m", "link"]);
        std::fs::remove_file(repo.join("u-link")).unwrap();
        std::os::unix::fs::symlink("other", repo.join("u-link")).unwrap();
        let sel = vec![HunkLineSelection {
            hunk_index: 0,
            line_indices: vec![0],
            expected_lines: vec!["-t.txt".to_string()],
        }];
        let err = stage_lines(&repo, "u-link", &sel).unwrap_err().to_string();
        assert!(err.contains("Symlinks"), "{err}");
        assert!(prepare_discard_lines(&repo, "u-link", &sel).is_err());
    }

    #[test]
    fn binary_conflicted_and_submodule_are_refused() {
        let repo = scratch();
        committed(&repo, "b.bin", b"a\0b\n");
        write(&repo, "b.bin", b"a\0c\n");
        let any = vec![HunkLineSelection {
            hunk_index: 0,
            line_indices: vec![0],
            expected_lines: vec!["+x".to_string()],
        }];
        assert!(stage_lines(&repo, "b.bin", &any).unwrap_err().to_string().contains("Binary"));
        sh(&repo, &["checkout", "--", "b.bin"]);

        // Submodule: a gitlink entry whose commit differs from the checkout.
        let sha = current_head_sha(&repo).unwrap();
        sh(&repo, &["update-index", "--add", "--cacheinfo", &format!("160000,{sha},sub")]);
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        assert!(unstage_lines(&repo, "sub", &any).unwrap_err().to_string().contains("Submodule"));
        sh(&repo, &["rm", "-q", "--cached", "sub"]);

        committed(&repo, "c.txt", b"base\n");
        sh(&repo, &["checkout", "-q", "-b", "other"]);
        committed(&repo, "c.txt", b"theirs\n");
        sh(&repo, &["checkout", "-q", "main"]);
        committed(&repo, "c.txt", b"ours\n");
        let merge = git_in(&repo)
            .args(["merge", "other"])
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .unwrap();
        assert!(!merge.status.success());
        assert!(stage_lines(&repo, "c.txt", &any).unwrap_err().to_string().contains("conflicts"));
        assert!(prepare_discard_lines(&repo, "c.txt", &any).is_err());
    }

    /// The rolling `-dev` prerelease moves its tag on every develop push.
    /// Without `--force` the second fetch fails on "would clobber existing
    /// tag" and the user sees a failed fetch for a repository that is fine.
    #[test]
    fn fetch_with_tags_follows_a_tag_the_remote_moved() {
        let origin = scratch();
        let first = commit_file(&origin, "a.txt", "A");
        sh(&origin, &["tag", "v1-dev"]);

        let clone = scratch();
        sh(&clone, &["remote", "add", "origin", origin.to_str().unwrap()]);
        fetch(&clone, Some("origin"), false, true, None, None, None, false).unwrap();
        sh(&clone, &["tag", "local-only", &first]);

        let second = commit_file(&origin, "b.txt", "B");
        sh(&origin, &["tag", "-f", "v1-dev"]);

        fetch(&clone, Some("origin"), false, true, None, None, None, false)
            .expect("a moved tag must not fail the fetch");
        let moved = run_git(&clone, &["rev-parse", "v1-dev^{commit}"]).unwrap();
        assert_eq!(moved.trim(), second);
        let kept = run_git(&clone, &["rev-parse", "local-only^{commit}"]).unwrap();
        assert_eq!(kept.trim(), first, "a tag the remote lacks is left alone");
    }

    /// The unit tests above parse a hand-written fixture, which only proves
    /// the parser matches what I *believe* git emits. This one runs real git,
    /// so the day porcelain v2 changes shape the suite says so.
    #[test]
    fn get_repo_status_matches_real_git_across_the_states_it_reports() {
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");

        let b = get_repo_status(&repo).unwrap();
        assert_eq!(b.current_branch.as_deref(), Some("main"));
        assert!(!b.detached_head);
        assert!(b.upstream.is_none());
        assert!(b.working_tree_clean, "a freshly committed tree is clean");

        // An untracked file counts: it is a change the user has not committed,
        // which is the question the sidebar dot is answering.
        std::fs::write(repo.join("scratch.txt"), "x").unwrap();
        assert!(!get_repo_status(&repo).unwrap().working_tree_clean);
        std::fs::remove_file(repo.join("scratch.txt")).unwrap();
        assert!(!!get_repo_status(&repo).unwrap().working_tree_clean);

        // A tracked edit counts too.
        std::fs::write(repo.join("a.txt"), "A-changed").unwrap();
        assert!(!get_repo_status(&repo).unwrap().working_tree_clean);
        sh(&repo, &["checkout", "--", "a.txt"]);

        // Ahead of an upstream, using a second clone as the remote so the
        // counts come from git rather than from a fixture.
        let origin = std::env::temp_dir().join(format!("gitsktop-origin-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&origin).unwrap();
        sh(&origin, &["init", "--bare", "-b", "main"]);
        sh(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        sh(&repo, &["push", "-u", "origin", "main"]);

        let b = get_repo_status(&repo).unwrap();
        assert_eq!(b.upstream.as_deref(), Some("origin/main"));
        assert_eq!((b.ahead, b.behind), (0, 0));

        commit_file(&repo, "c.txt", "C");
        let b = get_repo_status(&repo).unwrap();
        assert_eq!((b.ahead, b.behind), (1, 0), "one unpushed commit");

        // The background variant differs only in whether git may take
        // optional locks, so it must never report anything different. Two
        // functions that can disagree about whether a repository is dirty
        // would put one answer in the sidebar and another in the toolbar.
        let dirty_file = repo.join("agree.txt");
        std::fs::write(&dirty_file, "x").unwrap();
        let fg = get_repo_status(&repo).unwrap();
        let bg = get_repo_status_background(&repo).unwrap();
        assert_eq!(fg.current_branch, bg.current_branch);
        assert_eq!(fg.upstream, bg.upstream);
        assert_eq!((fg.ahead, fg.behind), (bg.ahead, bg.behind));
        assert_eq!(fg.working_tree_clean, bg.working_tree_clean);
        assert_eq!(fg.has_conflicts, bg.has_conflicts);
        assert!(!fg.working_tree_clean);
        std::fs::remove_file(&dirty_file).unwrap();

        // Detached HEAD reports as detached rather than as a branch.
        let head = current_head_sha(&repo).unwrap();
        sh(&repo, &["checkout", "--detach", &head]);
        let b = get_repo_status(&repo).unwrap();
        assert!(b.detached_head);
        assert!(b.current_branch.is_none());

        std::fs::remove_dir_all(&repo).ok();
        std::fs::remove_dir_all(&origin).ok();
    }

    /// A branch whose commits conflict with `main`, for the sequencer tests.
    ///
    /// `main` has A then a commit changing `f.txt` to "main-version".
    /// `topic` branches off A with `x.txt` (clean), then a commit changing
    /// `f.txt` to "topic-version" (conflicts), then `z.txt` (clean).
    /// Returns (repo, [clean, conflicting, clean]) in apply order.
    fn conflicting_picks() -> (std::path::PathBuf, Vec<String>) {
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");
        std::fs::write(repo.join("f.txt"), "base\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "add f"]);

        sh(&repo, &["checkout", "-b", "topic"]);
        let clean1 = commit_file(&repo, "x.txt", "X");
        std::fs::write(repo.join("f.txt"), "topic-version\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "topic edits f"]);
        let conflicting = current_head_sha(&repo).unwrap();
        let clean2 = commit_file(&repo, "z.txt", "Z");

        sh(&repo, &["checkout", "main"]);
        std::fs::write(repo.join("f.txt"), "main-version\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "main edits f"]);

        (repo, vec![clean1, conflicting, clean2])
    }

    /// The whole point of the change: a conflict part-way through a run is a
    /// pause, not a failure. Aborting discarded the commits that had already
    /// applied and reported the operation as failed — silently losing work
    /// the user could see a moment earlier.
    #[test]
    fn a_conflicting_cherry_pick_pauses_and_keeps_what_already_applied() {
        let (repo, picks) = conflicting_picks();
        let before = current_head_sha(&repo).unwrap();

        let outcome = cherry_pick_multi(&repo, &picks, None, None, None).unwrap();
        assert!(outcome.conflicted, "a conflict must pause, not fail");
        assert!(outcome.head.is_none());

        // The first pick landed and is still there.
        assert!(repo.join("x.txt").exists(), "the clean pick was thrown away");
        assert_ne!(
            current_head_sha(&repo).unwrap(),
            before,
            "HEAD did not advance — the run was rolled back"
        );

        // And git is genuinely paused, so the existing conflict UI takes over.
        assert!(sequencer_in_progress(&repo));
        let status = get_repo_status(&repo).unwrap();
        assert!(status.has_conflicts);
        assert!(
            matches!(
                status.operation.as_ref().map(|o| &o.kind),
                Some(OperationKind::CherryPick)
            ),
            "the conflict banner keys off this, so it must name the operation"
        );

        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn skip_drops_the_stuck_commit_and_finishes_the_rest() {
        // The case skip exists for: the middle pick cannot apply, but the one
        // after it can. Continue would be wrong and abort would lose the lot.
        let (repo, picks) = conflicting_picks();
        assert!(cherry_pick_multi(&repo, &picks, None, None, None)
            .unwrap()
            .conflicted);

        skip_operation(&repo, "cherry_pick").unwrap();

        assert!(!sequencer_in_progress(&repo), "still paused after the skip");
        assert!(repo.join("x.txt").exists(), "the first pick was lost");
        assert!(repo.join("z.txt").exists(), "the pick after the skip never ran");
        // The conflicting commit's content was not taken.
        let f = std::fs::read_to_string(repo.join("f.txt")).unwrap();
        assert!(f.contains("main-version"), "the skipped change was applied anyway");
        assert!(get_repo_status(&repo).unwrap().working_tree_clean);

        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn abort_after_a_pause_still_restores_everything() {
        // Pausing must not cost the user the ability to back out entirely.
        let (repo, picks) = conflicting_picks();
        let before = current_head_sha(&repo).unwrap();
        assert!(cherry_pick_multi(&repo, &picks, None, None, None)
            .unwrap()
            .conflicted);

        abort_operation(&repo, "cherry_pick").unwrap();
        assert_eq!(current_head_sha(&repo).unwrap(), before);
        assert!(!repo.join("x.txt").exists());
        assert!(!sequencer_in_progress(&repo));

        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn continue_after_resolving_finishes_the_run() {
        let (repo, picks) = conflicting_picks();
        assert!(cherry_pick_multi(&repo, &picks, None, None, None)
            .unwrap()
            .conflicted);

        // Resolve by taking the incoming side, the way the conflict UI does.
        std::fs::write(repo.join("f.txt"), "topic-version\n").unwrap();
        sh(&repo, &["add", "f.txt"]);
        continue_operation(&repo, "cherry_pick", Some(("T", "t@example.com")), None).unwrap();

        assert!(!sequencer_in_progress(&repo));
        assert!(repo.join("x.txt").exists());
        assert!(repo.join("z.txt").exists(), "the last pick never ran");
        assert!(get_repo_status(&repo).unwrap().working_tree_clean);

        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn a_reorder_that_conflicts_pauses_rather_than_rolling_back() {
        // Reorder goes through `rebase -i`, so it has its own state directory
        // and its own probe. Same contract.
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");
        std::fs::write(repo.join("f.txt"), "one\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "f one"]);
        let first = current_head_sha(&repo).unwrap();
        std::fs::write(repo.join("f.txt"), "two\n").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "f two"]);
        let second = current_head_sha(&repo).unwrap();

        // Swapping two commits that edit the same line cannot apply cleanly.
        let outcome = reorder_commits(
            &repo,
            &[first.clone(), second.clone()],
            &[second, first],
            None,
            None,
            None,
        )
        .unwrap();
        assert!(outcome.conflicted);
        assert!(rebase_in_progress(&repo));

        abort_operation(&repo, "rebase").unwrap();
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn skip_refuses_a_merge_with_a_reason_rather_than_running_it() {
        // A merge is one commit, so skipping it *is* aborting it. Offering
        // both would be a lie about what the button does.
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");
        let err = skip_operation(&repo, "merge").unwrap_err().to_string();
        assert!(err.contains("Abort it instead"), "unhelpful: {err}");
        assert!(skip_operation(&repo, "nonsense").is_err());
        std::fs::remove_dir_all(&repo).ok();
    }

    fn entry(sha: &str, action: TodoAction, message: Option<&str>) -> TodoEntry {
        TodoEntry {
            sha: sha.to_string(),
            action,
            message: message.map(str::to_string),
        }
    }

    /// `a`, `b`, `c`, `d` on main, oldest first.
    fn four_commits() -> (std::path::PathBuf, Vec<String>) {
        let repo = scratch();
        let mut shas = Vec::new();
        for n in ["a", "b", "c", "d"] {
            shas.push(commit_file(&repo, &format!("{n}.txt"), n));
        }
        (repo, shas)
    }

    fn subjects(repo: &Path) -> Vec<String> {
        run_git(repo, &["log", "--format=%s"])
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn reword_changes_the_message_and_nothing_else() {
        let (repo, shas) = four_commits();
        let tree_before = run_git(&repo, &["rev-parse", "HEAD^{tree}"]).unwrap();
        let author_before =
            run_git(&repo, &["log", "-1", "--format=%an <%ae>", &shas[1]]).unwrap();

        let out = rebase_todo(
            &repo,
            &[entry(&shas[1], TodoAction::Reword, Some("b, explained\n\nthe why"))],
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap();
        assert!(!out.conflicted);

        assert_eq!(subjects(&repo), vec!["d", "c", "b, explained", "a"]);
        // b is HEAD~2 after the rebase (d, c, b, a), not HEAD~1 — asserting on
        // the wrong one passes vacuously, since every commit here shares an
        // author and an empty body.
        let body = run_git(&repo, &["log", "--format=%b", "-1", "HEAD~2"]).unwrap();
        assert!(
            body.contains("the why"),
            "the body was lost — this is the newline a todo line cannot carry, \
             and the whole reason messages go through a file: {body:?}"
        );
        // Rewriting a message must not touch the tree or the author.
        assert_eq!(run_git(&repo, &["rev-parse", "HEAD^{tree}"]).unwrap(), tree_before);
        let author_after =
            run_git(&repo, &["log", "-1", "--format=%an <%ae>", "HEAD~2"]).unwrap();
        assert_eq!(author_after, author_before, "reword reset the author");

        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn fixup_melds_and_drops_its_message_squash_melds_and_sets_one() {
        let (repo, shas) = four_commits();
        rebase_todo(&repo, &[entry(&shas[1], TodoAction::Fixup, None)], None, None, None)
            .unwrap();
        // b folded into a; b's message is gone.
        assert_eq!(subjects(&repo), vec!["d", "c", "a"]);
        assert!(repo.join("b.txt").exists(), "fixup lost the content");

        let (repo2, shas2) = four_commits();
        rebase_todo(
            &repo2,
            &[entry(&shas2[1], TodoAction::Squash, Some("a and b together"))],
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(subjects(&repo2), vec!["d", "c", "a and b together"]);
        assert!(repo2.join("b.txt").exists());

        std::fs::remove_dir_all(&repo).ok();
        std::fs::remove_dir_all(&repo2).ok();
    }

    #[test]
    fn drop_removes_the_commit_and_its_changes() {
        let (repo, shas) = four_commits();
        rebase_todo(&repo, &[entry(&shas[1], TodoAction::Drop, None)], None, None, None)
            .unwrap();
        assert_eq!(subjects(&repo), vec!["d", "c", "a"]);
        assert!(!repo.join("b.txt").exists(), "drop kept the file");
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn edit_pauses_the_rebase_and_continue_finishes_it() {
        // `edit` is the action with no equivalent anywhere else: it stops so
        // the user can change the tree. It reuses the conflict-pause path, so
        // the existing banner drives it with no new UI.
        let (repo, shas) = four_commits();
        let out = rebase_todo(&repo, &[entry(&shas[1], TodoAction::Edit, None)], None, None, None)
            .unwrap();
        assert!(out.conflicted, "edit must report as paused");
        assert!(rebase_in_progress(&repo));
        // Stopped *after* applying b, which is what makes amending possible.
        assert_eq!(run_git(&repo, &["log", "-1", "--format=%s"]).unwrap().trim(), "b");

        // Amend the way the commit UI would, then continue.
        std::fs::write(repo.join("extra.txt"), "E").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "--amend", "--no-edit"]);
        continue_operation(&repo, "rebase", Some(("T", "t@example.com")), None).unwrap();

        assert!(!rebase_in_progress(&repo));
        assert_eq!(subjects(&repo), vec!["d", "c", "b", "a"]);
        assert!(repo.join("extra.txt").exists(), "the amendment was lost");
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn a_mixed_todo_applies_every_action_in_one_pass() {
        let (repo, shas) = four_commits();
        let out = rebase_todo(
            &repo,
            &[
                entry(&shas[1], TodoAction::Reword, Some("b renamed")),
                entry(&shas[2], TodoAction::Fixup, None),
                entry(&shas[3], TodoAction::Drop, None),
            ],
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!out.conflicted);
        // c folded into the reworded b; d is gone.
        assert_eq!(subjects(&repo), vec!["b renamed", "a"]);
        assert!(repo.join("c.txt").exists());
        assert!(!repo.join("d.txt").exists());
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn commits_above_the_selection_are_picked_unchanged() {
        // Only the oldest entry sets the range; everything above it that is
        // not mentioned rides along untouched, the same convention squash and
        // reorder use.
        let (repo, shas) = four_commits();
        rebase_todo(
            &repo,
            &[entry(&shas[0], TodoAction::Reword, Some("a renamed"))],
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(subjects(&repo), vec!["d", "c", "b", "a renamed"]);
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn the_root_commit_can_be_rewritten_too() {
        // `<sha>^..HEAD` cannot name the first commit's parent, so a plain
        // range refuses it. Rewording or dropping the very first commit of a
        // repository is a real thing to want, and git has `--root` for it.
        let (repo, shas) = four_commits();
        rebase_todo(
            &repo,
            &[entry(&shas[0], TodoAction::Reword, Some("a, the beginning"))],
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(subjects(&repo), vec!["d", "c", "b", "a, the beginning"]);
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn melding_the_oldest_selected_commit_reaches_the_one_before_it() {
        // Selecting only `b` and asking to fix it up means "meld b into a".
        // The base has to move one further back so `a` is in the todo as a
        // pick — otherwise git is handed a fixup on the first line, which it
        // refuses with a famously unhelpful message.
        let (repo, shas) = four_commits();
        rebase_todo(&repo, &[entry(&shas[1], TodoAction::Fixup, None)], None, None, None)
            .unwrap();
        assert_eq!(subjects(&repo), vec!["d", "c", "a"]);
        assert!(repo.join("b.txt").exists());
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn the_guards_refuse_with_a_reason_and_leave_history_alone() {
        let (repo, shas) = four_commits();
        let before = current_head_sha(&repo).unwrap();

        // The root commit has nothing above it to meld into.
        let err = rebase_todo(
            &repo,
            &[entry(&shas[0], TodoAction::Squash, Some("x"))],
            None, None, None,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("nothing above it to meld into"), "{err}");

        // A reword with no message would silently produce an empty one.
        let err = rebase_todo(&repo, &[entry(&shas[1], TodoAction::Reword, None)], None, None, None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("Reword needs a message"), "{err}");
        let err = rebase_todo(
            &repo,
            &[entry(&shas[1], TodoAction::Squash, Some("   "))],
            None, None, None,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("Squash needs a message"), "{err}");

        // Dropping the lot is `reset --hard`, not a rebase.
        let all: Vec<TodoEntry> = shas
            .iter()
            .map(|s| entry(s, TodoAction::Drop, None))
            .collect();
        let err = rebase_todo(&repo, &all, None, None, None).unwrap_err().to_string();
        assert!(err.contains("drop every commit"), "{err}");

        // A sha from somewhere else entirely.
        let stranger = {
            let other = scratch();
            let s = commit_file(&other, "z.txt", "Z");
            std::fs::remove_dir_all(&other).ok();
            s
        };
        let err = rebase_todo(
            &repo,
            &[
                entry(&shas[1], TodoAction::Pick, None),
                entry(&stranger, TodoAction::Drop, None),
            ],
            None, None, None,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("not in the range"), "{err}");

        assert!(rebase_todo(&repo, &[], None, None, None).is_err());

        // Every refusal happened before git touched anything.
        assert_eq!(current_head_sha(&repo).unwrap(), before);
        assert!(!rebase_in_progress(&repo));
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn squash_returns_the_squashed_commit_sha() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let b = commit_file(&repo, "b.txt", "B");
        let c = commit_file(&repo, "c.txt", "C");
        let _d = commit_file(&repo, "d.txt", "D");
        // Squash B+C with D above the group — the squashed commit must be
        // HEAD~1 (D is replayed on top), named by the returned sha.
        let squashed = squash_commits(
            &repo,
            &[b, c],
            "B+C",
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap();
        let squashed = applied(squashed);
        let subj = run_git(&repo, &["log", "-1", "--format=%s", &squashed]).unwrap();
        assert_eq!(subj.trim(), "B+C");
        let head_minus1 = run_git(&repo, &["rev-parse", "HEAD~1"]).unwrap();
        assert_eq!(squashed, head_minus1.trim());
        // 3 commits remain: A, B+C, D.
        let count = run_git(&repo, &["rev-list", "--count", "HEAD"]).unwrap();
        assert_eq!(count.trim(), "3");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn squash_of_topmost_commits_returns_head() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let b = commit_file(&repo, "b.txt", "B");
        let c = commit_file(&repo, "c.txt", "C");
        let squashed = squash_commits(
            &repo,
            &[b, c],
            "B+C",
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap();
        assert_eq!(applied(squashed), current_head_sha(&repo).unwrap());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn reorder_returns_new_tip() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let b = commit_file(&repo, "b.txt", "B");
        let c = commit_file(&repo, "c.txt", "C");
        let tip = reorder_commits(
            &repo,
            &[b.clone(), c.clone()],
            &[c, b],
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap();
        assert_eq!(applied(tip), current_head_sha(&repo).unwrap());
        // New order oldest→newest is A, C, B — the tip subject must be B.
        let subj = run_git(&repo, &["log", "-1", "--format=%s"]).unwrap();
        assert_eq!(subj.trim(), "B");
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A: main, F: feat branch, B: main, M: merge feat, D: main.
    /// Returns (b, d) — a selection whose rewrite range spans the merge.
    fn scratch_with_merge() -> (std::path::PathBuf, String, String) {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["checkout", "-b", "feat"]);
        let _f = commit_file(&repo, "f.txt", "F");
        sh(&repo, &["checkout", "main"]);
        let b = commit_file(&repo, "b.txt", "B");
        sh(&repo, &["merge", "--no-ff", "-m", "M", "feat"]);
        let d = commit_file(&repo, "d.txt", "D");
        (repo, b, d)
    }

    #[test]
    fn squash_refuses_when_range_contains_a_merge() {
        let (repo, b, d) = scratch_with_merge();
        let tip_before = current_head_sha(&repo).unwrap();
        let err = squash_commits(
            &repo,
            &[b, d],
            "B+D",
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("merge"),
            "unexpected error: {}",
            err
        );
        // Refused before touching history — tip and merge both intact.
        assert_eq!(tip_before, current_head_sha(&repo).unwrap());
        let merges = run_git(&repo, &["rev-list", "--merges", "HEAD"]).unwrap();
        assert_eq!(merges.trim().lines().count(), 1);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn reorder_refuses_when_range_contains_a_merge() {
        let (repo, b, d) = scratch_with_merge();
        let tip_before = current_head_sha(&repo).unwrap();
        let err = reorder_commits(
            &repo,
            &[b.clone(), d.clone()],
            &[d, b],
            Some("T"),
            Some("t@example.com"),
            None,
        )
        .unwrap_err();
        assert!(
            err.to_string().contains("merge"),
            "unexpected error: {}",
            err
        );
        assert_eq!(tip_before, current_head_sha(&repo).unwrap());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn revert_of_a_merge_commit_uses_mainline_one() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["checkout", "-b", "feat"]);
        let _f = commit_file(&repo, "f.txt", "F");
        sh(&repo, &["checkout", "main"]);
        sh(&repo, &["merge", "--no-ff", "-m", "M", "feat"]);
        let merge_sha = current_head_sha(&repo).unwrap();
        revert_create_commit(&repo, &merge_sha, Some("T"), Some("t@example.com")).unwrap();
        // Reverting against mainline 1 undoes the feat side: f.txt is gone.
        assert!(!repo.join("f.txt").exists());
        assert!(repo.join("a.txt").exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn revert_of_a_plain_commit_still_works() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let b = commit_file(&repo, "b.txt", "B");
        revert_create_commit(&repo, &b, Some("T"), Some("t@example.com")).unwrap();
        assert!(!repo.join("b.txt").exists());
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// 40 numbered lines — edits at lines 3 and 35 land in separate hunks.
    fn forty_lines() -> String {
        (1..=40).map(|i| format!("line {}\n", i)).collect()
    }

    #[test]
    fn unstage_hunk_of_a_staged_rename_keeps_the_rename() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        sh(&repo, &["mv", "a.txt", "b.txt"]);
        let edited = forty_lines()
            .replace("line 3\n", "line 3 EDITED\n")
            .replace("line 35\n", "line 35 EDITED\n");
        std::fs::write(repo.join("b.txt"), edited).unwrap();
        sh(&repo, &["add", "b.txt"]);

        unstage_hunks(&repo, "b.txt", &[0]).unwrap();

        // The rename pair must survive in the index; only hunk 0's content
        // reverts. (Before the fix this removed b.txt from the index
        // entirely: `D a.txt` + `?? b.txt`.)
        let status = run_git(&repo, &["status", "--porcelain"]).unwrap();
        assert!(
            status.contains("a.txt -> b.txt"),
            "staged rename lost: {}",
            status
        );
        let staged = run_git(&repo, &["show", ":b.txt"]).unwrap();
        assert!(!staged.contains("line 3 EDITED"), "hunk 0 not unstaged");
        assert!(staged.contains("line 35 EDITED"), "hunk 1 wrongly unstaged");
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// After a PR is merged and the remote branch deleted, git keeps
    /// reporting the configured upstream — only `%(upstream:track)` says
    /// `[gone]`. Without it the branch still looks published.
    #[test]
    fn list_branches_reports_a_gone_upstream() {
        // A bare origin — built directly rather than via scratch(), which
        // already inits a non-bare repo.
        let origin = std::env::temp_dir().join(format!("gitsktop-origin-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&origin).unwrap();
        sh(&origin, &["init", "-q", "--bare", "-b", "main"]);
        let repo = scratch();
        let _c = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        sh(&repo, &["push", "-q", "-u", "origin", "main"]);
        sh(&repo, &["switch", "-q", "-c", "feature"]);
        let _d = commit_file(&repo, "b.txt", "B");
        sh(&repo, &["push", "-q", "-u", "origin", "feature"]);

        let before = list_branches(&repo).unwrap();
        let f = before
            .iter()
            .find(|b| b.name == "feature" && !b.is_remote)
            .expect("feature branch");
        assert_eq!(f.upstream.as_deref(), Some("origin/feature"));
        assert!(!f.upstream_gone, "upstream is alive at this point");

        // Someone merges the PR and deletes the branch server-side.
        sh(&repo, &["push", "-q", "origin", "--delete", "feature"]);
        sh(&repo, &["fetch", "-q", "--prune", "origin"]);

        let after = list_branches(&repo).unwrap();
        let f = after
            .iter()
            .find(|b| b.name == "feature" && !b.is_remote)
            .expect("feature branch");
        assert!(f.upstream_gone, "deleted upstream not reported as gone");
        // The configured name is deliberately kept — the delete-branch flow
        // wants to be able to name it.
        assert_eq!(f.upstream.as_deref(), Some("origin/feature"));

        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&origin);
    }

    /// The whole point of addressing stashes by sha: pushing another stash
    /// renumbers the list, so an index captured earlier now names a
    /// different entry.
    #[test]
    fn stash_ops_follow_the_sha_when_the_list_renumbers() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");

        std::fs::write(repo.join("a.txt"), "first change").unwrap();
        let first = stash_push(&repo, Some("first"), true, &[], &[])
            .unwrap()
            .expect("first stash created");

        // A second stash pushes the first one down to stash@{1}.
        std::fs::write(repo.join("a.txt"), "second change").unwrap();
        let second = stash_push(&repo, Some("second"), true, &[], &[])
            .unwrap()
            .expect("second stash created");
        assert_ne!(first, second);

        let list = stash_list(&repo).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].sha, second, "newest stash is stash@{{0}}");
        assert_eq!(list[1].sha, first);

        // Drop the OLDER one by sha. Index-addressed code holding `0` from
        // before the second push would have dropped the newer one.
        stash_drop(&repo, &first).unwrap();
        let list = stash_list(&repo).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].sha, second, "the wrong stash was dropped");

        // A stash that no longer exists fails loudly instead of hitting its
        // neighbour.
        assert!(stash_drop(&repo, &first).is_err());

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Rename is store-then-drop, which is easy to get wrong in ways that
    /// either lose the stash or drop the wrong entry.
    #[test]
    fn stash_rename_keeps_the_contents_and_drops_the_old_entry() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");

        std::fs::write(repo.join("a.txt"), "older").unwrap();
        let older = stash_push(&repo, Some("older"), true, &[], &[])
            .unwrap()
            .unwrap();
        std::fs::write(repo.join("a.txt"), "newer").unwrap();
        let _newer = stash_push(&repo, Some("newer"), true, &[], &[])
            .unwrap()
            .unwrap();
        assert_eq!(stash_list(&repo).unwrap().len(), 2);

        // Rename the OLDER entry, i.e. not the one at stash@{0}.
        stash_rename(&repo, &older, "renamed").unwrap();

        let list = stash_list(&repo).unwrap();
        assert_eq!(list.len(), 2, "rename must not add or lose an entry");
        // Same commit, new message, moved to the top (store pushes to front).
        assert_eq!(list[0].sha, older);
        assert!(
            list[0].message.contains("renamed"),
            "message not updated: {}",
            list[0].message
        );
        assert!(
            !list[1].message.contains("renamed"),
            "wrong entry renamed: {}",
            list[1].message
        );

        // The contents still restore.
        stash_pop(&repo, &older).unwrap();
        assert_eq!(
            std::fs::read_to_string(repo.join("a.txt")).unwrap(),
            "older"
        );

        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn checkout_info_groups_a_worktree_with_its_main_checkout() {
        // The basis for nesting worktrees under their parent in the sidebar:
        // two rows are the same repository when their common dir matches.
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");
        let wt = repo.join("review");
        add_worktree(&repo, &wt, Some("review"), None).unwrap();

        let main = checkout_info(&repo).unwrap();
        let linked = checkout_info(&wt).unwrap();
        assert_eq!(
            main.common_dir, linked.common_dir,
            "a worktree and its parent must share a common dir"
        );
        assert!(!main.linked, "the main checkout is not a linked worktree");
        assert!(linked.linked);

        // An unrelated repository must not join the group.
        let other = scratch();
        commit_file(&other, "b.txt", "B");
        assert_ne!(checkout_info(&other).unwrap().common_dir, main.common_dir);

        // A path that is not a repository at all has no answer, rather than a
        // wrong one that would nest it under something.
        let plain = std::env::temp_dir().join(format!("gitsktop-plain-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&plain).unwrap();
        assert!(checkout_info(&plain).is_none());

        std::fs::remove_dir_all(&plain).ok();
        std::fs::remove_dir_all(&other).ok();
        std::fs::remove_dir_all(&repo).ok();
    }

    #[test]
    fn worktrees_are_listed_added_and_removed() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");

        // Just the main checkout to begin with.
        let list = list_worktrees(&repo).unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].is_main);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert!(!list[0].is_detached && !list[0].is_locked);

        let wt = repo.join("wt-review");
        add_worktree(&repo, &wt, Some("review"), None).unwrap();

        let list = list_worktrees(&repo).unwrap();
        assert_eq!(list.len(), 2);
        assert!(list[0].is_main, "main checkout must come first");
        let linked = &list[1];
        assert!(!linked.is_main);
        assert_eq!(linked.branch.as_deref(), Some("review"));
        assert!(!linked.head.is_empty());
        // The new checkout really is a linked worktree.
        assert!(is_linked_worktree(&wt));

        // git refuses to check the same branch out twice, so the UI needs to
        // know where it already is.
        let where_ = branch_checked_out_elsewhere(&repo, "review").unwrap();
        assert!(where_.is_some(), "should report the linked worktree");
        assert!(branch_checked_out_elsewhere(&repo, "main").unwrap().is_none());

        remove_worktree(&repo, &wt, false).unwrap();
        assert_eq!(list_worktrees(&repo).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// git emits the path verbatim under `-z`, so a directory name ending
    /// in a space has to survive the parse — trimming it produced a path
    /// that does not exist.
    #[test]
    fn worktree_path_with_a_trailing_space_is_not_trimmed() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let wt = repo.join("trailing space ");
        add_worktree(&repo, &wt, Some("spacey"), None).unwrap();

        let list = list_worktrees(&repo).unwrap();
        let found = list.iter().find(|w| !w.is_main).unwrap();
        assert!(
            found.path.to_string_lossy().ends_with("trailing space "),
            "trailing space was trimmed off: {:?}",
            found.path
        );
        // And the parsed path is one git will accept back.
        remove_worktree(&repo, &found.path, false).unwrap();
        assert_eq!(list_worktrees(&repo).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A dirty worktree must not be removable by accident — that refusal is
    /// the guard rail, so the non-force path has to keep it.
    #[test]
    fn removing_a_dirty_worktree_needs_force() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let wt = repo.join("wt-dirty");
        add_worktree(&repo, &wt, Some("dirty"), None).unwrap();
        std::fs::write(wt.join("a.txt"), "uncommitted work").unwrap();

        assert!(
            remove_worktree(&repo, &wt, false).is_err(),
            "a dirty worktree should refuse to be removed"
        );
        assert_eq!(list_worktrees(&repo).unwrap().len(), 2, "still there");

        remove_worktree(&repo, &wt, true).unwrap();
        assert_eq!(list_worktrees(&repo).unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Paths with a space are the everyday case that the non-`-z` porcelain
    /// handles fine and a newline is the one that breaks it; `-z` covers both.
    #[test]
    fn worktree_paths_with_spaces_round_trip() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let wt = repo.join("a worktree with spaces");
        add_worktree(&repo, &wt, Some("spaced"), None).unwrap();

        let list = list_worktrees(&repo).unwrap();
        assert_eq!(list.len(), 2);
        let found = list.iter().find(|w| !w.is_main).unwrap();
        assert!(
            found.path.to_string_lossy().ends_with("a worktree with spaces"),
            "path was mangled: {:?}",
            found.path
        );
        assert_eq!(found.branch.as_deref(), Some("spaced"));

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Whole-history search is the point: the in-memory filter only ever
    /// saw the loaded page, so a match older than it read as "No matches."
    #[test]
    fn search_finds_matches_older_than_any_loaded_page() {
        let repo = scratch();
        let old = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["commit", "-q", "--amend", "-m", "needle in the subject"]);
        let old = current_head_sha(&repo).unwrap_or(old);
        // Bury it under enough commits that no first page would reach it.
        for i in 0..60 {
            commit_file(&repo, &format!("f{i}.txt"), &format!("filler {i}"));
        }

        // The default page really is too small to see it.
        let page = list_commits(&repo, "HEAD", 50).unwrap();
        assert!(!page.iter().any(|c| c.sha == old), "fixture is wrong");

        let found = search_commits(&repo, "HEAD", "needle", false, 50, 0).unwrap();
        assert_eq!(found.total, 1, "expected exactly one match");
        assert_eq!(found.commits[0].sha, old);
        assert!(!found.truncated);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// The body is what the in-memory filter could never see, and it is
    /// where this project's commit convention puts the reasoning.
    #[test]
    fn search_matches_the_body_author_and_short_sha() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), "A").unwrap();
        sh(&repo, &["add", "."]);
        sh(
            &repo,
            &["commit", "-q", "-m", "plain subject", "-m", "because the lease raced"],
        );
        let sha = current_head_sha(&repo).unwrap();

        let by_body = search_commits(&repo, "HEAD", "lease raced", false, 50, 0).unwrap();
        assert_eq!(by_body.total, 1, "body text should match");
        assert_eq!(by_body.commits[0].sha, sha);

        let by_author = search_commits(&repo, "HEAD", "t@example.com", false, 50, 0).unwrap();
        assert!(by_author.total >= 1, "author email should match");

        let by_sha = search_commits(&repo, "HEAD", &sha[..8], false, 50, 0).unwrap();
        assert_eq!(by_sha.total, 1, "short sha should resolve");
        assert_eq!(by_sha.commits[0].sha, sha);

        let none = search_commits(&repo, "HEAD", "zzz-not-present", false, 50, 0).unwrap();
        assert_eq!(none.total, 0);
        assert!(none.commits.is_empty());

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A query with regex metacharacters must mean what the user typed —
    /// `--fixed-strings` is what guarantees that, and a tag name is a
    /// separate predicate from the message.
    #[test]
    fn search_is_literal_and_finds_tags_and_dedupes() {
        let repo = scratch();
        let a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["tag", "v9.9.9-special", &a]);
        std::fs::write(repo.join("b.txt"), "B").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-q", "-m", "uses a.b glob and (parens)"]);
        let b = current_head_sha(&repo).unwrap();

        // `a.b` as a regex would match "a-b" too; as a literal it must not.
        let lit = search_commits(&repo, "HEAD", "a.b", false, 50, 0).unwrap();
        assert_eq!(lit.total, 1);
        assert_eq!(lit.commits[0].sha, b);

        let by_tag = search_commits(&repo, "HEAD", "special", false, 50, 0).unwrap();
        assert_eq!(by_tag.total, 1, "tag name should match");
        assert_eq!(by_tag.commits[0].sha, a);

        // A commit matching two predicates at once appears once.
        sh(&repo, &["tag", "mentions-parens", &b]);
        let both = search_commits(&repo, "HEAD", "parens", false, 50, 0).unwrap();
        assert_eq!(both.total, 1, "union must dedupe: {:?}", both.commits.len());

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// The ref predicate's three real-world traps, each of which silently
    /// returned nothing before: an annotated tag (whose `%(*objectname)`
    /// and `%(objectname)` differ, and concatenated made the hydration call
    /// fatal — taking every other ref down with it), a ref name containing
    /// a slash (for-each-ref globs do not let `*` cross one), and a query
    /// in the wrong case.
    #[test]
    fn search_finds_annotated_tags_slashed_refs_and_ignores_case() {
        let repo = scratch();
        let a = commit_file(&repo, "a.txt", "A");
        // Annotated, not lightweight — the shape release tags actually use.
        sh(&repo, &["tag", "-a", "v2.0.0", "-m", "release two", &a]);

        let b = commit_file(&repo, "b.txt", "B");
        sh(&repo, &["branch", "feature/login-form", &b]);

        let by_tag = search_commits(&repo, "HEAD", "v2.0.0", false, 50, 0).unwrap();
        assert_eq!(by_tag.total, 1, "annotated tag should resolve to its commit");
        assert_eq!(by_tag.commits[0].sha, a);

        // A slashed branch found by its trailing segment.
        let by_leaf = search_commits(&repo, "HEAD", "login-form", false, 50, 0).unwrap();
        assert_eq!(by_leaf.total, 1, "slashed ref should match on a substring");
        assert_eq!(by_leaf.commits[0].sha, b);

        // Case-insensitive, like every other predicate.
        let upper = search_commits(&repo, "HEAD", "LOGIN-FORM", false, 50, 0).unwrap();
        assert_eq!(upper.total, 1, "ref matching should ignore case");

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A query that is a valid regex but not a literal must not widen the
    /// author match, and one that is an INVALID regex must not silently
    /// take the whole author predicate down.
    #[test]
    fn author_search_is_literal_and_survives_regex_metacharacters() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");

        // `t.example` as a regex would match "t@example.com".
        let as_regex = search_commits(&repo, "HEAD", "t.example", false, 50, 0).unwrap();
        assert_eq!(as_regex.total, 0, "author query must be literal");

        // The literal address still matches.
        let literal = search_commits(&repo, "HEAD", "t@example.com", false, 50, 0).unwrap();
        assert_eq!(literal.total, 1);

        // An unbalanced bracket is a fatal regex; as a literal it is just a
        // query that matches nothing, and must not error.
        let broken = search_commits(&repo, "HEAD", "[unclosed", false, 50, 0).unwrap();
        assert_eq!(broken.total, 0);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Results must come back in the same order the history list uses, which
    /// is committer date — not author date, which a rebase leaves behind.
    #[test]
    fn search_orders_by_committer_date_like_the_history_list() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "shared A");
        let _b = commit_file(&repo, "b.txt", "shared B");
        let _c = commit_file(&repo, "c.txt", "shared C");

        let found = search_commits(&repo, "HEAD", "shared", false, 50, 0).unwrap();
        assert_eq!(found.total, 3);
        let listed = list_commits(&repo, "HEAD", 50).unwrap();
        let listed_order: Vec<&str> =
            listed.iter().map(|c| c.sha.as_str()).collect();
        let found_order: Vec<&str> =
            found.commits.iter().map(|c| c.sha.as_str()).collect();
        assert_eq!(
            found_order, listed_order,
            "search order must match the history list"
        );

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Paging over the result set, and the opt-in pickaxe.
    #[test]
    fn search_pages_results_and_can_search_file_contents() {
        let repo = scratch();
        // The token goes in the file CONTENT only; the commit messages never
        // mention it, so the message predicate cannot see these at all and
        // only the pickaxe can. (`commit_file` reuses its argument as both
        // content and message, which is why this writes them by hand.)
        for i in 0..5 {
            std::fs::write(repo.join(format!("f{i}.txt")), "shared-token here").unwrap();
            sh(&repo, &["add", "."]);
            sh(&repo, &["commit", "-q", "-m", &format!("add file number {i}")]);
        }
        let by_message = search_commits(&repo, "HEAD", "shared-token", false, 50, 0).unwrap();
        assert_eq!(by_message.total, 0, "content is not message text");

        let by_content = search_commits(&repo, "HEAD", "shared-token", true, 50, 0).unwrap();
        assert_eq!(by_content.total, 5, "pickaxe should find all five");

        let p1 = search_commits(&repo, "HEAD", "shared-token", true, 2, 0).unwrap();
        let p2 = search_commits(&repo, "HEAD", "shared-token", true, 2, 2).unwrap();
        assert_eq!(p1.commits.len(), 2);
        assert_eq!(p2.commits.len(), 2);
        assert_eq!(p1.total, 5);
        assert_ne!(p1.commits[0].sha, p2.commits[0].sha, "pages must differ");

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Parent shas are what a graph renderer walks, and what lets the UI
    /// spot a merge without another shell-out. The field position matters:
    /// only `%b` may contain newlines, so everything fixed-shape precedes it.
    #[test]
    fn list_commits_reports_parents_for_roots_merges_and_ordinary_commits() {
        let repo = scratch();
        let root = commit_file(&repo, "a.txt", "A");
        let second = commit_file(&repo, "b.txt", "B");
        sh(&repo, &["switch", "-q", "-c", "feat", &root]);
        let side = commit_file(&repo, "c.txt", "C");
        sh(&repo, &["switch", "-q", "main"]);
        sh(&repo, &["merge", "--no-ff", "-q", "-m", "merge feat", "feat"]);

        let commits = list_commits(&repo, "HEAD", 50).unwrap();
        let by_sha = |s: &str| {
            commits
                .iter()
                .find(|c| c.sha == s)
                .unwrap_or_else(|| panic!("commit {s} missing"))
                .clone()
        };

        assert!(by_sha(&root).parents.is_empty(), "root has no parents");
        assert_eq!(by_sha(&second).parents, vec![root.clone()]);

        let merge = commits.first().expect("merge is HEAD");
        assert_eq!(merge.parents.len(), 2, "merge has two parents");
        assert_eq!(merge.parents[0], second, "first parent is the branch we were on");
        assert_eq!(merge.parents[1], side);

        // The body still parses correctly with the new field ahead of it.
        assert!(merge.message.contains("merge feat"));

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// A multi-line body must not be shredded by the added field.
    #[test]
    fn list_commits_keeps_multiline_bodies_intact() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        std::fs::write(repo.join("b.txt"), "B").unwrap();
        sh(&repo, &["add", "."]);
        sh(
            &repo,
            &["commit", "-q", "-m", "subject line", "-m", "first para\n\nsecond para"],
        );

        let commits = list_commits(&repo, "HEAD", 10).unwrap();
        let top = &commits[0];
        assert_eq!(top.message, "subject line");
        assert!(top.body.contains("first para"), "body: {:?}", top.body);
        assert!(top.body.contains("second para"), "body: {:?}", top.body);
        assert_eq!(top.parents.len(), 1);

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// Renaming the TOP stash is the case that lost data: `git stash store`
    /// is a no-op when the sha is already `refs/stash`, so a blind
    /// drop-the-shifted-index deleted an unrelated entry.
    #[test]
    fn renaming_the_top_stash_keeps_every_other_stash() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");

        std::fs::write(repo.join("a.txt"), "older").unwrap();
        let older = stash_push(&repo, Some("OLDER"), true, &[], &[])
            .unwrap()
            .unwrap();
        std::fs::write(repo.join("a.txt"), "top").unwrap();
        let top = stash_push(&repo, Some("TOP"), true, &[], &[])
            .unwrap()
            .unwrap();

        stash_rename(&repo, &top, "renamed top").unwrap();

        let list = stash_list(&repo).unwrap();
        assert_eq!(list.len(), 2, "a stash was destroyed: {list:?}");
        assert_eq!(list[0].sha, top);
        assert!(list[0].message.contains("renamed top"));
        assert_eq!(list[1].sha, older, "the other stash must be untouched");
        assert!(list[1].message.contains("OLDER"));

        // The branch label survives a rename — it comes from the commit
        // subject, not the reflog message we just rewrote.
        assert_eq!(list[0].branch.as_deref(), Some("main"));

        // And the contents still restore.
        stash_pop(&repo, &top).unwrap();
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "top");

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// The single-stash case takes the same drop-then-store path.
    #[test]
    fn renaming_the_only_stash_works() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        std::fs::write(repo.join("a.txt"), "only").unwrap();
        let only = stash_push(&repo, Some("only"), true, &[], &[])
            .unwrap()
            .unwrap();

        stash_rename(&repo, &only, "renamed").unwrap();

        let list = stash_list(&repo).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].sha, only);
        assert!(list[0].message.contains("renamed"));
        let _ = std::fs::remove_dir_all(&repo);
    }

    /// "Stash the files I selected" — an explicit pathspec leaves everything
    /// else in the working tree.
    #[test]
    fn stash_push_with_include_paths_stashes_only_those_files() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let _b = commit_file(&repo, "b.txt", "B");

        std::fs::write(repo.join("a.txt"), "a edited").unwrap();
        std::fs::write(repo.join("b.txt"), "b edited").unwrap();

        stash_push(&repo, Some("just a"), true, &[], &["a.txt".to_string()])
            .unwrap()
            .expect("stash created");

        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "A");
        assert_eq!(
            std::fs::read_to_string(repo.join("b.txt")).unwrap(),
            "b edited",
            "unselected file should have been left alone"
        );

        let _ = std::fs::remove_dir_all(&repo);
    }

    /// The private exclude-from-commit list must survive a stash: those
    /// files are parked in the working tree deliberately.
    #[test]
    fn stash_push_leaves_excluded_paths_in_the_working_tree() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let _b = commit_file(&repo, "local.conf", "original");

        std::fs::write(repo.join("a.txt"), "edited").unwrap();
        std::fs::write(repo.join("local.conf"), "my local tweak").unwrap();

        stash_push(&repo, Some("wip"), true, &["local.conf".to_string()], &[])
            .unwrap()
            .expect("stash created");

        assert_eq!(
            std::fs::read_to_string(repo.join("local.conf")).unwrap(),
            "my local tweak",
            "excluded file was swept into the stash"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("a.txt")).unwrap(),
            "A",
            "non-excluded change should have been stashed"
        );

        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn stash_show_returns_tracked_and_untracked_diffs() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        std::fs::write(repo.join("a.txt"), "A modified").unwrap();
        std::fs::write(repo.join("new.txt"), "untracked content").unwrap();
        sh(&repo, &["stash", "push", "-u", "-m", "wip"]);
        // Address the stash by its commit id, the way the app does.
        let sha = stash_list(&repo).unwrap()[0].sha.clone();
        let files = stash_show_patch(&repo, &sha).unwrap();
        let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"a.txt"), "tracked change missing: {:?}", paths);
        assert!(
            paths.contains(&"new.txt"),
            "untracked change missing (git >= 2.32 expected): {:?}",
            paths
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn permanent_delete_guards_tracked_and_escapes() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // Untracked file deletes.
        std::fs::write(repo.join("junk.txt"), "x").unwrap();
        delete_untracked_permanently(&repo, "junk.txt").unwrap();
        assert!(!repo.join("junk.txt").exists());
        // Untracked dir deletes recursively.
        std::fs::create_dir_all(repo.join("junkdir/sub")).unwrap();
        std::fs::write(repo.join("junkdir/sub/f"), "x").unwrap();
        delete_untracked_permanently(&repo, "junkdir").unwrap();
        assert!(!repo.join("junkdir").exists());
        // Tracked file refused.
        assert!(delete_untracked_permanently(&repo, "a.txt").is_err());
        assert!(repo.join("a.txt").exists());
        // Path escaping the repo refused.
        let outside = std::env::temp_dir().join(format!("gitsktop-esc-{}", Uuid::new_v4()));
        std::fs::write(&outside, "x").unwrap();
        let escape = format!("../{}", outside.file_name().unwrap().to_string_lossy());
        assert!(delete_untracked_permanently(&repo, &escape).is_err());
        assert!(outside.exists());
        let _ = std::fs::remove_file(&outside);
        // Already-gone path is a silent no-op.
        delete_untracked_permanently(&repo, "never-existed.txt").unwrap();
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn precommit_warnings_flag_markers_and_size() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // Staged file with conflict markers.
        std::fs::write(
            repo.join("conflicted.txt"),
            "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feat\n",
        )
        .unwrap();
        // Staged file over the (tiny, test-sized) threshold.
        std::fs::write(repo.join("big.bin"), vec![0u8; 4096]).unwrap();
        sh(&repo, &["add", "."]);
        let w = staged_precommit_warnings(&repo, 1024).unwrap();
        assert_eq!(w.conflict_marker_files, vec!["conflicted.txt".to_string()]);
        assert_eq!(w.oversized_files.len(), 1);
        assert_eq!(w.oversized_files[0].path, "big.bin");
        assert!(w.oversized_files[0].bytes > 1024);
        // Clean index → no warnings.
        sh(&repo, &["commit", "-m", "W"]);
        let clean = staged_precommit_warnings(&repo, 1024).unwrap();
        assert!(clean.conflict_marker_files.is_empty());
        assert!(clean.oversized_files.is_empty());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_preflight_predicts_clean_and_conflicted() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        // clean: feat touches line 1, main touches line 40.
        sh(&repo, &["checkout", "-b", "feat"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 1\n", "line 1 FEAT\n"),
        )
        .unwrap();
        sh(&repo, &["commit", "-am", "F"]);
        sh(&repo, &["checkout", "main"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 40\n", "line 40 MAIN\n"),
        )
        .unwrap();
        sh(&repo, &["commit", "-am", "M"]);
        let clean = merge_preflight(&repo, "feat").unwrap();
        assert!(clean.known && clean.clean, "{:?}", clean);
        // conflicted: both sides now touch line 1.
        std::fs::write(
            repo.join("a.txt"),
            std::fs::read_to_string(repo.join("a.txt"))
                .unwrap()
                .replace("line 1\n", "line 1 MAIN\n"),
        )
        .unwrap();
        sh(&repo, &["commit", "-am", "M2"]);
        let conflicted = merge_preflight(&repo, "feat").unwrap();
        assert!(conflicted.known && !conflicted.clean, "{:?}", conflicted);
        assert_eq!(conflicted.conflicted_files, vec!["a.txt".to_string()]);
        // preview must not touch the tree or start an operation
        let status = get_repo_status(&repo).unwrap();
        assert!(status.working_tree_clean && status.operation.is_none());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_switch_clean_tree_just_switches() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["branch", "feat"]);
        let out =
            switch_branch_with_changes(&repo, "feat", DirtySwitchAction::Bring).unwrap();
        assert_eq!(out.outcome, "switched");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_switch_bring_carries_nonconflicting_changes_natively() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["branch", "feat"]);
        std::fs::write(repo.join("b.txt"), "wip").unwrap();
        let out =
            switch_branch_with_changes(&repo, "feat", DirtySwitchAction::Bring).unwrap();
        assert_eq!(out.outcome, "switched");
        assert!(repo.join("b.txt").exists(), "change didn't ride along");
        assert!(stash_list(&repo).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_switch_bring_stashes_and_pops_on_overwrite() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        // feat rewrites line 1; the working edit touches line 40 — a plain
        // switch refuses (overwrite) but the stash pop merges cleanly.
        sh(&repo, &["checkout", "-b", "feat"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 1\n", "line 1 FEAT\n"),
        )
        .unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "F"]);
        sh(&repo, &["checkout", "main"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 40\n", "line 40 WIP\n"),
        )
        .unwrap();
        let out =
            switch_branch_with_changes(&repo, "feat", DirtySwitchAction::Bring).unwrap();
        assert_eq!(out.outcome, "carried_via_stash");
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("line 1 FEAT"), "not on feat");
        assert!(content.contains("line 40 WIP"), "working change lost");
        assert!(stash_list(&repo).unwrap().is_empty(), "stash left behind");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_switch_bring_keeps_stash_when_pop_conflicts() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "base");
        sh(&repo, &["checkout", "-b", "feat"]);
        let _f = commit_file(&repo, "a.txt", "feat version");
        sh(&repo, &["checkout", "main"]);
        std::fs::write(repo.join("a.txt"), "working edit").unwrap();
        let out =
            switch_branch_with_changes(&repo, "feat", DirtySwitchAction::Bring).unwrap();
        assert_eq!(out.outcome, "carried_with_conflicts");
        assert!(out.kept_stash.is_some());
        // On feat, the stash survived and the tree holds the conflict.
        assert_eq!(stash_list(&repo).unwrap().len(), 1);
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("<<<<<<<"), "no conflict markers: {}", content);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn dirty_switch_leave_stashes_on_source() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["branch", "feat"]);
        std::fs::write(repo.join("a.txt"), "wip").unwrap();
        let out =
            switch_branch_with_changes(&repo, "feat", DirtySwitchAction::Leave).unwrap();
        assert_eq!(out.outcome, "stashed_on_source");
        // Tree is clean on feat; the stash carries the labelled message.
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "A");
        let stashes = stash_list(&repo).unwrap();
        assert_eq!(stashes.len(), 1);
        assert!(
            out.kept_stash.as_deref().unwrap().contains("main"),
            "message should name the source branch"
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn checkout_stashed_carries_working_changes_onto_the_commit() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        let first = current_head_sha(&repo).unwrap();
        // A later commit rewrites line 1; a plain `git checkout <first>` with
        // an unrelated working edit on line 40 would refuse (overwrite), but
        // stashing carries the edit through and the pop merges cleanly.
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 1\n", "line 1 SECOND\n"),
        )
        .unwrap();
        sh(&repo, &["commit", "-am", "B"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines()
                .replace("line 1\n", "line 1 SECOND\n")
                .replace("line 40\n", "line 40 WIP\n"),
        )
        .unwrap();
        let out = checkout_sha_with_stash(&repo, &first).unwrap();
        assert_eq!(out.outcome, "carried_via_stash");
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("line 1\n"), "not on the first commit");
        assert!(content.contains("line 40 WIP"), "working change lost");
        assert!(stash_list(&repo).unwrap().is_empty(), "stash left behind");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn checkout_stashed_keeps_stash_when_pop_conflicts() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "base");
        let first = current_head_sha(&repo).unwrap();
        let _b = commit_file(&repo, "a.txt", "second version");
        // Working edit collides with the difference between the two commits,
        // so the pop onto the first commit conflicts; git keeps the stash.
        std::fs::write(repo.join("a.txt"), "working edit").unwrap();
        let out = checkout_sha_with_stash(&repo, &first).unwrap();
        assert_eq!(out.outcome, "carried_with_conflicts");
        assert!(out.kept_stash.is_some());
        assert_eq!(stash_list(&repo).unwrap().len(), 1);
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("<<<<<<<"), "no conflict markers: {}", content);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_autostash_carries_dirty_tree_through() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        // feat advances line 1; a dirty edit on line 40 would make a plain
        // merge refuse, but --autostash carries it through.
        sh(&repo, &["checkout", "-b", "feat"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 1\n", "line 1 FEAT\n"),
        )
        .unwrap();
        sh(&repo, &["commit", "-am", "F"]);
        sh(&repo, &["checkout", "main"]);
        std::fs::write(
            repo.join("a.txt"),
            forty_lines().replace("line 40\n", "line 40 WIP\n"),
        )
        .unwrap();
        // Plain merge refuses with the overwrite error we recover from.
        let plain = merge_branch(&repo, "feat", false, false, None, None);
        assert!(
            matches!(&plain, Err(AppError::Git(m)) if is_local_overwrite_error(m)),
            "expected overwrite refusal, got {:?}",
            plain
        );
        // Autostash retry succeeds and keeps both changes.
        merge_branch(&repo, "feat", false, true, None, None).unwrap();
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("line 1 FEAT"), "merge didn't land");
        assert!(content.contains("line 40 WIP"), "dirty edit lost");
        assert!(stash_list(&repo).unwrap().is_empty(), "autostash left behind");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn range_diff_spans_from_oldest_parent_to_newest() {
        let repo = scratch();
        let c1 = commit_file(&repo, "a.txt", "one"); // adds a.txt
        let _c2 = commit_file(&repo, "b.txt", "two"); // adds b.txt
        let c3 = commit_file(&repo, "c.txt", "three"); // adds c.txt
        // Range c2..c3 (from c2 through c3) → parent of c2 is c1, so the diff
        // covers b.txt + c.txt but NOT a.txt (already present at c1).
        // Grab c2 sha via the second commit.
        let c2 = run_git(&repo, &["rev-parse", "HEAD~1"]).unwrap().trim().to_string();
        let diff = get_range_diff(&repo, &c2, &c3, false).unwrap();
        let paths: Vec<&str> = diff.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"b.txt"), "{:?}", paths);
        assert!(paths.contains(&"c.txt"), "{:?}", paths);
        assert!(!paths.contains(&"a.txt"), "a.txt should predate the range: {:?}", paths);
        // Range starting at the root commit uses the empty tree as the base.
        let root_range = get_range_diff(&repo, &c1, &c3, false).unwrap();
        let root_paths: Vec<&str> = root_range.files.iter().map(|f| f.path.as_str()).collect();
        assert!(root_paths.contains(&"a.txt"), "root range must include a.txt: {:?}", root_paths);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn rebase_onto_replays_commits_cleanly() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // feat diverges with a non-conflicting file; main advances elsewhere.
        sh(&repo, &["checkout", "-b", "feat"]);
        commit_file(&repo, "f.txt", "feat work");
        sh(&repo, &["checkout", "main"]);
        commit_file(&repo, "m.txt", "main work");
        sh(&repo, &["checkout", "feat"]);

        let res = rebase_onto(&repo, "main", None, None).unwrap();
        assert!(!res.conflicted && !res.already_up_to_date, "{:?}", res);
        // feat now contains main's commit (m.txt) plus its own (f.txt).
        assert!(repo.join("m.txt").exists() && repo.join("f.txt").exists());
        assert!(!rebase_in_progress(&repo));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn rebase_onto_pauses_on_conflict_instead_of_aborting() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "base");
        sh(&repo, &["checkout", "-b", "feat"]);
        let _f = commit_file(&repo, "a.txt", "feat edit");
        sh(&repo, &["checkout", "main"]);
        let _m = commit_file(&repo, "a.txt", "main edit");
        sh(&repo, &["checkout", "feat"]);

        let res = rebase_onto(&repo, "main", None, None).unwrap();
        assert!(res.conflicted, "expected a conflict pause: {:?}", res);
        // The rebase is left in progress for the continue/abort surface.
        assert!(rebase_in_progress(&repo));
        // Clean up the paused rebase so the temp dir removal doesn't race.
        let _ = run_git(&repo, &["rebase", "--abort"]);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn rebase_onto_reports_already_up_to_date() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // feat is strictly ahead of main → rebasing feat onto main is a no-op.
        sh(&repo, &["checkout", "-b", "feat"]);
        commit_file(&repo, "b.txt", "ahead");
        let res = rebase_onto(&repo, "main", None, None).unwrap();
        assert!(res.already_up_to_date, "{:?}", res);
        assert!(!res.conflicted);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_squash_stages_changes_without_committing() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let head_before = current_head_sha(&repo).unwrap();
        sh(&repo, &["checkout", "-b", "feat"]);
        commit_file(&repo, "b.txt", "one");
        commit_file(&repo, "c.txt", "two");
        sh(&repo, &["checkout", "main"]);

        let res = merge_squash(&repo, "feat").unwrap();
        assert!(!res.conflicted && !res.already_up_to_date);
        // Two commits → count summary + bullet-list description.
        assert!(res.summary.contains("2 commits"), "{:?}", res.summary);
        assert!(res.description.lines().count() == 2, "{:?}", res.description);
        // HEAD did NOT move (no commit created) but the changes are staged.
        assert_eq!(current_head_sha(&repo).unwrap(), head_before);
        let staged = run_git(&repo, &["diff", "--cached", "--name-only"]).unwrap();
        assert!(staged.contains("b.txt") && staged.contains("c.txt"), "{}", staged);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_squash_single_commit_uses_its_subject_as_summary() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        sh(&repo, &["checkout", "-b", "feat"]);
        std::fs::write(repo.join("b.txt"), "x").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "Add the widget"]);
        sh(&repo, &["checkout", "main"]);

        let res = merge_squash(&repo, "feat").unwrap();
        assert_eq!(res.summary, "Add the widget");
        assert_eq!(res.description, "");
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_squash_reports_already_up_to_date() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // feat points at the same commit as main → nothing to squash.
        sh(&repo, &["branch", "feat"]);
        let res = merge_squash(&repo, "feat").unwrap();
        assert!(res.already_up_to_date, "{:?}", res);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merge_squash_conflict_stages_markers_without_erroring() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "base");
        sh(&repo, &["checkout", "-b", "feat"]);
        let _f = commit_file(&repo, "a.txt", "feat side");
        sh(&repo, &["checkout", "main"]);
        let _m = commit_file(&repo, "a.txt", "main side");

        let res = merge_squash(&repo, "feat").unwrap();
        assert!(res.conflicted, "expected a conflict result: {:?}", res);
        let content = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(content.contains("<<<<<<<"), "no markers: {}", content);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn create_orphan_branch_starts_a_fresh_history_and_guards_dirty_tree() {
        let repo = scratch();
        commit_file(&repo, "a.txt", "A");
        commit_file(&repo, "b.txt", "B");
        // Clean tree → orphan branch: unborn HEAD (no commits) + empty index.
        create_orphan_branch(&repo, "fresh").unwrap();
        // On the orphan branch, HEAD has no commit yet.
        assert!(!has_head_commit(&repo), "orphan HEAD should be unborn");
        // The branch name is the new orphan.
        let head = run_git(&repo, &["symbolic-ref", "--short", "HEAD"]).unwrap();
        assert_eq!(head.trim(), "fresh");
        // Tracked files were cleared from the index (fresh start).
        let staged = run_git(&repo, &["ls-files"]).unwrap();
        assert!(staged.trim().is_empty(), "index not empty: {staged}");

        // Dirty tree → refused. Go back to main, make an uncommitted change.
        sh(&repo, &["checkout", "main"]);
        std::fs::write(repo.join("a.txt"), "edited").unwrap();
        let err = create_orphan_branch(&repo, "fresh2");
        assert!(
            matches!(&err, Err(AppError::Git(m)) if m.contains("uncommitted changes")),
            "expected a dirty-tree refusal, got {:?}",
            err
        );
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn merged_branches_lists_only_merged_non_protected_non_current() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A"); // on main
        // done: a feature branch fully merged into main.
        sh(&repo, &["checkout", "-b", "done"]);
        commit_file(&repo, "d.txt", "done work");
        sh(&repo, &["checkout", "main"]);
        sh(&repo, &["merge", "--no-ff", "--no-edit", "done"]);
        // wip: not merged (has a commit main doesn't).
        sh(&repo, &["checkout", "-b", "wip"]);
        commit_file(&repo, "w.txt", "wip work");
        sh(&repo, &["checkout", "main"]);

        let merged = merged_branches(&repo).unwrap();
        assert!(merged.contains(&"done".to_string()), "{:?}", merged);
        assert!(!merged.contains(&"wip".to_string()), "unmerged listed: {:?}", merged);
        assert!(!merged.contains(&"main".to_string()), "protected listed: {:?}", merged);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn branch_divergence_counts_ahead_and_behind_vs_base() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // main advances by one commit.
        sh(&repo, &["checkout", "-b", "feat"]);
        commit_file(&repo, "b.txt", "1"); // feat +1
        commit_file(&repo, "c.txt", "2"); // feat +2
        sh(&repo, &["checkout", "main"]);
        commit_file(&repo, "d.txt", "3"); // main +1 relative to the fork
        // vs base=main: feat is 2 ahead (b,c), 1 behind (d). main itself omitted.
        let div = branch_divergence(&repo, "main").unwrap();
        assert_eq!(div.len(), 1, "{:?}", div);
        assert_eq!(div[0].name, "feat");
        assert_eq!(div[0].ahead, 2, "{:?}", div[0]);
        assert_eq!(div[0].behind, 1, "{:?}", div[0]);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn recent_branches_lists_most_recently_checked_out_first() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // main exists; create and visit feat then dev, ending on dev.
        sh(&repo, &["checkout", "-b", "feat"]);
        sh(&repo, &["checkout", "main"]);
        sh(&repo, &["checkout", "-b", "dev"]);
        sh(&repo, &["checkout", "feat"]);
        // Reflog "to" order (most recent first): feat, dev, main, feat…
        // deduped → feat, dev, main.
        let recent = recent_branches(&repo, 5).unwrap();
        assert_eq!(recent, vec!["feat", "dev", "main"], "got {:?}", recent);
        // Limit is respected.
        let two = recent_branches(&repo, 2).unwrap();
        assert_eq!(two, vec!["feat", "dev"]);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn recent_branches_skips_detached_head_checkouts() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        let first = current_head_sha(&repo).unwrap();
        let _b = commit_file(&repo, "a.txt", "B");
        sh(&repo, &["checkout", "-b", "feat"]);
        // Detach onto a raw SHA, then back to a branch.
        sh(&repo, &["checkout", &first]);
        sh(&repo, &["checkout", "feat"]);
        let recent = recent_branches(&repo, 5).unwrap();
        assert!(
            !recent.iter().any(|b| b.len() == 40),
            "a detached SHA leaked into recent branches: {:?}",
            recent
        );
        assert!(recent.contains(&"feat".to_string()));
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn clear_config_lock_removes_a_stale_lock_and_unwedges_writes() {
        let repo = scratch();
        let _a = commit_file(&repo, "a.txt", "A");
        // Simulate a crashed git leaving the lock behind.
        let lock = config_lock_path(&repo).unwrap();
        std::fs::write(&lock, "").unwrap();
        assert!(lock.exists());
        // A config write is wedged while the lock is present.
        assert!(set_repo_git_user(&repo, Some("X"), Some("x@e.com")).is_err());
        // Clearing it reports true and lets the write succeed.
        assert!(clear_config_lock(&repo).unwrap());
        assert!(!lock.exists());
        set_repo_git_user(&repo, Some("X"), Some("x@e.com")).unwrap();
        // A second clear is a no-op (nothing to remove).
        assert!(!clear_config_lock(&repo).unwrap());
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn unstage_hunk_of_a_plain_modified_file_still_works() {
        let repo = scratch();
        std::fs::write(repo.join("a.txt"), forty_lines()).unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-m", "A"]);
        let edited = forty_lines()
            .replace("line 3\n", "line 3 EDITED\n")
            .replace("line 35\n", "line 35 EDITED\n");
        std::fs::write(repo.join("a.txt"), edited).unwrap();
        sh(&repo, &["add", "a.txt"]);

        unstage_hunks(&repo, "a.txt", &[1]).unwrap();

        let staged = run_git(&repo, &["show", ":a.txt"]).unwrap();
        assert!(staged.contains("line 3 EDITED"));
        assert!(!staged.contains("line 35 EDITED"));
        let _ = std::fs::remove_dir_all(&repo);
    }
}

#[cfg(test)]
mod left_stash_tests {
    use super::*;

    fn sh(repo: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    /// A repository on `main` with a change to a.txt left on `feat`.
    fn with_left_stash() -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("gitsktop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-b", "main"]);
        // The stash commit needs an identity even without a global one.
        sh(&dir, &["config", "user.name", "T"]);
        sh(&dir, &["config", "user.email", "t@example.com"]);
        std::fs::write(dir.join("a.txt"), "base\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-m", "base"]);
        sh(&dir, &["switch", "-c", "feat"]);
        std::fs::write(dir.join("a.txt"), "left\n").unwrap();
        let out = switch_branch_with_changes(&dir, "main", DirtySwitchAction::Leave).unwrap();
        assert_eq!(out.outcome, "stashed_on_source");
        let sha = stash_list(&dir).unwrap()[0].sha.clone();
        (dir, sha)
    }

    #[test]
    fn stash_format_is_what_the_frontend_matches() {
        let (dir, _) = with_left_stash();
        let entry = &stash_list(&dir).unwrap()[0];
        assert_eq!(entry.branch.as_deref(), Some("feat"));
        // utils/leftStash.ts looks for exactly this inside the message.
        assert!(
            entry.message.contains("Gitsktop: changes left on feat ("),
            "{}",
            entry.message
        );
        assert!(entry.message.contains("(switched to main)"), "{}", entry.message);
    }

    #[test]
    fn restores_on_the_right_branch_and_consumes_the_stash() {
        let (dir, sha) = with_left_stash();
        sh(&dir, &["switch", "feat"]);
        restore_left_stash(&dir, &sha, "feat").unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "left\n");
        assert!(stash_list(&dir).unwrap().is_empty());
    }

    #[test]
    fn refuses_another_branch_and_keeps_the_stash() {
        let (dir, sha) = with_left_stash();
        let err = restore_left_stash(&dir, &sha, "feat").unwrap_err();
        assert!(err.to_string().contains("no longer on feat"), "{err}");
        assert_eq!(stash_list(&dir).unwrap().len(), 1);
    }

    #[test]
    fn refuses_a_dirty_tree_including_untracked_and_keeps_the_stash() {
        let (dir, sha) = with_left_stash();
        sh(&dir, &["switch", "feat"]);
        std::fs::write(dir.join("new.txt"), "unrelated\n").unwrap();
        let err = restore_left_stash(&dir, &sha, "feat").unwrap_err();
        assert!(err.to_string().contains("uncommitted"), "{err}");
        // friendlyStashError would misreport this as a conflict otherwise.
        assert!(!err.to_string().to_lowercase().contains("conflict"), "{err}");
        assert_eq!(stash_list(&dir).unwrap().len(), 1);
        assert_eq!(std::fs::read_to_string(dir.join("a.txt")).unwrap(), "base\n");
    }

    #[test]
    fn refuses_a_stash_that_was_not_left_here() {
        let (dir, sha) = with_left_stash();
        sh(&dir, &["switch", "-c", "other"]);
        let err = restore_left_stash(&dir, &sha, "other").unwrap_err();
        assert!(err.to_string().contains("wasn't left on other"), "{err}");
        assert_eq!(stash_list(&dir).unwrap().len(), 1);
    }

    #[test]
    fn a_conflicted_pop_says_so_and_keeps_the_stash() {
        let (dir, sha) = with_left_stash();
        sh(&dir, &["switch", "feat"]);
        std::fs::write(dir.join("a.txt"), "moved on\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-m", "moved on"]);
        let err = restore_left_stash(&dir, &sha, "feat").unwrap_err();
        assert!(err.to_string().to_lowercase().contains("conflict"), "{err}");
        assert_eq!(stash_list(&dir).unwrap().len(), 1);
    }
}

#[cfg(test)]
mod url_parsing_tests {
    use super::*;

    #[test]
    fn strip_url_credentials_removes_secrets_and_nothing_else() {
        assert_eq!(
            strip_url_credentials("https://oauth2:glpat-xyz@gitlab.com/o/r.git"),
            "https://gitlab.com/o/r.git"
        );
        assert_eq!(
            strip_url_credentials("https://alice@git.example.net:3000/alice/gitsktop.git"),
            "https://git.example.net:3000/alice/gitsktop.git"
        );
        assert_eq!(
            strip_url_credentials("ssh://git:hunter2@host:2222/o/r.git"),
            "ssh://git@host:2222/o/r.git"
        );
        // Nothing secret to remove: returned exactly.
        for same in [
            "git@github.com:o/r.git",
            "ssh://git@host:2222/o/r.git",
            "https://github.com/o/r.git",
            "/srv/git/r.git",
        ] {
            assert_eq!(strip_url_credentials(same), same);
        }
    }

    // Ordering regression: `ssh://user@host:port/path` contains both '@' and
    // ':', so the scp-like branch used to claim it and turn the SSH port into
    // the first path segment.
    #[test]
    fn ssh_url_with_port_keeps_the_port_out_of_the_path() {
        assert_eq!(
            derive_web_url("ssh://git@git.example.net:2222/alice/gitsktop.git").as_deref(),
            Some("https://git.example.net/alice/gitsktop")
        );
        assert_eq!(
            extract_host_from_url("ssh://git@git.example.net:2222/alice/gitsktop.git").as_deref(),
            Some("git.example.net")
        );
    }

    #[test]
    fn scp_and_plain_ssh_forms_still_resolve() {
        assert_eq!(
            derive_web_url("git@github.com:owner/repo.git").as_deref(),
            Some("https://github.com/owner/repo")
        );
        assert_eq!(
            derive_web_url("ssh://git@codeberg.org/owner/repo.git").as_deref(),
            Some("https://codeberg.org/owner/repo")
        );
    }

    // Nested GitLab groups must survive intact.
    #[test]
    fn nested_group_paths_are_preserved() {
        assert_eq!(
            derive_web_url("git@gitlab.com:group/sub/team/repo.git").as_deref(),
            Some("https://gitlab.com/group/sub/team/repo")
        );
    }

    // The web URL is rendered in the UI, handed to the system browser, and
    // used as the base for commit permalinks — an embedded token must never
    // reach any of those.
    #[test]
    fn embedded_credentials_never_reach_the_web_url() {
        let out = derive_web_url("https://oauth2:glpat-SECRET@gitlab.com/group/repo.git");
        assert_eq!(out.as_deref(), Some("https://gitlab.com/group/repo"));
        assert!(!out.unwrap().contains("SECRET"));

        let out = derive_web_url("https://user:tok@gitlab.example.com:8443/group/repo.git");
        assert_eq!(
            out.as_deref(),
            Some("https://gitlab.example.com:8443/group/repo")
        );
        assert!(!out.unwrap().contains("tok@"));
    }

    // Lookup keys are bare hosts on every scheme: they are compared against
    // hosts stored by the sign-in / custom-host / trusted-host panes, which
    // all strip the port. A port here would make those lookups miss.
    #[test]
    fn lookup_host_keys_are_always_bare() {
        for url in [
            "https://git.example.com:3000/o/r.git",
            "ssh://git@git.example.com:2222/o/r.git",
            "git://git.example.com:9418/o/r.git",
            "https://user:tok@git.example.com:8443/o/r.git",
        ] {
            assert_eq!(
                extract_host_from_url(url).as_deref(),
                Some("git.example.com"),
                "port leaked into the lookup key for {url}"
            );
        }
        assert_eq!(
            extract_https_host_from_url("https://git.example.com:3000/o/r.git").as_deref(),
            Some("git.example.com")
        );
        // scp syntax has no port field; the ':' introduces the path.
        assert_eq!(
            extract_host_from_url("git@git.example.com:o/r.git").as_deref(),
            Some("git.example.com")
        );
    }

    // The browsable URL is an endpoint, not a key, so it keeps an http(s)
    // port — and still never keeps an SSH one.
    #[test]
    fn web_urls_keep_an_http_port_but_never_an_ssh_port() {
        assert_eq!(
            derive_web_url("https://git.example.com:3000/o/r.git").as_deref(),
            Some("https://git.example.com:3000/o/r")
        );
        assert_eq!(
            derive_web_url("ssh://git@git.example.com:2222/o/r.git").as_deref(),
            Some("https://git.example.com/o/r")
        );
    }

    #[test]
    fn plain_http_remotes_stay_on_http() {
        assert_eq!(
            derive_web_url("http://git.lan:3000/o/r.git").as_deref(),
            Some("http://git.lan:3000/o/r")
        );
    }

    #[test]
    fn unbrowsable_schemes_return_none() {
        assert_eq!(derive_web_url("git://example.com/o/r.git"), None);
        assert_eq!(derive_web_url("file:///srv/repos/r.git"), None);
        assert_eq!(derive_web_url(""), None);
    }

    #[test]
    fn upstream_track_field_is_parsed() {
        assert_eq!(parse_upstream_track(""), (false, None, None));
        assert_eq!(parse_upstream_track("[gone]"), (true, None, None));
        assert_eq!(parse_upstream_track("[ahead 3]"), (false, Some(3), None));
        assert_eq!(parse_upstream_track("[behind 2]"), (false, None, Some(2)));
        assert_eq!(
            parse_upstream_track("[ahead 1, behind 4]"),
            (false, Some(1), Some(4))
        );
    }
}

#[cfg(test)]
mod status_v2_tests {
    use super::parse_status_v2;

    /// `git status --porcelain=v2 --branch -z` output, assembled from records.
    /// Every record is NUL-terminated, headers included.
    fn z(records: &[&str]) -> String {
        records
            .iter()
            .map(|r| format!("{r}\0"))
            .collect::<String>()
    }

    #[test]
    fn reads_branch_upstream_and_divergence() {
        let out = z(&[
            "# branch.oid 1111111111111111111111111111111111111111",
            "# branch.head feature/x",
            "# branch.upstream origin/feature/x",
            "# branch.ab +3 -1",
        ]);
        let b = parse_status_v2(&out);
        assert_eq!(b.current_branch.as_deref(), Some("feature/x"));
        assert!(!b.detached_head);
        assert_eq!(b.upstream.as_deref(), Some("origin/feature/x"));
        assert_eq!((b.ahead, b.behind), (3, 1));
        assert!(b.working_tree_clean);
        assert!(!b.has_conflicts);
    }

    #[test]
    fn a_branch_with_no_upstream_has_no_ab_header_at_all() {
        // Not "+0 -0" — git omits both headers, so a parser that defaults
        // ahead/behind anywhere but zero reports divergence from nothing.
        let out = z(&["# branch.oid abc", "# branch.head main"]);
        let b = parse_status_v2(&out);
        assert!(b.upstream.is_none());
        assert_eq!((b.ahead, b.behind), (0, 0));
    }

    #[test]
    fn detached_head_is_not_a_branch_named_detached() {
        let out = z(&["# branch.oid abc", "# branch.head (detached)"]);
        let b = parse_status_v2(&out);
        assert!(b.detached_head);
        assert!(b.current_branch.is_none());
    }

    #[test]
    fn any_entry_makes_it_dirty_and_only_u_makes_it_conflicted() {
        let out = z(&[
            "# branch.head main",
            "1 .M N... 100644 100644 100644 aaa bbb src/main.rs",
            "? notes.txt",
        ]);
        let b = parse_status_v2(&out);
        assert!(!b.working_tree_clean);
        assert!(!b.has_conflicts);

        let out = z(&[
            "# branch.head main",
            "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/main.rs",
        ]);
        let b = parse_status_v2(&out);
        assert!(!b.working_tree_clean);
        assert!(b.has_conflicts);
    }

    #[test]
    fn a_rename_entrys_second_path_is_not_read_as_a_record() {
        // In -z form a "2 " entry is `<record>\0<origPath>`. A file whose old
        // name happens to start with "u " would otherwise be counted as an
        // unmerged entry and put a conflict marker on a clean repository.
        let out = z(&[
            "# branch.head main",
            "2 R. N... 100644 100644 100644 aaa bbb R100 src/new.rs",
            "u old name.rs",
            "1 .M N... 100644 100644 100644 aaa bbb src/other.rs",
        ]);
        let b = parse_status_v2(&out);
        assert!(!b.working_tree_clean);
        assert!(
            !b.has_conflicts,
            "the rename's original path was parsed as an unmerged entry"
        );
    }

    #[test]
    fn an_empty_repository_is_clean_and_branchless_in_the_useful_way() {
        // Before the first commit git still reports branch.head, so the
        // sidebar can name the branch it would commit onto.
        let out = z(&["# branch.oid (initial)", "# branch.head main"]);
        let b = parse_status_v2(&out);
        assert_eq!(b.current_branch.as_deref(), Some("main"));
        assert!(b.working_tree_clean);
    }
}

#[cfg(test)]
mod worktree_lookup_tests {
    use super::*;

    fn git(repo: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn scratch_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gitsktop-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn repo_with_commit(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        git(dir, &["init", "-b", "main"]);
        std::fs::write(dir.join("f.txt"), "x").unwrap();
        git(dir, &["add", "."]);
        git(dir, &["commit", "-m", "one"]);
    }

    #[test]
    fn never_fetched_has_no_time_and_a_fetch_gives_one() {
        let base = scratch_dir();
        let (origin, repo) = (base.join("origin"), base.join("repo"));
        repo_with_commit(&origin);
        repo_with_commit(&repo);
        assert_eq!(last_fetched_at(&repo).unwrap(), None);

        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["fetch", "origin"]);

        let stamp = last_fetched_at(&repo).unwrap().expect("fetched");
        let parsed = chrono::DateTime::parse_from_rfc3339(&stamp).unwrap();
        let on_disk: chrono::DateTime<chrono::Utc> = std::fs::metadata(repo.join(".git/FETCH_HEAD"))
            .unwrap()
            .modified()
            .unwrap()
            .into();
        assert_eq!(parsed.with_timezone(&chrono::Utc), on_disk);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn a_linked_worktree_reads_its_own_fetch_head() {
        let base = scratch_dir();
        let (origin, repo, linked) = (base.join("origin"), base.join("repo"), base.join("linked"));
        repo_with_commit(&origin);
        repo_with_commit(&repo);
        git(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        git(&repo, &["worktree", "add", "-b", "side", linked.to_str().unwrap()]);
        assert!(linked.join(".git").is_file(), "fixture must be a linked worktree");
        assert_eq!(last_fetched_at(&linked).unwrap(), None);

        git(&linked, &["fetch", "origin"]);

        assert!(last_fetched_at(&linked).unwrap().is_some());
        assert!(repo.join(".git/worktrees/linked/FETCH_HEAD").is_file());
        // The main checkout did not fetch, so it must not borrow the time.
        assert_eq!(last_fetched_at(&repo).unwrap(), None);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn worktree_file_path_finds_only_regular_files_inside_the_repo() {
        let base = scratch_dir();
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        std::fs::write(repo.join("sub/a.txt"), "a").unwrap();
        std::fs::write(base.join("outside.txt"), "o").unwrap();
        let root = std::fs::canonicalize(&repo).unwrap();

        assert_eq!(
            worktree_file_path(&repo, &root, "sub/a.txt"),
            Some(repo.join("sub").join("a.txt"))
        );
        assert_eq!(worktree_file_path(&repo, &root, "sub/gone.txt"), None);
        assert_eq!(worktree_file_path(&repo, &root, "sub"), None, "a directory");
        assert_eq!(worktree_file_path(&repo, &root, ""), None);
        assert_eq!(worktree_file_path(&repo, &root, "../outside.txt"), None);
        assert_eq!(worktree_file_path(&repo, &root, "sub/../../outside.txt"), None);
        // `..` that stays inside is refused too: no real commit path has one.
        assert_eq!(worktree_file_path(&repo, &root, "sub/../sub/a.txt"), None);
        let absolute = base.join("outside.txt");
        assert_eq!(worktree_file_path(&repo, &root, absolute.to_str().unwrap()), None);
        std::fs::remove_dir_all(&base).ok();
    }

    #[cfg(unix)]
    #[test]
    fn worktree_file_path_does_not_follow_a_symlink_out_of_the_repo() {
        let base = scratch_dir();
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(repo.join("a.txt"), "a").unwrap();
        std::fs::write(base.join("outside.txt"), "o").unwrap();
        std::os::unix::fs::symlink(base.join("outside.txt"), repo.join("out")).unwrap();
        std::os::unix::fs::symlink(repo.join("a.txt"), repo.join("in")).unwrap();
        std::os::unix::fs::symlink(&base, repo.join("outdir")).unwrap();
        let root = std::fs::canonicalize(&repo).unwrap();

        assert_eq!(worktree_file_path(&repo, &root, "out"), None);
        assert_eq!(worktree_file_path(&repo, &root, "outdir/outside.txt"), None);
        assert_eq!(worktree_file_path(&repo, &root, "in"), Some(repo.join("in")));
        std::fs::remove_dir_all(&base).ok();
    }
}

#[cfg(test)]
mod git_version_tests {
    use super::{git_at_least, parse_git_version, MIN_GIT, WORKTREE_MIN_GIT};

    #[test]
    fn parses_the_shapes_real_gits_print() {
        // Every one of these is a string some user's `git --version` produces.
        assert_eq!(parse_git_version("git version 2.43.0"), Some((2, 43, 0)));
        assert_eq!(
            parse_git_version("git version 2.39.5 (Apple Git-154)"),
            Some((2, 39, 5))
        );
        assert_eq!(
            parse_git_version("git version 2.45.1.windows.1"),
            Some((2, 45, 1))
        );
        assert_eq!(parse_git_version("git version 2.34.1"), Some((2, 34, 1)));
        // Trailing newline, which is how it actually arrives.
        assert_eq!(parse_git_version("git version 2.43.0\n"), Some((2, 43, 0)));
    }

    #[test]
    fn tolerates_a_missing_patch_but_not_a_missing_minor() {
        assert_eq!(parse_git_version("git version 2.36"), Some((2, 36, 0)));
        assert_eq!(parse_git_version("git version 2"), None);
    }

    #[test]
    fn returns_none_rather_than_guessing() {
        // A wrong guess disables a feature that would have worked, so anything
        // unrecognised is "unknown" and gets the benefit of the doubt.
        for raw in [
            "",
            "not a version",
            "git version",
            "git version x.y.z",
            "fatal: not a git repository",
        ] {
            assert_eq!(parse_git_version(raw), None, "{raw:?}");
        }
    }

    #[test]
    fn compares_on_major_and_minor_only() {
        assert!(git_at_least((2, 36, 0), WORKTREE_MIN_GIT));
        assert!(git_at_least((2, 43, 0), WORKTREE_MIN_GIT));
        assert!(!git_at_least((2, 34, 1), WORKTREE_MIN_GIT));
        // The patch level is never part of a floor, so a .0 must not lose to
        // a floor expressed without one.
        assert!(git_at_least((2, 23, 0), MIN_GIT));
        assert!(!git_at_least((2, 22, 9), MIN_GIT));
        assert!(git_at_least((3, 0, 0), WORKTREE_MIN_GIT));
    }

    #[test]
    fn this_machines_git_clears_both_floors() {
        // Not a tautology: it is the assertion that the test suite's own
        // results say anything about the flags this code uses.
        let raw = String::from_utf8(
            std::process::Command::new("git")
                .arg("--version")
                .output()
                .expect("spawn git")
                .stdout,
        )
        .unwrap();
        let v = parse_git_version(&raw).expect("parse this machine's git");
        assert!(git_at_least(v, MIN_GIT), "{raw:?}");
        assert!(git_at_least(v, WORKTREE_MIN_GIT), "{raw:?}");
    }
}

#[cfg(test)]
mod classify_failure_tests {
    use super::*;

    #[test]
    fn github_workflow_scope_rejection_is_insufficient_scope() {
        let stderr = "To https://github.com/ViddlaTech/VIDD_MIG_Tube.git\n \
            ! [remote rejected] master -> master (refusing to allow an OAuth App to create or update workflow \
            `.github/workflows/checks.yml` without `workflow` scope)\n\
            error: failed to push some refs to 'https://github.com/ViddlaTech/VIDD_MIG_Tube.git'";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::InsufficientScope))
        ));
    }

    #[test]
    fn github_permission_refusal_is_permission_denied() {
        let stderr = "remote: Permission to acme/widgets.git denied to alice.\n\
            fatal: unable to access 'https://github.com/acme/widgets.git/': \
            The requested URL returned error: 403";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::PermissionDenied))
        ));
    }

    #[test]
    fn bare_http_403_from_git_is_permission_denied() {
        let stderr = "fatal: unable to access 'https://forge.example/o/r.git/': The requested URL returned error: 403";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::PermissionDenied))
        ));
    }

    #[test]
    fn ssh_permission_refusal_keeps_the_ssh_scheme() {
        let stderr = "ERROR: Permission to o/r.git denied to alice.\n\
            fatal: Could not read from remote repository.";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Ssh, AuthHint::PermissionDenied))
        ));
    }

    #[test]
    fn saml_refusal_is_not_plain_permission_denied() {
        let stderr = "remote: The `acme' organization has enabled or enforced SAML SSO.\n\
            fatal: unable to access 'https://github.com/acme/r.git/': The requested URL returned error: 403";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::SamlRequired))
        ));
    }

    #[test]
    fn lfs_running_out_of_auth_attempts_is_bad_credentials() {
        let stderr = "batch response: too many authentication attempts\n\
            error: failed to push some refs to 'https://example.com/o/r.git'";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::BadCredentials))
        ));
    }

    #[test]
    fn workflow_scope_refusal_stays_insufficient_scope() {
        let stderr = " ! [remote rejected] main -> main (refusing to allow an OAuth App to create or update workflow `.github/workflows/a.yml` without `workflow` scope)\n\
            error: failed to push some refs";
        assert!(matches!(
            classify_git_failure(stderr),
            Some((AuthScheme::Https, AuthHint::InsufficientScope))
        ));
    }

    /// Real git: the override must stop a configured helper from running at all.
    #[test]
    fn empty_helper_override_silences_configured_helpers() {
        let dir = std::env::temp_dir().join(format!("gitsktop-helper-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("helper-ran");
        let helper = format!("!touch '{}'; true", marker.display());
        let fill = |extra: &[&str]| {
            let mut cmd = git_command();
            cmd.arg("-c").arg(format!("credential.helper={helper}"));
            for e in extra {
                cmd.arg("-c").arg(e);
            }
            cmd.args(["credential", "fill"])
                .env("GIT_TERMINAL_PROMPT", "0")
                .env_remove("GIT_ASKPASS")
                .env_remove("SSH_ASKPASS")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut child = cmd.spawn().unwrap();
            use std::io::Write;
            child
                .stdin
                .take()
                .unwrap()
                .write_all(b"protocol=https\nhost=forge.example\n\n")
                .unwrap();
            let _ = child.wait().unwrap();
        };
        fill(&[NO_CREDENTIAL_HELPERS]);
        assert!(!marker.exists(), "helper ran despite the override");
        fill(&[]);
        let ran = marker.exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(ran, "control: helper should run without the override");
    }

    #[test]
    fn plain_remote_rejection_is_not_auth() {
        let stderr = " ! [remote rejected] main -> main (pre-receive hook declined)\n\
            error: failed to push some refs to 'https://example.com/o/r.git'";
        assert!(classify_git_failure(stderr).is_none());
    }
}

#[cfg(test)]
mod branch_compare_tests {
    use super::*;

    fn git(repo: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn commit(repo: &Path, name: &str, body: &str, msg: &str) {
        std::fs::write(repo.join(name), body).unwrap();
        git(repo, &["add", "."]);
        git(repo, &["commit", "-m", msg]);
    }

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gitsktop-compare-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-b", "main"]);
        commit(&dir, "shared.txt", "one\n", "root");
        dir
    }

    fn messages(commits: &[CommitSummary]) -> Vec<&str> {
        commits.iter().map(|c| c.message.as_str()).collect()
    }

    fn diverged() -> PathBuf {
        let dir = scratch();
        git(&dir, &["switch", "-c", "topic"]);
        commit(&dir, "topic-a.txt", "a\n", "topic a");
        commit(&dir, "topic-b.txt", "b\n", "topic b");
        git(&dir, &["switch", "main"]);
        commit(&dir, "main-only.txt", "m\n", "main only");
        dir
    }

    #[test]
    fn diverged_branches_list_commits_each_way_oldest_first() {
        let dir = diverged();
        let cmp = get_branch_compare(&dir, "main", "topic", false).unwrap();
        assert_eq!(messages(&cmp.ahead), ["topic a", "topic b"]);
        assert_eq!(messages(&cmp.behind), ["main only"]);
        assert_eq!((cmp.ahead_total, cmp.behind_total), (2, 1));
        assert!(cmp.merge_base.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_diff_starts_at_the_merge_base_so_the_bases_own_work_is_excluded() {
        let dir = diverged();
        let cmp = get_branch_compare(&dir, "main", "topic", false).unwrap();
        let paths: Vec<&str> = cmp.diff.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["topic-a.txt", "topic-b.txt"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unrelated_histories_have_commit_lists_and_no_merge_base() {
        let dir = scratch();
        git(&dir, &["switch", "--orphan", "other"]);
        commit(&dir, "other.txt", "o\n", "other root");
        let cmp = get_branch_compare(&dir, "main", "other", false).unwrap();
        assert_eq!(cmp.merge_base, None);
        assert_eq!(messages(&cmp.ahead), ["other root"]);
        assert_eq!(messages(&cmp.behind), ["root"]);
        assert!(cmp.diff.files.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_criss_cross_merge_still_picks_a_base() {
        let dir = scratch();
        git(&dir, &["switch", "-c", "x"]);
        commit(&dir, "x.txt", "x\n", "x");
        git(&dir, &["switch", "main"]);
        commit(&dir, "m.txt", "m\n", "m");
        let (m, x) = (
            run_git(&dir, &["rev-parse", "main"]).unwrap(),
            run_git(&dir, &["rev-parse", "x"]).unwrap(),
        );
        git(&dir, &["merge", "--no-edit", x.trim()]);
        git(&dir, &["switch", "x"]);
        git(&dir, &["merge", "--no-edit", m.trim()]);
        let cmp = get_branch_compare(&dir, "main", "x", false).unwrap();
        assert!(cmp.merge_base.is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_ref_or_unborn_head_says_so_and_a_dash_name_is_refused() {
        let dir = scratch();
        let e = get_branch_compare(&dir, "main", "gone", false).unwrap_err();
        assert!(e.to_string().contains("no longer exists"), "{e}");
        let e = get_branch_compare(&dir, "--output=/tmp/x", "main", false).unwrap_err();
        assert!(e.to_string().contains("valid ref"), "{e}");

        let empty = std::env::temp_dir().join(format!("gitsktop-compare-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&empty).unwrap();
        git(&empty, &["init", "-b", "main"]);
        assert!(get_branch_compare(&empty, "main", "HEAD", false).is_err());
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&empty);
    }

    #[test]
    fn a_branch_wins_over_a_tag_of_the_same_name() {
        let dir = diverged();
        git(&dir, &["tag", "topic", "main"]);
        let cmp = get_branch_compare(&dir, "main", "topic", false).unwrap();
        assert_eq!(cmp.ahead_total, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_path_with_a_space_survives_the_real_diff() {
        let dir = scratch();
        git(&dir, &["switch", "-c", "topic"]);
        std::fs::create_dir_all(dir.join("my dir")).unwrap();
        commit(&dir, "my dir/a file.txt", "a\n", "spaced");
        let cmp = get_branch_compare(&dir, "main", "topic", false).unwrap();
        assert_eq!(cmp.diff.files[0].path, "my dir/a file.txt");
        assert!(matches!(cmp.diff.files[0].status, FileStatus::Added));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_renamed_path_with_spaces_uses_the_rename_lines() {
        let dir = scratch();
        git(&dir, &["switch", "-c", "topic"]);
        std::fs::write(dir.join("old name.txt"), "body\nbody\nbody\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-m", "add"]);
        let base = run_git(&dir, &["rev-parse", "HEAD"]).unwrap();
        git(&dir, &["mv", "old name.txt", "new name.txt"]);
        git(&dir, &["commit", "-m", "rename"]);
        let cmp = get_branch_compare(&dir, base.trim(), "topic", false).unwrap();
        assert_eq!(cmp.diff.files[0].path, "new name.txt");
        assert_eq!(cmp.diff.files[0].old_path.as_deref(), Some("old name.txt"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn diff_git_line_paths() {
        let parsed = |l: &str| {
            let (a, b) = parse_diff_git_line(l);
            (a.unwrap(), b.unwrap())
        };
        let same = |p: &str| (p.to_string(), p.to_string());
        assert_eq!(parsed("diff --git a/x.txt b/x.txt"), same("x.txt"));
        assert_eq!(parsed("diff --git a/my file b/my file"), same("my file"));
        // A path that itself contains " b/".
        assert_eq!(parsed("diff --git a/x b/y b/x b/y"), same("x b/y"));
        // Only one prefix comes off: `a/a/x` is a real directory.
        assert_eq!(parsed("diff --git a/a/x b/a/x"), same("a/x"));
        // diff.noprefix.
        assert_eq!(parsed("diff --git my file my file"), same("my file"));
        // core.quotePath: octal UTF-8, with a space inside.
        assert_eq!(
            parsed(r#"diff --git "a/caf\303\251 x" "b/caf\303\251 x""#),
            same("café x")
        );
        // Only one side quoted, as a rename can be.
        assert_eq!(
            parsed(r#"diff --git a/plain name "b/caf\303\251""#),
            ("plain name".to_string(), "café".to_string())
        );
        assert_eq!(
            parsed(r#"diff --git "a/caf\303\251" b/plain name"#),
            ("café".to_string(), "plain name".to_string())
        );
        // A rename is ambiguous here; the first " b/" is the best guess.
        assert_eq!(
            parsed("diff --git a/old b/new"),
            ("old".to_string(), "new".to_string())
        );
    }
}

#[cfg(test)]
mod network_stream_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn temp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("gitsktop-net-{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn git(cwd: &Path, args: &[&str]) {
        let out = git_in(cwd)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    fn repo_and_bare(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
        let repo = dir.join("r");
        let bare = dir.join("b.git");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("f"), "x").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "c"]);
        git(dir, &["init", "-q", "--bare", bare.to_str().unwrap()]);
        git(&repo, &["remote", "add", "origin", bare.to_str().unwrap()]);
        (repo, bare)
    }

    #[cfg(unix)]
    #[test]
    fn deadline_kills_the_process_tree_and_returns() {
        let started = Instant::now();
        let mut cmd = Command::new("sh");
        // A child holding the pipes: what would otherwise outlive git.
        cmd.args(["-c", "sleep 60 & wait"]);
        let run = run_captured(&mut cmd, Duration::from_millis(500), None).unwrap();
        assert!(run.timed_out);
        assert!(!run.success);
        assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    }

    #[cfg(unix)]
    #[test]
    fn closing_stderr_doesnt_escape_the_deadline() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "exec 2>&-; sleep 30"]);
        let started = std::time::Instant::now();
        let run = run_captured(&mut cmd, Duration::from_millis(500), None).unwrap();
        assert!(run.timed_out);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn a_daemon_holding_the_pipes_doesnt_hold_the_result() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & echo done; exit 0"]);
        let started = std::time::Instant::now();
        let run = run_captured(&mut cmd, Duration::from_secs(60), None).unwrap();
        assert!(run.success && !run.timed_out);
        assert!(started.elapsed() < Duration::from_secs(20));
    }

    #[test]
    fn a_process_that_finishes_is_untouched_by_the_deadline() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo out; echo err >&2"]);
        let run = run_captured(&mut cmd, Duration::from_secs(30), None).unwrap();
        assert!(run.success && !run.timed_out);
        assert_eq!(run.stdout, b"out\n");
        assert_eq!(run.stderr, b"err\n");
    }

    #[test]
    fn progress_streams_and_stays_out_of_the_captured_output() {
        let dir = temp("prog");
        let (repo, _bare) = repo_and_bare(&dir);
        let lines = std::rc::Rc::new(std::cell::RefCell::new(Vec::<String>::new()));
        let sink_lines = lines.clone();
        let out = with_network_progress(
            move |l| sink_lines.borrow_mut().push(l.to_string()),
            || run_git_network(Some(&repo), &["push", "origin", "main"], "push", None, None, None, false),
        );
        out.unwrap();
        assert!(lines.borrow().iter().any(|l| l.starts_with("Writing objects")), "{:?}", lines.borrow());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The risk the plan names: auth recovery reads this stderr. A forge's refusal
    /// must classify the same, and read the same, with progress on and off.
    #[cfg(unix)]
    #[test]
    fn a_refusal_classifies_and_reads_the_same_with_progress_on() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("refuse");
        let (repo, bare) = repo_and_bare(&dir);
        let hook = bare.join("hooks/pre-receive");
        std::fs::write(&hook, "#!/bin/sh\necho 'Permission to o/r denied to me.' >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

        let push = || run_git_network(Some(&repo), &["push", "origin", "main"], "push", Some("https://h/o/r"), None, None, false);
        let plain = push().unwrap_err();
        let streamed = with_network_progress(|_| {}, push).unwrap_err();
        let parts = |e: &AppError| match e {
            AppError::GitAuth { raw, hint, operation, remote_url, .. } => {
                assert!(matches!(hint, AuthHint::PermissionDenied), "{hint:?}");
                (raw.clone(), operation.clone(), remote_url.clone())
            }
            other => panic!("not classified: {other}"),
        };
        let (a, b) = (parts(&plain), parts(&streamed));
        assert_eq!(a.1, b.1);
        assert_eq!(a.2, b.2);
        assert!(!b.0.contains("Writing objects"), "progress leaked: {}", b.0);
        // Same words, ignoring the temp-path line which both carry.
        assert_eq!(a.0, b.0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rejected_non_fast_forward_still_says_so_for_reconcile() {
        let dir = temp("nff");
        let (repo, _bare) = repo_and_bare(&dir);
        git(&repo, &["push", "-q", "origin", "main"]);
        git(&repo, &["commit", "-q", "--amend", "-m", "other"]);
        let err = with_network_progress(|_| {}, || {
            run_git_network(Some(&repo), &["push", "origin", "main"], "push", None, None, None, false)
        })
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("rejected") && msg.contains("non-fast-forward"), "{msg}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pull_of_a_deleted_upstream_says_what_the_ui_looks_for() {
        let dir = temp("gone");
        let (repo, bare) = repo_and_bare(&dir);
        git(&repo, &["switch", "-q", "-c", "topic"]);
        git(&repo, &["push", "-q", "-u", "origin", "topic"]);
        git(&bare, &["branch", "-qD", "topic"]);
        let err = pull(&repo, true, None, None, None, None, false).unwrap_err().to_string();
        assert!(err.contains("no such ref was fetched"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_branch_can_start_from_a_commit_or_a_named_base_and_a_flag_is_refused() {
        let dir = temp("base");
        let (repo, _b) = repo_and_bare(&dir);
        let first = current_head_sha(&repo).unwrap();
        std::fs::write(repo.join("g"), "y").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "-qm", "second"]);
        create_branch(&repo, "from-sha", Some(&first), true).unwrap();
        assert_eq!(current_head_sha(&repo).unwrap(), first);
        create_branch(&repo, "from-main", Some("main"), false).unwrap();
        assert!(create_branch(&repo, "bad", Some("--orphan"), false).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn symref_output_names_the_default_branch() {
        assert_eq!(
            parse_symref_head("ref: refs/heads/trunk\tHEAD\nabc\tHEAD\n").as_deref(),
            Some("trunk")
        );
        assert_eq!(parse_symref_head("abc\tHEAD\n"), None);
        assert_eq!(parse_symref_head(""), None);
    }

    #[test]
    fn origin_authorization_follows_the_operations_own_remote() {
        let dir = temp("origins");
        let (repo, _b) = repo_and_bare(&dir);
        git(&repo, &["remote", "set-url", "origin", "https://a.test/o/r.git"]);
        git(&repo, &["remote", "add", "up", "https://b.test:8443/o/r.git"]);
        git(&repo, &["remote", "set-url", "--add", "--push", "up", "https://m1.test/r.git"]);
        git(&repo, &["remote", "set-url", "--add", "--push", "up", "https://m2.test/r.git"]);

        let origins = |args: &[&str]| authorized_origins(Some(&repo), args, Some("https://stale.test/x"));
        assert_eq!(origins(&["fetch", "--all"]), vec!["https://a.test:443"]);
        assert_eq!(origins(&["fetch", "up"]), vec!["https://b.test:8443"]);
        assert_eq!(
            origins(&["push", "up", "main"]),
            vec!["https://m1.test:443", "https://m2.test:443"],
            "each mirror push URL is its own origin"
        );
        assert_eq!(origins(&["pull"]), vec!["https://a.test:443"]);
        git(&repo, &["config", "branch.main.remote", "up"]);
        assert_eq!(origins(&["pull"]), vec!["https://b.test:8443"]);
        // And one nothing else knows about: what the caller was handed.
        assert_eq!(origins(&["submodule", "update"]), vec!["https://stale.test:443"]);
        // insteadOf rewrites what git will actually prompt for.
        git(&repo, &["config", "url.https://rewritten.test/.insteadOf", "https://a.test/"]);
        assert_eq!(origins(&["fetch", "origin"]), vec!["https://rewritten.test:443"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}


#[cfg(test)]
mod push_tag_tests {
    use super::*;

    fn sh(repo: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// A repo with one commit, an annotated `v1` on it, and a bare origin.
    fn setup() -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("gitsktop-pushtag-{}", Uuid::new_v4()));
        let repo = base.join("repo");
        let origin = base.join("origin.git");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&origin).unwrap();
        sh(&origin, &["init", "-q", "--bare", "-b", "main"]);
        sh(&repo, &["init", "-q", "-b", "main"]);
        sh(&repo, &["config", "user.name", "T"]);
        sh(&repo, &["config", "user.email", "t@example.com"]);
        std::fs::write(repo.join("a.txt"), "A").unwrap();
        sh(&repo, &["add", "."]);
        sh(&repo, &["commit", "-q", "-m", "A"]);
        sh(&repo, &["remote", "add", "origin", origin.to_str().unwrap()]);
        sh(&repo, &["push", "-q", "origin", "main"]);
        create_tag(&repo, "v1", "HEAD", None).unwrap();
        (repo, origin)
    }

    fn remote_tag(origin: &Path) -> Option<String> {
        let out = Command::new("git")
            .arg("-C")
            .arg(origin)
            .args(["rev-parse", "--verify", "--quiet", "refs/tags/v1"])
            .output()
            .unwrap();
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    }

    fn push(repo: &Path, force: bool, expected: Option<&str>) -> AppResult<String> {
        push_tag(repo, "origin", "v1", force, expected, None, None, None, false)
    }

    /// Moves `v1` to a new commit, the way the user did: delete and re-create.
    fn move_tag(repo: &Path) -> String {
        sh(repo, &["commit", "-q", "--allow-empty", "-m", "moved"]);
        delete_tag(repo, "v1").unwrap();
        create_tag(repo, "v1", "HEAD", None).unwrap();
        sh(repo, &["rev-parse", "HEAD"])
    }

    fn cleanup(repo: &Path) {
        let _ = std::fs::remove_dir_all(repo.parent().unwrap());
    }

    #[test]
    fn a_new_tag_pushes() {
        let (repo, origin) = setup();
        assert_eq!(remote_tag(&origin), None);
        push(&repo, false, None).unwrap();
        assert_eq!(remote_tag(&origin), Some(sh(&repo, &["rev-parse", "refs/tags/v1"])));
        let (own, commit) = ls_remote_tag(&repo, "origin", "v1", None, None, None, false)
            .unwrap()
            .expect("tag on remote");
        assert_eq!(own, sh(&repo, &["rev-parse", "refs/tags/v1"]));
        assert_eq!(commit, sh(&repo, &["rev-parse", "HEAD"]), "annotated tag peels");
        cleanup(&repo);
    }

    #[test]
    fn a_moved_tag_is_refused_with_both_sides() {
        let (repo, origin) = setup();
        let old_commit = sh(&repo, &["rev-parse", "HEAD"]);
        push(&repo, false, None).unwrap();
        let old_remote = remote_tag(&origin).unwrap();
        let new_commit = move_tag(&repo);

        match push(&repo, false, None).unwrap_err() {
            AppError::TagExistsOnRemote(c) => {
                let crate::error::TagConflict {
                    name,
                    remote,
                    local_commit,
                    remote_sha,
                    remote_commit,
                    ..
                } = *c;
                assert_eq!(name, "v1");
                assert_eq!(remote, "origin");
                assert_eq!(local_commit.as_deref(), Some(new_commit.as_str()));
                assert_eq!(remote_sha.as_deref(), Some(old_remote.as_str()));
                assert_eq!(remote_commit.as_deref(), Some(old_commit.as_str()));
            }
            e => panic!("expected TagExistsOnRemote, got {e:?}"),
        }
        assert_eq!(remote_tag(&origin), Some(old_remote), "remote untouched");
        cleanup(&repo);
    }

    #[test]
    fn force_replaces_the_remote_tag() {
        let (repo, origin) = setup();
        push(&repo, false, None).unwrap();
        let old_remote = remote_tag(&origin).unwrap();
        move_tag(&repo);
        let local = sh(&repo, &["rev-parse", "refs/tags/v1"]);

        // With the sha the user was shown.
        push(&repo, true, Some(&old_remote)).unwrap();
        assert_eq!(remote_tag(&origin), Some(local.clone()));

        // And without one: the remote is asked first.
        move_tag(&repo);
        let local2 = sh(&repo, &["rev-parse", "refs/tags/v1"]);
        push(&repo, true, None).unwrap();
        assert_eq!(remote_tag(&origin), Some(local2));
        cleanup(&repo);
    }

    #[test]
    fn force_with_a_stale_lease_fails() {
        let (repo, origin) = setup();
        push(&repo, false, None).unwrap();
        let old_remote = remote_tag(&origin).unwrap();
        move_tag(&repo);
        // Someone else moved it on the remote after the user looked.
        let local = sh(&repo, &["rev-parse", "refs/tags/v1"]);
        let stale = old_remote.clone();
        sh(&repo, &["push", "-q", "--force", "origin", "refs/tags/v1:refs/tags/v1"]);
        move_tag(&repo);

        let err = push(&repo, true, Some(&stale)).unwrap_err();
        assert!(err.to_string().contains("stale info"), "{err}");
        assert_eq!(remote_tag(&origin), Some(local), "lease held the remote");
        cleanup(&repo);
    }

    #[test]
    fn force_on_a_remote_without_the_tag_pushes_plainly() {
        let (repo, origin) = setup();
        push(&repo, true, None).unwrap();
        assert!(remote_tag(&origin).is_some());
        cleanup(&repo);
    }

    #[test]
    fn bad_names_and_shas_never_reach_git() {
        let (repo, _origin) = setup();
        for name in ["", "-v1", "a:b", "a..b", "v1 x"] {
            assert!(
                push_tag(&repo, "origin", name, false, None, None, None, None, false).is_err(),
                "{name:?} accepted"
            );
        }
        assert!(push(&repo, true, Some("abc")).is_err());
        assert!(push_tag(&repo, "origin", "nope", false, None, None, None, None, false)
            .unwrap_err()
            .to_string()
            .contains("no local tag"));
        cleanup(&repo);
    }
}
