//! Headless CLI surface for Gitsktop.
//!
//! Dispatched from `main.rs` before `tauri::Builder` ever runs — so the
//! webview / OAuth listener / Mutex<Config> singleton are never spun up
//! when the binary is invoked as a CLI. Subcommands load config from disk
//! and the system keychain directly and exit with conventional codes.
//!
//! Subcommands:
//!
//!   gitsktop push [--dry-run] [--all-stacks] [--repo <name>] [BRANCH...]
//!   gitsktop credential <get|store|erase>
//!
//! Two more start or reach the GUI rather than running headless, and only ever
//! prefill a dialog or switch to a repository already in a workspace:
//!
//!   gitsktop open <path>
//!   gitsktop clone <url>
//!
//! Top-level flags: `--version`, `--help`. Any other unknown flag exits 2.

pub mod credential;
pub mod discovery;
pub mod output;
pub mod push;

use serde::Serialize;
use std::path::{Component, Path, PathBuf};

/// What a command line asks the GUI to do. It never performs the action:
/// `open` selects a known repository or prefills Add Local, `clone` prefills
/// Clone, and either way changing anything takes a click.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CliIntent {
    Open { path: PathBuf },
    Clone { url: String },
}

/// Read a full argv (program name first) against the invoking process's
/// working directory. `Ok(None)` means a plain launch. Used for both the cold
/// start and a second instance's argv, whose `cwd` is not ours.
pub fn parse_gui_intent(argv: &[String], cwd: &Path) -> Result<Option<CliIntent>, String> {
    let sub = argv.get(1).map(String::as_str);
    if !matches!(sub, Some("open") | Some("clone")) {
        return Ok(None);
    }
    let sub = sub.unwrap_or_default();
    let arg = match &argv[2..] {
        [one] => one.as_str(),
        [] => return Err(format!("{sub} needs one argument")),
        _ => return Err(format!("{sub} takes one argument")),
    };
    match sub {
        "open" => {
            if arg.is_empty() || arg.starts_with('-') {
                return Err(format!(
                    "not a path: {arg} (write ./{arg} for a folder with that name)"
                ));
            }
            let path = Path::new(arg);
            let joined = if path.is_absolute() {
                path.to_path_buf()
            } else if cwd.is_absolute() {
                cwd.join(path)
            } else {
                return Err(format!("can't resolve {arg}: no working directory"));
            };
            Ok(Some(CliIntent::Open {
                path: settle_open_path(&joined),
            }))
        }
        _ => {
            validate_clone_url(arg)?;
            Ok(Some(CliIntent::Clone {
                url: arg.to_string(),
            }))
        }
    }
}

/// `.` can go without touching the disk, so `gitsktop open .` reads as a folder
/// name in the dialog. `..` can't: under a symlink it means the link target's
/// parent, so `link/../repo` is not `repo` beside the link. Only the filesystem can
/// answer, so such a path is resolved there when it exists and otherwise kept
/// as written. Not on Windows, where canonicalizing yields a `\\?\` path that git
/// and the dialog handle badly; there the `..` stays for the OS to resolve.
fn settle_open_path(path: &Path) -> PathBuf {
    let kept: PathBuf = path.components().collect();
    if cfg!(unix) && kept.components().any(|c| c == Component::ParentDir) {
        return std::fs::canonicalize(&kept).unwrap_or(kept);
    }
    kept
}

/// Only the transports a person pastes from a forge. This is what keeps out
/// `ext::sh -c …` and `file::…`, which git would happily run or read, and a
/// leading `-`, which git would read as an option.
pub fn validate_clone_url(url: &str) -> Result<(), String> {
    let refuse = |why: &str| Err(format!("can't clone {url}: {why}"));
    if url.is_empty() || url.starts_with('-') {
        return refuse("not a URL");
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return refuse("it contains whitespace or control characters");
    }
    if url.contains("::") {
        return refuse("git transport helpers are not allowed");
    }
    let host_is_valid =
        |host: &str| !host.is_empty() && !host.starts_with('-') && !host.contains(['/', '\\']);
    if let Some((scheme, rest)) = url.split_once("://") {
        if !matches!(scheme, "https" | "http" | "ssh") {
            return refuse("only https, http, ssh and user@host:path URLs are allowed");
        }
        let Some((authority, path)) = rest.split_once('/') else {
            return refuse("it has no repository path");
        };
        let host = authority.rsplit('@').next().unwrap_or_default();
        if !host_is_valid(host) || path.is_empty() {
            return refuse("it has no valid host and repository path");
        }
        return Ok(());
    }
    // scp-like: [user@]host:path, with no slash before the colon.
    let Some((authority, path)) = url.split_once(':') else {
        return refuse("only https, http, ssh and user@host:path URLs are allowed");
    };
    let (user, host) = match authority.rsplit_once('@') {
        Some((user, host)) => (Some(user), host),
        None => (None, authority),
    };
    // `C:\repo` and `c:repo` are drive paths on Windows, not hosts.
    let is_drive = user.is_none() && host.len() == 1;
    if user.is_some_and(|u| u.is_empty() || u.starts_with('-'))
        || !host_is_valid(host)
        || is_drive
        || path.is_empty()
        || path.starts_with('-')
    {
        return refuse("only https, http, ssh and user@host:path URLs are allowed");
    }
    Ok(())
}

