//! macOS terminal detection via Spotlight bundle-ID lookup (`mdfind`).
//!
//! Two launch strategies:
//! - **Bundle launch** for terminal apps that respect Launch Services
//!   directory-open semantics (Terminal.app, iTerm2, Hyper, PowerShell
//!   Core, Tabby, Warp): `open -b <bundle> <PATH>`.
//! - **Direct executable** for terminals that need a per-app
//!   working-directory flag (Kitty, Alacritty, WezTerm). We spawn the
//!   binary inside the `.app` bundle's `Contents/MacOS/` with the right
//!   flag plus `<PATH>`.

use super::{build_command, DetectedShell, ShellSource};
use std::path::Path;

enum LaunchKind {
    /// `open -b <bundle_id> <PATH>`.
    OpenBundle(&'static str),
    /// Spawn `<app>/Contents/MacOS/<exe>` with the given args; `<PATH>`
    /// is substituted at launch time.
    InternalExe {
        executable: &'static str,
        args: &'static [&'static str],
    },
}

struct MacShell {
    kind: &'static str,
    display_name: &'static str,
    bundle_ids: &'static [&'static str],
    launch: LaunchKind,
}

const SHELLS: &[MacShell] = &[
    MacShell {
        kind: "terminal",
        display_name: "Terminal",
        bundle_ids: &["com.apple.Terminal"],
        launch: LaunchKind::OpenBundle("com.apple.Terminal"),
    },
    MacShell {
        kind: "iterm2",
        display_name: "iTerm2",
        bundle_ids: &["com.googlecode.iterm2"],
        launch: LaunchKind::OpenBundle("com.googlecode.iterm2"),
    },
    MacShell {
        kind: "hyper",
        display_name: "Hyper",
        bundle_ids: &["co.zeit.hyper"],
        launch: LaunchKind::OpenBundle("co.zeit.hyper"),
    },
    MacShell {
        kind: "powershell-core",
        display_name: "PowerShell Core",
        bundle_ids: &["com.microsoft.powershell"],
        launch: LaunchKind::OpenBundle("com.microsoft.powershell"),
    },
    MacShell {
        kind: "kitty",
        display_name: "Kitty",
        bundle_ids: &["net.kovidgoyal.kitty"],
        launch: LaunchKind::InternalExe {
            executable: "kitty",
            args: &["--single-instance", "--directory", "<PATH>"],
        },
    },
    MacShell {
        kind: "alacritty",
        display_name: "Alacritty",
        bundle_ids: &["org.alacritty", "io.alacritty"],
        launch: LaunchKind::InternalExe {
            executable: "alacritty",
            args: &["--working-directory", "<PATH>"],
        },
    },
    MacShell {
        kind: "tabby",
        display_name: "Tabby",
        bundle_ids: &["org.tabby"],
        launch: LaunchKind::InternalExe {
            executable: "Tabby",
            args: &["open", "<PATH>"],
        },
    },
    MacShell {
        kind: "wezterm",
        display_name: "WezTerm",
        bundle_ids: &["com.github.wez.wezterm"],
        launch: LaunchKind::InternalExe {
            executable: "wezterm",
            args: &["start", "--cwd", "<PATH>"],
        },
    },
    MacShell {
        kind: "warp",
        display_name: "Warp",
        bundle_ids: &["dev.warp.Warp-Stable"],
        launch: LaunchKind::OpenBundle("dev.warp.Warp-Stable"),
    },
];

pub fn detect() -> Vec<DetectedShell> {
    let mut out = Vec::with_capacity(SHELLS.len());
    for s in SHELLS {
        let app_path = s.bundle_ids.iter().find_map(|id| find_by_bundle_id(id));

        let (command, installed) = match (&s.launch, app_path.as_deref()) {
            (LaunchKind::OpenBundle(bid), Some(_)) => (
                build_command("open", &["-b", bid, "<PATH>"]),
                true,
            ),
            (LaunchKind::OpenBundle(bid), None) => (
                build_command("open", &["-b", bid, "<PATH>"]),
                false,
            ),
            (LaunchKind::InternalExe { executable, args }, Some(app)) => {
                let exec_path = format!("{}/Contents/MacOS/{}", app, executable);
                (build_command(&exec_path, args), true)
            }
            (LaunchKind::InternalExe { executable, .. }, None) => {
                (build_command(executable, &[]), false)
            }
        };

        out.push(DetectedShell {
            kind: s.kind.to_string(),
            display_name: s.display_name.to_string(),
            command,
            installed,
            source: ShellSource::Bundle,
        });
    }
    out
}

fn find_by_bundle_id(id: &str) -> Option<String> {
    let query = format!("kMDItemCFBundleIdentifier == '{}'", id);
    let out = std::process::Command::new("mdfind")
        .arg(&query)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if Path::new(trimmed).exists() {
            return Some(trimmed.to_string());
        }
    }
    None
}
