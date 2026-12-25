use crate::config::{self, AuthMethod};
use crate::credentials;
use crate::error::AppResult;
use std::path::{Path, PathBuf};
use std::process::Command;
use uuid::Uuid;

// Lets a real-git test run the real decision without writing to the config dir.
// Thread-local so parallel tests can't pick up each other's shim.
#[cfg(test)]
thread_local! {
    pub(crate) static TEST_SHIM: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Where the GIT_ASKPASS shim script lives. POSIX-shell on unix, .cmd on
/// Windows. Written once at app startup with 0700 perms.
pub fn shim_path() -> AppResult<PathBuf> {
    #[cfg(test)]
    if let Some(p) = TEST_SHIM.with(|s| s.borrow().clone()) {
        return Ok(p);
    }
    let dir = config::config_dir()?;
    Ok(dir.join(shim_filename()))
}

#[cfg(unix)]
fn shim_filename() -> &'static str {
    "askpass.sh"
}

#[cfg(windows)]
fn shim_filename() -> &'static str {
    "askpass.cmd"
}

/// Write the shim script + ensure executable bit on unix. Idempotent — called
/// at app startup before any git op. Re-execs the gitsktop binary with
/// `--askpass <prompt>` so the same binary handles both Tauri-side and
/// credential-helper-side roles.
pub fn init_shim() -> AppResult<()> {
    // Path the shim re-execs to reach our `--askpass` dispatch. Inside an
    // AppImage, `current_exe()` is the per-launch squashfs mount
    // (`/tmp/.mount_XXXXXX/usr/bin/gitsktop`) — random each run, gone once the
    // app exits, and not safely runnable on its own (the inner ELF needs
    // AppRun to wire up its bundled libraries). A shim baking that path breaks
    // on the next launch with "exec: …: not found". `$APPIMAGE` is the stable
    // absolute path to the `.AppImage` file; re-launching it goes through
    // AppRun, and `main()` dispatches `--askpass` before Tauri starts, so no
    // window appears. Fall back to `current_exe()` for dev / `.deb` / native
    // installs, where it's stable.
    let exe = match std::env::var_os("APPIMAGE") {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => std::env::current_exe().map_err(|e| {
            crate::error::AppError::Config(format!("could not resolve current exe: {e}"))
        })?,
    };
    let path = shim_path()?;
    let parent = path.parent().expect("askpass shim path has no parent");
    std::fs::create_dir_all(parent)?;

    #[cfg(unix)]
    let body = format!(
        "#!/bin/sh\nexec {:?} --askpass \"$1\"\n",
        exe.display().to_string()
    );
    #[cfg(windows)]
    let body = format!(
        "@echo off\r\n\"{}\" --askpass %1\r\n",
        exe.display().to_string()
    );

    std::fs::write(&path, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&path)?.permissions();
        perms.set_mode(0o700);
        std::fs::set_permissions(&path, perms)?;
    }
    Ok(())
}

/// The environment variable carrying the origins an operation may authenticate
/// to, space separated. Set by whichever code spawns git, read only by the shim.
pub const ORIGIN_ENV: &str = "GITSKTOP_ASKPASS_ORIGIN";

/// Scheme, hostname and effective port, in one comparable string.
///
/// Deliberately not the bare host every identity *lookup* uses (see "One URL
/// parser" in docs/DEVELOPMENT.md). Lookup answers "which account is this", and this
/// answers "may this server have that account's secret". Those differ: a port
/// is a different server, and http is the same token in cleartext.
fn format_origin(scheme: &str, host: &str, port: Option<u16>) -> String {
    let effective = port.unwrap_or(if scheme == "https" { 443 } else { 80 });
    format!("{scheme}://{}:{effective}", host.to_ascii_lowercase())
}

