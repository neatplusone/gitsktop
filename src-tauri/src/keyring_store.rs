use crate::error::{AppError, AppResult};
use uuid::Uuid;

const SERVICE: &str = "gitsktop";

// Account-name conventions (single source of truth — every caller goes
// through these helpers, never builds a string itself):
//   `token:<identity_uuid>`       PAT or OAuth access token
//   `refresh:<identity_uuid>`     OAuth refresh token (provider-issued)
//   `password:<identity_uuid>`    Forgejo/Gitea email+password
//   `oauth_secret:<host>`         BYO OAuth app client_secret (per host)

pub fn account_for_token(identity_id: Uuid) -> String {
    format!("token:{identity_id}")
}

pub fn account_for_refresh(identity_id: Uuid) -> String {
    format!("refresh:{identity_id}")
}

pub fn account_for_password(identity_id: Uuid) -> String {
    format!("password:{identity_id}")
}

pub fn account_for_oauth_secret(host: &str) -> String {
    format!("oauth_secret:{}", host.to_ascii_lowercase())
}

pub fn account_for_selftest(probe_id: Uuid) -> String {
    format!("selftest:{probe_id}")
}

fn entry(account: &str) -> AppResult<keyring::Entry> {
    keyring::Entry::new(SERVICE, account)
        .map_err(|e| AppError::Config(format!("keyring init failed: {e}")))
}

fn map_set_err(e: keyring::Error) -> AppError {
    match e {
        keyring::Error::PlatformFailure(inner) => AppError::Config(format!(
            "No system credential store available — install gnome-keyring or kwallet, or run inside a graphical session. Underlying error: {inner}"
        )),
        other => AppError::Config(format!("keyring write failed: {other}")),
    }
}

pub fn store(account: &str, secret: &str) -> AppResult<()> {
    let e = entry(account)?;
    e.set_password(secret).map_err(map_set_err)
}

pub fn read(account: &str) -> AppResult<String> {
    let e = entry(account)?;
    e.get_password()
        .map_err(|err| AppError::Config(format!("keyring read failed: {err}")))
}

pub fn delete(account: &str) -> AppResult<()> {
    let e = entry(account)?;
    match e.delete_credential() {
        Ok(_) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(other) => Err(AppError::Config(format!("keyring delete failed: {other}"))),
    }
}

/// Round-trip probe against the system credential store: write a random
/// value to a dedicated `selftest:<uuid>` account, read it back, byte-
/// compare, then delete. Returns `Ok(())` if the backend is healthy
/// enough to round-trip in the current process.
///
/// **What this catches (observed in the wild):** a fully-absent daemon
/// (D-Bus PlatformFailure on write), and — crucially — the libsecret
/// behaviour where a write reports success but the immediate same-
/// process read returns `NoEntry`. That second case is the dominant
/// Linux failure mode on systems where the Login keyring was never
/// unlocked (the underlying collection libsecret routes to ends up
/// effectively write-only / orphaned from the default-collection
/// lookup path).
///
/// What it does **not** catch: a setup where the round-trip passes
/// against a transient session collection that the daemon will discard
/// on session reset. Detecting that requires either out-of-process
/// verification or libsecret-level collection introspection (Phase 2).
pub fn self_test() -> AppResult<()> {
    let probe_id = Uuid::new_v4();
    let account = account_for_selftest(probe_id);
    let probe_value = Uuid::new_v4().to_string();

    store(&account, &probe_value)
        .map_err(|e| AppError::Config(format!("keyring write probe failed: {}", inner(e))))?;

    // From here on, every exit path must attempt cleanup so broken setups
    // don't accrete junk entries on every probe.
    let read_result = read(&account);
    let final_err = match read_result {
        Ok(got) if got == probe_value => None,
        Ok(_) => Some(AppError::Config(
            "keyring round-trip probe mismatch (write succeeded, read returned different value)".to_string(),
        )),
        Err(e) => Some(AppError::Config(format!(
            "keyring read-back probe failed (write succeeded): {}",
            inner(e)
        ))),
    };

    let _ = delete(&account);

    match final_err {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Strip the `AppError::Config` wrapper's "config error:" display prefix
/// so nested probe messages don't end up doubling it.
fn inner(e: AppError) -> String {
    match e {
        AppError::Config(s) => s,
        other => other.to_string(),
    }
}
