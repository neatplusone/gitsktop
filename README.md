# Gitsktop

A desktop git client built around workspaces, for Linux and Windows. Each workspace groups
repositories and commits with its own name and email, so work and personal projects never get
mixed up. It works the same against GitHub, GitLab, Codeberg, Gitea, Forgejo and any other git
host.

[![Gitsktop walkthrough video](docs/assets/walkthrough.jpg)](https://vidd.la/v/b1Jlorijo6)

▶ [Watch the walkthrough](https://vidd.la/v/b1Jlorijo6)

**Download:** installers for Linux (`.deb`, `.rpm`, `.AppImage`) and Windows are on the
[releases page](https://github.com/neatplusone/gitsktop/releases).

Built with Tauri 2 (Rust), React 19 and TypeScript. The git engine is the system `git` command
line, with no libgit2, so every operation uses your installed hooks, credential helpers,
ssh-agent and signing setup.

## What it does

- **Workspaces.** Colour-coded groups of repositories that share a git identity. The same
  repository can sit in several workspaces with different identities (work email in "Day job",
  personal email in "Open source"). The order is repository override, then workspace default,
  then your git config. Identity is passed to each git command through `GIT_AUTHOR_*` /
  `GIT_COMMITTER_*`; `~/.gitconfig` is never changed unless you ask for it.
- **Accounts.** Sign in to several forges side by side with OAuth, a personal access token, or
  username and password (Gitea/Forgejo). Tokens stay in the system keychain.
- **Changes and commits.** Stage files, hunks or single lines; leave files out of a commit with a
  private per-repository list; sign-off, commit templates and hooks you allow.
- **History.** A commit graph with search, cherry-pick, revert, combining commits by dragging one
  onto another, and an interactive rebase that never opens an editor.
- **Diffs.** Text diffs with syntax highlighting, and pictures compared side by side, with a
  slider, as an onion skin or as a difference.
- **Branches, merges and conflicts.** Branch names from a pattern (`feature/{USER}/…`), merges,
  and a conflict treated as a pause you can resolve or abort.
- **Push, pull, fetch.** Push to several servers at once through per-remote push URLs. A rewritten
  branch is pushed with `--force-with-lease` only, after a preview and a typed confirmation.
- **Pull requests** on GitHub, GitLab, Gitea and Forgejo: open one, list them, check one out. Git LFS too.
- **Jump anywhere.** `Ctrl+K` opens any repository from the keyboard.
- **Hint mode** (`Ctrl+,`). Every step shows the git command behind it.
- **Audit log.** Every write is recorded in `~/.config/gitsktop/audit.log`.

Config lives in `~/.config/gitsktop/config.json` and is written atomically.

## Command line

The same binary has a small command line:

```bash
gitsktop push [--dry-run] [branch…]     # push with the identity the app would use
gitsktop credential get|store|erase     # a git credential helper backed by Gitsktop's keychain
gitsktop open <path>                    # open the app on a repository
gitsktop clone <url>                    # open the Clone dialog with the URL filled in
```

To let plain `git` reuse Gitsktop's sign-ins over HTTPS:

```bash
git config --global credential.helper '!gitsktop credential'
```

Sign-in details per forge (OAuth apps, scopes, callback URL, tokens) are in
[docs/AUTHENTICATION.md](docs/AUTHENTICATION.md).

## Build for development

Prereqs:

- **Rust** (stable) via `rustup`
- **Node 20+** with **pnpm 11+**
- System `git`
- Linux: the usual Tauri 2 deps —
  `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev
  librsvg2-dev libssl-dev build-essential pkg-config`

```bash
git clone https://github.com/neatplusone/gitsktop.git
cd gitsktop

# pnpm 11.x can refuse downstream commands until esbuild's postinstall is
# approved. Set this once; it's harmless to re-run.
pnpm config set verify-deps-before-run false

pnpm install
pnpm tauri dev
```

`pnpm tauri dev` watches both the frontend (Vite HMR — instant) and
`src-tauri/` (Rust auto-rebuild + relaunch — ~10-25 s).

Type-check + Rust check:

```bash
pnpm exec tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml
```

**Linux VM note:** if you're running inside VirtualBox with VMSVGA + 3D
acceleration and see a blank white window, the workaround is already in
`src-tauri/.cargo/config.toml` (`WEBKIT_DISABLE_DMABUF_RENDERER=1` +
`WEBKIT_DISABLE_COMPOSITING_MODE=1`). Don't remove those — they're
harmless on bare metal.

## Build for release

```bash
pnpm tauri build
```

Outputs land in `src-tauri/target/release/bundle/`:

- `appimage/Gitsktop_<version>_amd64.AppImage` — self-contained Linux binary
- `deb/Gitsktop_<version>_amd64.deb` — Debian/Ubuntu installer
- `rpm/Gitsktop-<version>-1.x86_64.rpm` — Fedora/RHEL/openSUSE installer

Bundle targets are configured in `src-tauri/tauri.conf.json` under
`bundle.targets`. To produce a debug build instead:

```bash
pnpm tauri build --debug
```

The release binary is statically linked against the bundled webview
where possible but still depends on `webkit2gtk-4.1` at runtime on
Linux. The `.deb` and `.rpm` declare it; the `.AppImage` assumes a sufficiently
recent host.

### Cross-compile a Windows build from Linux

```bash
./scripts/build-windows.sh
```

The script installs the needed apt packages (`nsis clang lld llvm`),
the `x86_64-pc-windows-msvc` Rust target, and `cargo-xwin`, then runs
`pnpm tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc`.
First run downloads the MSVC SDK (~700 MB, cached after that).

Outputs in `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/`:

- `nsis/Gitsktop_<version>_x64-setup.exe` — NSIS installer

The installer is **unsigned**, so Windows SmartScreen will prompt with
"Windows protected your PC" on first run; click *More info → Run anyway*.
Code-signing from Linux is possible (`osslsigncode` / `relic`) but needs
a real code-signing certificate, which we don't ship with yet.

MSI installers can't be cross-built from Linux (WiX is Windows-only) —
use a Windows VM or CI runner if MSI is required.

### Build flavours

A default build reads `src-tauri/personal-build.toml` (gitignored) and bakes the OAuth apps listed
there into the binary, so your own builds sign in without setup. See
`src-tauri/personal-build.example.toml` and `scripts/gen-personal-build.sh`. A build to hand to
other people should leave that out:

```bash
pnpm tauri build -- --no-default-features
```

Without baked-in apps, people sign in with a token or add their own OAuth app in the app
(Codeberg works out of the box).

## Contributing

Architecture, conventions and the pitfalls behind them are in
[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md). Run the tests before sending a change:

```bash
pnpm test
pnpm exec tsc --noEmit
cargo test --manifest-path src-tauri/Cargo.toml
```

Bugs and ideas: [issues](https://github.com/neatplusone/gitsktop/issues).

## Security

Please report vulnerabilities privately, see [SECURITY.md](SECURITY.md).

## License

MIT, see [LICENSE](LICENSE). "GitHub", "GitLab" and the other forge names belong to their
owners; Gitsktop is not affiliated with any of them.
