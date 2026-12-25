//! SSH's own prompts, shown in the app rather than on a terminal nobody has.
//!
//! ssh runs our askpass shim as `SSH_ASKPASS`. The shim is a separate process
//! with no window, so it hands the prompt to a broker in the app over loopback,
//! and the broker shows a modal and blocks until the user answers. Only two prompts
//! are understood: a key's passphrase and an unknown host's fingerprint. Anything
//! else, including a server's password prompt, is refused unread.
//!
//! A changed host key never gets here. Under `StrictHostKeyChecking=ask` ssh
//! refuses by itself without asking, and `classify_git_failure` reports it as a
//! refusal with no accept button. There is no path to one by design.

use crate::config;
use crate::credentials;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::Command;
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

const PORT_ENV: &str = "GITSKTOP_PROMPT_BROKER";
const TOKEN_ENV: &str = "GITSKTOP_PROMPT_TOKEN";
const EVENT_NAME: &str = "ssh:prompt";

/// How long a prompt waits. Past this ssh gets a refusal and the operation fails
/// the ordinary way, so an unattended window can't hold a fetch forever.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The prompts we answer. Everything else is `None` and gets no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SshPrompt {
    Passphrase { key_path: String },
    UnknownHost { host: String, key_type: String, fingerprint: String },
}

pub fn parse_ssh_prompt(prompt: &str) -> Option<SshPrompt> {
    if let Some(rest) = prompt.strip_prefix("Enter passphrase for key '") {
        let key_path = rest.trim_end().strip_suffix("':")?;
        if key_path.is_empty() || key_path.contains(['\n', '\r']) {
            return None;
        }
        return Some(SshPrompt::Passphrase { key_path: key_path.to_string() });
    }
    // The authenticity of host 'h (1.2.3.4)' can't be established.
    // ED25519 key fingerprint is SHA256:abc.      (newer OpenSSH: "is: SHA256:abc")
    // [optional lines about other names]
    // Are you sure you want to continue connecting (yes/no/[fingerprint])?
    let mut lines = prompt.lines();
    let host = lines
        .next()?
        .strip_prefix("The authenticity of host '")?
        .strip_suffix("' can't be established.")?;
    let (key_type, fingerprint) = lines.next()?.split_once(" key fingerprint is")?;
    let fingerprint = fingerprint.strip_prefix(':').unwrap_or(fingerprint);
    if !fingerprint.starts_with(' ') {
        return None;
    }
    let fingerprint = fingerprint.trim().trim_end_matches('.');
    if !prompt.trim_end().ends_with("(yes/no/[fingerprint])?")
        || !fingerprint.starts_with("SHA256:")
        || key_type.contains(char::is_whitespace)
    {
        return None;
    }
    Some(SshPrompt::UnknownHost {
        host: host.to_string(),
        key_type: key_type.to_string(),
        fingerprint: fingerprint.to_string(),
    })
}

/// What the modal is given.
#[derive(Debug, Clone, Serialize)]
pub struct PromptEvent {
    pub id: Uuid,
    /// `"passphrase"` or `"unknown_host"`.
    pub kind: &'static str,
    pub key_path: Option<String>,
    /// The saved or just-typed passphrase was refused by ssh.
    pub retry: bool,
    pub host: Option<String>,
    pub key_type: Option<String>,
    pub fingerprint: Option<String>,
}

/// What the modal sends back.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct PromptAnswer {
    pub accepted: bool,
    pub secret: Option<String>,
    #[serde(default)]
    pub remember: bool,
}

#[derive(Serialize, Deserialize)]
struct WireRequest {
    token: String,
    prompt: String,
    /// The asking ssh. A second passphrase prompt from the same one means the
    /// answer before it was wrong.
    parent_pid: u32,
}

#[derive(Serialize, Deserialize)]
struct WireResponse {
    answer: Option<String>,
}

struct Broker {
    port: u16,
    token: String,
}

