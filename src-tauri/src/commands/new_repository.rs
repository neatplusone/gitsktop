//! `create_repository` — full new-repo creation with optional README,
//! .gitignore template, and LICENSE template. Used by the
//! NewRepositoryDialog.

use crate::config;
use crate::error::{AppError, AppResult};
use crate::git_cli;
use std::path::PathBuf;

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct CreateRepoOptions {
    #[serde(default = "default_main")]
    pub default_branch: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub init_readme: bool,
    /// Key into the inlined .gitignore templates: "node" | "python" | "rust"
    /// | "go" | "tauri" | None.
    #[serde(default)]
    pub gitignore_template: Option<String>,
    /// Key into the inlined LICENSE templates: "mit" | "apache-2.0" |
    /// "gpl-3.0" | None.
    #[serde(default)]
    pub license_template: Option<String>,
    /// Used in licence year + holder substitution. Falls back to "[holder]"
    /// if empty.
    #[serde(default)]
    pub license_holder: Option<String>,
}

fn default_main() -> String {
    "main".into()
}

#[tauri::command]
pub fn create_repository(
    parent_path: PathBuf,
    name: String,
    options: CreateRepoOptions,
) -> AppResult<PathBuf> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Config("Repository name is required".into()));
    }
    // Disallow path-separator and a few obviously-bad chars.
    if name.contains('/') || name.contains('\\') || name.starts_with('.') {
        return Err(AppError::Config(
            "Repository name can't contain '/', '\\\\', or start with '.'".into(),
        ));
    }
    if !parent_path.is_dir() {
        // The default parent is `~/Documents/Gitsktop` (see
        // `config::default_repos_dir`), which doesn't exist on first
        // run — and the user may also pick a not-yet-created folder.
        // Create on demand; surface a clean error if we can't (e.g.
        // permission denied on the grandparent).
        std::fs::create_dir_all(&parent_path).map_err(|e| {
            AppError::InvalidPath(format!(
                "could not create parent directory {}: {}",
                parent_path.display(),
                e
            ))
        })?;
    }
    let target = parent_path.join(name);
    if target.exists() {
        let is_empty = std::fs::read_dir(&target)
            .map(|mut it| it.next().is_none())
            .unwrap_or(false);
        if !is_empty {
            return Err(AppError::InvalidPath(format!(
                "target directory is not empty: {}",
                target.display()
            )));
        }
    } else {
        std::fs::create_dir(&target)?;
    }

    let branch = if options.default_branch.trim().is_empty() {
        "main".to_string()
    } else {
        options.default_branch.trim().to_string()
    };

    // git init --initial-branch <branch> <target>
    // Requires git >= 2.28 for --initial-branch; user's git is 2.43.
    let init_out = git_cli::git_command()
        .arg("init")
        .arg("--initial-branch")
        .arg(&branch)
        .arg(&target)
        .output()?;
    if !init_out.status.success() {
        return Err(AppError::Git(format!(
            "git init failed: {}",
            String::from_utf8_lossy(&init_out.stderr).trim()
        )));
    }

    if options.init_readme {
        let mut content = String::new();
        content.push_str(&format!("# {}\n", name));
        if let Some(desc) = options.description.as_deref().filter(|s| !s.trim().is_empty()) {
            content.push('\n');
            content.push_str(desc.trim());
            content.push('\n');
        }
        std::fs::write(target.join("README.md"), content)?;
    }

    if let Some(kind) = options.gitignore_template.as_deref() {
        if let Some(text) = gitignore_template(kind) {
            std::fs::write(target.join(".gitignore"), text)?;
        }
    }

    if let Some(kind) = options.license_template.as_deref() {
        let holder = options
            .license_holder
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("[holder]");
        if let Some(text) = license_template(kind, holder) {
            std::fs::write(target.join("LICENSE"), text)?;
        }
    }

    let canon = std::fs::canonicalize(&target)?;
    config::append_audit(&format!(
        "repo.create {} (branch={}, readme={}, gitignore={}, license={})",
        canon.display(),
        branch,
        options.init_readme,
        options.gitignore_template.as_deref().unwrap_or("none"),
        options.license_template.as_deref().unwrap_or("none"),
    ))?;
    Ok(canon)
}

