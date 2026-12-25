//! Credential-store health probes + Linux recovery helpers.
//!
//! Phase 1 of the credential-store UX work. Provides:
//!
//! - `precheck_credential_store` — a frontend-callable round-trip probe
//!   the sign-in modal runs before any OAuth/PAT/UserPass write hits the
//!   keyring. See `keyring_store::self_test` for the probe's exact scope
//!   (and what it deliberately doesn't catch).
//! - `launch_seahorse` — best-effort spawn of Seahorse (or the flatpak
//!   equivalent) so the modal's "Open Seahorse" button can guide the user
//!   to unlock or create their Login keyring. Returns `false` if no
//!   install was found, letting the UI fall back to install hints
//!   without a second `is_installed` round-trip.

use crate::config::{self, AuthMethod, ConfigState, CredentialBackend};
use crate::credentials;
use crate::error::{AppError, AppResult};
use crate::process_ext::CommandExt as _;
use serde::Serialize;
use std::path::Path;
use std::process::Command;
use std::sync::OnceLock;
use tauri::State;

#[derive(serde::Serialize)]
pub struct CredentialStoreStatus {
    pub ok: bool,
    pub reason: Option<String>,
}

#[tauri::command]
pub fn precheck_credential_store(
    state: State<'_, ConfigState>,
) -> AppResult<CredentialStoreStatus> {
    // Probe whichever backend the user has actually chosen — if they
    // opted into encrypted-file or in-memory storage, the banner should
    // not fire over a missing system keyring.
    let backend = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        credentials::resolve_from_config(&guard)
    };
    match credentials::self_test(backend) {
        Ok(()) => Ok(CredentialStoreStatus {
            ok: true,
            reason: None,
        }),
        Err(AppError::Config(msg)) => {
            let bucket = classify_precheck_reason(&msg);
            let detail = sanitize_detail(&msg);
            let _ = config::append_audit(&format!(
                "credential_store.precheck_failed backend={:?} reason={bucket} detail={detail}",
                backend
            ));
            Ok(CredentialStoreStatus {
                ok: false,
                reason: Some(msg),
            })
        }
        // self_test only emits AppError::Config today; treat other variants
        // as IPC plumbing failures and propagate to the frontend's catch.
        Err(other) => Err(other),
    }
}

fn classify_precheck_reason(msg: &str) -> &'static str {
    if msg.starts_with("keyring write probe failed")
        || msg.starts_with("encrypted_file write probe failed")
    {
        "write_failed"
    } else if msg.starts_with("keyring read-back probe failed")
        || msg.starts_with("encrypted_file read-back probe failed")
    {
        "read_back_failed"
    } else if msg.starts_with("keyring round-trip probe mismatch")
        || msg.starts_with("encrypted_file round-trip probe mismatch")
    {
        "mismatch"
    } else {
        "unknown"
    }
}

fn sanitize_detail(msg: &str) -> String {
    // Collapse whitespace so the audit log stays one-token-per-field.
    msg.split_whitespace().collect::<Vec<_>>().join("_")
}

#[tauri::command]
pub fn launch_seahorse() -> AppResult<bool> {
    if let Some((program, args)) = resolve_seahorse_launch() {
        match Command::new(&program).no_window().args(&args).spawn() {
            Ok(_) => {
                let _ = config::append_audit(&format!(
                    "credential_store.launch_seahorse result=ok path={}",
                    sanitize_detail(&program)
                ));
                Ok(true)
            }
            Err(e) => {
                let _ = config::append_audit(&format!(
                    "credential_store.launch_seahorse result=spawn_failed path={} detail={}",
                    sanitize_detail(&program),
                    sanitize_detail(&e.to_string())
                ));
                Err(AppError::Config(format!(
                    "failed to launch Seahorse ({}): {}",
                    program, e
                )))
            }
        }
    } else {
        let _ = config::append_audit("credential_store.launch_seahorse result=not_found");
        Ok(false)
    }
}

