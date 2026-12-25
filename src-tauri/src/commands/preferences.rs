use crate::commands::{editors, shells};
use crate::config::{self, Config, ConfigState, Preferences};
use crate::error::{AppError, AppResult};
use tauri::State;

/// Preference order for the first-launch auto-pick. Both detectors already
/// return installed entries first (stable sort), so "first installed" is a
/// reasonable fallback — but the declared order is historical, not
/// preferential. On Windows the editor table opens with Atom (discontinued)
/// and the shell table opens with `cmd`, which always resolves and would
/// therefore always win. These lists name the entry a user actually wants,
/// and anything not listed still falls back to first-installed.
const EDITOR_RANK: &[&str] = &[
    "vscode",
    "vscode-insiders",
    "vscodium",
    "cursor",
    "sublime",
    "zed",
];

#[cfg(windows)]
const SHELL_RANK: &[&str] = &[
    "windows-terminal",
    "powershell-core",
    "powershell",
    "git-bash",
    "cmd",
];
/// Linux/macOS detector order (gnome-terminal, konsole, … / Terminal first)
/// is already sensible, so first-installed wins there.
#[cfg(not(windows))]
const SHELL_RANK: &[&str] = &[];

/// `(kind, command, installed)` triples — the shared shape of `DetectedEditor`
/// and `DetectedShell` for ranking purposes.
fn pick_preferred(candidates: &[(String, String, bool)], rank: &[&str]) -> Option<String> {
    for want in rank {
        if let Some((_, command, _)) = candidates
            .iter()
            .find(|(kind, _, installed)| *installed && kind.as_str() == *want)
        {
            return Some(command.clone());
        }
    }
    candidates
        .iter()
        .find(|(_, _, installed)| *installed)
        .map(|(_, command, _)| command.clone())
}

/// One-time auto-pick of an external editor and a shell so a fresh install
/// isn't stuck with every "Open in editor" / "Open in shell" affordance
/// greyed out. Runs at most once per config (guarded by `tools_seeded`), so
/// the cost of the Windows registry sweep is paid a single time — and a user
/// who later picks "None" keeps it, because the flag is already set.
///
/// Detection failures are swallowed: a machine with nothing installed still
/// gets `tools_seeded = true` rather than re-sweeping on every launch.
fn seed_default_tools(cfg: &mut Config) {
    let mut picks: Vec<String> = Vec::new();

    if cfg.preferences.external_editor.is_none() {
        let candidates: Vec<(String, String, bool)> = editors::detect_editors()
            .unwrap_or_default()
            .into_iter()
            .map(|e| (e.kind, e.command, e.installed))
            .collect();
        if let Some(command) = pick_preferred(&candidates, EDITOR_RANK) {
            picks.push(format!("editor={command}"));
            cfg.preferences.external_editor = Some(command);
        }
    }

    if cfg.preferences.shell.is_none() {
        let candidates: Vec<(String, String, bool)> = shells::detect_shells()
            .unwrap_or_default()
            .into_iter()
            .map(|s| (s.kind, s.command, s.installed))
            .collect();
        if let Some(command) = pick_preferred(&candidates, SHELL_RANK) {
            picks.push(format!("shell={command}"));
            cfg.preferences.shell = Some(command);
        }
    }

    cfg.preferences.tools_seeded = true;
    // Deliberately non-fatal. `get_preferences` could previously only fail on a
    // poisoned mutex; letting a failed write bubble up would mean an unwritable
    // config dir now takes down the whole preferences load — and with it the
    // app's first paint. Seeding stays in memory for this session and simply
    // retries next launch.
    let saved = config::save(cfg);
    let _ = config::append_audit(&format!(
        "preferences.seed_tools {}{}",
        if picks.is_empty() {
            "none detected".to_string()
        } else {
            picks.join(" ")
        },
        match &saved {
            Ok(()) => String::new(),
            Err(e) => format!(" (not persisted: {e})"),
        }
    ));
}