/// Parse `[user[:pass]@]host[:port]`, refusing anything that isn't plainly a
/// hostname. A character we don't expect means no secret, not a best guess.
fn parse_authority(authority: &str) -> Option<(String, Option<u16>)> {
    // rsplit: the host follows the *last* `@`. `https://github.com:x@evil.test`
    // is a request to evil.test, whatever the start of it looks like.
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let (host, port) = if let Some(rest) = host_port.strip_prefix('[') {
        let (inner, tail) = rest.split_once(']')?;
        if inner.is_empty() || !inner.chars().all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.') {
            return None;
        }
        let port = match tail {
            "" => None,
            t => Some(t.strip_prefix(':')?),
        };
        (format!("[{inner}]"), port)
    } else {
        let (host, port) = match host_port.split_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (host_port, None),
        };
        let valid = !host.is_empty()
            && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
        if !valid {
            return None;
        }
        (host.to_string(), port)
    };
    let port = match port {
        // An empty port, `host:`, is the default port to curl and to git.
        Some("") | None => None,
        Some(p) => Some(p.parse::<u16>().ok()?),
    };
    Some((host, port))
}

/// The origin of an http(s) remote URL. `None` for every other form: ssh and
/// scp-like remotes never reach this shim for a token, and a remote with no http
/// origin authorizes nothing, so an https submodule beneath it gets no secret.
pub fn origin_of_url(url: &str) -> Option<String> {
    let url = url.trim();
    let (scheme, rest) = url.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let (host, port) = parse_authority(authority)?;
    Some(format_origin(&scheme, &host, port))
}

/// Which half of a credential a prompt asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialField {
    Username,
    Password,
}

/// A credential prompt, once parsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CredentialPrompt {
    pub field: CredentialField,
    pub origin: String,
    /// Which program asked: decides how many answers it gets. See `answer_limit`.
    pub from_lfs: bool,
}

/// Parse a credential prompt. Two shapes reach us, and both are real:
///
/// - git: `Username for 'https://host[:port]': ` and
///   `Password for 'https://user@host[:port]': `
/// - git-lfs, which calls askpass itself rather than through git:
///   `Username for "https://host"` and `Password for "https://user@host"`
///
/// Anything else is `None`. Strict because the text is built from a URL an
/// attacker may have written in `.gitmodules`. Older git prints the username
/// unencoded, so a username of `github.com/x` on evil.test reads
/// `https://github.com/x@evil.test`; an `@` after the first slash therefore
/// refuses, rather than trusting either reading.
pub fn parse_credential_prompt(prompt: &str) -> Option<CredentialPrompt> {
    let (field, rest) = if let Some(r) = prompt.strip_prefix("Username for ") {
        (CredentialField::Username, r)
    } else if let Some(r) = prompt.strip_prefix("Password for ") {
        (CredentialField::Password, r)
    } else {
        return None;
    };
    let (target, from_lfs) = if let Some(r) = rest.strip_prefix('\'') {
        (r.trim_end().strip_suffix("':")?, false)
    } else {
        (rest.strip_prefix('"')?.strip_suffix('"')?, true)
    };
    let bad = |c: char| {
        matches!(c, '\'' | '"' | '\\' | '?' | '#') || c.is_whitespace() || c.is_control()
    };
    if target.chars().any(bad) {
        return None;
    }
    let (scheme, after) = target.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let (authority, path) = after.split_once('/').unwrap_or((after, ""));
    if path.contains('@') {
        return None;
    }
    let (host, port) = parse_authority(authority)?;
    Some(CredentialPrompt {
        field,
        origin: format_origin(scheme, &host, port),
        from_lfs,
    })
}

/// The authorization decision, separate from identity lookup and from reading
/// any secret, so a refusal is made before the keychain is touched. Only an exact
/// origin match serves: an unparseable prompt, a missing list and a mismatch all
/// answer `None`.
pub fn authorize_prompt(prompt: &str, authorized: Option<&str>) -> Option<CredentialPrompt> {
    let parsed = parse_credential_prompt(prompt)?;
    authorized?
        .split_whitespace()
        .any(|allowed| allowed == parsed.origin)
        .then_some(parsed)
}

/// The environment variable naming this operation's answer ledger.
pub const BUDGET_ENV: &str = "GITSKTOP_ASKPASS_BUDGET";

