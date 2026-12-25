//! Linux editor detection.
//!
//! Mirrors GitHub Desktop's `app/src/lib/editors/linux.ts` editor table.
//! For each editor we walk a hardcoded list of install-site paths
//! (`/usr/bin`, `/snap/bin`, flatpak system + user roots, JetBrains
//! Toolbox scripts). If none of them exist we fall back to `which
//! <binary>` so custom builds in `$PATH` (e.g. `~/bin/code`) still show
//! up.

use super::{DetectedEditor, EditorSource};
use std::path::Path;

struct LinuxEditor {
    kind: &'static str,
    display_name: &'static str,
    /// Hardcoded install-site candidates, walked in order. May contain a
    /// leading `~/` which we expand to `$HOME`.
    paths: &'static [&'static str],
    /// Fallback binary names for `which`. First hit wins.
    path_binaries: &'static [&'static str],
}

const EDITORS: &[LinuxEditor] = &[
    LinuxEditor {
        kind: "atom",
        display_name: "Atom",
        paths: &["/snap/bin/atom", "/usr/bin/atom"],
        path_binaries: &["atom"],
    },
    LinuxEditor {
        kind: "neovim",
        display_name: "Neovim",
        paths: &["/usr/bin/nvim"],
        path_binaries: &["nvim"],
    },
    LinuxEditor {
        kind: "neovim-qt",
        display_name: "Neovim-Qt",
        paths: &["/usr/bin/nvim-qt"],
        path_binaries: &["nvim-qt"],
    },
    LinuxEditor {
        kind: "neovide",
        display_name: "Neovide",
        paths: &["/usr/bin/neovide"],
        path_binaries: &["neovide"],
    },
    LinuxEditor {
        kind: "gvim",
        display_name: "gVim",
        paths: &["/usr/bin/gvim"],
        path_binaries: &["gvim"],
    },
    LinuxEditor {
        kind: "vim",
        display_name: "Vim",
        paths: &["/usr/bin/vim"],
        path_binaries: &["vim"],
    },
    LinuxEditor {
        kind: "vscode",
        display_name: "Visual Studio Code",
        // /usr/bin/code is the canonical user-facing path on apt-installed
        // boxes (the previous `which`-only detector returned it) so it stays
        // first to keep existing `external_editor` prefs valid. The other
        // entries cover snap / flatpak / actual-binary installs.
        paths: &[
            "/usr/bin/code",
            "/usr/share/code/bin/code",
            "/snap/bin/code",
            "/var/lib/flatpak/app/com.visualstudio.code/current/active/export/bin/com.visualstudio.code",
            "~/.local/share/flatpak/app/com.visualstudio.code/current/active/export/bin/com.visualstudio.code",
        ],
        path_binaries: &["code"],
    },
    LinuxEditor {
        kind: "vscode-insiders",
        display_name: "Visual Studio Code (Insiders)",
        paths: &[
            "/snap/bin/code-insiders",
            "/usr/bin/code-insiders",
            "/var/lib/flatpak/app/com.visualstudio.code.insiders/current/active/export/bin/com.visualstudio.code.insiders",
            "~/.local/share/flatpak/app/com.visualstudio.code.insiders/current/active/export/bin/com.visualstudio.code.insiders",
        ],
        path_binaries: &["code-insiders"],
    },
    LinuxEditor {
        kind: "vscodium",
        display_name: "VSCodium",
        // /usr/bin/codium first for parity with prior `which codium` behaviour.
        paths: &[
            "/usr/bin/codium",
            "/snap/bin/codium",
            "/usr/share/vscodium-bin/bin/codium",
            "/var/lib/flatpak/app/com.vscodium.codium/current/active/export/bin/com.vscodium.codium",
            "~/.local/share/flatpak/app/com.vscodium.codium/current/active/export/bin/com.vscodium.codium",
        ],
        path_binaries: &["codium"],
    },
    LinuxEditor {
        kind: "vscodium-insiders",
        display_name: "VSCodium (Insiders)",
        paths: &["/usr/bin/codium-insiders"],
        path_binaries: &["codium-insiders"],
    },
    LinuxEditor {
        kind: "sublime",
        display_name: "Sublime Text",
        paths: &["/usr/bin/subl"],
        path_binaries: &["subl", "sublime_text"],
    },
    LinuxEditor {
        kind: "typora",
        display_name: "Typora",
        paths: &["/usr/bin/typora"],
        path_binaries: &["typora"],
    },
    LinuxEditor {
        kind: "slickedit",
        display_name: "SlickEdit",
        paths: &[
            "/opt/slickedit-pro2018/bin/vs",
            "/opt/slickedit-pro2017/bin/vs",
            "/opt/slickedit-pro2016/bin/vs",
            "/opt/slickedit-pro2015/bin/vs",
        ],
        path_binaries: &[],
    },
    LinuxEditor {
        kind: "elementary-code",
        display_name: "Code (elementary OS)",
        paths: &["/usr/bin/io.elementary.code"],
        path_binaries: &["io.elementary.code"],
    },
    LinuxEditor {
        kind: "lite-xl",
        display_name: "Lite XL",
        paths: &["/usr/bin/lite-xl"],
        path_binaries: &["lite-xl"],
    },
    LinuxEditor {
        kind: "phpstorm",
        display_name: "JetBrains PhpStorm",
        paths: &[
            "/snap/bin/phpstorm",
            "~/.local/share/JetBrains/Toolbox/scripts/phpstorm",
            "~/.local/share/JetBrains/Toolbox/scripts/PhpStorm",
        ],
        path_binaries: &["phpstorm"],
    },
    LinuxEditor {
        kind: "webstorm",
        display_name: "JetBrains WebStorm",
        paths: &[
            "/snap/bin/webstorm",
            "~/.local/share/JetBrains/Toolbox/scripts/webstorm",
        ],
        path_binaries: &["webstorm"],
    },
    LinuxEditor {
        kind: "idea",
        display_name: "IntelliJ IDEA",
        paths: &[
            "/snap/bin/idea",
            "~/.local/share/JetBrains/Toolbox/scripts/idea",
        ],
        path_binaries: &["idea"],
    },
    LinuxEditor {
        kind: "idea-ultimate",
        display_name: "IntelliJ IDEA Ultimate",
        paths: &[
            "/snap/bin/intellij-idea-ultimate",
            "~/.local/share/JetBrains/Toolbox/scripts/intellij-idea-ultimate",
        ],
        path_binaries: &["intellij-idea-ultimate"],
    },
    LinuxEditor {
        kind: "goland",
        display_name: "JetBrains GoLand",
        paths: &[
            "/snap/bin/goland",
            "~/.local/share/JetBrains/Toolbox/scripts/goland",
        ],
        path_binaries: &["goland"],
    },
    LinuxEditor {
        kind: "clion",
        display_name: "JetBrains CLion",
        paths: &[
            "/snap/bin/clion",
            "~/.local/share/JetBrains/Toolbox/scripts/clion",
        ],
        path_binaries: &["clion"],
    },
    LinuxEditor {
        kind: "rider",
        display_name: "JetBrains Rider",
        paths: &[
            "/snap/bin/rider",
            "~/.local/share/JetBrains/Toolbox/scripts/rider",
        ],
        path_binaries: &["rider"],
    },
    LinuxEditor {
        kind: "rubymine",
        display_name: "JetBrains RubyMine",
        paths: &[
            "/snap/bin/rubymine",
            "~/.local/share/JetBrains/Toolbox/scripts/rubymine",
        ],
        path_binaries: &["rubymine"],
    },
    LinuxEditor {
        kind: "pycharm",
        display_name: "JetBrains PyCharm",
        paths: &[
            "/snap/bin/pycharm",
            "/snap/bin/pycharm-professional",
            "~/.local/share/JetBrains/Toolbox/scripts/pycharm",
        ],
        path_binaries: &["pycharm", "pycharm-professional"],
    },
    LinuxEditor {
        kind: "rustrover",
        display_name: "JetBrains RustRover",
        paths: &[
            "/snap/bin/rustrover",
            "~/.local/share/JetBrains/Toolbox/scripts/rustrover",
        ],
        path_binaries: &["rustrover"],
    },
    LinuxEditor {
        kind: "android-studio",
        display_name: "Android Studio",
        paths: &[
            "/snap/bin/studio",
            "~/.local/share/JetBrains/Toolbox/scripts/studio",
        ],
        path_binaries: &["studio"],
    },
    LinuxEditor {
        kind: "emacs",
        display_name: "Emacs",
        paths: &["/snap/bin/emacs", "/usr/local/bin/emacs", "/usr/bin/emacs"],
        path_binaries: &["emacs"],
    },
    LinuxEditor {
        kind: "kate",
        display_name: "Kate",
        paths: &["/usr/bin/kate"],
        path_binaries: &["kate"],
    },
    LinuxEditor {
        kind: "gedit",
        display_name: "gedit",
        paths: &["/usr/bin/gedit"],
        path_binaries: &["gedit"],
    },
    LinuxEditor {
        kind: "gnome-text-editor",
        display_name: "GNOME Text Editor",
        paths: &["/usr/bin/gnome-text-editor"],
        path_binaries: &["gnome-text-editor"],
    },
    LinuxEditor {
        kind: "gnome-builder",
        display_name: "GNOME Builder",
        paths: &["/usr/bin/gnome-builder"],
        path_binaries: &["gnome-builder"],
    },
    LinuxEditor {
        kind: "notepadqq",
        display_name: "Notepadqq",
        paths: &["/usr/bin/notepadqq"],
        path_binaries: &["notepadqq"],
    },
    LinuxEditor {
        kind: "mousepad",
        display_name: "Mousepad",
        paths: &["/usr/bin/mousepad"],
        path_binaries: &["mousepad"],
    },
    LinuxEditor {
        kind: "pulsar",
        display_name: "Pulsar",
        paths: &["/usr/bin/pulsar"],
        path_binaries: &["pulsar"],
    },
    LinuxEditor {
        kind: "pluma",
        display_name: "Pluma",
        paths: &["/usr/bin/pluma"],
        path_binaries: &["pluma"],
    },
    LinuxEditor {
        kind: "xed",
        display_name: "xed",
        paths: &["/usr/bin/xed"],
        path_binaries: &["xed"],
    },
    LinuxEditor {
        kind: "helix",
        display_name: "Helix",
        paths: &["/usr/bin/hx"],
        path_binaries: &["hx"],
    },
    LinuxEditor {
        kind: "zed",
        display_name: "Zed",
        paths: &[
            "/usr/bin/zed",
            "/usr/bin/zed-editor",
            "/usr/bin/zeditor",
            "/usr/bin/zedit",
            "~/.local/bin/zed",
        ],
        path_binaries: &["zed", "zeditor", "zed-editor"],
    },
];

