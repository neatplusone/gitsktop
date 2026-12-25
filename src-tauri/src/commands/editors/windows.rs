//! Windows editor detection via the registry's Uninstall keys.
//!
//! Mirrors GitHub Desktop's `app/src/lib/editors/win32.ts`. Per editor we
//! walk a list of `(hive, subkey)` references under
//! `Software\Microsoft\Windows\CurrentVersion\Uninstall` (and its
//! `WOW6432Node` 32-bit counterpart). Each candidate must match a
//! `DisplayName` prefix + `Publisher` we expect; we then resolve the
//! install location (`InstallLocation`, `UninstallString`, or
//! `DisplayIcon`) and check the editor's known executable shim paths.
//!
//! JetBrains products fall back to the JetBrains Toolbox: if the Toolbox
//! itself is registered, we check `<toolbox>/scripts/<name>.cmd`. The
//! `.cmd` shim is marked `uses_shell` so `open_in_editor` routes it
//! through `cmd /C`.

use super::{DetectedEditor, EditorSource};
use chrono::Datelike;
use std::path::PathBuf;
use winreg::enums::*;
use winreg::RegKey;

const HKCU_UNINSTALL: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
const HKLM_UNINSTALL: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
const HKLM_WOW64_UNINSTALL: &str = r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall";

#[derive(Clone, Copy, Debug)]
enum Hive {
    Hkcu,
    Hklm,
}

#[derive(Clone, Debug)]
struct RegRef {
    hive: Hive,
    subkey: String,
}

fn hkcu(name: &str) -> RegRef {
    RegRef { hive: Hive::Hkcu, subkey: format!("{}\\{}", HKCU_UNINSTALL, name) }
}

fn hklm(name: &str) -> RegRef {
    RegRef { hive: Hive::Hklm, subkey: format!("{}\\{}", HKLM_UNINSTALL, name) }
}

fn hklm_wow64(name: &str) -> RegRef {
    RegRef { hive: Hive::Hklm, subkey: format!("{}\\{}", HKLM_WOW64_UNINSTALL, name) }
}

#[derive(Clone, Copy, Debug)]
enum LocationKind {
    InstallLocation,
    UninstallString,
    DisplayIcon,
}

struct WindowsEditor {
    kind: &'static str,
    display_name: &'static str,
    registry_keys: Vec<RegRef>,
    display_name_prefixes: &'static [&'static str],
    publishers: &'static [&'static str],
    location_kind: LocationKind,
    /// Lists of relative path components from `install_location` to a shim.
    /// Empty when `location_kind == DisplayIcon` (the icon path *is* the
    /// resolved executable).
    executable_shim_paths: &'static [&'static [&'static str]],
    /// JetBrains Toolbox script base name (without `.cmd`). Used as a
    /// fallback if the registry lookup fails.
    jetbrains_toolbox_script_name: Option<&'static str>,
}

/// Generate registry-key candidates for a JetBrains IDE across the last
/// three years and plausible release counts. Newer versions ordered first.
fn jetbrains_keys(product: &str) -> Vec<RegRef> {
    let last_year = chrono::Utc::now().year();
    let first_year = last_year - 2;
    let mut keys = Vec::new();
    for year in first_year..=last_year {
        for major in 1..=5 {
            for minor in 0..=5 {
                let name = if minor == 0 {
                    format!("{} {}.{}", product, year, major)
                } else {
                    format!("{} {}.{}.{}", product, year, major, minor)
                };
                keys.push(hklm_wow64(&name));
                keys.push(hkcu(&name));
            }
        }
    }
    keys.reverse();
    keys
}

const JB_SHIM_IDEA: &[&[&str]] = &[&["bin", "idea64.exe"], &["bin", "idea.exe"]];
const JB_SHIM_PHPSTORM: &[&[&str]] = &[&["bin", "phpstorm64.exe"], &["bin", "phpstorm.exe"]];
const JB_SHIM_WEBSTORM: &[&[&str]] = &[&["bin", "webstorm64.exe"], &["bin", "webstorm.exe"]];
const JB_SHIM_PYCHARM: &[&[&str]] = &[&["bin", "pycharm64.exe"], &["bin", "pycharm.exe"]];
const JB_SHIM_CLION: &[&[&str]] = &[&["bin", "clion64.exe"], &["bin", "clion.exe"]];
const JB_SHIM_RUBYMINE: &[&[&str]] = &[&["bin", "rubymine64.exe"], &["bin", "rubymine.exe"]];
const JB_SHIM_GOLAND: &[&[&str]] = &[&["bin", "goland64.exe"], &["bin", "goland.exe"]];
const JB_SHIM_DATASPELL: &[&[&str]] = &[&["bin", "dataspell64.exe"], &["bin", "dataspell.exe"]];
const JB_SHIM_RUSTROVER: &[&[&str]] = &[&["bin", "rustrover64.exe"], &["bin", "rustrover.exe"]];
const JB_SHIM_RIDER: &[&[&str]] = &[&["bin", "rider64.exe"], &["bin", "rider.exe"]];