static BROKER: OnceLock<Broker> = OnceLock::new();
static PENDING: OnceLock<Mutex<HashMap<Uuid, mpsc::Sender<PromptAnswer>>>> = OnceLock::new();
const OPERATION_ENV: &str = "GITSKTOP_SSH_OPERATION";
static TRIED: OnceLock<Mutex<HashSet<(u32, String)>>> = OnceLock::new();

thread_local! {
    static SUPPRESS_PROMPTS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Run `f` with no prompts for anything it spawns on this thread. For background
/// work: a modal out of nowhere every few minutes because a timer fired is not an
/// explicit request. Fails the way it always has, with BatchMode.
pub fn without_prompts<T>(f: impl FnOnce() -> T) -> T {
    SUPPRESS_PROMPTS.with(|s| s.set(true));
    let out = f();
    SUPPRESS_PROMPTS.with(|s| s.set(false));
    out
}

fn secret_name(key_path: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(key_path.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("ssh-passphrase:{hex}")
}

/// Trade BatchMode for the options that keep the prompts down to the two we
/// handle. `StrictHostKeyChecking=ask` is explicit, because a user's `no` in
/// `~/.ssh/config` would otherwise accept a changed key with only a warning.
fn interactive_ssh_command(batch: &str) -> String {
    batch.replace(
        "-o BatchMode=yes",
        "-o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o StrictHostKeyChecking=ask",
    )
}

/// Put the host-key policy straight after the program name, because ssh keeps the
/// first value it sees and a user's command may carry its own. `None` for a wrapper
/// or a quoted path: its options aren't known to be ssh's, so passing one could
/// break it, and that user has chosen their own transport.
fn with_host_key_policy(base: &str, options: &str) -> Option<String> {
    let base = base.trim();
    let (program, rest) = match base.split_once(char::is_whitespace) {
        Some((p, r)) => (p, r.trim_start()),
        None => (base, ""),
    };
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    if !(name.eq_ignore_ascii_case("ssh") || name.eq_ignore_ascii_case("ssh.exe")) {
        return None;
    }
    Some(format!("{program} {options} {rest}").trim_end().to_string())
}

/// What git would run for ssh with no identity key involved.
fn default_ssh_command(repo: Option<&Path>) -> Option<String> {
    // git's own precedence: GIT_SSH_COMMAND, core.sshCommand, then GIT_SSH.
    if let Ok(s) = std::env::var("GIT_SSH_COMMAND") {
        return Some(s);
    }
    let mut git = crate::git_cli::git_command();
    if let Some(r) = repo {
        git.arg("-C").arg(r);
    }
    git.args(["config", "--get", "core.sshCommand"]);
    let configured = git
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    match configured {
        Some(c) => Some(c),
        // GIT_SSH names a program that takes no options through this route.
        None if std::env::var_os("GIT_SSH").is_some() => None,
        None => Some("ssh".to_string()),
    }
}

const ASK_HOST_KEY: &str = "-o StrictHostKeyChecking=ask";
/// No one is there to answer, so an unknown host is refused like a changed one.
const REFUSE_HOST_KEY: &str = "-o BatchMode=yes -o StrictHostKeyChecking=yes";

/// Set up SSH for one git command: the identity's key, if it has one, the route to
/// the modal when one exists, and the host-key policy on every transport in the app,
/// including a plain `git@host` remote with no identity. Otherwise `no` in
/// `~/.ssh/config` connects to an unknown or changed host with no click. A background
/// op refuses rather than asks. Outside the app (the CLI, tests) ssh's config is the
/// user's own business in their own terminal, and only BatchMode stays.
pub fn configure_ssh(cmd: &mut Command, ssh_command: Option<&str>, repo: Option<&Path>) {
    let in_app = BROKER.get().is_some();
    let broker = BROKER.get().filter(|_| !SUPPRESS_PROMPTS.with(|s| s.get()));
    if let Some(s) = ssh_command {
        match (broker, in_app) {
            (Some(_), _) => cmd.env("GIT_SSH_COMMAND", interactive_ssh_command(s)),
            (None, true) => cmd.env(
                "GIT_SSH_COMMAND",
                with_host_key_policy(s, "-o StrictHostKeyChecking=yes").unwrap_or_else(|| s.to_string()),
            ),
            (None, false) => cmd.env("GIT_SSH_COMMAND", s),
        };
    } else if in_app {
        let policy = if broker.is_some() { ASK_HOST_KEY } else { REFUSE_HOST_KEY };
        if let Some(c) = default_ssh_command(repo).and_then(|b| with_host_key_policy(&b, policy)) {
            cmd.env("GIT_SSH_COMMAND", c);
        }
    }
    let (Some(broker), Ok(shim)) = (broker, crate::askpass::shim_path()) else {
        return;
    };
    cmd.env("SSH_ASKPASS", shim)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env(PORT_ENV, broker.port.to_string())
        .env(TOKEN_ENV, &broker.token)
        .env(OPERATION_ENV, Uuid::new_v4().as_u128().to_le_bytes()[..4].iter().fold(0u32, |a, b| (a << 8) | u32::from(*b)).to_string());
    // ssh before 8.4 ignores SSH_ASKPASS_REQUIRE and won't use askpass without a
    // DISPLAY. It only tests that one is set.
    if std::env::var_os("DISPLAY").is_none() {
        cmd.env("DISPLAY", ":0");
    }
}

/// The shim's half: pass the prompt to the app and return its answer.
pub fn ask_broker(prompt: &str) -> Option<String> {
    let port: u16 = std::env::var(PORT_ENV).ok()?.parse().ok()?;
    let token = std::env::var(TOKEN_ENV).ok()?;
    #[cfg(unix)]
    let parent_pid = std::os::unix::process::parent_id();
    #[cfg(not(unix))]
    // No parent pid without a Windows API call, and 0 for everyone would read a
    // second connection as a wrong passphrase. One operation stands in for it: at
    // worst a recursive operation re-asks for the passphrase. See `answer_prompt_for`.
    let parent_pid = std::env::var(OPERATION_ENV)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    ask_at(port, &token, prompt, parent_pid)
}

fn ask_at(port: u16, token: &str, prompt: &str, parent_pid: u32) -> Option<String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(ANSWER_TIMEOUT + Duration::from_secs(30))).ok()?;
    let request = WireRequest {
        token: token.to_string(),
        prompt: prompt.to_string(),
        parent_pid,
    };
    let mut line = serde_json::to_string(&request).ok()?;
    line.push('\n');
    stream.write_all(line.as_bytes()).ok()?;
    let mut reply = String::new();
    BufReader::new(stream).read_line(&mut reply).ok()?;
    serde_json::from_str::<WireResponse>(&reply).ok()?.answer
}