/// How many answers one operation gets per origin, username and password counted
/// separately.
///
/// git-lfs is the reason this exists. It asks again on every 401 and askpass
/// answers the same, measured on 3.6.1 at 7,639 refused requests in 60 seconds:
/// nothing ever ends that push, and a forge may lock the account. Its limit is 12
/// rounds, which leaves room for its eight concurrent transfers each asking before
/// the first answer is cached, and a few of its processes in one operation.
///
/// git itself never re-asks within a process, but one recursive operation does
/// run one process per submodule, so its limit is about the number of private
/// submodules a real repository could have. It exists only so that a future
/// git-lfs asking through git, which is what older ones did, still ends.
fn answer_limit(from_lfs: bool) -> usize {
    if from_lfs {
        24
    } else {
        400
    }
}

/// Count this answer and say whether it's within the limit.
///
/// Each prompt is its own process, so the count lives in a file. One short
/// O_APPEND write is atomic, and each process counts after writing its own line,
/// so concurrent prompts can't all read a stale total and overshoot. A ledger that
/// can't be read or written means no answer.
pub fn take_answer(ledger: &Path, prompt: &CredentialPrompt) -> bool {
    use std::io::Write;
    let line = format!("{} {}\n", prompt.origin, prompt.from_lfs);
    // No `create`: the spawner made this file, and a missing one is a refusal.
    let appended = std::fs::OpenOptions::new()
        .append(true)
        .open(ledger)
        .and_then(|mut f| f.write_all(line.as_bytes()));
    if appended.is_err() {
        return false;
    }
    let Ok(all) = std::fs::read_to_string(ledger) else {
        return false;
    };
    let used = |from_lfs: bool| {
        let wanted = format!("{} {}", prompt.origin, from_lfs);
        all.lines().filter(|l| *l == wanted).count()
    };
    // Refused its own prompt, git-lfs falls back to `git credential fill`, whose
    // prompt reads as git's. So a spent git-lfs limit closes the origin to both,
    // or the loop carries on under the larger limit.
    used(true) <= answer_limit(true) && used(false) <= answer_limit(false)
}

/// Authorization, then the budget. A refused prompt costs no budget.
pub fn decide_prompt(
    prompt: &str,
    authorized: Option<&str>,
    ledger: Option<&Path>,
) -> Option<CredentialPrompt> {
    let parsed = authorize_prompt(prompt, authorized)?;
    take_answer(ledger?, &parsed).then_some(parsed)
}

/// One operation's ledger, removed when the operation ends.
pub struct AskpassSession(PathBuf);