fn gitignore_template(kind: &str) -> Option<&'static str> {
    match kind.to_lowercase().as_str() {
        "node" | "nodejs" | "node.js" => Some(
            "# Dependencies\nnode_modules/\n\n# Build output\ndist/\nbuild/\n.vite/\n\n# Env\n.env\n.env.local\n.env.*.local\n\n# Logs\n*.log\nnpm-debug.log*\nyarn-debug.log*\npnpm-debug.log*\n\n# OS\n.DS_Store\nThumbs.db\n",
        ),
        "python" => Some(
            "# Byte-compiled\n__pycache__/\n*.py[cod]\n*$py.class\n\n# Virtualenv\n.venv/\nvenv/\nenv/\n\n# Distribution / packaging\n*.egg-info/\ndist/\nbuild/\n\n# Tooling caches\n.pytest_cache/\n.mypy_cache/\n.ruff_cache/\n.tox/\n\n# Env\n.env\n.env.local\n\n# OS\n.DS_Store\n",
        ),
        "rust" => Some(
            "# Cargo build artifacts\n/target/\n\n# Editor backups\n**/*.rs.bk\n\n# Env\n.env\n\n# OS\n.DS_Store\n",
        ),
        "go" => Some(
            "# Binaries\n*.exe\n*.dll\n*.so\n*.dylib\n*.test\n*.out\n\n# Dep + workspace\nvendor/\ngo.work\n\n# Env\n.env\n\n# OS\n.DS_Store\n",
        ),
        "tauri" => Some(
            "# Frontend\nnode_modules/\ndist/\n.vite/\n\n# Rust\n/src-tauri/target/\n/src-tauri/gen/schemas/\n\n# Env\n.env\n.env.local\n\n# OS\n.DS_Store\n",
        ),
        "java" => Some(
            "# Compiled class files\n*.class\n\n# Build output\ntarget/\nbuild/\nout/\n\n# Gradle\n.gradle/\n\n# Maven\n.mvn/\n\n# Package files\n*.jar\n*.war\n*.ear\n\n# Logs\n*.log\n\n# IDE\n.idea/\n*.iml\n.classpath\n.project\n.settings/\n\n# OS\n.DS_Store\n",
        ),
        "cpp" | "c++" | "c" => Some(
            "# Object + archive files\n*.o\n*.obj\n*.a\n*.lib\n*.so\n*.dylib\n*.dll\n\n# Executables\n*.exe\n*.out\n*.app\n\n# Build directories\nbuild/\ncmake-build-*/\n\n# CMake\nCMakeCache.txt\nCMakeFiles/\n\n# OS\n.DS_Store\n",
        ),
        "csharp" | "c#" | "dotnet" | ".net" => Some(
            "# Build results\nbin/\nobj/\n\n# Visual Studio\n.vs/\n*.user\n*.suo\n\n# Rider\n.idea/\n\n# NuGet\n*.nupkg\npackages/\n\n# Env\n.env\n\n# OS\n.DS_Store\n",
        ),
        "ruby" => Some(
            "# Bundler\n/.bundle/\nvendor/bundle/\n\n# Gems\n*.gem\n\n# Rails / logs / tmp\n/log/*\n/tmp/*\n!/log/.keep\n!/tmp/.keep\n\n# Env\n.env\n.env.local\n\n# Coverage\n/coverage/\n\n# OS\n.DS_Store\n",
        ),
        "swift" => Some(
            "# Xcode\nbuild/\nDerivedData/\n*.xcuserstate\n*.xcworkspace/xcuserdata/\n\n# Swift Package Manager\n.build/\n.swiftpm/\nPackage.resolved\n\n# CocoaPods\nPods/\n\n# OS\n.DS_Store\n",
        ),
        "kotlin" => Some(
            "# Compiled\n*.class\n\n# Gradle\n.gradle/\nbuild/\n\n# IDE\n.idea/\n*.iml\n\n# OS\n.DS_Store\n",
        ),
        "elixir" => Some(
            "# Build\n/_build/\n/cover/\n/deps/\n/doc/\n/.fetch\n\n# Secrets / env\n.env\n*.secret.exs\n\n# Crash dumps\nerl_crash.dump\n\n# OS\n.DS_Store\n",
        ),
        "dart" | "flutter" => Some(
            "# Dart / Pub\n.dart_tool/\n.packages\nbuild/\npubspec.lock\n\n# Flutter\n.flutter-plugins\n.flutter-plugins-dependencies\n\n# OS\n.DS_Store\n",
        ),
        "unity" => Some(
            "# Unity generated\n[Ll]ibrary/\n[Tt]emp/\n[Oo]bj/\n[Bb]uild/\n[Bb]uilds/\n[Ll]ogs/\n[Uu]serSettings/\n\n# Asset meta (keep) — only ignore build artifacts\n*.pidb\n*.booproj\n*.svd\n*.pdb\n\n# OS\n.DS_Store\n",
        ),
        "visualstudio" | "vs" => Some(
            "# Build results\n[Dd]ebug/\n[Rr]elease/\nbin/\nobj/\n\n# Visual Studio\n.vs/\n*.user\n*.suo\n*.userprefs\n\n# OS\n.DS_Store\n",
        ),
        "terraform" => Some(
            "# Local state\n*.tfstate\n*.tfstate.*\n\n# Crash logs\ncrash.log\n\n# Provider plugins + lock (keep .terraform.lock.hcl)\n.terraform/\n\n# Variable files with secrets\n*.tfvars\n*.tfvars.json\n!example.tfvars\n\n# OS\n.DS_Store\n",
        ),
        _ => None,
    }
}

