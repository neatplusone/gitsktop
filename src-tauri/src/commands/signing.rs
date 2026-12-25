//! Enumerate the user's available commit-signing keys.
//!
//! Two surfaces, mirroring git's own `gpg.format=openpgp|ssh` modes:
//!
//! - `list_gpg_secret_keys` parses `gpg --list-secret-keys --with-colons`
//!   for usable secret keys. Returns the long key id (what `user.signingkey`
//!   expects) plus the primary UID for display. Filters out revoked /
//!   expired / disabled keys.
//! - `list_ssh_signing_keys` scans `~/.ssh/*.pub` for files whose first
//!   line is a recognised public-key format. The pub path is what the
//!   user feeds into `user.signingkey` for SSH signing.
//!
//! Neither command audit-logs — they're read-only enumerators. The
//! caller's `set_identity_signing` records the chosen key.

use crate::error::AppResult;
use crate::process_ext::CommandExt as _;
use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct GpgSecretKey {
    /// The long key id (16 hex chars) — what `user.signingkey` consumes.
    pub key_id: String,
    /// The primary UID's display string, e.g. `Alice <alice@example.com>`.
    /// Empty when gpg surfaced no UID record alongside the secret key.
    pub uid: String,
    /// Best-effort short fingerprint (last 8 hex chars) for compact UI.
    pub short: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SshSigningKey {
    /// Absolute path to the `.pub` file — what `user.signingkey` consumes
    /// when `gpg.format=ssh`.
    pub public_key_path: PathBuf,
    /// Key type derived from the first whitespace-separated field of the
    /// pub file (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`, …).
    pub key_type: String,
    /// Trailing comment field if present (typically `user@host`).
    pub comment: String,
}

/// Parse `gpg --list-secret-keys --keyid-format long --with-colons` output.
/// The colon-separated record format is documented in `doc/DETAILS` of the
/// GnuPG source. We only care about `sec` (secret-key) records followed by
/// their `uid` records, and we drop anything flagged revoked/expired.
fn parse_gpg_colons(stdout: &str) -> Vec<GpgSecretKey> {
    let mut out: Vec<GpgSecretKey> = Vec::new();
    let mut current_key: Option<GpgSecretKey> = None;
    let mut current_alive = true;
    for line in stdout.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        if fields.is_empty() {
            continue;
        }
        match fields[0] {
            "sec" => {
                if let Some(prev) = current_key.take() {
                    if current_alive {
                        out.push(prev);
                    }
                }
                // Field index 1 = validity letter ('r' revoked, 'e' expired,
                // 'd' disabled). Field index 4 = key id (long form).
                let validity = fields.get(1).copied().unwrap_or("");
                current_alive = !matches!(validity, "r" | "e" | "d" | "i");
                let key_id = fields.get(4).copied().unwrap_or("").to_string();
                let short = if key_id.len() >= 8 {
                    key_id[key_id.len() - 8..].to_string()
                } else {
                    key_id.clone()
                };
                current_key = Some(GpgSecretKey {
                    key_id,
                    uid: String::new(),
                    short,
                });
            }
            "uid" => {
                if let Some(k) = current_key.as_mut() {
                    if k.uid.is_empty() {
                        // Field 9 = UID string. gpg colon-escapes ':' as
                        // '\x3a' — substitute back for display.
                        let raw = fields.get(9).copied().unwrap_or("");
                        k.uid = raw.replace("\\x3a", ":");
                    }
                }
            }
            _ => {}
        }
    }
    if let Some(prev) = current_key.take() {
        if current_alive {
            out.push(prev);
        }
    }
    out
}

#[tauri::command]
pub fn list_gpg_secret_keys() -> AppResult<Vec<GpgSecretKey>> {
    // Tolerate missing `gpg` — the frontend renders an empty-state hint
    // ("No GPG keys found — install gpg and run `gpg --gen-key`") rather
    // than a hard error.
    let out = Command::new("gpg")
        .no_window()
        .args([
            "--list-secret-keys",
            "--keyid-format",
            "long",
            "--with-colons",
        ])
        .output();
    let out = match out {
        Ok(o) if o.status.success() => o,
        _ => return Ok(Vec::new()),
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    Ok(parse_gpg_colons(&stdout))
}

#[tauri::command]
pub fn list_ssh_signing_keys() -> AppResult<Vec<SshSigningKey>> {
    let Some(home) = dirs::home_dir() else {
        return Ok(Vec::new());
    };
    let dir = home.join(".ssh");
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return Ok(Vec::new()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("pub") {
            continue;
        }
        // Skip known non-signing pub key files. `authorized_keys` and
        // `known_hosts` don't have a .pub extension so the filter above
        // catches them, but `id_rsa.pub.old` or similar shouldn't make it
        // either — keep the test deliberate.
        let Ok(contents) = std::fs::read_to_string(&path) else {
            continue;
        };
        let first_line = contents.lines().next().unwrap_or("").trim();
        let mut parts = first_line.split_whitespace();
        let key_type = parts.next().unwrap_or("").to_string();
        if !is_ssh_pubkey_prefix(&key_type) {
            continue;
        }
        // parts[0] = type, parts[1] = base64 blob, parts[2..] = comment.
        let _blob = parts.next();
        let comment = parts.collect::<Vec<_>>().join(" ");
        out.push(SshSigningKey {
            public_key_path: path,
            key_type,
            comment,
        });
    }
    out.sort_by(|a, b| a.public_key_path.cmp(&b.public_key_path));
    Ok(out)
}

fn is_ssh_pubkey_prefix(t: &str) -> bool {
    matches!(
        t,
        "ssh-ed25519"
            | "ssh-rsa"
            | "ssh-dss"
            | "ecdsa-sha2-nistp256"
            | "ecdsa-sha2-nistp384"
            | "ecdsa-sha2-nistp521"
            | "sk-ssh-ed25519@openssh.com"
            | "sk-ecdsa-sha2-nistp256@openssh.com"
    )
}
