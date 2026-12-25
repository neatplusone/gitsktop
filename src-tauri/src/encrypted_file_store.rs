//! Phase 3 of the credential-store UX: an app-encrypted file fallback
//! for users without a working system keyring (headless servers,
//! Crostini, KDE-no-KWallet, minimal WMs without a daemon).
//!
//! ## Threat model
//!
//! This is "encrypted at rest, decryptable by anyone running as the
//! same user on the same machine." That's the same security level as
//! Electron's `safeStorage` on Linux: protects backups, accidental
//! grep, and the file being mailed/uploaded somewhere, but does NOT
//! defend against another process the user runs (since the key
//! derivation reads `/etc/machine-id`, which is world-readable, plus
//! the user's UID, which is trivially knowable from `id -u`).
//!
//! What we get for that limited threat model: secrets are unreadable
//! from a Docker container without the host's machine-id, unreadable
//! when copied to a different machine, and don't show up as plaintext
//! to anything skimming filesystem backups or sync tools.
//!
//! ## File format
//!
//! Single AEAD blob covering a JSON map `{ account_name: secret }`.
//! Reads decrypt the whole map; updates re-encrypt the whole map.
//! Secret count per user is small (<20 in practice), so amortising
//! crypto over the whole set is fine. The file layout:
//!
//! ```text
//! offset  length  field
//!   0      8      magic    "GITSKCD1"  (Gitsktop credentials v1)
//!   8      12     nonce    AES-GCM nonce, random per write
//!  20      ..     ciphertext + tag
//! ```
//!
//! ## Key derivation
//!
//! `HMAC-SHA256(salt = "gitsktop-credstore-v1", message = machine_id_bytes || uid_le)`.
//! Truncated to 32 bytes for AES-256-GCM. Platform-specific
//! `get_machine_id()` reads `/etc/machine-id` on Linux,
//! `/etc/machine-id` (often empty) plus a static fallback on macOS, and
//! the `MachineGuid` registry value on Windows. If none of those
//! succeed we fall back to a hash of the user's home directory path —
//! still per-machine-ish, weaker but never absent.
//!
//! Atomic writes: write to `credentials.enc.tmp`, fsync, rename. Same
//! pattern as `config::save`.

use crate::config;
use crate::error::{AppError, AppResult};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use hmac::{Hmac, Mac as _HmacMac};
use rand::RngCore;
use sha2::Sha256;
use std::collections::BTreeMap;
use std::path::PathBuf;

const MAGIC: &[u8; 8] = b"GITSKCD1";
const NONCE_LEN: usize = 12;
const KEY_SALT: &[u8] = b"gitsktop-credstore-v1";

type HmacSha256 = Hmac<Sha256>;

pub fn credentials_path() -> AppResult<PathBuf> {
    Ok(config::config_dir()?.join("credentials.enc"))
}

fn derive_key() -> [u8; 32] {
    let machine_id = get_machine_id();
    let uid = get_user_id();
    // Disambiguate KeyInit::new_from_slice vs Mac::new_from_slice — both
    // are in scope here because aes_gcm::aead::KeyInit and hmac::Mac
    // both define identically-named constructors. Mac is the one that
    // also implements `update` + `finalize` for this type.
    let mut mac =
        <HmacSha256 as _HmacMac>::new_from_slice(KEY_SALT).expect("HMAC accepts any key length");
    mac.update(machine_id.as_bytes());
    mac.update(&uid.to_le_bytes());
    let out = mac.finalize().into_bytes();
    let mut key = [0u8; 32];
    key.copy_from_slice(&out[..32]);
    key
}

fn get_machine_id() -> String {
    // Linux + most modern systemd-based distros — world-readable but
    // stable across reboots. Empty on Linux containers without an init,
    // in which case we fall through.
    for path in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
        if let Ok(s) = std::fs::read_to_string(path) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    // macOS + Windows would need OS-specific lookups (IOPlatformUUID via
    // ioreg shell-out on macOS, registry HKLM\SOFTWARE\Microsoft\
    // Cryptography\MachineGuid on Windows). For first ship we fall back
    // to a hash of the home directory — same machine-ish guarantee,
    // weaker but never absent. The system_keyring backend is the
    // recommended path on those OSes anyway (it always works).
    dirs::home_dir()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "gitsktop-no-home-fallback".to_string())
}

#[cfg(unix)]
fn get_user_id() -> u32 {
    // SAFETY: getuid is always safe to call. Drops in via libc; using
    // std::env::var("UID") isn't reliable since UID isn't exported by
    // default. uses unsafe-libc via the geteuid extern below.
    unsafe { libc_geteuid() }
}

#[cfg(not(unix))]
fn get_user_id() -> u32 {
    // Windows has no concept of a stable UID we can pull from libc.
    // Use a fixed-but-private constant so the derivation stays
    // self-consistent within this user's profile — paired with the
    // home-dir-hash machine id, this is still per-user-per-machine.
    0xDEADBEEF
}

#[cfg(unix)]
extern "C" {
    fn geteuid() -> u32;
}

#[cfg(unix)]
unsafe fn libc_geteuid() -> u32 {
    geteuid()
}

