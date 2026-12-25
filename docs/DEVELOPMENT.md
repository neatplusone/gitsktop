# Developing Gitsktop

This document collects the load-bearing decisions, conventions and pitfalls
that aren't obvious from skimming the code. Read it before making non-trivial
changes. Code comments refer to sections here by name ("Updater setup", "One
URL parser…") and to the numbered pitfalls ("pitfall 7a"), so keep those names
stable when editing.

For building and installing, see the [README](../README.md). For sign-in and
OAuth app setup per forge, see [AUTHENTICATION.md](AUTHENTICATION.md).

## What Gitsktop is

A vendor-neutral, cross-platform alternative to GitHub Desktop. Linux is
first-class (it's why the project exists — GitHub Desktop's Linux story is
community-only). Greenfield, not a fork.

**Headline differentiators vs. GitHub Desktop:**

1. **Workspaces** — colour-coded groupings of repos that share a git identity.
   Same repo path can live in multiple workspaces with different identities
   (e.g. work email in "Day job", personal email in "Open source").
2. **Per-workspace / per-repo / per-remote identity overrides** — resolution
   order is **per-remote override → repo override → workspace default
   (unless its auth host positively mismatches the remote's http(s) host) →
   host-matching signed-in identity (`IdentitySource::HostMatch`) →
   mismatched workspace default (push guard warns) → git config**. SSH
   remotes and SSH-key/hostless defaults skip the host tiers. For an http(s)
   remote, an identity holding no credential (`AuthMethod::None`, which
   onboarding makes the first workspace's default) is skipped at every tier,
   overrides included: binding one clears git's credential helpers and leaves
   the askpass shim nothing to serve, which is the Windows "unable to read
   askpass response" bug. See `identity_resolve::holds_credential`. Identity
   applied via env vars per-op; **never** mutate `~/.gitconfig` unless the
   user explicitly asked via "Also set as global git config".
3. **Force-revert (two flavours)** — "Revert (new commit)" runs
   `git revert --no-edit`. "Revert (rewrite history) ↯" opens
   `ForceRevertDialog` (lease pre-flight + typed-SHA confirm + descendant
   preview) and runs `git reset --hard <sha>^ && git push
   --force-with-lease=<branch>:<expected>`. Both followed by a 30-second
   `UndoToast` backed by `git reset --hard HEAD@{1}` (local only — remote
   stays rewritten on the rewrite path, dialog says so up front).
4. **Multi-push** — per-remote multiple push URLs. `git push origin` can
   fan out to backup forges / mirrors without changing daily workflow
   (see the `RepositorySettings` modal).
5. **Private exclude-from-commit list** — per-repo, persisted in
   `~/.config/gitsktop/config.json`, distinct from `.gitignore`. Solves
   GitHub Desktop's "I have to re-uncheck the same files every session."
6. **Hint mode** — Preferences toggle (Ctrl+,). When on, UI shows the
   equivalent `git` command. Where it surfaces today: CommitArea
   (`git commit -m "…"`), CloneDialog (`git clone <url> <target>`),
   BranchPopover (`git switch <name>` tooltips), Create-branch dialog
   (live-updating `git switch -c <name>` block), Toolbar fetch/pull/push
   button tooltips, NewRepositoryDialog (`git init --initial-branch=…`).
   The `PromptModal` has a reusable `hint` slot — pass a string or a
   `(value) => string` so prompts can show the resolved command in
   real-time as the user types.
7. **Per-workspace branch-name templates** — the day-job workspace can put
   every new branch under `feature/{user}/{name}`, the open-source one can
   leave names alone, and nobody has to remember which convention this
   repository follows. Stored on `WorkspaceSettings.branch_name_template`;
   expansion is `src/utils/branchTemplate.ts`. Deliberately a template and
   **not** a script — running user code to produce a branch name is a real
   execution surface needing a sandbox and an error UI, for a feature whose
   actual use is "prefix everything with `feature/alice/`". Three placeholders
   (`{name}`, `{user}`, `{date}`); an empty value collapses the separator
   beside it, so a workspace with no default identity gets `feature/my-thing`
   rather than the `feature//my-thing` git would reject.
8. **Multi-account architecture** — workspaces + identities are
   first-class. The data model has slots for `Identity.auth`
   (`Token | SshKey | UserPass | None`), `signing_key`, `sign_commits`,
   per-remote identity overrides, and `ProviderProfile` registries for
   github.com / gitlab.com / codeberg.org / custom Gitea/Forgejo hosts.
   The schema was laid out before credential helpers, signing and OAuth
   were wired through, so adding each of them was filling in fields rather
   than reshaping persisted data. Keep it that way: new auth features
   should extend these types, not introduce parallel ones.

## Tech stack

| Layer | Choice | Notes |
|---|---|---|
| Shell | **Tauri v2** (Rust + OS webview) | `tauri = "2"` with `["devtools"]` feature |
| Frontend | **React 19 + TypeScript + Vite + pnpm** | CSS Modules only; no Tailwind / no UI lib |
| Git engine | **System `git` CLI** (shell-out via `std::process::Command`) | No `git2`. It would come in only if status/log performance became a measured problem. |
| Credentials | `keyring` crate | Linux: Secret Service. macOS: Keychain. Windows: Credential Manager. |
| Config | `serde_json` + atomic write (`.tmp` + rename) | Single `Mutex<Config>` singleton in Tauri state. |
| Window | `decorations: false` — custom titlebar | See Titlebar component. Required capability grants: see below. |

## Architecture map

### Rust (`src-tauri/src/`)

```
main.rs           — bin wrapper; dispatches the headless CLI (cli/) before
                    any Tauri setup, otherwise calls gitsktop_lib::run()
lib.rs            — tauri::Builder setup + invoke_handler with every command
error.rs          — AppError / AppResult with serde Serialize for IPC
config.rs         — Config struct + load/save (atomic) + audit log + path helpers
git_cli.rs        — All shell-out helpers (run_git, parse_unified_diff, etc.)
                    Also derive_web_url (host-agnostic web URL inference).
identity_resolve.rs — identity resolution shared by commands and the CLI
askpass.rs        — the GIT_ASKPASS shim (origin check + answer budget)
ssh_prompt.rs     — SSH passphrase / unknown-host prompts via a loopback broker
exec_policy.rs    — which repositories may run hooks / fsmonitor
commit_flow.rs    — `git commit` itself, telling a hook refusal from other failures
lfs.rs            — Git LFS state and tracking a staged file
layout.rs         — workspace layout export / import
repo_busy.rs      — which checkouts have a network op or commit running
repo_move.rs      — moving a checkout into its workspace's folder
clone_progress.rs — streaming `git clone` with progress + cancel
keyring_store.rs, credentials.rs, encrypted_file_store.rs, in_memory_store.rs
                  — secret storage: system keyring, plus the fallbacks the
                    credential-store recovery UX offers
provider.rs, provider_pr.rs, oauth_listener.rs, token_refresh.rs, tls_config.rs
                  — forge APIs, PR/MR calls, OAuth loopback, token refresh,
                    per-host TLS bypass
personal_defaults.rs — OAuth clients baked in from personal-build.toml
                    (see "Build flavours")
webview_watchdog.rs, window_fit.rs, process_ext.rs — app-shell helpers
cli/              — headless `gitsktop` CLI surface (credential, push, …)
commands/
  mod.rs
  workspace.rs    — workspace + repo-list CRUD + identity overrides
  repo.rs         — git ops (status, log, diff, stage, commit, branches, remotes, …)
  identity.rs     — identity CRUD + global git config
  preferences.rs  — get_preferences / set_preferences
  account.rs, oauth.rs — sign-in, accounts, fork
  credential_store.rs — credential-store health probes + Linux recovery
  editors/        — per-OS external-editor detection (see below)
  shells/         — per-OS terminal detection
  updater.rs      — in-app updates (see "Updater setup")
  …and one file per remaining feature area (hooks, lfs, layout, pull_request,
   git_health, cli_intent, app_shell, window, signing, tutorial, diff_tools,
   new_repository). Each has a header comment.
```

Outside `src/`:

```
src-tauri/.cargo/config.toml — WEBKIT_DISABLE_DMABUF_RENDERER=1 +
                    WEBKIT_DISABLE_COMPOSITING_MODE=1 (load-bearing on
                    VirtualBox VMSVGA / 3D-accel VMs)
src-tauri/capabilities/default.json — Tauri 2 capability grants. **Window
                    controls need explicit allow-* perms — `core:default`
                    is not enough.**
```

External-editor detection (`commands/editors/`): Linux checks hardcoded
install-site paths (snap / flatpak / Toolbox / distro) with a `which`
fallback; macOS uses a Spotlight bundle-ID lookup via `mdfind`; Windows reads
the HKLM/HKCU Uninstall registry keys with a JetBrains Toolbox `.cmd`
fallback. Each channel (VS Code + Insiders, VSCodium + Insiders, PyCharm + CE,
…) is a distinct entry, and the Preferences row shows a small source tag when
the editor isn't on PATH. `open_in_editor` is OS-aware: `.app` → `open -a`,
`.cmd` → `cmd /C`, else direct spawn. A custom command field still works.

### Frontend (`src/`)

```
api.ts            — Typed wrappers around every Tauri command. Components
                    never call invoke() directly.
types.ts          — TS mirrors of every Rust serializable struct/enum.
App.tsx           — Root. PreferencesProvider > UIProvider > WorkspaceProvider >
                    RepoProvider. Renders Titlebar / Toolbar / Shell /
                    GlobalModals / ResizeHotzones. Tauri-runtime guard
                    refuses to render the full UI in a plain browser.
ErrorBoundary.tsx — Renders React errors as a red panel instead of
                    silent blanks.
lib/host.ts       — host normalisation shared by every host-keyed pane
                    (see "One URL parser…").
contexts/
  PreferencesContext.tsx — prefs + Ctrl+, global shortcut for Preferences modal
  WorkspaceContext.tsx   — workspaces + active workspace/repo + CRUD +
                           setRepoExcludedPaths + ensureWorkspace ("Inbox" fallback)
  RepoContext.tsx        — repo-scoped state: status / commits / changes /
                           branches / selectedSha / selectedChange + tab state +
                           networkOp (shared fetch/pull/push busy across toolbar
                           and titlebar Repository menu) + doFetch/doPull/doPush
  UIContext.tsx          — modal state for everything that opens from multiple
                           entry points: repoSettingsPath, aboutOpen,
                           identitiesOpen, cloneOpen, newRepoOpen, addLocalOpen.
                           The modals themselves render once in App.tsx's
                           GlobalModals component — no duplicate state.
  RepoStatusesContext.tsx — status for every repo in the active workspace,
                           shared by the sidebar rows and the workspace
                           overview.
  ToastContext.tsx       — the styled-toast surface every op failure goes
                           through; there is no window.alert anywhere.
  (plus RepoVisibilityContext and several smaller ones. Read the directory.)
utils/            — Small pure modules. Only the load-bearing ones are worth
                    naming here; the rest are self-describing.
  refName.ts             — the check-ref-format subset shared by the branch
                           and tag dialogs. Reuse it; don't re-derive it.
  ime.ts                 — `isComposingEvent()`. You should almost never call
                           this directly: `TextBox` and `useEscapeKey` are its
                           two homes. Reach for it only for a keyboard surface
                           neither covers.
  nestCheckouts.ts       — tucks linked worktrees under the checkout they
                           belong to. Indents rather than groups, so pinning
                           and the workspace's own order survive.
  rebasePlan.ts          — the interactive-rebase todo's arithmetic and its
                           refusals. Here rather than in the dialog because
                           it gates a destructive button.
  branchTemplate.ts      — per-workspace branch-name templates. Expansion,
                           slugification and validation, all pure. Note the
                           create-branch dialog validates the *slug*, not the
                           expansion — see the doc comment for why.
  operationLabels.ts     — how to say "rebasing" etc. Shared so the sidebar
                           and the workspace overview cannot disagree about
                           what a repository is in the middle of.
  textBox.ts             — `keyIntent()` and `clampNumeric()`, the pure half
                           of `TextBox`. Kept separate so the decisions that
                           have actually been wrong are unit-tested without
                           jsdom (same split as commitGraph.ts).
  path.ts                — the single `joinRepoPath`. It existed twice and
                           POSIX-only; don't add a third.
  conventionalCommits.ts — badge parser. Plain RegExp on purpose; the
                           bounded quantifiers are what keep it linear.
  repoSearch.ts          — the one repository matcher, shared by the Ctrl+K
                           search and the repo chip's popover. One entry per
                           workspace membership, not per path: choosing a
                           row also chooses the identity.
  workspaceFolder.ts     — folder-name validation (mirrors the Rust one)
                           and `findLooseRepos`, the "your checkouts are
                           mixed together" nudge. See the convention below.
hooks/            — useEscapeKey (close-on-Escape for every modal and popover,
                    IME-guarded), useBulkAddOrchestrator, and useDefaultParent
                    (the clone/new/bulk-add parent folder, following the
                    dialog's workspace picker into its folder).
components/       — 60+ directories; the list below covers the ones carrying
                    non-obvious decisions, not all of them.
  Titlebar/      — Custom window controls + File/Edit/View/Repository/Branch/Help
                   menu. All six are real; the only stubs left are the Edit
                   clipboard items (webview-native by design — see the
                   comments in Titlebar.tsx).
  Toolbar/       — Repo chip (RepoPopover) + Branch pill (BranchPopover) +
                   Open-in-browser button + Fetch/Pull/Push (sharing
                   networkOp with the Repository menu). Houses the Create-
                   branch PromptModal (opened from BranchPopover via callback
                   so the popover unmounts cleanly first — no overlap).
  WorkspaceRail/ — Left 48px column with workspace icons (drag-drop targets
                   for moving repos between workspaces) + right-click context
                   menu (Switch / Rename / Recolour / Delete).
  Sidebar/       — Identity bar (click = rename workspace) + Identity row
                   (click = open IdentitiesModal) + Repo section (collapsible,
                   filter, +, drag source, right-click repo for ContextMenu) +
                   Tabs + List + CommitArea.
    CommitArea.tsx          — Avatar (with chevron dropdown indicator + amber
                              override dot) + Summary + Description + Co-authors.
                              Hint mode shows `git commit -m "…"` below.
    IdentityPickerDropdown  — one-time-override popover anchored to the avatar;
                              "Manage identities…" footer opens IdentitiesModal.
    AddRepoMenu             — Three-item menu (Clone / Add local / New) triggered
                              by the "+" button. Just opens the dialogs.
  MainPane/      — Four modes: welcome (no workspaces, repo cards),
                   workspace-empty (repo cards), changes-tab + selected change
                   (diff via getWorkingDiff) or empty state, history-tab
                   (CommitDetail).
  ChangesList/   — Sections: Conflicts / Staged / Staged+unstaged / Unstaged /
                   Untracked / Excluded (private, collapsible). Per-row
                   checkbox + select-all + click-path-to-preview-diff +
                   right-click context (Stage/Unstage/Preview/Exclude/Discard).
  CommitList/    — History with Avatar + filter (message / SHA / author / refs)
                   + right-click context (Open in browser at commit / Copy SHA
                   / Checkout commit (detached) / Revert (new) / Force revert).
  CommitDetail/  — Header (avatar + message + short-SHA + copy button + four
                   action buttons including the two Revert variants) + HSplit
                   between changed-files list and diff. UndoToast for revert ops.
  DiffView/      — Unified / split diff renderer (handles binary, images,
                   no-changes, hunks, line staging).
  IdentitiesModal/        — Identity CRUD + workspace default + repo override +
                           "Import from git config" + "Also set as global".
  RepositorySettings/    — Remotes (multi-remote management + multi-push URLs),
                           ignored files (editable .gitignore + private
                           excluded_paths CRUD), git config (Gitsktop identity
                           override + per-repo .git/config user.name/email).
  PreferencesModal/      — Ctrl+, opens it. Hint-mode toggle + external-editor
                           picker (radio of detected editors + custom command).
  NewRepositoryDialog/   — Name + description + parent dir + Choose… +
                           computed target + workspace picker + initialize-
                           with-README + .gitignore template + LICENSE
                           template. Hint mode renders the resolved git init.
  AddLocalRepositoryDialog/ — Workspace picker + path field + Choose folder…
                           button (modal-first flow).
  CloneDialog/           — URL + parent picker + computed target + hint.
  AboutModal/            — App name + live version (Tauri getVersion) + build
                           info + acknowledgements. Opened from Help menu.
  ForceRevertDialog/     — Lease pre-flight + descendant preview + typed-SHA
                           confirm. Returns prevHead so UndoToast can roll back.
  UndoToast/             — Generic 30s auto-dismissing toast with progress bar.
                           Used by both revert paths; reusable for future
                           destructive ops.
  GlobalSearch/          — Ctrl+K quick-open from the titlebar search box.
                           Repositories in every workspace today; results
                           are groups so branches/commits can join later
                           (planned). Opens via `UIContext`, and opens a
                           row through `WorkspaceContext.openRepo`.
  FuzzyHighlight/        — renders `fuzzyMatch` positions. Branch popover
                           and global search; reuse it, don't re-derive.
  TextBox/               — The controlled single-line input. Behaviour only —
                           no CSS of its own, `className` passes through to
                           the same `App.css` base every raw input got.
  ContextMenu/           — Generic positioned menu (label / onClick /
                           separator / danger / shortcut / custom slot).
  PromptModal/           — Generic name-input modal with optional `hint` slot
                           (string or (value) => string) rendered as a code-
                           styled block under the input.
  Splitter/              — HSplit (horizontal) with localStorage size persist.
  ResizeHotzones/        — Eight thin transparent overlays at the window edges
                           and corners with the right resize cursor; clicks
                           call Tauri's startResizeDragging. Required because
                           decorations:false means no native resize cursor.
  Avatar/                — Initials + hue-stable color from email hash.
  ColorPicker/           — Hand-rolled HSVA picker (SV box + hue + alpha
                           + hex). `ColorPickerPopover` wraps it with
                           outside-click/Escape close + `[data-color-
                           picker-popover]` so parent popovers can
                           early-return on click. Accepts 3/4/6/8-digit
                           hex; emits 6-digit when opaque, 8-digit when
                           transparent. Reuse it for any future colour
                           field (branch tags, identity tints, etc.)
                           rather than re-introducing `<input type=
                           "color">`.
```

## Dev loop

You need Rust (stable), Node with pnpm, system `git`, and on Linux the usual
Tauri 2 system packages. The README lists them.

```bash
pnpm install                # first time
pnpm tauri dev              # launches window + vite + cargo watch
pnpm exec tsc --noEmit      # type check (fast)
cargo check --manifest-path src-tauri/Cargo.toml   # rust check
```

`pnpm tauri dev` watches both `src/` (frontend HMR via Vite) and `src-tauri/`
(Rust auto-rebuild + binary relaunch). Backend changes take ~10-25s; frontend
is instant via HMR.

## Build flavours

`src-tauri/Cargo.toml` has one feature that matters, `personal-build`, and it
is on by default:

- **Personal flavour** (default): `build.rs` reads
  `src-tauri/personal-build.toml`, if present, and bakes the provider profiles
  and OAuth client ids in it into the binary (`personal_defaults.rs`). This is
  how a build gets browser sign-in for GitHub, GitLab and self-hosted
  Gitea/Forgejo hosts using *your own* OAuth apps. The file is gitignored; its
  schema is in `src-tauri/personal-build.example.toml`.
- **Public flavour**: `pnpm tauri build -- --no-default-features`. No baked-in
  OAuth data. A personal build with no `personal-build.toml` behaves the same
  way.

Don't write `personal-build.toml` by hand. Generate it:

- `scripts/write-personal-build.sh` assembles it from environment variables,
  and is what CI should call. All are optional; a provider block is emitted
  only when its client id is non-empty, and the secret is optional (public
  PKCE apps omit it; confidential apps — GitHub always, GitLab/Forgejo when
  created "Confidential" — set it):
  - `GH_OAUTH_CLIENTID` / `GH_OAUTH_SECRET` → github.com
  - `GL_OAUTH_APPID` / `GL_OAUTH_SECRET` → gitlab.com
  - `CODEBERG_OAUTH_CLIENTID` / `CODEBERG_OAUTH_SECRET` → codeberg.org
  - `SELFHOSTED_FORGE_HOST` + `SELFHOSTED_FORGE_OAUTH_CLIENTID` /
    `SELFHOSTED_FORGE_OAUTH_SECRET` → one self-hosted forge, with
    `SELFHOSTED_FORGE_KIND` = `forgejo` (default) | `gitea` | `gitlab` |
    `github`
- `scripts/gen-personal-build.sh [path]` is the local convenience wrapper: it
  reads the same keys from a plaintext file kept *outside* the repo (KEY on one
  line, VALUE on the next, blank-line separated; default `../OauthClients.txt`)
  and runs the writer.

Codeberg already ships a public PKCE client in `provider.rs`, so it needs
nothing here; the writer skips a Codeberg id that equals the built-in one.
Why there is no fallback to someone else's OAuth app is covered under "Which
OAuth app holds a token decides what the account can push to".

The updater is a separate, orthogonal switch: see "Updater setup".

## Critical conventions

### Never mutate `~/.gitconfig` implicitly

Identity is passed via env vars per-op:

```rust
cmd.env("GIT_AUTHOR_NAME", name)
   .env("GIT_AUTHOR_EMAIL", email)
   .env("GIT_COMMITTER_NAME", name)
   .env("GIT_COMMITTER_EMAIL", email)
```

Two sanctioned exceptions, both explicit user clicks and both
**audit-logged**: (1) "Also set as global git config" in IdentitiesModal
→ `set_global_git_config` (`git config --global user.name/email`);
(2) the "Trust this repository" button on MainPane's dubious-ownership
card → `trust_repo_directory` (`git config --global --add
safe.directory <path>` — run WITHOUT `-C`, the config write must not
touch the untrusted repo). Don't add a third without the same
click-plus-audit shape.

### `pkexec` is the only privileged shell-out

`commands::credential_store::install_keyring_packages` is the first and
only command that spawns under `pkexec` (for `apt`/`dnf`/`pacman`/`zypper
install seahorse libsecret gnome-keyring` — Phase 2 of the credential-
store recovery UX). polkit opens a GUI password prompt; no terminal
required. Don't introduce other `pkexec` callers casually — each one
wedges another auth prompt into the flow, and the user already paid one
to get the keyring installed. If you need elevated FS or pkgmgr access
elsewhere, ask first whether a non-privileged path exists (it usually
does).

### `dragDropEnabled: false` is load-bearing — do not remove it

The window object in `src-tauri/tauri.conf.json` sets
`"dragDropEnabled": false`. Tauri v2 defaults it to **true**, which makes
WebView2 install an OS-level `IDropTarget` over the whole webview — and
that swallows HTML5 `dragenter` / `dragover` / `drop` before React ever
sees them. Every drag feature in the app is plain HTML5 `dataTransfer`,
so on Windows they all silently died: dragging a repo onto a workspace
icon, and dragging a workspace icon to reorder (both in
`WorkspaceRail.tsx`), did nothing at all. webkit2gtk on Linux is
unaffected, which is exactly why this shipped unnoticed from a Linux dev
box.

Nothing consumes the native file-drop (no `onDragDropEvent` listener, no
`.drag_drop_handler()` in `lib.rs`), so turning it off costs nothing
today. **If you ever add drop-a-folder-onto-the-window to add a repo,
that feature needs the flag back on — and in-page drag will break unless
you re-implement the rail drops on top of Tauri drag events.** The
rationale cannot live next to the setting because `tauri.conf.json` is
strict JSON and takes no comments.

Related: drop-target feedback in `WorkspaceRail.module.css` deliberately
uses `outline` / `box-shadow` rather than `transform: scale()`. A
transform grows the icon under the cursor, overlaps its neighbours, and
strobes `dragenter`/`dragleave` between adjacent targets.

Drag images go through `utils/dragGhost.ts`, never a bare `setDragImage` or the
browser's default snapshot. WebKitGTK sends the bitmap in device pixels without
setting a device scale on the surface, so GTK reads them as logical pixels and
the ghost comes out `devicePixelRatio` times too big. GTK3 only has integer
scales, so a 1.7 Wayland monitor is DPR 2 and a doubled ghost. `setDragGhost`
undoes that with `zoom`, on Linux only: WebView2 and WKWebView honour the ratio.
If WebKitGTK ever fixes this, ghosts turn half-size and this is the one place to
change.

Repository rows reorder through `utils/repoReorder.ts`, whose rules exist because
the list shows pinned-first with worktrees nested, and neither of those is stored
order. A drop anchors on a top-level parent even when the line sits under its last
worktree, and rows refuse drops while the filter is on.

### One URL parser, and lookup keys are bare hosts

`git_cli.rs` has four remote-URL helpers and they must agree:
`extract_host_from_url`, `web_host_from_url`, `owner_repo_path`, and
`derive_web_url` — which is *composed* from the others rather than
re-implementing their scheme dispatch a third time. Three rules:

- **`ssh://` is tested before the scp-like form.** An
  `ssh://user@host:2222/o/r.git` contains both `@` and `:`, so a scp-first
  parser turns the SSH port into the first path segment.
- **A lookup key is a bare host; an endpoint may carry a port.**
  `extract_host_from_url` strips the port on every scheme because its output
  is compared against hosts stored by the sign-in, custom-host and
  trusted-host panes, and all of those normalise through `src/lib/host.ts`,
  which drops the port. Keep them symmetric or every lookup silently misses:
  provider kind, identity host-match, repo visibility, TLS trust, and the
  push host-mismatch guard all key off that one string. `web_host_from_url`
  is the exception, used only by `derive_web_url`, and keeps an http(s) port
  because a forge on `:3000` really is browsable there.
- **Never return a trimmed copy of the raw remote as a web URL.** Remotes
  carry userinfo (`https://oauth2:<token>@…`, the shape our own GitLab rule
  encourages), and that string is rendered, handed to `openUrl`, and used as
  the base for commit permalinks.

Supporting a forge on a non-default port for *auth* is still open, and it is
not a one-line change: read and write sides must move together, plus a
config migration for hosts already stored bare. Tests live in
`git_cli::url_parsing_tests`.

### Address stashes by sha, never by `stash@{n}`

`git stash list` renumbers whenever anything pushes or drops a stash — a
terminal, or one of our own dirty-switch flows. `StashEntry.idx` is display
only; `StashEntry.sha` is the address. Every mutation resolves sha → the
current ref immediately before running (`git_cli::resolve_stash_ref`), and
`stash_push` returns the new sha so push-then-pop paths don't assume
`stash@{0}`. `stash_push` also takes the repo's private exclude-from-commit
list and passes it as `:(exclude)` pathspecs — those files are parked in the
working tree on purpose and must not be swept into a stash. Only the
user-facing stash passes exclusions; the dirty-switch paths pass none by
design, since holding files back would make git refuse the checkout they
exist to perform.

The one sanctioned exception is `stash_rename`, which addresses by index on
purpose: `git stash store` is a silent no-op when the sha is already
`refs/stash`, so the top entry has to be dropped before it can be re-stored,
and the non-top path drops the *shifted* index after verifying the store
prepended. Read that function's own doc comment before touching it —
re-plumbing it through `resolve_stash_ref` reintroduces a data-loss bug.

`stash_push` compares `refs/stash` before and after, and returns `None` when
git recorded nothing. It does happen — `git stash push` exits 0 printing "No
local changes to save" when the exclude pathspec matches everything dirty —
and the caller must say so rather than reporting a clean tree it did not
produce.

### "Repository not found" is ambiguous, and the create offer says so

Forges give the same answer for a repository that doesn't exist and for a private
one the account can't see. So when a push hits it (`utils/remoteMissing.ts`), the
banner says "doesn't exist, or this account can't see it", and creating takes a click
in the dialog. It is safe to offer because a create can't overwrite: a taken name is
refused by the forge.

`create_missing_remote` creates what `origin` already points at and leaves the URL
alone. `resolve_missing_remote` declines when it can't name one destination: a
`pushRemote` or `pushDefault` sending the push elsewhere (an upstream on origin proves
nothing), or mirror push URLs. An http(s) remote on an explicit port gets the banner but no
Create button, because accounts are bare-host and the API call would go to the default
port, possibly a different forge. The dialog sends the owner and name it showed, and the
command compares them to a fresh read of origin, so a remote changed mid-dialog can't
create something nobody confirmed. The owner list is advisory, because org lists are
paged and best-effort; the forge decides. An SSH origin doesn't get the account pinned,
since the push authenticates with a key and a pin could displace an SSH-key override.

### Which OAuth app holds a token decides what the account can push to

Orgs approve OAuth apps one at a time, and GitHub answers an unapproved app's
request for an org's private repository with "Repository not found", which reads as
a missing repo. `AuthMethod::Token.oauth_client_id` records the app, the sign-in
modal warns before a swap, the `permission_denied` banner links to the approval
page, and the "Repository not found" banner names the token's app for a GitHub
OAuth token.

**No build borrows another project's OAuth app.** Builds used to fall back to
git-credential-oauth's public clients (GitHub, and Gitea/Forgejo hosts) when they had
none of their own. That put another project's name on the consent screen and minted
tokens orgs hadn't approved, and it caused exactly the "missing repo" above. A build
without `src-tauri/personal-build.toml` or the build-time env vars now has no browser
sign-in for those hosts: the modal says so and offers a token or a BYO app. Codeberg
keeps Gitsktop's own hardcoded client. To build locally with your apps, run
`scripts/gen-personal-build.sh` first (see "Build flavours").

Two consequences to keep:

- **Refresh presents the app recorded on the token** (`token_refresh::
  refresh_client_creds`), not this build's default, since providers reject any
  other client. An unrecorded Gitea/Forgejo grant falls back to the legacy
  borrowed client that minted it: that continues a grant, it doesn't start one.
  When a build has its own default, the guess can be wrong, so a failed refresh
  of an unrecorded Gitea/Forgejo grant retries once with the legacy client
  (`legacy_retry_client`; a rejected refresh consumes nothing). A successful
  refresh records the client that worked.
- **Older GitHub tokens get their app identified once** (`identify_legacy_github_apps`,
  on the window-focus refresh): `POST /applications/{id}/token` as this build's own
  app answers whether a token is ours. A stranger's sets `oauth_app_foreign`, since
  GitHub won't say whose it is. The well-known ids stay in `oauthAppLabel` and in the
  bare-loopback redirect list, for labels and for a BYO paste of them.

`run_git_network` and the streaming clone pass `-c credential.helper=` when an identity
is bound, before the subcommand. git asks helpers before askpass, so a stored helper
credential would otherwise answer for the account the UI names.

A refused push skips reconciliation (`utils/pushRejection.ts`): the server answered, so
the pack didn't land and Retry or chunks can't change it. Every user-facing Pull goes
through `RepoContext.requestPull`, which fetches first because cached ahead/behind can't
see a remote that moved. Pull All skips diverged repositories rather than deciding for them.

### GitLab usernames and commit signing

Two GitLab-specific rules live in `identity_resolve.rs`: OAuth tokens present
the literal username `oauth2` (`http_username_for_identity` — the stored hint
stays the login for dedup and labels), and URL-tab clones infer the identity
from the URL's https host (`pick_identity_for_host`).

Commit signing (GPG + SSH, identity-scoped, no key generation) covers
commit / amend / continue and also cherry-pick / squash / reorder / merge. All
of them go through `resolve_identity_sign` + `git_cli::apply_sign_flags`, which
pass `-c commit.gpgsign=true`, never `-S`, so sequencer commits sign uniformly.
ssh-agent integration for passphrase-protected SSH keys is not done yet.

### A tag that moved needs its own push, and it is a lease

Normal Push and workspace Push all pass `--follow-tags`, which sends new annotated tags
but never replaces a remote tag. Force push leaves tags off. Replacing one is the commit
list's **Push tag**: `git_cli::push_tag` pushes `refs/tags/<n>:refs/tags/<n>`, and git's
"(already exists)" refusal comes back as the tagged `AppError::TagExistsOnRemote` with both
peeled commits plus the remote tag object. `PushTagConflictDialog` shows them, and its
**Force push tag** leases on that remote object, so a tag that moved again while the dialog
was open is not overwritten.

### A workspace folder is a home, not a mirror

`Workspace.folder` is where a workspace's checkouts *live*, relative to the
repos base directory (`config::effective_repos_base_dir` — the preference,
else `~/Documents/Gitsktop`). It is stored, never derived from the name, and
nothing about renaming or deleting a workspace touches it or the disk.

The rule that shapes everything else: **a checkout can belong to several
workspaces but sits in exactly one folder.** That is why an earlier review
rejected moving repositories on workspace reassign, and that rejection
stands — a drag between workspaces never moves anything on disk. Moving is
only ever the explicit "Move into workspace folder…", which shows every
workspace listing the checkout and repoints all of them together.

A reassign does *offer* the move: `useMoveRepoToWorkspace` shows a toast with
"Move into folder…" when the target workspace has a folder and the checkout is
outside it. Both reassign routes (rail drop, repo menu) go through that hook. The
loose-repos nudge can't cover this, since it only looks at the base directory, not
at a checkout left in another workspace's folder.

`repo_busy.rs` tracks every checkout with a fetch, pull or push running, and
`plan_move` refuses them, so the refusal holds for background fetches and for a
repository that is no longer selected. A new network command must take
`repo_busy::mark`.

`repo_move.rs` refuses rather than repairs. Each refusal is something a
rename strands: a linked worktree's `.git` file and its admin dir point at
each other by absolute path (either side refuses), an old submodule may
record an absolute `core.worktree`, a paused rebase is state someone is
using, a lock file is a git process mid-write. Same disk only — a rename is
atomic; a copy is a recovery problem. If saving the config fails after the
rename, the rename is undone, so disk and config never disagree. The command
re-plans under the config lock; the dialog's preflight is display only.

### The layout file never carries a secret

`layout.rs` exports workspaces, checkouts and memberships to one JSON file
for setting up another machine. The invariant is that the file is safe to
sync or commit: identities travel as name / email / host / login — never a
token or a keychain key name — and every remote URL goes through
`git_cli::strip_url_credentials`. Add a field to the export and you are
deciding whether it can leak; anything under `AuthMethod` cannot go in.

Import is the other half of the same caution, because the file may come from
anywhere: every path in it goes through `normalize_workspace_folder`, so `..`
and absolute paths are refusals. Import never moves, overwrites or deletes —
an existing checkout is linked as-is, a same-name workspace is merged into,
and an occupied target is reported. Clones go through the normal
`clone_repo` command, not a second clone path, so identity inference and TLS
trust behave exactly as in the Clone dialog.

The per-repo editor command (`WorkspaceRepo.external_editor`) is excluded in both
directions, by design. It is a command line Gitsktop runs, so one arriving in a layout
file would be arbitrary execution on the next "Open in editor". Import ignores a planted
value and always sets `None`.

### Text inputs go through `TextBox`; Escape goes through `useEscapeKey`

Two components, one reason: keyboard handling written per call site was
wrong at nearly every call site, and the failures are invisible to anyone
not using an input method.

**`components/TextBox/TextBox.tsx`** replaces `<input>` for text. It takes
`value` plus `onValueChange` (the value, not the event), and offers
`onEnter`, `onEscape`, `selectOnFocus` and `commitOn`. What it buys:

- A composing Enter never reaches the app, **and is preventDefaulted even
  when the caller passed no handler** — inside a `<form>` the browser
  submits implicitly, which is the one variant of this bug that cannot be
  fixed at the call site. Three forms each carried their own guard for
  this; they don't need to now.
- A modified Enter is forwarded rather than consumed, so `CommitArea`'s
  Ctrl+Enter still bubbles to the form wrapper that owns the shortcut.
- `commitOn="blur"` for any field that normalizes its value. Trimming or
  clamping per keystroke round-trips through the store and snaps the
  controlled input back — that is what made "JetBrains Mono" untypable
  and every diff font size below 10 unreachable. The mode holds a local
  draft and reports on blur or Enter; **a value the caller declines needs
  no reset call**, because the draft resets to `null` and the box falls
  back to the `value` prop.

It imposes no CSS. `App.css` already styles every `input`, so `className`
passes straight through and each module's tweaks keep working.

**`hooks/useEscapeKey.ts`** replaces the close-on-Escape effect that had
been hand-written in twenty-three components, none of them guarded. Escape
is what dismisses an IME candidate popup, so an unguarded document listener
means backing out of a conversion closes the dialog and discards everything
typed into it. Signature is `useEscapeKey(enabled, onEscape)`; fold the old
conditions into `enabled` (`open && !busy`). Call it above any early
`return null` — that ordering has already been broken once here.

**Nested dismissables need `claim`.** A dropdown inside a dialog and the
dialog itself both attach to `document`, so bubble order does not separate
them and one Escape closes both — which Escape never means. Pass
`{ claim: true }` and the hook registers in the capture phase and stops
propagation, so the host never sees the key: `SearchableDropdown`,
`WorkspacePicker`, `EmailPickerDropdown`, `IdentityPickerDropdown`,
`ColorPickerPopover`. A component that is always mounted must gate on its
own open state (`useEscapeKey(open, …)`) — claiming Escape while its list is
closed would stop the host dialog closing at all. The alternative, gating
the *host* on whether its child is open, is right when the host already
tracks that: `WorkspaceManagePopover` knows about its colour picker.

Two sanctioned exceptions to `TextBox`:

- **`SearchableDropdown`** keeps a container-level `onKeyDown` for arrows and
  Enter, because they have to work whether focus is in the search field or on
  the list. It guards composition itself. Routing its input through `TextBox`
  would double-handle Enter, since `preventDefault` does not stop
  propagation. Its Escape *is* the hook's.
- **`CoAuthorInput`** uses `TextBox` but keeps its own `onKeyDown` for
  arrows, Enter-picks-highlighted and Backspace-removes-last-pill. That is
  the passthrough working as intended: `TextBox` drops composing keys, then
  delegates.

Around eighty plain inputs with no keyboard behaviour are still raw
`<input>`. Converting them is cosmetic, so it happens as they are touched
rather than as a sweep. New fields should start as `TextBox`.

### One status implementation, two locking policies

`git_cli::get_repo_status` is one `git status --porcelain=v2 --branch -z`,
not the four commands it used to be. The `--branch` headers carry the branch,
the upstream and the ahead/behind counts; the entries that follow answer
clean and conflicted. `-z` is not optional — a path may contain a newline,
and the non-`-z` form quotes and escapes instead.

There are two entry points and the difference is deliberate:

- **`get_repo_status`** — the repository the user is looking at. Git may take
  its optional locks, so it refreshes the index's stat cache and the *next*
  status is cheap. That matters because this one is re-read after every local
  write.
- **`get_repo_status_background`** — everything else, used by the
  `get_repo_statuses` batch. Adds `--no-optional-locks`, so a sidebar sweep
  cannot take `index.lock` in a repository the user may have a terminal open
  in. The cost is a colder stat cache there, which is the right trade for a
  repository being glanced at.

A test asserts the two agree on every field. Two functions that could
disagree about whether a repository is dirty would put one answer in the
sidebar and another in the toolbar.

**`get_repo_statuses`** takes many paths and returns positional results, with
`None` for a path that could not be read — gone, not a repository, no
permission. It runs on a four-thread pool in Rust rather than N IPC round
trips. The pool is narrow on purpose: the cost is dominated by stat'ing
working trees, so more threads only queue disk I/O deeper. A failed path must
never fail the batch, or one unplugged drive blanks every other row.

The frontend side is `RepoStatusesContext`, driven by the active workspace's
own repo list rather than by rows registering interest the way
`RepoVisibilityContext` does — visibility is fetched once and never changes,
status changes constantly and is wanted for the whole list at once, and
filtering the sidebar unmounts rows a request-driven cache would then forget.
It refreshes on window focus behind a ten-second throttle. The **active**
repository is not in it: `RepoContext` holds a fresher status on its own
schedule and the sidebar overlays that onto the active row, so committing
never leaves a stale dirty dot on the row you just cleaned. The overlay ends
when you switch away, so the repository being *left* is re-read on its own
(one status, not a sweep) — without that, commit-push-switch showed the
pre-commit changes again. Don't replace that re-read with a copy of
`RepoContext.status`: an in-flight read can land after the switch and file
one repository's status under another's path.

### The `.deb` declares `git` and `fontconfig`, and the reason lives here

`bundle.linux.deb.depends` in `tauri.conf.json` names both. The rationale
cannot sit beside them because that file is strict JSON and takes no
comments — the same reason `dragDropEnabled` is documented above rather than
in place.

- **`git`** — the whole application is a front end for shelling out to it.
  It was undeclared for a long time, which meant a clean-Ubuntu install could
  produce an app that launched and then failed at everything.
- **`fontconfig`** — `list_monospace_fonts` shells out to `fc-list` for the
  diff-font picker. Degrades to an empty suggestion list rather than
  failing, so this is politeness rather than necessity, but it is a real
  dependency and the `.deb` should say so.

The `.rpm` (`bundle.linux.rpm.depends`) names the same two **plus the
webview**, as `libwebkit2gtk-4.1.so.0()(64bit)` and `libgtk-3.so.0()(64bit)`.
That is the asymmetry to remember: Tauri's deb bundler adds
`libwebkit2gtk-4.1-0` / `libgtk-3-0` on its own, its rpm bundler adds
nothing, so an rpm without them installs cleanly and then fails to start on
a host that lacks webkit. They are spelled as library capabilities rather
than package names because every rpm distro auto-provides those strings,
whereas the package is `webkit2gtk4.1` on Fedora and something else on
openSUSE. `(64bit)` covers both x86_64 and aarch64.

The `.AppImage` bundles neither and never has; it inherits whatever the host
provides. That is the format's normal posture, not an oversight.

### A conflict is a pause, not a failure

`cherry_pick_multi`, `squash_commits` and `reorder_commits` all used to run
`--abort` on any non-zero exit and return the stderr as an error. That threw
away the most valuable case: a conflict on the third of five commits, where
the first two applied cleanly and git is sitting waiting. The user saw
"failed", the work was gone, and nothing said so.

They return `SequencerOutcome { conflicted, head }` now. On a conflict the
state directory is left alone, `detect_operation` picks it up, and
`ConflictOperationBanner` — which single-commit operations have always had —
takes over. Only a genuine failure still aborts. **Callers must branch on
`conflicted`**; treating the result as a sha passes `undefined` to whatever
expects one.

Two probes tell a pause from a failure, and both resolve the git dir through
`rev-parse` so they are correct in a linked worktree:
`rebase_in_progress` (rebase-merge / rebase-apply, used by squash and reorder,
which go through `rebase -i`) and `sequencer_in_progress`
(`.git/sequencer`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`).

**Skip** is the point of the exercise. The case: cherry-picking
five commits and the third is already on this branch, so every hunk conflicts
against itself. Continue is wrong — there is nothing to resolve — and abort
discards the two that landed. `merge` has no skip: a merge is one commit, so
skipping it *is* aborting it, and `skip_operation` refuses with that reason
rather than offering a button that lies.

A missing identity is the one failure that looks like a pause. With none from
the app and no `user.name` / `user.email`, git stops mid-sequence on "Please
tell me who you are" and leaves the state directory behind, which the probes
read as a conflict. So every commit-creating helper calls
`require_commit_identity` first, which asks `git var` and refuses before
anything has started. A merge that will fast-forward skips it, since no commit
is made.

`cherry_pick_to_branch` restores the original branch on a hard failure but
**not** on a conflict — the resolution has to happen on the target branch, and
git would refuse to switch away mid-sequence anyway.

Finally, the flag: `cherry-pick --keep-redundant-commits`, never
`--empty=keep`. They mean the same thing, but `--empty` for cherry-pick only
arrived in **git 2.45** (May 2024). On anything older — including the git
that ships with Ubuntu 24.04 — it is a *usage* error, so multi-commit
cherry-pick failed outright and showed the user a page of git's own help
text. That shipped broken and was found by writing the conflict test.

### Which git version a flag needs is a real constraint, and it bites silently

Gitsktop shells out to whatever `git` the user has. A flag added in a recent
release is not a compile error and not a test failure on a dev box that has
that release — it is a *usage* error on the user's machine, surfacing as a
page of git's own help text where an error message should be. That already
shipped once: `cherry-pick --empty=keep` (git **2.45**, May 2024) made
multi-commit cherry-pick fail outright on Ubuntu 24.04's git 2.43. The fix
was the older spelling, `--keep-redundant-commits`, which current git still
accepts.

Before reaching for a flag, check when it landed and prefer the older
spelling when one exists and means the same thing. The version-sensitive
things in use today, roughly oldest requirement first:

| Flag | Since | Used by |
|---|---|---|
| `--no-optional-locks` | 2.15 | background status sweeps |
| `switch` / `restore` | 2.23 | branch switching |
| `rev-parse --path-format` | 2.31 | linked-worktree detection — **already has a fallback**, see `is_linked_worktree` |
| `worktree list --porcelain -z` | 2.36 | `list_worktrees`, including PR checkout's check on an existing `pr/<N>` branch (a first checkout skips it) — **no fallback yet** |

`--porcelain=v2` (2.11) and `cherry-pick --skip` (2.20) are old enough not to
matter in practice.

The `.deb` deliberately declares `git` with **no version constraint**. A
constraint is only as good as the number in it, and a wrong one refuses to
install on systems that would have worked. The check is at runtime instead:
`precheck_git` parses the version and reports `too_old` plus an `unsupported`
list, `GitHealthContext.featureBlockedReason(key)` turns that into a sentence,
and the control that needs it is disabled with that sentence as its tooltip —
today just the Worktrees menu item.

Three rules for extending it:

- **An unparseable version blocks nothing.** A vendor build string we do not
  recognise is far likelier than a genuinely ancient git, and disabling a
  working feature on a guess is worse than letting a real failure surface with
  git's own error message.
- **`ok` stays "git runs at all."** A too-old git is a separate flag, because
  the install banner's wording and its one-click install button are both wrong
  for it — on Ubuntu 22.04 the distro package *is* the old version.
- **Floors compare on major and minor only.** Nothing here has ever needed a
  patch-level distinction, and expressing one invites `2.36` losing to
  `(2, 36, 0)`.

`assess()` in `commands/git_health.rs` is the decision function and is unit
tested, including the 2.34 case this exists for.

### The interactive rebase never opens an editor

`git_cli::rebase_todo` runs a full `rebase -i` from a plan stated up front.
The generated todo uses **only** `pick`, `edit`, `fixup` and `drop`, and every
message change is an `exec git commit --amend -F <file>` line.

That indirection is the load-bearing part. `reword` and `squash` in git's own
vocabulary both open an editor, and git gives that editor no way to know
*which* of several commits it is being run for — so feeding messages through
`GIT_EDITOR` works for exactly one and silently mangles the rest. An `exec`
line is addressed to a specific point in the todo, so a `squash` becomes a
`fixup` followed by an amend and produces identical history with the message
under our control. Hint mode still shows the plan in git's vocabulary,
because that is the version worth learning.

Four things that are easy to get wrong here:

- **Messages live in a temp directory that outlives the command.** A todo
  line cannot carry a newline, and an `edit` entry or a conflict *pauses* the
  rebase — the `exec` lines below the stop still have to find their files when
  the user continues. The directory is removed on a clean finish; a paused run
  that is never resumed leaves it in the OS temp dir, which is the right place
  for something with that lifetime.
- **`edit` reports `conflicted: true`.** A deliberate stop and a conflict are
  the same state to the UI, so the conflict banner drives both with no new
  code. It also stops with a *zero* exit, so `rebase_in_progress` is the
  authority on whether the run finished, never the exit code.
- **A meld on the oldest selected commit reaches outside the selection.**
  Asking to fix up commit `b` means "meld b into a", so the base moves one
  further back and `a` enters the todo as a pick. Without that, git gets a
  fixup on the first line and refuses with a famously unhelpful message.
- **The root commit needs `--root`.** `<sha>^..HEAD` cannot name the first
  commit's parent, and rewording the first commit of a repository is a real
  thing to want. `list_range_from` / `ensure_no_merges_from` take
  `Option<&str>` for exactly this. Squash and reorder still use the
  range-only form and so still refuse the root — a known limitation.

A user-supplied `exec` action is **not** offered. It runs arbitrary shell in
the repository, needs its output surfaced somewhere, and turns a failed
command into a paused rebase the UI would have to explain. Left out rather
than half-built.

Plan arithmetic and the refusals live in `src/utils/rebasePlan.ts`, not in the
dialog: they gate a destructive button, and a wrong answer either blocks a
legal rewrite or lets an illegal one reach git. Only one of those is visible.

### Hooks run only when allowed, and only the bytes that were allowed

`exec_policy.rs`. `git_command()` starts every git with `core.hooksPath=<empty dir>`
and `core.fsmonitor=false` in `GIT_CONFIG_PARAMETERS`; only `exec_policy::permit`
lifts that, for a repository it can name. **Build repository commands with
`git_cli::git_in(repo)`**, which applies `permit`; a bare `git_command()` with `-C`
still works but runs no hooks, which is the safe way to be wrong. `run_git_network`
calls `permit` itself. The `'key=value'` form of the variable is on purpose: git
before 2.31 reads only that one.

- **Off** is the default: no repository hooks run except through "run for next
  commit/push", and the banner still shows so nobody is surprised their hooks
  didn't run. **Ask** runs a repository's hooks only while `Config.hook_allows`
  holds its canonical path *and* the current fingerprint (hooksPath value and
  scope, fsmonitor value, every file under the hooks dir by path, exec bit and
  hash). **On** is git's normal behaviour for hooks.
- **An allowed repository runs a snapshot**, copied at allow time into
  `<config>/hooks/snapshots/<fingerprint>/`, and `core.hooksPath` points there. A
  pull rewriting a tracked hooks folder can't run new code even inside that pull;
  the next inspection sees another fingerprint and the allow lapses. The 30s
  inspection cache is safe for that reason: a stale entry can only run approved
  bytes or nothing. Hooks that call other repository files (husky, `npm test`)
  are outside any of this, and the dialog says so.
- **A repository-local, non-boolean `core.fsmonitor` is blocked in every mode**
  until allowed. Global/system values are the user's own and pass.
- **An absolute `core.hooksPath` from global/system config is the user's own** and
  is never overridden. A relative one points into the repository, so it isn't.
- **Reading what the repository configured needs `exec_policy::raw_git`**, or you
  read our override. `lfs::install_local` uses it too: git-lfs installs into
  whatever `core.hooksPath` says, and it once filled the "empty" blocked dir, which
  is why `empty_hooks_dir` now empties itself.
- **LFS while blocked:** if the repository's own hooks dir has LFS hooks (checked
  live, never from the cache, or a push right after `lfs install` would skip the
  upload), hooks point at `<config>/hooks/blocked-lfs`, Gitsktop's own scripts that
  `exec git lfs <hook>`. Their content never comes from the repository.
- "Run for next commit/push" (`utils/hooksOnce.ts`) sends the fingerprint the user
  saw; `with_hooks_once` refuses if it changed, then snapshots and runs.

Allow, revoke, run-once and mode changes are audit-logged (`hooks.*`,
`preferences.run_git_hooks`).

### Line staging: which side keeps matching decides the patch

`git_cli::build_line_patch` turns a line selection into a patch, and the rule
differs by direction because the patch has to apply onto a specific side.

- **Forward (stage):** applies onto the old side. An unselected `+` is dropped;
  an unselected `-` becomes context.
- **Reverse (unstage, discard):** goes through `git apply --reverse` onto the new
  side. An unselected `+` becomes context; an unselected `-` is dropped.

Writing one rule and flipping the patch produces something that fails to apply,
or applies to the wrong lines. Every selection also carries the text the UI showed,
so a file that moved underneath is refused. A `-x` / `+x` pair differing only in the
final newline moves together (`check_newline_pairs`, mirrored by `newlinePartners`),
since half of it deletes or duplicates the line. The partners are precomputed per
hunk because a scan per selected line froze the window on a 20,000-line replacement.

Working-tree diffs use `--no-textconv`, so what's on screen can be turned into a
patch: textconv output is not the file's bytes. The cost is that textconv-configured
files now show raw diffs.

A discard is backed by `DiscardBackup { pre, post }`, each a `FileSnapshot`. `Absent`
is its own state rather than a missing oid, because a deleted file has no pre-image
and a fully discarded addition has no post-image. `Present` records the oid, git's
mode and the real permission bits, so restoring doesn't widen a `0600` file. Snapshots
use `hash-object --no-filters`, since the backup has to be the file's own bytes.
`restore_discard` runs only if the path still equals `post`; anything else is later
work it would overwrite.

The order in `discard_lines` is the safety. The pre-image goes into the object database
and its oid into the audit log **before** the file changes, and that audit failure
refuses the discard. The final audit write is best-effort: by then the lines are gone,
and returning an error would lose the backup the Undo toast needs.

### The command line never acts without a click

`gitsktop open` and `gitsktop clone` only state an intent. `open` selects a repository
already in a workspace, or prefills Add Local; `clone` prefills the Clone dialog.
Changing anything takes a click, because a command line can come from a script, a
terminal link or a pasted string, and adding a repository or cloning from there would
give any of those a write into the user's disk and config.

The queue in `commands/cli_intent.rs` is the source of truth, and the `cli-intent`
event only says "look at the queue". The frontend attaches its listener, then drains,
so an intent arriving before the listener or during onboarding waits, and can't be
handled twice.

### A confirmed PR action names its target, and origin is read again

A PR number, title and fork warning only mean something on the origin they came from,
and origin can change while a dialog is open. So `create_pr` and `checkout_pr` both take
`expected_host`, `expected_kind` and `expected_repo`, and refuse unless a fresh read of
origin matches. The path alone isn't enough, since `o/r` on a second forge reads the
same. Without this, a create sends the title and body to a forge nobody confirmed, and
a checkout puts someone else's code under the old title with the wrong fork warning.

`PrListDialog` keeps those values with the confirmed PR rather than reading the latest
list, because a Refresh still in flight can replace the list under the confirmation.
`checkout_pr` checks before the fetch and again before switching, because a token
refresh can hold the fetch open. It fetches by the name `origin` on purpose: the URL on
the command line would show an embedded token to `ps` and lose the remote's own config.

### Highlight caches key on blob OID, never on a spec

`useDiffTokens` caches tokens under `<oid>\0<language>\0<PARSER_CONFIG_VERSION>`. `HEAD`
and `:0` move, and a path alone can't work either: an earlier new `/*` changes the tokens
of lines that look unchanged. `WORK` has no OID, so it is never cached. On a store, the
key is the OID the read itself saw, in case the index moved after resolving. Bump
`PARSER_CONFIG_VERSION` when a grammar or tag mapping changes what tokens mean, or old
entries keep being served.

### Every repository read checks that it is still wanted

Each `RepoContext` read has a generation ref (`statusGenRef`, `commitsGenRef`, and so on)
and also compares `activeRepoPathRef`. Both are needed. The generation stops an older read
landing on a newer one; the path stops a read from a stale closure, which is what a
callback holds after a switch. Without them a slow repository's answer, or its failure,
wiped the state of whichever repository had been opened since. `activeRepoPathRef` is
assigned during render so it is already right when a late result lands. A new read takes
both checks, on its failure path too.

A slow write has the same problem from the other end: a handler's closure describes the
moment it was submitted. `CommitArea.handleCommit` captures its repository, amend target
and pre-amend draft up front, and `finishCommit` touches the inputs and amend state only
if they are still that commit's. Hooks can run for minutes while the user moves on.

### `file.hunks` is what git said; revealed context never joins it

`useDiffExpansion` reveals lines between hunks with its own `ExpandedRow` type and
`ExpandedLine` component. Nothing is spliced into `file.hunks`, and that is the whole
safety argument: line selection and hunk staging address lines by index into exactly
what git produced, so a revealed row among them would make a staged patch wrong. A
revealed row has no hunk or line index to pass to a gutter. Split view holds the same
line by selecting through the same `hunk:line` keys: `pairHunkLines` returns indices,
not copies. `DiffView.stage7.test.tsx` checks both.

A revealed line comes from the new side's blob, and `blobMatchesHunks` must agree that
the blob is the file the hunks came from. The diff can lag the disk, and an unverified
line would be shown at the wrong number. Refused, it says so rather than guessing.
An added, deleted or capped untracked file has no gaps, and the stash viewer has no
`DiffSource` to read from.

Ctrl+F belongs to the diff only while focus is inside it, which is why the root has
`tabIndex={-1}`: otherwise clicking text wouldn't focus anything. It's a capture
listener, because the Titlebar's document listener would send it to the list filter.

Image endpoints live in `utils/imagePreview.ts`, and every mode draws from the same
pair: `WORK` compares to `INDEX`, `INDEX` to `HEAD`, a revision to its parent. Comparing
to HEAD by default was the old bug: with committed A, staged B and C on disk, the
unstaged preview showed A to C beside a diff of B to C. `INDEX` also never worked until
this: the command formatted `INDEX:<file>`, which git can't resolve, so a staged image
showed as deleted. The overlay modes share one scale (`stackGeometry`), since scaling
each image to fit on its own misaligns any pair of different sizes.

### Git LFS only ever means `git lfs install --local`

`lfs.rs` holds the logic, `commands/lfs.rs` the IPC. Plain `git lfs install` writes
`~/.gitconfig`, so it never runs, and the app never installs git-lfs itself: the
banner gives the command to type, with no `pkexec`. A missing git-lfs is
`GitProbeStatus.git_lfs_version: null` and `featureBlockedReason("lfs")`, not an
`unsupported` entry, because those raise the git banner for everyone and this only
matters in a repository that uses LFS.

Track with LFS has three traps:

- **The re-add is `git add --renormalize`.** A plain add skips a file whose stat
  data matches the index, which is what a just-staged file looks like, so it can
  leave the whole blob staged and exit 0. `track_files` then reads the staged blob
  back and fails unless it is a pointer.
- **It stages unstaged changes**, in the file and in `.gitattributes`. The backend
  re-reads that state and refuses without `confirmed_unstaged`, so a file edited
  behind the dialog can't ride in on an older yes.
- **`--filename` on `git lfs track`**, so `a[1].bin` matches itself and isn't read
  as a glob. It needs git-lfs 2.9.

`staged_precommit_warnings` measures the staged blob, not the file on disk. It used
to stat the working tree, which would warn about a tracked file forever.

`pre-push` is the only hook `hooks_installed` checks: it does the uploading, and the
others serve file locking. A repository with its own `pre-push` makes `install
--local` fail, and git-lfs's message is what the user sees. We don't pass `--force`
over someone's hook.

`-c credential.helper=` doesn't stop LFS authenticating through askpass.
`lfs::real_git_tests` proves it with a real push through the hook, against a small
LFS server in the test, with a decoy helper in the repository's config. The test
skips when git-lfs is absent, so install git-lfs on the machine running the tests
to get an answer. SSH remotes use `git-lfs-authenticate` and aren't covered by that
test.

A token the server refuses used to loop forever inside git-lfs. The askpass budget
ends it: see the next section.

`bundle.linux.{deb,rpm}.recommends` names `git-lfs`, so it isn't required to install.

### Commit hooks: `--no-verify` is one click for one commit

`commit_flow.rs` runs `git commit`. A hook's refusal returns `Ok` with
`CommitOutcome.hook_failure` set, so **callers must branch on it**. It's told from
other failures by git's trace2 log (`GIT_TRACE2_EVENT` to a private temp file), not
by stderr, since a signing failure exits non-zero too and a hook may print anything.
A hook's own git commands append to the same file; their session ids contain `/` and
are ignored. No log means an ordinary error, never a guessed offer.

`--no-verify` skips pre-commit and commit-msg and **not** prepare-commit-msg, so that
hook gets no Ignore button. The bypass can't be requested without the hook name and
the HEAD it failed at (`HookBypass`), and the backend refuses if HEAD moved, so an
amend retry can't rewrite a commit nobody chose. In `CommitArea`, the bypass is a local
of the one `handleCommit` run; leaving the repository or tab answers the dialog no, and
a failure landing after the user left only gets a toast. `commit` is async and takes
`repo_busy::mark`: hooks on the main thread used to hang the window.

The login-shell preference adds `$SHELL -l`'s variables under the identity ones, minus
`GIT_*` (a profile's `GIT_DIR` would redirect the commit), only when the repository has
commit hooks, with a five-second limit. Failure means the app's own environment. It
covers `commit` only, not the sequencer operations.

### Sign-off and templates in the commit form

`composeCommitMessage` writes one trailer block, co-authors then sign-offs.
`splitCommitBody` reads past both, leaving sign-offs visible at the end of the
description, so an amend with the toggle off keeps them. The sign-off's identity is
resolved at submit, not read from the screen, which can still show the previous
repository's. No identity means refuse, not an unsigned commit.

A template is seeded at three moments only: a repository opened with no draft, a commit
landing, an amend ending. Seeding on "the fields are empty" would bring it back when
the user deletes it. An untouched seed isn't saved as a draft, and can't be committed
if it fills the summary, as git refuses an unedited template. Comment lines come out of
git's template only, because `-m` wouldn't strip them and a workspace's `#` may be a
heading.

### Dragging commits only opens dialogs

`utils/commitDrag.ts` decides what a drop means, and every drop opens the dialog its
menu item opens; `CommitList` has no git call on the drag path. Reorder checks parent
links, because the date-ordered log can put unrelated commits side by side. Refused while
filtered or mid-operation. A branch drop goes through the store there, since the
branch list is in the toolbar and `dataTransfer` can't be read during dragover. Dragging
onto the branch pill opens the list; that drag's `dragend` closes it.

### Diff line numbers are CSS-drawn

`LineNumbers` is one empty element with `data-old` / `data-new`, painted by pseudo-elements.
That keeps numbers out of copied text and find, and adds one node per row, which matters
at tens of thousands of rows. It sits beside the gutter button, not in it, and a split cell
leaves off the other side's attribute. Revealed rows take `oldLineNo` from the gap.

### The askpass shim answers one origin, and only so many times

Identity *lookup* stays bare-host, per the URL-parser rule above. Authorization is a
separate question with a stricter answer: `GITSKTOP_ASKPASS_ORIGIN` lists the scheme,
host and effective port this operation may talk to, and the shim serves only on an
exact match with the origin parsed from the prompt. An unparseable prompt, a missing
list and a mismatch all get nothing, so a `.gitmodules` URL on another host, port or
scheme can't collect the parent's token. `git_cli::authorized_origins` derives the
list from the operation's own remote, and never from `.gitmodules`. A push passes every
push URL, since each mirror is its own origin. `fetch --all` passes origin only: the
identity was resolved for origin, so a private remote on another server now fails that
remote instead of being sent the wrong token. An `lfs.url` on another origin gets no
secret for the same reason, and that includes a committed `.lfsconfig`.

Pull and bare push resolve their identity from the remote they actually use
(`pull_remote_name`, `push_remote_name`), not from origin. They have to: origin's
identity would be refused by the origin check.

**Two prompt shapes.** git asks `Username for 'https://h': `. git-lfs calls askpass
itself and asks `Username for "https://h"`, with double quotes and no colon. Missing
the second would break every LFS push while every git test stayed green, and
`lfs::real_git_tests` is what catches that. Those tests run the real decision in a
separate process by re-executing the test binary, the same trick the askpass tests use.

**The budget.** git-lfs re-asks on every 401 and askpass answers the same, measured at
7,639 refused requests in 60 seconds on 3.6.1. Each prompt is its own process, so
`AskpassSession` makes a private per-operation ledger, named by
`GITSKTOP_ASKPASS_BUDGET`, and each answer appends a line. The limit is per origin, so
mirrors don't share it, and differs by asker: 24 answers for git-lfs, 400 for git.
git never re-asks within a process, but one recursive operation runs one process per
submodule, and its limit has to clear a large repository. Refused its own prompt,
git-lfs falls back to `git credential fill`, whose prompt reads as git's, so a spent
git-lfs limit closes the origin to both. Without that the loop carries on for another
400. A new caller of the shim must hold an `AskpassSession` until git exits.

`run_git_network` also has a six-hour ceiling (`NETWORK_OP_DEADLINE`) and kills the
process group. It's for what the other limits miss, such as a hook that never exits,
and the number is deliberately far above any real push. The streaming clone doesn't
have one because Cancel already ends it.

### SSH prompts go through a loopback broker, and a changed key has no accept path

`ssh_prompt.rs`. ssh runs the same shim as `SSH_ASKPASS`, which hands the prompt to the
app over `127.0.0.1` with a per-launch token, and blocks until the modal answers. Only
a passphrase and an unknown host are understood. A server's password prompt is refused
unread, and `ssh_prompt::tests` checks both against real `ssh` and a throwaway `sshd`
(skipped when `sshd` isn't installed).

`known_hosts` is written by ssh on our "yes", not by us, so it keeps the user's format
and hashing. **A changed host key never reaches the modal:** `StrictHostKeyChecking=ask`
makes ssh refuse by itself, and it's passed explicitly because a `no` in
`~/.ssh/config` would otherwise connect with only a warning. `AuthHint::SshHostKeyChanged`
is the refusal. Don't add an accept button.

The policy applies to every ssh transport the app runs, not just an identity's key:
`configure_ssh` also prefixes the default `ssh` or the user's `core.sshCommand`, ahead of
their options because ssh keeps the first value. A background operation gets
`StrictHostKeyChecking=yes`, since nobody can answer. A wrapper such as `plink` is left
alone, because its options aren't ssh's. The CLI isn't touched.

The identity's ssh command still contains `BatchMode=yes`. `configure_ssh` swaps it out
only when a broker exists and the operation isn't background, so the CLI can't hang on
a prompt and the auto-fetch timer can't open a modal by itself (`ssh_prompt::without_prompts`).
Setting `SSH_ASKPASS` also makes git itself use the shim for http when no `GIT_ASKPASS`
is set; with no origin list that's a refusal, which is what an unbound remote wants.
ssh before 8.4 ignores `SSH_ASKPASS_REQUIRE`, and started from a terminal it would ask
there instead.

### Progress streams without changing what errors say

`git_cli::with_network_progress` turns on `--progress` for whatever network helper runs
on that thread. `run_captured` diverts progress lines to the sink and leaves them out of
the captured stderr, plus `Total …` and `Delta compression…`, the two extra lines
`--progress` prints that don't parse as progress. So `classify_git_failure` and the
reconcile logic read the text they always did. A test asserts a refusal reads
byte-for-byte the same with progress on and off.

### Default branch, and fork as a retarget rather than a rewrite

Resolution order is `RepoSettings.default_branch`, then `ls-remote --symref origin HEAD`,
then local `origin/HEAD`, and no origin rules all three out (`choose_default_branch`).
The menu item can only pre-disable on no origin, since the other reasons need the network;
those come back as a banner when clicked. The setting is written to every workspace entry
for the checkout, because unlike an alias it's a fact about the repository.

Fork never touches origin. `fork_and_retarget` adds a remote, sets
`branch.<name>.pushRemote` and a per-remote identity override for the forking account,
and the dialog lists all of it before the click.

### Tauri 2 capability grants are required for window + plugin ops

`core:default` does NOT include window controls. The current
`capabilities/default.json` lists every explicit `core:window:allow-*`
perm Gitsktop uses (minimize, maximize, unmaximize, toggle-maximize,
close, is-maximized, start-dragging, **start-resize-dragging** for the
resize hotzones), plus `core:webview:allow-internal-toggle-devtools`,
`core:event:default`, `core:app:default` (for `getVersion()` in the
About modal), `opener:default`, **`opener:allow-open-path`** (required
on top of `opener:default` for `openPath()` — `opener:default` only
covers `openUrl`; without the explicit grant, "Show in file manager"
throws `opener.open_path not allowed`), `dialog:default`. If a Tauri JS
method silently does nothing or "isn't a function," capability grants
are the first suspect.

### App shell plugins are driven from Rust, so most have no grant to lose

`tauri-plugin-window-state`, `-notification` and `-updater` are added by hand per
pitfall 4, but only the Cargo half: no npm package, no JS API, no capability entry.
Everything goes through our own commands, which need no grant, and return an error
the UI shows. That removes the silent failure this repo keeps hitting. The one JS
call added is `getCurrentWebview().setZoom()`, which needs
`core:webview:allow-set-webview-zoom` (not in `core:webview:default`); Titlebar
toasts if it's refused. If you switch one of these plugins to its JS API, you have
to add its grant.

Window state saves SIZE, POSITION, MAXIMIZED and FULLSCREEN only. DECORATIONS would
fight `decorations: false`, and VISIBLE would bring a hide-on-close window back
hidden, with no way to reach it. Registered after single-instance, which must stay
first.

With hide on close on, `window.close()` only hides, including Alt+F4. File → Exit
therefore calls `quit_app`. There's no tray icon: launching again surfaces the window
through single-instance, and the setting's hint says so.

Zoom is real webview zoom (wry calls webkit's `set_zoom_level`), which replaced the
old "no API" decline. It has nothing to do with the compositing env vars in
`.cargo/config.toml`.

Shortcuts that work from inside a text field are in `utils/appShortcuts.ts`, checked
before Titlebar's editable bail-out. Those that move focus or open a popover skip when
an `aria-modal` dialog is open; zoom doesn't. Ctrl+Shift+T stays Fetch.

`webview_watchdog.rs` has its reasoning in its header. Don't shorten its timings
without reading the false-positive list there.

### Updater setup

The updater is off in any build without `GITSKTOP_UPDATER_PUBKEY` and
`GITSKTOP_UPDATER_ENDPOINT` at compile time (`option_env!` in
`src-tauri/src/commands/updater.rs`), and says so in Options → Advanced and on
Help → Check for updates. Every check or install failure reaches `UpdateBanner`. Deb
and rpm never update themselves: they aren't signed, aren't in the manifest, and report
"managed by your package manager". Only the AppImage (identified by `$APPIMAGE`) and
the NSIS installer update.

Things that look wrong and aren't:

- **`plugins.updater.pubkey` in `tauri.conf.json` is an empty string on purpose.** The
  plugin fails to initialise, and the app with it, if that object is missing. The real
  key is supplied per check.
- **`bundle.createUpdaterArtifacts` must stay unset.** It makes `tauri build` demand the
  private key, breaking every build without the secret. Signing is a separate step
  (`scripts/sign-updater-artifacts.sh`) that no-ops when the key is absent.
- **`latest.json` should live at a URL that never changes.** The endpoint is compiled
  in, so it can't name a version. Not every forge has a stable URL for the newest
  release's assets (Forgejo's `/releases/latest` redirects to a page, and
  `/releases/download/{tag}/{file}` needs a literal tag), so the manifest is published
  on its own prerelease with a fixed tag, `updater`, and the endpoint points at that.
- **Rolling development builds report the updater off.** A rolling dev prerelease keeps
  the same version between pushes, so a version comparison would never see an update.
  Only tagged release builds should carry the updater env vars.

The release side is three scripts: build the bundles, run
`scripts/sign-updater-artifacts.sh <bundles-dir>` (leaves a `.sig` beside each
AppImage and the NSIS installer), then
`node scripts/updater-manifest.mjs <bundles-dir> <version> <download-base-url>`, which
writes `latest.json` only if something was signed.

To turn it on for your own distribution (only whoever holds the key can):

1. Somewhere you trust with the key, run `pnpm tauri signer generate -w gitsktop-updater.key`
   and choose a password. It writes `gitsktop-updater.key` and `gitsktop-updater.key.pub`.
   Back the private key up. Lose it and installed copies can never update again.
2. In your CI's secret store, add:
   - `TAURI_SIGNING_PRIVATE_KEY`: contents of `gitsktop-updater.key`
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: that password
   - `GITSKTOP_UPDATER_PUBKEY`: contents of `gitsktop-updater.key.pub`
   - `GITSKTOP_UPDATER_ENDPOINT`: the fixed URL of `latest.json`, e.g.
     `https://example.com/<owner>/gitsktop/releases/download/updater/latest.json`
3. Make sure that URL is readable with no login. The updater sends no credentials, so a
   private repository gets a 404, shown as a failed check.
4. Cut a release. Check `curl -fsSL <endpoint>` shows the new version and a
   `platforms` entry per AppImage and the installer.
5. Install that release by hand: older copies were built with the updater off. Updates
   start from the release after it.

**At every version bump,** rename the `"unreleased"` entry in `src/changelog.json` to the
new version and date. Its notes become the release notes in the app and in `latest.json`.

### Tauri JS↔Rust argument case conversion

JS sends `{ workspaceId, identityOverrideId }` in camelCase. Rust receives
`workspace_id: Uuid`, `identity_override_id: Option<Uuid>` in snake_case.
Tauri's macro does the conversion. Don't fight it — the typed wrappers in
`api.ts` already encode this correctly.

### `list_monospace_fonts` is fontconfig-only, by design

`commands::preferences::list_monospace_fonts` shells out to `fc-list` and is
`#[cfg(target_os = "linux")]`; every other platform returns an empty list.
That is not a gap to fill in passing — macOS and Windows have no equivalent
one-liner, and the diff-font setting is a free-text field with the list as a
*suggestion*, so an empty result costs the user a little typing rather than
the feature. `fc-list` missing (minimal container, non-fontconfig system) is
handled the same way. The `.deb` declares `fontconfig` for it; see the `.deb`
section above.

### Adding a field to `WorkspaceRepo` (or any config struct)

You must:
1. Add the field with `#[serde(default)]` to keep old configs deserializing.
2. Initialize it in `commands::workspace::add_repo_to_workspace`'s
   `WorkspaceRepo { … }` literal.
3. Update `types.ts` to mirror it.

Missing (2) once caused a Rust compile error that hid for ~10 minutes behind
vite HMR noise. Fix: search `WorkspaceRepo {` in the codebase and add the field
everywhere it's constructed.

### Atomic config writes

`config.rs`'s `save()` writes to `config.json.tmp` then `rename()`s. Don't
bypass — concurrent writes would corrupt the file.

`with_config` goes through `config::commit_or_rollback`: if the mutation, its audit
write or the save fails, the live config is restored, so a reported failure can't be
persisted by the next successful save. A command that locks by hand takes a snapshot
and uses `config::save_or_restore`. Delete secrets only after the save succeeds, since
a rollback can't bring them back. Three cases keep their in-memory change on purpose:
token refresh and re-sign-in, because the secret has already been replaced and the
record must keep matching it, and first-launch tool seeding, which retries next launch.

### Audit log

Every config-mutating Tauri command calls `config::append_audit("…")`. Every
git write operation (commit, stage, branch.create, remote.add, …) also
audit-logs. The file is `~/.config/gitsktop/audit.log`. Use it. Format:
`<rfc3339-timestamp>\t<message>`.

### Webkit2GTK on VirtualBox VMSVGA

If a Linux user reports "blank window" or "white area where the UI should
be" and they're in a VM, the env vars in `src-tauri/.cargo/config.toml` are
the fix. Don't remove them. Harmless on bare metal.

### Webkit2GTK eats right-clicks (Inspect Element preempts React)

Without the global `contextmenu` preventDefault in `src/main.tsx`, the
webview's native menu shows up over ours. The current listener
preventDefaults on every contextmenu event **except** inside
`<input>` / `<textarea>` / `[contenteditable]` (where users do want the
OS menu for paste / spellcheck). If a new component's right-click stops
working, double-check the target matches.

### Modal-overlap pattern: never render a modal inside its trigger popover

The Create-branch dialog used to render inside `BranchPopover`, which
meant both were on screen at once. Fix: lift dialogs to the parent
(Toolbar) or to `UIContext`. The popover unmounts cleanly; the dialog
takes the focus. Same pattern: every "open from N places" modal
(CloneDialog, NewRepositoryDialog, AddLocalRepositoryDialog,
RepositorySettings, IdentitiesModal, AboutModal, PreferencesModal)
lives in App.tsx's `GlobalModals` and is opened via `UIContext`
setters. Components that fire them only need to import `useUI()` and
call `openClone()` / `openNewRepo()` / etc.

### React Fast Refresh + context exports

When a context module's exports change shape, Vite's Fast Refresh falls
back to a full page reload. That clears in-memory state. If you lose your
selected commit during a hot reload, this is why — the state's not corrupt,
just the in-memory copy.

### Preference → `<html data-*>` mirror

Prefs that need a *global* CSS effect — theme switching, the
blur-emails privacy toggle — mirror their value onto a `data-*`
attribute on `<html>` from `PreferencesContext`, then drive the
styling from a single rule in `src/styles/tokens.css`. Avoids
N components each subscribing to `usePreferences()` just to toggle a
class.

Pattern, lives in `PreferencesContext.tsx`:

```ts
useEffect(() => {
  const root = document.documentElement;
  if (prefs.blur_emails) root.setAttribute("data-blur-emails", "true");
  else root.removeAttribute("data-blur-emails");
}, [prefs.blur_emails]);
```

```css
html[data-blur-emails="true"] .private-email { filter: blur(12px); … }
html[data-blur-emails="true"] .private-email:hover { filter: none; }
```

Theme uses the same shape (`data-theme="dark|light"`; absent = follow
OS). Adding another global-effect pref? Use this — don't pipe the
boolean through every consumer.

### `<PrivateEmail>` wraps every visible email

The Appearance → Blur emails toggle works by blurring any element with
the `private-email` class. Practically: **every place that renders a
user-visible email address must be wrapped in `<PrivateEmail>`** (the
tiny inline-span component at `src/components/PrivateEmail/`). Tooltip
strings (the `title` attribute) are exempt since they only surface on
hover anyway, but anything in the DOM tree the user can see directly
must go through the wrapper or the toggle silently leaks past it.

When adding a new feature that surfaces an email (e.g. PR author panel,
review comments), wrap it. Grep is your friend: `grep -rn "PrivateEmail"
src/components/` shows every existing call site to model after.

**Put the truncation class on `PrivateEmail` itself, never on a span inside
it.** `PrivateEmail` renders the element that is actually the flex or grid
item, so `overflow: hidden` applied to a child never gets the chance to run —
the wrapper sizes itself to the full address and overflows its container. It
takes `className` and `style` for exactly this. That shipped wrong in the
workspace overview and was reported from real use.

The sibling matters too. A `white-space: nowrap` flex item with no `overflow`
takes its full text width as a hard minimum, so a long display name beside a
perfectly truncatable address still pushes the row open. Anything sitting next
to an email in a flex row wants `overflow: hidden` plus `min-width: 0` as
well, and the email should carry `flex: 1 1 auto` so it gives ground first —
an address is recognisable from its start, a display name less so.

### Image diffs in DiffView (binary blob fetcher)

Binary image files don't fall back to the "Binary file" stub.
`commands::window::read_image_blob_at(repo_path, spec, file)` reads the
bytes at a specific revision (`"WORK"` = working tree, `"INDEX"` =
staged blob via `git show :<file>`, or any revspec for
`git show <spec>:<file>`) and returns a `data:image/...;base64,...`
URL. DiffView's `imagePreview?: { repoPath, spec }` prop activates the
preview path. Pattern reusable for any future per-blob op (large-file
preview, font diffs, etc.) — the helper is image-only today because it
rejects non-image extensions, but the shape is the same.

## Common patterns

- **New Rust command**: declare in `commands/<group>.rs` with `#[tauri::command]`,
  register in `lib.rs` invoke_handler, add a typed wrapper in `src/api.ts`.
  Audit-log if it mutates anything.
- **New backend feature touching git**: implement in `git_cli.rs` (pure
  shell-out helper), wrap in `commands/repo.rs` (env injection + audit log),
  expose to JS via `api.ts`.
- **New popover/dropdown**: model after `BranchPopover` or `RepoPopover` —
  position from a `DOMRect` anchor passed in by the trigger, listen for
  outside-mousedown + Escape, support a `data-*` trigger attribute so the
  trigger button's click toggles cleanly. The document mousedown listener
  fires before React's onClick, so without the attribute check a click on
  the trigger closes the popover and then immediately reopens it.
- **New modal**: model after `IdentitiesModal` or `RepositorySettings` —
  use the .module.css patterns from existing modals (backdrop, modal,
  header/body/footer, .btn / .btnPrimary).

## Common pitfalls (lessons from real bugs)

1. **`pnpm exec` errors with `ERR_PNPM_IGNORED_BUILDS`** — run `pnpm config
   set verify-deps-before-run false`. The README's setup steps include it; if
   the error comes back, that's how.
2. **Webview doesn't render anything (white area)** — see VMSVGA section
   above.
3. **Window controls don't work** — capability grants. See conventions.
4. **`pnpm tauri add <plugin>` fails partway** — known to crash in
   interactive mode. Add the plugin manually: edit `Cargo.toml` deps,
   `package.json` deps, `capabilities/default.json` perms, and `lib.rs`
   `.plugin(…)` call.
5. **A backend command "isn't there"** — check that you registered it in
   `lib.rs`'s `invoke_handler!`. Easy to forget.
6. **Compile errors hidden by vite log noise** — search for `error[E` in
   the dev session output. The watcher rebuilds Rust but vite keeps spamming
   HMR lines on top.
7. **PAT sign-in fails with `PlatformFailure (dbus error)` on headless
   Linux** — the `keyring` crate stores tokens via the Secret Service
   D-Bus API. If gnome-keyring / kwallet aren't running (typical on a
   minimal server, a `--no-xinit` VM, or some Wayland sessions where the
   keyring daemon hasn't started), `set_password` fails. The
   `keyring_store::store` helper surfaces a clear "No system
   credential store available — install gnome-keyring or kwallet, or run
   inside a graphical session" message. To verify a working setup:
   `secret-tool lookup service gitsktop account token:<uuid>` should
   print the token after sign-in. To inspect what's there:
   `secret-tool search service gitsktop`.

   **7a. Token store succeeds, then vanishes on restart — the trickier
   sibling.** Daemon is running, sign-in audit-logs cleanly
   (`account.sign_in_oauth`), CloneDialog account tab appears — then
   the very next backend call returns `keyring read failed: No matching
   entry found in secure storage`. Cause: no Login keyring exists or
   it's locked / never unlocked this session, so libsecret silently
   wrote to a *transient session collection* that the daemon
   discards on session reset (a Tauri dev rebuild restarts the binary
   and severs that connection). Fix: one click — the credential-store
   banner and the sign-in modal's keyring-needs-setup phase both have
   **"Create / unlock keyring"** (`repair_default_keyring`, Phase 4),
   which creates the default collection or unlocks a locked one over
   the Secret Service D-Bus API; the daemon shows its own password
   dialog (tell users to pick their login password so PAM auto-unlocks
   it at login). Manual fallback: `sudo apt install seahorse
   libsecret-tools`, then create/unlock the Login keyring in Seahorse
   the same way. Diagnostic shortcut: if
   `~/.local/share/keyrings/login.keyring` exists but `secret-tool
   search service gitsktop` finds nothing despite a recent
   `account.sign_in_oauth` audit entry, you're in this case. Once
   fixed, delete the stale identity from the Identities modal (its
   keychain_key now points to nothing) and re-sign-in.

## Tests

```bash
pnpm test                                               # vitest (src/ and scripts/)
cargo test --manifest-path src-tauri/Cargo.toml --lib   # Rust unit + real-git tests
```

Some Rust tests need extra tools and skip themselves when those are missing:
the LFS tests want `git-lfs`, the SSH prompt tests want `sshd`.

Every module in `src/utils` has a test file except the label lookup tables
and `downsizeImage` (which wants a canvas). Adding a module there without one
is a regression in posture, not just a gap.

Two shapes, and which one to reach for matters:

- **Pure modules in `src/utils`** run in the plain node environment. This is
  where logic that has actually been wrong belongs — `commitGraph`,
  `textBox`, `branchTemplate` — and the reason those components are thin
  shells around a pure core.
- **Components** opt into a DOM per file with a `// @vitest-environment jsdom`
  docblock, so the pure tests do not pay for a DOM they never touch. Only
  `@testing-library/react` is installed, not `jest-dom`, so assert on
  `innerHTML` and `querySelector` rather than reaching for a matcher package.

The DOM tests exist for one reason above all: **composition state cannot be
produced by hand.** `isComposing` is set explicitly on a synthetic event,
which is the only way to check the IME guards without a Japanese input method
installed and a human typing into it. `TextBox.test.tsx` and
`useEscapeKey.test.tsx` are where that lives; both encode bugs that shipped.

Rust tests split the same way. `git_cli::status_v2_tests` parses hand-written
fixtures; `git_cli::multiop_tests` runs **real git** against temp repos, which
is what makes the porcelain-v2 parser trustworthy — the day the format
changes, the suite says so rather than the sidebar quietly going blank.

## Commit conventions

- Imperative tense, ≤ 70 chars title.
- Body explains the "why", not the "what" — diff shows what.
- For force-multiplier changes (data model changes, capability grants),
  document the rationale and any pitfalls the next contributor should know,
  in the commit body and, if it is a lasting rule, in this file.

## License

MIT. The `NewRepositoryDialog` templates the canonical MIT text, and the
repository's own LICENSE was generated by the app itself.
