use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    tauri_build::build();

    let out_dir = env::var_os("OUT_DIR").expect("OUT_DIR not set");
    let manifest_dir = env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR not set");
    let toml_path = PathBuf::from(&manifest_dir).join("personal-build.toml");
    let dest = PathBuf::from(&out_dir).join("personal_defaults.rs");

    // Re-run if the TOML appears, disappears, or changes.
    println!("cargo:rerun-if-changed=personal-build.toml");

    // The `personal-build` cargo feature is the hard gate: feature-off
    // means we never read the file, even if it exists. Defence-in-depth
    // against literals leaking into a `--no-default-features` build.
    let feature_on = env::var("CARGO_FEATURE_PERSONAL_BUILD").is_ok();

    let generated = if feature_on && toml_path.exists() {
        let text = fs::read_to_string(&toml_path)
            .unwrap_or_else(|e| panic!("read {}: {}", toml_path.display(), e));
        codegen_entries(&text)
    } else {
        "pub static ENTRIES: &[Entry] = &[];\n".to_string()
    };

    fs::write(&dest, generated)
        .unwrap_or_else(|e| panic!("write {}: {}", dest.display(), e));
}

fn codegen_entries(toml_text: &str) -> String {
    let parsed: toml::Value = toml::from_str(toml_text)
        .unwrap_or_else(|e| panic!("personal-build.toml parse error: {e}"));

    let providers = parsed
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut out = String::from("pub static ENTRIES: &[Entry] = &[\n");
    for (idx, p) in providers.iter().enumerate() {
        let kind_str = p
            .get("kind")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| panic!("personal-build.toml: [[providers]] #{idx} missing `kind`"));
        let kind_variant = match kind_str {
            "github" => "GitHub",
            "gitlab" => "GitLab",
            "gitea" => "Gitea",
            "forgejo" => "Forgejo",
            "bitbucket" => "Bitbucket",
            "generic" => "Generic",
            other => panic!(
                "personal-build.toml: [[providers]] #{idx} unknown kind `{other}` \
                 (expected: github | gitlab | gitea | forgejo | bitbucket | generic)"
            ),
        };

        let hosts = p
            .get("hosts")
            .and_then(|v| v.as_array())
            .unwrap_or_else(|| panic!("personal-build.toml: [[providers]] #{idx} missing `hosts`"));
        if hosts.is_empty() {
            panic!("personal-build.toml: [[providers]] #{idx} `hosts` is empty");
        }
        let host_lits: Vec<String> = hosts
            .iter()
            .map(|h| {
                h.as_str()
                    .unwrap_or_else(|| panic!(
                        "personal-build.toml: [[providers]] #{idx} `hosts` entry is not a string"
                    ))
                    .to_string()
            })
            .map(|s| format!("{s:?}"))
            .collect();

        let client_id = p
            .get("oauth_client_id")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| panic!(
                "personal-build.toml: [[providers]] #{idx} missing `oauth_client_id`"
            ));
        let client_secret = p.get("oauth_client_secret").and_then(|v| v.as_str());

        // `name` is optional — falls back to first host at consume time.
        let name_lit = match p.get("name").and_then(|v| v.as_str()) {
            Some(n) => format!("Some({n:?})"),
            None => "None".to_string(),
        };
        let client_secret_lit = match client_secret {
            Some(s) => format!("Some({s:?})"),
            None => "None".to_string(),
        };

        out.push_str(&format!(
            "    Entry {{\n        \
                name: {name_lit},\n        \
                kind: ProviderKind::{kind_variant},\n        \
                hosts: &[{hosts}],\n        \
                oauth_client_id: {cid:?},\n        \
                oauth_client_secret: {csec},\n    \
             }},\n",
            hosts = host_lits.join(", "),
            cid = client_id,
            csec = client_secret_lit,
        ));
    }
    out.push_str("];\n");
    out
}
