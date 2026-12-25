//! macOS editor detection via Spotlight bundle-ID lookup.
//!
//! For each editor we run `mdfind "kMDItemCFBundleIdentifier == '<id>'"`
//! and take the first matching `.app` path. `mdfind` is dep-free and ships
//! with every macOS install — it queries the same metadata index that
//! Launch Services uses.
//!
//! No `--version` checks (macOS apps don't have a uniform version surface
//! and we already display the channel/edition in the name).

use super::{DetectedEditor, EditorSource};
use std::path::Path;

struct MacEditor {
    kind: &'static str,
    display_name: &'static str,
    /// Candidate bundle identifiers. First one Spotlight resolves wins.
    bundle_ids: &'static [&'static str],
}

const EDITORS: &[MacEditor] = &[
    MacEditor {
        kind: "atom",
        display_name: "Atom",
        bundle_ids: &["com.github.atom"],
    },
    MacEditor {
        kind: "aptana-studio",
        display_name: "Aptana Studio",
        bundle_ids: &["aptana.studio"],
    },
    MacEditor {
        kind: "eclipse-java",
        display_name: "Eclipse IDE for Java Developers",
        bundle_ids: &["epp.package.java"],
    },
    MacEditor {
        kind: "eclipse-jee",
        display_name: "Eclipse IDE for Enterprise Java and Web Developers",
        bundle_ids: &["epp.package.jee"],
    },
    MacEditor {
        kind: "eclipse-cpp",
        display_name: "Eclipse IDE for C/C++ Developers",
        bundle_ids: &["epp.package.cpp"],
    },
    MacEditor {
        kind: "eclipse-committers",
        display_name: "Eclipse IDE for Eclipse Committers",
        bundle_ids: &["epp.package.committers"],
    },
    MacEditor {
        kind: "eclipse-embedcpp",
        display_name: "Eclipse IDE for Embedded C/C++ Developers",
        bundle_ids: &["epp.package.embedcpp"],
    },
    MacEditor {
        kind: "eclipse-php",
        display_name: "Eclipse IDE for PHP Developers",
        bundle_ids: &["epp.package.php"],
    },
    MacEditor {
        kind: "eclipse-dsl",
        display_name: "Eclipse IDE for Java and DSL Developers",
        bundle_ids: &["epp.package.dsl"],
    },
    MacEditor {
        kind: "eclipse-rcp",
        display_name: "Eclipse IDE for RCP and RAP Developers",
        bundle_ids: &["epp.package.rcp"],
    },
    MacEditor {
        kind: "eclipse-modeling",
        display_name: "Eclipse Modeling Tools",
        bundle_ids: &["epp.package.modeling"],
    },
    MacEditor {
        kind: "eclipse-parallel",
        display_name: "Eclipse IDE for Scientific Computing",
        bundle_ids: &["epp.package.parallel"],
    },
    MacEditor {
        kind: "eclipse-scout",
        display_name: "Eclipse IDE for Scout Developers",
        bundle_ids: &["epp.package.scout"],
    },
    MacEditor {
        kind: "macvim",
        display_name: "MacVim",
        bundle_ids: &["org.vim.MacVim"],
    },
    MacEditor {
        kind: "neovide",
        display_name: "Neovide",
        bundle_ids: &["com.neovide.neovide"],
    },
    MacEditor {
        kind: "vimr",
        display_name: "VimR",
        bundle_ids: &["com.qvacua.VimR"],
    },
    MacEditor {
        kind: "vscode",
        display_name: "Visual Studio Code",
        bundle_ids: &["com.microsoft.VSCode"],
    },
    MacEditor {
        kind: "vscode-insiders",
        display_name: "Visual Studio Code (Insiders)",
        bundle_ids: &["com.microsoft.VSCodeInsiders"],
    },
    MacEditor {
        kind: "vscodium",
        display_name: "VSCodium",
        bundle_ids: &["com.visualstudio.code.oss", "com.vscodium"],
    },
    MacEditor {
        kind: "sublime",
        display_name: "Sublime Text",
        bundle_ids: &["com.sublimetext.4", "com.sublimetext.3", "com.sublimetext.2"],
    },
    MacEditor {
        kind: "bbedit",
        display_name: "BBEdit",
        bundle_ids: &["com.barebones.bbedit"],
    },
    MacEditor {
        kind: "phpstorm",
        display_name: "PhpStorm",
        bundle_ids: &["com.jetbrains.PhpStorm"],
    },
    MacEditor {
        kind: "pycharm",
        display_name: "PyCharm",
        bundle_ids: &["com.jetbrains.PyCharm"],
    },
    MacEditor {
        kind: "pycharm-ce",
        display_name: "PyCharm Community Edition",
        bundle_ids: &["com.jetbrains.pycharm.ce"],
    },
    MacEditor {
        kind: "dataspell",
        display_name: "DataSpell",
        bundle_ids: &["com.jetbrains.DataSpell"],
    },
    MacEditor {
        kind: "rubymine",
        display_name: "RubyMine",
        bundle_ids: &["com.jetbrains.RubyMine"],
    },
    MacEditor {
        kind: "rustrover",
        display_name: "RustRover",
        bundle_ids: &["com.jetbrains.RustRover"],
    },
    MacEditor {
        kind: "rstudio",
        display_name: "RStudio",
        bundle_ids: &["org.rstudio.RStudio", "com.rstudio.desktop"],
    },
    MacEditor {
        kind: "textmate",
        display_name: "TextMate",
        bundle_ids: &["com.macromates.TextMate"],
    },
    MacEditor {
        kind: "brackets",
        display_name: "Brackets",
        bundle_ids: &["io.brackets.appshell"],
    },
    MacEditor {
        kind: "webstorm",
        display_name: "WebStorm",
        bundle_ids: &["com.jetbrains.WebStorm"],
    },
    MacEditor {
        kind: "clion",
        display_name: "CLion",
        bundle_ids: &["com.jetbrains.CLion"],
    },
    MacEditor {
        kind: "typora",
        display_name: "Typora",
        bundle_ids: &["abnerworks.Typora"],
    },
    MacEditor {
        kind: "coderunner",
        display_name: "CodeRunner",
        bundle_ids: &["com.krill.CodeRunner"],
    },
    MacEditor {
        kind: "slickedit",
        display_name: "SlickEdit",
        bundle_ids: &[
            "com.slickedit.SlickEditPro2018",
            "com.slickedit.SlickEditPro2017",
            "com.slickedit.SlickEditPro2016",
            "com.slickedit.SlickEditPro2015",
        ],
    },
    MacEditor {
        kind: "intellij",
        display_name: "IntelliJ IDEA",
        bundle_ids: &["com.jetbrains.intellij"],
    },
    MacEditor {
        kind: "intellij-ce",
        display_name: "IntelliJ IDEA Community Edition",
        bundle_ids: &["com.jetbrains.intellij.ce"],
    },
    MacEditor {
        kind: "xcode",
        display_name: "Xcode",
        bundle_ids: &["com.apple.dt.Xcode"],
    },
    MacEditor {
        kind: "goland",
        display_name: "GoLand",
        bundle_ids: &["com.jetbrains.goland"],
    },
    MacEditor {
        kind: "android-studio",
        display_name: "Android Studio",
        bundle_ids: &["com.google.android.studio"],
    },
    MacEditor {
        kind: "rider",
        display_name: "Rider",
        bundle_ids: &["com.jetbrains.rider"],
    },
    MacEditor {
        kind: "nova",
        display_name: "Nova",
        bundle_ids: &["com.panic.Nova"],
    },
    MacEditor {
        kind: "emacs",
        display_name: "Emacs",
        bundle_ids: &["org.gnu.Emacs"],
    },
    MacEditor {
        kind: "lite-xl",
        display_name: "Lite XL",
        bundle_ids: &["com.lite-xl"],
    },
    MacEditor {
        kind: "fleet",
        display_name: "Fleet",
        bundle_ids: &["Fleet.app"],
    },
    MacEditor {
        kind: "pulsar",
        display_name: "Pulsar",
        bundle_ids: &["dev.pulsar-edit.pulsar"],
    },
    MacEditor {
        kind: "zed",
        display_name: "Zed",
        bundle_ids: &["dev.zed.Zed"],
    },
    MacEditor {
        kind: "zed-preview",
        display_name: "Zed (Preview)",
        bundle_ids: &["dev.zed.Zed-Preview"],
    },
    MacEditor {
        kind: "cursor",
        display_name: "Cursor",
        bundle_ids: &["com.todesktop.230313mzl4w4u92"],
    },
];

pub fn detect() -> Vec<DetectedEditor> {
    let mut out = Vec::with_capacity(EDITORS.len());

    for ed in EDITORS {
        let found = ed.bundle_ids.iter().find_map(|id| find_by_bundle_id(id));
        let installed = found.is_some();
        let command = found.unwrap_or_else(|| ed.display_name.to_string());

        out.push(DetectedEditor {
            kind: ed.kind.to_string(),
            display_name: ed.display_name.to_string(),
            command,
            installed,
            version: None,
            source: EditorSource::Bundle,
            uses_shell: false,
        });
    }

    out
}

fn find_by_bundle_id(id: &str) -> Option<String> {
    let query = format!("kMDItemCFBundleIdentifier == '{}'", id);
    let out = std::process::Command::new("mdfind")
        .arg(&query)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if Path::new(trimmed).exists() {
            return Some(trimmed.to_string());
        }
    }
    None
}
