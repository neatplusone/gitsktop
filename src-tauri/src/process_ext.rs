//! Cross-platform `Command` extension. On Windows, attaches CREATE_NO_WINDOW
//! so console-subsystem children (`git.exe`, `gpg.exe`, registry probes, …)
//! don't flash a cmd window. The Tauri host is GUI-subsystem, so without this
//! flag every `Command::new("git").output()` allocates a fresh console — and
//! the focus-flicker that follows triggers a `refreshAll()` storm in
//! `RepoContext`. No-op on macOS and Linux.

use std::process::Command;

pub trait CommandExt {
    fn no_window(&mut self) -> &mut Self;
}

impl CommandExt for Command {
    #[cfg(windows)]
    fn no_window(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        self.creation_flags(CREATE_NO_WINDOW)
    }

    #[cfg(not(windows))]
    fn no_window(&mut self) -> &mut Self {
        self
    }
}
