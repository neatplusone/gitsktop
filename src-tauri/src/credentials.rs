//! Phase 3 of the credential-store UX: dispatcher that routes
//! store/read/delete/self_test to the active backend.
//!
//! Three backends live under three sibling modules:
//!
//! - `keyring_store` — system keyring (Secret Service / Keychain /
//!   Credential Manager). The default; what every existing identity in
//!   `config.json` references.
//! - `encrypted_file_store` — AES-256-GCM blob at
//!   `~/.config/gitsktop/credentials.enc`. Useful when no keyring
//!   daemon is available (headless, Crostini, KDE-no-KWallet).
//! - `in_memory_store` — process-local HashMap. Lost on restart.
//!
//! The active backend is selected by `Preferences.credential_backend`.
//! Callers pass that value in explicitly (rather than reading a
//! global) so the askpass shim — which runs in a separate process and
//! has to `config::load_or_init()` to find its identity anyway — can
//! reuse the same dispatch without surprises. `resolve_from_config`
//! is the canonical "what's the active backend right now" helper.

use crate::config::{Config, CredentialBackend};
use crate::encrypted_file_store;
use crate::error::AppResult;
use crate::in_memory_store;
use crate::keyring_store;

pub use crate::keyring_store::{
    account_for_oauth_secret, account_for_password, account_for_refresh, account_for_token,
};

/// Look up the active backend from a loaded Config. Used by callers
/// that already hold a Config snapshot; askpass loads its own.
pub fn resolve_from_config(cfg: &Config) -> CredentialBackend {
    cfg.preferences.credential_backend
}

pub fn store(backend: CredentialBackend, account: &str, secret: &str) -> AppResult<()> {
    match backend {
        CredentialBackend::SystemKeyring => keyring_store::store(account, secret),
        CredentialBackend::EncryptedFile => encrypted_file_store::store(account, secret),
        CredentialBackend::InMemory => in_memory_store::store(account, secret),
    }
}

pub fn read(backend: CredentialBackend, account: &str) -> AppResult<String> {
    match backend {
        CredentialBackend::SystemKeyring => keyring_store::read(account),
        CredentialBackend::EncryptedFile => encrypted_file_store::read(account),
        CredentialBackend::InMemory => in_memory_store::read(account),
    }
}

pub fn delete(backend: CredentialBackend, account: &str) -> AppResult<()> {
    match backend {
        CredentialBackend::SystemKeyring => keyring_store::delete(account),
        CredentialBackend::EncryptedFile => encrypted_file_store::delete(account),
        CredentialBackend::InMemory => in_memory_store::delete(account),
    }
}

pub fn self_test(backend: CredentialBackend) -> AppResult<()> {
    match backend {
        CredentialBackend::SystemKeyring => keyring_store::self_test(),
        CredentialBackend::EncryptedFile => encrypted_file_store::self_test(),
        CredentialBackend::InMemory => in_memory_store::self_test(),
    }
}