pub fn detect() -> Vec<DetectedEditor> {
    let home = std::env::var("HOME").ok();
    let mut out = Vec::with_capacity(EDITORS.len());

    for ed in EDITORS {
        let found = ed
            .paths
            .iter()
            .find_map(|p| {
                let expanded = expand_home(p, home.as_deref());
                if Path::new(&expanded).exists() {
                    Some((expanded.clone(), classify_source(&expanded, home.as_deref())))
                } else {
                    None
                }
            })
            .or_else(|| {
                ed.path_binaries
                    .iter()
                    .find_map(|b| which(b).map(|p| (p, EditorSource::Path)))
            });

        let installed = found.is_some();
        let (command, source) = found.unwrap_or_else(|| {
            let placeholder = ed
                .path_binaries
                .first()
                .map(|s| (*s).to_string())
                .unwrap_or_else(|| ed.kind.to_string());
            (placeholder, EditorSource::Path)
        });

        let version = if installed {
            run_version(&command)
        } else {
            None
        };

        out.push(DetectedEditor {
            kind: ed.kind.to_string(),
            display_name: ed.display_name.to_string(),
            command,
            installed,
            version,
            source,
            uses_shell: false,
        });
    }

    out
}

fn expand_home(path: &str, home: Option<&str>) -> String {
    if let Some(stripped) = path.strip_prefix("~/") {
        if let Some(h) = home {
            return format!("{}/{}", h.trim_end_matches('/'), stripped);
        }
    }
    path.to_string()
}

