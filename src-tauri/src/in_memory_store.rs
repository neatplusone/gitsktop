//! Phase 3 of the credential-store UX: in-process secret storage that
//! holds secrets only for the duration of the running app. Lost on
//! restart; never touches disk.
//!
//! Useful for: ephemeral / kiosk / public-machine sessions where the
//! user is fine re-signing-in each launch and explicitly does NOT want
//! a persistent secret store of any kind.

use crate::error::{AppError, AppResult};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

fn store_handle() -> &'static Mutex<HashMap<String, String>> {
    static STORE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn store(account: &str, secret: &str) -> AppResult<()> {
    let mut guard = store_handle()
        .lock()
        .map_err(|_| AppError::Config("in_memory store mutex poisoned".into()))?;
    guard.insert(account.to_string(), secret.to_string());
    Ok(())
}

pub fn read(account: &str) -> AppResult<String> {
    let guard = store_handle()
        .lock()
        .map_err(|_| AppError::Config("in_memory store mutex poisoned".into()))?;
    guard
        .get(account)
        .cloned()
        .ok_or_else(|| AppError::Config(format!("in_memory: no entry for {account}")))
}

pub fn delete(account: &str) -> AppResult<()> {
    let mut guard = store_handle()
        .lock()
        .map_err(|_| AppError::Config("in_memory store mutex poisoned".into()))?;
    guard.remove(account);
    Ok(())
}

/// Always succeeds: the store is just a HashMap in process memory, so
/// there's no environmental failure mode to probe for. Returning Ok
/// keeps the precheck-credential-store banner quiet when the user
/// explicitly opts into this backend.
pub fn self_test() -> AppResult<()> {
    Ok(())
}