/// What the decision needs from the outside world, so it's testable without a
/// window or a keychain.
pub(crate) trait PromptHost {
    fn ask(&self, event: PromptEvent) -> PromptAnswer;
    fn saved_secret(&self, name: &str) -> Option<String>;
    fn save_secret(&self, name: &str, secret: &str);
    fn delete_secret(&self, name: &str);
    fn audit(&self, line: &str);
}

/// Decide one prompt. An unknown prompt is refused here as well as in the shim.
pub(crate) fn answer_prompt(
    host: &dyn PromptHost,
    tried: &Mutex<HashSet<(u32, String)>>,
    prompt: &str,
    parent_pid: u32,
) -> Option<String> {
    answer_prompt_for(host, tried, prompt, parent_pid, cfg!(unix))
}

/// `per_process` says whether `parent_pid` really names one ssh. On Windows it names
/// an operation, and a second ssh in that operation asking for the same key looks
/// just like a retry. So there a repeat asks, but says nothing about the last answer
/// and keeps the saved secret: only a new remembered answer replaces it.
fn answer_prompt_for(
    host: &dyn PromptHost,
    tried: &Mutex<HashSet<(u32, String)>>,
    prompt: &str,
    parent_pid: u32,
    per_process: bool,
) -> Option<String> {
    match parse_ssh_prompt(prompt)? {
        SshPrompt::Passphrase { key_path } => {
            let name = secret_name(&key_path);
            let first_ask = tried
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert((parent_pid, key_path.clone()));
            if first_ask {
                if let Some(saved) = host.saved_secret(&name) {
                    return Some(saved);
                }
            } else if per_process {
                // ssh asked again, so the last answer was wrong. Don't keep it.
                host.delete_secret(&name);
            }
            let answer = host.ask(PromptEvent {
                id: Uuid::new_v4(),
                kind: "passphrase",
                key_path: Some(key_path.clone()),
                retry: !first_ask && per_process,
                host: None,
                key_type: None,
                fingerprint: None,
            });
            if !answer.accepted {
                return None;
            }
            let secret = answer.secret?;
            if answer.remember {
                host.save_secret(&name, &secret);
                host.audit(&format!("ssh.passphrase_saved key={key_path}"));
            }
            Some(secret)
        }
        SshPrompt::UnknownHost { host: name, key_type, fingerprint } => {
            let answer = host.ask(PromptEvent {
                id: Uuid::new_v4(),
                kind: "unknown_host",
                key_path: None,
                retry: false,
                host: Some(name.clone()),
                key_type: Some(key_type.clone()),
                fingerprint: Some(fingerprint.clone()),
            });
            if !answer.accepted {
                return None;
            }
            // ssh appends to known_hosts itself on this "yes", in the user's own
            // format and hashing setting, which is why we don't write that file.
            host.audit(&format!(
                "ssh.host_key_accepted host={name} type={key_type} fingerprint={fingerprint}"
            ));
            Some("yes".to_string())
        }
    }
}