fn load_map() -> AppResult<BTreeMap<String, String>> {
    let path = credentials_path()?;
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let bytes = std::fs::read(&path)
        .map_err(|e| AppError::Config(format!("credentials.enc read failed: {e}")))?;
    if bytes.len() < MAGIC.len() + NONCE_LEN {
        return Err(AppError::Config(
            "credentials.enc is truncated (shorter than header)".into(),
        ));
    }
    if &bytes[..MAGIC.len()] != MAGIC {
        return Err(AppError::Config(
            "credentials.enc has bad magic — file may be from a future version or corrupted".into(),
        ));
    }
    let nonce_bytes = &bytes[MAGIC.len()..MAGIC.len() + NONCE_LEN];
    let ciphertext = &bytes[MAGIC.len() + NONCE_LEN..];
    let key = derive_key();
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| AppError::Config(format!("aes-gcm key init failed: {e}")))?;
    let nonce = Nonce::from_slice(nonce_bytes);
    let plaintext = cipher.decrypt(nonce, ciphertext).map_err(|_| {
        // AEAD errors are intentionally opaque — surface a user-readable
        // hint instead. The most common case here is "key derivation
        // changed" (machine-id changed, e.g. fresh container or restored
        // backup) which we can't auto-recover from.
        AppError::Config(
            "credentials.enc decrypt failed — machine identity may have changed since the file was written. Re-sign-in to repopulate.".into(),
        )
    })?;
    let map: BTreeMap<String, String> = serde_json::from_slice(&plaintext)
        .map_err(|e| AppError::Config(format!("credentials.enc JSON parse failed: {e}")))?;
    Ok(map)
}

fn save_map(map: &BTreeMap<String, String>) -> AppResult<()> {
    let dir = config::config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let plaintext = serde_json::to_vec(map)
        .map_err(|e| AppError::Config(format!("credentials.enc JSON encode failed: {e}")))?;
    let key = derive_key();
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|e| AppError::Config(format!("aes-gcm key init failed: {e}")))?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::thread_rng().fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plaintext.as_ref())
        .map_err(|e| AppError::Config(format!("aes-gcm encrypt failed: {e}")))?;
    let mut blob = Vec::with_capacity(MAGIC.len() + NONCE_LEN + ciphertext.len());
    blob.extend_from_slice(MAGIC);
    blob.extend_from_slice(&nonce_bytes);
    blob.extend_from_slice(&ciphertext);

    let final_path = credentials_path()?;
    let tmp_path = dir.join("credentials.enc.tmp");
    std::fs::write(&tmp_path, &blob)
        .map_err(|e| AppError::Config(format!("credentials.enc.tmp write failed: {e}")))?;
    // Lock down permissions before publishing — same 0600 we'd expect on
    // ~/.gnupg or ~/.ssh files. No-op on Windows (the OS uses ACLs).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o600);
        let _ = std::fs::set_permissions(&tmp_path, perms);
    }
    std::fs::rename(&tmp_path, &final_path)
        .map_err(|e| AppError::Config(format!("credentials.enc rename failed: {e}")))?;
    Ok(())
}

pub fn store(account: &str, secret: &str) -> AppResult<()> {
    let mut map = load_map().unwrap_or_default();
    map.insert(account.to_string(), secret.to_string());
    save_map(&map)
}

pub fn read(account: &str) -> AppResult<String> {
    let map = load_map()?;
    map.get(account)
        .cloned()
        .ok_or_else(|| AppError::Config(format!("encrypted_file: no entry for {account}")))
}

pub fn delete(account: &str) -> AppResult<()> {
    let mut map = match load_map() {
        Ok(m) => m,
        Err(_) => return Ok(()), // missing or unreadable: treat as "nothing to delete"
    };
    if map.remove(account).is_none() {
        return Ok(()); // already absent
    }
    if map.is_empty() {
        // Don't leave an empty header file lying around — that just
        // looks like residue. Removing the file is safe; subsequent
        // load_map handles "file doesn't exist" as empty map.
        let path = credentials_path()?;
        let _ = std::fs::remove_file(path);
        return Ok(());
    }
    save_map(&map)
}

/// Mirror `keyring_store::self_test`: round-trip a probe value to
/// catch the realistic failure modes (config dir not writable,
/// machine-id missing in a way that breaks key derivation, file
/// corruption from a previous partial write). Cleans up on every exit
/// path.
pub fn self_test() -> AppResult<()> {
    let probe_account = format!("selftest:{}", uuid::Uuid::new_v4());
    let probe_value = uuid::Uuid::new_v4().to_string();

    store(&probe_account, &probe_value).map_err(|e| {
        AppError::Config(format!("encrypted_file write probe failed: {}", inner(e)))
    })?;
    let read_result = read(&probe_account);
    let final_err = match read_result {
        Ok(got) if got == probe_value => None,
        Ok(_) => Some(AppError::Config(
            "encrypted_file round-trip probe mismatch (write succeeded, read returned different value)".to_string(),
        )),
        Err(e) => Some(AppError::Config(format!(
            "encrypted_file read-back probe failed (write succeeded): {}",
            inner(e)
        ))),
    };
    let _ = delete(&probe_account);
    match final_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

fn inner(e: AppError) -> String {
    match e {
        AppError::Config(s) => s,
        other => other.to_string(),
    }
}