fn classify_source(path: &str, home: Option<&str>) -> EditorSource {
    if path.starts_with("/snap/") {
        return EditorSource::Snap;
    }
    if path.starts_with("/var/lib/flatpak/") {
        return EditorSource::Flatpak;
    }
    if let Some(h) = home {
        let flatpak_user = format!("{}/.local/share/flatpak/", h.trim_end_matches('/'));
        if path.starts_with(&flatpak_user) {
            return EditorSource::Flatpak;
        }
        let toolbox = format!("{}/.local/share/JetBrains/Toolbox/", h.trim_end_matches('/'));
        if path.starts_with(&toolbox) {
            return EditorSource::Toolbox;
        }
    }
    EditorSource::Path
}

fn which(cmd: &str) -> Option<String> {
    let out = std::process::Command::new("which").arg(cmd).output().ok()?;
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

fn run_version(bin: &str) -> Option<String> {
    let out = std::process::Command::new(bin)
        .arg("--version")
        .output()
        .ok()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let first = stdout
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string);
    if first.is_some() {
        return first;
    }
    // Some editors (vim) print --version banner to stderr.
    let stderr = String::from_utf8_lossy(&out.stderr);
    stderr
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_test_detect_returns_full_table() {
        // Sanity: detect() should always return one entry per editor in the
        // table, installed or not. This catches accidental short-circuits.
        let editors = detect();
        assert_eq!(editors.len(), EDITORS.len());
    }

    #[test]
    fn smoke_test_kinds_are_unique() {
        let editors = detect();
        let mut kinds: Vec<&str> = editors.iter().map(|e| e.kind.as_str()).collect();
        kinds.sort();
        let original_len = kinds.len();
        kinds.dedup();
        assert_eq!(
            kinds.len(),
            original_len,
            "duplicate `kind` in Linux editor table"
        );
    }

    #[test]
    fn print_detected_for_inspection() {
        // Not a strict assertion — print what we found on the test host so
        // a `cargo test -- --nocapture` makes it obvious whether we're
        // resolving the editors the dev box has installed.
        for e in detect().iter().filter(|e| e.installed) {
            println!(
                "[detected] {} ({:?}) -> {} {}",
                e.display_name,
                e.source,
                e.command,
                e.version.as_deref().unwrap_or("")
            );
        }
    }

    #[test]
    fn expand_home_handles_tilde_prefix() {
        assert_eq!(expand_home("~/foo/bar", Some("/home/x")), "/home/x/foo/bar");
        assert_eq!(expand_home("~/foo", Some("/home/x/")), "/home/x/foo");
        assert_eq!(expand_home("/etc/foo", Some("/home/x")), "/etc/foo");
        assert_eq!(expand_home("~/foo", None), "~/foo");
    }
}