fn license_template(kind: &str, holder: &str) -> Option<String> {
    let year = chrono::Utc::now().format("%Y").to_string();
    match kind.to_lowercase().as_str() {
        "mit" => Some(format!(
            "MIT License\n\nCopyright (c) {year} {holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the \"Software\"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n",
            year = year, holder = holder
        )),
        "apache-2.0" | "apache" => Some(format!(
            "                                 Apache License\n                           Version 2.0, January 2004\n                        http://www.apache.org/licenses/\n\n   Copyright {year} {holder}\n\n   Licensed under the Apache License, Version 2.0 (the \"License\");\n   you may not use this file except in compliance with the License.\n   You may obtain a copy of the License at\n\n       http://www.apache.org/licenses/LICENSE-2.0\n\n   Unless required by applicable law or agreed to in writing, software\n   distributed under the License is distributed on an \"AS IS\" BASIS,\n   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n   See the License for the specific language governing permissions and\n   limitations under the License.\n\n(Full Apache-2.0 text omitted for brevity — see https://www.apache.org/licenses/LICENSE-2.0 for the canonical version, then replace this notice with it.)\n",
            year = year, holder = holder
        )),
        "gpl-3.0" | "gpl" => Some(format!(
            "                    GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007\n\n Copyright (C) {year} {holder}\n\n Everyone is permitted to copy and distribute verbatim copies of this\n license document, but changing it is not allowed.\n\n(Full GPL-3.0 text omitted for brevity — see https://www.gnu.org/licenses/gpl-3.0.txt for the canonical version, then replace this notice with it.)\n",
            year = year, holder = holder
        )),
        // Short, stable license texts reproduced in full.
        "bsd-2-clause" | "bsd-2" => Some(format!(
            "BSD 2-Clause License\n\nCopyright (c) {year}, {holder}\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this\n   list of conditions and the following disclaimer.\n\n2. Redistributions in binary form must reproduce the above copyright notice,\n   this list of conditions and the following disclaimer in the documentation\n   and/or other materials provided with the distribution.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS \"AS IS\"\nAND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\nIMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\nDISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\nFOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\nDAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\nSERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\nCAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\nOR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n",
            year = year, holder = holder
        )),
        "bsd-3-clause" | "bsd-3" | "bsd" => Some(format!(
            "BSD 3-Clause License\n\nCopyright (c) {year}, {holder}\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are met:\n\n1. Redistributions of source code must retain the above copyright notice, this\n   list of conditions and the following disclaimer.\n\n2. Redistributions in binary form must reproduce the above copyright notice,\n   this list of conditions and the following disclaimer in the documentation\n   and/or other materials provided with the distribution.\n\n3. Neither the name of the copyright holder nor the names of its\n   contributors may be used to endorse or promote products derived from\n   this software without specific prior written permission.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS \"AS IS\"\nAND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE\nIMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE\nDISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE\nFOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL\nDAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR\nSERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER\nCAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,\nOR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n",
            year = year, holder = holder
        )),
        "isc" => Some(format!(
            "ISC License\n\nCopyright (c) {year}, {holder}\n\nPermission to use, copy, modify, and/or distribute this software for any\npurpose with or without fee is hereby granted, provided that the above\ncopyright notice and this permission notice appear in all copies.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH\nREGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY\nAND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,\nINDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM\nLOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR\nOTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR\nPERFORMANCE OF THIS SOFTWARE.\n",
            year = year, holder = holder
        )),
        "unlicense" => Some(
            // Public-domain dedication — the canonical text has no copyright
            // year or holder fields.
            "This is free and unencumbered software released into the public domain.\n\nAnyone is free to copy, modify, publish, use, compile, sell, or distribute this\nsoftware, either in source code form or as a compiled binary, for any purpose,\ncommercial or non-commercial, and by any means.\n\nIn jurisdictions that recognize copyright laws, the author or authors of this\nsoftware dedicate any and all copyright interest in the software to the public\ndomain. We make this dedication for the benefit of the public at large and to\nthe detriment of our heirs and successors. We intend this dedication to be an\novert act of relinquishment in perpetuity of all present and future rights to\nthis software under copyright law.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN\nACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION\nWITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.\n\nFor more information, please refer to <https://unlicense.org>\n".to_string(),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{gitignore_template, license_template};

    #[test]
    fn every_offered_gitignore_key_resolves() {
        // Keys the NewRepositoryDialog dropdown offers must all return text.
        for key in [
            "node", "python", "rust", "go", "java", "kotlin", "cpp", "csharp",
            "ruby", "swift", "dart", "elixir", "unity", "visualstudio",
            "terraform", "tauri",
        ] {
            let t = gitignore_template(key);
            assert!(t.is_some(), "gitignore template missing for {key}");
            assert!(!t.unwrap().is_empty(), "gitignore template empty for {key}");
        }
        assert!(gitignore_template("nonsense").is_none());
    }

    #[test]
    fn short_licenses_are_full_text_not_stubs() {
        for key in ["mit", "bsd-2-clause", "bsd-3-clause", "isc", "unlicense"] {
            let t = license_template(key, "Jane Doe").expect("license present");
            assert!(
                !t.contains("omitted for brevity"),
                "{key} is still a stub"
            );
            // The permissive licenses all carry the standard AS IS disclaimer.
            assert!(t.contains("AS IS"), "{key} missing warranty disclaimer");
        }
    }

    #[test]
    fn holder_and_year_are_interpolated() {
        let mit = license_template("mit", "Jane Doe").unwrap();
        assert!(mit.contains("Jane Doe"), "holder not substituted");
        assert!(!mit.contains("{holder}"), "holder placeholder left in");
        assert!(!mit.contains("{year}"), "year placeholder left in");
        // The Unlicense is a public-domain dedication with no holder field.
        let unlicense = license_template("unlicense", "Jane Doe").unwrap();
        assert!(!unlicense.contains("Jane Doe"));
        assert!(!unlicense.contains("{"), "stray placeholder in unlicense");
    }
}