fn resolve_seahorse_launch() -> Option<(String, Vec<String>)> {
    if let Some(path) = which("seahorse") {
        return Some((path, vec![]));
    }
    for candidate in &["/usr/bin/seahorse", "/usr/local/bin/seahorse"] {
        if Path::new(candidate).exists() {
            return Some(((*candidate).to_string(), vec![]));
        }
    }
    if flatpak_app_installed("org.gnome.seahorse.Application") {
        return Some((
            "flatpak".to_string(),
            vec!["run".to_string(), "org.gnome.seahorse.Application".to_string()],
        ));
    }
    None
}

fn which(cmd: &str) -> Option<String> {
    let out = Command::new("which").no_window().arg(cmd).output().ok()?;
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

fn flatpak_app_installed(app_id: &str) -> bool {
    let Ok(out) = Command::new("flatpak").no_window().arg("info").arg(app_id).output() else {
        return false;
    };
    out.status.success()
}

/// Phase 2: distro detection so the credential-store banner can suggest a
/// distro-appropriate one-click install. Reading /etc/os-release is the
/// freedesktop-standard way; we classify the `ID` / `ID_LIKE` fields into
/// the four families that have a `seahorse + libsecret` package available
/// from their default repos. Anything we don't recognise falls back to
/// `Unknown` and the banner hides the install button (the user can still
/// click "Open Seahorse" if they have it installed via another channel).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DistroFamily {
    Debian,
    Fedora,
    Arch,
    Suse,
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
pub struct LinuxDistroInfo {
    pub family: DistroFamily,
    pub id: String,
    pub pretty_name: String,
}

static CACHED_DISTRO: OnceLock<LinuxDistroInfo> = OnceLock::new();

#[tauri::command]
pub fn detect_linux_distro() -> AppResult<LinuxDistroInfo> {
    if let Some(info) = CACHED_DISTRO.get() {
        return Ok(info.clone());
    }
    let info = read_os_release().unwrap_or_else(|| LinuxDistroInfo {
        family: DistroFamily::Unknown,
        id: String::new(),
        pretty_name: String::new(),
    });
    let _ = CACHED_DISTRO.set(info.clone());
    Ok(info)
}

fn read_os_release() -> Option<LinuxDistroInfo> {
    let raw = std::fs::read_to_string("/etc/os-release").ok()?;
    let mut id = String::new();
    let mut id_like = String::new();
    let mut pretty_name = String::new();
    for line in raw.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let v = v.trim().trim_matches('"');
        match k.trim() {
            "ID" => id = v.to_ascii_lowercase(),
            "ID_LIKE" => id_like = v.to_ascii_lowercase(),
            "PRETTY_NAME" => pretty_name = v.to_string(),
            _ => {}
        }
    }
    let family = classify_distro(&id, &id_like);
    Some(LinuxDistroInfo {
        family,
        id,
        pretty_name,
    })
}

fn classify_distro(id: &str, id_like: &str) -> DistroFamily {
    let candidates = [id, id_like];
    for c in candidates {
        if c.split_whitespace().any(|t| {
            matches!(
                t,
                "debian" | "ubuntu" | "linuxmint" | "pop" | "raspbian" | "elementary"
            )
        }) {
            return DistroFamily::Debian;
        }
        if c.split_whitespace().any(|t| {
            matches!(
                t,
                "fedora" | "rhel" | "centos" | "rocky" | "almalinux" | "amzn" | "ol"
            )
        }) {
            return DistroFamily::Fedora;
        }
        if c.split_whitespace()
            .any(|t| matches!(t, "arch" | "manjaro" | "endeavouros" | "garuda"))
        {
            return DistroFamily::Arch;
        }
        if c.split_whitespace()
            .any(|t| matches!(t, "opensuse" | "suse" | "sles" | "opensuse-leap" | "opensuse-tumbleweed"))
        {
            return DistroFamily::Suse;
        }
    }
    DistroFamily::Unknown
}

