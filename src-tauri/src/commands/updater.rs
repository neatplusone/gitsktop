//! In-app updates, off until a build is configured.
//!
//! Three things have to line up, and two of them only the owner of the signing
//! key can provide: see "Updater setup" in docs/DEVELOPMENT.md. A build with no public key
//! and endpoint compiled in reports `off`, so nothing is ever attempted and the
//! UI says why instead of an update check quietly doing nothing.
//!
//! Compile-time rather than `tauri.conf.json` so CI can leave them empty and still
//! produce a working build. `plugins.updater.pubkey` in that file is deliberately
//! an empty string: the plugin refuses to initialise (and the app refuses to
//! start) if the object is missing, even though these commands always supply the
//! real key per check.

use crate::config;
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const PUBKEY: Option<&str> = option_env!("GITSKTOP_UPDATER_PUBKEY");
const ENDPOINT: Option<&str> = option_env!("GITSKTOP_UPDATER_ENDPOINT");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Install {
    Dev,
    AppImage,
    Windows,
    /// Deb, rpm, or a binary with no bundle: the package manager owns these files.
    Packaged,
}

fn current_install() -> Install {
    use tauri::utils::config::BundleType;
    if cfg!(debug_assertions) {
        return Install::Dev;
    }
    if cfg!(windows) {
        // Only NSIS ships for Windows. An unmarked binary is still treated as one
        // because bundle-type patching under a cross-build isn't something to bet
        // the feature on, and the installer step reports its own failure.
        return match tauri::utils::platform::bundle_type() {
            Some(BundleType::Msi) => Install::Packaged,
            _ => Install::Windows,
        };
    }
    // $APPIMAGE is the file the updater would replace, so it decides, not the marker.
    if cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some() {
        return Install::AppImage;
    }
    Install::Packaged
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum UpdaterState {
    /// This build has no key or endpoint.
    Off,
    /// Configured, but this kind of install doesn't update itself.
    Unsupported,
    Ready,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdaterStatus {
    pub state: UpdaterState,
    /// Why, in a sentence the UI can show as it is.
    pub reason: String,
}

fn non_empty(v: Option<&str>) -> Option<&str> {
    v.map(str::trim).filter(|s| !s.is_empty())
}

fn assess(pubkey: Option<&str>, endpoint: Option<&str>, install: Install) -> UpdaterStatus {
    let off = |reason: &str| UpdaterStatus {
        state: UpdaterState::Off,
        reason: reason.to_string(),
    };
    let unsupported = |reason: &str| UpdaterStatus {
        state: UpdaterState::Unsupported,
        reason: reason.to_string(),
    };
    if install == Install::Dev {
        return off("Updates are off in development builds.");
    }
    let (Some(_), Some(endpoint)) = (non_empty(pubkey), non_empty(endpoint)) else {
        return off("This build wasn't configured for in-app updates. Download new versions from the Releases page.");
    };
    if !endpoint.starts_with("https://") || url::Url::parse(endpoint).is_err() {
        return off("This build's update address isn't a valid https URL, so updates are off.");
    }
    match install {
        Install::AppImage | Install::Windows => UpdaterStatus {
            state: UpdaterState::Ready,
            reason: format!("Checks {endpoint}"),
        },
        _ => unsupported(
            "This install is managed by your package manager. Update it the way you installed it.",
        ),
    }
}

#[derive(Default)]
pub struct PendingUpdate(pub Mutex<Option<Update>>);

#[derive(Debug, Clone, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub date: Option<String>,
}

fn status_now() -> UpdaterStatus {
    assess(PUBKEY, ENDPOINT, current_install())
}

#[tauri::command]
pub fn updater_status() -> UpdaterStatus {
    status_now()
}

fn err(prefix: &str, e: impl std::fmt::Display) -> AppError {
    AppError::Config(format!("{prefix}: {e}"))
}

/// `Ok(None)` is a real answer: the check worked and this is the newest version.
/// Anything that went wrong is an error, so it reaches the UI.
#[tauri::command]
pub async fn updater_check(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> AppResult<Option<UpdateInfo>> {
    let status = status_now();
    if status.state != UpdaterState::Ready {
        return Err(AppError::Config(status.reason));
    }
    let (Some(pubkey), Some(endpoint)) = (non_empty(PUBKEY), non_empty(ENDPOINT)) else {
        return Err(AppError::Config(status.reason));
    };
    let url = url::Url::parse(endpoint).map_err(|e| err("Bad update address", e))?;
    let updater = app
        .updater_builder()
        .pubkey(pubkey)
        .endpoints(vec![url])
        .map_err(|e| err("Bad update address", e))?
        .build()
        .map_err(|e| err("Couldn't set up the update check", e))?;
    let found = updater
        .check()
        .await
        .map_err(|e| err("Couldn't check for updates", e))?;
    let info = found.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current_version: u.current_version.clone(),
        notes: u.body.clone(),
        date: u.date.map(|d| d.to_string()),
    });
    let mut slot = pending
        .0
        .lock()
        .map_err(|_| AppError::Config("update state poisoned".into()))?;
    *slot = found;
    Ok(info)
}