impl AskpassSession {
    /// `create_new` so nothing already at that name is reused, private because
    /// it records which servers this user talks to.
    pub fn new() -> AppResult<Self> {
        let path = std::env::temp_dir().join(format!("gitsktop-askpass-{}", Uuid::new_v4()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(&path)?;
        Ok(AskpassSession(path))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for AskpassSession {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Point a git command at the shim for one identity and the origins it may answer.
/// Keep the returned session alive until git has exited.
pub fn apply_askpass_env(
    cmd: &mut Command,
    identity: Uuid,
    origins: &[String],
) -> AppResult<AskpassSession> {
    let session = AskpassSession::new()?;
    cmd.env("GIT_ASKPASS", shim_path()?);
    cmd.env("GITSKTOP_ASKPASS_IDENTITY_ID", identity.to_string());
    cmd.env(ORIGIN_ENV, origins.join(" "));
    cmd.env(BUDGET_ENV, session.path());
    Ok(session)
}

/// Handle the `--askpass <prompt>` invocation: authorize the prompt against
/// `GITSKTOP_ASKPASS_ORIGIN`, then look up `GITSKTOP_ASKPASS_IDENTITY_ID` in
/// config and print the username or password the prompt asked for.
///
/// Exits the process directly — caller's `main()` should not return.
pub fn handle_askpass_invocation(prompt: &str) -> ! {
    // ssh's own prompts: they stay on this machine or need a person, so they go
    // to the modal rather than through the origin check.
    if crate::ssh_prompt::parse_ssh_prompt(prompt).is_some() {
        match crate::ssh_prompt::ask_broker(prompt) {
            Some(answer) => {
                println!("{answer}");
                std::process::exit(0);
            }
            None => std::process::exit(1),
        }
    }
    let authorized = std::env::var(ORIGIN_ENV).ok();
    let ledger = std::env::var_os(BUDGET_ENV).map(PathBuf::from);
    let Some(answer) = decide_prompt(prompt, authorized.as_deref(), ledger.as_deref()) else {
        let named = parse_credential_prompt(prompt)
            .map(|p| p.origin)
            .unwrap_or_else(|| "<unparseable>".into());
        let _ = config::append_audit(&format!("askpass.refused origin={named}"));
        std::process::exit(1);
    };
    let want_password = answer.field == CredentialField::Password;

    let id_str = match std::env::var("GITSKTOP_ASKPASS_IDENTITY_ID") {
        Ok(s) => s,
        Err(_) => {
            // No identity bound — fall through; git will fail (terminal prompts
            // are disabled, so we never block).
            std::process::exit(1);
        }
    };
    let identity_id = match Uuid::parse_str(&id_str) {
        Ok(u) => u,
        Err(_) => std::process::exit(1),
    };

    let cfg = match config::load_or_init() {
        Ok(c) => c,
        Err(_) => std::process::exit(1),
    };
    let backend = credentials::resolve_from_config(&cfg);
    let identity = match cfg.identities.iter().find(|i| i.id == identity_id) {
        Some(i) => i,
        None => {
            let _ = config::append_audit(&format!("askpass.no_identity identity={identity_id}"));
            std::process::exit(1);
        }
    };

    let out: Option<String> = match &identity.auth {
        AuthMethod::Token { keychain_key, .. } => {
            if want_password {
                credentials::read(backend, keychain_key).ok()
            } else {
                // GitLab OAuth tokens require the literal username "oauth2";
                // the helper handles that plus the PAT/hint cases.
                crate::identity_resolve::http_username_for_identity(identity)
            }
        }
        AuthMethod::UserPass {
            password_keychain_key,
            ..
        } => {
            if want_password {
                credentials::read(backend, password_keychain_key).ok()
            } else {
                crate::identity_resolve::http_username_for_identity(identity)
            }
        }
        AuthMethod::SshKey { .. } | AuthMethod::None => None,
    };

    if let Some(s) = out {
        // best-effort audit log (don't block on failure)
        let _ = config::append_audit(&format!(
            "askpass.served identity={} op={}",
            identity_id,
            if want_password { "password" } else { "username" }
        ));
        println!("{s}");
        std::process::exit(0);
    } else {
        // git reports this only as "unable to read askpass response", which names
        // neither the identity nor the cause. A failed keychain read lands here too.
        let _ = config::append_audit(&format!(
            "askpass.no_credential identity={} op={}",
            identity_id,
            if want_password { "password" } else { "username" }
        ));
        std::process::exit(1);
    }
}

#[cfg(test)]
mod origin_tests {
    use super::*;
    use crate::git_cli;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::path::Path;
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};

    const TOKEN: &str = "parent-token";
    const PROMPT: &str = "GITSKTOP_TEST_ASKPASS_PROMPT";

    #[test]
    fn origins_compare_on_scheme_host_and_effective_port() {
        assert_eq!(origin_of_url("https://GitHub.com/o/r.git").unwrap(), "https://github.com:443");
        assert_eq!(origin_of_url("https://github.com:443/o/r").unwrap(), "https://github.com:443");
        assert_eq!(origin_of_url("http://h:8080/r").unwrap(), "http://h:8080");
        assert_eq!(origin_of_url("https://oauth2:tok@h/r").unwrap(), "https://h:443");
        assert_eq!(origin_of_url("https://[::1]:3000/r").unwrap(), "https://[::1]:3000");
        assert_eq!(origin_of_url("git@github.com:o/r.git"), None);
        assert_eq!(origin_of_url("ssh://git@h/o/r"), None);
        assert_eq!(origin_of_url("/local/path"), None);
    }

    #[test]
    fn exact_match_serves_and_everything_else_refuses() {
        let allow = Some("https://h.test:443");
        let serves = |p: &str| authorize_prompt(p, allow).map(|a| a.field);
        assert_eq!(serves("Username for 'https://h.test': "), Some(CredentialField::Username));
        assert_eq!(serves("Password for 'https://me@h.test': "), Some(CredentialField::Password));
        assert_eq!(serves("Password for 'https://me@h.test:443': "), Some(CredentialField::Password));
        // git-lfs's own wording, as captured from 3.6.1.
        assert_eq!(serves("Username for \"https://h.test\""), Some(CredentialField::Username));
        assert_eq!(serves("Password for \"https://me@h.test\""), Some(CredentialField::Password));
        for refused in [
            "Password for 'https://other.test': ",
            "Password for 'https://h.test:8443': ",
            "Password for 'http://h.test': ",
            "Password for 'http://h.test:443': ",
            "Password for 'https://sub.h.test': ",
            "Password for 'https://h.test.evil.test': ",
            // The spoofs: each reads as h.test to something naive.
            "Password for 'https://h.test@evil.test': ",
            "Password for 'https://h.test:443@evil.test': ",
            "Password for 'https://h.test/x@evil.test': ",
            "Password for 'https://h.test': ' for 'https://evil.test': ",
            "Password for 'https://evil.test#https://h.test': ",
            "Password for \"https://evil.test\"",
            "Password for \"https://h.test\" \"https://evil.test\"",
            "Password for \"https://h.test/x@evil.test\"",
            "Password for 'https://h.test\"",
            // Not git's shape at all.
            "Password: ",
            "Enter passphrase for key '/k': ",
            "",
            "  Password for 'https://h.test': ",
        ] {
            assert_eq!(serves(refused), None, "served: {refused}");
        }
        assert_eq!(authorize_prompt("Password for 'https://h.test': ", None), None);
        assert_eq!(authorize_prompt("Password for 'https://h.test': ", Some("")), None);
    }

    #[test]
    fn several_origins_are_each_authorized_on_their_own() {
        let allow = Some("https://a.test:443 https://b.test:8443");
        assert!(authorize_prompt("Password for 'https://b.test:8443': ", allow).is_some());
        assert!(authorize_prompt("Password for 'https://b.test': ", allow).is_none());
    }

    /// Runs inside the test binary, as the askpass process git spawns. Ignored so
    /// a normal run never executes it; `shim` below selects it by name. It applies
    /// the real decision with a stand-in secret in place of config and keychain.
    #[test]
    #[ignore = "entry point for the askpass stand-in; not a test by itself"]
    fn shim_entry() {
        let prompt = std::env::var(PROMPT).unwrap_or_default();
        let origins = std::env::var(ORIGIN_ENV).ok();
        let ledger = std::env::var_os(BUDGET_ENV).map(PathBuf::from);
        if decide_prompt(&prompt, origins.as_deref(), ledger.as_deref()).is_some() {
            println!("SERVE={TOKEN}");
        }
    }

    fn lfs_prompt(host: &str) -> String {
        format!("Password for \"http://{host}\"")
    }

    #[test]
    fn answers_run_out_per_origin() {
        let session = AskpassSession::new().unwrap();
        let allow = Some("http://a.test:80 http://b.test:80");
        let ledger = Some(session.path());
        let ask = |p: &str| decide_prompt(p, allow, ledger).is_some();
        for _ in 0..answer_limit(true) {
            assert!(ask(&lfs_prompt("a.test")));
        }
        assert!(!ask(&lfs_prompt("a.test")), "a looping git-lfs must run out");
        // git-lfs's fallback, through git, must not restart the loop.
        assert!(!ask("Password for 'http://a.test': "));
        // A mirror is its own origin.
        assert!(ask(&lfs_prompt("b.test")));
    }

    /// One private-submodule-heavy operation must not look like a loop.
    #[test]
    fn git_prompts_have_room_for_every_submodule_of_a_large_repository() {
        let session = AskpassSession::new().unwrap();
        let ledger = Some(session.path());
        for _ in 0..150 {
            for p in ["Username for 'http://a.test': ", "Password for 'http://u@a.test': "] {
                assert!(decide_prompt(p, Some("http://a.test:80"), ledger).is_some());
            }
        }
    }

    #[test]
    fn a_refused_prompt_costs_nothing_and_a_missing_ledger_refuses() {
        let session = AskpassSession::new().unwrap();
        let ledger = session.path().to_path_buf();
        decide_prompt(&lfs_prompt("evil.test"), Some("http://a.test:80"), Some(&ledger));
        assert_eq!(std::fs::read_to_string(&ledger).unwrap(), "");
        drop(session);
        assert!(decide_prompt(&lfs_prompt("a.test"), Some("http://a.test:80"), Some(&ledger)).is_none());
        assert!(!ledger.exists(), "a refusal must not recreate the ledger");
        assert!(decide_prompt(&lfs_prompt("a.test"), Some("http://a.test:80"), None).is_none());
    }

    struct Fixture {
        dir: std::path::PathBuf,
        shim: std::path::PathBuf,
    }

    impl Fixture {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("gitsktop-askpass-{tag}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            let shim = dir.join("shim.sh");
            let exe = std::env::current_exe().unwrap();
            std::fs::write(
                &shim,
                format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$1\" >> {prompts:?}\n\
                     out=$({PROMPT}=\"$1\" {exe:?} --exact askpass::origin_tests::shim_entry \
                     --ignored --nocapture 2>/dev/null | sed -n 's/^SERVE=//p')\n\
                     [ -n \"$out\" ] || exit 1\nprintf '%s\\n' \"$out\"\n",
                    prompts = dir.join("prompts.log"),
                ),
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o700)).unwrap();
            Fixture { dir, shim }
        }

        fn prompts(&self) -> String {
            std::fs::read_to_string(self.dir.join("prompts.log")).unwrap_or_default()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn git(cwd: &Path, args: &[&str]) {
        let out = git_cli::git_in(cwd)
            .args(args)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@t")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@t")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A dumb-HTTP git server that demands Basic auth and records what it was
    /// sent. Bound on every loopback address, so 127.0.0.2 is a second "host".
    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Vec<(String, Option<String>)>>>);

    impl Seen {
        fn any_credentials(&self) -> bool {
            self.0.lock().unwrap().iter().any(|(_, auth)| auth.is_some())
        }
        fn saw_a_request(&self) -> bool {
            !self.0.lock().unwrap().is_empty()
        }
    }

    fn serve(root: std::path::PathBuf) -> (u16, Seen) {
        let listener = TcpListener::bind("0.0.0.0:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Seen::default();
        let log = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                if reader.read_line(&mut first).is_err() {
                    continue;
                }
                let mut headers = HashMap::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                    }
                }
                let path = first.split_whitespace().nth(1).unwrap_or("/").to_string();
                let auth = headers.get("authorization").cloned();
                log.0.lock().unwrap().push((path.clone(), auth.clone()));
                let mut out = stream;
                if auth.is_none() {
                    let _ = out.write_all(
                        b"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"t\"\r\n\
                          Content-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    continue;
                }
                let clean = path.split('?').next().unwrap_or("").trim_start_matches('/').to_string();
                match std::fs::read(root.join(clean)) {
                    Ok(body) => {
                        let _ = write!(out, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                        let _ = out.write_all(&body);
                    }
                    Err(_) => {
                        let _ = out.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                }
            }
        });
        (port, seen)
    }

    /// `www/sub.git` to serve, `www/parent.git` to serve and clone, and
    /// `super`, a checkout of the parent whose `.gitmodules` names `sub_url`.
    fn build_repos(fx: &Fixture, sub_url_of: impl Fn(&str) -> String) -> std::path::PathBuf {
        let www = fx.dir.join("www");
        std::fs::create_dir_all(&www).unwrap();
        let bare = |name: &str, seed: &Path| {
            let target = www.join(name);
            git(seed, &["clone", "-q", "--bare", ".", target.to_str().unwrap()]);
            git(&target, &["update-server-info"]);
        };

        let sub = fx.dir.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        git(&sub, &["init", "-q", "-b", "main"]);
        std::fs::write(sub.join("s.txt"), "s").unwrap();
        git(&sub, &["add", "."]);
        git(&sub, &["commit", "-qm", "sub"]);
        bare("sub.git", &sub);
        let sub_sha = git_cli::current_head_sha(&sub).unwrap();

        let sup = fx.dir.join("super");
        std::fs::create_dir_all(&sup).unwrap();
        git(&sup, &["init", "-q", "-b", "main"]);
        std::fs::write(
            sup.join(".gitmodules"),
            format!("[submodule \"sub\"]\n\tpath = sub\n\turl = {}\n", sub_url_of(&sub_sha)),
        )
        .unwrap();
        git(&sup, &["add", ".gitmodules"]);
        git(&sup, &["update-index", "--add", "--cacheinfo", &format!("160000,{sub_sha},sub")]);
        git(&sup, &["commit", "-qm", "super"]);
        bare("parent.git", &sup);
        www
    }

    /// Run a recursive operation exactly as the app does, with `operation_url`
    /// as the remote it was authorized for and the submodule at `sub_url`.
    fn recursive_update(fx: &Fixture, operation_url: &str) -> crate::error::AppResult<String> {
        TEST_SHIM.with(|s| *s.borrow_mut() = Some(fx.shim.clone()));
        let result = git_cli::run_git_network(
            Some(&fx.dir.join("super")),
            &["submodule", "update", "--init"],
            "fetch",
            Some(operation_url),
            Some(Uuid::new_v4()),
            None,
            false,
        );
        TEST_SHIM.with(|s| *s.borrow_mut() = None);
        result
    }

    /// The control. Without it every refusal below could pass because the stand-in
    /// was simply broken and nothing would ever have been served.
    #[test]
    fn a_submodule_on_the_same_origin_does_receive_the_token() {
        let fx = Fixture::new("same");
        let root = fx.dir.join("www");
        let (port, seen) = serve(root);
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        recursive_update(&fx, &format!("http://127.0.0.1:{port}/parent.git")).unwrap();
        assert!(seen.any_credentials(), "same origin should have been answered");
        assert!(fx.dir.join("super/sub/s.txt").exists());
    }

    fn assert_refused(fx: &Fixture, seen: &Seen, result: crate::error::AppResult<String>) {
        assert!(result.is_err(), "the submodule should not have authenticated");
        assert!(seen.saw_a_request(), "git never reached the submodule's server");
        assert!(!seen.any_credentials(), "credentials reached the submodule's server");
        assert!(fx.prompts().contains("Username for"), "askpass was never asked: {}", fx.prompts());
    }

    #[test]
    fn a_submodule_on_another_host_gets_nothing() {
        let fx = Fixture::new("host");
        let (port, seen) = serve(fx.dir.join("www"));
        // Same port, same server process, different hostname.
        build_repos(&fx, |_| format!("http://127.0.0.2:{port}/sub.git"));
        let result = recursive_update(&fx, &format!("http://127.0.0.1:{port}/parent.git"));
        assert_refused(&fx, &seen, result);
    }

    #[test]
    fn a_submodule_on_the_same_host_and_another_port_gets_nothing() {
        let fx = Fixture::new("port");
        let (port, seen) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        let parent_port = if port == u16::MAX { port - 1 } else { port + 1 };
        let result = recursive_update(&fx, &format!("http://127.0.0.1:{parent_port}/parent.git"));
        assert_refused(&fx, &seen, result);
    }

    /// The operation is authorized for https on this host and port, and the
    /// submodule asks over http. Same host, same port, cleartext.
    #[test]
    fn an_https_to_http_downgrade_gets_nothing() {
        let fx = Fixture::new("downgrade");
        let (port, seen) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        let result = recursive_update(&fx, &format!("https://127.0.0.1:{port}/parent.git"));
        assert_refused(&fx, &seen, result);
    }

    /// A prompt arriving with no origin list at all, as from a spawner that forgot.
    #[test]
    fn a_remote_with_no_http_origin_authorizes_nothing() {
        let fx = Fixture::new("sshparent");
        let (port, seen) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        let result = recursive_update(&fx, "git@example.invalid:o/r.git");
        assert_refused(&fx, &seen, result);
    }

    /// The streaming clone with `--recurse-submodules`: the parent's origin answers,
    /// and the submodule on another host doesn't get the parent's token.
    fn clone_recursive(fx: &Fixture, url: &str) -> (bool, String) {
        TEST_SHIM.with(|s| *s.borrow_mut() = Some(fx.shim.clone()));
        let target = fx.dir.join("cloned");
        let (mut cmd, session) = crate::clone_progress::test_clone_command(
            url,
            target.to_str().unwrap(),
            Some(Uuid::new_v4()),
        );
        TEST_SHIM.with(|s| *s.borrow_mut() = None);
        let out = cmd.output().unwrap();
        drop(session);
        (out.status.success(), String::from_utf8_lossy(&out.stderr).into_owned())
    }

    #[test]
    fn a_recursive_clone_serves_the_parent_and_recurses_on_the_same_origin() {
        let fx = Fixture::new("clone-same");
        let (port, seen) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        let (ok, stderr) = clone_recursive(&fx, &format!("http://127.0.0.1:{port}/parent.git"));
        assert!(ok, "{stderr}");
        assert!(seen.any_credentials());
        assert!(fx.dir.join("cloned/sub/s.txt").exists(), "submodule wasn't cloned");
    }

    #[test]
    fn a_recursive_clone_keeps_the_token_from_a_submodule_on_another_host() {
        let fx = Fixture::new("clone-other");
        let (parent_port, parent_seen) = serve(fx.dir.join("www"));
        let (sub_port, sub_seen) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.2:{sub_port}/sub.git"));
        let (ok, stderr) = clone_recursive(&fx, &format!("http://127.0.0.1:{parent_port}/parent.git"));
        assert!(!ok, "the submodule shouldn't have authenticated: {stderr}");
        assert!(parent_seen.any_credentials(), "the parent should have been answered");
        assert!(sub_seen.saw_a_request());
        assert!(!sub_seen.any_credentials(), "the parent's token reached another host");
    }

    /// A pull with a mirror of the origin rule: populated submodules move with the
    /// superproject, unless the user's config says not to.
    fn pull_after_upstream_moves(fx: &Fixture, port: u16, disable: bool) -> bool {
        let url = format!("http://127.0.0.1:{port}/parent.git");
        let (ok, stderr) = clone_recursive(fx, &url);
        assert!(ok, "{stderr}");
        let cloned = fx.dir.join("cloned");
        if disable {
            git(&cloned, &["config", "submodule.recurse", "false"]);
        }
        // Advance the submodule, then the superproject's gitlink, on the server.
        let sub = fx.dir.join("sub");
        std::fs::write(sub.join("s2.txt"), "2").unwrap();
        git(&sub, &["add", "."]);
        git(&sub, &["commit", "-qm", "sub2"]);
        let www = fx.dir.join("www");
        let bare_sub = www.join("sub.git");
        git(&sub, &["push", "-q", bare_sub.to_str().unwrap(), "main"]);
        git(&bare_sub, &["update-server-info"]);
        let new_sha = git_cli::current_head_sha(&sub).unwrap();
        let sup = fx.dir.join("super");
        git(&sup, &["update-index", "--add", "--cacheinfo", &format!("160000,{new_sha},sub")]);
        git(&sup, &["commit", "-qm", "bump"]);
        let bare_parent = www.join("parent.git");
        git(&sup, &["push", "-q", bare_parent.to_str().unwrap(), "main"]);
        git(&bare_parent, &["update-server-info"]);

        TEST_SHIM.with(|s| *s.borrow_mut() = Some(fx.shim.clone()));
        let pulled = git_cli::pull(&cloned, true, None, Some(&url), Some(Uuid::new_v4()), None, false);
        TEST_SHIM.with(|s| *s.borrow_mut() = None);
        pulled.unwrap();
        cloned.join("sub/s2.txt").exists()
    }

    #[test]
    fn a_pull_moves_a_populated_submodule() {
        let fx = Fixture::new("pull-rec");
        let (port, _) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        assert!(pull_after_upstream_moves(&fx, port, false));
    }

    #[test]
    fn a_pull_leaves_the_submodule_when_the_user_turned_recursion_off() {
        let fx = Fixture::new("pull-off");
        let (port, _) = serve(fx.dir.join("www"));
        build_repos(&fx, |_| format!("http://127.0.0.1:{port}/sub.git"));
        assert!(!pull_after_upstream_moves(&fx, port, true));
    }
}
