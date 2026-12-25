//! Which checkouts have a network operation or a commit running right now.
//!
//! Only `repo_move` asks, and it can't work this out any other way: a transfer
//! holds no lock file for its whole length, and the frontend only knows about
//! the repository it has selected, which a background fetch or a switch to
//! another repository leaves behind.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

// A list rather than a set: two fetches of one repository can overlap, and the
// first to finish must not clear the other.
static BUSY: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Held for the length of an operation; dropping it, on any path out, clears it.
pub struct BusyGuard(PathBuf);

pub fn mark(path: &Path) -> BusyGuard {
    BUSY.lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(path.to_path_buf());
    BusyGuard(path.to_path_buf())
}

pub fn is_busy(path: &Path) -> bool {
    BUSY.lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .any(|p| p == path)
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = busy.iter().position(|p| *p == self.0) {
            busy.remove(i);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stays_busy_until_the_last_overlapping_operation_ends() {
        let path = Path::new("/repo-busy-test/overlap");
        assert!(!is_busy(path));
        let first = mark(path);
        let second = mark(path);
        drop(first);
        assert!(is_busy(path));
        drop(second);
        assert!(!is_busy(path));
    }
}
