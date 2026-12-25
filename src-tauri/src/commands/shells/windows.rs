//! Windows shell detection via the registry + known LocalAppData paths.
//!
//! Mirrors the entries GitHub Desktop probes in
//! `app/src/lib/shells/win32.ts`: Cmd, PowerShell, PowerShell Core,
//! Hyper, Git Bash, Cygwin, WSL, Alacritty, Windows Terminal, Fluent
//! Terminal. Each one resolves to an executable + the per-shell args
//! string that "open this working directory" needs.
//!
//! Launching uses the shared `open_in_shell` helper in `mod.rs`, which
//! sets `current_dir` and adds `CREATE_NEW_CONSOLE` so cmd/powershell
//! get a visible window.

use super::{build_command, DetectedShell, ShellSource};
use std::path::PathBuf;
use winreg::enums::*;
use winreg::RegKey;

struct Detected {
    kind: &'static str,
    display_name: &'static str,
    command: Option<String>,
}

pub fn detect() -> Vec<DetectedShell> {
    let entries = [
        Detected {
            kind: "cmd",
            display_name: "Command Prompt",
            command: detect_cmd(),
        },
        Detected {
            kind: "powershell",
            display_name: "PowerShell",
            command: detect_powershell(),
        },
        Detected {
            kind: "powershell-core",
            display_name: "PowerShell Core",
            command: detect_powershell_core(),
        },
        Detected {
            kind: "hyper",
            display_name: "Hyper",
            command: detect_hyper(),
        },
        Detected {
            kind: "git-bash",
            display_name: "Git Bash",
            command: detect_git_bash(),
        },
        Detected {
            kind: "cygwin",
            display_name: "Cygwin",
            command: detect_cygwin(),
        },
        Detected {
            kind: "wsl",
            display_name: "WSL",
            command: detect_wsl(),
        },
        Detected {
            kind: "alacritty",
            display_name: "Alacritty",
            command: detect_alacritty(),
        },
        Detected {
            kind: "windows-terminal",
            display_name: "Windows Terminal",
            command: detect_windows_terminal(),
        },
        Detected {
            kind: "fluent-terminal",
            display_name: "Fluent Terminal",
            command: detect_fluent_terminal(),
        },
    ];

    entries
        .into_iter()
        .map(|d| {
            let installed = d.command.is_some();
            let command = d.command.unwrap_or_else(|| d.kind.to_string());
            DetectedShell {
                kind: d.kind.to_string(),
                display_name: d.display_name.to_string(),
                command,
                installed,
                source: ShellSource::Registry,
            }
        })
        .collect()
}

fn detect_cmd() -> Option<String> {
    // %COMSPEC% is always set on Windows; fall back to the default if not.
    let exe = std::env::var("ComSpec")
        .ok()
        .filter(|p| PathBuf::from(p).exists())
        .or_else(|| {
            let win = std::env::var("WINDIR").unwrap_or_else(|_| String::from("C:\\Windows"));
            let p = format!("{}\\System32\\cmd.exe", win);
            if PathBuf::from(&p).exists() {
                Some(p)
            } else {
                None
            }
        })?;
    Some(build_command(&exe, &[]))
}

fn detect_powershell() -> Option<String> {
    let path = app_paths_default("PowerShell.exe", true)?;
    Some(build_command(&path, &[]))
}

fn detect_powershell_core() -> Option<String> {
    let path = app_paths_default("pwsh.exe", false)?;
    // PowerShell Core respects -WorkingDirectory.
    Some(build_command(&path, &["-WorkingDirectory", "<PATH>"]))
}

fn detect_hyper() -> Option<String> {
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey(r"Software\Classes\Directory\Background\shell\Hyper\command")
        .ok()?;
    let raw: String = key.get_value("").ok()?;
    // The value looks like `"<install>\app-x.x.x\Hyper.exe" "%V"` —
    // extract the first quoted segment.
    let exe = raw
        .split('"')
        .find(|s| s.to_ascii_lowercase().ends_with("hyper.exe"))?;
    if !PathBuf::from(exe).exists() {
        return None;
    }
    Some(build_command(exe, &[]))
}

fn detect_git_bash() -> Option<String> {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm.open_subkey(r"SOFTWARE\GitForWindows").ok()?;
    let install: String = key.get_value("InstallPath").ok()?;
    let exe = PathBuf::from(&install).join("git-bash.exe");
    if !exe.exists() {
        return None;
    }
    let exe_str = exe.to_string_lossy().into_owned();
    // Git Bash uses --cd= to set the working directory.
    Some(build_command(&exe_str, &["--cd=<PATH>"]))
}

fn detect_cygwin() -> Option<String> {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let path = hklm
        .open_subkey(r"SOFTWARE\Cygwin\setup")
        .ok()
        .and_then(|k| k.get_value::<String, _>("rootdir").ok())
        .or_else(|| {
            hklm.open_subkey(r"SOFTWARE\WOW6432Node\Cygwin\setup")
                .ok()
                .and_then(|k| k.get_value::<String, _>("rootdir").ok())
        })?;
    let exe = PathBuf::from(&path).join(r"bin\mintty.exe");
    if !exe.exists() {
        return None;
    }
    Some(build_command(&exe.to_string_lossy(), &[]))
}

fn detect_wsl() -> Option<String> {
    let win = std::env::var("WINDIR").unwrap_or_else(|_| String::from("C:\\Windows"));
    let wsl = PathBuf::from(format!("{}\\System32\\wsl.exe", win));
    if !wsl.exists() {
        return None;
    }
    Some(build_command(&wsl.to_string_lossy(), &[]))
}

fn detect_alacritty() -> Option<String> {
    let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
    let key = hkcr
        .open_subkey(r"Directory\Background\shell\Open Alacritty here")
        .ok()?;
    let icon: String = key.get_value("Icon").ok()?;
    if !PathBuf::from(&icon).exists() {
        return None;
    }
    Some(build_command(&icon, &["--working-directory", "<PATH>"]))
}

fn detect_windows_terminal() -> Option<String> {
    let local = std::env::var("LOCALAPPDATA").ok()?;
    let wt = PathBuf::from(&local).join(r"Microsoft\WindowsApps\wt.exe");
    if !wt.exists() {
        return None;
    }
    // `-d .` opens with the launcher's cwd; current_dir is already set.
    Some(build_command(&wt.to_string_lossy(), &["-d", "."]))
}

fn detect_fluent_terminal() -> Option<String> {
    let local = std::env::var("LOCALAPPDATA").ok()?;
    let exe = PathBuf::from(&local).join(r"Microsoft\WindowsApps\flute.exe");
    if !exe.exists() {
        return None;
    }
    Some(build_command(&exe.to_string_lossy(), &["new"]))
}

/// Read the `(default)` value of
/// `HKLM\Software\Microsoft\Windows\CurrentVersion\App Paths\<exe>`.
/// `expand_systemroot` rewrites a leading `%SystemRoot%` since some
/// machines store it un-expanded (legacy quirk PowerShell exhibits).
fn app_paths_default(exe: &str, expand_systemroot: bool) -> Option<String> {
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let key = hklm
        .open_subkey(format!(
            r"Software\Microsoft\Windows\CurrentVersion\App Paths\{}",
            exe
        ))
        .ok()?;
    let raw: String = key.get_value("").ok()?;
    let expanded = if expand_systemroot {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| String::from("C:\\Windows"));
        raw.replacen("%SystemRoot%", &root, 1)
    } else {
        raw
    };
    if PathBuf::from(&expanded).exists() {
        Some(expanded)
    } else {
        None
    }
}