pub fn dispatch_push(args: &[String]) -> ! {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_push_help();
        std::process::exit(0);
    }
    match parse_push(args) {
        Ok(opts) => push::run(opts),
        Err(e) => {
            eprintln!("gitsktop push: {e}\n");
            print_push_help();
            std::process::exit(2);
        }
    }
}

pub fn dispatch_credential(args: &[String]) -> ! {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print_credential_help();
        std::process::exit(0);
    }
    let action = match args.first() {
        Some(a) => a.as_str(),
        None => {
            eprintln!("gitsktop credential: missing action (use get|store|erase)\n");
            print_credential_help();
            std::process::exit(2);
        }
    };
    credential::run(action);
}

fn parse_push(args: &[String]) -> Result<push::PushOpts, String> {
    let mut opts = push::PushOpts {
        dry_run: false,
        all_stacks: false,
        repo_name: None,
        branches: Vec::new(),
    };
    let mut iter = args.iter();
    while let Some(a) = iter.next() {
        match a.as_str() {
            "--dry-run" => opts.dry_run = true,
            "--all-stacks" => opts.all_stacks = true,
            "--repo" => {
                let v = iter
                    .next()
                    .ok_or_else(|| "--repo requires a value".to_string())?;
                opts.repo_name = Some(v.clone());
            }
            s if s.starts_with("--") => return Err(format!("unknown flag: {s}")),
            s => opts.branches.push(s.to_string()),
        }
    }
    if opts.all_stacks && !opts.branches.is_empty() {
        return Err("cannot combine --all-stacks with explicit branch names".into());
    }
    Ok(opts)
}

pub fn print_help() {
    println!(
        "gitsktop — Tauri GUI + headless CLI for git operations

Usage (CLI mode):
  gitsktop push [--dry-run] [--all-stacks] [--repo <name>] [BRANCH...]
      Push branches using the same credentials the GUI uses. Auto-sets
      upstream on first push. One line per branch outcome:
        PUSHED <branch> <sha> -> origin/<branch>
        UP-TO-DATE <branch>
        WOULD-PUSH <branch> <sha> -> origin/<branch>    (with --dry-run)
      Stops on first failure. Never prompts; stdin is unused.

  gitsktop credential <get|store|erase>
      git-credential helper. Configure once with:
        git config --global credential.helper '!gitsktop credential'
      After that, plain `git push` over HTTPS reuses Gitsktop's keychain.
      OAuth tokens are refreshed transparently when near expiry.

  gitsktop open <path>
      Open the GUI on the repository containing <path>. If no workspace has
      it yet, shows Add Local Repository with the path filled in.

  gitsktop clone <url>
      Open the GUI's Clone dialog with <url> filled in. Nothing is cloned
      until you click. https, http, ssh and user@host:path URLs only.

  gitsktop --version
  gitsktop --help

With no subcommand, gitsktop launches the GUI."
    );
}

fn print_push_help() {
    println!(
        "gitsktop push — push branches using Gitsktop's stored credentials.

Usage:
  gitsktop push                         push current branch
  gitsktop push BRANCH [BRANCH...]      push named branches in order
  gitsktop push --all-stacks            push every local branch
  gitsktop push --repo <name>           target a different workspace repo
  gitsktop push --dry-run [BRANCH...]   show what would push; do nothing

Output (one line per branch outcome):
  PUSHED <branch> <sha7> -> origin/<branch>
  UP-TO-DATE <branch>
  WOULD-PUSH <branch> <sha7> -> origin/<branch>
  ERROR <branch> <scheme>:<hint> (operation=push, remote=<url>)

Exit codes:
  0   all branches succeeded
  1   a push failed
  2   bad usage"
    );
}