#[tauri::command]
pub fn get_preferences(state: State<'_, ConfigState>) -> AppResult<Preferences> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    if !guard.preferences.tools_seeded {
        seed_default_tools(&mut guard);
    }
    Ok(guard.preferences.clone())
}

#[tauri::command]
pub fn set_preferences(
    state: State<'_, ConfigState>,
    mut preferences: Preferences,
) -> AppResult<Preferences> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
    // Sticky: once seeded, never un-seed. `tools_seeded` is `#[serde(default)]`,
    // so a caller that posts a Preferences object without the field would
    // deserialize it to `false` and make the next read re-seed over a
    // deliberate "None". Same stale-closure hazard the audit line below guards.
    preferences.tools_seeded = guard.preferences.tools_seeded || preferences.tools_seeded;
    let snapshot = guard.clone();
    guard.preferences = preferences.clone();
    let hooks_before = snapshot.preferences.run_git_hooks;
    config::save_or_restore(&mut guard, snapshot)?;
    crate::exec_policy::sync_from_config(&guard);
    if hooks_before != preferences.run_git_hooks {
        let _ = config::append_audit(&format!(
            "preferences.run_git_hooks {:?} -> {:?}",
            hooks_before, preferences.run_git_hooks
        ));
    }
    // Audit-log so a regression that silently overwrites prefs on startup
    // (e.g. a stale-closure caller sending DEFAULT_PREFS) is obvious in the
    // log — without this, set_preferences was the only config-mutating
    // command that left no trace.
    let _ = config::append_audit(&format!(
        "preferences.set theme={:?} blur_emails={} hint_mode={} onboarded={}",
        preferences.theme,
        preferences.blur_emails,
        preferences.hint_mode,
        preferences.onboarded,
    ));
    Ok(preferences)
}

/// OS-derived suggestion for the default "where new repos live" parent dir.
/// Returns the path as a string when `dirs::document_dir()` is available
/// (Linux/macOS/Windows in normal sessions), or `None` on the rare
/// platforms with no Documents folder. Used by Clone/New dialogs and the
/// Preferences pref-row placeholder when `Preferences.repos_base_dir`
/// is unset.
#[tauri::command]
pub fn default_repos_dir() -> AppResult<Option<String>> {
    Ok(config::default_repos_dir().map(|p| p.display().to_string()))
}

/// The directory holding config.json + audit.log, for the Help → Show
/// logs menu item (opened in the OS file manager via the opener plugin).
#[tauri::command]
pub fn config_dir_path() -> AppResult<String> {
    Ok(config::config_dir()?.display().to_string())
}

/// Monospace font families installed on this machine, for the diff-font
/// picker. Best-effort and soft-failing: the picker is a free-text field
/// with a suggestion list, so an empty result costs the user a little
/// typing rather than the feature.
///
/// Linux goes through fontconfig, which is the only cross-desktop answer.
/// macOS and Windows have no equivalent one-liner and are left to the
/// free-text field; wiring CoreText / DirectWrite here is a bigger job than
/// the picker is worth.
#[tauri::command]
pub fn list_monospace_fonts() -> AppResult<Vec<String>> {
    #[cfg(target_os = "linux")]
    {
        use crate::process_ext::CommandExt as _;
        use std::process::Command;
        // `:spacing=100` is fontconfig's constant-width class.
        let out = match Command::new("fc-list")
            .no_window()
            .args([":spacing=100", "family"])
            .output()
        {
            Ok(o) if o.status.success() => o,
            // fc-list missing (minimal container, non-fontconfig system) is
            // a normal state, not an error worth surfacing.
            _ => return Ok(Vec::new()),
        };
        let mut names: Vec<String> = String::from_utf8_lossy(&out.stdout)
            .lines()
            // A family line can list aliases comma-separated; the first is
            // the canonical name.
            .filter_map(|l| l.split(',').next())
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty())
            .collect();
        names.sort_by_key(|n| n.to_lowercase());
        // dedup_by, not dedup: the sort key is case-insensitive, so a plain
        // dedup (which compares the originals) leaves "Fira Code" next to
        // "fira code" in the list.
        names.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
        Ok(names)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(Vec::new())
    }
}
