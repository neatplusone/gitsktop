//! Editor auto-detection + launcher.
//!
//! Detection is OS-specific:
//! - Linux: hardcoded install-site paths (snap/flatpak/Toolbox/distro) with
//!   a `which` fallback for custom builds.
//! - macOS: Spotlight bundle-ID lookup via `mdfind`.
//! - Windows: registry HKLM/HKCU Uninstall keys with a JetBrains Toolbox
//!   fallback (cfg-gated; uses the `winreg` crate).
//!
//! Each channel/edition is its own entry, so "Visual Studio Code" and
//! "Visual Studio Code (Insiders)" can both show in the picker.

use crate::error::{AppError, AppResult};
use std::path::{Path, PathBuf};

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

#[derive(Debug, Clone, serde::Serialize)]
pub struct DetectedEditor {
    /// Stable identifier (vscode, vscode-insiders, intellij-ce, …).
    pub kind: String,
    /// User-facing name, includes the channel/edition (e.g. "Visual Studio
    /// Code (Insiders)").
    pub display_name: String,
    /// Absolute path. Safe to persist and pass back to `open_in_editor`.
    /// For uninstalled editors we still fill a sensible binary-name
    /// placeholder so the picker can show a row.
    pub command: String,
    pub installed: bool,
    /// Best-effort `<bin> --version` first line. Linux-only — macOS apps
    /// don't have a uniform version surface and Windows queries the
    /// registry's DisplayVersion instead (not wired yet).
    pub version: Option<String>,
    /// Where the editor was found. Drives the small `(snap)` / `(flatpak)`
    /// / etc. tag in the Preferences picker.
    pub source: EditorSource,
    /// True for Windows `.cmd` shims — the launcher routes through
    /// `cmd /C` so the shim's quoting works.
    pub uses_shell: bool,
}

// Some variants are only constructed on specific OSes (Registry on Windows,
// Bundle on macOS, Snap/Flatpak/Toolbox/Path on Linux). On any single
// target some are unused; that's expected.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EditorSource {
    /// Found in `$PATH` via `which` (Linux only).
    Path,
    /// `/snap/bin/*` (Linux).
    Snap,
    /// `/var/lib/flatpak/...` or `~/.local/share/flatpak/...` (Linux).
    Flatpak,
    /// JetBrains Toolbox script (Linux or Windows).
    Toolbox,
    /// Resolved from the Windows registry.
    Registry,
    /// macOS `.app` bundle path.
    Bundle,
}

#[tauri::command]
pub fn detect_editors() -> AppResult<Vec<DetectedEditor>> {
    #[cfg(target_os = "linux")]
    let mut results = linux::detect();
    #[cfg(target_os = "macos")]
    let mut results = macos::detect();
    #[cfg(windows)]
    let mut results = windows::detect();
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    let mut results: Vec<DetectedEditor> = Vec::new();

    // Installed first, then the rest in declaration order.
    results.sort_by_key(|d| !d.installed);
    Ok(results)
}

#[tauri::command]
pub fn open_in_editor(command: String, target_path: PathBuf) -> AppResult<()> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return Err(AppError::Config("Editor command is empty".into()));
    }

    // macOS .app bundle → Launch Services via `open -a`.
    #[cfg(target_os = "macos")]
    if trimmed.ends_with(".app") {
        std::process::Command::new("open")
            .arg("-a")
            .arg(trimmed)
            .arg(&target_path)
            .spawn()
            .map_err(|e| AppError::Config(format!("Couldn't launch editor: {e}")))?;
        return Ok(());
    }

    // Windows .cmd shim (typical for JetBrains Toolbox + VS Code bin
    // scripts) → spawn via cmd /C so the shim's quoting / batch logic runs.
    #[cfg(windows)]
    if trimmed.to_ascii_lowercase().ends_with(".cmd") {
        std::process::Command::new("cmd")
            .arg("/C")
            .arg(trimmed)
            .arg(&target_path)
            .spawn()
            .map_err(|e| AppError::Config(format!("Couldn't launch editor: {e}")))?;
        return Ok(());
    }

    let (bin, args) = resolve_editor_invocation(trimmed, &target_path)?;
    let mut cmd = std::process::Command::new(&bin);
    cmd.args(&args);
    cmd.spawn()
        .map_err(|e| AppError::Config(format!("Couldn't launch editor: {e}")))?;
    Ok(())
}

/// Resolve the persisted editor command into (binary, argv), substituting
/// the target for `<PATH>` — appended as the last argument when no
/// placeholder is present.
///
/// The persisted value is either a bare executable path (every detector
/// stores it unquoted, and it may contain spaces) or a user-typed command
/// with flags. The literal-path check must run before tokenisation:
/// shlex uses POSIX quoting, which would split spaced paths and eat the
/// backslashes in Windows paths.
fn resolve_editor_invocation(
    command: &str,
    target: &Path,
) -> AppResult<(String, Vec<std::ffi::OsString>)> {
    if Path::new(command).is_file() {
        return Ok((command.to_string(), vec![target.as_os_str().to_owned()]));
    }
    let tokens = shlex::split(command)
        .ok_or_else(|| AppError::Config("Editor command has mismatched quotes".into()))?;
    let mut iter = tokens.into_iter();
    let bin = iter
        .next()
        .ok_or_else(|| AppError::Config("Editor command is empty".into()))?;
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    let mut placed = false;
    for arg in iter {
        if arg == "<PATH>" {
            args.push(target.as_os_str().to_owned());
            placed = true;
        } else {
            args.push(arg.into());
        }
    }
    if !placed {
        args.push(target.as_os_str().to_owned());
    }
    Ok((bin, args))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> PathBuf {
        PathBuf::from("/repo/file.txt")
    }

    #[test]
    fn bare_executable_path_with_spaces_stays_one_token() {
        // A detector-persisted path may contain spaces and is never quoted;
        // it must be recognised as the binary, not split.
        let dir = std::env::temp_dir().join(format!("gitsktop editors {}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("my editor");
        std::fs::write(&exe, "").unwrap();
        let cmd = exe.to_string_lossy().to_string();
        let (bin, args) = resolve_editor_invocation(&cmd, &target()).unwrap();
        assert_eq!(bin, cmd);
        assert_eq!(args, vec![target().as_os_str().to_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_command_with_flags_appends_target_last() {
        let (bin, args) = resolve_editor_invocation("code --new-window", &target()).unwrap();
        assert_eq!(bin, "code");
        assert_eq!(args.len(), 2);
        assert_eq!(args[0], "--new-window");
        assert_eq!(args[1], target().as_os_str());
    }

    #[test]
    fn quoted_spaced_binary_in_custom_command() {
        let (bin, args) =
            resolve_editor_invocation("'/opt/My Editor/bin/editor' --wait", &target()).unwrap();
        assert_eq!(bin, "/opt/My Editor/bin/editor");
        assert_eq!(args[0], "--wait");
        assert_eq!(args[1], target().as_os_str());
    }

    #[test]
    fn path_placeholder_positions_the_target() {
        let (bin, args) =
            resolve_editor_invocation("editor --open <PATH> --wait", &target()).unwrap();
        assert_eq!(bin, "editor");
        assert_eq!(args[0], "--open");
        assert_eq!(args[1], target().as_os_str());
        assert_eq!(args[2], "--wait");
    }

    #[test]
    fn mismatched_quotes_error_instead_of_garbage() {
        assert!(resolve_editor_invocation("editor 'unclosed", &target()).is_err());
    }
}