struct AppHost(AppHandle);

impl PromptHost for AppHost {
    fn ask(&self, event: PromptEvent) -> PromptAnswer {
        let (tx, rx) = mpsc::channel();
        let pending = PENDING.get_or_init(Default::default);
        pending.lock().unwrap_or_else(|e| e.into_inner()).insert(event.id, tx);
        let id = event.id;
        let answer = if self.0.emit(EVENT_NAME, &event).is_ok() {
            rx.recv_timeout(ANSWER_TIMEOUT).unwrap_or_default()
        } else {
            PromptAnswer::default()
        };
        pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        answer
    }

    fn saved_secret(&self, name: &str) -> Option<String> {
        let cfg = config::load_or_init().ok()?;
        credentials::read(credentials::resolve_from_config(&cfg), name).ok()
    }

    fn save_secret(&self, name: &str, secret: &str) {
        if let Ok(cfg) = config::load_or_init() {
            let _ = credentials::store(credentials::resolve_from_config(&cfg), name, secret);
        }
    }

    fn delete_secret(&self, name: &str) {
        if let Ok(cfg) = config::load_or_init() {
            let _ = credentials::delete(credentials::resolve_from_config(&cfg), name);
        }
    }

    fn audit(&self, line: &str) {
        let _ = config::append_audit(line);
    }
}

fn serve_connection(stream: TcpStream, token: &str, host: &dyn PromptHost) {
    let tried = TRIED.get_or_init(Default::default);
    let mut reader = BufReader::new(&stream);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let Ok(request) = serde_json::from_str::<WireRequest>(&line) else {
        return;
    };
    let answer = (request.token == token)
        .then(|| answer_prompt(host, tried, &request.prompt, request.parent_pid))
        .flatten();
    if let Ok(mut reply) = serde_json::to_string(&WireResponse { answer }) {
        reply.push('\n');
        let mut out = &stream;
        let _ = out.write_all(reply.as_bytes());
    }
}

/// Start listening. Loopback with a per-launch token rather than a unix socket,
/// since this has to work the same on every platform; the token travels only in
/// the environment of the git processes we spawn.
pub fn start(app: AppHandle) -> std::io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    let token = Uuid::new_v4().to_string();
    let thread_token = token.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let token = thread_token.clone();
            let host = AppHost(app.clone());
            // One thread each: a waiting modal must not block the next prompt.
            std::thread::spawn(move || serve_connection(stream, &token, &host));
        }
    });
    let _ = BROKER.set(Broker { port, token });
    Ok(())
}