/// Downloads, verifies the signature, installs, restarts. On Windows the installer
/// ends this process itself, so the restart below is only ever reached on Linux.
#[tauri::command]
pub async fn updater_install(app: AppHandle, pending: State<'_, PendingUpdate>) -> AppResult<()> {
    let update = {
        let mut slot = pending
            .0
            .lock()
            .map_err(|_| AppError::Config("update state poisoned".into()))?;
        slot.take()
    };
    let Some(update) = update else {
        return Err(AppError::Config(
            "There's no update ready to install. Check again.".into(),
        ));
    };
    config::append_audit(&format!("update.install {}", update.version))?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| err("Couldn't install the update", e))?;
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: Option<&str> = Some("pubkey");
    const URL: Option<&str> = Some("https://forge.example/o/r/releases/download/updater/latest.json");

    #[test]
    fn a_release_with_nothing_configured_is_off() {
        assert_eq!(assess(None, None, Install::AppImage).state, UpdaterState::Off);
    }

    #[test]
    fn empty_ci_secrets_count_as_not_configured() {
        // An absent Forgejo secret expands to an empty string, not to unset.
        assert_eq!(assess(Some(""), Some("  "), Install::AppImage).state, UpdaterState::Off);
        assert_eq!(assess(KEY, Some(""), Install::Windows).state, UpdaterState::Off);
        assert_eq!(assess(Some(""), URL, Install::Windows).state, UpdaterState::Off);
    }

    #[test]
    fn deb_and_rpm_never_update_themselves() {
        assert_eq!(assess(KEY, URL, Install::Packaged).state, UpdaterState::Unsupported);
    }

    #[test]
    fn appimage_and_nsis_are_ready_once_configured() {
        assert_eq!(assess(KEY, URL, Install::AppImage).state, UpdaterState::Ready);
        assert_eq!(assess(KEY, URL, Install::Windows).state, UpdaterState::Ready);
    }

    #[test]
    fn dev_builds_are_off_even_when_configured() {
        assert_eq!(assess(KEY, URL, Install::Dev).state, UpdaterState::Off);
    }

    #[test]
    fn a_plain_http_or_garbage_endpoint_is_off_rather_than_a_startup_failure() {
        assert_eq!(assess(KEY, Some("http://x.example/l.json"), Install::AppImage).state, UpdaterState::Off);
        assert_eq!(assess(KEY, Some("https://"), Install::AppImage).state, UpdaterState::Off);
    }

    #[test]
    fn every_status_says_why() {
        for s in [
            assess(None, None, Install::AppImage),
            assess(KEY, URL, Install::Packaged),
            assess(KEY, URL, Install::Dev),
            assess(KEY, URL, Install::AppImage),
        ] {
            assert!(!s.reason.is_empty());
        }
    }

    #[test]
    fn tauri_conf_can_initialise_the_plugin_without_enabling_artifacts() {
        // The plugin's config has a required `pubkey`; without the object the app
        // panics at startup. createUpdaterArtifacts would make `tauri build` demand
        // the private key and break CI wherever the secret is absent.
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert!(conf["plugins"]["updater"]["pubkey"].is_string());
        assert!(conf["bundle"].get("createUpdaterArtifacts").is_none());
    }
}
