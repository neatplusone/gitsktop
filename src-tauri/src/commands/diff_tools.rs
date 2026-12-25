//! Diff/merge tool detection + `git mergetool` launcher.
//!
//! Unlike the editor detector (per-OS install-site walking), merge tools are
//! driven through git's own `--tool=<name>` machinery, so detection only needs
//! to know whether each tool's binary is on PATH. Curated list of the tools git
//! knows how to invoke.

use crate::error::{AppError, AppResult};
use crate::git_cli;
use std::path::PathBuf;
use std::process::Stdio;

#[derive(Debug, Clone, serde::Serialize)]
pub struct DetectedDiffTool {
    /// git `mergetool --tool=<name>` value; also the picker's stored `command`.
    pub kind: String,
    pub command: String,
    pub display_name: String,
    pub installed: bool,
}

/// (git tool name, binary to probe on PATH, display name).
const TOOLS: &[(&str, &str, &str)] = &[
    ("meld", "meld", "Meld"),
    ("kdiff3", "kdiff3", "KDiff3"),
    ("vscode", "code", "VS Code"),
    ("smerge", "smerge", "Sublime Merge"),
    ("vimdiff", "vim", "Vim (vimdiff)"),
    ("nvimdiff", "nvim", "Neovim (nvimdiff)"),
    ("kompare", "kompare", "Kompare"),
    ("p4merge", "p4merge", "P4Merge"),
    ("bc", "bcompare", "Beyond Compare"),
    ("opendiff", "opendiff", "FileMerge (opendiff)"),
    ("tortoisemerge", "TortoiseMerge", "TortoiseMerge"),
    ("winmerge", "WinMergeU", "WinMerge"),
    ("diffmerge", "diffmerge", "DiffMerge"),
];

/// Whether `bin` is found on PATH (appends Windows executable extensions).
fn on_path(bin: &str) -> bool {
    let path = match std::env::var_os("PATH") {
        Some(p) => p,
        None => return false,
    };
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT".into())
            .split(';')
            .map(|s| s.to_string())
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(&path) {
        for ext in &exts {
            if dir.join(format!("{bin}{ext}")).is_file() {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
pub fn detect_diff_tools() -> AppResult<Vec<DetectedDiffTool>> {
    let mut out: Vec<DetectedDiffTool> = TOOLS
        .iter()
        .map(|(tool, bin, name)| DetectedDiffTool {
            kind: tool.to_string(),
            command: tool.to_string(),
            display_name: name.to_string(),
            installed: on_path(bin),
        })
        .collect();
    // Installed first, then the rest in declaration order.
    out.sort_by_key(|d| !d.installed);
    Ok(out)
}

/// Launch the configured merge tool on a conflicted file via `git mergetool`.
/// Fire-and-forget: git mergetool runs the GUI, waits for it, and stages the
/// resolved file itself; the app's focus-return refresh then picks up the
/// resolution (no need to block a command thread for the whole GUI session).
///
/// A known tool name (single token) goes through `--tool=<name>`; a value with
/// whitespace or a path separator is treated as a custom command, injected as a
/// one-off `mergetool.gitsktop.cmd` via `-c` so the user's gitconfig is never
/// mutated.
#[tauri::command]
pub fn merge_with_tool(repo: PathBuf, file: String, tool: String) -> AppResult<()> {
    let tool = tool.trim();
    if tool.is_empty() {
        return Err(AppError::Config("No merge tool configured".into()));
    }
    let is_custom =
        tool.contains(char::is_whitespace) || tool.contains('/') || tool.contains('\\');
    let mut cmd = git_cli::git_in(&repo);
    cmd.stdin(Stdio::null());
    if is_custom {
        cmd.arg("-c").arg(format!("mergetool.gitsktop.cmd={tool}"));
        cmd.arg("-c").arg("mergetool.gitsktop.trustExitCode=false");
        cmd.args(["mergetool", "--tool=gitsktop", "-y", "--"]).arg(&file);
    } else {
        cmd.arg("mergetool")
            .arg(format!("--tool={tool}"))
            .args(["-y", "--"])
            .arg(&file);
    }
    cmd.spawn()
        .map_err(|e| AppError::Config(format!("Couldn't launch merge tool: {e}")))?;
    crate::config::append_audit(&format!(
        "mergetool {} file={} tool={}",
        repo.display(),
        file,
        tool
    ))?;
    Ok(())
}