fn editors_table() -> Vec<WindowsEditor> {
    vec![
        WindowsEditor {
            kind: "atom",
            display_name: "Atom",
            registry_keys: vec![hkcu("atom")],
            display_name_prefixes: &["Atom"],
            publishers: &["GitHub Inc."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "atom.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "atom-beta",
            display_name: "Atom Beta",
            registry_keys: vec![hkcu("atom-beta")],
            display_name_prefixes: &["Atom Beta"],
            publishers: &["GitHub Inc."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "atom-beta.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "atom-nightly",
            display_name: "Atom Nightly",
            registry_keys: vec![hkcu("atom-nightly")],
            display_name_prefixes: &["Atom Nightly"],
            publishers: &["GitHub Inc."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "atom-nightly.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "vscode",
            display_name: "Visual Studio Code",
            registry_keys: vec![
                hkcu("{771FD6B0-FA20-440A-A002-3B3BAC16DC50}_is1"),
                hkcu("{D628A17A-9713-46BF-8D57-E671B46A741E}_is1"),
                hkcu("{D9E514E7-1A56-452D-9337-2990C0DC4310}_is1"),
                hklm("{EA457B21-F73E-494C-ACAB-524FDE069978}_is1"),
                hklm_wow64("{F8A2A208-72B3-4D61-95FC-8A65D340689B}_is1"),
                hklm("{A5270FC5-65AD-483E-AC30-2C276B63D0AC}_is1"),
            ],
            display_name_prefixes: &["Microsoft Visual Studio Code"],
            publishers: &["Microsoft Corporation"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "code.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "vscode-insiders",
            display_name: "Visual Studio Code (Insiders)",
            registry_keys: vec![
                hkcu("{217B4C08-948D-4276-BFBB-BEE930AE5A2C}_is1"),
                hkcu("{26F4A15E-E392-4887-8C09-7BC55712FD5B}_is1"),
                hkcu("{69BD8F7B-65EB-4C6F-A14E-44CFA83712C0}_is1"),
                hklm("{1287CAD5-7C8D-410D-88B9-0D1EE4A83FF2}_is1"),
                hklm_wow64("{C26E74D1-022E-4238-8B9D-1E7564A36CC9}_is1"),
                hklm("{0AEDB616-9614-463B-97D7-119DD86CCA64}_is1"),
            ],
            display_name_prefixes: &["Microsoft Visual Studio Code Insiders"],
            publishers: &["Microsoft Corporation"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "code-insiders.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "vscodium",
            display_name: "VSCodium",
            registry_keys: vec![
                hkcu("{2E1F05D1-C245-4562-81EE-28188DB6FD17}_is1"),
                hkcu("{0FD05EB4-651E-4E78-A062-515204B47A3A}_is1"),
                hkcu("{57FD70A5-1B8D-4875-9F40-C5553F094828}_is1"),
                hklm("{88DA3577-054F-4CA1-8122-7D820494CFFB}_is1"),
                hklm_wow64("{763CBF88-25C6-4B10-952F-326AE657F16B}_is1"),
                hklm("{67DEE444-3D04-4258-B92A-BC1F0FF2CAE4}_is1"),
                hkcu("{C6065F05-9603-4FC4-8101-B9781A25D88E}}_is1"),
                hkcu("{3AEBF0C8-F733-4AD4-BADE-FDB816D53D7B}_is1"),
                hklm("{D77B7E06-80BA-4137-BCF4-654B95CCEBC5}_is1"),
                hklm_wow64("{E34003BB-9E10-4501-8C11-BE3FAA83F23F}_is1"),
                hklm("{D1ACE434-89C5-48D1-88D3-E2991DF85475}_is1"),
            ],
            display_name_prefixes: &["VSCodium"],
            publishers: &["VSCodium", "Microsoft Corporation"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "codium.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "vscodium-insiders",
            display_name: "VSCodium (Insiders)",
            registry_keys: vec![
                hkcu("{20F79D0D-A9AC-4220-9A81-CE675FFB6B41}_is1"),
                hkcu("{ED2E5618-3E7E-4888-BF3C-A6CCC84F586F}_is1"),
                hkcu("{2E362F92-14EA-455A-9ABD-3E656BBBFE71}_is1"),
                hklm("{B2E0DDB2-120E-4D34-9F7E-8C688FF839A2}_is1"),
                hklm_wow64("{EF35BB36-FA7E-4BB9-B7DA-D1E09F2DA9C9}_is1"),
                hklm("{44721278-64C6-4513-BC45-D48E07830599}_is1"),
            ],
            display_name_prefixes: &["VSCodium Insiders", "VSCodium (Insiders)"],
            publishers: &["VSCodium"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["bin", "codium-insiders.cmd"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "sublime",
            display_name: "Sublime Text",
            registry_keys: vec![
                hklm("Sublime Text_is1"),
                hklm("Sublime Text 3_is1"),
            ],
            display_name_prefixes: &["Sublime Text"],
            publishers: &["Sublime HQ Pty Ltd"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["subl.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "brackets",
            display_name: "Brackets",
            registry_keys: vec![hklm_wow64("{4F3B6E8C-401B-4EDE-A423-6481C239D6FF}")],
            display_name_prefixes: &["Brackets"],
            publishers: &["brackets.io"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["Brackets.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "coldfusion-builder",
            display_name: "ColdFusion Builder",
            registry_keys: vec![
                hklm("Adobe ColdFusion Builder 3_is1"),
                hklm("Adobe ColdFusion Builder 2016"),
            ],
            display_name_prefixes: &["Adobe ColdFusion Builder"],
            publishers: &["Adobe Systems Incorporated"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["CFBuilder.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "typora",
            display_name: "Typora",
            registry_keys: vec![
                hklm("{37771A20-7167-44C0-B322-FD3E54C56156}_is1"),
                hklm_wow64("{37771A20-7167-44C0-B322-FD3E54C56156}_is1"),
            ],
            display_name_prefixes: &["Typora"],
            publishers: &["typora.io"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["typora.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "slickedit",
            display_name: "SlickEdit",
            registry_keys: vec![
                hklm("{18406187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm_wow64("{18006187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{18606187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm_wow64("{18206187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{15406187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm_wow64("{15006187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{10C06187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{10406187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{0DC06187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{0D406187-F49E-4822-CAF2-1D25C0C83BA2}"),
                hklm("{7CC0E567-ACD6-41E8-95DA-154CEEDB0A18}"),
            ],
            display_name_prefixes: &["SlickEdit"],
            publishers: &["SlickEdit Inc."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["win", "vs.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "aptana-studio",
            display_name: "Aptana Studio 3",
            registry_keys: vec![hklm_wow64("{2D6C1116-78C6-469C-9923-3E549218773F}")],
            display_name_prefixes: &["Aptana Studio"],
            publishers: &["Appcelerator"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["AptanaStudio3.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "webstorm",
            display_name: "JetBrains WebStorm",
            registry_keys: jetbrains_keys("WebStorm"),
            display_name_prefixes: &["WebStorm"],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_WEBSTORM,
            jetbrains_toolbox_script_name: Some("webstorm"),
        },
        WindowsEditor {
            kind: "phpstorm",
            display_name: "JetBrains PhpStorm",
            registry_keys: jetbrains_keys("PhpStorm"),
            display_name_prefixes: &["PhpStorm"],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_PHPSTORM,
            jetbrains_toolbox_script_name: Some("phpstorm"),
        },
        WindowsEditor {
            kind: "android-studio",
            display_name: "Android Studio",
            registry_keys: vec![hklm("Android Studio")],
            display_name_prefixes: &["Android Studio"],
            publishers: &["Google LLC"],
            location_kind: LocationKind::UninstallString,
            executable_shim_paths: &[
                &["..", "bin", "studio64.exe"],
                &["..", "bin", "studio.exe"],
            ],
            jetbrains_toolbox_script_name: Some("studio"),
        },
        WindowsEditor {
            kind: "notepadpp",
            display_name: "Notepad++",
            registry_keys: vec![hklm("Notepad++"), hklm_wow64("Notepad++")],
            display_name_prefixes: &["Notepad++"],
            publishers: &["Notepad++ Team"],
            location_kind: LocationKind::DisplayIcon,
            executable_shim_paths: &[],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "rider",
            display_name: "JetBrains Rider",
            registry_keys: jetbrains_keys("JetBrains Rider"),
            display_name_prefixes: &["JetBrains Rider"],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_RIDER,
            jetbrains_toolbox_script_name: Some("rider"),
        },
        WindowsEditor {
            kind: "rstudio",
            display_name: "RStudio",
            registry_keys: vec![hklm_wow64("RStudio")],
            display_name_prefixes: &["RStudio"],
            publishers: &["RStudio", "Posit Software"],
            location_kind: LocationKind::DisplayIcon,
            executable_shim_paths: &[],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "intellij",
            display_name: "JetBrains IntelliJ IDEA",
            registry_keys: jetbrains_keys("IntelliJ IDEA"),
            display_name_prefixes: &["IntelliJ IDEA "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_IDEA,
            jetbrains_toolbox_script_name: Some("idea"),
        },
        WindowsEditor {
            kind: "intellij-ce",
            display_name: "JetBrains IntelliJ IDEA Community Edition",
            registry_keys: jetbrains_keys("IntelliJ IDEA Community Edition"),
            display_name_prefixes: &["IntelliJ IDEA Community Edition "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_IDEA,
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "pycharm",
            display_name: "JetBrains PyCharm",
            registry_keys: jetbrains_keys("PyCharm"),
            display_name_prefixes: &["PyCharm "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_PYCHARM,
            jetbrains_toolbox_script_name: Some("pycharm"),
        },
        WindowsEditor {
            kind: "pycharm-ce",
            display_name: "JetBrains PyCharm Community Edition",
            registry_keys: jetbrains_keys("PyCharm Community Edition"),
            display_name_prefixes: &["PyCharm Community Edition"],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_PYCHARM,
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "clion",
            display_name: "JetBrains CLion",
            registry_keys: jetbrains_keys("CLion"),
            display_name_prefixes: &["CLion "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_CLION,
            jetbrains_toolbox_script_name: Some("clion"),
        },
        WindowsEditor {
            kind: "rubymine",
            display_name: "JetBrains RubyMine",
            registry_keys: jetbrains_keys("RubyMine"),
            display_name_prefixes: &["RubyMine "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_RUBYMINE,
            jetbrains_toolbox_script_name: Some("rubymine"),
        },
        WindowsEditor {
            kind: "goland",
            display_name: "JetBrains GoLand",
            registry_keys: jetbrains_keys("GoLand"),
            display_name_prefixes: &["GoLand "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_GOLAND,
            jetbrains_toolbox_script_name: Some("goland"),
        },
        WindowsEditor {
            kind: "fleet",
            display_name: "JetBrains Fleet",
            registry_keys: vec![hklm("Fleet")],
            display_name_prefixes: &["Fleet "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::DisplayIcon,
            executable_shim_paths: &[],
            jetbrains_toolbox_script_name: Some("fleet"),
        },
        WindowsEditor {
            kind: "dataspell",
            display_name: "JetBrains DataSpell",
            registry_keys: jetbrains_keys("DataSpell"),
            display_name_prefixes: &["DataSpell "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_DATASPELL,
            jetbrains_toolbox_script_name: Some("dataspell"),
        },
        WindowsEditor {
            kind: "rustrover",
            display_name: "JetBrains RustRover",
            registry_keys: jetbrains_keys("RustRover"),
            display_name_prefixes: &["RustRover "],
            publishers: &["JetBrains s.r.o."],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: JB_SHIM_RUSTROVER,
            jetbrains_toolbox_script_name: Some("rustrover"),
        },
        WindowsEditor {
            kind: "pulsar",
            display_name: "Pulsar",
            registry_keys: vec![
                hkcu("0949b555-c22c-56b7-873a-a960bdefa81f"),
                hklm("0949b555-c22c-56b7-873a-a960bdefa81f"),
            ],
            display_name_prefixes: &["Pulsar"],
            publishers: &["Pulsar-Edit"],
            location_kind: LocationKind::InstallLocation,
            executable_shim_paths: &[&["..", "pulsar", "Pulsar.exe"]],
            jetbrains_toolbox_script_name: None,
        },
        WindowsEditor {
            kind: "cursor",
            display_name: "Cursor",
            registry_keys: vec![hkcu("62625861-8486-5be9-9e46-1da50df5f8ff")],
            display_name_prefixes: &["Cursor"],
            publishers: &["Cursor AI, Inc."],
            location_kind: LocationKind::DisplayIcon,
            executable_shim_paths: &[],
            jetbrains_toolbox_script_name: None,
        },
    ]
}

pub fn detect() -> Vec<DetectedEditor> {
    let editors = editors_table();
    let mut out = Vec::with_capacity(editors.len());

    for ed in &editors {
        let resolved = find_application(ed)
            .or_else(|| find_jetbrains_toolbox_app(ed).map(|p| (p, EditorSource::Toolbox)));

        let installed = resolved.is_some();
        let (command, source) = resolved.unwrap_or_else(|| {
            (ed.display_name.to_string(), EditorSource::Registry)
        });
        let uses_shell = command.to_ascii_lowercase().ends_with(".cmd");

        out.push(DetectedEditor {
            kind: ed.kind.to_string(),
            display_name: ed.display_name.to_string(),
            command,
            installed,
            version: None,
            source,
            uses_shell,
        });
    }

    out
}

fn open_key(reg: &RegRef) -> Option<RegKey> {
    let root = match reg.hive {
        Hive::Hkcu => RegKey::predef(HKEY_CURRENT_USER),
        Hive::Hklm => RegKey::predef(HKEY_LOCAL_MACHINE),
    };
    root.open_subkey(&reg.subkey).ok()
}

fn get_value(key: &RegKey, name: &str) -> String {
    key.get_value::<String, _>(name).unwrap_or_default()
}

fn validate_starts_with(value: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|p| value.starts_with(p))
}

fn clean_display_icon(value: &str) -> String {
    // Strip ",<index>" suffix and surrounding quotes.
    let head = value.split(',').next().unwrap_or(value);
    head.trim_matches('"').to_string()
}

fn find_application(ed: &WindowsEditor) -> Option<(String, EditorSource)> {
    for reg in &ed.registry_keys {
        let Some(key) = open_key(reg) else { continue };

        let display_name = get_value(&key, "DisplayName");
        let publisher = get_value(&key, "Publisher");

        if !validate_starts_with(&display_name, ed.display_name_prefixes) {
            continue;
        }
        if !ed.publishers.iter().any(|p| publisher == *p) {
            continue;
        }

        match ed.location_kind {
            LocationKind::DisplayIcon => {
                let raw = get_value(&key, "DisplayIcon");
                let path = clean_display_icon(&raw);
                if !path.is_empty() && PathBuf::from(&path).exists() {
                    return Some((path, EditorSource::Registry));
                }
            }
            LocationKind::InstallLocation | LocationKind::UninstallString => {
                let value_name = match ed.location_kind {
                    LocationKind::InstallLocation => "InstallLocation",
                    LocationKind::UninstallString => "UninstallString",
                    _ => unreachable!(),
                };
                let base = get_value(&key, value_name);
                if base.is_empty() {
                    continue;
                }
                for shim in ed.executable_shim_paths {
                    let mut p = PathBuf::from(&base);
                    for part in *shim {
                        p.push(part);
                    }
                    if p.exists() {
                        return Some((p.to_string_lossy().into_owned(), EditorSource::Registry));
                    }
                }
            }
        }
    }
    None
}

fn find_jetbrains_toolbox_app(ed: &WindowsEditor) -> Option<String> {
    let script = ed.jetbrains_toolbox_script_name?;
    let candidates = [hkcu("toolbox"), hklm_wow64("toolbox")];

    for reg in &candidates {
        let Some(key) = open_key(reg) else { continue };
        let uninstall = get_value(&key, "UninstallString");
        if uninstall.is_empty() {
            continue;
        }
        // UninstallString points at an .exe; walk up two parents to the
        // Toolbox install root, then into scripts/<name>.cmd.
        let mut p = PathBuf::from(&uninstall);
        p.pop(); // file
        p.pop(); // bin/
        p.push("scripts");
        p.push(format!("{}.cmd", script));
        if p.exists() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}