fn print_credential_help() {
    println!(
        "gitsktop credential — git-credential helper protocol.

Usage:
  gitsktop credential get      respond to `git credential fill`
  gitsktop credential store    no-op (Gitsktop owns its credentials)
  gitsktop credential erase    no-op (Gitsktop owns its credentials)

Configure once:
  git config --global credential.helper '!gitsktop credential'

After that, plain `git push` Just Works using whatever Gitsktop identity
matches the requested host. If multiple identities match the same host and
you're not inside a workspace repo, the first identity in insertion order
wins (deterministic but blunt — set per-repo overrides in the GUI if you
need disambiguation)."
    );
}

#[cfg(test)]
mod gui_intent_tests {
    use super::*;

    fn argv(args: &[&str]) -> Vec<String> {
        std::iter::once("gitsktop")
            .chain(args.iter().copied())
            .map(String::from)
            .collect()
    }

    fn parse(args: &[&str]) -> Result<Option<CliIntent>, String> {
        parse_gui_intent(&argv(args), Path::new("/home/u/project"))
    }

    fn open(path: &str) -> Result<Option<CliIntent>, String> {
        Ok(Some(CliIntent::Open { path: path.into() }))
    }

    #[test]
    fn a_plain_launch_has_no_intent() {
        assert_eq!(parse(&[]), Ok(None));
        assert_eq!(parse(&["some-file"]), Ok(None));
    }

    #[test]
    fn open_resolves_against_the_invoking_cwd() {
        assert_eq!(parse(&["open", "."]), open("/home/u/project"));
        assert_eq!(parse(&["open", "src/deep"]), open("/home/u/project/src/deep"));
        // Doesn't exist here, so it can't be resolved and must stay as written.
        assert_eq!(parse(&["open", "../other"]), open("/home/u/project/../other"));
        assert_eq!(parse(&["open", "/abs/repo"]), open("/abs/repo"));
        assert_eq!(
            parse_gui_intent(&argv(&["open", "x"]), Path::new("/second/instance")),
            open("/second/instance/x")
        );
    }

    #[cfg(unix)]
    #[test]
    fn parent_components_are_resolved_through_symlinks() {
        let dir = std::env::temp_dir().join(format!("gitsktop-cli-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("home")).unwrap();
        std::fs::create_dir_all(dir.join("srv/projects/subdir")).unwrap();
        std::fs::create_dir_all(dir.join("srv/projects/repo")).unwrap();
        // The decoy a lexical `..` would land on.
        std::fs::create_dir_all(dir.join("home/repo")).unwrap();
        std::os::unix::fs::symlink(dir.join("srv/projects/subdir"), dir.join("home/link")).unwrap();
        let root = dir.canonicalize().unwrap();

        let through_link = root.join("home/link/../repo");
        let absolute = parse(&["open", through_link.to_str().unwrap()]);
        let relative = parse_gui_intent(&argv(&["open", "../repo"]), &root.join("home/link"));
        let want = Ok(Some(CliIntent::Open {
            path: root.join("srv/projects/repo"),
        }));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(absolute, want);
        assert_eq!(relative, want);
    }

    #[test]
    fn bad_usage_is_an_error() {
        assert!(parse(&["open"]).is_err());
        assert!(parse(&["open", "a", "b"]).is_err());
        assert!(parse(&["open", "--flag"]).is_err());
        assert!(parse(&["clone"]).is_err());
        assert!(parse(&["clone", "https://h/r", "extra"]).is_err());
        assert!(parse_gui_intent(&argv(&["open", "rel"]), Path::new("")).is_err());
    }

    #[test]
    fn accepted_clone_urls() {
        for url in [
            "https://github.com/o/r.git",
            "http://localhost:3000/o/r",
            "https://user:tok@host/o/r",
            "ssh://git@host:2222/o/r.git",
            "git@github.com:o/r.git",
            "host.example:o/r",
        ] {
            assert_eq!(
                parse(&["clone", url]),
                Ok(Some(CliIntent::Clone { url: url.into() })),
                "{url}"
            );
        }
    }

    #[test]
    fn rejected_clone_urls() {
        for url in [
            "ext::sh -c touch% /tmp/pwn",
            "ext::sh",
            "file::/etc",
            "fd::3",
            "file:///etc/passwd",
            "git://host/o/r",
            "ftp://host/o/r",
            "HTTPS://host/o/r",
            "git+ssh://host/o/r",
            "--upload-pack=touch",
            "-oProxyCommand=x",
            "ssh://-oProxyCommand=x/r",
            "git@-oProxyCommand=x:r",
            "host:-path",
            "/local/path",
            "./relative",
            "dir/with:colon",
            "C:\\\\repo",
            "c:repo",
            "https://host",
            "https://host/",
            "",
            "https://host/o r",
            "https://host/o\nr",
        ] {
            assert!(parse(&["clone", url]).is_err(), "{url:?} was accepted");
        }
    }
}