#[derive(Debug, Clone, Serialize)]
pub struct PkexecInstallResult {
    pub command: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run `pkexec <pkgmgr> install <packages…>` for the given distro family.
/// Returns the captured outcome. `audit_prefix` is the per-caller audit
/// log tag (e.g. `"credential_store"` or `"git_health"`) so the same
/// helper can serve multiple install flows without losing the trail.
///
/// Unknown distros return `AppError::Config` rather than guessing a
/// command; callers should hide their install button when
/// `LinuxDistroInfo::family == DistroFamily::Unknown`.
pub fn run_pkexec_install(
    family: DistroFamily,
    packages: &[&str],
    audit_prefix: &str,
) -> AppResult<PkexecInstallResult> {
    let (program, args): (&str, Vec<&str>) = match family {
        DistroFamily::Debian => {
            let mut v = vec!["apt-get", "install", "-y"];
            v.extend_from_slice(packages);
            ("pkexec", v)
        }
        DistroFamily::Fedora => {
            let mut v = vec!["dnf", "install", "-y"];
            v.extend_from_slice(packages);
            ("pkexec", v)
        }
        DistroFamily::Arch => {
            let mut v = vec!["pacman", "-S", "--noconfirm"];
            v.extend_from_slice(packages);
            ("pkexec", v)
        }
        DistroFamily::Suse => {
            let mut v = vec!["zypper", "install", "-y"];
            v.extend_from_slice(packages);
            ("pkexec", v)
        }
        DistroFamily::Unknown => {
            return Err(AppError::Config(
                "no install command for unknown distro".into(),
            ));
        }
    };
    let pretty = format!("{} {}", program, args.join(" "));
    let _ = config::append_audit(&format!(
        "{}.install_attempt distro={:?} command={}",
        audit_prefix,
        family,
        sanitize_detail(&pretty)
    ));
    let out = Command::new(program)
        .no_window()
        .args(&args)
        .output()
        .map_err(|e| {
            let _ = config::append_audit(&format!(
                "{}.install_spawn_failed detail={}",
                audit_prefix,
                sanitize_detail(&e.to_string())
            ));
            AppError::Config(format!("could not spawn {}: {}", program, e))
        })?;
    let exit_code = out.status.code();
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    let _ = config::append_audit(&format!(
        "{}.install_result success={} exit_code={}",
        audit_prefix,
        out.status.success(),
        exit_code.map(|c| c.to_string()).unwrap_or_else(|| "<signal>".into()),
    ));
    Ok(PkexecInstallResult {
        command: pretty,
        exit_code,
        stdout,
        stderr,
    })
}

/// Phase 2: one-click install of `seahorse + libsecret-tools` (or the
/// distro-equivalent libsecret package) so the user's Login keyring can
/// be created and unlocked. Spawns `pkexec` to open a polkit graphical
/// prompt for elevation — no terminal required.
///
/// Unknown distros return an error rather than guessing a command; the
/// banner hides the install button in that case.
#[tauri::command]
pub fn install_keyring_packages(family: DistroFamily) -> AppResult<PkexecInstallResult> {
    let packages: &[&str] = match family {
        DistroFamily::Debian | DistroFamily::Suse => {
            &["seahorse", "libsecret-tools", "gnome-keyring"]
        }
        DistroFamily::Fedora | DistroFamily::Arch => {
            &["seahorse", "libsecret", "gnome-keyring"]
        }
        DistroFamily::Unknown => {
            return Err(AppError::Config(
                "no install command for unknown distro — open Seahorse manually instead".into(),
            ));
        }
    };
    run_pkexec_install(family, packages, "credential_store")
}

/// Outcome of `repair_default_keyring`.
#[derive(Debug, Clone, Serialize)]
pub struct KeyringRepairResult {
    /// What the repair did: `"created"`, `"unlocked"`, or `"already_ok"`.
    pub action: String,
    /// Post-repair round-trip probe of the system-keyring backend.
    pub ok: bool,
    pub reason: Option<String>,
}

/// Phase 4 of the credential-store recovery UX: instead of telling the
/// user to open Seahorse and create a keyring by hand, do it over the
/// Secret Service D-Bus API (same `dbus-secret-service` crate the
/// `keyring` backend already links). Three cases:
///
/// - No `default` collection — fresh installs, minimal desktops,
///   i3/sway sessions: `CreateCollection` under the `default` alias.
///   The daemon shows its own "choose a password" dialog; if a
///   collection with that alias appears concurrently, the spec says the
///   existing one is returned, so this is idempotent.
/// - Default collection exists but is locked (pitfall 7a in docs/DEVELOPMENT.md —
///   libsecret silently writes to the transient session collection and
///   secrets vanish on restart): `Unlock`, which pops the daemon's
///   unlock dialog.
/// - Already unlocked: report `already_ok` (the probe failure was
///   something else; the returned probe result says whether it cleared).
///
/// The daemon is D-Bus-activatable, so this works right after a
/// gnome-keyring install with no logout. Prompts time out after 5
/// minutes so a walked-away dialog can't wedge the command forever.
#[tauri::command]
pub fn repair_default_keyring() -> AppResult<KeyringRepairResult> {
    #[cfg(target_os = "linux")]
    {
        use dbus_secret_service::{EncryptionType, Error as SsError, SecretService};

        fn map_prompt(what: &str, e: SsError) -> AppError {
            match e {
                SsError::Prompt => AppError::Config(format!(
                    "The keyring {what} prompt was dismissed or timed out — nothing was changed."
                )),
                other => AppError::Config(format!("Keyring {what} failed: {other}")),
            }
        }

        // Plain session: no secrets cross this connection (collection
        // management only), and Plain avoids the crypto-feature variants.
        let ss = SecretService::connect_with_max_prompt_timeout(EncryptionType::Plain, 300)
            .map_err(|e| {
                let _ = config::append_audit(&format!(
                    "credential_store.repair_keyring result=no_dbus detail={}",
                    sanitize_detail(&e.to_string())
                ));
                AppError::Config(format!(
                    "The Secret Service isn't reachable over D-Bus ({}). Install gnome-keyring first (the install button), then retry.",
                    e
                ))
            })?;

        let action = match ss.get_default_collection() {
            Ok(coll) => {
                if coll.is_locked().unwrap_or(true) {
                    coll.unlock().map_err(|e| map_prompt("unlock", e))?;
                    "unlocked"
                } else {
                    "already_ok"
                }
            }
            Err(_) => {
                // "Login" matches what GNOME names the PAM-unlocked
                // keyring; if the user sets its password to their login
                // password, pam_gnome_keyring auto-unlocks it at sign-in.
                let coll = ss
                    .create_collection("Login", "default")
                    .map_err(|e| map_prompt("creation", e))?;
                // Fresh collections come back unlocked; belt-and-braces
                // for daemons that create locked.
                let _ = coll.ensure_unlocked();
                "created"
            }
        };

        // End-to-end verification through the same store/read path real
        // sign-ins use — catches the session-collection fallback that a
        // bare "collection exists" check would miss.
        let (ok, reason) =
            match crate::credentials::self_test(CredentialBackend::SystemKeyring) {
                Ok(()) => (true, None),
                Err(e) => (false, Some(e.to_string())),
            };
        let _ = config::append_audit(&format!(
            "credential_store.repair_keyring action={} probe_ok={}",
            action, ok
        ));
        Ok(KeyringRepairResult {
            action: action.into(),
            ok,
            reason,
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err(AppError::Config(
            "Keyring repair is only needed on Linux — macOS and Windows stores are always present.".into(),
        ))
    }
}

#[cfg(all(test, target_os = "linux"))]
mod keyring_repair_tests {
    use super::*;

    /// Smoke test against the real session bus. Ignored by default: on a
    /// box whose default keyring is locked/missing it pops a GUI prompt.
    /// Run explicitly with `cargo test -- --ignored repair_default`.
    #[test]
    #[ignore = "touches the real session keyring; may prompt"]
    fn repair_default_keyring_round_trips() {
        let result = repair_default_keyring().expect("repair should not error");
        assert!(
            matches!(result.action.as_str(), "created" | "unlocked" | "already_ok"),
            "unexpected action: {}",
            result.action
        );
        assert!(result.ok, "probe failed after repair: {:?}", result.reason);
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct MigrationReport {
    pub from: CredentialBackend,
    pub to: CredentialBackend,
    /// Each `slot` is the account-name string (e.g. `token:<uuid>`).
    /// `outcome` is one of: `"migrated"`, `"already_set"`, `"missing"`
    /// (source had no entry — likely never signed in), `"failed"`.
    pub slots: Vec<SlotMigration>,
    /// True only when every slot either migrated cleanly or was a
    /// no-op (`already_set` / `missing`). On failure the preference is
    /// rolled back to `from` so the user keeps a working store.
    pub success: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct SlotMigration {
    pub slot: String,
    pub outcome: String,
    pub detail: Option<String>,
}

/// Phase 3: move every secret slot referenced by the current config
/// (identity tokens, refresh tokens, UserPass passwords, BYO OAuth
/// client_secrets) from the active backend to `target`, then flip the
/// preference. If any slot fails to copy + read-verify, abort and
/// leave the preference unchanged (we never want a half-migrated
/// system where some accounts work and others don't).
///
/// The source backend is left intact after a successful migration —
/// the audit trail shows the move but the old entries are not
/// auto-deleted. Encourages "try the new backend, fall back if you
/// hate it." A future "Purge old backend" button can clean up later.
#[tauri::command]
pub fn migrate_credential_backend(
    state: State<'_, ConfigState>,
    target: CredentialBackend,
) -> AppResult<MigrationReport> {
    let (from, slots, cfg_snapshot) = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let from = credentials::resolve_from_config(&guard);
        let mut slots: Vec<String> = Vec::new();
        for id in &guard.identities {
            match &id.auth {
                AuthMethod::Token {
                    keychain_key,
                    refresh_keychain_key,
                    ..
                } => {
                    slots.push(keychain_key.clone());
                    if let Some(rk) = refresh_keychain_key {
                        slots.push(rk.clone());
                    }
                }
                AuthMethod::UserPass {
                    password_keychain_key,
                    ..
                } => slots.push(password_keychain_key.clone()),
                _ => {}
            }
        }
        for ovr in guard.oauth_overrides.values() {
            if let Some(k) = &ovr.client_secret_keychain_key {
                slots.push(k.clone());
            }
        }
        slots.sort();
        slots.dedup();
        (from, slots, guard.clone())
    };
    let _ = &cfg_snapshot; // future-use: pass to subcommand if we add per-slot context

    let _ = config::append_audit(&format!(
        "credential_store.migrate.start from={:?} to={:?} slot_count={}",
        from,
        target,
        slots.len()
    ));

    if from == target {
        let _ = config::append_audit("credential_store.migrate.noop reason=same_backend");
        return Ok(MigrationReport {
            from,
            to: target,
            slots: Vec::new(),
            success: true,
        });
    }

    let mut results: Vec<SlotMigration> = Vec::with_capacity(slots.len());
    let mut any_failed = false;
    for slot in &slots {
        // The source (the current active backend) is authoritative — it's
        // where token refreshes have been writing rotated secrets. Read it
        // FIRST so its value always wins.
        let secret = match credentials::read(from, slot) {
            Ok(s) => s,
            Err(_) => {
                // Source had no entry — typical for an identity row
                // that never finished a sign-in. Leave any target value
                // untouched. Not a failure.
                results.push(SlotMigration {
                    slot: slot.clone(),
                    outcome: "missing".into(),
                    detail: None,
                });
                continue;
            }
        };
        // Target already holds the *identical* value? Nothing to do. But if
        // it differs we must overwrite: a stale, already-rotated token left
        // behind in this backend by an earlier switch would otherwise be
        // resurrected, and OAuth refresh tokens are single-use — the dead one
        // gets rejected (400) and every later op 401s. (This is the round-
        // trip-resurrects-stale-secret bug.)
        if let Ok(existing) = credentials::read(target, slot) {
            if existing == secret {
                results.push(SlotMigration {
                    slot: slot.clone(),
                    outcome: "already_set".into(),
                    detail: None,
                });
                continue;
            }
        }
        if let Err(e) = credentials::store(target, slot, &secret) {
            any_failed = true;
            results.push(SlotMigration {
                slot: slot.clone(),
                outcome: "failed".into(),
                detail: Some(format!("write to target: {}", e)),
            });
            continue;
        }
        // Read-back verification so we don't switch into a corrupted
        // target. Catches the libsecret-write-succeeds-read-fails case
        // and any aes-gcm round-trip mismatch.
        match credentials::read(target, slot) {
            Ok(rb) if rb == secret => results.push(SlotMigration {
                slot: slot.clone(),
                outcome: "migrated".into(),
                detail: None,
            }),
            Ok(_) => {
                any_failed = true;
                results.push(SlotMigration {
                    slot: slot.clone(),
                    outcome: "failed".into(),
                    detail: Some("readback mismatch".into()),
                });
            }
            Err(e) => {
                any_failed = true;
                results.push(SlotMigration {
                    slot: slot.clone(),
                    outcome: "failed".into(),
                    detail: Some(format!("readback: {}", e)),
                });
            }
        }
    }

    if any_failed {
        let _ = config::append_audit(&format!(
            "credential_store.migrate.failed from={:?} to={:?} migrated={} failed={}",
            from,
            target,
            results.iter().filter(|s| s.outcome == "migrated").count(),
            results.iter().filter(|s| s.outcome == "failed").count(),
        ));
        return Ok(MigrationReport {
            from,
            to: target,
            slots: results,
            success: false,
        });
    }

    // Everything cleanly migrated — flip the preference. Old slots
    // stay in source for now (user can purge later); the running
    // dispatcher will see the new value on the next call.
    {
        let mut guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let snapshot = guard.clone();
        guard.preferences.credential_backend = target;
        config::save_or_restore(&mut guard, snapshot)?;
    }
    let _ = config::append_audit(&format!(
        "credential_store.migrate.success from={:?} to={:?} slots={}",
        from,
        target,
        results.iter().filter(|s| s.outcome == "migrated").count()
    ));
    Ok(MigrationReport {
        from,
        to: target,
        slots: results,
        success: true,
    })
}

/// Phase 3 companion: remove every secret slot referenced by the
/// current config from `backend`. Called by the AccountsPane "Purge old
/// backend" action after the user has confirmed the new backend is
/// working. Idempotent — missing slots are silent no-ops.
#[tauri::command]
pub fn purge_credential_backend(
    state: State<'_, ConfigState>,
    backend: CredentialBackend,
) -> AppResult<u32> {
    let slots = {
        let guard = state
            .0
            .lock()
            .map_err(|_| AppError::Config("config mutex poisoned".into()))?;
        let mut slots: Vec<String> = Vec::new();
        for id in &guard.identities {
            match &id.auth {
                AuthMethod::Token {
                    keychain_key,
                    refresh_keychain_key,
                    ..
                } => {
                    slots.push(keychain_key.clone());
                    if let Some(rk) = refresh_keychain_key {
                        slots.push(rk.clone());
                    }
                }
                AuthMethod::UserPass {
                    password_keychain_key,
                    ..
                } => slots.push(password_keychain_key.clone()),
                _ => {}
            }
        }
        for ovr in guard.oauth_overrides.values() {
            if let Some(k) = &ovr.client_secret_keychain_key {
                slots.push(k.clone());
            }
        }
        slots.sort();
        slots.dedup();
        slots
    };
    let mut deleted: u32 = 0;
    for slot in &slots {
        // Only count slots that actually exist — keeps the audit-log
        // count honest.
        if credentials::read(backend, slot).is_ok() {
            if credentials::delete(backend, slot).is_ok() {
                deleted += 1;
            }
        }
    }
    let _ = config::append_audit(&format!(
        "credential_store.purge backend={:?} deleted={} of_total={}",
        backend,
        deleted,
        slots.len()
    ));
    Ok(deleted)
}
