//! Linux terminal detection.
//!
//! Modern Linux terminals (gnome-terminal, konsole, alacritty, kitty,
//! wezterm, foot, tilix, xterm, …) inherit the parent process's working
//! directory and start their default shell there, so we don't need any
//! per-terminal arg quirks — just spawn the binary with the right
//! current_dir.

use super::{build_command, DetectedShell, ShellSource};

struct LinuxShell {
    kind: &'static str,
    display_name: &'static str,
    candidates: &'static [&'static str],
}

const SHELLS: &[LinuxShell] = &[
    LinuxShell {
        kind: "gnome-terminal",
        display_name: "GNOME Terminal",
        candidates: &["gnome-terminal"],
    },
    LinuxShell {
        kind: "konsole",
        display_name: "Konsole",
        candidates: &["konsole"],
    },
    LinuxShell {
        kind: "alacritty",
        display_name: "Alacritty",
        candidates: &["alacritty"],
    },
    LinuxShell {
        kind: "kitty",
        display_name: "Kitty",
        candidates: &["kitty"],
    },
    LinuxShell {
        kind: "wezterm",
        display_name: "WezTerm",
        candidates: &["wezterm"],
    },
    LinuxShell {
        kind: "tilix",
        display_name: "Tilix",
        candidates: &["tilix"],
    },
    LinuxShell {
        kind: "foot",
        display_name: "foot",
        candidates: &["foot"],
    },
    LinuxShell {
        kind: "xfce4-terminal",
        display_name: "Xfce Terminal",
        candidates: &["xfce4-terminal"],
    },
    LinuxShell {
        kind: "mate-terminal",
        display_name: "MATE Terminal",
        candidates: &["mate-terminal"],
    },
    LinuxShell {
        kind: "tilda",
        display_name: "Tilda",
        candidates: &["tilda"],
    },
    LinuxShell {
        kind: "terminator",
        display_name: "Terminator",
        candidates: &["terminator"],
    },
    LinuxShell {
        kind: "xterm",
        display_name: "xterm",
        candidates: &["xterm"],
    },
];

pub fn detect() -> Vec<DetectedShell> {
    let mut out = Vec::with_capacity(SHELLS.len());
    for s in SHELLS {
        let resolved = s.candidates.iter().find_map(|c| which(c));
        let installed = resolved.is_some();
        let exec = resolved.unwrap_or_else(|| s.candidates[0].to_string());
        out.push(DetectedShell {
            kind: s.kind.to_string(),
            display_name: s.display_name.to_string(),
            command: build_command(&exec, &[]),
            installed,
            source: ShellSource::Path,
        });
    }
    out
}

fn which(cmd: &str) -> Option<String> {
    let out = std::process::Command::new("which").arg(cmd).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}
