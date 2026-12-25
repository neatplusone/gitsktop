//! Terminal/shell auto-detection + launcher.
//!
//! Same shape as `editors/`: a `mod.rs` that owns the shared types and
//! the Tauri-exposed entry points, plus an OS-specific detector module
//! gated by `#[cfg(target_os = ...)]`.
//!
//! Each detected entry's `command` is a shell-words–encoded string that
//! contains the executable path plus any per-shell arguments needed for
//! "open at this working directory" behaviour. The literal token
//! `<PATH>` is substituted with the repo's working directory at launch
//! time. Examples:
//! - Linux gnome-terminal: `/usr/bin/gnome-terminal`
//! - macOS Terminal:       `open -b com.apple.Terminal <PATH>`
//! - Windows Git Bash:     `"C:\Program Files\Git\git-bash.exe" --cd=<PATH>`
//!
//! This means `prefs.shell` stays a single `Option<String>` (no schema
//! change) and the existing custom-command field still works — users can
//! paste any shell-words string.

use crate::error::{AppError, AppResult};
use std::path::PathBuf;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

// Re-export the same source classifier the editors picker uses, so the
// frontend renders one set of tags for both.
pub use super::editors::EditorSource as ShellSource;

#[derive(Debug, Clone, serde::Serialize)]
pub struct DetectedShell {
    /// Stable identifier (gnome-terminal, wt, git-bash, …).
    pub kind: String,
    pub display_name: String,
    /// Shell-words encoded command — executable + args + optional
    /// `<PATH>` placeholder. Safe to persist and feed back to
    /// `open_in_shell`.
    pub command: String,
    pub installed: bool,
    pub source: ShellSource,
}

#[tauri::command]
pub fn detect_shells() -> AppResult<Vec<DetectedShell>> {
    #[cfg(target_os = "linux")]
    let mut results = linux::detect();
    #[cfg(target_os = "macos")]
    let mut results = macos::detect();
    #[cfg(windows)]
    let mut results = windows::detect();
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let mut results: Vec<DetectedShell> = Vec::new();

    results.sort_by_key(|d| !d.installed);
    Ok(results)
}

#[tauri::command]
pub fn open_in_shell(command: String, working_dir: PathBuf) -> AppResult<()> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(AppError::Config("Shell command is empty".into()));
    }

    let tokens = shlex::split(trimmed)
        .ok_or_else(|| AppError::Config("Shell command has mismatched quotes".into()))?;
    let mut iter = tokens.into_iter();
    let bin = iter
        .next()
        .ok_or_else(|| AppError::Config("Shell command is empty".into()))?;

    let mut cmd = std::process::Command::new(&bin);
    for arg in iter {
        if arg == "<PATH>" {
            cmd.arg(&working_dir);
        } else {
            cmd.arg(arg);
        }
    }
    cmd.current_dir(&working_dir);

    // Spawn a new console on Windows so cmd.exe / powershell get a visible
    // window (the Tauri host is a GUI process, so children otherwise
    // inherit no console).
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        // CREATE_NEW_CONSOLE for cmd/powershell-style binaries; for GUI
        // terminals (wt.exe, alacritty.exe) DETACHED_PROCESS would also
        // work. CREATE_NEW_CONSOLE is harmless for both.
        let _ = DETACHED_PROCESS;
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }

    cmd.spawn()
        .map_err(|e| AppError::Config(format!("Couldn't launch shell: {e}")))?;
    Ok(())
}

/// Helper used by detector modules to build the persisted command string
/// from an executable path plus args. Quotes parts that contain
/// whitespace or quote characters.
#[allow(dead_code)] // used by per-OS modules
pub(super) fn build_command(executable: &str, args: &[&str]) -> String {
    let mut parts: Vec<String> = Vec::with_capacity(1 + args.len());
    parts.push(shell_quote(executable));
    for a in args {
        parts.push(shell_quote(a));
    }
    parts.join(" ")
}

#[allow(dead_code)]
fn shell_quote(s: &str) -> String {
    if s.is_empty() {
        return String::from("\"\"");
    }
    let needs_quoting = s
        .chars()
        .any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '\\');
    if needs_quoting {
        let escaped = s.replace('\\', "\\\\").replace('"', "\\\"");
        format!("\"{}\"", escaped)
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_then_split_preserves_tokens_with_spaces() {
        // A Windows-style path with spaces should survive a round-trip
        // through build_command + shlex::split.
        let cmd = build_command(
            r"C:\Program Files\Git\git-bash.exe",
            &["--cd=<PATH>"],
        );
        let parts = shlex::split(&cmd).expect("split");
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0], r"C:\Program Files\Git\git-bash.exe");
        assert_eq!(parts[1], "--cd=<PATH>");
    }

    #[test]
    fn build_then_split_handles_simple_path() {
        let cmd = build_command("/usr/bin/gnome-terminal", &[]);
        assert_eq!(cmd, "/usr/bin/gnome-terminal");
        let parts = shlex::split(&cmd).expect("split");
        assert_eq!(parts, vec!["/usr/bin/gnome-terminal".to_string()]);
    }

    #[test]
    fn macos_terminal_round_trip() {
        let cmd = build_command("open", &["-b", "com.apple.Terminal", "<PATH>"]);
        let parts = shlex::split(&cmd).expect("split");
        assert_eq!(parts, vec!["open", "-b", "com.apple.Terminal", "<PATH>"]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn print_detected_shells_for_inspection() {
        for s in linux::detect().iter().filter(|s| s.installed) {
            println!(
                "[shell] {} ({:?}) -> {}",
                s.display_name, s.source, s.command
            );
        }
    }
}