/// The modal's answer, sent to whichever prompt is waiting for `id`.
#[tauri::command]
pub fn answer_ssh_prompt(id: Uuid, answer: PromptAnswer) {
    if let Some(pending) = PENDING.get() {
        if let Some(tx) = pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
            let _ = tx.send(answer);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const UNKNOWN: &str = "The authenticity of host '[127.0.0.1]:2222 ([127.0.0.1]:2222)' can't be established.\n\
        ED25519 key fingerprint is SHA256:abcDEF123.\n\
        This key is not known by any other names.\n\
        Are you sure you want to continue connecting (yes/no/[fingerprint])? ";

    #[derive(Default)]
    struct FakeHost {
        answers: RefCell<Vec<PromptAnswer>>,
        asked: RefCell<Vec<PromptEvent>>,
        saved: RefCell<HashMap<String, String>>,
    }

    impl PromptHost for FakeHost {
        fn ask(&self, event: PromptEvent) -> PromptAnswer {
            self.asked.borrow_mut().push(event);
            self.answers.borrow_mut().pop().unwrap_or_default()
        }
        fn saved_secret(&self, name: &str) -> Option<String> {
            self.saved.borrow().get(name).cloned()
        }
        fn save_secret(&self, name: &str, secret: &str) {
            self.saved.borrow_mut().insert(name.into(), secret.into());
        }
        fn delete_secret(&self, name: &str) {
            self.saved.borrow_mut().remove(name);
        }
        fn audit(&self, _: &str) {}
    }

    #[test]
    fn only_the_two_known_prompts_parse() {
        assert_eq!(
            parse_ssh_prompt("Enter passphrase for key '/home/me/.ssh/id': "),
            Some(SshPrompt::Passphrase { key_path: "/home/me/.ssh/id".into() })
        );
        assert_eq!(
            parse_ssh_prompt(UNKNOWN),
            Some(SshPrompt::UnknownHost {
                host: "[127.0.0.1]:2222 ([127.0.0.1]:2222)".into(),
                key_type: "ED25519".into(),
                fingerprint: "SHA256:abcDEF123".into(),
            })
        );
        // Newer OpenSSH puts a colon after "is", and no full stop.
        let newer = UNKNOWN.replace("fingerprint is SHA256:abcDEF123.", "fingerprint is: SHA256:abcDEF123");
        assert_eq!(
            parse_ssh_prompt(&newer),
            Some(SshPrompt::UnknownHost {
                host: "[127.0.0.1]:2222 ([127.0.0.1]:2222)".into(),
                key_type: "ED25519".into(),
                fingerprint: "SHA256:abcDEF123".into(),
            })
        );
        for other in [
            "git@host's password: ",
            "(git@host) Password: ",
            "Enter PIN for 'key': ",
            "Password for 'https://h': ",
            "The authenticity of host 'h' can't be established.\nAre you sure? ",
            "",
        ] {
            assert_eq!(parse_ssh_prompt(other), None, "{other}");
        }
    }

    #[test]
    fn a_host_key_is_accepted_only_by_an_explicit_answer() {
        let tried = Mutex::new(HashSet::new());
        let host = FakeHost::default();
        assert_eq!(answer_prompt(&host, &tried, UNKNOWN, 1), None, "no answer means no");
        host.answers.borrow_mut().push(PromptAnswer { accepted: true, ..Default::default() });
        assert_eq!(answer_prompt(&host, &tried, UNKNOWN, 1).as_deref(), Some("yes"));
        assert_eq!(host.asked.borrow().len(), 2, "asked every time, never remembered");
    }

    #[test]
    fn without_a_process_identity_a_repeat_keeps_the_saved_passphrase() {
        let host = FakeHost::default();
        let tried = Mutex::new(HashSet::new());
        let prompt = "Enter passphrase for key '/k': ";
        host.save_secret(&secret_name("/k"), "right");
        assert_eq!(
            answer_prompt_for(&host, &tried, prompt, 7, false).as_deref(),
            Some("right")
        );
        answer_prompt_for(&host, &tried, prompt, 7, false);
        assert_eq!(host.saved_secret(&secret_name("/k")).as_deref(), Some("right"));
    }

    #[test]
    fn a_saved_passphrase_is_tried_once_then_dropped() {
        const PROMPT: &str = "Enter passphrase for key '/k': ";
        let tried = Mutex::new(HashSet::new());
        let host = FakeHost::default();
        host.saved.borrow_mut().insert(secret_name("/k"), "stale".into());
        assert_eq!(answer_prompt_for(&host, &tried, PROMPT, 7, true).as_deref(), Some("stale"));
        assert!(host.asked.borrow().is_empty());

        // The same ssh asks again: it was wrong.
        host.answers.borrow_mut().push(PromptAnswer {
            accepted: true,
            secret: Some("right".into()),
            remember: true,
        });
        assert_eq!(answer_prompt_for(&host, &tried, PROMPT, 7, true).as_deref(), Some("right"));
        assert!(host.asked.borrow()[0].retry);
        assert_eq!(host.saved.borrow().get(&secret_name("/k")).unwrap(), "right");

        // Another ssh in the same operation, say the next submodule, may use it.
        assert_eq!(answer_prompt_for(&host, &tried, PROMPT, 8, true).as_deref(), Some("right"));
    }

    #[test]
    fn not_remembering_means_not_saved() {
        let tried = Mutex::new(HashSet::new());
        let host = FakeHost::default();
        host.answers.borrow_mut().push(PromptAnswer {
            accepted: true,
            secret: Some("s".into()),
            remember: false,
        });
        answer_prompt(&host, &tried, "Enter passphrase for key '/k': ", 1);
        assert!(host.saved.borrow().is_empty());
    }

    #[test]
    fn interactive_command_replaces_batch_mode_and_pins_strict_checking() {
        assert_eq!(
            with_host_key_policy("ssh", ASK_HOST_KEY).as_deref(),
            Some("ssh -o StrictHostKeyChecking=ask")
        );
        // ssh keeps the first value, so ours has to precede the user's own.
        assert_eq!(
            with_host_key_policy("/usr/bin/ssh -o StrictHostKeyChecking=no -i k", ASK_HOST_KEY).as_deref(),
            Some("/usr/bin/ssh -o StrictHostKeyChecking=ask -o StrictHostKeyChecking=no -i k")
        );
        assert_eq!(with_host_key_policy("plink -batch", ASK_HOST_KEY), None);
        assert_eq!(with_host_key_policy("\"C:/Program Files/ssh.exe\" -v", ASK_HOST_KEY), None);
        let out = interactive_ssh_command("ssh -i '/k' -o IdentitiesOnly=yes -o BatchMode=yes");
        assert!(!out.contains("BatchMode"));
        assert!(out.contains("StrictHostKeyChecking=ask"));
        assert!(out.contains("PasswordAuthentication=no"));
    }

    /// The real thing, against a throwaway sshd on loopback. Skips where sshd isn't
    /// installed, the same posture as the LFS tests. It checks what the parser and
    /// the classifier were written from: ssh's actual words.
    #[cfg(unix)]
    #[test]
    fn real_ssh_asks_for_an_unknown_host_and_refuses_a_changed_one_unasked() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Child, Stdio};
        let sshd = ["/usr/sbin/sshd", "/usr/bin/sshd"]
            .into_iter()
            .find(|p| std::path::Path::new(p).exists());
        let Some(sshd) = sshd else {
            eprintln!("skipped: no sshd");
            return;
        };
        let dir = std::env::temp_dir().join(format!("gitsktop-ssh-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let keygen = |path: &std::path::Path, pass: &str| {
            let ok = Command::new("ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", pass, "-f"])
                .arg(path)
                .status()
                .unwrap()
                .success();
            assert!(ok);
        };
        let host_a = dir.join("host_a");
        let host_b = dir.join("host_b");
        let client_key = dir.join("id");
        keygen(&host_a, "");
        keygen(&host_b, "");
        keygen(&client_key, "right-pass");
        std::fs::copy(dir.join("id.pub"), dir.join("authorized")).unwrap();

        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        // Some, once sshd listens. None where it can't run here (e.g. a CI image whose
        // sshd wants a privilege-separation directory only root can make): skip then.
        let sshd_log = dir.join("sshd.log");
        let start_sshd = |host_key: &std::path::Path| -> Option<Child> {
            let mut child = Command::new(sshd)
                .args(["-D", "-e", "-p", &port.to_string(), "-o", "ListenAddress=127.0.0.1"])
                .args(["-o", "StrictModes=no", "-o", "UsePAM=no"])
                .arg("-o")
                .arg(format!("AuthorizedKeysFile={}", dir.join("authorized").display()))
                .arg("-o")
                .arg(format!("PidFile={}", dir.join("pid").display()))
                .arg("-h")
                .arg(host_key)
                .stdout(Stdio::null())
                .stderr(std::fs::File::create(&sshd_log).unwrap())
                .spawn()
                .unwrap();
            for _ in 0..50 {
                if TcpStream::connect(("127.0.0.1", port)).is_ok() {
                    return Some(child);
                }
                if child.try_wait().ok().flatten().is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = child.kill();
            let _ = child.wait();
            None
        };

        // An askpass that logs what it was asked and gives a fixed answer per kind.
        let log = dir.join("asked.log");
        let askpass = dir.join("askpass.sh");
        std::fs::write(
            &askpass,
            format!(
                "#!/bin/sh\nprintf '%s\\n---\\n' \"$1\" >> {log:?}\n\
                 case \"$1\" in Enter*) echo right-pass ;; *) echo yes ;; esac\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&askpass, std::fs::Permissions::from_mode(0o700)).unwrap();
        let known = dir.join("known_hosts");
        let connect = || {
            Command::new("sh")
                .arg("-c")
                .arg(format!(
                    "{} -F /dev/null -p {port} -o UserKnownHostsFile='{}' -o ConnectTimeout=5 \
                     \"$(id -un)\"@127.0.0.1 true",
                    interactive_ssh_command(&format!(
                        "ssh -i '{}' -o IdentitiesOnly=yes -o BatchMode=yes",
                        client_key.display()
                    )),
                    known.display(),
                ))
                .env("SSH_ASKPASS", &askpass)
                .env("SSH_ASKPASS_REQUIRE", "force")
                .env("DISPLAY", ":0")
                .stdin(Stdio::null())
                .output()
                .unwrap()
        };

        let Some(mut server) = start_sshd(&host_a) else {
            let why = std::fs::read_to_string(&sshd_log).unwrap_or_default();
            eprintln!("skipped: sshd would not start here: {}", why.trim());
            let _ = std::fs::remove_dir_all(&dir);
            return;
        };
        let _ = connect();
        let _ = server.kill();
        let _ = server.wait();
        let asked = std::fs::read_to_string(&log).unwrap_or_default();
        let prompts: Vec<&str> = asked.split("\n---\n").filter(|p| !p.is_empty()).collect();
        assert!(
            prompts.iter().any(|p| matches!(parse_ssh_prompt(p), Some(SshPrompt::UnknownHost { .. }))),
            "no parseable host prompt in: {asked}\nsshd said: {}",
            std::fs::read_to_string(&sshd_log).unwrap_or_default()
        );
        assert!(
            prompts.iter().any(|p| matches!(parse_ssh_prompt(p), Some(SshPrompt::Passphrase { .. }))),
            "no parseable passphrase prompt in: {asked}"
        );
        assert!(
            std::fs::read_to_string(&known).unwrap_or_default().contains("ssh-ed25519"),
            "ssh should have appended to known_hosts on the yes"
        );

        // Same address, different key.
        std::fs::remove_file(&log).unwrap();
        let mut server = start_sshd(&host_b).expect("sshd started once, so again");
        let out = connect();
        let _ = server.kill();
        let _ = server.wait();
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        assert!(!out.status.success(), "connected past a changed key: {stderr}");
        assert!(
            !std::fs::read_to_string(&log).unwrap_or_default().contains("authenticity"),
            "ssh must not offer to accept a changed key"
        );
        let (_, hint) = crate::git_cli::classify_git_failure(&stderr).expect("classified");
        assert!(
            matches!(hint, crate::error::AuthHint::SshHostKeyChanged),
            "got {hint:?} for: {stderr}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
