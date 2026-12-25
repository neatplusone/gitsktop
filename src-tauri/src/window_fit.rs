//! Keeps a saved window size that no screen could show from being restored.
//!
//! `tauri-plugin-window-state` saves the window's size in physical pixels and
//! restores it on the next start. On Linux/Wayland with a scaled screen the size
//! can come back larger than it was saved, and the larger size is then saved
//! again, so it grows on every restart (seen: 11456x6800 on 1920x1080 screens,
//! four times a 2864x1700 window). The window then opens far bigger than the
//! screen and, once maximized, its restored size is unusable.
//!
//! This plugin runs before window-state's own setup, which is where that plugin
//! reads its file, and shrinks any saved size that is larger than the largest
//! connected screen. It only ever makes a size smaller, never moves a window
//! and keeps the maximized flag, so a sane file is left untouched.

use serde_json::Value;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime};

/// Must match `tauri_plugin_window_state::DEFAULT_FILENAME`; lib.rs keeps the
/// default file name, and the test below pins the two together.
const STATE_FILE: &str = ".window-state.json";

/// A shrunk window takes up at most this share of the largest screen, so it
/// opens with its edges in view rather than exactly filling the screen.
const FIT_PERCENT: u64 = 90;

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("window-fit")
        .setup(|app, _api| {
            // Never fatal: at worst the window opens with the size it saved.
            if let Err(e) = fit_saved_state(app) {
                eprintln!("[gitsktop] window size check skipped: {e}");
            }
            Ok(())
        })
        .build()
}

fn fit_saved_state<R: Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    let path = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join(STATE_FILE);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Ok(()); // first start, or nothing saved yet
    };
    let largest = app
        .available_monitors()
        .map_err(|e| e.to_string())?
        .iter()
        .map(|m| (m.size().width, m.size().height))
        .fold(None, |acc: Option<(u32, u32)>, (w, h)| {
            Some(acc.map_or((w, h), |(aw, ah)| (aw.max(w), ah.max(h))))
        });
    let Some(screen) = largest else {
        return Ok(()); // no screen reported: nothing to measure against
    };
    if let Some(fixed) = fit_state_json(&text, screen) {
        std::fs::write(&path, fixed).map_err(|e| e.to_string())?;
        let _ = crate::config::append_audit(&format!(
            "window-fit: saved window size larger than every screen, shrunk to fit {}x{}",
            screen.0, screen.1
        ));
    }
    Ok(())
}

/// The state file with every window that is larger than `screen` shrunk to fit,
/// or `None` when nothing needs changing (or the file is not what we expect,
/// in which case window-state decides what to do with it).
fn fit_state_json(text: &str, screen: (u32, u32)) -> Option<String> {
    let mut states: Value = serde_json::from_str(text).ok()?;
    let mut changed = false;
    for state in states.as_object_mut()?.values_mut() {
        let Some(state) = state.as_object_mut() else { continue };
        let (Some(w), Some(h)) = (
            state.get("width").and_then(Value::as_u64),
            state.get("height").and_then(Value::as_u64),
        ) else {
            continue;
        };
        if let Some((fw, fh)) = fit_size((w, h), (u64::from(screen.0), u64::from(screen.1))) {
            state.insert("width".into(), fw.into());
            state.insert("height".into(), fh.into());
            changed = true;
        }
    }
    changed.then(|| serde_json::to_string_pretty(&states).ok()).flatten()
}

/// `None` if `size` fits on `screen`, else each side that is too long cut to
/// `FIT_PERCENT` of the screen's.
fn fit_size((w, h): (u64, u64), (sw, sh): (u64, u64)) -> Option<(u64, u64)> {
    if sw == 0 || sh == 0 || (w <= sw && h <= sh) {
        return None;
    }
    let cap = |side: u64, screen: u64| {
        if side > screen {
            screen * FIT_PERCENT / 100
        } else {
            side
        }
    };
    Some((cap(w, sw), cap(h, sh)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_name_matches_the_window_state_plugin() {
        assert_eq!(STATE_FILE, tauri_plugin_window_state::DEFAULT_FILENAME);
    }

    #[test]
    fn a_size_that_fits_is_left_alone() {
        assert_eq!(fit_size((1280, 820), (1920, 1080)), None);
        assert_eq!(fit_size((1920, 1080), (1920, 1080)), None);
    }

    #[test]
    fn only_the_sides_that_are_too_long_are_cut() {
        assert_eq!(fit_size((11456, 6800), (1920, 1080)), Some((1728, 972)));
        assert_eq!(fit_size((2500, 800), (1920, 1080)), Some((1728, 800)));
        assert_eq!(fit_size((800, 1500), (1920, 1080)), Some((800, 972)));
    }

    #[test]
    fn a_screen_reported_as_empty_changes_nothing() {
        assert_eq!(fit_size((11456, 6800), (0, 0)), None);
    }

    const GROWN: &str = r#"{
  "main": {
    "width": 11456,
    "height": 6800,
    "x": 0,
    "y": 0,
    "prev_x": 0,
    "prev_y": 0,
    "maximized": true,
    "visible": true,
    "decorated": true,
    "fullscreen": false
  }
}"#;

    #[test]
    fn the_grown_file_is_shrunk_and_keeps_everything_else() {
        let fixed = fit_state_json(GROWN, (1920, 1080)).expect("should change");
        let v: Value = serde_json::from_str(&fixed).unwrap();
        let main = &v["main"];
        assert_eq!(main["width"], 1728);
        assert_eq!(main["height"], 972);
        assert_eq!(main["maximized"], true);
        assert_eq!(main["x"], 0);
        assert_eq!(main["visible"], true);
    }

    #[test]
    fn a_sane_file_is_not_rewritten() {
        let sane = GROWN.replace("11456", "1280").replace("6800", "820");
        assert_eq!(fit_state_json(&sane, (1920, 1080)), None);
    }

    #[test]
    fn an_unexpected_file_is_not_touched() {
        assert_eq!(fit_state_json("not json", (1920, 1080)), None);
        assert_eq!(fit_state_json("[1,2]", (1920, 1080)), None);
        assert_eq!(fit_state_json(r#"{"main": {"width": "big"}}"#, (1920, 1080)), None);
    }
}
